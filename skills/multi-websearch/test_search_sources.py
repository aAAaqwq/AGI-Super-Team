import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request

SKILL_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = SKILL_DIR / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


search = load_module("search_under_test", SKILL_DIR / "scripts" / "search.py")
providers = load_module("providers_under_test", SKILL_DIR / "scripts" / "providers.py")
fetch_utils = load_module("fetch_utils_under_test", SKILL_DIR / "scripts" / "fetch_utils.py")
fetch_github = load_module("fetch_github_under_test", SKILL_DIR / "scripts" / "fetch_github.py")


class Response:
    def __init__(self, data):
        self.data = data

    def raise_for_status(self):
        return None

    def json(self):
        return self.data


class ProviderTests(unittest.TestCase):
    def test_perplexity_reads_search_results_and_dates(self):
        payload = {"results": [
            {"title": "广州塔", "url": "https://example.com/tower", "snippet": "位于海珠区", "date": "2026-12-01"},
            {"title": "bad", "url": "file:///etc/passwd"},
            {"title": "new", "url": "https://example.com/new", "snippet": "更新", "last_updated": "2026-12-30"},
        ]}
        with patch.object(providers.requests, "post", return_value=Response(payload)) as post:
            result = providers.search_perplexity("广州塔在哪", "test-key", 3, "pw")

        self.assertEqual(result["answer"], "")
        self.assertEqual([r["url"] for r in result["results"]], ["https://example.com/tower", "https://example.com/new"])
        self.assertEqual([r["published_date"] for r in result["results"]], ["2026-12-01", "2026-12-30"])
        request = post.call_args.kwargs["json"]
        self.assertEqual(request["search_recency_filter"], "week")
        self.assertEqual(request["max_results"], 3)

    def test_exa_sends_iso_freshness_bounds(self):
        with patch.object(search.requests, "post", return_value=Response({"results": []})) as post:
            search.search_exa("query", "test-key", 2, "pd")
        request = post.call_args.kwargs["json"]
        self.assertIn("startPublishedDate", request)
        self.assertIn("endPublishedDate", request)
        self.assertTrue(request["startPublishedDate"].endswith("Z"))
        self.assertTrue(request["endPublishedDate"].endswith("Z"))

    def test_brave_reads_web_results_and_sends_freshness(self):
        payload = {"web": {"results": [
            {"title": "Claude Code", "url": "https://code.claude.com/docs", "description": "Docs", "age": "2 days ago"},
            {"title": "bad", "url": "javascript:alert(1)"},
        ]}}
        with patch.object(providers.requests, "get", return_value=Response(payload)) as get:
            result = providers.search_brave("Claude Code", "test-key", 2, "pd")
        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(result["results"][0]["source"], "brave")
        self.assertEqual(result["results"][0]["snippet"], "Docs")
        self.assertEqual(result["results"][0]["published_date"], "2 days ago")
        request = get.call_args
        self.assertEqual(request.kwargs["headers"]["X-Subscription-Token"], "test-key")
        self.assertEqual(request.kwargs["params"]["freshness"], "pd")
        self.assertEqual(request.kwargs["params"]["count"], 2)

    def test_brave_rejects_non_dict_response(self):
        with patch.object(providers.requests, "get", return_value=Response(None)):
            result = providers.search_brave("query", "test-key", 2)
        self.assertEqual(result, {"results": [], "answer": ""})

    def test_keenable_keyed_search_reads_results_and_date_filter(self):
        payload = {"results": [
            {"title": "Keenable", "url": "https://keenable.ai", "snippet": "Search API", "published_at": "2026-12-30T00:00:00Z"},
            {"title": "bad", "url": "file:///etc/passwd"},
        ]}
        with patch.object(providers.requests, "post", return_value=Response(payload)) as post:
            result = providers.search_keenable("query", "keen_test", 2, "pd")
        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(result["results"][0]["source"], "keenable")
        self.assertEqual(result["results"][0]["published_date"], "2026-12-30T00:00:00Z")
        request = post.call_args
        self.assertEqual(request.args[0], "https://api.keenable.ai/v1/search")
        self.assertEqual(request.kwargs["headers"]["X-API-Key"], "keen_test")
        self.assertIn("published_after", request.kwargs["json"])
        self.assertEqual(request.kwargs["json"]["max_results"], 2)

    def test_keenable_without_key_uses_public_endpoint(self):
        with patch.object(providers.requests, "post", return_value=Response({"results": []})) as post:
            providers.search_keenable("query", "", 2)
        request = post.call_args
        self.assertEqual(request.args[0], "https://api.keenable.ai/v1/search/public")
        self.assertEqual(request.kwargs["headers"]["X-Keenable-Title"], "multi-websearch")
        self.assertNotIn("X-API-Key", request.kwargs["headers"])

    def test_keenable_balance_reads_available_usd(self):
        payload = {"account": {"balance": {"available": 396.48}}}
        with patch.object(providers.requests, "get", return_value=Response(payload)):
            self.assertEqual(providers.fetch_balances({"keenable": "keen_test"}), {"keenable": 396.48})

    def test_keenable_balance_reads_money_object(self):
        payload = {"account": {"balance": {"available": {"amount": 396.48, "currency": "usd"}}}}
        with patch.object(providers.requests, "get", return_value=Response(payload)):
            self.assertEqual(providers.fetch_balances({"keenable": "keen_test"}), {"keenable": 396.48})

    def test_keenable_rejects_non_dict_response(self):
        with patch.object(providers.requests, "post", return_value=Response(None)):
            result = providers.search_keenable("query", "keen_test", 2)
        self.assertEqual(result, {"results": [], "answer": ""})

    def test_firecrawl_reads_v2_web_results(self):
        payload = {"success": True, "data": {"web": [
            {"url": "https://example.com/a", "title": "A", "description": "摘要"},
            {"url": "javascript:alert(1)", "title": "bad"},
        ]}}
        with patch.object(providers.requests, "post", return_value=Response(payload)):
            result = providers.search_firecrawl("query", "test-key", 2)

        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(result["results"][0]["source"], "firecrawl")
        self.assertEqual(result["results"][0]["snippet"], "摘要")

    def test_custom_source_receives_json_on_stdin(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "source.py"
            script.write_text(
                "import json,sys; "
                "d=json.load(sys.stdin); "
                "print(json.dumps({'results':[{'url':'https://example.com','title':d['query'],'snippet':'ok'}]}))"
            )
            spec = {"id": "local", "command": ["python3", "-I", str(script)], "timeout": 5}
            result = providers.search_custom(spec, "测试 query", 2, None)

        self.assertEqual(result["results"][0]["title"], "测试 query")
        self.assertEqual(result["results"][0]["source"], "local")

    def test_custom_source_does_not_inherit_parent_secrets(self):
        script = (
            "import json,os,sys; "
            "json.load(sys.stdin); "
            "keys=sorted(os.environ); "
            "print(json.dumps({'results':[{'url':'https://example.com','title':str(keys)}]}))"
        )
        spec = {"id": "isolated", "command": ["python3", "-I", "-c", script]}
        with patch.dict(os.environ, {"EXA_API_KEY": "parent-secret", "GITHUB_TOKEN": "github-secret"}, clear=False):
            result = providers.search_custom(spec, "query", 1, None)
        keys = result["results"][0]["title"]
        self.assertNotIn("EXA_API_KEY", keys)
        self.assertNotIn("GITHUB_TOKEN", keys)
        self.assertIn("PATH", keys)

    def test_custom_source_expands_arbitrary_env_file_variables(self):
        script = "import json,os,sys; json.load(sys.stdin); print(json.dumps({'results':[{'url':'https://example.com','title':os.environ.get('TOKEN','')}]}))"
        spec = {"id": "custom", "command": ["python3", "-I", "-c", script], "env": {"TOKEN": "${ACME_SEARCH_TOKEN}"}}
        with patch.dict(os.environ, {}, clear=True):
            result = providers.search_custom(spec, "query", 1, None, env_file={"ACME_SEARCH_TOKEN": "from-file"})
        self.assertEqual(result["results"][0]["title"], "from-file")

    def test_custom_source_reads_timeout_from_env_file(self):
        spec = {"id": "slow", "command": ["python3", "-I", "-c", "import time; time.sleep(2)"], "timeout_env": "ACME_SEARCH_TIMEOUT"}
        with patch.dict(os.environ, {}, clear=True):
            result = providers.search_custom(spec, "query", 1, None, env_file={"ACME_SEARCH_TIMEOUT": "0.01"})
        self.assertEqual(result, {"results": []})

    def test_custom_source_receives_only_declared_environment(self):
        script = "import json,os,sys; json.load(sys.stdin); print(json.dumps({'results':[{'url':'https://example.com','title':os.environ.get('ALLOWED_VALUE','')}]}))"
        spec = {
            "id": "allowlisted",
            "command": ["python3", "-I", "-c", script],
            "env": {"ALLOWED_VALUE": "${CUSTOM_VALUE}", "BLOCKED_VALUE": "literal"},
        }
        with patch.dict(os.environ, {"CUSTOM_VALUE": "expanded", "GITHUB_TOKEN": "secret"}):
            result = providers.search_custom(spec, "query", 1, None)
        self.assertEqual(result["results"][0]["title"], "expanded")

    def test_custom_source_rejects_invalid_json(self):
        spec = {"id": "broken", "command": ["python3", "-I", "-c", "print('not json')"]}
        result = providers.search_custom(spec, "query", 1, None)
        self.assertEqual(result, {"results": []})

    def test_custom_source_timeout_env_var(self):
        spec = {
            "id": "slow",
            "command": ["python3", "-I", "-c", "import time; time.sleep(2)"],
            "timeout_env": "SEARCH_TEST_TIMEOUT",
        }
        with patch.dict(os.environ, {"SEARCH_TEST_TIMEOUT": "0.01"}):
            result = providers.search_custom(spec, "query", 1, None)
        self.assertEqual(result, {"results": []})


class FetchSecurityTests(unittest.TestCase):
    def test_fetch_rejects_non_http_schemes(self):
        for url in ("file:///tmp/probe.txt", "ftp://example.com/file", "javascript:alert(1)"):
            with self.subTest(url=url), patch.object(fetch_utils, "_open_url") as opened:
                result = fetch_utils.fetch_web_page(url)
            self.assertIn("error", result)
            opened.assert_not_called()

    def test_fetch_rejects_local_and_private_addresses(self):
        for url in (
            "http://127.0.0.1:8080/admin",
            "http://[::1]/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/admin",
            "http://192.168.1.1/admin",
            "http://172.16.0.1/admin",
        ):
            with self.subTest(url=url), patch.object(fetch_utils, "_open_url") as opened:
                result = fetch_utils.fetch_web_page(url)
            self.assertIn("error", result)
            opened.assert_not_called()

    def test_http_helper_rejects_private_dns_results(self):
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with patch.object(socket, "getaddrinfo", return_value=addresses), \
             patch.object(fetch_utils, "_open_url") as opened:
            result = fetch_utils._http_get("https://local.example/data")
        self.assertEqual(result["status"], 403)
        opened.assert_not_called()

    def test_fetch_rejects_redirect_responses(self):
        response = type("R", (), {"status_code": 302, "is_redirect": True, "headers": {"Location": "http://127.0.0.1/admin"}, "close": lambda self: None})()
        with patch.object(fetch_utils, "validate_public_http_url", return_value="https://example.com"), \
             patch.object(fetch_utils, "_public_addresses", return_value=[ipaddress.ip_address("93.184.216.34")]), \
             patch.object(fetch_utils.requests, "Session") as session_class:
            session_class.return_value.__enter__.return_value.send.return_value = response
            with self.assertRaises(ValueError):
                fetch_utils._open_url(Request("https://example.com"))

    def test_fetch_rejects_cross_host_redirect(self):
        response = type("R", (), {"status_code": 302, "is_redirect": True, "headers": {"Location": "https://other.example/admin"}, "close": lambda self: None})()
        with patch.object(fetch_utils, "validate_public_http_url", return_value="https://example.com"), \
             patch.object(fetch_utils, "_public_addresses", return_value=[ipaddress.ip_address("93.184.216.34")]), \
             patch.object(fetch_utils.requests, "Session") as session_class:
            session_class.return_value.__enter__.return_value.send.return_value = response
            with self.assertRaises(ValueError):
                fetch_utils._open_url(Request("https://example.com"))

    def test_proxy_fake_ip_range_is_treated_as_public(self):
        address = ipaddress.ip_address("198.18.0.66")
        self.assertTrue(fetch_utils._is_public_destination(address))

    def test_adapter_pins_the_validated_address(self):
        adapter = fetch_utils._PinnedAdapter("93.184.216.34")
        pool = adapter.get_connection("https://example.com")
        connection = pool._new_conn()
        self.assertEqual(connection.pinned_ip, "93.184.216.34")
        self.assertEqual(pool.host, "example.com")

    def test_connection_uses_pinned_ip_even_if_dns_changes(self):
        adapter = fetch_utils._PinnedAdapter("93.184.216.34")
        pool = adapter.get_connection("https://example.com")
        with patch.object(fetch_utils.socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]), \
             patch.object(fetch_utils.socket, "create_connection") as create_connection:
            connection = pool._new_conn()
            connection._context = type("C", (), {"wrap_socket": lambda self, sock, server_hostname: sock})()
            connection.connect()
        self.assertEqual(create_connection.call_args.args[0], ("93.184.216.34", 443))

    def test_fetch_reference_extraction_is_defined(self):
        refs = fetch_utils.extract_refs("See https://example.com and owner/repo#12", "owner/repo")
        self.assertIn("https://example.com", [item["url"] for item in refs])
        self.assertIn("https://github.com/owner/repo/issues/12", [item["url"] for item in refs])

    def test_github_url_parser_is_defined(self):
        parsed = fetch_github._parse_github_url("https://github.com/owner/repo/issues/12")
        self.assertEqual(parsed, {"owner": "owner", "repo": "repo", "type": "issue", "number": 12})


class SearchIntegrationTests(unittest.TestCase):
    def test_env_file_rejects_insecure_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / ".env"
            env_file.write_text("EXA_API_KEY=file-exa\n")
            env_file.chmod(0o644)
            with patch.dict(os.environ, {"SEARCH_ENV_FILE": str(env_file)}, clear=True):
                with self.assertRaises(PermissionError):
                    search.get_keys()

    def test_env_file_loading_is_opt_in_and_does_not_override_process_env(self):
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / ".env"
            env_file.write_text("EXA_API_KEY=file-exa\nTAVILY_API_KEY=file-tavily\n")
            env_file.chmod(0o600)
            with patch.dict(os.environ, {"SEARCH_ENV_FILE": str(env_file), "EXA_API_KEY": "process-exa"}, clear=True):
                keys = search.get_keys()
        self.assertEqual(keys["exa"], "process-exa")
        self.assertEqual(keys["tavily"], "file-tavily")

    def test_health_chooses_real_balance_and_cooldown_beats_balance(self):
        path = Path(tempfile.gettempdir()) / "search-health-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        health.update_balance("exa", 100)
        health.update_balance("tavily", 20)
        health.penalize("tavily", "quota")
        ranked = health.rank(["exa", "tavily"], {})
        self.assertEqual(ranked[0], "exa")
        ranked = health.rank(["tavily", "exa"], {})
        self.assertEqual(ranked[0], "exa")

    def test_routing_balance_refresh_updates_health(self):
        path = Path(tempfile.gettempdir()) / "search-health-refresh-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.object(search.providers, "fetch_balances", return_value={"tavily": 42}):
            balances = search.get_routing_balances({"tavily": "x"}, health)
        self.assertEqual(balances, {"tavily": 42})
        self.assertEqual(health.state["tavily"]["remaining"], 42)

    def test_unknown_health_keeps_user_source_order(self):
        path = Path(tempfile.gettempdir()) / "search-health-test-2.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        self.assertEqual(health.rank(["perplexity", "exa", "tavily"], {}),
                         ["perplexity", "exa", "tavily"])

    def test_tavily_zero_usage_is_a_valid_balance(self):
        with patch.object(providers.requests, "get", return_value=Response({"key": {"limit": 1000, "usage": 0}})):
            self.assertEqual(providers.fetch_balances({"tavily": "x"}), {"tavily": 1000.0})

    def test_answer_mode_tries_later_answer_source_before_result_fallback(self):
        tavily = {"results": [{"url": "https://example.com/t", "source": "tavily"}], "answer": None}
        custom = {"results": [{"url": "https://example.com/c", "source": "custom"}], "answer": "Custom answer"}
        path = Path(tempfile.gettempdir()) / "search-health-answer-later-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        custom_sources = [{"id": "custom", "command": ["unused"], "enabled": True}]
        with patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: tavily}), \
             patch.object(search.providers, "search_custom", return_value=custom) as custom_mock:
            _, answer = search.execute_search(
                "query", "answer", {"tavily": "y"}, 3,
                custom_sources=custom_sources, health=health,
                balances={"tavily": 100, "custom": 50},
            )
        self.assertEqual(answer, "Custom answer")
        custom_mock.assert_called_once()

    def test_malformed_balance_response_never_blocks_search(self):
        for payload in (None, [], {"data": None}, {"key": None}):
            with self.subTest(payload=payload), patch.object(providers.requests, "get", return_value=Response(payload)):
                self.assertEqual(providers.fetch_balances({"tavily": "x"}), {})
        with patch.object(providers.requests, "get", return_value=Response({"data": None})):
            self.assertEqual(providers.fetch_balances({"firecrawl": "x"}), {})

    def test_concurrent_cooldowns_survive_interleaved_saves(self):
        path = Path(tempfile.gettempdir()) / "search-health-concurrency-test.json"
        path.unlink(missing_ok=True)
        Path(str(path) + ".lock").unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        errors = []
        start = threading.Barrier(9)
        def worker(source):
            try:
                start.wait(2)
                search.health_module.ProviderHealth(path).penalize(source, "quota")
            except Exception as error:
                errors.append(error)

        threads = [threading.Thread(target=worker, args=(source,)) for source in (
            "exa", "tavily", "perplexity", "firecrawl", "grok", "one", "two", "three",
        )]
        for thread in threads:
            thread.start()
        start.wait(2)
        for thread in threads:
            thread.join(3)

        self.assertEqual(errors, [])
        self.assertTrue(all(not thread.is_alive() for thread in threads))
        self.assertEqual(len(health.state), 8)
        self.assertEqual(len(json.loads(path.read_text())), 8)

    def test_generic_error_does_not_shorten_active_quota_cooldown(self):
        path = Path(tempfile.gettempdir()) / "search-health-generic-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        health.penalize("exa", "quota limit", 900)
        before = health.state["exa"]["cooldown_until"]
        health.penalize("exa", "RuntimeError: backend failed", 60)
        self.assertEqual(health.state["exa"]["cooldown_until"], before)
        self.assertEqual(health.penalty_rank("exa"), 2)

    def test_cross_process_cooldowns_do_not_race(self):
        path = Path(tempfile.gettempdir()) / "search-health-process-test.json"
        path.unlink(missing_ok=True)
        Path(str(path) + ".lock").unlink(missing_ok=True)
        code = (
            "import importlib.util,sys; "
            f"spec=importlib.util.spec_from_file_location('health',{str(SKILL_DIR / 'scripts' / 'health.py')!r}); "
            "m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
            f"m.ProviderHealth({str(path)!r}).penalize(sys.argv[1], 'quota')"
        )
        processes = [subprocess.Popen(
            ["python3", "-I", "-c", code, source],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ) for source in ("exa", "tavily", "perplexity", "firecrawl")]
        for process in processes:
            _, stderr = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 0, stderr)
        state = json.loads(path.read_text())
        self.assertEqual(set(state), {"exa", "tavily", "perplexity", "firecrawl"})

    def test_non_quota_error_does_not_clear_active_cooldown(self):
        path = Path(tempfile.gettempdir()) / "search-health-preserve-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        health.penalize("exa", "quota limit", 120)
        health.penalize("exa", "timeout", 0)
        self.assertEqual(health.penalty_rank("exa"), 2)

    def test_tavily_433_is_a_quota_error(self):
        exhausted = search.requests.HTTPError("433 pay-as-you-go limit")
        exhausted.response = type("R", (), {"status_code": 433, "headers": {}, "text": "pay-as-you-go limit"})()
        path = Path(tempfile.gettempdir()) / "search-health-433-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        healthy = {"results": [{"url": "https://example.com", "source": "tavily"}], "answer": None}
        with patch.object(search.providers, "search_perplexity", side_effect=exhausted), \
             patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: healthy}):
            results, _ = search.execute_search(
                "query", "fast", {"perplexity": "x", "tavily": "y"}, 3,
                health=health, balances={"perplexity": 100, "tavily": 1},
            )
        self.assertEqual(results[0]["source"], "tavily")
        self.assertEqual(health.penalty_rank("perplexity"), 2)

    def test_invalid_auth_cools_down_source(self):
        path = Path(tempfile.gettempdir()) / "search-health-auth-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        error = search.requests.HTTPError("401 Unauthorized")
        error.response = type("R", (), {"status_code": 401, "headers": {}, "text": "Unauthorized"})()
        import requests
        error = requests.HTTPError("401 Unauthorized", response=error.response)
        healthy = {"results": [{"url": "https://example.com", "source": "tavily"}], "answer": ""}
        with patch.object(search.providers, "search_perplexity", side_effect=error), \
             patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: healthy}):
            results, _ = search.execute_search(
                "query", "fast", {"perplexity": "x", "tavily": "y"}, 3, health=health,
                balances={"perplexity": 100, "tavily": 1},
            )
        self.assertEqual(results[0]["source"], "tavily")
        self.assertGreater(health.penalty_rank("perplexity"), 0)

    def test_get_keys_uses_environment_over_credentials(self):
        with patch.dict(os.environ, {"EXA_API_KEY": "env-exa", "PERPLEXITY_API_KEY": "env-pplx"}, clear=True):
            keys = search.get_keys()
        self.assertEqual(keys["exa"], "env-exa")
        self.assertEqual(keys["perplexity"], "env-pplx")

    def test_grok_key_without_url_is_not_configured(self):
        diagnostics = search.get_source_diagnostics({"grok_key": "x", "grok_url": ""}, [])
        self.assertNotIn("grok", diagnostics["configured_sources"])
        self.assertIn("grok", diagnostics["skipped_sources"])

    def test_keenable_public_can_be_requested_explicitly_without_key(self):
        result = {"results": [{"url": "https://example.com", "source": "keenable"}], "answer": ""}
        with patch.object(search.providers, "search_keenable", return_value=result) as keenable:
            results, _ = search.execute_search(
                "query", "deep", {}, 2, sources={"keenable"},
            )
        self.assertEqual(results, result["results"])
        keenable.assert_called_once()

    def test_missing_sources_are_reported_as_skipped(self):
        diagnostics = search.get_source_diagnostics({}, [])
        self.assertEqual(diagnostics["configured_sources"], [])
        self.assertIn("exa", diagnostics["skipped_sources"])
        self.assertIn("perplexity", diagnostics["skipped_sources"])
        self.assertIn("firecrawl", diagnostics["skipped_sources"])

    def test_deep_search_merges_sources_and_deduplicates(self):
        exa = [{"url": "https://example.com/a?utm_source=x", "title": "A", "snippet": "x", "source": "exa"}]
        tavily = [{"url": "https://example.com/a", "title": "A", "snippet": "y", "source": "tavily"}]
        path = Path(tempfile.gettempdir()) / "search-health-deep-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.object(search, "search_exa", return_value=exa), \
             patch.object(search, "search_tavily", return_value={"results": tavily, "answer": None}), \
             patch.dict(search.ADAPTERS, {
                 "search_exa": lambda *args, **kwargs: exa,
                 "search_tavily": lambda *args, **kwargs: {"results": tavily, "answer": None},
             }):
            results, answer = search.execute_search(
                "query", "deep", {"exa": "x", "tavily": "y"}, 3, health=health,
            )
        deduped = search.dedup(results)
        self.assertEqual(len(deduped), 1)
        self.assertEqual(deduped[0]["source"], "exa, tavily")
        self.assertFalse(answer)

    def test_answer_mode_uses_health_to_choose_richer_answer_source(self):
        tavily = {"results": [{"url": "https://example.com/t", "source": "tavily"}], "answer": "Tavily answer"}
        path = Path(tempfile.gettempdir()) / "search-health-answer-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: tavily}):
            _, answer = search.execute_search(
                "query", "answer", {"perplexity": "x", "tavily": "y"}, 3,
                health=health, balances={"perplexity": 100, "tavily": 1},
            )
        self.assertEqual(answer, "Tavily answer")

    def test_answer_mode_skips_result_only_source_when_answer_source_exists(self):
        pplx = {"results": [{"url": "https://example.com", "source": "perplexity"}], "answer": ""}
        tavily = {"results": [{"url": "https://example.com/t", "source": "tavily"}], "answer": "Tavily answer"}
        path = Path(tempfile.gettempdir()) / "search-health-answer-skip-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.object(search.providers, "search_perplexity", return_value=pplx) as perplexity, \
             patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: tavily}):
            _, answer = search.execute_search(
                "query", "answer", {"perplexity": "x", "tavily": "y"}, 3,
                health=health, balances={"perplexity": 100, "tavily": 1},
            )
        self.assertEqual(answer, "Tavily answer")
        perplexity.assert_not_called()

    def test_answer_fallback_stops_after_first_result_source(self):
        tavily = {"results": [{"url": "https://example.com/t", "source": "tavily"}], "answer": None}
        pplx = {"results": [{"url": "https://example.com/p", "source": "perplexity"}], "answer": ""}
        path = Path(tempfile.gettempdir()) / "search-health-answer-stop-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: tavily}), \
             patch.object(search.providers, "search_perplexity", return_value=pplx) as perplexity:
            results, answer = search.execute_search(
                "query", "answer", {"tavily": "y", "perplexity": "x"}, 3, health=health,
            )
        self.assertEqual(results, tavily["results"])
        self.assertFalse(answer)
        perplexity.assert_not_called()

    def test_answer_mode_falls_back_to_results_without_answer_provider(self):
        pplx = {"results": [{"url": "https://example.com", "source": "perplexity"}], "answer": ""}
        path = Path(tempfile.gettempdir()) / "search-health-answer-fallback-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.object(search.providers, "search_perplexity", return_value=pplx):
            results, answer = search.execute_search(
                "query", "answer", {"perplexity": "x"}, 3, health=health,
            )
        self.assertEqual(results, pplx["results"])
        self.assertFalse(answer)

    def test_answer_fallback_does_not_repeat_empty_answer_source(self):
        tavily = {"results": [], "answer": ""}
        pplx = {"results": [{"url": "https://example.com", "source": "perplexity"}], "answer": ""}
        path = Path(tempfile.gettempdir()) / "search-health-no-repeat-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.object(search, "search_tavily", return_value=tavily) as tavily_mock, \
             patch.object(search.providers, "search_perplexity", return_value=pplx), \
             patch.dict(search.ADAPTERS, {"search_tavily": tavily_mock}):
            results, _ = search.execute_search(
                "query", "answer", {"perplexity": "x", "tavily": "y"}, 3,
                health=health, balances={"perplexity": 100, "tavily": 1},
            )
        self.assertEqual(results[0]["source"], "perplexity")
        tavily_mock.assert_called_once()

    def test_answer_only_empty_source_is_queried_once(self):
        tavily = {"results": [], "answer": ""}
        path = Path(tempfile.gettempdir()) / "search-health-once-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        with patch.object(search, "search_tavily", return_value=tavily) as tavily_mock, \
             patch.dict(search.ADAPTERS, {"search_tavily": tavily_mock}):
            results, answer = search.execute_search(
                "query", "answer", {"tavily": "y"}, 3, health=health,
            )
        self.assertEqual(results, [])
        self.assertEqual(answer, None)
        tavily_mock.assert_called_once()

    def test_quota_failure_cools_down_source_and_fast_mode_moves_on(self):
        path = Path(tempfile.gettempdir()) / "search-health-failover-test.json"
        path.unlink(missing_ok=True)
        health = search.health_module.ProviderHealth(path)
        exhausted = search.requests.HTTPError("429 quota limit")
        exhausted.response = type("R", (), {"status_code": 429, "headers": {"retry-after": "120"}, "text": "quota limit"})()
        healthy = {"results": [{"url": "https://example.com", "source": "tavily"}], "answer": None}
        with patch.object(search.providers, "search_perplexity", side_effect=exhausted), \
             patch.object(search, "search_tavily", return_value=healthy), \
             patch.dict(search.ADAPTERS, {"search_tavily": lambda *args, **kwargs: healthy}):
            results, _ = search.execute_search(
                "query", "fast", {"perplexity": "x", "tavily": "y"}, 3,
                health=health, balances={"perplexity": 100, "tavily": 1},
            )
        self.assertEqual(results[0]["source"], "tavily")
        self.assertEqual(health.state["perplexity"]["last_error"], "quota limit")
        self.assertEqual(health.penalty_rank("perplexity"), 2)

    def test_fast_mode_falls_back_to_tavily(self):
        tavily = {"results": [{"url": "https://example.com", "source": "tavily"}], "answer": None}
        with patch.object(search, "search_exa") as exa, \
             patch.object(search, "search_tavily", return_value=tavily) as tavily_mock, \
             patch.dict(search.ADAPTERS, {"search_tavily": tavily_mock}):
            results, _ = search.execute_search("query", "fast", {"tavily": "y"}, 3)
        exa.assert_not_called()
        self.assertEqual(len(results), 1)


if __name__ == "__main__":
    unittest.main()
