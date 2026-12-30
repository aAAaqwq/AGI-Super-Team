#!/usr/bin/env python3
"""Fetch full discussion threads and structured references from a URL.

Platform adapters live in fetch_github/fetch_social/fetch_utils; this module
keeps the original public API used by multi-websearch and chain tracking.
"""
import argparse
import json
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import fetch_utils as _utils
import fetch_github as _github
import fetch_social as _social

_http_get = _utils._http_get
_find_github_token = _utils._find_github_token
_gh_headers = _utils._gh_headers
extract_refs = _utils.extract_refs
_detect_platform = _utils._detect_platform
_extract_links_from_html = _utils._extract_links_from_html
fetch_web_page = _utils.fetch_web_page
format_markdown = _utils.format_markdown
_parse_github_url = _github._parse_github_url
fetch_github_issue = _github.fetch_github_issue
fetch_v2ex = _social.fetch_v2ex
fetch_hn = _social.fetch_hn
fetch_reddit = _social.fetch_reddit


def fetch_thread_url(url: str, max_comments: int = 100) -> dict:
    """Detect the platform and fetch the URL through its adapter."""
    platform = _detect_platform(url)
    token = _find_github_token()
    if platform == "github":
        gh = _parse_github_url(url)
        if gh and gh["type"] in ("issue", "pr"):
            return fetch_github_issue(gh["owner"], gh["repo"], gh["number"], token, max_comments)
        data = fetch_web_page(url)
        if gh and gh["type"] == "discussion":
            data["type"] = "github_discussion"
        return data
    if platform == "v2ex":
        return fetch_v2ex(url)
    if platform == "hn":
        return fetch_hn(url)
    if platform == "reddit":
        return fetch_reddit(url, max_comments)
    return fetch_web_page(url)


def main():
    ap = argparse.ArgumentParser(
        description="Fetch full discussion thread + extract references from a URL")
    ap.add_argument("url", help="URL to fetch (GitHub issue/PR/discussion or any web page)")
    ap.add_argument("--max-comments", type=int, default=100,
                    help="Max comments to fetch (default 100)")
    ap.add_argument("--extract-refs-only", action="store_true",
                    help="Only output the extracted references, not full thread")
    ap.add_argument("--format", choices=["json", "markdown"], default="json",
                    help="Output format (default: json)")
    args = ap.parse_args()

    platform = _detect_platform(args.url)
    token = _find_github_token()

    if platform == "github":
        gh = _parse_github_url(args.url)
        if gh and gh["type"] in ("issue", "pr"):
            data = fetch_github_issue(
                gh["owner"], gh["repo"], gh["number"],
                token, args.max_comments)
        elif gh and gh["type"] == "discussion":
            data = fetch_web_page(args.url)
            data["type"] = "github_discussion"
        else:
            data = fetch_web_page(args.url)
    elif platform == "v2ex":
        data = fetch_v2ex(args.url)
    elif platform == "hn":
        data = fetch_hn(args.url)
    elif platform == "reddit":
        data = fetch_reddit(args.url, args.max_comments)
    else:
        data = fetch_web_page(args.url)

    if args.extract_refs_only:
        output = {
            "url": data["url"],
            "type": data["type"],
            "refs": data.get("refs", []),
            "ref_count": len(data.get("refs", [])),
        }
        print(json.dumps(output, ensure_ascii=False, indent=2))
    elif args.format == "markdown":
        print(format_markdown(data))
    else:
        print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
