"""Source routing and failure isolation for multi-websearch."""

import concurrent.futures
import sys

import requests


def run_source(name, query, keys, num, freshness, adapters, include_answer=False,
               custom_sources=None, health=None, env_file=None):
    def run():
        if name == "exa":
            return {"results": adapters["search_exa"](query, keys["exa"], num, freshness), "answer": ""}
        if name == "brave":
            return adapters["providers"].search_brave(query, keys["brave"], num, freshness)
        if name == "keenable":
            return adapters["providers"].search_keenable(query, keys.get("keenable", ""), num, freshness)
        if name == "tavily":
            return adapters["search_tavily"](
                query, keys["tavily"], num,
                include_answer=include_answer, freshness=freshness,
            )
        if name == "grok":
            results = adapters["search_grok"](
                query, keys["grok_url"], keys["grok_key"],
                keys.get("grok_model", "grok-4.1-fast"), num, freshness,
            )
            return {"results": results, "answer": ""}
        if name == "perplexity":
            return adapters["providers"].search_perplexity(query, keys["perplexity"], num, freshness)
        if name == "firecrawl":
            return adapters["providers"].search_firecrawl(query, keys["firecrawl"], num, freshness)
        spec = next(item for item in (custom_sources or []) if item["id"] == name)
        return adapters["providers"].search_custom(spec, query, num, freshness, env_file=env_file)

    try:
        return run()
    except requests.RequestException as error:
        response = getattr(error, "response", None)
        status = getattr(response, "status_code", None)
        body = response.text if response is not None else ""
        detail = f"{body} {error}".lower()
        is_quota = (
            status in (402, 429, 432, 433)
            or any(term in detail for term in (
                "usage limit", "quota", "pay-as-you-go limit", "credit", "payment required",
            ))
        )
        if health:
            # Invalid credentials will not heal by retrying; cool them down too.
            is_auth_error = status in (401, 403)
            cooldown = adapters["health_module"].quota_seconds(
                getattr(response, "headers", {}), body or str(error),
            ) if is_quota or is_auth_error else 0
            health.penalize(name, body[:500] or str(error), cooldown)
        print(f"[{name}] error: {error}", file=sys.stderr)
        return {"results": [], "answer": ""}
    except Exception as error:
        if health:
            health.penalize(name, str(error), 60)
        print(f"[{name}] error: {error}", file=sys.stderr)
        return {"results": [], "answer": ""}


def execute_search(query, mode, keys, num, adapters, include_answer=False, freshness=None,
                   sources_filter=None, custom_sources=None, health=None, balances=None, env_file=None):
    custom_sources = [spec for spec in (custom_sources or []) if spec.get("enabled", True)]
    available = [
        name for name in ("exa", "brave", "keenable", "tavily", "perplexity", "firecrawl")
        if keys.get(name) or (
            name == "keenable" and (
                keys.get("keenable_public")
                or (sources_filter is not None and "keenable" in sources_filter)
            )
        )
    ]
    if keys.get("grok_key") and keys.get("grok_url"):
        available.append("grok")
    available.extend(spec["id"] for spec in custom_sources)
    if sources_filter is not None:
        available = [name for name in available if name in sources_filter]
    health = health or adapters["health_module"].ProviderHealth()
    if not available:
        return [], None

    if mode == "fast":
        cooling = [name for name in available if health.penalty_rank(name) > 0]
        if cooling:
            print(f"[health] cooling down: {', '.join(cooling)}", file=sys.stderr)
        for name in health.rank(available, balances):
            response = run_source(name, query, keys, num, freshness, adapters,
                                  custom_sources=custom_sources, health=health, env_file=env_file)
            if response["results"]:
                return response["results"], response.get("answer")
        return [], None

    if mode == "answer":
        answer_capable = {"tavily"} | {spec["id"] for spec in custom_sources}
        answer_candidates = [name for name in available if name in answer_capable]
        attempted = set()
        fallback_results = []
        if answer_candidates:
            for name in health.rank(answer_candidates, balances):
                attempted.add(name)
                response = run_source(name, query, keys, num, freshness, adapters,
                                      include_answer=True, custom_sources=custom_sources,
                                      health=health, env_file=env_file)
                if response.get("answer"):
                    return response["results"], response["answer"]
                if response["results"] and not fallback_results:
                    fallback_results = response["results"]
        if fallback_results:
            return fallback_results, None
        for name in health.rank(available, balances):
            if name in attempted:
                continue
            response = run_source(name, query, keys, num, freshness, adapters,
                                  include_answer=True, custom_sources=custom_sources,
                                  health=health, env_file=env_file)
            if response.get("answer") or response["results"]:
                return response["results"], response.get("answer")
        return [], None

    all_results = []
    answer_text = None
    ranked = health.rank(available, balances)
    healthy = [name for name in ranked if health.penalty_rank(name) == 0]
    if not healthy:
        print("[health] all configured sources are cooling down", file=sys.stderr)
        return [], None
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(6, len(healthy))) as pool:
        futures = {
            pool.submit(run_source, name, query, keys, num, freshness, adapters,
                        include_answer=mode == "answer", custom_sources=custom_sources,
                        health=health, env_file=env_file): name
            for name in healthy
        }
        for future in concurrent.futures.as_completed(futures):
            response = future.result()
            all_results.extend(response["results"])
            if response.get("answer") and not answer_text:
                answer_text = response["answer"]
    return all_results, answer_text
