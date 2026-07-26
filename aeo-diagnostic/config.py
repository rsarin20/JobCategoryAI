"""
Central configuration for the AEO-for-People diagnostic tool.

Everything a human might want to tune lives here: model IDs, concurrency caps,
retry policy, and the AEO scoring weights. Every value can be overridden with an
environment variable so you never have to edit code to run a cheaper smoke test
or swap a model after a provider ships a new version.

IMPORTANT — verify model IDs against current provider docs before a real batch.
Model IDs drift. The defaults below were current at build time (mid-2026) but the
whole point of keeping them here (and env-overridable) is that you can correct
them without touching the runners. Confirm each against the provider's live docs:
  - OpenAI     https://developers.openai.com/api/docs/guides/tools-web-search
  - Anthropic  https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
  - Gemini     https://ai.google.dev/gemini-api/docs/google-search
  - Perplexity https://docs.perplexity.ai/
"""

from __future__ import annotations

import os


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default).strip()


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# The four tested providers.
# ---------------------------------------------------------------------------
# These are the models a recruiter's assistant would plausibly be running.
# Temperature is deliberately left at each provider's default (we simulate real
# usage, not a benchmark), so no temperature is set anywhere in the runners.

OPENAI_MODEL = _env("AEO_OPENAI_MODEL", "gpt-5")
ANTHROPIC_MODEL = _env("AEO_ANTHROPIC_MODEL", "claude-opus-4-8")
GEMINI_MODEL = _env("AEO_GEMINI_MODEL", "gemini-2.5-flash")
PERPLEXITY_MODEL = _env("AEO_PERPLEXITY_MODEL", "sonar-pro")

# Retrieval-enabling tool identifiers. These are the single most important
# correctness knob in the whole tool — if they are wrong, every model looks
# blind and the dataset is invalid. Keep them overridable.
OPENAI_WEB_SEARCH_TOOL = _env("AEO_OPENAI_WEB_SEARCH_TOOL", "web_search")
# Anthropic's web-search tool type is model-versioned. web_search_20260209
# (dynamic filtering) is correct for Opus 4.8 / 4.7 / 4.6 and Sonnet 5 / 4.6.
# Older models need the basic web_search_20250305; on Vertex only the basic one.
ANTHROPIC_WEB_SEARCH_TOOL = _env("AEO_ANTHROPIC_WEB_SEARCH_TOOL", "web_search_20260209")

PERPLEXITY_BASE_URL = _env("AEO_PERPLEXITY_BASE_URL", "https://api.perplexity.ai")

# ---------------------------------------------------------------------------
# The judge (LLM-as-judge). One cheap model, temperature 0, kept fixed for
# consistency across a dataset. It only ever scores; it never browses.
# ---------------------------------------------------------------------------
JUDGE_PROVIDER = _env("AEO_JUDGE_PROVIDER", "anthropic")  # "anthropic" | "openai"
JUDGE_MODEL = _env("AEO_JUDGE_MODEL", "claude-haiku-4-5")
JUDGE_TEMPERATURE = _env_float("AEO_JUDGE_TEMPERATURE", 0.0)
JUDGE_MAX_RETRIES = _env_int("AEO_JUDGE_MAX_RETRIES", 3)

# ---------------------------------------------------------------------------
# Per-provider concurrency caps. Rate limits differ sharply between providers;
# Perplexity and Anthropic are the usual bottlenecks. Tune down if you see 429s.
# ---------------------------------------------------------------------------
CONCURRENCY = {
    "openai": _env_int("AEO_CONCURRENCY_OPENAI", 6),
    "anthropic": _env_int("AEO_CONCURRENCY_ANTHROPIC", 3),
    "gemini": _env_int("AEO_CONCURRENCY_GEMINI", 6),
    "perplexity": _env_int("AEO_CONCURRENCY_PERPLEXITY", 3),
    "judge": _env_int("AEO_CONCURRENCY_JUDGE", 6),
}

# ---------------------------------------------------------------------------
# Retry / backoff policy for 429 and 5xx. Exponential with jitter.
# ---------------------------------------------------------------------------
MAX_RETRIES = _env_int("AEO_MAX_RETRIES", 6)
BACKOFF_BASE_SECONDS = _env_float("AEO_BACKOFF_BASE_SECONDS", 2.0)
BACKOFF_MAX_SECONDS = _env_float("AEO_BACKOFF_MAX_SECONDS", 60.0)

# Per-request output ceiling (tested models). Discovery answers are short; this
# is just a guard rail. Judge has its own smaller ceiling in judge/score.py.
MAX_OUTPUT_TOKENS = _env_int("AEO_MAX_OUTPUT_TOKENS", 1500)

# ---------------------------------------------------------------------------
# Default run parameters (overridable per-invocation via CLI flags).
# ---------------------------------------------------------------------------
DEFAULT_REPS = _env_int("AEO_DEFAULT_REPS", 8)

# Perplexity retrieval is native and always on — there is no meaningful OFF
# mode, so we skip its OFF runs everywhere and note it in the report.
ON_ONLY_MODELS = {"perplexity"}

ALL_MODELS = ["openai", "anthropic", "gemini", "perplexity"]

# ---------------------------------------------------------------------------
# AEO score weights. Live here so they can be re-tuned once real distributions
# appear. Do not over-tune before you have data.
# ---------------------------------------------------------------------------
AEO_WEIGHTS = {
    "discovery": _env_float("AEO_WEIGHT_DISCOVERY", 0.40),
    "accuracy": _env_float("AEO_WEIGHT_ACCURACY", 0.25),
    "evidence": _env_float("AEO_WEIGHT_EVIDENCE", 0.20),
    "sources": _env_float("AEO_WEIGHT_SOURCES", 0.15),
}

# Source-count saturation point for the sources term (SourceCount / N capped at 1).
SOURCE_COUNT_TARGET = _env_int("AEO_SOURCE_COUNT_TARGET", 5)

# Verdict bands (inclusive lower bound, exclusive upper bound except the top).
VERDICT_BANDS = [
    (0, 21, "Invisible"),
    (21, 41, "Faint"),
    (41, 61, "Emerging"),
    (61, 81, "Established"),
    (81, 101, "Dominant"),
]


def verdict_for(score: float) -> str:
    for low, high, label in VERDICT_BANDS:
        if low <= score < high:
            return label
    return "Invisible" if score < 0 else "Dominant"


def model_uses_retrieval_off(model: str) -> bool:
    """Whether we run an explicit RETRIEVAL_OFF pass for this provider."""
    return model not in ON_ONLY_MODELS
