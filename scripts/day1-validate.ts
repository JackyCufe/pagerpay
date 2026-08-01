// Day-1 sandbox validation — design.md "Open Questions", 5 blocking items.
// Frugal by design: the team test card allows 30 transactions/day, so every
// stage states its cost and the run prints total budget used at the end.
//
// Usage:
//   npm run day1 -- checkout   E2E full checkout + probe: does completion register a chargeable mandate?
//   npm run day1 -- standing   V1+V2: weekly standing mandate → charge → cycle probe
//   npm run day1 -- onetime    V3: one-time mandate → charge → consumed → refusal
//
// 2026-08-01 sandbox reality (probes B/C/D): create-session silently DROPS the
// mandate_setup block (no authorizeOnly in response; illegal combos accepted),
// while the /v1/mandates machinery exists (proper MANDATE_NOT_FOUND errors).
// The `checkout` stage tests the remaining birth-path hypothesis:
// purchase_context.effective_until_minutes IS parsed, and docs say it controls
// how long "the resulting mandate" stays effective after a checkout.
//
// V4 (mobile-browser passkey) is a manual step: open the printed iframe_url on
// the phone instead of the desktop. V5 (merchant-side charge mechanics) was
// resolved from the API docs without a call — see docs/DECISIONS.md.

import {
  OWNER,
  VENDORS,
  budgetUsed,
  chargeMandate,
  createSession,
  getMandate,
  getPaymentResult,
  health,
  listMandates,
  PravaApiError,
  reportMandateCharge,
  reportSessionStatus,
  type ChargeResponse,
  type Mandate,
} from "../app/prava.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.log(msg);
const finding = (msg: string) => console.log(`\n⛳ FINDING: ${msg}\n`);
const mask = (pan?: string | null) => (pan ? `${pan.slice(0, 6)}…${pan.slice(-4)}` : "—");

const mandateBrief = (m: Mandate) =>
  `status=${m.status} approved=${m.approvedAmount} spent=${m.spent ?? "?"} charges=${m.chargeCount ?? "?"} ` +
  `remaining=${m.remaining ?? "?"} renewsAt=${m.renewsAt ?? "?"} validUntil=${m.validUntil ?? "?"}`;

// The customer is created lazily on first session — until then the filtered
// mandate list 404s with CUSTOMER_NOT_FOUND. Treat that as "no mandates yet".
async function safeListMandates(): Promise<Mandate[]> {
  try {
    return (await listMandates(OWNER.user_id)).mandates;
  } catch (e) {
    if (e instanceof PravaApiError && e.status === 404) return [];
    throw e;
  }
}

// Transient 5xx from the sandbox must not kill a stage mid-poll (learned the
// hard way: a single 500 INTERNAL_ERROR aborted a run while waiting on the
// human passkey). Retry-tolerant wrapper for anything inside a poll loop.
async function tolerant<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PravaApiError && e.status >= 500) {
      log(`   … transient ${e.status} ${e.code}; retrying`);
      return undefined;
    }
    throw e;
  }
}

async function waitForNewActiveMandate(before: Set<string>, deadline: number): Promise<Mandate> {
  let lastPending = "";
  while (Date.now() < deadline) {
    const mandates = (await tolerant(safeListMandates)) ?? [];
    const fresh = mandates.filter((m) => !before.has(m.id));
    const active = fresh.find((m) => m.status === "active");
    if (active) return active;
    const pending = fresh[0];
    if (pending && pending.status !== lastPending) {
      lastPending = pending.status;
      log(`   … mandate ${pending.id} status=${pending.status} (waiting for passkey approval)`);
    }
    await sleep(4000);
  }
  throw new Error("Timed out waiting for approval (the session expires 15 min after creation — rerun the stage)");
}

async function approveViaBrowser(kind: string, iframeUrl: string): Promise<void> {
  log(`\n👉 ${kind} — OPEN THIS URL AND APPROVE:`);
  log(`\n   ${iframeUrl}\n`);
  log("   First time on this device: enter the TEAM test card (in .env), sandbox OTP 456789, then register the passkey.");
  log("   Returning device: just the passkey.\n");
}

// ---------- Stage: checkout (E2E + mandate-birth probe) ----------
// Budget cost: 1 session + (if a mandate appears) 1 charge probe.

// A/B isolation ladder for the PROVISION_ERROR 403 seen on 2026-08-01:
//   replica    — exact docs walkthrough shape (real-looking domain, small amount, default window)
//   tokenup-real — our vendor name but a resolving URL, default window
//   tokenup    — our vendor with invented .example domain + 14-day window (original attempt)
const CHECKOUT_VARIANTS = {
  replica: {
    vendor: { name: "Example Store", url: "https://examplestore.com", country_code_iso2: "US" },
    amount: "49.99",
    description: "Docs-replica probe — Example Store",
    effective_until_minutes: undefined as number | undefined,
  },
  "tokenup-real": {
    vendor: { name: "TokenUp", url: "https://example.com", country_code_iso2: "US" },
    amount: "49.99",
    description: "PagerPay probe — TokenUp via resolving URL",
    effective_until_minutes: undefined as number | undefined,
  },
  // Same shape as replica; the only variable is the cardholder identity, which
  // must come from PRAVA_OWNER_EMAIL in .env (the participant's real email).
  identity: {
    vendor: { name: "Example Store", url: "https://examplestore.com", country_code_iso2: "US" },
    amount: "49.99",
    description: "Identity probe — real cardholder email",
    effective_until_minutes: undefined as number | undefined,
  },
  tokenup: {
    vendor: VENDORS.tokenup,
    amount: "100.00",
    description: "PagerPay standing authorization probe — TokenUp ($100, 14-day window)",
    effective_until_minutes: 20160 as number | undefined,
  },
} as const;
type VariantKey = keyof typeof CHECKOUT_VARIANTS;

async function stageCheckout(resumeSessionId?: string, variantKey: VariantKey = "tokenup"): Promise<void> {
  const v = CHECKOUT_VARIANTS[variantKey];
  if (variantKey === "identity" && !process.env.PRAVA_OWNER_EMAIL) {
    throw new Error("identity variant needs PRAVA_OWNER_EMAIL in .env (your real participant email) — add the line and rerun");
  }
  log(`\n━━━ CHECKOUT[${variantKey}] · full E2E + probe: does completion register a chargeable mandate? ━━━`);
  log(`   owner identity: ${OWNER.user_id} <${OWNER.user_email}>`);
  const before = new Set((await safeListMandates()).map((m) => m.id));

  let sessionId: string;
  if (resumeSessionId) {
    sessionId = resumeSessionId;
    log(`   resuming existing session ${sessionId} (no new session created)`);
  } else {
    const session = await createSession({
      total_amount: v.amount,
      vendor: v.vendor,
      description: v.description,
      ...(v.effective_until_minutes ? { effective_until_minutes: v.effective_until_minutes } : {}),
    });
    sessionId = session.session_id;
    log(`   session ${sessionId} created, expires ${session.expires_at}`);
    await approveViaBrowser("FULL CHECKOUT (passkey #1)", session.iframe_url);
  }

  // Sandbox reality: there is an undocumented intermediate status "processing"
  // between pending and awaiting_result. Keep polling through BOTH, and only
  // treat the result as ready once the line item actually carries a token.
  const deadline = Date.now() + 14 * 60 * 1000;
  const settling = (r?: import("../app/prava.js").PaymentResult) =>
    !r ||
    r.status === "pending" ||
    (r.status as string) === "processing" ||
    (r.status === "awaiting_result" && !r.transactions[0]?.line_items[0]?.token);
  let result = await tolerant(() => getPaymentResult(sessionId));
  let lastStatus = "";
  while (settling(result) && Date.now() < deadline) {
    if (result && result.status !== lastStatus) {
      lastStatus = result.status;
      log(`   … payment-result status=${result.status}`);
    }
    await sleep(4000);
    result = (await tolerant(() => getPaymentResult(sessionId))) ?? result;
  }
  if (!result) throw new Error("payment-result unreachable for the whole window");
  log(`   payment-result status=${result.status}`);
  const txnErr = result.transactions[0]?.error;
  if (txnErr) log(`   transaction error: ${txnErr.code} — ${txnErr.message}`);
  const li = result.transactions[0]?.line_items[0];
  if (!li?.token || result.status === "failed") {
    log(`   raw payment-result: ${JSON.stringify(result)}`);
    finding(
      `checkout: not completable (status=${result.status}${txnErr ? `, ${txnErr.code}` : ""}) — ` +
        "if the hosted page said 'Authentication Failed', the 15-min session window lapsed; rerun and finish card+OTP+passkey within a few minutes",
    );
    return;
  }
  log(`   ✅ E2E credentials minted — txn_ref=${li.txn_ref_id} amount=${li.total_amount} token=${mask(li.token)} exp=${li.expiry_month}/${li.expiry_year}`);

  await reportSessionStatus(sessionId, li.txn_ref_id, "APPROVED");
  const settled = await getPaymentResult(sessionId);
  log(`   ✅ reported APPROVED → payment-result status=${settled.status}`);

  // Mandate hunt: did the completed checkout register a mandate?
  const after = await safeListMandates();
  const fresh = after.filter((m) => !before.has(m.id));
  log(`   mandate list: before=${before.size} after=${after.length} fresh=${fresh.length}`);
  for (const m of fresh) log(`   fresh mandate ${m.id}: ${mandateBrief(m)}\n   raw: ${JSON.stringify(m)}`);

  const candidate = fresh.find((m) => m.status === "active") ?? fresh[0];
  if (!candidate) {
    finding("checkout: completed checkout registered NO mandate — birth path still unknown in sandbox; escalate to Prava Discord");
    return;
  }
  if (candidate.status !== "active") {
    finding(`checkout: mandate ${candidate.id} registered but status=${candidate.status} — inspect whether it ever becomes chargeable`);
    return;
  }

  log("\n   — charge probe: mint $10 against the checkout-born mandate, no passkey —");
  const c = await chargeMandate(candidate.id, "10.00", "day1-checkout-born-probe");
  log(`   charge status=${c.status} txn=${c.transactionId} token=${mask(c.credentials?.token)} err=${c.errorCode ?? ""} ${c.errorMessage ?? ""}`);
  if (c.status === "failed") {
    finding("checkout: mandate exists but charge failed in-band — standing layer moves to app-layer policy (design.md contingency), transactions stay real via sessions");
    return;
  }
  await reportMandateCharge(candidate.id, c.transactionId, "DECLINED");
  finding(
    "checkout: STANDING PATH CONFIRMED — a completed checkout with long effective_until_minutes births an active mandate, " +
      "and mandate-charge mints no-passkey credentials against it. (Probe charge settled DECLINED; nothing bought.)",
  );
  log(`   final mandate state: ${mandateBrief(await getMandate(candidate.id))}`);
}

// ---------- Stage: standing (V1 + V2 + Act-2 over-cap probe) ----------
// Budget cost: 1 session + 3 charges = 4.

async function stageStanding(): Promise<void> {
  log("\n━━━ STANDING · mandate_setup weekly $100 @ TokenUp — decisive birth test ━━━");
  const before = new Set((await safeListMandates()).map((m) => m.id));
  const validUntil = new Date(Date.now() + 8 * 7 * 24 * 3600 * 1000).toISOString();

  const session = await createSession({
    total_amount: "100.00",
    vendor: VENDORS.tokenup,
    description: "PagerPay standing remedy mandate — TokenUp (weekly, $100/charge cap)",
    effective_until_minutes: 20160, // long window, in case the born mandate's validUntil derives from it
    mandate_setup: {
      intent: "mandate_setup",
      recurring_frequency: "weekly",
      merchant_scope: "listed",
      max_charges: 8,
      valid_until: validUntil,
    },
  });
  log(`   session ${session.session_id} created, authorizeOnly=${session.authorizeOnly === true}, expires ${session.expires_at}`);
  await approveViaBrowser("STANDING MANDATE (one-touch passkey on this device now)", session.iframe_url);

  // Dual-mode completion: if the sandbox treats this as a disguised checkout it
  // will mint credentials for the $100 "order" — settle them so the flow ends,
  // then judge whatever mandate was born.
  const deadline = Date.now() + 14 * 60 * 1000;
  let fresh: Mandate[] = [];
  let reported = false;
  while (Date.now() < deadline) {
    const r = await tolerant(() => getPaymentResult(session.session_id));
    const li = r?.transactions[0]?.line_items[0];
    if (r?.status === "failed") {
      log(`   raw payment-result: ${JSON.stringify(r)}`);
      finding(`standing: session failed (${r.transactions[0]?.error?.code ?? "?"}) — see raw`);
      return;
    }
    if (!reported && r?.status === "awaiting_result" && li?.token) {
      log(`   disguised-checkout path: credentials minted (token=${mask(li.token)}) — reporting APPROVED to settle`);
      await reportSessionStatus(session.session_id, li.txn_ref_id, "APPROVED");
      reported = true;
    }
    fresh = ((await tolerant(safeListMandates)) ?? []).filter((m) => !before.has(m.id));
    if (fresh.length && (fresh.some((m) => m.status === "active") || reported || r?.status === "completed")) break;
    await sleep(4000);
  }
  if (!fresh.length) {
    finding("standing: no mandate appeared at all — mandate_setup inert AND no checkout-side registration; escalate");
    return;
  }
  for (const m of fresh) log(`   fresh mandate raw: ${JSON.stringify(m)}`);
  const mandate = fresh.find((m) => m.status === "active") ?? fresh[0];
  finding(
    `standing birth result: status=${mandate.status} frequency=${mandate.recurringFrequency} scope=${mandate.merchantScope} ` +
      `merchant=${mandate.merchantName} validUntil=${mandate.validUntil} renewsAt=${mandate.renewsAt} — ` +
      `mandate_setup fields ${mandate.recurringFrequency === "weekly" ? "HONORED" : "IGNORED"}`,
  );
  if (mandate.status !== "active") {
    finding(
      "standing: no ACTIVE mandate obtainable — design.md contingency engages: standing policy enforced app-layer, " +
        "purchases via real checkout sessions",
    );
    return;
  }
  log(`   ✅ ACTIVE standing mandate ${mandate.id} — running charge probes`);

  // Act-2 probe first (a failed charge should not consume the weekly cycle):
  // over-cap $250 against the $100 cap.
  log("\n   — probe: over-cap charge $250 vs $100 cap (Act 2's blocked moment) —");
  const over: ChargeResponse = await chargeMandate(mandate.id, "250.00", "day1-overcap-probe");
  if (over.status === "failed") {
    finding(
      `Act2: over-cap charge refused in-band: errorCode=${over.errorCode ?? "?"} errorMessage=${over.errorMessage ?? "?"} — ` +
        "gate 1 is enforced by the protocol; the demo's blocked moment is real, not simulated",
    );
  } else {
    finding(
      "Act2: over-cap charge UNEXPECTEDLY minted credentials — cap not enforced at mint time. " +
        "Reporting DECLINED to settle; cap may be enforced at network charge time instead. Investigate.",
    );
    await reportMandateCharge(mandate.id, over.transactionId, "DECLINED");
  }
  log(`   after over-cap probe: ${mandateBrief(await getMandate(mandate.id))}`);

  // V2a: real charge, no passkey.
  log("\n   — V2a: charge $60 with no passkey —");
  const c1 = await chargeMandate(mandate.id, "60.00", "day1-standing-inc1");
  log(`   charge status=${c1.status} txn=${c1.transactionId} token=${mask(c1.credentials?.token)}`);
  if (c1.status === "failed") {
    throw new Error(`V2a FAIL: first in-cap charge failed: ${c1.errorCode} ${c1.errorMessage}`);
  }
  const rep1 = await reportMandateCharge(mandate.id, c1.transactionId, "APPROVED", "60.00");
  log(`   ✅ V2a PASS — charged $60, reported APPROVED, mandateStatus=${rep1.mandateStatus}`);
  log(`   ${mandateBrief(await getMandate(mandate.id))}`);

  // V2b: second charge inside the same weekly cycle. Docs say one charge per
  // cycle — either outcome is a finding, not a failure.
  log("\n   — V2b: second charge in the SAME weekly cycle ($10) —");
  try {
    const c2 = await chargeMandate(mandate.id, "10.00", "day1-standing-inc2");
    if (c2.status === "failed") {
      finding(
        `V2b: second same-cycle charge refused in-band (errorCode=${c2.errorCode ?? "?"} errorMessage=${c2.errorMessage ?? "?"}) — ` +
          "one-charge-per-cycle IS protocol-enforced; MandateShadow.cycle_used mirrors it",
      );
    } else {
      finding(
        `V2b: second same-cycle charge SUCCEEDED (txn ${c2.transactionId}) — one-per-cycle NOT enforced at mint time; ` +
          "app-layer cycle_used tracking is load-bearing (design.md contingency applies). Reporting DECLINED to settle.",
      );
      await reportMandateCharge(mandate.id, c2.transactionId, "DECLINED");
    }
  } catch (e) {
    if (e instanceof PravaApiError) {
      finding(`V2b: second same-cycle charge rejected with HTTP ${e.status} ${e.code} — one-per-cycle IS protocol-enforced`);
    } else throw e;
  }
  log(`   final standing mandate state: ${mandateBrief(await getMandate(mandate.id))}`);
}

// ---------- Stage: onetime (V3 — the escalation grant + Act-3 brake) ----------
// Budget cost: 1 session + 2 charges = 3.

async function stageOneTime(): Promise<void> {
  log("\n━━━ ONE-TIME · $250 escalation mandate at EdgeCache ━━━");
  const before = new Set((await safeListMandates()).map((m) => m.id));

  const session = await createSession({
    total_amount: "250.00",
    vendor: VENDORS.edgecache,
    description: "PagerPay one-time escalation grant — EdgeCache burst capacity ($250)",
    mandate_setup: {
      intent: "mandate_setup",
      recurring_frequency: "one_time",
      merchant_scope: "listed",
      max_charges: 1,
    },
  });
  log(`   session ${session.session_id} created, authorizeOnly=${session.authorizeOnly === true}, expires ${session.expires_at}`);
  await approveViaBrowser("ONE-TIME MANDATE (passkey #2 — returning device, no OTP expected)", session.iframe_url);

  const mandate = await waitForNewActiveMandate(before, Date.now() + 14 * 60 * 1000);
  log(`   ✅ V3a PASS — one-time mandate ${mandate.id} active`);
  log(`   ${mandateBrief(mandate)}`);

  log("\n   — V3b: charge the full $250 grant —");
  const c = await chargeMandate(mandate.id, "250.00", "day1-onetime-inc2");
  log(`   charge status=${c.status} txn=${c.transactionId} token=${mask(c.credentials?.token)}`);
  if (c.status === "failed") {
    throw new Error(`V3b FAIL: one-time charge failed: ${c.errorCode} ${c.errorMessage}`);
  }
  const rep = await reportMandateCharge(mandate.id, c.transactionId, "APPROVED", "250.00");
  log(`   reported APPROVED → mandateStatus=${rep.mandateStatus}`);
  const after = await getMandate(mandate.id);
  log(`   ${mandateBrief(after)}`);
  if (after.status === "consumed") {
    log("   ✅ V3b PASS — one-time mandate is consumed after settlement");
  } else {
    finding(`V3b: expected status=consumed after APPROVED settlement, got status=${after.status}`);
  }

  log("\n   — V3c: attempt a SECOND charge on the consumed mandate (Act 3's brake) —");
  try {
    const again = await chargeMandate(mandate.id, "50.00", "day1-onetime-again");
    finding(
      `V3c: second charge on consumed mandate UNEXPECTEDLY returned status=${again.status} txn=${again.transactionId} — ` +
        "protocol did not refuse; Act 3's 'can't buy again' needs app-layer enforcement",
    );
  } catch (e) {
    if (e instanceof PravaApiError && e.code === "MANDATE_NOT_ACTIVE") {
      log("   ✅ V3c PASS — 409 MANDATE_NOT_ACTIVE: the protocol itself refuses; Act 3's double brake is real");
    } else if (e instanceof PravaApiError) {
      finding(`V3c: refused with ${e.status} ${e.code} (expected MANDATE_NOT_ACTIVE) — still a protocol refusal`);
    } else throw e;
  }
}

// ---------- main ----------

async function main(): Promise<void> {
  const stage = process.argv[2] ?? "all";
  log("PagerPay · Day-1 sandbox validation");
  log(`stage: ${stage} · owner: ${OWNER.user_id}`);

  const h = await health();
  log(`sandbox /health → ${h.status}`);

  if (stage === "checkout" || stage === "all") {
    const rest = process.argv.slice(3);
    const resume = rest.find((a) => a.startsWith("ses_"));
    const variantArg = rest.find((a) => !a.startsWith("ses_"));
    if (variantArg && !(variantArg in CHECKOUT_VARIANTS)) {
      throw new Error(`Unknown checkout variant "${variantArg}" — options: ${Object.keys(CHECKOUT_VARIANTS).join(", ")}`);
    }
    await stageCheckout(resume, (variantArg as VariantKey | undefined) ?? "tokenup");
  }
  if (stage === "standing" || stage === "all") await stageStanding();
  if (stage === "onetime" || stage === "all") await stageOneTime();

  log(`\n━━━ done · test-txn budget used this run: ~${budgetUsed()} of 30/day ━━━`);
  log("V4 (mobile passkey) is manual: rerun a stage and open the URL on the phone instead.");
  log("V5 (merchant-side mechanics) resolved from docs: vendors never call Prava — see docs/DECISIONS.md.");
}

main().catch((e) => {
  if (e instanceof PravaApiError) {
    console.error(`\n❌ Prava API error: ${e.message}`);
    if (e.code === "TRIES_EXHAUSTED") {
      console.error("   Daily sandbox test-transaction limit hit (30/day/team). Resume tomorrow or plead in Discord.");
    }
    if (e.responseId) console.error(`   X-Response-ID: ${e.responseId} (quote this to Prava support)`);
    if (e.details) console.error(`   details: ${JSON.stringify(e.details)}`);
  } else {
    console.error(`\n❌ ${e instanceof Error ? e.message : String(e)}`);
  }
  console.error(`   test-txn budget used before failure: ~${budgetUsed()}`);
  process.exit(1);
});
