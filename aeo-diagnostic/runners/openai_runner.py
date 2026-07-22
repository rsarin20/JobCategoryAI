"""
OpenAI runner (Responses API).

CRITICAL: OpenAI does NOT browse by default. Retrieval is enabled by attaching
the web_search tool to the request. With retrieval=False we send no tools, so
the model answers from training data only — that contrast is the whole point of
the ON/OFF matrix. If this tool attachment is wrong, every OpenAI run looks
artificially blank; the smoke test exists to catch exactly that.

Verify the tool type and model against current docs:
  https://developers.openai.com/api/docs/guides/tools-web-search
"""

from __future__ import annotations

import os

import config
from runners.base import Response, Runner, dedupe_preserve_order


class OpenAIRunner(Runner):
    name = "openai"

    def __init__(self, semaphore=None):
        super().__init__(semaphore)
        from openai import AsyncOpenAI  # imported lazily so keys are only needed on use

        api_key = os.environ.get("OPENAI_API_KEY")
        if not api_key:
            raise RuntimeError("OPENAI_API_KEY is not set")
        self._client = AsyncOpenAI(api_key=api_key)

    async def _run(self, prompt: str, retrieval: bool) -> Response:
        kwargs: dict = {
            "model": config.OPENAI_MODEL,
            "input": prompt,
            "max_output_tokens": config.MAX_OUTPUT_TOKENS,
        }
        if retrieval:
            # The single most important line: turn browsing ON.
            kwargs["tools"] = [{"type": config.OPENAI_WEB_SEARCH_TOOL}]

        resp = await self._client.responses.create(**kwargs)

        raw = resp.model_dump() if hasattr(resp, "model_dump") else dict(resp)
        text = _extract_text(resp, raw)
        citations = _extract_citations(raw)
        usage = raw.get("usage") or {}
        return Response(text=text, citations=citations, usage=usage, raw=raw)


def _extract_text(resp, raw: dict) -> str:
    """Prefer the SDK's output_text convenience; fall back to walking output."""
    text = getattr(resp, "output_text", None)
    if text:
        return text

    parts: list[str] = []
    for item in raw.get("output") or []:
        for block in item.get("content") or []:
            if block.get("type") in ("output_text", "text") and block.get("text"):
                parts.append(block["text"])
    return "\n".join(parts)


def _extract_citations(raw: dict) -> list[str]:
    """Collect URL annotations attached to output text blocks."""
    urls: list[str] = []
    for item in raw.get("output") or []:
        for block in item.get("content") or []:
            for ann in block.get("annotations") or []:
                if not isinstance(ann, dict):
                    continue
                if ann.get("type") in ("url_citation", "citation") and ann.get("url"):
                    urls.append(ann["url"])
    return dedupe_preserve_order(urls)
