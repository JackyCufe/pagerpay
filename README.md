# PagerPay

**An on-call incident agent that can spend, safely. It diagnoses production incidents at 3am and buys the fix from vendor marketplaces, but only inside payment envelopes the owner pre-authorized, with an adversarial second model auditing every diagnosis and a physical stop-loss on the wallet.**

Built solo by Jacky for the Agentic Commerce Hackathon 2026 (Prava × Devfolio, Jul 31 – Aug 2, 48h, online).

> **Provenance in one line:** the design documents pre-date the event and are the disclosed baseline; every line of code was written during the event. Details in [Provenance disclosure](#provenance-disclosure).

Design: [docs/design.md](docs/design.md) · Tech design: [docs/tech-design.md](docs/tech-design.md) · In-event decision log: [docs/DECISIONS.md](docs/DECISIONS.md) · Submission working doc: [docs/submission.md](docs/submission.md)

## Why this is an agentic-commerce problem

Most agent demos treat the payment layer as a checkout call bolted on the end: the agent decides, then pays. PagerPay inverts that. Prava's authorization model (merchant + amount cap + validity window, approved once by passkey, exchanged for single-use card credentials) is the load-bearing wall, and the agent's autonomy is shaped end-to-end by what it is *allowed* to spend:

- The agent's night ammunition is exactly the set of envelopes the owner armed before bed: three vendors, $100 cap each, one single-use credential per vendor per week. Nothing else is spendable at 3am, no matter what the model believes.
- The dramatic beat is not "agent buys thing." It is Act 2: diagnosis certain, remedy exists, economics say buy, and the *only* reason a human enters the loop is that $250 > $100. The boundary, not the model, decides who is awake.
- There is deliberately no "override the cap when losses are large enough" mechanism. The loss estimate is the agent's own number; letting it unlock spending power would convert hallucinated (or reward-hacked) urgency into real money. Big losses raise the urgency of escalation, never the authority to spend.

The user is a solo founder running a revenue-generating service with no night shift. Today their options are: sleep through the outage, or hand a raw card to a script. An enterprise solves this with a procurement department and approval matrices; a mandate compresses that entire apparatus into a protocol primitive a one-person company can afford.

## The demo: one night, three acts

| Act | Virtual time | Incident | What happens |
|---|---|---|---|
| 1 | 02:14 | Predictive: LLM quota 62%, burning 30%/hr, exhausts ~04:18 | Diagnosis, adversarial review (no objection), all four gates flip green, autonomous **$60** TokenUp purchase under the envelope. Quota curve bends back. Aftermath card files to the morning queue. Owner asleep throughout. |
| 2 | 03:40 | Reactive: traffic surge saturates the CDN, 5xx climbing, bleed ~$126/hr | Only adequate remedy is a **$250** surge pack; **gate 1 blocks it at the $100 cap**. Agent applies non-spending mitigations (rate-limit + static degrade) to slow the bleed, then wakes the owner with a three-part approval card on the phone. One passkey mints a single-use credential for exactly $250. Purchase, recovery. |
| 3 | 04:30 | Quota burns again, linked as a recurrence of Act 1 | Diagnosis and economics pass, but two independent brakes engage: **stop-loss** (this incident chain already used its one autonomous purchase and the problem came back, so the first buy treated a symptom) and **spent envelope** (the single-use credential is gone). One card states both reasons. No purchase. Human intervention recommended, full diagnosis chain attached. |

Epilogue at 07:30: the morning queue shows one autonomous purchase, one human-approved purchase, one stop-loss escalation, and per-vendor envelope state. Tapping pause drops the agent to advise-only mode instantly.

An agent that can decide *not* to spend, twice over, is the proof it is making decisions rather than executing payments.

## Architecture

Two Node/TypeScript processes, zero runtime dependencies beyond `dotenv` (`tsx` runs the TypeScript directly). The HTTP router, SSE stream, and canvas charts are hand-rolled.

```
vendors :4100                          app :4000
─────────────                          ─────────
three fictional merchants in one       the product:
process, route-prefixed                ├─ sim engine (in-process): virtual night clock,
  /tokenup    LLM quota packs          │    1 real second = 1 virtual minute (SIM_SPEED=60);
  /edgecache  CDN surge packs          │    "poison/antidote" physics — fault scripts push
  /cloudburst burst compute            │    metric curves, purchased SKUs bend them back
each: JSON catalog + a checkout        ├─ agent loop: detector → diagnosis (gpt-5-mini)
endpoint that accepts a card-shaped    │    → adversarial review (gpt-5) → four gates +
payload (a Prava single-use            │    stop-loss → purchase / escalate state machine
credential) and returns a receipt      ├─ mission-control board (SSE + canvas) at /
                                       ├─ phone approval page at /approve.html
vendors never call Prava; the app      ├─ morning queue, director API (acts, pause/resume)
settles via report-status              └─ app/prava.ts — the ONLY file that talks to Prava
```

The vendors live in a separate process so "the merchant is not us" stays architecturally honest, and a merchant crash is demonstrably survivable (checkout retries once, then escalates).

### The four gates, plus a brake

Every check is written as a first-class `GateCheck` row; the board renders exactly what the audit trail stores.

| Gate | Question | On failure |
|---|---|---|
| **1 · Authorization** | Is this purchase inside an armed envelope: this vendor, price ≤ $100 cap, credential not yet spent this cycle? | `OVER_CAP` / `CONSUMED` escalation with a one-time grant request |
| **2 · Certainty** | Does a second model, prompted only to refute, sustain an objection under the **decision-relevance standard**: would the alternative cause make tonight's purchase wrong (wasted, ineffective, or dangerous to automate)? | `UNCERTAIN` card carrying both candidate causes |
| **3 · Fixability** | Does the confirmed cause map to a purchasable SKU whose *projected* effect clears the danger zone? Projection is trend-aware: it extrapolates ~15 virtual minutes along the observed slope, because sizing against a still-rising metric under-buys. | `UNBUYABLE` escalation with an explicit "why buying won't help" |
| **4 · Economics** | Does waiting until the 07:00 human cost more than the remedy? The same projected waiting-cost number decides notification severity (wake the phone vs. silent morning queue). | `UNECONOMICAL`: recommend not buying, file to the morning queue |
| **Stop-loss (brake)** | Has this incident chain already spent autonomously? Max **one autonomous purchase per incident chain**, however cheap the second one would be. | `STOP_LOSS` escalation; only a human can spend again |

The stop-loss is not just an `if` statement. Each envelope holds exactly one single-use credential (single-use by card-network design), so after one autonomous purchase there is physically nothing left to pay with until the owner's passkey re-arms it. The vendor checkout and the Prava charge path additionally use the incident id as an idempotency reference, so the same incident cannot double-charge at the payment layer either.

## How Prava is used

Precisely and honestly:

- **Minting.** Hosted checkout sessions (`POST /v1/sessions` → hosted page → passkey) mint one-time card credentials (token, dynamic CVV, expiry). Sandbox passkeys are real WebAuthn (Touch ID / Face ID).
- **Envelopes (standing layer).** At setup, the owner passkey-approves one $100 checkout per vendor with a 7-day `effective_until_minutes` window. The minted single-use credential is **held, not spent**. At incident time the agent pays the vendor's checkout with the held credential and the app settles via `report-status: APPROVED`. Arming costs one test-card transaction per vendor.
- **Wake approvals (escalation layer).** Approving a 3am card creates a fresh session at exactly the remedy price; the passkey on the phone mints a credential scoped to that single purchase, which is used and settled immediately. Nothing broader is ever granted.
- **Protocol behavior we lean on.** Every completed checkout births a `one_time` mandate record that is instantly `consumed`; attempting to charge it again returns `409 MANDATE_NOT_ACTIVE`. Charge `reference` is an idempotency key.
- **Safety rails.** `app/prava.ts` is the only file that touches the API and refuses to start against a non-sandbox host or a non-`sk_test_` key.

### A sandbox mystery, bisected twice — and our first bisection was wrong

Day 1: sessions carrying a `mandate_setup` block died at the passkey ceremony (`FIDO_START_FAILED 400`, hosted page: "Security Check Failed") while a plain checkout completed in one touch. We blamed `mandate_setup`, reported it, and engaged the envelope contingency from the pre-event design ("if standing-mandate behavior diverges, enforce the standing policy at the application layer; every transaction still runs through real Prava sessions and credentials").

Night 2, arming the envelopes — **plain** checkouts started failing with the *same* error. A live probe matrix with the approver at the keyboard found the real trigger: **the merchant domain**. Our invented vendor hosts (`tokenup.pagerpay.example`) fail the FIDO security check; so does `example.org`; `example.com` passes — an allowlist, not a DNS check. The Day-1 bisection had been confounded: both of its arms carried an invented domain. Re-running the exact `mandate_setup` shape with an allowlisted domain **birthed an active weekly mandate**, and a mandate-charge against it minted single-use credentials with **no passkey at all** (probe charge settled `DECLINED`; mandate intact). Two smaller sandbox behaviors, learned the hard way and now handled: same-device FIDO ceremonies in rapid succession fail sporadically (arm envelopes serially, ~a minute apart), and a hosted session locks to the first browser context that opens it — so the approval flow can re-mint a one-time credential when the 3am tab dies before the passkey.

So standing mandates *work*. The envelope layer stays anyway — **by design, not necessity**: one pre-minted single-use credential per vendor is what makes the stop-loss physical, which a multi-charge standing mandate cannot give. Gate 1's supply line can swap to `mandate-charge` behind an unchanged interface; that path is now proven at the API level, not just documented.

## What worked, what failed, what we learned

**Worked.**
- The full three-act night passes a live rehearsal with real LLMs, 10/10 on the automated scorecard (`npm run rehearse`): autonomous $60 buy, $250 over-cap wake and grant, double-brake refusal, envelopes in the right states, morning queue populated.
- The poison/antidote simulator makes money legible: a correct purchase visibly bends the curves back, and a wrong one visibly fails to, which is what makes the stop-loss beat believable.

**Failed, then paid for itself.**
- **Day-1 detective work.** Every checkout failed with `PROVISION_ERROR 403`. A control experiment (an exact docs-replica request failing identically) exonerated our request shape; the root cause was a wrong expiry date on the issued test card, corrected by Prava's follow-up email. Lesson: isolate with controls before touching your own code.
- **The rising-edge under-buy.** In an early run the agent sized a remedy against the instantaneous metric while the surge was still climbing, bought an $80 pack that could not hold, and correctly fell into STOP_LOSS. The fix was better reasoning, not a script tweak: adequacy and waiting-cost now extrapolate along the observed slope. The mistaken run doubled as an end-to-end test of the bought-but-not-fixed path.
- **Our own reviewer red-teamed our simulator, five rounds.** The adversarial model (gpt-5) refused to approve diagnoses because the synthetic telemetry had tells: step-changes with no ramp, quota burn uncorroborated by request rates, counters that moved impossibly across scene cuts, and at one point evidence that leaked fault-script internals (an oracle). Each objection was a correct catch. The simulator gained tau-ramp onset curves, ±40% organic jitter, co-moving corroboration metrics (request rates, CPU, queue depth, edge traffic), scene-cut history hygiene, and monitoring-only evidence redaction.

**Learned.** The final red-team fix was conceptual, not cosmetic: an epistemic-purity reviewer never converges, because a frontier model can always find one more statistical inconsistency. Gate 2's objection standard became **decision-relevance**: object only if the alternative cause would change what to buy tonight. That is the gate doing its actual job, protecting the purchase decision, and it still catches the cases that matter (an upstream-outage alternative would make a surge pack a wasted $250). The deeper lesson is the design stance the whole product takes: model quality is an input you audit, and the thing you *trust* is the boundary.

## Run it

```bash
npm install

# terminal 1 — the three merchants
npm run vendors                     # :4100

# terminal 2 — the product (mock envelopes by default;
# add LLM_MODE=mock for a fully offline, deterministic pipeline)
npm run app                         # board at http://localhost:4000
```

| Command | What it does |
|---|---|
| `npm run act -- 1\|2\|3` | Demo director: start an act on the running app (`status`, `pause`, `resume` also available; same controls exist as board footer buttons) |
| `npm run rehearse` | Full self-driving three-act rehearsal with a pass/fail scorecard (`-- --manual` to do the Act-2 approval yourself) |
| `npm run arm` | Arm real envelopes via passkey (app must be running with `LIVE_ENVELOPES=1`; costs one test-card transaction per vendor) |
| `npm run day1 -- standing\|onetime\|checkout` | Day-1 sandbox validation probes |
| `npm run typecheck` | TypeScript check |

Phone approval page: `http://localhost:4000/approve.html` (open it on a handset pointed at the app for the Act-2 beat).

Configuration is by environment variable, names only (values live in an untracked `.env`):

| Variable | Role |
|---|---|
| `PRAVA_API_BASE`, `PRAVA_SECRET_KEY` | Sandbox API base and secret key. Double-guard in `app/prava.ts`: refuses to start unless the host contains `sandbox.` and the key starts with `sk_test_` |
| `PRAVA_OWNER_ID`, `PRAVA_OWNER_EMAIL` | Stable owner identity (card enrollment and passkey device-binding key off it) |
| `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_REVIEWER_MODEL`, `OPENAI_REASONING_EFFORT` | Diagnosis model (default `gpt-5-mini`) and reviewer fallback (default `gpt-5`) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | When present, the reviewer auto-upgrades to a cross-lab model (Claude) per the tech design |
| `LLM_MODE` | `live` or `mock` (deterministic offline pipeline; `MOCK_OBJECTION` forces the uncertain path) |
| `LIVE_ENVELOPES` | `1` arms and spends real Prava envelopes; default is mock envelopes |
| `SIM_SPEED` | Virtual-minutes per real second (default 60) |
| `APP_PORT`, `VENDORS_PORT`, `VENDORS_BASE`, `APP_BASE`, `TICK_MS` | Plumbing |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional wake-severity push channel |

## Provenance disclosure

Required by the event's pre-existing-work rule, and stated plainly:

- **Design documents** ([docs/design.md](docs/design.md), [docs/tech-design.md](docs/tech-design.md)) were written **before** the event (July 26–27, 2026) and are included in the first commit as the disclosed baseline. They are documents only; no code existed before the event.
- **All code** in this repository was written **during** the event: first code commit 2026-08-01 15:19 local time (commit `20a18e0`), through the event window. **The git history is the audit trail.**
- Every in-event deviation from the pre-written design is logged with a timestamp in [docs/DECISIONS.md](docs/DECISIONS.md).

## Honest limitations

- **Merchants are simulated.** The Prava sandbox contains no real merchants by design, so the three vendors are fictional storefronts we built, with catalogs as static JSON. Their checkout endpoints do accept and validate real Prava-minted single-use credentials.
- **Telemetry is a simulator**, not a real monitoring stack. The upgrade path is a webhook ingestion swap (Datadog/Prometheus); the decision layer is unchanged. The simulator was hardened until a frontier adversarial model stopped objecting to its physics, which is more scrutiny than most demo data survives.
- **LLM latency is real**: roughly 7s per diagnosis and 15s per adversarial review in live mode. The demo's virtual clock absorbs it; a production build would stream and parallelize.
- **Single-node persistence**: in-memory state with a debounced JSON write-through (`data/state.json`, `--resume` to reload). No multi-tenant, no auth on the board.
- **Reviewer lab diversity**: the design calls for a cross-lab reviewer; the build currently runs the documented degraded fallback (two OpenAI models with disjoint adversarial personas, provider recorded as `openai-fallback`) and auto-upgrades to Claude when an Anthropic key is present.
- **Standing mandates** are proven working in the sandbox (active weekly mandate + passkey-free mandate-charge, see the bisection story above), but the shipped build deliberately supplies gate 1 from single-use envelopes instead: physical stop-loss beats mandate convenience for an autonomous night agent. The weekly-cycle bookkeeping is app-layer and disclosed here; the mandate-charge swap is a tested upgrade path.
