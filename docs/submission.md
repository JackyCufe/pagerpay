# PagerPay — Submission Working Doc

Working document for the Devfolio form and the demo video. Field texts below are paste-ready; keep them in sync with [README.md](../README.md) if anything changes before the deadline.

## Name and tagline

- **Project name:** PagerPay
- **Tagline (59 chars):** `Autonomy you can sleep through: the wallet is the boundary.`
- Backup tagline (52 chars): `The on-call agent that buys the fix at 3am. Safely.`

## "The problem it solves" (Devfolio field)

> At 3am, a solo founder's API product starts burning through its LLM quota. The fix is trivial and purchasable: a $60 emergency top-up, live in twenty seconds. But the founder is asleep, and no sane person hands an autonomous agent a raw credit card. So today a one-person company picks between two bad options: sleep through the outage, or give a script unbounded spending power.
>
> PagerPay is an on-call incident agent that can spend, safely. It watches telemetry all night. When an incident opens, one model diagnoses the root cause and a second model is prompted only to refute it. Then four gates decide: is the diagnosis certain, is there a purchasable remedy, does waiting cost more than buying, and, decisively, is the purchase inside a payment envelope the founder pre-authorized with a passkey (per-vendor, $100 cap, single-use). All four pass and the agent buys the fix with a pre-minted single-use Prava credential, no human awake. Any gate fails and it wakes the founder with a three-part card whose one passkey mints a credential for exactly that purchase and nothing broader. A stop-loss caps every incident chain at one autonomous purchase, enforced physically: each envelope holds one single-use credential, so after it is spent there is nothing left to pay with.
>
> Enterprises have procurement departments and approval matrices. A one-person company has neither. A payment mandate compresses that entire apparatus into a protocol primitive a solo founder can afford.

(~240 words — Devfolio target is 150–250.)

## "Challenges we ran into" (Devfolio field)

> Two fights defined the build. First, a sandbox mystery we bisected twice — and the first bisection was wrong. On Day 1, sessions carrying `mandate_setup` died at the passkey ceremony (`FIDO_START_FAILED 400`) while a plain checkout completed in one touch, so we blamed `mandate_setup` and engaged the contingency written into our pre-event design: pre-authorized envelopes — passkey-approved checkouts whose single-use credentials are held unspent until an incident. On night 2, plain checkouts started failing with the same error. A live probe matrix found the real trigger: the merchant domain — our invented vendor hosts (and even example.org) fail the FIDO security check; example.com passes. The Day-1 bisection had been confounded: both arms carried an invented domain. Re-running `mandate_setup` with an allowlisted domain birthed an active weekly mandate, and a mandate-charge minted credentials with no passkey. Standing mandates work; we keep the envelopes anyway, by design — single-use is what makes the stop-loss physical.
>
> Second, our own adversarial reviewer red-teamed our simulator for five rounds, correctly refusing approvals over synthetic-telemetry tells: step-changes with no ramp, quota burn uncorroborated by request rates, impossible counters across scene cuts, even an evidence field that leaked simulator internals. We rebuilt the physics (tau-ramp onsets, organic jitter, co-moving corroboration metrics, evidence redaction), but the fix that made it converge was conceptual: the objection standard became decision-relevance — object only if the alternative cause would change what to buy tonight.

(~165 words.)

## "Technologies used" (Devfolio field)

- **TypeScript / Node** — two processes, zero runtime dependencies beyond `dotenv` (+ `tsx` to run TS directly); HTTP router, SSE, and canvas charts hand-rolled
- **Prava sandbox API** — hosted checkout sessions, passkey (real WebAuthn), one-time card credentials, `report-status` settlement, mandate lifecycle probes
- **OpenAI** — `gpt-5-mini` diagnosis + `gpt-5` adversarial review, both via strict JSON-schema structured outputs (cross-lab reviewer auto-upgrade wired for an Anthropic key)
- **Server-Sent Events** for the live mission-control board; **canvas** for the telemetry curves
- Custom fault-injection simulator with "poison/antidote" physics (purchases visibly bend the metric curves back)

## Demo video script (target ≤ 3:00)

One continuous night, three acts. Record the board full-screen; pre-record or picture-in-picture the phone for Act 2. Speak the bolded lines; everything else is what the screen shows.

| Time | Shot | On screen | Say |
|---|---|---|---|
| 0:00 | Hook. Dark board, night clock ticking at ~01:5x, "ALL QUIET — watching signals" | Night clock, two calm telemetry curves | **"A phone buzzing at 3am is how incidents work when you're a one-person company. Tonight, nobody's phone buzzes — and money still moves. This is PagerPay."** |
| 0:15 | Board tour (one slow pan) | Point out: virtual night clock ("1 second = 1 minute"), quota + CDN curves, the ENVELOPES wallet (3 vendors, $100 each, ARMED), the empty gates area, night log | **"Before bed, the owner passkey-approved three payment envelopes: $100 per vendor, single-use. That wallet is everything the agent may spend tonight."** |
| 0:30 | Act 1 — start `act 1` (footer button or `npm run act -- 1`) | Alert fires at 02:14: quota exhausts ~04:18. Diagnosis chip (gpt-5-mini), then adversarial review chip (gpt-5) | **"Predictive alert. One model diagnoses; a second model exists only to disagree. Tonight it has no objection that would change the purchase."** |
| 0:45 | Four gates flip green, one by one | Gate rows: authorization, certainty, fixability, economics, each with its printed reason | **"Four gates: is it inside the envelope, is the diagnosis certain, is there a purchasable fix, is buying cheaper than waiting."** |
| 0:55 | Autonomous purchase | Purchase row: TokenUp Boost Pack $60 · auto; envelope stamps **SPENT**; quota curve bends up (the antidote) | **"Sixty dollars, autonomously, at 2am. The single-use credential is now gone — that envelope physically cannot spend again. The owner sleeps; the aftermath card files to the morning queue."** |
| 1:15 | Act 2 — start `act 2` | 03:40: CDN surge, 5xx climbing, bleed on the card ~$126/hr. Gate 1 flips **red: OVER_CAP** ($250 > $100). Mitigation strip appears (rate-limit + static degrade) | **"Bigger incident. The right fix is $250 — over the cap. The agent can't buy it, so it does two things: mitigates without spending, and wakes the human."** |
| 1:35 | Cut to the phone | `/approve.html`: three-part card — 1 what broke and what it costs · 2 what the agent wants and what stopped it · 3 what you are approving, exactly | **"Three parts, readable half-asleep: the situation, the ask and its blocker, and the exact grant — this vendor, this amount, single use, 7 days."** |
| 1:50 | Approve on the phone | Tap APPROVE · $250 SINGLE-USE → Prava hosted page → passkey (Touch ID/Face ID) | **"One passkey mints a one-time credential for exactly $250. Not a cap raise. Nothing broader."** |
| 2:00 | Back to board | Purchase row $250 · human; curves recover; incident RESOLVED | **"Purchase, recovery, back to sleep."** |
| 2:15 | Act 3 — start `act 3` | 04:30: quota burns again, board links it as a recurrence. Gates 2–4 green, then the **brake row** and **envelope CONSUMED** both light up. One card carries both reasons. No purchase | **"The same alert again is evidence the first buy treated a symptom. Two independent brakes: the stop-loss says one autonomous purchase per incident chain, ever — and the envelope's credential is already gone. Diagnosis fine, economics fine, and the agent still refuses to buy. It escalates instead."** |
| 2:35 | Epilogue | Morning queue: 1 autonomous, 1 human-approved, 1 refusal; envelope balances. Tap PAUSE, mode chip flips to advise-only | **"At 7am the owner reviews the whole night over coffee — and one tap pauses the agent entirely."** |
| 2:45 | Closer. Hold on the wallet panel | — | **"Every payment tonight was a real sandbox transaction: passkey-approved, single-use, capped. Autonomy you can sleep through — because the wallet, not the model, is the boundary."** |

### Pre-stage checklist (before recording)

- [ ] `npm run vendors` up first, then a **fresh** `npm run app` (no `--resume`): a clean night, board shows ALL QUIET. **Held credentials live in app state — a fresh start empties the wallet, so arming (next item) must happen after this boot, in the same app lifetime as the recording.**
- [ ] Acts must run 1 → 2 → 3 in the same app lifetime (Act 3's recurrence links to Act 1's resolved incident).
- [ ] Live LLM keys loaded; expect ~7s diagnosis, ~15s review (or `LLM_MODE=mock` for deterministic timing if the network is a risk).
- [ ] If recording live envelopes: start app with `LIVE_ENVELOPES=1`, run `npm run arm`, complete the three passkeys **before** recording (3 test-card transactions of the 30/day budget — re-spent on every app restart, so don't restart between arming and recording).
- [ ] Demo device already passkey-bound in the sandbox (test card + OTP once during rehearsal) so the recording never shows enrollment fumbling.
- [ ] Phone on the same network with `/approve.html` open; fallback is the desktop phone frame.
- [ ] One full `npm run rehearse` immediately before recording: expect the 10/10 scorecard.
- [ ] Board window sized so the ENVELOPES panel and the gates area are both visible without scrolling.

## Devfolio checklist

- [ ] **Cover image:** board screenshot mid-Act-2 (gate 1 red OVER_CAP, mitigation strip visible, wake card pending) — the most information-dense frame.
- [ ] **Video link:** `TODO — upload, then paste here`
- [ ] **Repo link:** `TODO — public GitHub URL` (verify README renders, and that `.env` is absent from history)
- [ ] Paste the three field texts above (problem / challenges / technologies).
- [ ] Provenance disclosure is prominent in the README (event rule) — do not trim it.

### Judging-criteria map (one line each)

| Criterion | Where the demo proves it |
|---|---|
| It actually runs | `npm run rehearse` plays all three acts self-driving against real LLMs and prints a 10/10 scorecard; every purchase is a real Prava sandbox transaction |
| It solves a clear problem | The 3am buy-vs-wait decision for solo founders with no night shift: today's alternatives are an outage or an unbounded card |
| The agent does something meaningful | It diagnoses, survives adversarial review, sizes remedies on trend projections, mitigates without spending, buys, and twice **refuses** to buy with printed reasons |
| Payments are handled clearly | Passkey-scoped envelopes, single-use credentials, per-charge caps, exact-grant approval cards, and a board that shows every dollar and every gate decision |
| It can become a real product | Every demo cut has a documented upgrade path (webhook telemetry, team mode, real merchant integrations, real standing mandates behind the unchanged gate-1 interface) |
