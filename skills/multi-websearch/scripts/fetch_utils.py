"""HTTP, reference extraction and generic web fetching utilities."""
import ipaddress
import json
import os
import re
import socket
from io import BytesIO
from urllib.parse import urljoin, urlparse
from urllib.request import Request

import requests
from requests.adapters import HTTPAdapter
from urllib3 import HTTPConnectionPool, HTTPSConnectionPool
from urllib3.connection import HTTPConnection, HTTPSConnection

MAX_RESPONSE_BYTES = 2_000_000
PROXY_FAKE_NET = ipaddress.ip_network("198.18.0.0/15")


def _public_addresses(hostname, port):
    try:
        return [ipaddress.ip_address(hostname)]
    except ValueError:
        pass
    try:
        resolved = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        return [ipaddress.ip_address(item[4][0]) for item in resolved]
    except (socket.gaierror, ValueError) as error:
        raise ValueError("hostname could not be resolved safely") from error


def _is_public_destination(address):
    # Fake-IP proxy resolvers use this benchmarking range as a synthetic public
    # destination. The actual proxy/TUN remains responsible for routing it.
    return address.is_global or address in PROXY_FAKE_NET


def validate_public_http_url(url: str) -> str:
    """Allow only HTTP(S) URLs whose literal and resolved addresses are public."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("only http/https URLs are allowed")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URL credentials are not allowed")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    addresses = _public_addresses(parsed.hostname, port)
    if not addresses or any(not _is_public_destination(address) for address in addresses):
        raise ValueError("local, private, and non-public addresses are not allowed")
    return url


class _PinnedHTTPConnection(HTTPConnection):
    def __init__(self, *args, pinned_ip=None, **kwargs):
        self.pinned_ip = pinned_ip
        super().__init__(*args, **kwargs)

    def connect(self):
        self.sock = socket.create_connection((self.pinned_ip, self.port), self.timeout)
        if self._tunnel_host:
            self._tunnel()


class _PinnedHTTPSConnection(HTTPSConnection):
    def __init__(self, *args, pinned_ip=None, **kwargs):
        self.pinned_ip = pinned_ip
        super().__init__(*args, **kwargs)

    def connect(self):
        self.sock = socket.create_connection((self.pinned_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(self.sock, server_hostname=self.host)


class _PinnedAdapter(HTTPAdapter):
    def __init__(self, pinned_ip):
        self.pinned_ip = pinned_ip
        super().__init__()

    def _pool(self, url):
        parsed = urlparse(url)
        pool_class = type(
            "_PinnedHTTPSConnectionPool" if parsed.scheme == "https" else "_PinnedHTTPConnectionPool",
            (HTTPSConnectionPool if parsed.scheme == "https" else HTTPConnectionPool,),
            {"ConnectionCls": _PinnedHTTPSConnection if parsed.scheme == "https" else _PinnedHTTPConnection},
        )
        return pool_class(
            parsed.hostname,
            parsed.port or (443 if parsed.scheme == "https" else 80),
            pinned_ip=self.pinned_ip,
        )

    def get_connection(self, url, proxies=None):
        return self._pool(url)

    def get_connection_with_tls_context(self, request, verify, proxies=None, cert=None):
        return self._pool(request.url)

    def close(self):
        # Each request owns a one-connection pool; urllib closes it with the response.
        return None


def _open_url(request, timeout=20):
    """Connect to the validated IP while preserving Host, TLS SNI and cert checks."""
    url = validate_public_http_url(request.full_url)
    parsed = urlparse(url)
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    addresses = _public_addresses(parsed.hostname, port)
    pinned_ip = str(addresses[0])
    if not _is_public_destination(addresses[0]):
        raise ValueError("local, private, and non-public addresses are not allowed")
    with requests.Session() as session:
        session.trust_env = False
        session.mount("https://", _PinnedAdapter(pinned_ip))
        session.mount("http://", _PinnedAdapter(pinned_ip))
        prepared = session.prepare_request(request)
        # The second resolution is pinned to the validated address. A hostname
        # changing answers between validation and connection cannot reach LAN.
        response = session.send(prepared, timeout=timeout, allow_redirects=False, stream=True)
        if response.is_redirect:
            location = response.headers.get("Location", "")
            response.close()
            if not location:
                raise ValueError("redirect target is missing")
            target = urljoin(request.full_url, location)
            validate_public_http_url(target)
            if urlparse(target).hostname != parsed.hostname:
                raise ValueError("cross-host redirect refused")
            raise ValueError("redirects are not followed by the pinned transport")
        return response


class _BytesResponse:
    def __init__(self, body):
        self.raw = BytesIO(body)


def _read_limited(response):
    raw = getattr(response, "raw", response)
    body = raw.read(MAX_RESPONSE_BYTES + 1)
    if len(body) > MAX_RESPONSE_BYTES:
        raise ValueError("response exceeds size limit")
    return body


def _http_get(url: str, headers: dict | None = None,
              params: dict | None = None, timeout: int = 20) -> dict:
    """Simple GET returning {"status": int, "json": ..., "text": ...}.
    Raises on network errors; does NOT raise on 4xx/5xx (check status)."""
    try:
        validate_public_http_url(url)
    except ValueError as error:
        return {"status": 403, "text": str(error), "json": None}
    if params:
        from urllib.parse import urlencode
        sep = "&" if "?" in url else "?"
        url = url + sep + urlencode(params)
    req = Request(url, method="GET")
    if headers:
        for k, v in headers.items():
            req.add_header(k, v)
    try:
        with _open_url(req, timeout=timeout) as resp:
            body = _read_limited(resp).decode("utf-8", errors="replace")
            status = resp.status_code
    except requests.RequestException as e:
        status = e.response.status_code if e.response is not None else 502
        body = _read_limited(e.response).decode("utf-8", errors="replace") if e.response is not None else ""
    result = {"status": status, "text": body}
    try:
        result["json"] = json.loads(body)
    except (json.JSONDecodeError, ValueError):
        result["json"] = None
    return result


def _find_github_token() -> str | None:
    """Find GitHub token from env or git-credentials."""
    if tok := os.environ.get("GITHUB_TOKEN"):
        return tok
    if tok := os.environ.get("GH_TOKEN"):
        return tok
    cred_path = os.path.expanduser("~/.git-credentials")
    if os.path.isfile(cred_path):
        try:
            with open(cred_path) as f:
                for line in f:
                    line = line.strip()
                    if "github.com" in line:
                        # Format: https://user:token@github.com
                        match = re.search(r'://[^:]+:([^@]+)@github\.com', line)
                        if match:
                            return match.group(1)
        except Exception:
            pass
    return None


def _gh_headers(token: str | None) -> dict:
    headers = {"Accept": "application/vnd.github+json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


_REF_PATTERNS = [
    (r'(?:^|[\s(])(?:([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+))?#(\d+)(?=[\s).,;:!?\']|$)', 'issue_ref'),
    (r'(?:^|[\s(])GH-(\d+)(?=[\s).,;:!?\']|$)', 'gh_ref'),
    (r'https?://github\.com/([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)/(issues|pull|discussions)/(\d+)(?:#[^\s)]*)?', 'github_url'),
    (r'https?://github\.com/([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)/commit/([0-9a-f]{7,40})', 'commit_url'),
    (r'(?:^|[\s(])([0-9a-f]{40})(?=[\s).,;:!?\']|$)', 'full_sha'),
    (r'(?i)(?:duplicate\s+of|duplicates?|dup(?:licate)?(?:\s+of)?)\s+#(\d+)', 'duplicate'),
    (r'(?i)(?:duplicate\s+of|duplicates?)\s+https?://github\.com/([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)/(issues|pull)/(\d+)', 'duplicate_url'),
    (r'(?i)(?:see\s+also|related(?:\s+to)?|fixes|closes|resolves|refs?)\s+#(\d+)', 'related_ref'),
    (r'(?<!\S)(https?://(?!github\.com)[^\s<>\[\]()]+)', 'external_url'),
]


def extract_refs(text: str, repo_context: str = "") -> list:
    """Extract structured references from text.

    Args:
        text: The text to scan for references.
        repo_context: Default "owner/repo" for bare #123 references.

    Returns:
        List of {"type": ..., "url": ..., "context": ...} dicts.
    """
    if not text:
        return []

    refs = []
    seen_urls = set()

    def _add(ref_type: str, url: str, context: str = ""):
        canon = url.rstrip("/")
        if canon not in seen_urls:
            seen_urls.add(canon)
            refs.append({"type": ref_type, "url": url, "context": context})

    for pattern, kind in _REF_PATTERNS:
        for m in re.finditer(pattern, text, re.MULTILINE):
            # Get surrounding context (up to 80 chars around match)
            start = max(0, m.start() - 40)
            end = min(len(text), m.end() + 40)
            ctx = text[start:end].replace("\n", " ").strip()

            if kind == 'issue_ref':
                repo = m.group(1) or repo_context
                num = m.group(2)
                if repo:
                    url = f"https://github.com/{repo}/issues/{num}"
                    _add("issue", url, ctx)

            elif kind == 'gh_ref':
                num = m.group(1)
                if repo_context:
                    url = f"https://github.com/{repo_context}/issues/{num}"
                    _add("issue", url, ctx)

            elif kind == 'github_url':
                repo = m.group(1)
                url_type = m.group(2)  # issues, pull, discussions
                num = m.group(3)
                full_url = f"https://github.com/{repo}/{url_type}/{num}"
                ref_type = {"issues": "issue", "pull": "pr",
                            "discussions": "discussion"}.get(url_type, "issue")
                _add(ref_type, full_url, ctx)

            elif kind == 'commit_url':
                repo = m.group(1)
                sha = m.group(2)
                url = f"https://github.com/{repo}/commit/{sha}"
                _add("commit", url, ctx)

            elif kind == 'full_sha':
                sha = m.group(1)
                if repo_context:
                    url = f"https://github.com/{repo_context}/commit/{sha}"
                    _add("commit", url, ctx)

            elif kind == 'duplicate':
                num = m.group(1)
                if repo_context:
                    url = f"https://github.com/{repo_context}/issues/{num}"
                    _add("duplicate", url, ctx)

            elif kind == 'duplicate_url':
                repo = m.group(1)
                url_type = m.group(2)
                num = m.group(3)
                url = f"https://github.com/{repo}/{url_type}/{num}"
                _add("duplicate", url, ctx)

            elif kind == 'related_ref':
                num = m.group(1)
                if repo_context:
                    url = f"https://github.com/{repo_context}/issues/{num}"
                    _add("related", url, ctx)

            elif kind == 'external_url':
                url = m.group(1).rstrip(".,;:!?")
                # Skip image URLs and common non-reference URLs
                if not re.search(r'\.(png|jpg|jpeg|gif|svg|ico|webp)(\?|$)', url, re.I):
                    _add("url", url, ctx)

    return refs


def _detect_platform(url: str) -> str:
    """Detect platform from URL."""
    host = urlparse(url).netloc.lower()
    if "v2ex.com" in host:
        return "v2ex"
    if "news.ycombinator.com" in host:
        return "hn"
    if "github.com" in host:
        return "github"
    if "reddit.com" in host:
        return "reddit"
    return "web"


def _extract_links_from_html(html: str, base_url: str = "") -> list:
    """Extract links from HTML with anchor_text and surrounding_text.

    Returns list of {"url": ..., "anchor": ..., "context": ...}
    Must be called BEFORE stripping tags.
    """
    links = []
    seen = set()

    try:
        from bs4 import BeautifulSoup
        from urllib.parse import urljoin
    except Exception:
        return links

    # Strip noisy sections first (nav, footer, ads)
    clean = re.sub(r'<(nav|footer|header|aside)[^>]*>.*?</\1>', '', html,
                   flags=re.DOTALL | re.IGNORECASE)
    clean = re.sub(r'<script[^>]*>.*?</script>', '', clean, flags=re.DOTALL | re.IGNORECASE)
    clean = re.sub(r'<style[^>]*>.*?</style>', '', clean, flags=re.DOTALL | re.IGNORECASE)

    soup = BeautifulSoup(clean, 'lxml')

    for tag in soup.find_all('a', href=True):
        href = (tag.get('href') or '').strip()
        anchor = tag.get_text(separator=' ', strip=True)
        anchor = re.sub(r'\s+', ' ', anchor)

        # Skip empty anchors, images-only, javascript links
        if not href or not anchor or len(anchor) < 2:
            continue
        if href.startswith('javascript:'):
            continue

        resolved = urljoin(base_url, href)

        # Skip non-http links (mailto:, tel:, etc.)
        if not resolved.startswith('http'):
            continue

        # Skip image/asset URLs
        if re.search(r'\.(png|jpg|jpeg|gif|svg|ico|webp|css|js)(\?|$)', resolved, re.I):
            continue

        canon = resolved.rstrip('/')
        if canon in seen:
            continue
        seen.add(canon)

        parent_text = ""
        if tag.parent:
            parent_text = tag.parent.get_text(separator=' ', strip=True)
        context = re.sub(r'\s+', ' ', parent_text).strip()[:200]

        links.append({"url": resolved, "anchor": anchor, "context": context})

    return links


def fetch_web_page(url: str) -> dict:
    """Fetch a generic web page and extract references with anchor context."""
    result = {
        "url": url,
        "type": "web_page",
        "title": "",
        "body": "",
        "state": None,
        "labels": [],
        "comments": [],
        "refs": [],
        "links": [],  # enriched links with anchor_text + context
        "metadata": {},
    }

    try:
        validate_public_http_url(url)
        req = Request(url, method="GET", headers={
            "User-Agent": "Mozilla/5.0 (compatible; fetch-thread/1.0)"
        })
        with _open_url(req, timeout=20) as resp:
            html = _read_limited(resp).decode("utf-8", errors="replace")

        # Extract title
        title_match = re.search(r'<title[^>]*>(.*?)</title>', html, re.DOTALL | re.IGNORECASE)
        if title_match:
            result["title"] = title_match.group(1).strip()

        # Extract enriched links BEFORE stripping tags
        result["links"] = _extract_links_from_html(html, base_url=url)

        body_text = ""

        # Layer 1: trafilatura extraction (preferred)
        try:
            import trafilatura
            extracted = trafilatura.extract(
                html,
                include_links=True,
                include_comments=False,
            )
            if extracted:
                body_text = re.sub(r'\s+', ' ', extracted).strip()
        except Exception:
            pass

        # Layer 2: BeautifulSoup fallback when extraction is missing/too short
        if len(body_text) < 200:
            try:
                from bs4 import BeautifulSoup
                soup = BeautifulSoup(html, 'lxml')
                bs_text = soup.get_text(separator=' ')
                bs_text = re.sub(r'\s+', ' ', bs_text).strip()
                if bs_text:
                    body_text = bs_text
            except Exception:
                pass

        # Layer 3: legacy regex fallback
        if not body_text:
            text = re.sub(r'<script[^>]*>.*?</script>', '', html, flags=re.DOTALL | re.IGNORECASE)
            text = re.sub(r'<style[^>]*>.*?</style>', '', text, flags=re.DOTALL | re.IGNORECASE)
            text = re.sub(r'<[^>]+>', ' ', text)
            body_text = re.sub(r'\s+', ' ', text).strip()

        # Truncate to reasonable size
        result["body"] = body_text[:10000]

        # Extract refs only from cleaned body text (reduce HTML noise)
        result["refs"] = extract_refs(result["body"])

    except Exception as e:
        result["error"] = f"Failed to fetch: {e}"

    return result


def format_markdown(data: dict) -> str:
    """Format fetch result as readable markdown."""
    lines = []
    lines.append(f"# {data.get('title', 'Untitled')}")
    lines.append(f"URL: {data['url']}")

    meta = data.get("metadata", {})
    if meta:
        parts = []
        if meta.get("author"):
            parts.append(f"Author: @{meta['author']}")
        if data.get("state"):
            parts.append(f"State: {data['state']}")
        if meta.get("created"):
            parts.append(f"Created: {meta['created']}")
        if meta.get("comment_count"):
            parts.append(f"Comments: {meta['comment_count']}")
        if parts:
            lines.append(" | ".join(parts))

    if data.get("labels"):
        lines.append(f"Labels: {', '.join(data['labels'])}")

    lines.append("")

    if data.get("body"):
        lines.append("## Body")
        lines.append(data["body"][:5000])
        lines.append("")

    if data.get("comments"):
        lines.append(f"## Comments ({len(data['comments'])})")
        for i, c in enumerate(data["comments"], 1):
            lines.append(f"### Comment {i} — @{c.get('author', '?')} ({c.get('date', '?')})")
            body = c.get("body", "")
            # Truncate very long comments
            if len(body) > 2000:
                body = body[:2000] + "\n... (truncated)"
            lines.append(body)
            if c.get("reactions"):
                lines.append(f"Reactions: {c['reactions']}")
            lines.append("")

    if data.get("refs"):
        lines.append(f"## References ({len(data['refs'])})")
        for ref in data["refs"]:
            ctx = f" — {ref['context']}" if ref.get("context") else ""
            lines.append(f"- [{ref['type']}] {ref['url']}{ctx}")
        lines.append("")

    if data.get("error"):
        lines.append(f"## Error\n{data['error']}")

    return "\n".join(lines)
