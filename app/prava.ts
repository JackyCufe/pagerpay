// Prava sandbox client — the only file that talks to the Prava API.
// Field-name convention differs per API family: session endpoints are snake_case,
// mandate endpoints are camelCase. Types below follow the wire format exactly.
import "dotenv/config";

const BASE = (process.env.PRAVA_API_BASE ?? "https://sandbox.api.prava.space").replace(/\/+$/, "");
const SECRET = process.env.PRAVA_SECRET_KEY ?? "";

// Hard rule: this project only ever runs against the Prava sandbox.
if (!BASE.includes("sandbox.")) {
  throw new Error("PRAVA_API_BASE is not a sandbox host — refusing to run (sandbox-only project)");
}
if (!SECRET.startsWith("sk_test_")) {
  throw new Error("PRAVA_SECRET_KEY is not a sandbox key (sk_test_*) — refusing to run");
}

// Stable owner identity: card enrollment and passkey device-binding are keyed to
// this customer, so it must never change between sessions.
// PRAVA_OWNER_EMAIL (.env) overrides the invented default — hypothesis 2026-08-01:
// card provisioning 403s when user_email doesn't match the team card's registered
// holder, so the real participant email may be required.
export const OWNER = {
  user_id: process.env.PRAVA_OWNER_ID ?? "pagerpay-owner-jacky",
  user_email: process.env.PRAVA_OWNER_EMAIL ?? "pagerpay.owner@example.com",
} as const;

// Demo roster (invented vendors — see docs/design.md §1).
// Merchant URL is FIDO-gated: the hosted checkout's security check rejects
// most hosts with FIDO_START_FAILED 400 — invented `.example` domains AND
// example.org both failed; only example.com is confirmed to pass (bisected
// live 2026-08-03, probes A/B + the edgecache arm attempt). Looks like a
// sandbox allowlist, not a resolves-check. All vendors therefore share the
// one known-good domain; vendor identity in this product is the NAME + key.
export const VENDORS = {
  tokenup: { name: "TokenUp", url: "https://example.com", country_code_iso2: "US" },
  edgecache: { name: "EdgeCache", url: "https://example.com", country_code_iso2: "US" },
  // CloudBurst runs on example.net: its example.com debut was a rapid-succession
  // FIDO failure and every retry on that (name, domain) tuple inherited the
  // failure (0/5), while CloudBurst@example.net passed first try — the sandbox
  // appears to keep per-merchant-tuple state. See DECISIONS 2026-08-03.
  cloudburst: { name: "CloudBurst", url: "https://example.net", country_code_iso2: "US" },
} as const;
export type VendorKey = keyof typeof VENDORS;

export class PravaApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly responseId?: string | null,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

// The team test card allows max 30 transactions/day; count every call that
// plausibly draws on that budget (session creates + mandate charges).
let budgetCalls = 0;
export const budgetUsed = () => budgetCalls;

async function req<T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { budget?: boolean },
): Promise<T> {
  if (opts?.budget) budgetCalls++;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${SECRET}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const responseId = res.headers.get("X-Response-ID");
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const e = json.error as { code?: string; message?: string; details?: unknown } | undefined;
    throw new PravaApiError(res.status, e?.code ?? "UNKNOWN", e?.message ?? res.statusText, e?.details, responseId);
  }
  return json as T;
}

// ---------- Sessions (snake_case) ----------

export interface SessionResponse {
  session_id: string;
  session_token: string;
  iframe_url: string;
  order_id: string;
  expires_at: string;
  authorizeOnly?: boolean;
}

export interface MandateSetup {
  intent: "mandate_setup";
  recurring_frequency: "one_time" | "weekly" | "monthly" | "yearly";
  merchant_scope: "listed" | "any";
  max_charges?: number;
  valid_until?: string;
}

export interface MerchantDetails {
  name: string;
  url: string;
  country_code_iso2: string;
}

export function createSession(opts: {
  total_amount: string; // decimal string; becomes the per-charge amount cap
  vendor: MerchantDetails;
  description: string;
  mandate_setup?: MandateSetup;
  effective_until_minutes?: number;
}): Promise<SessionResponse> {
  return req<SessionResponse>(
    "POST",
    "/v1/sessions",
    {
      user_id: OWNER.user_id,
      user_email: OWNER.user_email,
      total_amount: opts.total_amount,
      currency: "USD",
      integration_type: "full_checkout",
      description: opts.description,
      purchase_context: [
        {
          merchant_details: opts.vendor,
          product_details: [
            { description: opts.description, unit_price: opts.total_amount, quantity: 1 },
          ],
          ...(opts.effective_until_minutes
            ? { effective_until_minutes: opts.effective_until_minutes }
            : {}),
        },
      ],
      ...(opts.mandate_setup ? { mandate_setup: opts.mandate_setup } : {}),
    },
    { budget: true },
  );
}

export interface PaymentResult {
  session_id: string;
  order_id: string | null;
  status: "pending" | "awaiting_result" | "completed" | "failed";
  transactions: Array<{
    txn_id: string;
    status: string;
    line_items: Array<{
      txn_ref_id: string;
      total_amount: string;
      status: string;
      token: string | null;
      dynamic_cvv: string | null;
      expiry_month: string | null;
      expiry_year: string | null;
    }>;
    error?: { code: string; message: string };
  }>;
}

export const getPaymentResult = (sessionId: string) =>
  req<PaymentResult>("GET", `/v1/sessions/${sessionId}/payment-result`);

export const reportSessionStatus = (
  sessionId: string,
  txnRefId: string,
  txn_status: "APPROVED" | "DECLINED",
) =>
  req<{ session_id?: string; status?: string; [k: string]: unknown }>(
    "POST",
    `/v1/sessions/${sessionId}/report-status`,
    { txn_ref_id: txnRefId, txn_status },
  );

// Sandbox quirk: revoke requires a non-empty JSON body when Content-Type is set.
export const revokeSession = (sessionId: string) =>
  req<Record<string, unknown>>("POST", `/v1/sessions/${sessionId}/revoke`, {});

// ---------- Mandates (camelCase) ----------

export interface Mandate {
  id: string;
  status: string; // pending | active | paused | consumed | cancelled | expired
  state?: string;
  approvedAmount?: string;
  currency?: string;
  merchantName?: string;
  merchantScope?: string;
  recurringFrequency?: string;
  remaining?: string;
  renewsAt?: string;
  validUntil?: string;
  createdAt?: string;
  // GET /v1/mandates/{id} extras
  spent?: string;
  chargeCount?: number;
  charges?: Array<{
    transactionId: string;
    amount: string;
    currency: string;
    status: string;
    reference: string | null;
    createdAt: string;
  }>;
  [k: string]: unknown;
}

export const listMandates = (customerId?: string) =>
  req<{ mandates: Mandate[] }>(
    "GET",
    `/v1/mandates${customerId ? `?customer_id=${encodeURIComponent(customerId)}` : ""}`,
  );

export const getMandate = (id: string) => req<Mandate>("GET", `/v1/mandates/${id}`);

export interface ChargeResponse {
  mandateId: string;
  instructionId?: string;
  transactionId: string;
  orderId?: string;
  status: "awaiting_result" | "failed";
  fetchStatus?: "SUCCESS" | "FAILURE";
  credentials?: { token: string; dynamicCvv: string; expiryMonth: string; expiryYear: string };
  errorCode?: string;
  errorMessage?: string;
  deduplicated?: boolean;
}

// `reference` is an idempotency key: same mandate + reference returns the original
// charge instead of minting again. PagerPay passes the incident id here, which
// makes the one-autonomous-purchase-per-incident stop-loss hold at the payment
// layer too, not just in our state machine.
export const chargeMandate = (id: string, amount: string, reference: string) =>
  req<ChargeResponse>("POST", `/v1/mandates/${id}/charge`, { amount, reference }, { budget: true });

export const reportMandateCharge = (
  mandateId: string,
  txnId: string,
  txn_status: "APPROVED" | "DECLINED",
  amount_paid?: string,
) =>
  req<{ mandateId: string; transactionId: string; status: string; mandateStatus: string; visaConfirmation?: string }>(
    "POST",
    `/v1/mandates/${mandateId}/charges/${txnId}/report`,
    { txn_status, txn_type: "PURCHASE", ...(amount_paid ? { amount_paid } : {}) },
  );

export const pauseMandate = (id: string) => req<Mandate>("POST", `/v1/mandates/${id}/pause`);
export const resumeMandate = (id: string) => req<Mandate>("POST", `/v1/mandates/${id}/resume`);
export const cancelMandate = (id: string) => req<Mandate>("POST", `/v1/mandates/${id}/cancel`);

export const health = async (): Promise<{ status: string }> => {
  const res = await fetch(`${BASE}/health`);
  return (await res.json()) as { status: string };
};
