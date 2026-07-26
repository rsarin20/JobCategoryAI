"""
File-based persistence + cache. No DB — just JSONL and JSON per candidate.

Layout:
  out/{slug}/raw.jsonl     every successful API call + full response (audit + rescore)
  out/{slug}/judged.jsonl  one judge result per raw record
  out/{slug}/metrics.json  composite metrics
  out/{slug}/report.html   the deliverable

Resumability comes from cache keys: sha256(candidate + prompt_id + model + mode +
rep_index). On restart, any call whose key is already in raw.jsonl is skipped, so
a crashed batch resumes for free. Errored calls are deliberately NOT written to
raw.jsonl (only real measurements are), so they retry on the next run rather than
being cached as blanks.
"""

from __future__ import annotations

import hashlib
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(ROOT, "out")
CANDIDATES_DIR = os.path.join(ROOT, "candidates")


def cache_key(candidate: str, prompt_id: str, model: str, mode: str, rep_index: int) -> str:
    payload = f"{candidate}|{prompt_id}|{model}|{mode}|{rep_index}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def candidate_dir(slug: str) -> str:
    return os.path.join(OUT_DIR, slug)


def _path(slug: str, name: str) -> str:
    return os.path.join(candidate_dir(slug), name)


def raw_path(slug: str) -> str:
    return _path(slug, "raw.jsonl")


def judged_path(slug: str) -> str:
    return _path(slug, "judged.jsonl")


def metrics_path(slug: str) -> str:
    return _path(slug, "metrics.json")


def report_path(slug: str) -> str:
    return _path(slug, "report.html")


def ensure_dir(slug: str) -> None:
    os.makedirs(candidate_dir(slug), exist_ok=True)


def load_candidate(slug: str) -> dict:
    path = os.path.join(CANDIDATES_DIR, f"{slug}.json")
    if not os.path.exists(path):
        raise FileNotFoundError(f"No candidate config at {path}")
    with open(path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    cfg.setdefault("slug", slug)
    return cfg


def read_jsonl(path: str) -> list[dict]:
    if not os.path.exists(path):
        return []
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                out.append(json.loads(line))
    return out


def append_jsonl(path: str, record: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")


def write_jsonl(path: str, records: list[dict]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r, ensure_ascii=False, default=str) + "\n")


def write_json(path: str, obj: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2, default=str)


def existing_raw_keys(slug: str) -> set[str]:
    return {r["cache_key"] for r in read_jsonl(raw_path(slug)) if "cache_key" in r}


def existing_judged_keys(slug: str) -> set[str]:
    return {r["cache_key"] for r in read_jsonl(judged_path(slug)) if "cache_key" in r}


def join_records(slug: str) -> list[dict]:
    """Join raw.jsonl (text/prompt/citations) with judged.jsonl (judgment).

    Returns 'scored records' the aggregate and report layers consume: each has
    identifiers plus prompt_text, response_text, citations, and judgment.
    """
    raw_by_key = {r["cache_key"]: r for r in read_jsonl(raw_path(slug))}
    joined = []
    for j in read_jsonl(judged_path(slug)):
        raw = raw_by_key.get(j["cache_key"])
        if raw is None:
            continue
        joined.append(
            {
                "cache_key": j["cache_key"],
                "candidate": j.get("candidate", slug),
                "prompt_id": j["prompt_id"],
                "tier": j["tier"],
                "model": j["model"],
                "mode": j["mode"],
                "rep_index": j.get("rep_index"),
                "prompt_text": raw.get("request", {}).get("prompt", ""),
                "response_text": raw.get("response_text", ""),
                "citations": raw.get("citations", []),
                "judgment": j["judgment"],
            }
        )
    return joined
