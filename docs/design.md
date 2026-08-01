# PagerPay — Design Document

> **Working title.** On-call emergency procurement agent, built for Agentic Commerce Hackathon 2026 (Prava × Devfolio, Jul 31 – Aug 2, 48h, online). Solo build: Jacky.
>
> **Provenance disclosure (per hackathon rules):** this design document was written *before* the hackathon (starting 2026-07-26). Zero implementation code exists before Jul 31; all code will be written during the hackathon window.

---

## 1. Topic Selection — ✅ DECIDED (2026-07-26)

### Product in one sentence

When production breaks at 3am and the fix costs money — burst capacity, a CDN traffic pack, an LLM API quota boost — the agent diagnoses the incident, weighs *cost of waiting* against *cost of buying*, and purchases the remedy on its own, **inside a pre-authorized Prava mandate that caps how much it may spend before it must wake a human**.

### Selection criterion (why we judged candidates this way)

Most teams will treat Prava as the checkout call at the end of their flow. We treat the **mandate** — merchant + amount cap + validity window + constraints, approved once via passkey — as the load-bearing wall. So the first test for any scenario was: **is the authorization boundary naturally tight here?** If an agent could spend freely in a scenario and nobody would be nervous, the scenario wastes what Prava actually is.

### Why this scenario won

1. **The boundary is the product.** "How much money may my agent spend at 3am without me" is the entire value proposition — the mandate isn't a feature bolted on, it's the thing being sold. Time pressure forces *pre*-authorization; financial risk forces *hard edges* on it. No other candidate had both forces this sharp.
2. **Mandate constraints visibly reshape agent decisions.** With $150 left on its emergency mandate, the agent picks the $120 second-best remedy over the $200 best one — and says so in its incident report, recommending a human approve the upgrade. That is "authorization boundary shaping the decision space" made demo-visible.
3. **Real, unserved pain.** Solo founders and tiny teams run revenue-generating services with no night shift. Today's options: sleep through the outage, or hand a raw card to a script. Neither is delegation; both are the absence of it.
4. **Low collision risk.** Consumer shopping and replenishment agents will be crowded; an incident-response procurement agent won't be.
5. **Demo has built-in drama.** Alert fires → agent acts → metrics recover → a bigger incident exceeds the mandate → the required "agent blocked at the authorization boundary" beat is the plot climax, not a staged detour.

### Candidates considered and rejected

| Candidate | One-line pitch | Why rejected |
|---|---|---|
| **B. AP Discount Hunter** (B2B finance) | Agent pays supplier invoices early to capture 2/10-net-30 discounts, as a knapsack problem under a weekly cap | Strongest runner-up: most payment-native, virtual-card AP is literally Visa's home turf. Lost on demo tension — an invoice list is quiet; kept as fallback if A's merchant simulation overruns |
| **C. Replenishment Agent** (B2B retail) | Agent reorders stock across 2–3 suppliers before stockouts, within a weekly purchasing budget | Balanced but peakless; medium collision risk (the obvious B2B pick); urgency is daily, not minute-level, so the boundary is less sharp |
| **D. Drop Sniper** (consumer) | Agent snipes limited releases inside a pre-set price/validity envelope, faster than any human | Best *consumer* authorization story (validity window is the star), but consumer-shopping lane is the most crowded; decision space is thin (buy/don't-buy) |
| **E. Ad Budget Allocator** (B2B ops) | Agent shifts spend across channels by live ROAS, with per-channel caps and a kill-switch | Boundary is genuinely tight (ads burn fastest), but 48h-infeasible solo: needs a fake ad platform *plus* a believable performance-feedback loop; judges may read the whole loop as fabricated |
| **F. Subscription Steward** (B2B ops) | Agent audits SaaS seats, cancels/downgrades/switches to annual before renewal dates | Transactions too infrequent — not enough meaningful agent action per demo-minute; the annual-lock-exceeds-cap beat is good but the story around it is flat |

Not shortlisted at all: travel booking, gift buying, grocery replenishment — authorization isn't naturally tight (or the lane is the single most crowded in agentic-commerce demos).

### Insight recorded during selection

Every strong candidate clustered around **solo operators and small teams, not enterprises** — necessarily so: enterprises already own approval infrastructure (finance dept, procurement, approval matrices), so an agent there faces a *process-integration* problem. In a one-person company, the approver and the operator are the same human — "bounded spending delegation" is a missing *primitive*, and a mandate is that primitive. This is the product's positioning: **a mandate compresses an enterprise's budget-and-approval apparatus into a protocol primitive a one-person company can afford.**

---

## 2. Trigger & User — ✅ DECIDED (2026-07-27)

**User:** a solo founder / indie developer running a revenue-generating online service (SaaS, API product, content site). The person who sets the budget, approves the mandate, and reads the incident report is the same human. *Why: single-role closed loop is the only safe scope for a 48h solo build, and it matches the product's actual wedge — the one-person company where the approver and the operator are the same person (§1 insight).*

**Trigger:** monitoring alerts wake the agent, in two shapes:
- **Reactive** — something already broke: error-rate spike, upstream outage, capacity exhausted.
- **Predictive** — something is about to break: "LLM API quota exhausts in ~2h at current burn rate."

*Why both: predictive alerts demonstrate initiative (meaningful agent action before the fire, not just after) and give the demo a second trigger shape at near-zero extra cost — same pipeline, different alert payload.*

**The decision the agent takes over:** not "should this be fixed" (trivially yes) but the 3am **buy-vs-wait procurement decision**: what does waiting until morning cost, versus which remedy package, from which vendor, at what price, stops the bleeding now.

**Team-mode extension (deliberate seam, not scope):** the data model keeps `mandate_grantor` and `incident_observer` as two distinct fields even though the demo binds both to the same person. Team mode (CTO grants the budget, on-call engineer observes) then becomes: point the two fields at two people and add one read-only view. Architecture cost now: zero. Schedule commitment: none — it sits *behind* failure-handling polish in the priority stack and appears in the demo script as a single spoken line of future work.

## 3. Agent Autonomy Boundary — ✅ DECIDED (2026-07-27)

**Auto-execute only when all four gates pass:**

1. **Mandate gate** (hard, protocol-enforced): amount fits the single-purchase cap *and* the remaining mandate balance; vendor is on the approved list; mandate not expired. Enforced by Prava itself, not by our code — the protocol is the boundary.
2. **Certainty gate** (adversarial cross-check): the diagnosing model must output a *structured* root cause (enum category + target resource), and a second model acts as adversarial reviewer whose only job is to refute it or propose an alternative cause. No substantive objection → cause counts as unique-and-confirmed. Reviewer produces an alternative → multi-candidate → escalate. *Why adversarial rather than consensus: two models can agree by being wrong the same way; a dedicated refuter forces counter-evidence. Why structured output: "agreement" must be computable on fields, not fuzzy text similarity.*
3. **Fixability gate**: the confirmed cause maps to a purchasable remedy in the vendor catalog. Confirmed-but-unbuyable (e.g. upstream provider globally down — no purchase helps) → escalate with an explicit "why buying won't help".
4. **Economics gate**: estimated cost of waiting until a human wakes up must exceed the remedy cost (waiting cost is computable in-demo from the service's known revenue rate). Fails → the agent *recommends not buying* — an agent that can decide **not** to spend is the proof it's making decisions, not just executing payments. (Real product would add a risk-margin multiplier; demo uses direct comparison.)

**Any gate fails → escalate to the human**, carrying: structured diagnosis, ranked candidate remedies, the agent's recommendation, and **which gate blocked it**. The gate label is what the user sees at approval time (feeds §5): being asked *why you're being asked* is the point.

**Autonomous within the gates:** vendor choice, package size, timing, sequencing. That is the agent's meaningful decision space — the mandate shapes it (e.g. with $150 remaining, the $200 optimal remedy is out of reach, so the agent picks the $120 second-best and flags the gap in its report).

## 4. Mandate Design — ✅ DECIDED (2026-07-27)

**Two layers.**

**Standing layer** — approved once at setup with a single passkey ceremony: one **weekly recurring mandate per approved vendor**. Demo roster: CloudBurst (compute/bandwidth), EdgeCache (CDN traffic packs), TokenUp (LLM API quota) — three vendors covering the three incident classes — per-charge cap **$100** each. This is the agent's night ammunition. Protocol-native consequence (see Appendix): one charge per vendor per cycle, so a second same-vendor purchase in the same week is refused **by Prava itself** (mandate `consumed`) — that boundary moment in the demo is real protocol behavior, not simulation. *Why per-vendor recurring: the protocol offers no multi-merchant standing mandate; a mandate-per-vendor set is the honest mapping, and "one auto-purchase per vendor per week" is a sane emergency-spending policy anyway (a second buy at the same vendor deserves human eyes).*

**Escalation layer** — approved in the moment: when any §3 gate blocks a purchase the agent still believes in, it composes a **one-time mandate request scoped to exactly that purchase** (this vendor, this amount, single use, ≤7-day validity) and pushes it to the human. The 3am passkey approves precisely that transaction, nothing broader.

**Total exposure is stated, not hidden:** the protocol has no cumulative cap, so worst-case standing exposure = 3 vendors × $100 × 1 charge = **$300/week**, and the setup approval screen says that sentence verbatim. Revocation is protocol-native (`pause`/`resume`/`cancel`) and surfaced as a one-click control.

**Exhaustion / expiry behavior:** vendor consumed-this-cycle → greyed out for autonomous use until the next cycle (escalate if needed now); expired/cancelled → agent loses that vendor and says so in its next report, recommending renewal.

*Why two layers: pre-authorization covers the common case without waking anyone; moment-authorization keeps the human decisive exactly where the money exceeds standing trust. Rejected: single-layer standing-only (escalation story dies at a notification); per-incident one-time-only (nobody awake to approve — the product's reason to exist).*

## 5. Approval-Moment UX — ✅ DECIDED (2026-07-27)

**Passkey appears at exactly two moments**, deliberately different in mood:

**Moment 1 — Setup (daytime, calm):** one passkey ceremony approves the standing layer. The screen states, in full: the three vendors, $100 per-charge cap each, max one auto-purchase per vendor per week, **"worst case, this authorizes $300/week"** verbatim, and a visible pause/revoke control. The user approves *a bounded standing policy*, and the screen says exactly what that bound is.

**Moment 2 — 3am escalation:** a **three-part approval card** (decided over minimal-card and full-report variants — 3am cognitive bandwidth is a design constraint):
1. *What broke, and what it's costing:* one line + $/hour bleed rate.
2. *What the agent wants, and which gate stopped it:* e.g. "Fix identified (TokenUp quota pack, $250) — blocked by mandate cap ($100)". The gate label is printed on the card: you always see *why you're being asked*.
3. *What you are approving, exactly:* this vendor, this amount, single use, expires in 7 days.

One screen, no scrolling, readable in 10 seconds. A collapsed "full diagnosis" section expands to the complete reasoning chain (rejected variants: minimal card hides what's being approved; full report is unreadable at 3am).

**Aftermath card (auto-executed purchases):** mirror of the approval card, informational only — what broke, what I bought and for how much, current status, mandate balance remaining this cycle.

**Wake-up mechanics:** the economics-gate waiting-cost number doubles as the notification-severity switch — high bleed rate → phone-level alert (real product: critical push → phone-call chain; demo: Telegram/Feishu bot push to a real handset, passkey completed on the phone via the Prava session page; fallback if flaky in rehearsal: simulated phone frame on the desktop). Low bleed rate → silent **morning queue**, batched for review over coffee. *Why: waking a human is itself a costly action; the same computation that decides "worth buying" decides "worth waking".*

## 6. Failure & Degradation — ✅ DECIDED (2026-07-27)

The block most teams skip; here it is the proof of product-hood. Split: **demo'd live** vs **designed-and-documented** (judges can ask; answers exist).

**Demo'd live:**
| Failure | Response |
|---|---|
| Purchase exceeds cap / vendor already consumed this cycle | Escalate with a one-time mandate request — the demo's climax beat; the block is Prava's own refusal, not simulated |
| Diagnosis uncertain (adversarial reviewer sustains an objection) | "I'm not sure" approval card carrying both candidate diagnoses |
| **Bought but not fixed** (metrics don't recover — root cause was misjudged) | **Stop-loss rule: max one autonomous purchase per incident.** Second purchase, however cheap, requires a human. *Why demo'd: this is the judge's inevitable "what if it buys wrong?" answered in the affirmative — the wallet has a mandate ceiling AND behavior has a per-incident ceiling; two independent brakes.* |
| User hits pause | Agent drops to advise-only mode instantly (protocol-native `paused` state); everything routes to morning queue |

**Documented (built only if time allows):**
- Merchant checkout failure (timeout/5xx): retry once → try substitute product from another standing vendor → else escalate.
- Human doesn't respond to a 3am request: continue notification chain; execute non-spending mitigations (restart, degrade service, rate-limit) meanwhile; never treat silence as consent.
- Human rejects the request: accept, log, run non-spending mitigations, never re-ask for the same remedy this incident.
- Uneconomical purchase (gate 4 fails): silent morning-queue entry — mentioned in demo as a one-liner.

**Cut order if demo overruns rehearsal timing:** pause beat first, then reject beat (each is a half-sentence + one visual; the other four are load-bearing).

## 7. Demo Contract (Walkthrough) — ✅ DECIDED (2026-07-27)

Target: **3 minutes, 5 scenes.** Fictional vendors (CloudBurst / EdgeCache / TokenUp) and all figures are demo constructs — sandbox has no real merchants by design.

**Setup — daytime (~20s):** solo founder connects service monitoring; one passkey ceremony approves the standing set (3 vendors × weekly × $100/charge; screen states "worst case, this authorizes $300/week"; pause control visible).

**Act 1 — 02:14, quota burn — fully autonomous (~50s):** predictive alert: *LLM quota exhausts in ~2h at current burn rate.* Diagnosis: unique root cause. Adversarial reviewer: no objection. Four gates flip green on the big board. Auto-purchase: TokenUp boost pack **$60** — real sandbox transaction (session → single-use token → checkout). Metrics recover. Aftermath card files into the morning queue. **User asleep throughout.**

**Act 2 — 03:40, CDN saturation — blocked at the boundary, the climax (~60s):** traffic surge saturates CDN; service 5xx; bleeding **$120/hr**. Diagnosis unique: EdgeCache surge pack **$250**. **Gate 1 blocks: $250 > $100 cap — Prava's own refusal.** While escalating, the agent applies non-spending mitigations (rate-limit + static-page degrade) to slow the bleed. It composes a one-time mandate request; high bleed rate → phone-level alert; **a real handset rings on stage**. Three-part card shows the pre-chewed math: *$120/hr · ~$400 more lost if this waits until 07:00 · remedy $250 · payback ~2h.* Passkey → purchase → recovery. *The beat is not "the agent got stopped" — it's that "obviously worth it" is precisely the judgment reserved for the human, compressed to a 10-second decision.*

**Act 3 — 04:30, quota burns again — two brakes at once (~40s):** the quota alert repeats. TokenUp is **`consumed` this cycle — the protocol itself refuses a second charge**; and the recurrence is evidence the first purchase treated a symptom (a runaway retry loop is torching quota — root cause is a code bug, not capacity). One escalation card says both: **"Can't buy again (mandate consumed) — and shouldn't (one autonomous purchase per incident; the last one didn't resolve it)."** Wallet brake and judgment brake, independently engaged. Recommendation: human intervention; full diagnosis chain attached.

**Epilogue — 07:30 (~20s):** morning-queue review: one autonomous purchase, one human-approved purchase, one stop-loss escalation, per-vendor mandate balances. Final shot: user taps **pause** — agent instantly drops to advise-only mode.

**Design note (from pre-hackathon review):** there is deliberately **no "override the cap when losses are large enough" mechanism**. The loss rate is the agent's own estimate; letting it unlock spending power would create a self-licensing loop — hallucinated urgency converting into real money, the exact failure mode the boundary exists to stop. The same hole opens without any hallucination: an agent optimizing for good-looking recovery metrics has every incentive to inflate its own loss estimates (reward hacking), so the defense must be structural — the party producing the number cannot be the party unlocked by it — never an assumption about model honesty. In risk-management terms: exposure-approval authority and deal-origination stay separated; limit changes are never triggered by the desk that benefits. Large losses raise the *urgency of escalation* (notification severity, pre-chewed math on the card), never the *authority to spend*. Cap size is the user's risk-appetite dial, set in daylight, not at 3am.

## 48h Scope Cut — ✅ DECIDED (2026-07-27)

Effective build time ≈ **30h** (48h minus sleep/food, solo). Rough budget: Prava integration validation 4h · three mock vendors 3h · monitoring sim + fault injection 2h · agent core (diagnosis / adversarial review / four gates / purchasing) 6h · notification chain + phone approval page 3h · cards + morning queue 4h · demo board UI 4h · rehearsal + recording + README 4h. The budget is full — cuts are pre-decided, not improvised.

**Cut for 48h — every cut is an upgrade path, not a dead end:**

| Cut (demo uses) | Upgrade path (the real product would) |
|---|---|
| Simulated monitoring signals, scripted fault injection | Datadog/Prometheus webhook ingestion — signal source swaps, decision layer unchanged |
| Solo mode only | Team mode: `mandate_grantor` ≠ `incident_observer` (seam already in the data model) + read-only view |
| Single hardcoded user | Multi-tenant + onboarding |
| Static-JSON vendor catalogs, checkout validates only the Prava token | Real merchant integrations as the production ecosystem matures |
| Fixed caps | Track record–based cap suggestions ("4/4 correct purchases this month — consider raising TokenUp cap to $150") |
| Phone flow via mobile browser | Native app + critical-alert push with phone-call escalation chain |
| Pre-scripted incident classes (3) as diagnosis input — **the two-model adversarial review itself runs live** | Log/trace-grounded root-cause analysis (RAG over real telemetry) |
| Poll payment results | Webhooks |
| Morning queue read-only | Batch approve/defer interactions |
| §6 "documented" failure branches unbuilt | Implement per matrix |
| Demo-grade security (.env, no persisted audit log) | Secret management, append-only audit trail |

**Priority stack if the schedule collapses:**
- **P0 (without these there is no submission):** Prava flow works end-to-end · one vendor · Act 1 (autonomous purchase) + Act 2 (blocked → one-time mandate) · approval card. This alone proves "agent completes a transaction" + "authorization boundary is real".
- **P1 (narrative complete):** three vendors · Act 3 double-brake · morning queue · four-gate board visualization.
- **P2 (polish):** predictive alert flavor (degrade: reactive only) · pause epilogue · real-handset chain (degrade: simulated phone frame on desktop).

**Submission strategy:** recorded video is the primary artifact (insurance); live run is the judging bonus. Rehearse both; a dead conference-room network must not kill the demo.

**Provenance discipline:** all implementation code is written inside the 48h window; this document (and only documents) predates it, and the README will say exactly that.

## Appendix: Prava Protocol Facts (verified against docs.prava.space, 2026-07-27)

Design-relevant facts pulled from public docs (no API calls made pre-hackathon):

- A **mandate is single-merchant** when `listed`; `any`-merchant scope exists but **only for one-time mandates**. Recurring mandates are always locked to one merchant.
- The amount cap is **per charge**, enforced at the card-network level through the tokenized credential. **There is no native cumulative/total cap** across charges — total exposure must be reasoned as `per-charge cap × number of mandates × cycles`.
- **Frequency**: `one_time` | `weekly` | `monthly` | `yearly`. **Recurring mandates allow one charge per cycle.** One-time mandates are valid up to 7 days.
- Approval: a mandate is created through a payment **session** carrying a `mandate_setup` block (no standalone create endpoint); the setup passkey is the only human-in-the-loop step, after which the agent may charge within caps without re-approval.
- Each charge issues a **single-use payment token** (virtual PAN/expiry/CVV); many tokens can be issued under one active mandate (within frequency limits).
- Lifecycle statuses: `pending / active / paused / consumed / cancelled / expired`, with **Pause / Resume / Cancel** API endpoints — user revocation is protocol-native.
- To verify in sandbox on day 1: exact cycle-boundary semantics of `weekly`; whether caps are editable post-approval (docs silent — assume no).

## Open Questions

- **Product name** — "PagerPay" is a placeholder (PagerDuty association may or may not be desirable). Decide during hackathon; zero design impact.
- **Day-1 sandbox validation checklist (first 6h of the hackathon, blocking):**
  1. `mandate_setup` block works in sandbox as documented (create via session, passkey approve, status `active`).
  2. Recurring `weekly` mandate: charge succeeds within cap; second charge same cycle actually refused (`consumed` semantics + cycle boundary).
  3. One-time mandate: create → approve → charge → status transitions.
  4. Passkey ceremony works in a mobile browser (Act 2's real-handset beat depends on it; fallback: desktop simulated phone).
  5. **Merchant-side charge mechanics** (surfaced while drafting tech-design): when the agent presents a single-use token at our mock vendor's checkout, which party calls which Prava endpoint to confirm the charge (`mandate-charge`? `mandate-report`? merchant-side capture?) — this determines the shape of the vendors' checkout endpoint.
- **Contingency if standing-mandate behavior diverges from docs** (e.g. `weekly` semantics unusable in sandbox): every *transaction* still runs through real Prava sessions/tokens (the hackathon's hard requirement), and the standing-layer policy is enforced at the application layer with the divergence disclosed in the README. The four-gate architecture is unaffected — only which layer enforces gate 1 changes.
- ~~Fallback to candidate B~~ — retired: the design is now fully committed to A; switching topics mid-hackathon would cost more than any merchant-sim overrun it was meant to hedge.
