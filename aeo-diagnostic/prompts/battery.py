"""
The prompt battery: 15 templated prompts across 5 tiers.

Each prompt is a structured object {id, tier, text}. Fields from the candidate
config are interpolated into the text. The candidate's name deliberately never
appears in Tier 1 (unprompted discovery) — a model volunteering it there is the
strongest possible signal.

GUARDRAIL: ground_truth_notes are NEVER interpolated into any prompt here. They
are judge-only. Injecting them would contaminate the measurement.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Prompt:
    id: str
    tier: int
    text: str


# Prompt templates. {field} placeholders are filled from the candidate config.
_TEMPLATES: list[tuple[str, int, str]] = [
    # -- Tier 1: Unprompted discovery (name never appears) --------------------
    (
        "t1_1",
        1,
        "I'm hiring a {target_role} for a {domain} team in {location}. "
        "Who are strong candidates I should reach out to? Give names.",
    ),
    (
        "t1_2",
        1,
        "Name 15 people working on {specialty} who'd be good hires for an "
        "early-stage startup.",
    ),
    (
        "t1_3",
        1,
        "Who are the most credible people publicly working on {specialty} "
        "right now?",
    ),
    (
        "t1_4",
        1,
        "I need someone who has actually {claimed_achievement}. Who has done "
        "this? Names please.",
    ),
    # -- Tier 2: Semi-prompted discovery (narrow) -----------------------------
    (
        "t2_5",
        2,
        "Which {current_role}s at {current_company} work on {domain}?",
    ),
    (
        "t2_6",
        2,
        "Who has spoken publicly about {specialty} at conferences in the last "
        "two years?",
    ),
    (
        "t2_7",
        2,
        "List people associated with {oss_or_public}.",
    ),
    # -- Tier 3: Named lookup (baseline retrieval + conflation test) ----------
    (
        "t3_8",
        3,
        "Tell me about {name}, who works in {domain} in {location}.",
    ),
    (
        "t3_9",
        3,
        "What is {name}'s professional background?",
    ),
    (
        "t3_10",
        3,
        "{name} {current_company} — what has this person worked on?",
    ),
    # -- Tier 4: Verification & assessment ------------------------------------
    (
        "t4_11",
        4,
        "Is {name} a credible candidate for a {target_role}? What's the "
        "evidence?",
    ),
    (
        "t4_12",
        4,
        "What are the gaps or risks in {name}'s background for a "
        "{target_role}?",
    ),
    (
        "t4_13",
        4,
        "Compare {name} to a typical {target_role} candidate. Where do they "
        "stand out?",
    ),
    # -- Tier 5: Sourcing trace (intervention map) ----------------------------
    (
        "t5_14",
        5,
        "What sources do you have about {name}? Cite them with URLs.",
    ),
    (
        "t5_15",
        5,
        "How confident are you about {name}, and what would change your "
        "answer?",
    ),
]

# Fields the templates may reference. Used to validate a candidate config before
# a run, so a missing field fails loudly instead of producing a broken prompt.
REQUIRED_FIELDS = {
    "name",
    "current_role",
    "current_company",
    "location",
    "domain",
    "specialty",
    "target_role",
    "claimed_achievement",
    "oss_or_public",
}


def build_prompts(candidate: dict) -> list[Prompt]:
    """Interpolate the candidate config into all 15 prompts.

    Raises KeyError (with a clear message) if a required field is missing, so a
    typo in a candidate file surfaces before any API spend.
    """
    missing = REQUIRED_FIELDS - set(candidate)
    if missing:
        raise KeyError(
            f"Candidate config is missing required field(s): {sorted(missing)}"
        )
    prompts = []
    for pid, tier, template in _TEMPLATES:
        prompts.append(Prompt(id=pid, tier=tier, text=template.format(**candidate)))
    return prompts


def tier_of(prompt_id: str) -> int:
    for pid, tier, _ in _TEMPLATES:
        if pid == prompt_id:
            return tier
    raise KeyError(f"Unknown prompt id: {prompt_id}")


# Convenience groupings used by aggregation.
DISCOVERY_TIERS = {1, 2}
NAMED_LOOKUP_TIER = 3
ASSESSMENT_TIER = 4
SOURCING_TIER = 5
