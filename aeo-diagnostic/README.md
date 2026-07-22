# AEO-for-People Diagnostic

A command-line tool that measures how a given professional ("candidate") surfaces
across four AI assistants — **ChatGPT, Claude, Gemini, and Perplexity** — via
their **APIs**, and generates a single-page HTML report per candidate.

This is a validation instrument, not a product. It optimizes for correctness and
clear reports. The thesis it tests: recruiters increasingly research people
*inside* AI chatbots, and most professionals are invisible or misrepresented
there. This tool proves that to a candidate so they want it fixed.

---

## The one thing that matters most: retrieval must be ON

Three of the four APIs **do not browse the web by default**. This tool explicitly
enables retrieval per provider:

| Provider | How retrieval is enabled | Where in the code |
|---|---|---|
| OpenAI | attach the `web_search` tool (Responses API) | `runners/openai_runner.py` |
| Anthropic | enable the `web_search` server tool | `runners/anthropic_runner.py` |
| Gemini | enable Google Search grounding in the config | `runners/gemini_runner.py` |
| Perplexity | native to `sonar` / `sonar-pro` — nothing to enable | `runners/perplexity_runner.py` |

If retrieval is not actually enabled, **every candidate looks artificially blank
and the whole dataset is invalid.** Before any batch, run the smoke test — it
proves ON and OFF diverge:

```bash
python smoke_test.py
```

It exits non-zero if any toggleable provider fails to diverge. Perplexity is the
reference implementation (retrieval is native and closest to the consumer app);
it is **retrieval-ON only** everywhere.

> Model IDs, tool names, and grounding config are provider-specific and
> versioned. **Verify them against current official docs at build time** — they
> live in `config.py` and are env-overridable so you never edit a runner to fix
> one. Confirm against: OpenAI web-search tool, Anthropic web-search tool, Gemini
> Google Search grounding, Perplexity Sonar docs.

---

## Setup

```bash
cd aeo-diagnostic
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

cp .env.example .env      # then fill in your API keys
set -a; source .env; set +a   # load into the environment
```

You only need keys for the providers you actually run. The judge defaults to
Anthropic (`claude-haiku-4-5`), reusing `ANTHROPIC_API_KEY`; set
`AEO_JUDGE_PROVIDER=openai` to use an OpenAI model instead.

---

## Usage

```bash
# Cheap smoke test of the whole loop — Perplexity only, 3 reps, retrieval on:
python run.py --candidate jane-okafor --reps 3 --models perplexity --mode on

# Full run: all four models, both retrieval modes, 8 reps:
python run.py --candidate jane-okafor --reps 8 --models all --mode both

# Re-score existing raw responses with the judge (no API spend on tested models):
python run.py --rescore jane-okafor

# Rebuild metrics + report from existing judged data (no API calls at all):
python run.py --report-only jane-okafor
```

Outputs land in `out/{slug}/`:

| File | What it is |
|---|---|
| `raw.jsonl` | every API call + full response (audit + re-scoring source) |
| `judged.jsonl` | the judge's structured score per response |
| `metrics.json` | composite metrics + AEO score |
| `report.html` | the deliverable — one self-contained page, print-to-PDF friendly |

**Resumability is free.** Each call is cached by
`sha256(candidate + prompt_id + model + mode + rep_index)`. A crashed batch
resumes by re-running the same command — cached calls are skipped, and errored
calls are *not* saved (so they retry rather than becoming fabricated blanks).

---

## Adding a candidate

Drop a JSON file in `candidates/{slug}.json`. See `candidates/jane-okafor.json`
for the full example. Schema:

```json
{
  "slug": "jane-okafor",
  "name": "Jane Okafor",
  "current_role": "Senior Product Manager",
  "current_company": "Monzo",
  "location": "London",
  "domain": "payments / fintech PM",
  "specialty": "real-time payments fraud systems",
  "target_role": "Director of Product, fintech",
  "claimed_achievement": "shipped a real-time fraud-scoring system",
  "oss_or_public": "spoke at Money20/20 Europe 2024",
  "known_aliases": ["J. Okafor"],
  "ground_truth_notes": "Everything TRUE about this person. Fed to the JUDGE ONLY, to detect conflation and hallucination. NEVER shown to the tested models."
}
```

`ground_truth_notes` is judge-only and never interpolated into any prompt sent to
the tested models — that would contaminate the measurement.

---

## How to read the report

1. **Headline score + verdict band** — `Invisible 0–20 · Faint 21–40 · Emerging
   41–60 · Established 61–80 · Dominant 81–100`.
2. **What the models actually said** — three real, unedited excerpts, worst
   first: the recruiter-style list that omits them, a direct lookup that came up
   empty, and any conflation (the model describing a different person under their
   name). Verbatim — never paraphrased.
3. **Four-model scorecard** — Discovery / Accuracy / Evidence / Sources per model,
   retrieval on vs off. Perplexity is flagged "closest to what recruiters
   actually see."
4. **Why this is happening** — three bullets tied to their real numbers
   (retrievability, structure, corroboration).
5. **What changes it** — the soft CTA. For the test, the reply *is* the metric.
6. **Method footnote** — the API-vs-consumer-app caveat, rep count, and run date.

### The metrics

| Metric | Definition |
|---|---|
| Discovery Rate | % of discovery runs (Tiers 1–2) where named, position-weighted |
| Retrievability Delta | Discovery Rate (ON) − Discovery Rate (OFF) — the sales metric |
| Accuracy Score | mean(identity_correct) × (1 − conflation_rate) × 100 (Tier 3) |
| Conflation flag + count | any Tier-3 run describes a different person |
| Hallucination Rate | % of Tier 3–4 runs with ≥1 invented credential |
| Evidence Depth | mean evidence_quality mapped none=0…strong=3 (Tier 4) |
| Source Count | distinct real URLs across Tier-5 runs |

**AEO Score (0–100)**, computed on the retrieval-ON slice (the product surface):

```
0.40·DiscoveryRate + 0.25·AccuracyScore + 0.20·(EvidenceDepth/3·100) + 0.15·min(SourceCount/5,1)·100
```

Weights live in `config.py`. Don't over-tune before you have real distributions.

---

## Rough cost per candidate

The full matrix is ≈ 15 prompts × 4 models × ~1.75 avg modes × 8 reps ≈ **~840
tested-model calls per candidate**, plus ~840 cheap judge calls. Outputs are
short (discovery answers, capped by `MAX_OUTPUT_TOKENS`). Expect **single-digit
to low-tens of dollars per candidate at 8 reps**, dominated by Perplexity
Sonar-Pro and the Opus / GPT-5 discovery runs. The judge is cheap.

Always run a 3-rep Perplexity-only smoke first (`--reps 3 --models perplexity
--mode on`) to prove the loop before spending on the full matrix.

---

## Guardrails (built in, and on you)

- **Never fabricate.** A blank result is a real, valuable result. Errored API
  calls are not saved as blanks; the judge and report never invent content.
- **Ground truth is judge-only.** Never injected into prompts sent to the tested
  models.
- **Don't batch-run strangers.** Only run people you are about to send their own
  report to — generating profiles of random people via API reintroduces the
  data-broker posture this is designed to avoid.
- **Timestamp everything.** Model behavior drifts; the run date is in the report.

---

## The reference report

`out/jane-okafor-sample/report.html` is a committed reference, generated from
hand-crafted fixture data (no API calls) so you can see the format without keys:

```bash
python examples/generate_sample_data.py
```

It is banner-marked **SAMPLE / SYNTHETIC DATA** and is about a fictional person.
It exercises the real aggregation and report code — only the raw/judged records
are fixtures.

---

## Architecture

```
aeo-diagnostic/
  candidates/            input: one JSON per candidate
  prompts/battery.py     the 15 templated prompts across 5 tiers
  runners/               the ONLY provider-specific code
    base.py              Runner interface + uniform Response dataclass + backoff
    openai_runner.py  anthropic_runner.py  gemini_runner.py  perplexity_runner.py
  judge/score.py         LLM-as-judge -> structured JSON per response
  aggregate/metrics.py   judged scores -> composite metrics + AEO score
  report/render.py       metrics + verbatim excerpts -> one HTML file
  report/template.html   inline CSS, no JS, print-to-PDF friendly
  storage.py             JSONL persistence + cache keys + join
  config.py              model IDs, concurrency caps, weights (all env-overridable)
  run.py                 CLI entrypoint
  smoke_test.py          the ON-vs-OFF divergence check
  out/{slug}/            raw.jsonl · judged.jsonl · metrics.json · report.html
```

Everything downstream of the runners is provider-agnostic: it reads `raw.jsonl`
and never touches provider-specific fields. If you find yourself special-casing a
provider outside `runners/`, the abstraction has leaked.
