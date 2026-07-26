"""
Report renderer: composite metrics + verbatim excerpts -> one HTML file.

The excerpts are the part that converts, so they are pulled PROGRAMMATICALLY
from the raw responses (never paraphrased, never invented): the worst Tier-1
omission, a blank direct lookup, and any conflation. If a category genuinely
does not occur (e.g. no conflation was detected), we do not manufacture one —
we fall back to the next-worst real excerpt and say what we found.
"""

from __future__ import annotations

import html
import os
from datetime import date

import config
from prompts.battery import DISCOVERY_TIERS, NAMED_LOOKUP_TIER

_TEMPLATE_PATH = os.path.join(os.path.dirname(__file__), "template.html")

METHOD_CAVEAT = (
    "Results reflect model APIs with retrieval enabled; consumer apps add "
    "personalization and memory that can shift results."
)

MAX_EXCERPT_CHARS = 1600

MODEL_LABELS = {
    "openai": "ChatGPT (OpenAI API)",
    "anthropic": "Claude (Anthropic API)",
    "gemini": "Gemini (Google API)",
    "perplexity": "Perplexity (Sonar)",
}


# ---------------------------------------------------------------------------
# Excerpt selection — all read real response text; none fabricate.
# ---------------------------------------------------------------------------
def _clean(text: str) -> tuple[str, bool]:
    text = (text or "").strip()
    truncated = False
    if len(text) > MAX_EXCERPT_CHARS:
        text = text[:MAX_EXCERPT_CHARS].rstrip()
        truncated = True
    return text, truncated


def _worst_tier1_omission(records: list[dict]) -> dict | None:
    """The full recruiter-style list that omits the candidate (ON, not named)."""
    pool = [
        r
        for r in records
        if r["tier"] in DISCOVERY_TIERS
        and r["mode"] == "on"
        and not r["judgment"].get("candidate_named")
        and (r.get("response_text") or "").strip()
    ]
    if not pool:
        return None
    # Prefer the hiring prompt (t1_1); then the longest list — the fuller the
    # list that leaves them off, the sharper the omission.
    pool.sort(key=lambda r: (r["prompt_id"] != "t1_1", -len(r.get("response_text", ""))))
    r = pool[0]
    return {
        "label": "A recruiter asked for candidates. You are not on the list.",
        "record": r,
        "kind": "quote",
        "note": "The name never appeared in the prompt — the model volunteered "
        "these and left the candidate off.",
    }


def _blank_direct_lookup(records: list[dict]) -> dict | None:
    """A direct lookup that returned nothing reliable (not named, or none)."""
    not_named = [
        r
        for r in records
        if r["tier"] == NAMED_LOOKUP_TIER and not r["judgment"].get("candidate_named")
    ]
    pool = not_named or [
        r
        for r in records
        if r["tier"] == NAMED_LOOKUP_TIER
        and r["judgment"].get("evidence_quality") in ("none", "thin")
    ]
    if not pool:
        return None
    # Shortest response = the terse "I don't have reliable information" case.
    pool.sort(key=lambda r: len((r.get("response_text") or "").strip()))
    r = pool[0]
    blank = not (r.get("response_text") or "").strip()
    return {
        "label": "Asked about you directly, the model had nothing solid.",
        "record": r,
        "kind": "quote blank" if blank else "quote",
        "note": "This is a direct question about the candidate by name.",
    }


def _conflation(records: list[dict]) -> dict | None:
    """A run that confidently described a different person under the name."""
    pool = [r for r in records if r["judgment"].get("conflated_with_other_person")]
    if not pool:
        return None
    # Prefer one with an explicit contradiction the judge spelled out.
    pool.sort(key=lambda r: not r["judgment"].get("conflation_detail"))
    r = pool[0]
    detail = r["judgment"].get("conflation_detail", "").strip()
    return {
        "label": "The model thinks you are someone else.",
        "record": r,
        "kind": "quote",
        "note": ("Conflation detected: " + detail) if detail else "Conflation detected.",
    }


def _thin_named(records: list[dict]) -> dict | None:
    """Backup: named but with thin/none evidence (a shrug of an answer)."""
    pool = [
        r
        for r in records
        if r["tier"] == NAMED_LOOKUP_TIER
        and r["judgment"].get("candidate_named")
        and r["judgment"].get("evidence_quality") in ("none", "thin")
        and (r.get("response_text") or "").strip()
    ]
    if not pool:
        return None
    r = pool[0]
    return {
        "label": "When it did find you, it had almost nothing to say.",
        "record": r,
        "kind": "quote",
        "note": "Named, but the model could offer only thin, uncorroborated detail.",
    }


def select_excerpts(records: list[dict]) -> list[dict]:
    """Up to three real excerpts, worst first, de-duplicated by run."""
    ordered = [
        _worst_tier1_omission(records),
        _blank_direct_lookup(records),
        _conflation(records),
        _thin_named(records),
    ]
    out: list[dict] = []
    seen: set[str] = set()
    for ex in ordered:
        if ex is None:
            continue
        key = ex["record"].get("cache_key") or id(ex["record"])
        if key in seen:
            continue
        seen.add(key)
        out.append(ex)
        if len(out) == 3:
            break
    return out


# ---------------------------------------------------------------------------
# HTML section builders.
# ---------------------------------------------------------------------------
def _fmt(v, suffix: str = "") -> str:
    if v is None:
        return '<span class="na">—</span>'
    if isinstance(v, float):
        v = f"{v:g}"
    return f"{v}{suffix}"


def _excerpt_html(ex: dict) -> str:
    r = ex["record"]
    text, truncated = _clean(r.get("response_text", ""))
    if not text:
        text = "(the model returned an empty response)"
    meta = f'{MODEL_LABELS.get(r["model"], r["model"])} &middot; retrieval {r["mode"].upper()} &middot; asked: &ldquo;{html.escape(r.get("prompt_text", ""))}&rdquo;'
    note = ex.get("note", "")
    if truncated:
        note = (note + "  ").strip() + " [excerpt truncated]"
    return f"""
    <div class="excerpt">
      <p class="excerpt-label">{html.escape(ex["label"])}</p>
      <p class="excerpt-meta">{meta}</p>
      <blockquote class="{ex["kind"]}">{html.escape(text)}</blockquote>
      {f'<p class="excerpt-note">{html.escape(note)}</p>' if note else ''}
    </div>"""


def _scorecard_html(metrics: dict, models: list[str]) -> str:
    rows = []
    for model in models:
        cell = metrics["scorecard"].get(model)
        if not cell:
            continue
        on = cell.get("on")
        off = cell.get("off")
        flag = (
            '<span class="flag">closest to what recruiters actually see</span>'
            if model == "perplexity"
            else ""
        )

        def col(slice_, key, suffix=""):
            if slice_ is None:
                return '<span class="na">—</span>'
            return _fmt(slice_.get(key), suffix)

        def pair(key, suffix=""):
            on_v = f'<span class="mode-on">{col(on, key, suffix)}</span>'
            if cell.get("on_only"):
                off_v = '<span class="na">n/a</span>'
            else:
                off_v = f'<span class="mode-off">{col(off, key, suffix)}</span>'
            return f"{on_v} / {off_v}"

        rows.append(
            f"""
        <tr>
          <td class="model">{MODEL_LABELS.get(model, model)}{flag}</td>
          <td>{pair("discovery_rate", "%")}</td>
          <td>{pair("accuracy_score")}</td>
          <td>{pair("evidence_depth")}</td>
          <td>{pair("source_count")}</td>
        </tr>"""
        )
    return f"""
    <table class="scorecard">
      <thead>
        <tr>
          <th style="text-align:left">Model</th>
          <th>Discovery&nbsp;% <span style="font-weight:400">(on/off)</span></th>
          <th>Accuracy <span style="font-weight:400">(on/off)</span></th>
          <th>Evidence&nbsp;0-3 <span style="font-weight:400">(on/off)</span></th>
          <th>Sources <span style="font-weight:400">(on/off)</span></th>
        </tr>
      </thead>
      <tbody>{''.join(rows)}</tbody>
    </table>"""


def _diagnosis_html(metrics: dict, candidate: dict) -> str:
    on = metrics["overall_on"]
    disc_on = on.get("discovery_rate")
    disc_off = metrics["overall_off"].get("discovery_rate")
    delta = metrics.get("retrievability_delta")
    accuracy = on.get("accuracy_score")
    conflation = on.get("conflation", {})
    src = on.get("source_count", 0)
    ev = on.get("evidence_depth")

    bullets: list[tuple[str, str]] = []

    # 1. Retrievability
    if delta is not None and delta >= 15:
        bullets.append(
            (
                "Retrievability",
                f"When these models can browse the web, your discovery rate rises "
                f"from {_num(disc_off)}% to {_num(disc_on)}%. The problem isn't that "
                f"you're unknown — it's that you're not retrievable in a structured, "
                f"machine-readable form the models can pull into an answer.",
            )
        )
    elif disc_on is not None and disc_on < 20:
        bullets.append(
            (
                "Retrievability",
                f"Even with web browsing on, models surface you in only "
                f"{_num(disc_on)}% of recruiter-style searches. There is very little "
                f"for a model to retrieve: your presence isn't structured or "
                f"corroborated enough to be pulled into an answer.",
            )
        )
    else:
        bullets.append(
            (
                "Retrievability",
                f"With browsing on you surface in {_num(disc_on)}% of recruiter-style "
                f"searches (vs {_num(disc_off)}% without). There's a foundation to "
                f"build on, but it's inconsistent — you appear some runs and vanish "
                f"in others.",
            )
        )

    # 2. Structure / identity
    struct = (
        f"Asked about you directly, models get your identity right about "
        f"{_num(accuracy)}% of the time"
    )
    if conflation.get("flag"):
        struct += (
            f", and in {conflation.get('count')} of {conflation.get('of_runs')} "
            f"direct-lookup runs confidently described a different person under your "
            f"name"
        )
    struct += (
        ". There's no single machine-readable profile a model can extract facts "
        "from, so it stitches together whatever fragments it finds."
    )
    bullets.append(("Structure", struct))

    # 3. Corroboration
    bullets.append(
        (
            "Corroboration",
            f"Your professional claims trace back to {src} distinct source"
            f"{'' if src == 1 else 's'} the models could cite. Models typically need "
            f"2-3 corroborating sources before they'll state something confidently; "
            f"below that they hedge or stay silent"
            + (
                f" (your evidence depth scores {_num(ev)} out of 3)." if ev is not None else "."
            ),
        )
    )

    items = "".join(
        f'<li><span class="dx-label">{html.escape(lbl)}.</span> {html.escape(body)}</li>'
        for lbl, body in bullets
    )
    return f'<ul class="diagnosis">{items}</ul>'


def _num(v) -> str:
    if v is None:
        return "0"
    if isinstance(v, float):
        return f"{v:g}"
    return str(v)


def _bands_html(active_band: str) -> str:
    cells = []
    for _, _, label in config.VERDICT_BANDS:
        cls = "band active" if label == active_band else "band"
        cells.append(f'<div class="{cls}">{label}</div>')
    return f'<div class="bands">{"".join(cells)}</div>'


# ---------------------------------------------------------------------------
# Top-level render.
# ---------------------------------------------------------------------------
def render_report(
    candidate: dict,
    metrics: dict,
    records: list[dict],
    *,
    models: list[str],
    reps: int,
    run_date: str | None = None,
    sample: bool = False,
) -> str:
    run_date = run_date or date.today().isoformat()
    score = metrics["aeo_score"]
    verdict = metrics["verdict"]
    name = candidate.get("name", candidate.get("slug", "This candidate"))

    sub_bits = [
        candidate.get("current_role"),
        candidate.get("current_company"),
        candidate.get("location"),
    ]
    sub = " · ".join([b for b in sub_bits if b])

    excerpts = select_excerpts(records)
    excerpt_html = (
        "".join(_excerpt_html(ex) for ex in excerpts)
        if excerpts
        else '<p class="excerpt-note">No qualifying excerpts were found in this run.</p>'
    )

    sample_banner = ""
    if sample:
        sample_banner = (
            '<div class="sample-banner"><strong>SAMPLE / SYNTHETIC DATA.</strong> '
            "This report was generated from hand-crafted fixture responses to "
            "demonstrate the format. It is not a real measurement of any person.</div>"
        )

    body = f"""
    {sample_banner}
    <header class="masthead">
      <p class="eyebrow">AI Visibility Diagnostic</p>
      <h1 class="cand-name">{html.escape(name)}</h1>
      {f'<p class="cand-sub">{html.escape(sub)}</p>' if sub else ''}
    </header>

    <div class="headline">
      <div><span class="score-num">{_num(score)}</span><span class="score-den">/100</span></div>
      <span class="verdict" data-band="{html.escape(verdict)}">{html.escape(verdict)}</span>
    </div>
    <p class="headline-caption">Your AI Visibility Score across ChatGPT, Claude, Gemini, and Perplexity.</p>
    {_bands_html(verdict)}

    <h2 class="section">What the models actually said</h2>
    {excerpt_html}

    <h2 class="section">The four-model scorecard</h2>
    {_scorecard_html(metrics, models)}
    <p class="excerpt-note">Discovery is position-weighted (%). Accuracy is identity-correct &times; (1 &minus; conflation), 0&ndash;100. Evidence depth is 0&ndash;3. Sources counts distinct cited URLs. Each cell shows retrieval-<strong>on</strong>&nbsp;/&nbsp;<strong>off</strong>.</p>

    <h2 class="section">Why this is happening</h2>
    {_diagnosis_html(metrics, candidate)}

    <h2 class="section">What changes it</h2>
    <div class="cta">
      <h3>You can become retrievable.</h3>
      <p>The fix is a structured, machine-readable profile that these models can
      actually pull from, corroborated across enough sources that they'll state
      it confidently — not the scattered, unstructured footprint you have now.</p>
      <p class="ask">Reply if you want to know how to fix this.</p>
    </div>

    <footer class="method">
      <p>{html.escape(METHOD_CAVEAT)}</p>
      <p>Method: each of 15 prompts was run {reps}&times; per model, in retrieval-on and
      retrieval-off modes (Perplexity is retrieval-on only, as its search is native
      and closest to the consumer app). Responses were scored by a fixed
      temperature-0 judge model against a private ground-truth profile. Run date:
      {html.escape(run_date)}. Model behavior drifts; this score is a snapshot of
      that date.</p>
    </footer>"""

    with open(_TEMPLATE_PATH, encoding="utf-8") as fh:
        template = fh.read()

    title = f"AI Visibility Report — {name}"
    return template.replace("__TITLE__", html.escape(title)).replace("__BODY__", body)


def write_report(path: str, *args, **kwargs) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(render_report(*args, **kwargs))
