"""V2EX, Hacker News and Reddit platform adapters."""
import re
from urllib.parse import urlparse
from html import unescape
import fetch_utils as _utils
_http_get=_utils._http_get
extract_refs=_utils.extract_refs
fetch_web_page=_utils.fetch_web_page


def fetch_v2ex(url: str) -> dict:
    """Fetch a V2EX topic via API and extract structured content."""
    result = {
        "url": url,
        "type": "v2ex_topic",
        "title": "",
        "body": "",
        "state": None,
        "labels": [],
        "comments": [],
        "refs": [],
        "links": [],
        "metadata": {},
    }

    # Extract topic ID from URL: v2ex.com/t/123456
    m = re.search(r'v2ex\.com/t/(\d+)', url)
    if not m:
        result["error"] = "Cannot parse V2EX topic ID from URL"
        return result

    topic_id = m.group(1)

    try:
        # Try V2EX API v1 (no auth required)
        topic_data = _http_get(
            f"https://www.v2ex.com/api/topics/show.json?id={topic_id}",
            headers={"User-Agent": "fetch-thread/1.0"})

        if topic_data["status"] == 200 and topic_data["json"]:
            topics = topic_data["json"]
            topic = topics[0] if isinstance(topics, list) and topics else {}
            result["title"] = topic.get("title", "")
            result["body"] = topic.get("content", "")
            result["metadata"] = {
                "author": topic.get("member", {}).get("username", ""),
                "created": topic.get("created", ""),
                "reply_count": topic.get("replies", 0),
                "node": topic.get("node", {}).get("name", ""),
            }

            # Replies via v1 API
            replies_data = _http_get(
                f"https://www.v2ex.com/api/replies/show.json?topic_id={topic_id}",
                headers={"User-Agent": "fetch-thread/1.0"})
            if replies_data["status"] == 200 and replies_data["json"]:
                for r in (replies_data["json"] or []):
                    result["comments"].append({
                        "author": r.get("member", {}).get("username", ""),
                        "date": r.get("created", ""),
                        "body": r.get("content", ""),
                    })

            all_text = result["body"] + " " + " ".join(c["body"] for c in result["comments"])
            result["refs"] = extract_refs(all_text)
        else:
            raise Exception(f"V2EX API returned {topic_data['status']}")

    except Exception as e:
        result["error"] = f"V2EX API failed: {e}, falling back to web fetch"
        fallback = fetch_web_page(url)
        result["title"] = result["title"] or fallback.get("title", "")
        result["body"] = fallback.get("body", "")
        result["links"] = fallback.get("links", [])
        result["refs"] = fallback.get("refs", [])

    return result


def fetch_hn(url: str) -> dict:
    """Fetch a Hacker News item via Algolia API (no auth required)."""
    result = {
        "url": url,
        "type": "hn_item",
        "title": "",
        "body": "",
        "state": None,
        "labels": [],
        "comments": [],
        "refs": [],
        "links": [],
        "metadata": {},
    }

    # Extract item ID: news.ycombinator.com/item?id=12345
    m = re.search(r'[?&]id=(\d+)', url)
    if not m:
        result["error"] = "Cannot parse HN item ID from URL"
        return result

    item_id = m.group(1)

    try:
        data = _http_get(
            f"https://hn.algolia.com/api/v1/items/{item_id}",
            headers={"User-Agent": "fetch-thread/1.0"})

        if data["status"] != 200 or not data["json"]:
            raise Exception(f"HN API returned {data['status']}")

        item = data["json"]
        result["title"] = item.get("title", "") or item.get("story_title", "")
        result["body"] = item.get("text", "") or item.get("url", "")
        result["metadata"] = {
            "author": item.get("author", ""),
            "created": item.get("created_at", ""),
            "score": item.get("points", 0),
            "comment_count": item.get("num_comments", 0),
            "type": item.get("type", ""),
        }

        from html import unescape

        def _parse_hn_comment(node: dict, depth: int = 0) -> dict:
            body = unescape(re.sub(r'<[^>]+>', ' ', node.get("text", "") or ""))
            body = re.sub(r'\s+', ' ', body).strip()
            c = {
                "author": node.get("author", ""),
                "date": node.get("created_at", ""),
                "body": body,
                "depth": depth,
            }
            children = [
                _parse_hn_comment(ch, depth + 1)
                for ch in (node.get("children") or [])
                if ch.get("author")
            ]
            if children:
                c["replies"] = children
            return c

        def _flatten_comments(nodes: list, depth: int = 0, max_total: int = 200) -> list:
            flat = []
            for node in nodes:
                if len(flat) >= max_total:
                    break
                if node.get("author"):
                    flat.append(_parse_hn_comment(node, depth))
            return flat

        children = item.get("children") or []
        result["comments_tree"] = _flatten_comments(children, depth=0, max_total=200)
        # backward-compat flat list (top-level only, max 50)
        result["comments"] = [
            {"author": c["author"], "date": c["date"], "body": c["body"]}
            for c in result["comments_tree"][:50]
        ]

        all_text = result["body"] + " " + " ".join(c["body"] for c in result["comments"])
        result["refs"] = extract_refs(all_text)

    except Exception as e:
        result["error"] = f"HN API failed: {e}, falling back to web fetch"
        fallback = fetch_web_page(url)
        result["title"] = result["title"] or fallback.get("title", "")
        result["body"] = fallback.get("body", "")
        result["links"] = fallback.get("links", [])
        result["refs"] = fallback.get("refs", [])

    return result


def fetch_reddit(url: str, max_comments: int = 200) -> dict:
    """Fetch a Reddit post + comment tree via .json endpoint (no auth required)."""
    result = {
        "url": url,
        "type": "reddit_post",
        "title": "",
        "body": "",
        "state": None,
        "labels": [],
        "comments": [],
        "comments_tree": [],
        "refs": [],
        "links": [],
        "metadata": {},
    }

    # Build .json URL: strip query/fragment, append .json
    try:
        parsed = urlparse(url)
        path = parsed.path.rstrip("/")
        json_url = f"https://www.reddit.com{path}.json?limit=500&depth=4"
    except Exception as e:
        result["error"] = f"Failed to build Reddit JSON URL: {e}"
        return result

    try:
        data = _http_get(json_url, headers={
            "User-Agent": "fetch-thread/1.0 (research bot)",
            "Accept": "application/json",
        })

        if data["status"] != 200 or not data["json"]:
            raise Exception(f"Reddit API returned {data['status']}")

        listing = data["json"]
        # Reddit returns [post_listing, comments_listing]
        if not isinstance(listing, list) or len(listing) < 1:
            raise Exception("Unexpected Reddit JSON structure")

        post_data = listing[0]["data"]["children"][0]["data"]
        result["title"] = post_data.get("title", "")
        result["body"] = post_data.get("selftext", "") or post_data.get("url", "")
        result["metadata"] = {
            "author": post_data.get("author", ""),
            "created": post_data.get("created_utc", ""),
            "score": post_data.get("score", 0),
            "upvote_ratio": post_data.get("upvote_ratio", 0),
            "comment_count": post_data.get("num_comments", 0),
            "subreddit": post_data.get("subreddit", ""),
            "flair": post_data.get("link_flair_text", ""),
        }

        from html import unescape

        def _parse_comment(node: dict, depth: int = 0) -> dict | None:
            if node.get("kind") != "t1":
                return None
            d = node["data"]
            body = unescape(d.get("body", "") or "")
            c = {
                "author": d.get("author", ""),
                "date": d.get("created_utc", ""),
                "score": d.get("score", 0),
                "body": body,
                "depth": depth,
            }
            replies_data = d.get("replies")
            if isinstance(replies_data, dict):
                children = replies_data.get("data", {}).get("children", [])
                sub = [_parse_comment(ch, depth + 1) for ch in children if depth < 4]
                sub = [x for x in sub if x]
                if sub:
                    c["replies"] = sub
            return c

        comments_raw = listing[1]["data"]["children"] if len(listing) > 1 else []
        tree = [_parse_comment(n) for n in comments_raw]
        tree = [c for c in tree if c]

        # cap total nodes
        def _flatten(nodes, acc):
            for n in nodes:
                if len(acc) >= max_comments:
                    return
                acc.append(n)
                _flatten(n.get("replies", []), acc)

        flat = []
        _flatten(tree, flat)

        result["comments_tree"] = tree
        result["comments"] = [
            {"author": c["author"], "date": c["date"], "body": c["body"]}
            for c in flat[:max_comments]
        ]

        all_text = result["body"] + " " + " ".join(c["body"] for c in result["comments"])
        result["refs"] = extract_refs(all_text)

    except Exception as e:
        result["error"] = f"Reddit API failed: {e}, falling back to web fetch"
        fallback = fetch_web_page(url)
        result["title"] = result["title"] or fallback.get("title", "")
        result["body"] = fallback.get("body", "")
        result["links"] = fallback.get("links", [])
        result["refs"] = fallback.get("refs", [])

    return result
