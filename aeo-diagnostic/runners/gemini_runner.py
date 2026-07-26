"""
Gemini runner (google-genai SDK).

CRITICAL: Gemini does NOT browse by default via the API. Retrieval is enabled by
attaching the Google Search grounding tool to the request config. With
retrieval=False we pass no tools and the model answers from training data only.
If grounding is misconfigured, every ON run looks like an OFF run; the smoke
test catches this.

Verify the SDK surface, tool shape, and model against current docs:
  https://ai.google.dev/gemini-api/docs/google-search
"""

from __future__ import annotations

import asyncio
import os

import config
from runners.base import Response, Runner, dedupe_preserve_order


class GeminiRunner(Runner):
    name = "gemini"

    def __init__(self, semaphore=None):
        super().__init__(semaphore)
        from google import genai  # imported lazily

        api_key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
        if not api_key:
            raise RuntimeError("GEMINI_API_KEY (or GOOGLE_API_KEY) is not set")
        self._genai = genai
        self._client = genai.Client(api_key=api_key)

    async def _run(self, prompt: str, retrieval: bool) -> Response:
        from google.genai import types

        config_kwargs: dict = {"max_output_tokens": config.MAX_OUTPUT_TOKENS}
        if retrieval:
            # The single most important line: turn Google Search grounding ON.
            config_kwargs["tools"] = [
                types.Tool(google_search=types.GoogleSearch())
            ]

        gen_config = types.GenerateContentConfig(**config_kwargs)

        # The async surface is client.aio.models.generate_content. Fall back to
        # running the sync call in a thread if a given SDK build lacks .aio.
        aio = getattr(self._client, "aio", None)
        if aio is not None:
            resp = await aio.models.generate_content(
                model=config.GEMINI_MODEL, contents=prompt, config=gen_config
            )
        else:
            resp = await asyncio.to_thread(
                self._client.models.generate_content,
                model=config.GEMINI_MODEL,
                contents=prompt,
                config=gen_config,
            )

        raw = _to_dict(resp)
        text = _extract_text(resp, raw)
        citations = _extract_citations(raw)
        usage = raw.get("usage_metadata") or raw.get("usageMetadata") or {}
        return Response(text=text, citations=citations, usage=usage, raw=raw)


def _to_dict(resp) -> dict:
    """Best-effort JSON-serializable dict of a genai response."""
    for attr in ("model_dump", "to_json_dict", "dict"):
        fn = getattr(resp, attr, None)
        if callable(fn):
            try:
                out = fn()
                if isinstance(out, dict):
                    return out
            except Exception:  # noqa: BLE001
                pass
    # Last resort: a shallow reconstruction that keeps the fields we need.
    try:
        return {
            "text": getattr(resp, "text", None),
            "candidates": _safe(resp, "candidates"),
            "usage_metadata": _safe(resp, "usage_metadata"),
        }
    except Exception:  # noqa: BLE001
        return {"repr": repr(resp)}


def _safe(obj, attr):
    v = getattr(obj, attr, None)
    if v is None:
        return None
    try:
        return [c.model_dump() if hasattr(c, "model_dump") else c for c in v]
    except TypeError:
        return v.model_dump() if hasattr(v, "model_dump") else str(v)


def _extract_text(resp, raw: dict) -> str:
    text = getattr(resp, "text", None)
    if text:
        return text
    parts: list[str] = []
    for cand in raw.get("candidates") or []:
        content = cand.get("content") if isinstance(cand, dict) else None
        if not content:
            continue
        for part in content.get("parts") or []:
            if isinstance(part, dict) and part.get("text"):
                parts.append(part["text"])
    return "\n".join(parts)


def _extract_citations(raw: dict) -> list[str]:
    """Pull source URIs from grounding metadata.

    Grounding hits live under each candidate's grounding_metadata, either as
    grounding_chunks[].web.uri or in grounding_supports. We read both keys and
    both naming conventions (snake_case vs camelCase) defensively.
    """
    urls: list[str] = []
    for cand in raw.get("candidates") or []:
        if not isinstance(cand, dict):
            continue
        gm = cand.get("grounding_metadata") or cand.get("groundingMetadata") or {}
        chunks = gm.get("grounding_chunks") or gm.get("groundingChunks") or []
        for chunk in chunks:
            if not isinstance(chunk, dict):
                continue
            web = chunk.get("web") or {}
            if isinstance(web, dict) and web.get("uri"):
                urls.append(web["uri"])
    return dedupe_preserve_order(urls)
