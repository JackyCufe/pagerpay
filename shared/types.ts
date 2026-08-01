// Shared wire types between the `app` and `vendors` processes.
// Kept dependency-free: both processes import from here, nothing imports back.

export type IncidentClass = "quota_burn" | "cdn_saturation" | "compute_overload";

// Structured root-cause vocabulary — gate 2 computes on these fields (tech-design §2).
export type CauseCategory =
  | "llm_quota_exhaustion"
  | "cdn_saturation"
  | "compute_overload"
  | "external_provider_outage"
  | "application_bug"
  | "unknown";

// What a purchased SKU does to the simulated signals ("antidote" — tech-design §4).
export interface EffectSpec {
  metric: string; // e.g. "quota_remaining_pct", "bandwidth_util_pct"
  delta: number; // step applied to the metric (sign matters)
  applies_after_s: number; // provisioning delay before the effect lands
  note?: string;
}

export interface CatalogSku {
  sku: string;
  name: string;
  price: number; // USD
  class_served: IncidentClass;
  effect: EffectSpec;
  description: string;
}

export interface VendorCatalog {
  vendor: string; // route key: tokenup | edgecache | cloudburst
  display_name: string;
  tagline: string;
  skus: CatalogSku[];
}

// Card-shaped payload — exactly what a Prava single-use credential looks like.
// Vendors validate shape only; they never call Prava (docs/DECISIONS.md).
export interface CardPayload {
  token: string;
  cvv: string;
  expiry_month: string;
  expiry_year: string;
}

export interface CheckoutRequest {
  sku: string;
  amount: number;
  reference: string; // idempotency key (the incident id)
  card: CardPayload;
}

export interface CheckoutResponse {
  order_id: string;
  status: "paid";
  vendor: string;
  sku: string;
  amount: number;
  effect: EffectSpec; // the "receipt" carries the antidote the app applies to sim
  fulfilled_at: string;
}

export interface CheckoutError {
  error: { code: string; message: string };
}
