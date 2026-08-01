# PagerPay

**An on-call agent that buys the fix at 3am — inside a spending mandate you approved before bed.**

Built solo for the Agentic Commerce Hackathon 2026 (Prava × Devfolio, August 2026, 48h).

PagerPay watches a solo founder's infrastructure. When an incident opens, it diagnoses the root cause (two LLMs from different labs — one diagnoses, one exists only to refute), then checks four gates: **mandate** (is this inside what the owner authorized on Prava?), **certainty** (did the adversarial review agree?), **fixability** (is there a purchasable remedy?), and **economics** (does waiting cost more than buying?). All four pass → it purchases the remedy from the right vendor via a Prava mandate charge — no human, no passkey, at 3am. Any gate fails → it wakes the owner with a three-part approval card and a pre-scoped one-time mandate request instead. One autonomous purchase per incident, ever.

Design details: [docs/design.md](docs/design.md) · [docs/tech-design.md](docs/tech-design.md)

## Status

Hackathon build in progress.

- `npm run day1 -- standing|onetime` — Day-1 sandbox validation (mandate setup → passkey → charge → report lifecycle)
- `npm run typecheck`

## Provenance disclosure

Per the hackathon's pre-existing-work rule:

- **Design documents** ([docs/design.md](docs/design.md), [docs/tech-design.md](docs/tech-design.md)) were written **before** the hackathon (July 26–27, 2026) as planning work. No code existed before kickoff.
- **All code** in this repository was written **during** the hackathon window (from August 1, 2026). The first commit, made at kickoff, contains only those design documents and empty scaffolding; the git history is the audit trail.
- Deviations from the pre-written design during the build are logged one line each in [docs/DECISIONS.md](docs/DECISIONS.md).
