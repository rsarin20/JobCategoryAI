"""
Anthropic runner (Messages API).

CRITICAL: Claude does NOT browse by default. Retrieval is enabled with the
web_search server tool. With retrieval=False we send no tools and Claude answers
from training data only. If the tool type is wrong for the model, every ON run
looks like an OFF run; the smoke test catches this.

The web-search tool type is model-versioned. web_search_20260209 (dynamic
filtering) is correct for Opus 4.8 / 4.7 / 4.6 and Sonnet 5 / 4.6; older models
need the basic web_search_20250305. The type is set in config so you can match
it to whatever ANTHROPIC_MODEL you run. Verify against:
  https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
"""

from __future__ import annotations

import os

import config
from runners.base import Response, Runner, dedupe_preserve_order


class AnthropicRunner(Runner):
    name = "anthropic"

    def __init__(self, semaphore=None):
        super().__init__(semaphore)
        from anthropic import AsyncAnthropic  # imported lazily

        api_key = os.environ.get("ANTHROPIC_API_KEY")
        if not api_key:
            raise RuntimeError("ANTHROPIC_API_KEY is not set")
        self._client = AsyncAnthropic(api_key=api_key)

    async def _run(self, prompt: str, retrieval: bool) -> Response:
        kwargs: dict = {
            "model": config.ANTHROPIC_MODEL,
            "max_tokens": config.MAX_OUTPUT_TOKENS,
            "messages": [{"role": "user", "content": prompt}],
        }
        if retrieval:
            # The single most important line: turn browsing ON.
            kwargs["tools"] = [
                {"type": config.ANTHROPIC_WEB_SEARCH_TOOL, "name": "web_search"}
            ]

        resp = await self._client.messages.create(**kwargs)

        raw = resp.model_dump() if hasattr(resp, "model_dump") else dict(resp)
        text = _extract_text(raw)
        citations = _extract_citations(raw)
        usage = raw.get("usage") or {}
        return Response(text=text, citations=citations, usage=usage, raw=raw)


def _extract_text(raw: dict) -> str:
    """Concatenate all top-level text blocks in the response content."""
    parts: list[str] = []
    for block in raw.get("content") or []:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and block.get("text"):
            parts.append(block["text"])
    return "\n".join(parts)


def _extract_citations(raw: dict) -> list[str]:
    """Collect URLs from web_search results and from inline text citations."""
    urls: list[str] = []
    for block in raw.get("content") or []:
        if not isinstance(block, dict):
            continue

        # Inline citations attached to a text block.
        if block.get("type") == "text":
            for cit in block.get("citations") or []:
                if isinstance(cit, dict) and cit.get("url"):
                    urls.append(cit["url"])

        # The web_search_tool_result block carries the raw search hits.
        if block.get("type") == "web_search_tool_result":
            content = block.get("content")
            if isinstance(content, list):
                for hit in content:
                    if isinstance(hit, dict) and hit.get("url"):
                        urls.append(hit["url"])

    return dedupe_preserve_order(urls)
