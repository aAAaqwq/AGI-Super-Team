#!/usr/bin/env python3
"""Pluggable search providers for multi-websearch.

Provider credentials stay outside the skill: environment variables or the existing
OpenClaw search.json. Custom providers are command adapters described by
config/sources.example.json.
"""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import urlparse

import requests

TIMEOUT_SECONDS = 25


def valid_http_url(url):
    if not isinstance(url, str):
        return False
    try:
        parsed = urlparse(url)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except ValueError:
        return False


def result(title, url, snippet, source, published_date=""):
    if not valid_http_url(url):
        return None
    return {
        "title": str(title or ""),
        "url": url,
        "snippet": str(snippet or ""),
        "published_date": str(published_date or ""),
        "source": source,
    }


def search_perplexity(query, key, num=5, freshness=None):
    payload = {"query": query, "max_results": num}
    if freshness:
        payload["search_recency_filter"] = {
            "pd": "day", "pw": "week", "pm": "month", "py": "year",
        }.get(freshness, "month")

    response = requests.post(
        "https://api.perplexity.ai/search",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        json=payload,
        timeout=TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        data = {}
    results = []
    for item in data.get("results") or []:
        if not isinstance(item, dict):
            continue
        normalized = result(
            title=item.get("title"), url=item.get("url"),
            snippet=item.get("snippet") or "",
            source="perplexity",
            published_date=item.get("date") or item.get("last_updated") or "",
        )
        if normalized:
            results.append(normalized)
    # Perplexity Search returns web results, not a generated answer.
    return {"results": results[:num], "answer": ""}


def search_brave(query, key, num=5, freshness=None):
    """Use Brave Search's subscription-token header and normalize web results."""
    params = {"q": query, "count": min(max(num, 1), 20)}
    if freshness:
        params["freshness"] = freshness
    response = requests.get(
        "https://api.search.brave.com/res/v1/web/search",
        headers={
            "Accept": "application/json",
            "Accept-Encoding": "gzip",
            "X-Subscription-Token": key,
        },
        params=params,
        timeout=TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        return {"results": [], "answer": ""}
    web = data.get("web") or {}
    raw_results = web.get("results") or [] if isinstance(web, dict) else []
    results = []
    for item in raw_results:
        if not isinstance(item, dict):
            continue
        normalized = result(
            title=item.get("title"), url=item.get("url"),
            snippet=item.get("description") or "",
            source="brave", published_date=item.get("age") or item.get("published_date") or "",
        )
        if normalized:
            results.append(normalized)
    return {"results": results[:num], "answer": ""}


def search_keenable(query, key="", num=5, freshness=None):
    payload = {"query": query, "max_results": num}
    if freshness:
        days = {"pd": 1, "pw": 7, "pm": 30, "py": 365}.get(freshness)
        if days:
            payload["published_after"] = (
                datetime.now(timezone.utc) - timedelta(days=days)
            ).date().isoformat()
    headers = {"Content-Type": "application/json"}
    if key:
        endpoint = "https://api.keenable.ai/v1/search"
        headers["X-API-Key"] = key
    else:
        endpoint = "https://api.keenable.ai/v1/search/public"
        headers["X-Keenable-Title"] = "multi-websearch"
    response = requests.post(
        endpoint, headers=headers, json=payload, timeout=TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        return {"results": [], "answer": ""}
    results = []
    for item in data.get("results") or []:
        if not isinstance(item, dict):
            continue
        normalized = result(
            title=item.get("title"), url=item.get("url"),
            snippet=item.get("snippet") or "", source="keenable",
            published_date=item.get("published_at") or "",
        )
        if normalized:
            results.append(normalized)
    return {"results": results[:num], "answer": ""}


def search_firecrawl(query, key, num=5, freshness=None):
    payload = {
        "query": query,
        "limit": num,
        "sources": ["web"],
        "scrapeOptions": {"formats": ["markdown"], "onlyMainContent": True},
    }
    response = requests.post(
        "https://api.firecrawl.dev/v2/search",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        json=payload,
        timeout=TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    data = response.json()
    if data.get("success") is False:
        raise RuntimeError(data.get("error") or "Firecrawl search failed")
    web_results = data.get("data", data).get("web") or []
    results = []
    for item in web_results:
        normalized = result(
            title=item.get("title"), url=item.get("url"),
            snippet=item.get("description") or item.get("markdown") or "",
            source="firecrawl", published_date=item.get("publishedDate") or "",
        )
        if normalized:
            results.append(normalized)
    return {"results": results[:num], "answer": ""}


def search_custom(spec, query, num=5, freshness=None, env_file=None):
    """Run a JSON-in/JSON-out command adapter; the config owns its semantics."""
    command = spec.get("command")
    if not isinstance(command, list) or not command or not all(isinstance(x, str) for x in command):
        raise ValueError("custom source command must be a non-empty string array")
    available_env = {**os.environ, **(env_file or {})}
    timeout_value = available_env.get(spec.get("timeout_env", ""), "")
    if timeout_value:
        timeout = float(timeout_value)
    else:
        timeout = spec.get("timeout", 30)

    if not isinstance(timeout, (int, float)) or timeout <= 0:
        raise ValueError("custom source timeout must be a positive number")

    environment = {
        name: re.sub(
            r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}",
            lambda match: available_env.get(match.group(1), ""),
            str(value),
        )
        for name, value in (spec.get("env") or {}).items()
    }
    child_environment = {
        name: value for name, value in {
            "PATH": os.environ.get("PATH", ""),
            "HOME": os.environ.get("HOME", ""),
            "LANG": os.environ.get("LANG", "C.UTF-8"),
            "LC_ALL": os.environ.get("LC_ALL", "C.UTF-8"),
        }.items() if value
    }
    child_environment.update(environment)
    request = {"query": query, "num": num, "freshness": freshness}
    try:
        completed = subprocess.run(
            command,
            input=json.dumps(request, ensure_ascii=False),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=child_environment,
        )
    except subprocess.TimeoutExpired:
        return {"results": []}
    if completed.returncode != 0:
        stderr = completed.stderr.strip().splitlines()
        detail = stderr[-1] if stderr else f"exit code {completed.returncode}"
        raise RuntimeError(detail[:300])

    try:
        data = json.loads(completed.stdout)
    except (json.JSONDecodeError, ValueError):
        return {"results": []}
    if isinstance(data, list):
        data = {"results": data}
    if not isinstance(data, dict):
        raise ValueError("custom source JSON must be an object or array")
    raw_results = data.get("results") or []
    if not isinstance(raw_results, list):
        raise ValueError("custom source results must be an array")

    results = []
    for item in raw_results:
        if not isinstance(item, dict):
            continue
        normalized = result(
            title=item.get("title"), url=item.get("url"),
            snippet=item.get("snippet") or item.get("content") or "",
            source=spec["id"], published_date=item.get("published_date") or "",
        )
        if normalized:
            results.append(normalized)
    return {"results": results[:num], "answer": data.get("answer") or ""}


BUILTIN_SOURCES = ("exa", "brave", "keenable", "tavily", "grok", "perplexity", "firecrawl")


def source_status(keys, custom_sources=None):
    custom_sources = custom_sources or []
    availability = {name: bool(keys.get(name)) for name in BUILTIN_SOURCES}
    availability["keenable"] = bool(keys.get("keenable") or keys.get("keenable_public"))
    availability["grok"] = bool(keys.get("grok_key") and keys.get("grok_url"))
    configured = [name for name in BUILTIN_SOURCES if availability[name]]
    configured.extend(spec["id"] for spec in custom_sources if spec.get("enabled", True))
    skipped = [name for name in BUILTIN_SOURCES if not availability[name]]
    skipped.extend(spec["id"] for spec in custom_sources if not spec.get("enabled", True))
    return {
        "configured_sources": configured,
        "skipped_sources": skipped,
        "custom_sources": [spec["id"] for spec in custom_sources],
    }


def fetch_balances(keys):
    """Return balances only for APIs that actually expose them."""
    balances = {}
    if keys.get("tavily"):
        try:
            response = requests.get(
                "https://api.tavily.com/usage",
                headers={"Authorization": f"Bearer {keys['tavily']}"},
                timeout=15,
            )
            response.raise_for_status()
            data = response.json()
            if not isinstance(data, dict):
                raise ValueError("invalid balance response")
            usage = data.get("key", data)
            if not isinstance(usage, dict):
                raise ValueError("invalid key balance response")
            total = usage.get("limit")
            if total is None:
                total = usage.get("total")
            used = usage.get("usage")
            if used is None:
                used = usage.get("used")
            if total is not None and used is not None:
                balances["tavily"] = max(0, float(total) - float(used))
        except (requests.RequestException, ValueError, TypeError) as error:
            print(f"[tavily] balance error: {error}", file=__import__("sys").stderr)
    if keys.get("firecrawl"):
        try:
            response = requests.get(
                "https://api.firecrawl.dev/v2/team/credit-usage",
                headers={"Authorization": f"Bearer {keys['firecrawl']}"},
                timeout=15,
            )
            response.raise_for_status()
            data = response.json()
            if not isinstance(data, dict):
                raise ValueError("invalid balance response")
            nested = data.get("data")
            remaining = data.get("remainingCredits")
            if remaining is None and isinstance(nested, dict):
                remaining = nested.get("remainingCredits")
            if remaining is not None:
                balances["firecrawl"] = float(remaining)
        except (requests.RequestException, ValueError, TypeError) as error:
            print(f"[firecrawl] balance error: {error}", file=__import__("sys").stderr)
    if keys.get("keenable"):
        try:
            response = requests.get(
                "https://api.keenable.ai/v1/billing",
                headers={"X-API-Key": keys["keenable"]},
                timeout=15,
            )
            response.raise_for_status()
            data = response.json()
            available = (
                data.get("account", {}).get("balance", {}).get("available")
                if isinstance(data, dict) else None
            )
            if isinstance(available, dict):
                available = available.get("amount")
            if available is not None:
                balances["keenable"] = float(available)
        except (requests.RequestException, ValueError, TypeError, AttributeError) as error:
            print(f"[keenable] balance error: {error}", file=__import__("sys").stderr)
    return balances


def load_custom_sources(path=None):
    config_path = Path(path) if path else Path(__file__).resolve().parents[1] / "config" / "sources.json"
    if not config_path.exists():
        return []
    data = json.loads(config_path.read_text(encoding="utf-8"))
    specs = data.get("sources", []) if isinstance(data, dict) else data
    if not isinstance(specs, list):
        raise ValueError("sources config must contain a sources array")
    ids = set()
    validated = []
    for spec in specs:
        if not isinstance(spec, dict):
            raise ValueError("each custom source must be an object")
        source_id = spec.get("id")
        if not isinstance(source_id, str) or not re.fullmatch(r"[a-z][a-z0-9_-]*", source_id):
            raise ValueError("custom source id must be lowercase letters, digits, _ or -")
        if source_id in ids or source_id in BUILTIN_SOURCES:
            raise ValueError(f"duplicate or reserved source id: {source_id}")
        if spec.get("enabled", True):
            command = spec.get("command")
            if not isinstance(command, list) or not command or not all(isinstance(x, str) for x in command):
                raise ValueError(f"{source_id}: command must be a non-empty string array")
        ids.add(source_id)
        validated.append(spec)
    return validated


def main():
    parser = argparse.ArgumentParser(description="Show multi-websearch source availability")
    parser.add_argument("--config", help="Custom source config path")
    args = parser.parse_args()
    specs = load_custom_sources(args.config)
    keys = {}
    for name in BUILTIN_SOURCES:
        env_name = {"grok": "GROK_API_KEY"}.get(name, f"{name.upper()}_API_KEY")
        if os.environ.get(env_name):
            keys[name] = True
    print(json.dumps(source_status(keys, specs), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
