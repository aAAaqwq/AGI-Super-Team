"""Follow references from URLs returned by multi-websearch."""

import concurrent.futures
import importlib.util
from pathlib import Path


def _load_fetch_thread():
    path = Path(__file__).with_name("fetch_thread.py")
    if not path.exists():
        return None
    spec = importlib.util.spec_from_file_location("fetch_thread", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _fetch_one(fetch_thread, url):
    try:
        github = fetch_thread._parse_github_url(url)
        token = fetch_thread._find_github_token()
        if github and github["type"] in ("issue", "pr"):
            data = fetch_thread.fetch_github_issue(
                github["owner"], github["repo"], github["number"],
                token, max_comments=50,
            )
        else:
            data = fetch_thread.fetch_web_page(url)
        return {
            "source_url": url,
            "refs": data.get("refs", []),
            "ref_count": len(data.get("refs", [])),
            **({"error": data["error"]} if data.get("error") else {}),
        }
    except Exception as error:
        return {"source_url": url, "refs": [], "ref_count": 0, "error": str(error)}


def extract_refs(urls):
    fetch_thread = _load_fetch_thread()
    if fetch_thread is None:
        return [{"error": "fetch_thread module not available"}]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(_fetch_one, fetch_thread, url) for url in urls[:20]]
        return [future.result() for future in concurrent.futures.as_completed(futures)]
