"""Provider quota/cooldown state for multi-websearch routing."""

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import tempfile


class ProviderHealth:
    """Prefer real balances; when unavailable, route around cooling-down providers."""

    def __init__(self, path=None):
        self.path = Path(path) if path else Path(tempfile.gettempdir()) / "multi-websearch-health.json"
        self.lock_path = self.path.with_suffix(self.path.suffix + ".lock")

    @property
    def state(self):
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    @contextmanager
    def _locked(self):
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        with self.lock_path.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def _mutate(self, change):
        # Read and write under one inter-process lock: parallel queries must not
        # overwrite each other's cooldowns with stale in-memory snapshots.
        with self._locked():
            state = self.state
            change(state)
            descriptor, name = tempfile.mkstemp(prefix=self.path.name + ".", dir=self.path.parent)
            try:
                with os.fdopen(descriptor, "w", encoding="utf-8") as temporary:
                    json.dump(state, temporary, ensure_ascii=False)
                os.replace(name, self.path)
            finally:
                Path(name).unlink(missing_ok=True)

    def update_balance(self, source, remaining):
        def change(state):
            state[source] = {
                **state.get(source, {}),
                "remaining": float(remaining),
                "checked_at": datetime.now(timezone.utc).isoformat(),
            }
        self._mutate(change)

    def penalize(self, source, reason="unknown", cooldown_seconds=900):
        error_reason = reason[:500] if isinstance(reason, str) else str(reason)

        def change(state):
            previous = state.get(source, {})
            cooldown_until = previous.get("cooldown_until", 0)
            active = cooldown_until > datetime.now(timezone.utc).timestamp()
            stored_reason = error_reason
            if active and not any(word in error_reason.lower() for word in (
                "quota", "limit", "payment", "credit", "pay-as-you-go",
            )):
                stored_reason = previous.get("last_error", error_reason)
            if isinstance(cooldown_seconds, (int, float)) and cooldown_seconds > 0:
                cooldown_until = max(
                    cooldown_until,
                    datetime.now(timezone.utc).timestamp() + cooldown_seconds,
                )
            # A timeout must not erase a still-active quota/payment cooldown.
            state[source] = {
                **previous,
                "last_error": stored_reason,
                "cooldown_until": cooldown_until,
            }
        self._mutate(change)

    def penalty_rank(self, source):
        state = self.state.get(source, {})
        if state.get("cooldown_until", 0) <= datetime.now(timezone.utc).timestamp():
            return 0
        reason = (state.get("last_error") or "").lower()
        if any(word in reason for word in ("quota", "limit", "payment", "credit", "pay-as-you-go")):
            return 2
        return 1

    def rank(self, sources, balances=None):
        state = self.state
        if balances is None:
            balances = {
                source: value["remaining"]
                for source, value in state.items()
                if isinstance(value.get("remaining"), (int, float))
            }
        # Stable sort preserves user/config priority where the service exposes no balance.
        return sorted(sources, key=lambda source: (
            self.penalty_rank(source),
            -float(balances[source]) if source in balances else 0,
        ))


def quota_seconds(headers, body=""):
    retry_after = headers.get("retry-after") if headers else None
    if retry_after:
        try:
            return max(1, min(3600, int(retry_after)))
        except ValueError:
            pass
    text = str(body).lower()
    minutes = re.search(r"(?:try again in|retry after)\s*(\d+)\s*(second|minute|hour)", text)
    if minutes:
        amount = int(minutes.group(1))
        return amount * {"second": 1, "minute": 60, "hour": 3600}[minutes.group(2)]
    return 900
