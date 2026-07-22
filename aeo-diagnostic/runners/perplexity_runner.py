"""
Perplexity runner — the reference implementation.

Retrieval is native to sonar / sonar-pro; there is nothing to enable, which is
why we build this one first. It is also the closest API-to-consumer-app proxy
for what a recruiter actually sees. There is no meaningful RETRIEVAL_OFF mode,
so an OFF request raises RetrievalNotSupported (the orchestrator skips it rather
than fabricating a blank result).

Uses the OpenAI-compatible chat/completions surface at api.perplexity.ai.
"""

from __future__ import annotations

import os

import config
from runners.base import Response, Runner, RetrievalNotSupported, dedupe_preserve_order


class PerplexityRunner(Runner):
    name = "perplexity"

    def __init__(self, semaphore=None):
        super().__init__(semaphore)
        from openai import AsyncOpenAI  # OpenAI-compatible client, imported lazily

        api_key = os.environ.get("PERPLEXITY_API_KEY")
        if not api_key:
            raise RuntimeError("PERPLEXITY_API_KEY is not set")
        self._client = AsyncOpenAI(api_key=api_key, base_url=config.PERPLEXITY_BASE_URL)

    async def _run(self, prompt: str, retrieval: bool) -> Response:
        if not retrieval:
            raise RetrievalNotSupported(
                "Perplexity retrieval is native and cannot be disabled; "
                "there is no RETRIEVAL_OFF run for this provider."
            )

        resp = await self._client.chat.completions.create(
            model=config.PERPLEXITY_MODEL,
            messages=[{"role": "user", "content": prompt}],
            max_tokens=config.MAX_OUTPUT_TOKENS,
        )

        raw = resp.model_dump() if hasattr(resp, "model_dump") else dict(resp)
        text = ""
        if resp.choices:
            text = resp.choices[0].message.content or ""

        citations = _extract_citations(raw)
        usage = raw.get("usage") or {}
        return Response(text=text, citations=citations, usage=usage, raw=raw)


def _extract_citations(raw: dict) -> list[str]:
    """Pull source URLs from a Perplexity response.

    Perplexity has returned sources under a few shapes over time: a top-level
    `citations` list of URL strings, and/or a `search_results` list of objects
    with a `url` field. We read both defensively and never assume one exists.
    """
    urls: list[str] = []

    for c in raw.get("citations") or []:
        if isinstance(c, str):
            urls.append(c)
        elif isinstance(c, dict) and c.get("url"):
            urls.append(c["url"])

    for r in raw.get("search_results") or []:
        if isinstance(r, dict) and r.get("url"):
            urls.append(r["url"])

    return dedupe_preserve_order(urls)
