# PagerPay — Technical Design (lightweight)

> Companion to [design.md](design.md). Written pre-hackathon (2026-07-27) — documents only, zero code, per the provenance discipline. **Deliberately excludes Prava integration details**: everything touching real sandbox behavior is guesswork until the Day-1 validation checklist passes, and guessed integration code is negative work.
>
> Two kinds of content here: **LOCKED** decisions (change only with a written reason) and **FREE** choices (build-time judgment calls; suggestions non-binding).

## 1. Stack — LOCKED: full TypeScript, two processes

- **Language: TypeScript everywhere.** Prava's SDK (`@prava-sdk/core`) is npm; the front-of-house is necessarily web; one language = zero context switching for a solo 48h build.
- **Process A — `app`**: the product. Agent loop (background interval, not request-driven), HTTP API, SSE stream for live UI, notification dispatch, serves the built frontend statically.
- **Process B — `vendors`**: the three mock merchants in one process, route-prefixed (`/tokenup`, `/edgecache`, `/cloudburst`). Separate process so "the merchant is not us" stays architecturally honest (and a merchant crash is demonstrably survivable).
- FREE: server framework (Express/Hono/Fastify — whichever flows), frontend tooling (Vite + React suggested), styling.
- **Why not Next.js/serverless: the agent loop is a long-lived stateful process; request-driven runtimes fight that shape.**

## 2. LLM roles — LOCKED: two different labs

- **Diagnosis model: OpenAI** (sponsor credits + the OpenAI-usage side prize).
- **Adversarial reviewer: a different lab's model** (Claude via API, or Gemini). §3 of design.md is explicit that same-source models can agree by being wrong the same way — cross-lab adversarial review is the design taken seriously in the stack itself.
- Degraded fallback (if a second key is unavailable on-site): two OpenAI models with disjoint system prompts + temperature spread, and the README discloses the weakening.
- **Both calls use structured output (JSON schema), never free text** — gate 2 computes on fields (`root_cause.category`, `root_cause.target_resource`, `objection`), per design.md.

## 3. Data model — LOCKED (fields FREE to extend)

```
Service        { id, name, revenue_rate_per_hr }          // gate-4 arithmetic input
Incident       { id, service_id, class, opened_at, signal_snapshot,
                 status: OPEN → DIAGNOSED → REVIEWED →
                         AUTO_PURCHASING | ESCALATED_<reason> | WATCHING |
                         STOP_LOSS | RESOLVED | MITIGATED_WAITING,
                 purchases: Purchase[] }                   // max 1 autonomous — stop-loss rule
Diagnosis      { incident_id, root_cause: { category, target_resource },
                 rationale, alternatives_considered }
ReviewVerdict  { diagnosis_id, objection: null | { alternative_cause, argument } }
RemedyOption   { vendor, sku, price, effect_spec, payback_estimate }
GateCheck      { incident_id, gate: 1|2|3|4, pass, detail, checked_at }   // audit trail; the demo board renders THIS
MandateShadow  { prava_mandate_id, vendor, kind: standing|one_time,
                 per_charge_cap, cycle_used: bool, status }               // local cache; truth lives in Prava
Purchase       { incident_id, vendor, sku, amount, prava_session_id, result, at }
ApprovalRequest{ incident_id, reason: UNCERTAIN|UNBUYABLE|OVER_CAP|CONSUMED|STOP_LOSS,
                 card: { situation, proposal_and_blocker, exact_grant },  // the three-part card, §5
                 status: pending|approved|rejected|expired, one_time_mandate_id? }
Notification   { channel, severity: wake|morning, payload, sent_at }
```

- **GateCheck as first-class rows** (not log lines): the four-gate board, the audit story, and the judge's "show me why it did that" all read from one table. LOCKED.
- Persistence FREE: SQLite suggested (zero-ops, survives restarts mid-demo); in-memory + JSON snapshot acceptable at P0.

## 4. Fault & remedy as data — LOCKED ("poison/antidote" symmetry)

Faults are injected as **signal scripts**; remedies carry **effect_specs** that counteract signals. The three demo acts are then *data, not code*:

```
FaultScript  { class, signals: [{ metric, curve, params }] }
  quota_burn      → { quota_remaining_pct ↓, burn_rate, exhaust_eta }
  cdn_saturation  → { error_rate_5xx ↑, bandwidth_util ↑, bleed_rate }
  compute_overload→ { cpu_util ↑, queue_depth ↑ }        // 3rd class: build only if idle time appears

EffectSpec   { metric, delta, applies_after_s, duration }  // what the purchased SKU does to signals
```

Buying the right SKU literally bends the simulated curves back — recovery is *visible* on the board, and a wrong purchase visibly fails to bend them (Act 3's evidence). Act scheduling = fault script playlist. No per-act hardcoding.

## 5. Agent loop — LOCKED as a state machine, FREE in implementation

```
tick (every few s):
  read signals → threshold / projection breach? → open Incident
  Incident pipeline:
    diagnose (LLM-1, structured)
    adversarial review (LLM-2, structured)
    gate 2: objection == null ?
    gate 3: catalog lookup has remedy for root_cause ?
    gate 4: waiting_cost(bleed_rate, until_morning) > remedy price ?
    gate 1: MandateShadow check (cap, cycle_used, status) → attempt via Prava (protocol is final authority)
    all pass → purchase → WATCHING (recovery check after effect window)
      recovered → RESOLVED (aftermath card → morning queue)
      not recovered → STOP_LOSS escalation (no second autonomous purchase, ever)
    any gate fails → ESCALATED_<reason>:
      severity = f(bleed_rate): wake (push + approval card + one-time mandate request) | morning queue
      meanwhile: non-spending mitigations (rate-limit / degrade) if applicable
```

Escalation reasons map 1:1 to `ApprovalRequest.reason` — five, not four: the four gate failures plus STOP_LOSS. Approval flow on approve: create one-time mandate via session (**exact mechanics = Day-1 item**), then purchase under it.

## 6. Notification & approval — LOCKED channel, FREE composition

- Push: **Telegram or Feishu bot** (whichever key is at hand on Day 1) → message links to `app`'s approval page on the phone browser → passkey happens on **Prava's hosted session page** (we never build WebAuthn ourselves).
- Morning queue: a route rendering aftermath cards + pending non-urgent approvals. Read-only (per scope cut).
- Demo fallback if the handset link is flaky in rehearsal: simulated phone frame on the desktop (scope cut P2 already says so).

## 7. Repo layout (suggestion, FREE)

```
/app        server (agent loop, api, sse, notifier) + web/ (board, cards, morning queue, approval page)
/vendors    one process, three storefront prefixes, catalog.json each, checkout endpoint
/sim        fault scripts (act1.json, act2.json, act3.json), signal engine
/docs       design.md, tech-design.md (pre-hackathon); DECISIONS.md (during: every deviation, one line)
```

## 8. Explicitly NOT in this document

- Prava request/response shapes, auth headers, session lifecycle code — **after** Day-1 validation.
- Prompt texts for the two models — written and tuned during the build (they'll churn hourly).
- UI visuals — the board layout is whatever makes the four gates and two curves legible fastest.
- Anything contradicting design.md — if build reality forces a change, design.md gets the edit + reason first (one line in DECISIONS.md), code second.
