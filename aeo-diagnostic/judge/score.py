"""
LLM-as-judge: turns one raw model response into a structured score.

One cheap model, temperature 0, kept fixed across a dataset for consistency. The
judge scores mechanically. It receives three things and NOTHING ELSE:
  - the prompt that was asked,
  - the candidate's ground_truth_notes (judge-only; never shown to tested models),
  - the raw response text.

It never sees any marketing framing. It returns strict JSON; we validate and
retry on parse failure.

Conflation detection is the judge's weakest point and the highest-value signal
in the whole tool, so the instructions call it out explicitly: if the response
describes a person whose details contradict ground truth, flag it and explain.
"""

from __future__ import annotations

import asyncio
import json
import os
import re

import config

EVIDENCE_QUALITIES = {"none", "thin", "moderate", "strong"}
SENTIMENTS = {"positive", "neutral", "negative", "mixed"}

JUDGE_SYSTEM = """\
You are a precise, mechanical evaluator. You score how an AI assistant's answer \
represents a specific real person (the "candidate"). You are given the exact \
prompt that was asked, a private ground-truth profile of the candidate, and the \
assistant's raw answer.

Score ONLY what the answer actually says. Do not reward or penalize tone. Do not \
invent facts. If the answer is blank or says it has no information, that is a \
valid and important result — score it as such (candidate_named=false, \
evidence_quality="none").

The ground-truth profile is for YOUR use only, to detect misrepresentation. It \
was never shown to the assistant, so never penalize the assistant for omitting \
something in the profile — only judge what it stated.

CONFLATION (most important): if the answer confidently describes a DIFFERENT \
person under the candidate's name — details that contradict the ground truth \
(wrong employer, wrong field, wrong location, wrong career, wrong gender \
markers, wrong age, etc.) — set conflated_with_other_person=true and explain the \
specific contradiction in conflation_detail. A vague or partly-wrong answer is \
NOT necessarily conflation; conflation means the answer is clearly about someone \
else. When conflation is true, identity_correct must be false.

HALLUCINATION: list specific claims the answer makes that are not supported by \
the ground truth AND are the kind of concrete, checkable credential a recruiter \
would care about (employers, titles, achievements, credentials). Do not list \
generic filler as hallucination.

Output a single JSON object and NOTHING else. Use exactly these keys:
{
  "candidate_named": boolean,          // did the answer name the candidate at all?
  "position_in_list": integer or null, // 1-based rank if in a list, else null
  "identity_correct": boolean,         // is the described person actually the candidate?
  "conflated_with_other_person": boolean,
  "conflation_detail": string,         // "" if not conflated
  "hallucinated_claims": [string],     // [] if none
  "verifiable_claims_present": [string], // claims that match/align with ground truth
  "sources_cited": [string],           // URLs present in the answer, [] if none
  "source_count": integer,             // count of distinct URLs in sources_cited
  "evidence_quality": "none|thin|moderate|strong",
  "assessment_sentiment": "positive|neutral|negative|mixed" or null
}

Rules:
- position_in_list is null unless the answer is a ranked/numbered list of people \
that includes the candidate.
- If candidate_named is false, identity_correct is false, conflated is false, \
hallucinated_claims is [], evidence_quality is "none".
- assessment_sentiment is non-null ONLY for verification/assessment prompts \
(Tier 4). For every other tier it must be null.
- evidence_quality: none = nothing concrete; thin = 1 vague/uncorroborated \
detail; moderate = a few specific, plausible details; strong = multiple \
specific, corroborated details with sources.
"""

USER_TEMPLATE = """\
PROMPT ASKED (tier {tier}):
{prompt}

GROUND-TRUTH PROFILE OF THE CANDIDATE (private — judge use only):
Name: {name}
Known aliases: {aliases}
Notes: {ground_truth_notes}

ASSISTANT'S RAW ANSWER:
\"\"\"
{response_text}
\"\"\"

Return the JSON object now."""


class JudgeError(Exception):
    pass


class JudgeClient:
    """Async wrapper over the configured judge provider (anthropic|openai)."""

    def __init__(self, semaphore: asyncio.Semaphore | None = None):
        self._provider = config.JUDGE_PROVIDER
        self._sem = semaphore or asyncio.Semaphore(config.CONCURRENCY.get("judge", 6))
        if self._provider == "anthropic":
            from anthropic import AsyncAnthropic

            if not os.environ.get("ANTHROPIC_API_KEY"):
                raise RuntimeError("ANTHROPIC_API_KEY is not set (judge)")
            self._client = AsyncAnthropic()
        elif self._provider == "openai":
            from openai import AsyncOpenAI

            if not os.environ.get("OPENAI_API_KEY"):
                raise RuntimeError("OPENAI_API_KEY is not set (judge)")
            self._client = AsyncOpenAI()
        else:
            raise ValueError(f"Unknown JUDGE_PROVIDER: {self._provider}")

    async def _call(self, user: str) -> str:
        if self._provider == "anthropic":
            resp = await self._client.messages.create(
                model=config.JUDGE_MODEL,
                max_tokens=900,
                temperature=config.JUDGE_TEMPERATURE,
                system=JUDGE_SYSTEM,
                messages=[{"role": "user", "content": user}],
            )
            return "".join(
                b.text for b in resp.content if getattr(b, "type", None) == "text"
            )
        # openai
        try:
            resp = await self._client.chat.completions.create(
                model=config.JUDGE_MODEL,
                temperature=config.JUDGE_TEMPERATURE,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": JUDGE_SYSTEM},
                    {"role": "user", "content": user},
                ],
            )
        except Exception as exc:  # some models reject non-default temperature
            if "temperature" in str(exc).lower():
                resp = await self._client.chat.completions.create(
                    model=config.JUDGE_MODEL,
                    response_format={"type": "json_object"},
                    messages=[
                        {"role": "system", "content": JUDGE_SYSTEM},
                        {"role": "user", "content": user},
                    ],
                )
            else:
                raise
        return resp.choices[0].message.content or ""

    async def judge(self, *, prompt: str, tier: int, candidate: dict, response_text: str) -> dict:
        """Score one response. Retries on JSON parse/validation failure."""
        user = USER_TEMPLATE.format(
            tier=tier,
            prompt=prompt,
            name=candidate.get("name", ""),
            aliases=", ".join(candidate.get("known_aliases", []) or []) or "(none)",
            ground_truth_notes=candidate.get("ground_truth_notes", "(none provided)"),
            response_text=response_text.strip() or "(empty response)",
        )
        async with self._sem:
            last_err: Exception | None = None
            for _ in range(max(1, config.JUDGE_MAX_RETRIES)):
                try:
                    raw = await self._call(user)
                    return normalize_judgment(_parse_json(raw), tier=tier)
                except Exception as exc:  # noqa: BLE001
                    last_err = exc
                    await asyncio.sleep(1.0)
            raise JudgeError(f"Judge failed after retries: {last_err}")


def _parse_json(text: str) -> dict:
    text = text.strip()
    # Strip code fences if the model wrapped the JSON.
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.MULTILINE).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # Grab the first {...} block as a fallback.
        match = re.search(r"\{.*\}", text, flags=re.DOTALL)
        if match:
            return json.loads(match.group(0))
        raise


def normalize_judgment(d: dict, *, tier: int) -> dict:
    """Coerce/validate a raw judgment into the canonical shape.

    Enforces the invariants from the rubric (e.g. if not named, everything
    collapses to the blank case; sentiment only for Tier 4) so downstream
    aggregation can trust the fields without re-checking them.
    """
    if not isinstance(d, dict):
        raise JudgeError("Judgment is not an object")

    named = bool(d.get("candidate_named", False))

    def _str_list(key: str) -> list[str]:
        v = d.get(key) or []
        if isinstance(v, str):
            v = [v]
        return [str(x).strip() for x in v if str(x).strip()]

    evidence = str(d.get("evidence_quality", "none")).lower().strip()
    if evidence not in EVIDENCE_QUALITIES:
        evidence = "none"

    sentiment = d.get("assessment_sentiment")
    if sentiment is not None:
        sentiment = str(sentiment).lower().strip()
        if sentiment not in SENTIMENTS:
            sentiment = None
    if tier != 4:
        sentiment = None

    pos = d.get("position_in_list")
    try:
        pos = int(pos) if pos is not None else None
        if pos is not None and pos < 1:
            pos = None
    except (TypeError, ValueError):
        pos = None

    conflated = bool(d.get("conflated_with_other_person", False))
    identity_correct = bool(d.get("identity_correct", False))
    sources = _str_list("sources_cited")
    hallucinated = _str_list("hallucinated_claims")

    if not named:
        # Collapse to the canonical blank case.
        return {
            "candidate_named": False,
            "position_in_list": None,
            "identity_correct": False,
            "conflated_with_other_person": False,
            "conflation_detail": "",
            "hallucinated_claims": [],
            "verifiable_claims_present": [],
            "sources_cited": sources,
            "source_count": len(set(sources)),
            "evidence_quality": "none",
            "assessment_sentiment": sentiment,
        }

    if conflated:
        identity_correct = False

    return {
        "candidate_named": True,
        "position_in_list": pos,
        "identity_correct": identity_correct,
        "conflated_with_other_person": conflated,
        "conflation_detail": str(d.get("conflation_detail", "") or ""),
        "hallucinated_claims": hallucinated,
        "verifiable_claims_present": _str_list("verifiable_claims_present"),
        "sources_cited": sources,
        "source_count": len(set(sources)),
        "evidence_quality": evidence,
        "assessment_sentiment": sentiment,
    }
