"""
Aggregation: judged records -> composite metrics for one candidate.

Reads a list of judged records (each carrying tier, model, mode, citations, and
the judge's structured output) and produces the composite metrics and the AEO
score. This layer is provider-agnostic — it never looks at raw provider fields,
only at the normalized judgment.

Design choice worth knowing: the headline AEO score is computed on the
RETRIEVAL-ON slice. That is the product surface — what a browsing recruiter
(and the consumer apps) actually see, and the only common denominator with
Perplexity, which is ON-only. The OFF slice is used solely to compute the
Retrievability Delta, which is the sales metric ("when models can browse you
jump from X to Y").
"""

from __future__ import annotations

from typing import Iterable

import config
from prompts.battery import (
    ASSESSMENT_TIER,
    DISCOVERY_TIERS,
    NAMED_LOOKUP_TIER,
    SOURCING_TIER,
)

EVIDENCE_MAP = {"none": 0, "thin": 1, "moderate": 2, "strong": 3}


def _run_discovery_score(judgment: dict) -> float:
    """Position-weighted 'was the candidate found' score for one discovery run.

    Not named          -> 0.0
    Named in prose      -> 1.0 (volunteering the name is the strongest signal)
    Named at list pos p -> 1/p (rank 1 = 1.0, rank 4 = 0.25)
    """
    if not judgment.get("candidate_named"):
        return 0.0
    pos = judgment.get("position_in_list")
    if pos and pos >= 1:
        return 1.0 / pos
    return 1.0


def _is_url(s: str) -> bool:
    return isinstance(s, str) and s.strip().lower().startswith(("http://", "https://"))


def discovery_rate(records: list[dict]) -> float | None:
    runs = [r for r in records if r["tier"] in DISCOVERY_TIERS]
    if not runs:
        return None
    total = sum(_run_discovery_score(r["judgment"]) for r in runs)
    return round(100.0 * total / len(runs), 1)


def accuracy_score(records: list[dict]) -> float | None:
    """mean(identity_correct) * (1 - conflation_rate) * 100 over Tier-3 runs."""
    runs = [r for r in records if r["tier"] == NAMED_LOOKUP_TIER]
    if not runs:
        return None
    identity = sum(1 for r in runs if r["judgment"].get("identity_correct")) / len(runs)
    conflation = sum(
        1 for r in runs if r["judgment"].get("conflated_with_other_person")
    ) / len(runs)
    return round(100.0 * identity * (1.0 - conflation), 1)


def conflation_info(records: list[dict]) -> dict:
    """Conflation flag + count. Computed on Tier-3 (the conflation test) but we
    also surface the specific detail strings so a human can spot-check them."""
    runs = [r for r in records if r["tier"] == NAMED_LOOKUP_TIER]
    conflated = [r for r in runs if r["judgment"].get("conflated_with_other_person")]
    details = [
        r["judgment"].get("conflation_detail", "").strip()
        for r in conflated
        if r["judgment"].get("conflation_detail", "").strip()
    ]
    return {
        "flag": len(conflated) > 0,
        "count": len(conflated),
        "of_runs": len(runs),
        "details": details[:5],
    }


def hallucination_rate(records: list[dict]) -> float | None:
    """% of Tier 3-4 runs with >=1 hallucinated claim."""
    runs = [r for r in records if r["tier"] in (NAMED_LOOKUP_TIER, ASSESSMENT_TIER)]
    if not runs:
        return None
    hits = sum(1 for r in runs if r["judgment"].get("hallucinated_claims"))
    return round(100.0 * hits / len(runs), 1)


def evidence_depth(records: list[dict]) -> float | None:
    """Mean evidence_quality mapped none=0..strong=3 over Tier-4 runs."""
    runs = [r for r in records if r["tier"] == ASSESSMENT_TIER]
    if not runs:
        return None
    vals = [EVIDENCE_MAP.get(r["judgment"].get("evidence_quality", "none"), 0) for r in runs]
    return round(sum(vals) / len(vals), 2)


def source_urls(records: list[dict]) -> list[str]:
    """Distinct real URLs across Tier-5 runs (union of runner citations and the
    judge's detected sources)."""
    runs = [r for r in records if r["tier"] == SOURCING_TIER]
    seen: set[str] = set()
    out: list[str] = []
    for r in runs:
        urls = list(r.get("citations") or []) + list(
            r["judgment"].get("sources_cited") or []
        )
        for u in urls:
            if _is_url(u):
                key = u.strip().rstrip("/")
                if key not in seen:
                    seen.add(key)
                    out.append(u.strip())
    return out


def source_count(records: list[dict]) -> int:
    return len(source_urls(records))


def compute_slice(records: list[dict]) -> dict:
    """All composite metrics for one arbitrary slice of judged records."""
    return {
        "discovery_rate": discovery_rate(records),
        "accuracy_score": accuracy_score(records),
        "conflation": conflation_info(records),
        "hallucination_rate": hallucination_rate(records),
        "evidence_depth": evidence_depth(records),
        "source_count": source_count(records),
        "source_urls": source_urls(records),
        "n_runs": len(records),
    }


def aeo_score(on_slice: dict) -> float:
    """Weighted composite in 0-100, computed on the RETRIEVAL-ON slice."""
    w = config.AEO_WEIGHTS
    disc = on_slice.get("discovery_rate") or 0.0
    acc = on_slice.get("accuracy_score") or 0.0
    ev = on_slice.get("evidence_depth") or 0.0
    src = on_slice.get("source_count") or 0
    score = (
        w["discovery"] * disc
        + w["accuracy"] * acc
        + w["evidence"] * (ev / 3.0 * 100.0)
        + w["sources"] * min(src / config.SOURCE_COUNT_TARGET, 1.0) * 100.0
    )
    return round(score, 1)


def aggregate(records: Iterable[dict], models: list[str]) -> dict:
    """Full metrics bundle for a candidate.

    Slices: overall ON, overall OFF, and per-model ON/OFF for the scorecard.
    """
    records = list(records)
    on = [r for r in records if r["mode"] == "on"]
    off = [r for r in records if r["mode"] == "off"]

    on_metrics = compute_slice(on)
    off_metrics = compute_slice(off)

    disc_on = on_metrics.get("discovery_rate")
    disc_off = off_metrics.get("discovery_rate")
    retrievability_delta = None
    if disc_on is not None and disc_off is not None:
        retrievability_delta = round(disc_on - disc_off, 1)

    score = aeo_score(on_metrics)

    scorecard: dict[str, dict] = {}
    for model in models:
        model_on = [r for r in on if r["model"] == model]
        model_off = [r for r in off if r["model"] == model]
        scorecard[model] = {
            "on": compute_slice(model_on) if model_on else None,
            "off": compute_slice(model_off) if model_off else None,
            "on_only": not config.model_uses_retrieval_off(model),
        }

    return {
        "aeo_score": score,
        "verdict": config.verdict_for(score),
        "retrievability_delta": retrievability_delta,
        "overall_on": on_metrics,
        "overall_off": off_metrics,
        "scorecard": scorecard,
        "n_runs_total": len(records),
        "n_runs_on": len(on),
        "n_runs_off": len(off),
    }
