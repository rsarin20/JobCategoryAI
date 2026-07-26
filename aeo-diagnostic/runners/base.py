"""
Runner interface + the uniform Response dataclass.

The four provider runners are the ONLY provider-specific code in this tool.
Everything downstream (judge, aggregate, report) reads raw.jsonl and knows
nothing about any provider. That contract is enforced by two things:

  1. Every runner subclasses Runner and returns a Response.
  2. Response has exactly four meaningful fields: text, citations, usage, raw.

If you find yourself special-casing a provider outside of runners/, stop —
the abstraction has leaked and the downstream code is no longer provider-
agnostic.
"""

from __future__ import annotations

import asyncio
import random
from dataclasses import dataclass, field
from typing import Any

import config


@dataclass
class Response:
    """Uniform result shape returned by every runner.

    text:      the model's full answer as a single string (never truncated).
    citations: list of URLs the model returned, de-duplicated, order preserved.
    usage:     provider-native token usage dict (kept raw for auditing/cost).
    raw:       the full provider response, JSON-serializable, for the audit log.
    """

    text: str
    citations: list[str] = field(default_factory=list)
    usage: dict[str, Any] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)


class RetrievalNotSupported(Exception):
    """Raised when a mode is requested that a provider cannot honor.

    Used by Perplexity for RETRIEVAL_OFF: retrieval is native and cannot be
    turned off, so an OFF run is meaningless rather than merely unsupported.
    The orchestrator skips these; it never fabricates a blank result for them.
    """


class Runner:
    """Base class for the four provider runners.

    Subclasses implement `_run(prompt, retrieval)` and set `name`. The public
    `run` wrapper adds per-provider concurrency limiting and 429/5xx backoff so
    that logic lives in exactly one place.
    """

    name: str = "base"

    def __init__(self, semaphore: asyncio.Semaphore | None = None):
        cap = config.CONCURRENCY.get(self.name, 4)
        self._sem = semaphore or asyncio.Semaphore(cap)

    async def _run(self, prompt: str, retrieval: bool) -> Response:
        raise NotImplementedError

    def _is_retryable(self, exc: Exception) -> bool:
        """Heuristic: retry on rate-limit / server / transient network errors.

        Providers raise different exception types, so we inspect the status code
        if present, then fall back to substring matching on the message.
        """
        status = getattr(exc, "status_code", None) or getattr(exc, "status", None)
        if isinstance(status, int) and (status == 429 or status >= 500):
            return True
        text = f"{type(exc).__name__}: {exc}".lower()
        markers = (
            "rate limit",
            "429",
            "overloaded",
            "timeout",
            "timed out",
            "temporarily unavailable",
            "connection",
            "500",
            "502",
            "503",
            "504",
            "529",
        )
        return any(m in text for m in markers)

    async def run(self, prompt: str, retrieval: bool) -> Response:
        """Concurrency-limited, retrying entry point used by the orchestrator."""
        async with self._sem:
            attempt = 0
            while True:
                try:
                    return await self._run(prompt, retrieval)
                except RetrievalNotSupported:
                    raise
                except Exception as exc:  # noqa: BLE001 - deliberately broad; classified below
                    attempt += 1
                    if attempt > config.MAX_RETRIES or not self._is_retryable(exc):
                        raise
                    delay = min(
                        config.BACKOFF_BASE_SECONDS * (2 ** (attempt - 1)),
                        config.BACKOFF_MAX_SECONDS,
                    )
                    delay += random.uniform(0, delay * 0.25)  # jitter
                    await asyncio.sleep(delay)


def dedupe_preserve_order(urls: list[str]) -> list[str]:
    """De-duplicate a list of URLs while preserving first-seen order."""
    seen: set[str] = set()
    out: list[str] = []
    for u in urls:
        if not u:
            continue
        u = u.strip()
        if u and u not in seen:
            seen.add(u)
            out.append(u)
    return out
