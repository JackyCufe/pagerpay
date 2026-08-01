// Day-1 sandbox validation — design.md "Open Questions", 5 blocking items.
// Frugal by design: the team test card allows 30 transactions/day, so every
// stage states its cost and the run prints total budget used at the end.
//
// Usage:
//   npm run day1 -- standing   V1+V2: weekly standing mandate → charge → cycle probe
//   npm run day1 -- onetime    V3: one-time mandate → charge → consumed → refusal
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
  health,
  listMandates,
  PravaApiError,
  reportMandateCharge,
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

async function waitForNewActiveMandate(before: Set<string>, deadline: number): Promise<Mandate> {
  let lastPending = "";
  while (Date.now() < deadline) {
    const { mandates } = await listMandates(OWNER.user_id);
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

// ---------- Stage: standing (V1 + V2 + Act-2 over-cap probe) ----------
// Budget cost: 1 session + 3 charges = 4.

async function stageStanding(): Promise<void> {
  log("\n━━━ STANDING · weekly mandate at TokenUp, $100 per-charge cap ━━━");
  const before = new Set((await listMandates(OWNER.user_id)).mandates.map((m) => m.id));
  const validUntil = new Date(Date.now() + 8 * 7 * 24 * 3600 * 1000).toISOString();

  const session = await createSession({
    total_amount: "100.00",
    vendor: VENDORS.tokenup,
    description: "PagerPay standing remedy mandate — TokenUp (weekly, $100/charge cap)",
    mandate_setup: {
      intent: "mandate_setup",
      recurring_frequency: "weekly",
      merchant_scope: "listed",
      max_charges: 8,
      valid_until: validUntil,
    },
  });
  log(`   session ${session.session_id} created, authorizeOnly=${session.authorizeOnly === true}, expires ${session.expires_at}`);
  if (session.authorizeOnly !== true) {
    finding("V1: mandate_setup session did NOT come back authorizeOnly=true — check request shape");
  }
  await approveViaBrowser("STANDING MANDATE (passkey #1)", session.iframe_url);

  const mandate = await waitForNewActiveMandate(before, Date.now() + 14 * 60 * 1000);
  log(`   ✅ V1 PASS — mandate ${mandate.id} is active`);
  log(`   ${mandateBrief(mandate)}`);
  log(`   raw: ${JSON.stringify(mandate)}`);
  finding(
    `V1: observe validUntil=${mandate.validUntil} renewsAt=${mandate.renewsAt} remaining=${mandate.remaining} — ` +
      "if validUntil is ~15 min out, effective_until_minutes controls mandate life and we must set it explicitly",
  );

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
  const before = new Set((await listMandates(OWNER.user_id)).mandates.map((m) => m.id));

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
