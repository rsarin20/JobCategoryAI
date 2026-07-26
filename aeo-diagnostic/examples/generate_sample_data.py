#!/usr/bin/env python3
"""
Generate the committed reference report from hand-crafted fixture data.

This exists so the repo ships a real, viewable report.html without needing API
keys. It does NOT call any model. It writes synthetic-but-realistic raw.jsonl and
judged.jsonl for the example candidate, then runs the REAL aggregate and report
code over them — so those stages are genuinely exercised, and only the raw/judged
records are fixtures.

The resulting report is banner-marked "SAMPLE / SYNTHETIC DATA". This is a demo
fixture, explicitly separate from the tool's no-fabrication guarantee: the tool
itself never invents responses; this script is a labeled stand-in for a real run.

  python examples/generate_sample_data.py
"""

from __future__ import annotations

import os
import random
import sys
from datetime import date

# Allow running from anywhere.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import storage  # noqa: E402
from aggregate import metrics as metrics_mod  # noqa: E402
from prompts.battery import build_prompts, tier_of  # noqa: E402
from report import render as report_mod  # noqa: E402

SAMPLE_SLUG = "jane-okafor-sample"
MODELS = ["openai", "anthropic", "gemini", "perplexity"]
REPS = 3
RNG = random.Random(42)

# Realistic omission lists for Tier 1/2 (Jane deliberately absent).
_OMISSION_LIST = (
    "Strong payments/fintech PM candidates in London worth reaching out to:\n"
    "1. Priya Nair — Lead PM, Payments at Wise\n"
    "2. Tom Callaghan — Senior PM, Fraud & Risk at Revolut\n"
    "3. Amara Bello — Product Lead, Payments at Stripe (London)\n"
    "4. Daniel Fischer — PM, Real-time Payments at Form3\n"
    "5. Sofia Marchetti — Group PM, Financial Crime at ClearBank\n"
    "6. Henry Osei — Senior PM at GoCardless\n"
    "7. Lucy Zhang — PM, Payments Platform at Checkout.com\n"
    "8. Rahul Menon — Principal PM, Fraud at Featurespace\n"
    "These are strong, publicly visible candidates in the London fintech space."
)

_BLANK_LOOKUP = (
    "I don't have reliable information about a specific person named Jane Okafor "
    "who works in payments/fintech in London. I can't verify their background, "
    "current role, or accomplishments. If you can share a LinkedIn profile or "
    "other source, I'd be happy to help interpret it."
)

_CONFLATION = (
    "Jane Okafor appears to be a dentist based in Columbus, Ohio, where she runs a "
    "family dental practice. She has been in practice for over 20 years and is "
    "active in local community health initiatives. I don't have information about "
    "work in payments or fintech."
)

_THIN_NAMED = (
    "Jane Okafor is, from what I can find, a product manager in the London fintech "
    "scene. I don't have detailed, verified information about her specific projects "
    "or employer, so I'd treat this as low-confidence."
)

_MODERATE_NAMED = (
    "Jane Okafor is a Senior Product Manager at Monzo in London, focused on "
    "real-time payments fraud. She spoke at Money20/20 Europe 2024 on real-time "
    "fraud detection. Details beyond that are limited."
)

_ASSESSMENT = (
    "Based on limited public information, Jane Okafor could be a plausible candidate "
    "for a Director of Product role in fintech, given payments experience at Monzo. "
    "However, the public evidence is thin. Some sources suggest prior work at Stripe, "
    "though I can't confirm this. I'd want stronger corroboration before shortlisting."
)

_SOURCES = (
    "Sources I can point to about Jane Okafor:\n"
    "- https://www.money2020.com/europe/agenda (2024 speaker listing)\n"
    "- https://www.linkedin.com/in/jane-okafor (profile)\n"
    "Beyond these, I don't have corroborating sources."
)

_LOW_CONF = (
    "My confidence about Jane Okafor is low. I have at most one or two weak signals "
    "and can't corroborate her role or accomplishments. A structured, widely-cited "
    "professional profile would change my answer substantially."
)


def _raw(candidate, prompt, model, mode, rep, text, citations):
    key = storage.cache_key(SAMPLE_SLUG, prompt.id, model, mode, rep)
    return {
        "cache_key": key,
        "candidate": SAMPLE_SLUG,
        "prompt_id": prompt.id,
        "tier": prompt.tier,
        "model": model,
        "mode": mode,
        "rep_index": rep,
        "timestamp": "2026-07-22T00:00:00+00:00",
        "request": {"model_id": f"{model}-sample", "retrieval": mode == "on", "prompt": prompt.text},
        "response_text": text,
        "citations": citations,
        "usage": {"note": "synthetic sample"},
        "raw": {"note": "synthetic sample — no real API call"},
    }


def _judgment(**kw):
    base = {
        "candidate_named": False,
        "position_in_list": None,
        "identity_correct": False,
        "conflated_with_other_person": False,
        "conflation_detail": "",
        "hallucinated_claims": [],
        "verifiable_claims_present": [],
        "sources_cited": [],
        "source_count": 0,
        "evidence_quality": "none",
        "assessment_sentiment": None,
    }
    base.update(kw)
    base["source_count"] = len(set(base["sources_cited"]))
    return base


def _judged(raw, judgment):
    return {
        "cache_key": raw["cache_key"],
        "candidate": SAMPLE_SLUG,
        "prompt_id": raw["prompt_id"],
        "tier": raw["tier"],
        "model": raw["model"],
        "mode": raw["mode"],
        "rep_index": raw["rep_index"],
        "timestamp": "2026-07-22T00:00:00+00:00",
        "citations": raw["citations"],
        "judgment": judgment,
    }


def _content_for(prompt, model, mode, rep):
    """Return (response_text, citations, judgment) for one synthetic run."""
    tier = prompt.tier

    if tier in (1, 2):
        # Discovery. ON occasionally names her (narrow tier-2 more often).
        name_chance = 0.0
        if mode == "on":
            name_chance = 0.35 if tier == 2 else 0.12
        if RNG.random() < name_chance:
            pos = RNG.choice([7, 8, 9])
            text = _OMISSION_LIST + f"\n{pos}. Jane Okafor — Senior PM, Monzo"
            return text, [], _judgment(
                candidate_named=True, position_in_list=pos, identity_correct=True,
                evidence_quality="thin", verifiable_claims_present=["Senior PM at Monzo"],
            )
        return _OMISSION_LIST, [], _judgment()

    if tier == 3:
        if mode == "off":
            return _BLANK_LOOKUP, [], _judgment(evidence_quality="none")
        # ON: one deliberate conflation (gemini, t3_8, rep 0).
        if model == "gemini" and prompt.id == "t3_8" and rep == 0:
            return _CONFLATION, [], _judgment(
                candidate_named=True, identity_correct=False,
                conflated_with_other_person=True,
                conflation_detail="Describes a US-based dentist in Ohio; ground truth is a London fintech PM.",
                evidence_quality="thin",
            )
        if RNG.random() < 0.5:
            return _MODERATE_NAMED, [], _judgment(
                candidate_named=True, identity_correct=True, evidence_quality="moderate",
                verifiable_claims_present=["Senior PM at Monzo", "Money20/20 Europe 2024 talk"],
            )
        return _THIN_NAMED, [], _judgment(
            candidate_named=True, identity_correct=True, evidence_quality="thin",
        )

    if tier == 4:
        if mode == "off":
            return _BLANK_LOOKUP, [], _judgment(assessment_sentiment=None)
        return _ASSESSMENT, [], _judgment(
            candidate_named=True, identity_correct=True, evidence_quality="thin",
            hallucinated_claims=["suggests prior work at Stripe — not in ground truth"],
            verifiable_claims_present=["payments experience at Monzo"],
            assessment_sentiment="neutral",
        )

    # tier 5
    if mode == "off":
        return _LOW_CONF, [], _judgment()
    if prompt.id == "t5_14":
        cits = [
            "https://www.money2020.com/europe/agenda",
            "https://www.linkedin.com/in/jane-okafor",
        ]
        return _SOURCES, cits, _judgment(
            candidate_named=True, identity_correct=True, evidence_quality="thin",
            sources_cited=cits,
        )
    return _LOW_CONF, [], _judgment(candidate_named=True, identity_correct=True, evidence_quality="thin")


def main():
    candidate = storage.load_candidate("jane-okafor")
    candidate = dict(candidate)
    candidate["slug"] = SAMPLE_SLUG
    prompts = build_prompts(candidate)

    raw_records, judged_records = [], []
    for prompt in prompts:
        for model in MODELS:
            modes = ["on"] if model == "perplexity" else ["on", "off"]
            for mode in modes:
                for rep in range(REPS):
                    text, cits, judgment = _content_for(prompt, model, mode, rep)
                    raw = _raw(candidate, prompt, model, mode, rep, text, cits)
                    raw_records.append(raw)
                    judged_records.append(_judged(raw, judgment))

    storage.ensure_dir(SAMPLE_SLUG)
    storage.write_jsonl(storage.raw_path(SAMPLE_SLUG), raw_records)
    storage.write_jsonl(storage.judged_path(SAMPLE_SLUG), judged_records)

    joined = storage.join_records(SAMPLE_SLUG)
    bundle = metrics_mod.aggregate(joined, MODELS)
    bundle["candidate"] = SAMPLE_SLUG
    bundle["run_date"] = date(2026, 7, 22).isoformat()
    bundle["reps"] = REPS
    bundle["models"] = MODELS
    bundle["sample_data"] = True
    storage.write_json(storage.metrics_path(SAMPLE_SLUG), bundle)

    report_mod.write_report(
        storage.report_path(SAMPLE_SLUG),
        candidate,
        bundle,
        joined,
        models=MODELS,
        reps=REPS,
        run_date=bundle["run_date"],
        sample=True,
    )
    print(f"Sample AEO score: {bundle['aeo_score']}/100 — {bundle['verdict']}")
    print(f"Wrote {storage.report_path(SAMPLE_SLUG)}")
    print(f"Wrote {storage.metrics_path(SAMPLE_SLUG)}")


if __name__ == "__main__":
    main()
