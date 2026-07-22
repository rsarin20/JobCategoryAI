"""Provider runners. The ONLY provider-specific code in the tool."""

from __future__ import annotations

import asyncio

import config
from runners.base import Response, Runner, RetrievalNotSupported


def build_runners(models: list[str]) -> dict[str, Runner]:
    """Instantiate the requested runners, each with its own concurrency cap.

    Imports are done lazily inside each runner module so that missing SDKs or
    API keys only fail for the providers you actually asked to run.
    """
    out: dict[str, Runner] = {}
    for name in models:
        sem = asyncio.Semaphore(config.CONCURRENCY.get(name, 4))
        if name == "perplexity":
            from runners.perplexity_runner import PerplexityRunner

            out[name] = PerplexityRunner(sem)
        elif name == "openai":
            from runners.openai_runner import OpenAIRunner

            out[name] = OpenAIRunner(sem)
        elif name == "anthropic":
            from runners.anthropic_runner import AnthropicRunner

            out[name] = AnthropicRunner(sem)
        elif name == "gemini":
            from runners.gemini_runner import GeminiRunner

            out[name] = GeminiRunner(sem)
        else:
            raise ValueError(f"Unknown model/runner: {name}")
    return out


__all__ = ["Response", "Runner", "RetrievalNotSupported", "build_runners"]
