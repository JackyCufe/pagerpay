// EnvelopeStore — the standing layer under the pre-authorized-envelope
// contingency (DECISIONS 2026-08-01 ~18:05). One pre-minted single-use
// credential per vendor per cycle: passkey-approved at setup, HELD not spent,
// opened by the agent at incident time. Single-use-by-design makes the
// one-autonomous-purchase-per-vendor-per-cycle stop-loss physical.
//
// Gate-1's interface is deliberately identical to a mandate check, so if Prava
// fixes the mandate_setup FIDO ceremony mid-event we swap real mandate-charge
// back in behind this module with no design change.
import type { CardPayload } from "../shared/types.js";
import type { Envelope, Purchase, Store } from "./store.js";
import { VENDORS, createSession, getPaymentResult, reportSessionStatus, type VendorKey } from "./prava.js";

export const ENVELOPE_CAP = 100; // $ per vendor per cycle (design.md §4)

export function isoWeek(d = new Date()): string {
  // ISO-8601 week number, enough precision for cycle bookkeeping.
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function mockEnvelopesEnabled(): boolean {
  return process.env.LIVE_ENVELOPES !== "1";
}

/** Tonight's offline mode: seed one armed mock envelope per vendor. */
export function seedMockEnvelopes(store: Store): void {
  const cycle = isoWeek();
  for (const vendor of Object.keys(VENDORS)) {
    const existing = Object.values(store.state.envelopes).find((e) => e.vendor === vendor && e.cycle === cycle);
    if (existing) continue;
    const env: Envelope = {
      id: store.newId("env"),
      vendor,
      cap: ENVELOPE_CAP,
      status: "armed",
      cycle,
      minted_at: new Date().toISOString(),
      valid_until: new Date(Date.now() + 7 * 86400_000).toISOString(),
      mock: true,
      credentials: { token: "4622000000002499", cvv: "000", expiry_month: "12", expiry_year: "30" },
    };
    store.state.envelopes[env.id] = env;
  }
  store.event("envelope", `mock envelopes armed: ${Object.keys(VENDORS).join(", ")} @ $${ENVELOPE_CAP} (cycle ${cycle})`);
}

export type EnvelopeCheck =
  | { ok: true; envelope: Envelope }
  | { ok: false; reason: "OVER_CAP" | "CONSUMED"; detail: string; envelope?: Envelope };

/** Gate 1 under the contingency: is there an armed envelope that covers this? */
export function checkEnvelope(store: Store, vendor: string, amount: number): EnvelopeCheck {
  const cycle = isoWeek();
  const all = Object.values(store.state.envelopes).filter((e) => e.vendor === vendor && e.cycle === cycle);
  const armed = all.find((e) => e.status === "armed" && new Date(e.valid_until).getTime() > Date.now());
  if (armed) {
    if (amount > armed.cap)
      return {
        ok: false,
        reason: "OVER_CAP",
        detail: `$${amount} exceeds the $${armed.cap} pre-authorized cap for ${vendor} (envelope ${armed.id})`,
        envelope: armed,
      };
    return { ok: true, envelope: armed };
  }
  const spent = all.find((e) => e.status === "spent");
  if (spent)
    return {
      ok: false,
      reason: "CONSUMED",
      detail: `${vendor} envelope already spent this cycle (${spent.spent_at ?? "earlier tonight"}) — single-use credential is gone until re-armed`,
      envelope: spent,
    };
  return { ok: false, reason: "CONSUMED", detail: `no armed envelope for ${vendor} this cycle — nothing pre-authorized to spend`, };
}

export function spendEnvelope(store: Store, envelope: Envelope, purchase: Purchase): void {
  envelope.status = "spent";
  envelope.spent_at = new Date().toISOString();
  envelope.spent_purchase_id = purchase.id;
  store.event("envelope", `envelope ${envelope.id} (${envelope.vendor}) OPENED and spent on ${purchase.id} — re-arming requires the owner's passkey`);
}

/**
 * Arm a REAL envelope: start a checkout whose single-use credential we hold.
 * Costs 1 test-card transaction. The owner completes the passkey at the
 * returned URL (Moment 1, design.md §5); the envelope flips to `armed` when
 * credentials mint. 7-day validity requested via effective_until_minutes.
 */
export async function armLiveEnvelope(
  store: Store,
  vendorKey: VendorKey,
  cap = ENVELOPE_CAP,
  effectiveMinutes = 10080,
): Promise<{ envelope: Envelope; checkout_url: string }> {
  const cycle = isoWeek();
  const existing = Object.values(store.state.envelopes).find(
    (e) => e.vendor === vendorKey && e.cycle === cycle && (e.status === "armed" || e.status === "arming"),
  );
  if (existing) throw new Error(`${vendorKey} already has an ${existing.status} envelope this cycle (${existing.id})`);

  const mint = await mintLiveCredential({
    vendorKey,
    amount: cap,
    description: `PagerPay standing envelope — ${vendorKey} emergency cap, week ${cycle}`,
    effective_minutes: effectiveMinutes,
  });
  const envelope: Envelope = {
    id: store.newId("env"),
    vendor: vendorKey,
    cap,
    status: "arming",
    cycle,
    minted_at: new Date().toISOString(),
    valid_until: new Date(Date.now() + effectiveMinutes * 60_000).toISOString(),
    mock: false,
    prava_session_id: mint.session_id,
  };
  store.state.envelopes[envelope.id] = envelope;
  store.event("envelope", `ARMING ${vendorKey} envelope $${cap} — owner passkey needed at ${mint.checkout_url}`);
  store.touch();
  void mint.credentials
    .then(({ card, txn_ref_id }) => {
      envelope.credentials = card;
      envelope.txn_ref_id = txn_ref_id;
      envelope.status = "armed";
      store.event("envelope", `ARMED ${vendorKey} $${cap} (single-use credential held, valid until ${envelope.valid_until}) — the agent can now spend it at 3am without waking you`);
      store.touch();
    })
    .catch((e) => {
      envelope.status = "revoked";
      store.event("error", `arming ${vendorKey} failed: ${e instanceof Error ? e.message : String(e)}`);
      store.touch();
    });
  return { envelope, checkout_url: mint.checkout_url };
}

// ---------- live minting (real Prava sandbox; wired tomorrow AM) ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MintResult {
  session_id: string;
  checkout_url: string;
  /** Resolves once the human approves on the hosted page and credentials mint. */
  credentials: Promise<{ card: CardPayload; txn_ref_id: string }>;
}

/**
 * Start a real checkout whose minted single-use credential we HOLD.
 * Costs 1 test-card transaction. Poll tolerates transient 5xx and the
 * undocumented `processing` status (DECISIONS 2026-08-01).
 */
export async function mintLiveCredential(opts: {
  vendorKey: VendorKey;
  amount: number;
  description: string;
  effective_minutes: number;
}): Promise<MintResult> {
  const session = await createSession({
    total_amount: opts.amount.toFixed(2),
    vendor: VENDORS[opts.vendorKey],
    description: opts.description,
    effective_until_minutes: opts.effective_minutes,
  });
  const credentials = (async () => {
    for (let i = 0; i < 200; i++) {
      await sleep(3000);
      try {
        const pr = await getPaymentResult(session.session_id);
        const li = pr.transactions.flatMap((t) => t.line_items).find((l) => l.token);
        if (li?.token) {
          return {
            card: {
              token: li.token,
              cvv: li.dynamic_cvv ?? "",
              expiry_month: li.expiry_month ?? "",
              expiry_year: li.expiry_year ?? "",
            },
            txn_ref_id: li.txn_ref_id,
          };
        }
        if (pr.status === "failed") throw new Error(`session ${session.session_id} failed before minting`);
      } catch (e) {
        // Transient 5xx or not-yet-settled: keep polling (battle-tested rule).
        if (e instanceof Error && e.message.includes("failed before minting")) throw e;
      }
    }
    throw new Error(`session ${session.session_id}: credentials never minted (timeout)`);
  })();
  return { session_id: session.session_id, checkout_url: `https://sandbox.collect.prava.space?session=${session.session_id}`, credentials };
}

/** Settle a held credential after the vendor accepted it (the app reports, never the vendor). */
export async function settleLive(sessionId: string, txnRefId: string): Promise<void> {
  await reportSessionStatus(sessionId, txnRefId, "APPROVED");
}
