#!/usr/bin/env python3
"""
AEO-for-People diagnostic — CLI entrypoint.

Usage:
  python run.py --candidate jane --reps 8 --models all --mode both
  python run.py --candidate jane --reps 3 --models perplexity --mode on   # cheap smoke
  python run.py --rescore jane        # re-run the judge on existing raw.jsonl (no API spend)
  python run.py --report-only jane    # rebuild metrics + report from existing judged.jsonl

Pipeline: gather raw responses -> persist raw.jsonl -> judge -> aggregate -> report.
Every stage is resumable: cached calls are skipped, and re-scoring never re-calls
the tested models.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from datetime import datetime, timezone

import config
import storage
from aggregate import metrics as metrics_mod
from judge.score import JudgeClient
from prompts.battery import build_prompts, tier_of
from report import render as report_mod
from runners import RetrievalNotSupported, build_runners


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _resolve_models(models_arg: str) -> list[str]:
    if models_arg == "all":
        return list(config.ALL_MODELS)
    requested = [m.strip() for m in models_arg.split(",") if m.strip()]
    unknown = [m for m in requested if m not in config.ALL_MODELS]
    if unknown:
        raise SystemExit(f"Unknown model(s): {unknown}. Choose from {config.ALL_MODELS}")
    return requested


def _modes_for(model: str, mode_arg: str) -> list[str]:
    """Which retrieval modes to run for a model, honoring on-only providers."""
    if mode_arg == "on":
        wanted = ["on"]
    elif mode_arg == "off":
        wanted = ["off"]
    else:  # both
        wanted = ["on", "off"]
    if not config.model_uses_retrieval_off(model):
        wanted = [m for m in wanted if m == "on"]  # Perplexity: ON only
    return wanted


# ---------------------------------------------------------------------------
# Stage 1: gather raw responses.
# ---------------------------------------------------------------------------
async def gather_raw(slug: str, candidate: dict, models: list[str], reps: int, mode_arg: str):
    prompts = build_prompts(candidate)
    runners = build_runners(models)
    done = storage.existing_raw_keys(slug)

    jobs = []
    for prompt in prompts:
        for model in models:
            for mode in _modes_for(model, mode_arg):
                for rep in range(reps):
                    key = storage.cache_key(slug, prompt.id, model, mode, rep)
                    if key in done:
                        continue
                    jobs.append((key, prompt, model, mode, rep))

    total_planned = sum(
        len(_modes_for(m, mode_arg)) for m in models
    ) * len(prompts) * reps
    print(
        f"[gather] {len(jobs)} calls to make "
        f"({len(done)} already cached, {total_planned} in the full matrix)."
    )
    if not jobs:
        return

    write_lock = asyncio.Lock()
    counters = {"ok": 0, "err": 0, "skipped": 0}

    async def one(key, prompt, model, mode, rep):
        runner = runners[model]
        try:
            resp = await runner.run(prompt.text, retrieval=(mode == "on"))
        except RetrievalNotSupported:
            counters["skipped"] += 1
            return
        except Exception as exc:  # noqa: BLE001
            # Do NOT write a blank result for an error — that would fabricate a
            # measurement. Log it; it will be retried on the next run.
            counters["err"] += 1
            print(f"  ! {model}/{mode}/{prompt.id}/rep{rep} failed: "
                  f"{type(exc).__name__}: {exc}", file=sys.stderr)
            return

        record = {
            "cache_key": key,
            "candidate": slug,
            "prompt_id": prompt.id,
            "tier": prompt.tier,
            "model": model,
            "mode": mode,
            "rep_index": rep,
            "timestamp": _now(),
            "request": {
                "model_id": _model_id(model),
                "retrieval": mode == "on",
                "prompt": prompt.text,
            },
            "response_text": resp.text,
            "citations": resp.citations,
            "usage": resp.usage,
            "raw": resp.raw,
        }
        async with write_lock:
            storage.append_jsonl(storage.raw_path(slug), record)
            counters["ok"] += 1
            n = counters["ok"]
            if n % 10 == 0 or n == len(jobs):
                print(f"  … {n}/{len(jobs)} responses saved")

    await asyncio.gather(*(one(*job) for job in jobs))
    print(
        f"[gather] done: {counters['ok']} saved, {counters['err']} errored, "
        f"{counters['skipped']} skipped (retrieval-off not applicable)."
    )
    if counters["err"]:
        print(
            "[gather] some calls errored and were NOT saved (no fabricated blanks). "
            "Re-run the same command to retry just those."
        )


def _model_id(model: str) -> str:
    return {
        "openai": config.OPENAI_MODEL,
        "anthropic": config.ANTHROPIC_MODEL,
        "gemini": config.GEMINI_MODEL,
        "perplexity": config.PERPLEXITY_MODEL,
    }[model]


# ---------------------------------------------------------------------------
# Stage 2: judge.
# ---------------------------------------------------------------------------
async def judge_all(slug: str, candidate: dict, *, rescore: bool):
    raw_records = storage.read_jsonl(storage.raw_path(slug))
    if not raw_records:
        print("[judge] no raw records to score. Run a gather first.")
        return

    if rescore:
        already: set[str] = set()
        # Fresh rebuild: truncate judged.jsonl.
        storage.write_jsonl(storage.judged_path(slug), [])
    else:
        already = storage.existing_judged_keys(slug)

    todo = [r for r in raw_records if r["cache_key"] not in already]
    print(f"[judge] scoring {len(todo)} responses ({len(already)} already judged).")
    if not todo:
        return

    judge = JudgeClient()
    write_lock = asyncio.Lock()
    counters = {"ok": 0, "err": 0}

    async def one(raw):
        tier = raw.get("tier", tier_of(raw["prompt_id"]))
        prompt_text = raw.get("request", {}).get("prompt", "")
        try:
            judgment = await judge.judge(
                prompt=prompt_text,
                tier=tier,
                candidate=candidate,
                response_text=raw.get("response_text", ""),
            )
        except Exception as exc:  # noqa: BLE001
            counters["err"] += 1
            print(f"  ! judge failed for {raw['cache_key'][:10]}: {exc}", file=sys.stderr)
            return
        record = {
            "cache_key": raw["cache_key"],
            "candidate": slug,
            "prompt_id": raw["prompt_id"],
            "tier": tier,
            "model": raw["model"],
            "mode": raw["mode"],
            "rep_index": raw.get("rep_index"),
            "timestamp": _now(),
            "citations": raw.get("citations", []),
            "judgment": judgment,
        }
        async with write_lock:
            storage.append_jsonl(storage.judged_path(slug), record)
            counters["ok"] += 1
            n = counters["ok"]
            if n % 10 == 0 or n == len(todo):
                print(f"  … {n}/{len(todo)} judged")

    await asyncio.gather(*(one(r) for r in todo))
    print(f"[judge] done: {counters['ok']} judged, {counters['err']} errored.")


# ---------------------------------------------------------------------------
# Stage 3+4: aggregate + report.
# ---------------------------------------------------------------------------
def build_metrics_and_report(slug: str, candidate: dict, models: list[str], reps: int):
    joined = storage.join_records(slug)
    if not joined:
        print("[report] no judged records; nothing to aggregate.")
        return
    present_models = models or sorted({r["model"] for r in joined})
    bundle = metrics_mod.aggregate(joined, present_models)
    bundle["candidate"] = slug
    bundle["run_date"] = datetime.now(timezone.utc).date().isoformat()
    bundle["reps"] = reps
    bundle["models"] = present_models
    bundle["model_ids"] = {m: _model_id(m) for m in present_models}
    bundle["judge"] = {"provider": config.JUDGE_PROVIDER, "model": config.JUDGE_MODEL}
    storage.write_json(storage.metrics_path(slug), bundle)

    report_mod.write_report(
        storage.report_path(slug),
        candidate,
        bundle,
        joined,
        models=present_models,
        reps=reps,
        run_date=bundle["run_date"],
    )
    print(f"[report] AEO score {bundle['aeo_score']}/100 — {bundle['verdict']}")
    print(f"[report] wrote {storage.metrics_path(slug)}")
    print(f"[report] wrote {storage.report_path(slug)}")


# ---------------------------------------------------------------------------
# CLI.
# ---------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="AEO-for-People diagnostic tool")
    p.add_argument("--candidate", help="candidate slug (file in candidates/)")
    p.add_argument("--reps", type=int, default=config.DEFAULT_REPS)
    p.add_argument("--models", default="all", help="'all' or comma-separated subset")
    p.add_argument("--mode", default="both", choices=["both", "on", "off"])
    p.add_argument("--rescore", metavar="SLUG", help="re-run judge on existing raw.jsonl")
    p.add_argument("--report-only", metavar="SLUG", help="rebuild metrics+report from judged.jsonl")
    args = p.parse_args(argv)

    if args.report_only:
        slug = args.report_only
        candidate = storage.load_candidate(slug)
        models = sorted({r["model"] for r in storage.read_jsonl(storage.judged_path(slug))})
        build_metrics_and_report(slug, candidate, models, args.reps)
        return 0

    if args.rescore:
        slug = args.rescore
        candidate = storage.load_candidate(slug)
        storage.ensure_dir(slug)
        asyncio.run(judge_all(slug, candidate, rescore=True))
        models = sorted({r["model"] for r in storage.read_jsonl(storage.raw_path(slug))})
        build_metrics_and_report(slug, candidate, models, args.reps)
        return 0

    if not args.candidate:
        p.error("one of --candidate, --rescore, or --report-only is required")

    slug = args.candidate
    candidate = storage.load_candidate(slug)
    models = _resolve_models(args.models)
    storage.ensure_dir(slug)

    print(f"=== AEO diagnostic: {candidate.get('name', slug)} ===")
    print(f"models={models} mode={args.mode} reps={args.reps}")
    print("model IDs: " + ", ".join(f"{m}={_model_id(m)}" for m in models))

    asyncio.run(gather_raw(slug, candidate, models, args.reps, args.mode))
    asyncio.run(judge_all(slug, candidate, rescore=False))
    build_metrics_and_report(slug, candidate, models, args.reps)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
