import argparse
import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock


SCRIPT = Path(__file__).with_name("generate_video.py")
SPEC = importlib.util.spec_from_file_location("uberllm_video_gen", SCRIPT)
uberllm_video_gen = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(uberllm_video_gen)


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        if isinstance(self.payload, bytes):
            return self.payload
        return json.dumps(self.payload).encode("utf-8")


def _args(**overrides):
    values = dict(
        prompt="A lighthouse at sunrise",
        model=uberllm_video_gen.DEFAULT_MODEL,
        ratio="16:9",
        duration=4,
        resolution="720p",
        max_cost=None,
    )
    values.update(overrides)
    return argparse.Namespace(**values)


class UberLLMVideoGenTests(unittest.TestCase):
    def test_payload_uses_martllm_video_fields(self):
        self.assertEqual(
            uberllm_video_gen.build_payload(_args(max_cost=0.2)),
            {
                "model": "google/veo-3.1-lite",
                "prompt": "A lighthouse at sunrise",
                "aspect_ratio": "16:9",
                "duration_seconds": 4,
                "resolution": "720p",
                "max_cost": 0.2,
            },
        )

    @mock.patch.object(uberllm_video_gen._OPENER, "open")
    def test_submission_posts_once_with_idempotency_key(self, urlopen):
        urlopen.return_value = FakeResponse(
            {"id": "job-123", "object": "media.job", "status": "queued"}
        )

        job_id = uberllm_video_gen.submit_job(
            "secret", {"model": uberllm_video_gen.DEFAULT_MODEL, "prompt": "test"}
        )

        self.assertEqual(job_id, "job-123")
        self.assertEqual(urlopen.call_count, 1)
        request = urlopen.call_args.args[0]
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.full_url, "https://api.martllm.com/v1/video/generations")
        self.assertTrue(request.get_header("Idempotency-key"))
        self.assertNotIn("secret", request.data.decode("utf-8"))

    @mock.patch.object(uberllm_video_gen._OPENER, "open")
    def test_quote_sends_validate_flag(self, urlopen):
        urlopen.return_value = FakeResponse({"object": "quote", "valid": True, "cost_usd": 0.1})

        quote = uberllm_video_gen.quote_job("secret", {"model": "m", "prompt": "p"})

        self.assertEqual(quote["cost_usd"], 0.1)
        body = json.loads(urlopen.call_args.args[0].data.decode("utf-8"))
        self.assertIs(body["validate"], True)

    @mock.patch.object(uberllm_video_gen, "_request_json")
    def test_polling_waits_until_succeeded(self, request_json):
        request_json.side_effect = [
            {"id": "job-123", "status": "queued"},
            {"id": "job-123", "status": "running"},
            {
                "id": "job-123",
                "status": "succeeded",
                "results": [{"url": "https://api.martllm.com/v1/media/artifacts/job-123/0"}],
            },
        ]
        ticks = iter([0.0, 0.0, 1.0, 2.0])

        job = uberllm_video_gen.poll_job(
            "secret",
            "job-123",
            poll_interval=1,
            timeout=10,
            sleep=lambda _seconds: None,
            clock=lambda: next(ticks),
        )

        self.assertEqual(job["status"], "succeeded")
        self.assertEqual(request_json.call_count, 3)
        self.assertTrue(all(call.kwargs["attempts"] == 3 for call in request_json.call_args_list))

    @mock.patch.object(uberllm_video_gen, "_request_json")
    def test_failed_job_reports_reason(self, request_json):
        request_json.return_value = {
            "id": "job-123",
            "status": "failed",
            "error": {"message": "prompt refused", "retryable": False},
        }
        with self.assertRaisesRegex(uberllm_video_gen.MartLLMVideoError, "prompt refused"):
            uberllm_video_gen.poll_job("secret", "job-123", poll_interval=1, timeout=10)

    @mock.patch.object(uberllm_video_gen._OPENER, "open")
    def test_download_sends_key_only_to_martllm(self, urlopen):
        urlopen.return_value = FakeResponse(b"\x00\x00\x00\x18ftypmp42")
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "out.mp4"
            uberllm_video_gen.download_video(
                "https://api.martllm.com/v1/media/artifacts/job-123/0", target, "secret"
            )
            self.assertEqual(
                urlopen.call_args.args[0].get_header("Authorization"), "Bearer secret"
            )
            uberllm_video_gen.download_video("https://cdn.example.com/v.mp4", target, "secret")
            self.assertIsNone(urlopen.call_args.args[0].get_header("Authorization"))

    @mock.patch.object(uberllm_video_gen, "submit_job")
    @mock.patch.object(uberllm_video_gen, "quote_job")
    def test_quote_wins_over_yes_and_never_submits(self, quote_job, submit_job):
        quote_job.return_value = {"object": "quote", "valid": True, "cost_usd": 0.1}
        with mock.patch.dict(
            uberllm_video_gen.os.environ, {"MARTLLM_API_KEY": "secret"}
        ):
            exit_code = uberllm_video_gen.main(
                ["A lighthouse at sunrise", "--output", "out.mp4", "--quote", "--yes"]
            )

        self.assertEqual(exit_code, 0)
        quote_job.assert_called_once()
        submit_job.assert_not_called()

    def test_api_key_prefers_martllm_and_keeps_old_name(self):
        with mock.patch.dict(
            uberllm_video_gen.os.environ,
            {"MARTLLM_API_KEY": "new", "UBERLLM_API_KEY": "old"},
            clear=True,
        ):
            self.assertEqual(uberllm_video_gen._api_key(), "new")
        with mock.patch.dict(
            uberllm_video_gen.os.environ, {"UBERLLM_API_KEY": "old"}, clear=True
        ):
            self.assertEqual(uberllm_video_gen._api_key(), "old")
        with mock.patch.dict(uberllm_video_gen.os.environ, {}, clear=True):
            with self.assertRaisesRegex(uberllm_video_gen.MartLLMVideoError, "MARTLLM_API_KEY"):
                uberllm_video_gen._api_key()

    def test_preview_does_not_read_credentials_or_use_network(self):
        with mock.patch.dict(uberllm_video_gen.os.environ, {}, clear=True), mock.patch.object(
            uberllm_video_gen.urllib.request, "urlopen"
        ) as urlopen:
            exit_code = uberllm_video_gen.main(
                ["A lighthouse at sunrise", "--output", "preview.mp4"]
            )

        self.assertEqual(exit_code, 2)
        urlopen.assert_not_called()


    def test_parser_default_model_is_default_model(self):
        args = uberllm_video_gen.create_parser().parse_args(["p", "--output", "o.mp4"])
        self.assertEqual(args.model, uberllm_video_gen.DEFAULT_MODEL)
        self.assertEqual(uberllm_video_gen.DEFAULT_MODEL, "google/veo-3.1-lite")

    def test_whitespace_only_martllm_key_falls_back_to_old_name(self):
        with mock.patch.dict(
            uberllm_video_gen.os.environ,
            {"MARTLLM_API_KEY": "   ", "UBERLLM_API_KEY": "old"},
            clear=True,
        ):
            self.assertEqual(uberllm_video_gen._api_key(), "old")
        with mock.patch.dict(
            uberllm_video_gen.os.environ, {"MARTLLM_API_KEY": "  \t "}, clear=True
        ):
            with self.assertRaisesRegex(uberllm_video_gen.MartLLMVideoError, "UBERLLM_API_KEY"):
                uberllm_video_gen._api_key()

    def test_old_error_name_is_an_alias(self):
        self.assertIs(uberllm_video_gen.UberLLMVideoError, uberllm_video_gen.MartLLMVideoError)
        with self.assertRaises(uberllm_video_gen.UberLLMVideoError):
            raise uberllm_video_gen.MartLLMVideoError("x")

    def test_preview_json_names_martllm_provider_and_endpoint(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(uberllm_video_gen.os.environ, {}, clear=True), mock.patch.object(
            uberllm_video_gen._OPENER, "open"
        ) as urlopen, contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exit_code = uberllm_video_gen.main(["A lighthouse", "--output", "p.mp4"])
        self.assertEqual(exit_code, 2)
        urlopen.assert_not_called()
        plan = json.loads(out.getvalue())
        self.assertEqual(plan["provider"], "martllm")
        self.assertEqual(plan["endpoint"], "https://api.martllm.com/v1/video/generations")
        self.assertEqual(plan["billable_post_attempts"], 1)

    @mock.patch.object(uberllm_video_gen._OPENER, "open")
    def test_quote_and_poll_urls_use_martllm_api(self, urlopen):
        urlopen.return_value = FakeResponse({"object": "quote", "valid": True})
        uberllm_video_gen.quote_job("secret", {"model": "m", "prompt": "p"})
        self.assertEqual(
            urlopen.call_args.args[0].full_url, "https://api.martllm.com/v1/video/generations"
        )
        urlopen.return_value = FakeResponse(
            {"status": "succeeded", "results": [{"url": "https://api.martllm.com/a"}]}
        )
        uberllm_video_gen.poll_job("secret", "job/1", poll_interval=1, timeout=10)
        self.assertEqual(
            urlopen.call_args.args[0].full_url,
            "https://api.martllm.com/v1/video/generations/job%2F1",
        )

    @mock.patch.object(uberllm_video_gen._OPENER, "open")
    def test_download_never_sends_key_to_lookalike_http_or_other_port(self, urlopen):
        urlopen.return_value = FakeResponse(b"\x00\x00\x00\x18ftypmp42")
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "out.mp4"
            for url in (
                "https://api.martllm.com.evil.example/v.mp4",
                "https://evilapi.martllm.com/v.mp4",
                "http://api.martllm.com/v1/media/artifacts/job-123/0",
                "https://api.martllm.com:8443/v1/media/artifacts/job-123/0",
            ):
                uberllm_video_gen.download_video(url, target, "secret")
                self.assertIsNone(
                    urlopen.call_args.args[0].get_header("Authorization"), url
                )
            uberllm_video_gen.download_video(
                "https://api.martllm.com:443/v1/media/artifacts/job-123/0", target, "secret"
            )
            self.assertEqual(
                urlopen.call_args.args[0].get_header("Authorization"), "Bearer secret"
            )

    def _redirect(self, newurl):
        request = uberllm_video_gen.urllib.request.Request(
            "https://api.martllm.com/v1/media/artifacts/job-123/0",
            headers={"Authorization": "Bearer secret"},
        )
        handler = uberllm_video_gen._KeySafeRedirectHandler()
        return handler.redirect_request(request, None, 302, "Found", {}, newurl)

    def test_redirect_to_other_host_drops_the_key(self):
        for newurl in (
            "https://cdn.example.com/v.mp4",
            "https://api.martllm.com.evil.example/v.mp4",
            "https://api.martllm.com:8443/v.mp4",
        ):
            redirected = self._redirect(newurl)
            self.assertEqual(redirected.full_url, newurl)
            self.assertIsNone(redirected.get_header("Authorization"), newurl)

    def test_redirect_on_martllm_api_keeps_the_key(self):
        redirected = self._redirect("https://api.martllm.com/v1/media/artifacts/job-123/1")
        self.assertEqual(redirected.get_header("Authorization"), "Bearer secret")

    def test_redirect_to_plain_http_is_refused(self):
        with self.assertRaisesRegex(uberllm_video_gen.MartLLMVideoError, "non-HTTPS"):
            self._redirect("http://api.martllm.com/v1/media/artifacts/job-123/0")

    def test_opener_uses_key_safe_redirects(self):
        self.assertTrue(
            any(
                isinstance(h, uberllm_video_gen._KeySafeRedirectHandler)
                for h in uberllm_video_gen._OPENER.handlers
            )
        )
        self.assertFalse(
            any(
                type(h) is uberllm_video_gen.urllib.request.HTTPRedirectHandler
                for h in uberllm_video_gen._OPENER.handlers
            )
        )


if __name__ == "__main__":
    unittest.main()
