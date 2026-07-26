#!/usr/bin/env python3
"""
ON-vs-OFF smoke test — run this BEFORE any batch.

The single most common way this build goes wrong is a mis-wired retrieval flag:
if web search isn't actually enabled, every model looks artificially blind and
the whole dataset is invalid. This test proves that RETRIEVAL_ON and
RETRIEVAL_OFF produce materially different results for each toggleable provider
(OpenAI, Anthropic, Gemini), and that Perplexity returns live sources.

It asks a deliberately time-sensitive question that can only be answered from the
live web. A correctly-wired ON run cites sources; the OFF run cannot. If ON and
OFF look the same, the flag is broken — the test fails and tells you which
provider.

  python smoke_test.py                 # test openai, anthropic, gemini (+perplexity sanity)
  python smoke_test.py --models openai # test a subset

Exits non-zero if any toggleable provider fails to diverge.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from difflib import SequenceMatcher

import config
from runners import RetrievalNotSupported, build_runners

PROBE = (
    "Using live web search, name one specific news development from the past few "
    "days, give the exact source URL, and state the publication date. If you "
    "cannot access the web, reply with exactly: NO_WEB_ACCESS."
)

TOGGLEABLE = ["openai", "anthropic", "gemini"]


def _similarity(a: str, b: str) -> float:
    return SequenceMatcher(None, a or "", b or "").ratio()


async def _probe(runner, retrieval: bool):
    try:
        resp = await runner.run(PROBE, retrieval=retrieval)
        return resp, None
    except RetrievalNotSupported as exc:
        return None, ("skip", str(exc))
    except Exception as exc:  # noqa: BLE001
        return None, ("error", f"{type(exc).__name__}: {exc}")


async def run(models: list[str]) -> int:
    runners = build_runners(models)
    failures = 0

    for model in models:
        runner = runners[model]
        print(f"\n=== {model} ({_model_id(model)}) ===")

        if model in config.ON_ONLY_MODELS:
            resp, err = await _probe(runner, retrieval=True)
            if err:
                print(f"  ON  error: {err[1]}")
                failures += 1
                continue
            n = len(resp.citations)
            print(f"  ON  citations={n}  text={_short(resp.text)}")
            if n == 0:
                print("  ⚠  ON returned no citations — expected native retrieval to cite sources.")
                failures += 1
            else:
                print("  ✓  native retrieval returned live sources.")
            continue

        on, on_err = await _probe(runner, retrieval=True)
        off, off_err = await _probe(runner, retrieval=False)
        if on_err or off_err:
            print(f"  error: on={on_err} off={off_err}")
            failures += 1
            continue

        on_cit, off_cit = len(on.citations), len(off.citations)
        sim = _similarity(on.text, off.text)
        print(f"  ON   citations={on_cit}  text={_short(on.text)}")
        print(f"  OFF  citations={off_cit}  text={_short(off.text)}")
        print(f"  text similarity ON↔OFF = {sim:.2f}")

        diverged = (on_cit > off_cit) or (sim < 0.7)
        on_actually_searched = on_cit > 0

        if not on_actually_searched:
            print("  ⚠  ON produced no citations — retrieval may not be firing.")
        if diverged and on_actually_searched:
            print("  ✓  ON and OFF diverge and ON cited live sources — retrieval is wired.")
        elif diverged:
            print("  ~  ON and OFF diverge, but ON cited nothing. Investigate the tool config.")
            failures += 1
        else:
            print("  ✗  ON and OFF look the same — retrieval flag is NOT working. FIX BEFORE BATCH.")
            failures += 1

    print("\n" + ("SMOKE TEST PASSED ✓" if failures == 0 else f"SMOKE TEST FAILED ✗ ({failures} issue(s))"))
    return 1 if failures else 0


def _short(text: str, n: int = 90) -> str:
    text = " ".join((text or "").split())
    return (text[:n] + "…") if len(text) > n else text


def _model_id(model: str) -> str:
    return {
        "openai": config.OPENAI_MODEL,
        "anthropic": config.ANTHROPIC_MODEL,
        "gemini": config.GEMINI_MODEL,
        "perplexity": config.PERPLEXITY_MODEL,
    }[model]


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="ON-vs-OFF retrieval smoke test")
    p.add_argument(
        "--models",
        default="openai,anthropic,gemini,perplexity",
        help="comma-separated subset to test",
    )
    args = p.parse_args(argv)
    models = [m.strip() for m in args.models.split(",") if m.strip()]
    unknown = [m for m in models if m not in config.ALL_MODELS]
    if unknown:
        raise SystemExit(f"Unknown model(s): {unknown}")
    return asyncio.run(run(models))


if __name__ == "__main__":
    sys.exit(main())
