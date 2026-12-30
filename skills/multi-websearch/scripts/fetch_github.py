"""GitHub issue, pull request and timeline fetchers."""
import sys
from urllib.parse import urlparse
import fetch_utils as _utils
_http_get=_utils._http_get
_gh_headers=_utils._gh_headers
extract_refs=_utils.extract_refs


def _parse_github_url(url: str) -> dict | None:
    """Parse a GitHub URL into components.
    Returns {"owner", "repo", "type", "number"} or None."""
    parsed = urlparse(url)
    if parsed.hostname not in ("github.com", "www.github.com"):
        return None
    parts = [p for p in parsed.path.strip("/").split("/") if p]
    if len(parts) < 4:
        return None
    owner, repo = parts[0], parts[1]
    url_type = parts[2]  # issues, pull, discussions
    try:
        number = int(parts[3])
    except (ValueError, IndexError):
        return None
    type_map = {"issues": "issue", "pull": "pr", "discussions": "discussion"}
    gh_type = type_map.get(url_type)
    if not gh_type:
        return None
    return {"owner": owner, "repo": repo, "type": gh_type, "number": number}


def fetch_github_issue(owner: str, repo: str, number: int,
                       token: str | None, max_comments: int = 100) -> dict:
    """Fetch a GitHub issue with all comments via REST API."""
    base = f"https://api.github.com/repos/{owner}/{repo}"
    headers = _gh_headers(token)
    result = {
        "url": f"https://github.com/{owner}/{repo}/issues/{number}",
        "type": "github_issue",
        "title": "",
        "body": "",
        "state": "",
        "labels": [],
        "comments": [],
        "refs": [],
        "metadata": {},
    }
    repo_ctx = f"{owner}/{repo}"

    # Fetch issue
    try:
        r = _http_get(f"{base}/issues/{number}", headers=headers, timeout=20)
        if r["status"] >= 400:
            result["error"] = f"GitHub API {r['status']}: {r['text'][:200]}"
            return result
        issue = r["json"]
    except Exception as e:
        result["error"] = f"Failed to fetch issue: {e}"
        return result

    # Check if it's actually a PR (GitHub API returns PRs via /issues/ too)
    if issue.get("pull_request"):
        result["type"] = "github_pr"
        result["url"] = f"https://github.com/{owner}/{repo}/pull/{number}"

    result["title"] = issue.get("title", "")
    result["body"] = issue.get("body", "") or ""
    result["state"] = issue.get("state", "")
    if issue.get("pull_request", {}).get("merged_at"):
        result["state"] = "merged"
    result["labels"] = [l.get("name", "") for l in issue.get("labels", [])]
    result["metadata"] = {
        "author": issue.get("user", {}).get("login", ""),
        "created": issue.get("created_at", ""),
        "updated": issue.get("updated_at", ""),
        "comment_count": issue.get("comments", 0),
        "reactions": _extract_reactions(issue.get("reactions", {})),
    }

    # Extract refs from body
    all_text = result["body"]

    # Fetch comments (paginated)
    page = 1
    per_page = min(max_comments, 100)
    fetched = 0
    while fetched < max_comments:
        try:
            r = _http_get(
                f"{base}/issues/{number}/comments",
                headers=headers,
                params={"page": page, "per_page": per_page},
                timeout=20,
            )
            if r["status"] >= 400:
                print(f"[fetch-thread] comment page {page} error: HTTP {r['status']}", file=sys.stderr)
                break
            comments = r["json"]
        except Exception as e:
            print(f"[fetch-thread] comment page {page} error: {e}", file=sys.stderr)
            break

        if not comments:
            break

        for c in comments:
            body = c.get("body", "") or ""
            result["comments"].append({
                "author": c.get("user", {}).get("login", ""),
                "date": c.get("created_at", ""),
                "body": body,
                "reactions": _extract_reactions(c.get("reactions", {})),
            })
            all_text += "\n" + body
            fetched += 1
            if fetched >= max_comments:
                break

        if len(comments) < per_page:
            break
        page += 1

    # If it's a PR, also fetch review comments
    if result["type"] == "github_pr":
        try:
            r = _http_get(
                f"{base}/pulls/{number}/reviews",
                headers=headers,
                params={"per_page": 50},
                timeout=20,
            )
            if r["status"] < 400 and r["json"]:
                for review in r["json"]:
                    body = review.get("body", "") or ""
                    if body.strip():
                        result["comments"].append({
                            "author": review.get("user", {}).get("login", ""),
                            "date": review.get("submitted_at", ""),
                            "body": f"[Review: {review.get('state', 'COMMENTED')}] {body}",
                            "reactions": {},
                        })
                        all_text += "\n" + body
        except Exception:
            pass  # Non-critical

    # Extract all refs from combined text
    result["refs"] = extract_refs(all_text, repo_ctx)

    # Also check for timeline events (duplicate markers, cross-references)
    _enrich_with_timeline(owner, repo, number, token, result, repo_ctx)

    return result


def _extract_reactions(reactions: dict) -> dict:
    """Extract non-zero reaction counts."""
    keys = ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"]
    return {k: reactions.get(k, 0) for k in keys if reactions.get(k, 0) > 0}


def _enrich_with_timeline(owner: str, repo: str, number: int,
                          token: str | None, result: dict, repo_ctx: str):
    """Fetch issue timeline events for cross-references and duplicate markers."""
    headers = _gh_headers(token)
    headers["Accept"] = "application/vnd.github.mockingbird-preview+json"
    try:
        r = _http_get(
            f"https://api.github.com/repos/{owner}/{repo}/issues/{number}/timeline",
            headers=headers,
            params={"per_page": 100},
            timeout=20,
        )
        if r["status"] != 200:
            return
        events = r["json"]
    except Exception:
        return

    for event in events:
        etype = event.get("event", "")

        if etype == "cross-referenced":
            source = event.get("source", {}).get("issue", {})
            if source:
                src_repo = source.get("repository", {}).get("full_name", repo_ctx)
                src_num = source.get("number")
                src_type = "pr" if source.get("pull_request") else "issue"
                if src_num:
                    url = f"https://github.com/{src_repo}/{'pull' if src_type == 'pr' else 'issues'}/{src_num}"
                    result["refs"].append({
                        "type": f"cross_ref_{src_type}",
                        "url": url,
                        "context": f"Referenced by {src_repo}#{src_num}: {source.get('title', '')}",
                    })

        elif etype == "marked_as_duplicate":
            # The canonical issue info isn't always in the event, but we already
            # catch "Duplicate of #X" in text extraction
            pass

        elif etype in ("referenced", "connected"):
            commit = event.get("commit_id")
            if commit:
                url = f"https://github.com/{repo_ctx}/commit/{commit}"
                result["refs"].append({
                    "type": "commit",
                    "url": url,
                    "context": f"Referenced in commit {commit[:7]}",
                })

    # Deduplicate refs
    seen = set()
    unique_refs = []
    for ref in result["refs"]:
        key = ref["url"].rstrip("/")
        if key not in seen:
            seen.add(key)
            unique_refs.append(ref)
    result["refs"] = unique_refs
