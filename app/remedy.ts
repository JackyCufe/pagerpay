// Remedy catalog + selection. Gate 3's substance lives here: a confirmed cause
// maps (or fails to map) to a purchasable SKU, and adequacy is a PROJECTION on
// the same physics the sim runs — not an oracle flag on the act script.
import type { CatalogSku, CauseCategory, IncidentClass, VendorCatalog } from "../shared/types.js";
import type { SimSnapshot } from "../sim/engine.js";
import type { RemedyOption } from "./store.js";

const VENDORS_BASE = process.env.VENDORS_BASE ?? "http://localhost:4100";
const VENDOR_KEYS = ["tokenup", "edgecache", "cloudburst"] as const;

const catalogs = new Map<string, VendorCatalog>();

export async function loadCatalogs(): Promise<void> {
  for (const v of VENDOR_KEYS) {
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const res = await fetch(`${VENDORS_BASE}/${v}/catalog`);
        if (!res.ok) throw new Error(`catalog ${v}: HTTP ${res.status}`);
        catalogs.set(v, (await res.json()) as VendorCatalog);
        break;
      } catch (e) {
        if (attempt === 14) throw new Error(`vendors unreachable at ${VENDORS_BASE} (${String(e)}) — start \`npm run vendors\` first`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  console.log(`catalogs loaded: ${[...catalogs.keys()].join(", ")}`);
}

export function vendorsBase(): string {
  return VENDORS_BASE;
}

export function vendorDisplayName(vendor: string): string {
  return catalogs.get(vendor)?.display_name ?? vendor;
}

/** Which incident class a diagnosis category shops for; null = unbuyable. */
export function categoryToClass(category: CauseCategory): IncidentClass | null {
  switch (category) {
    case "llm_quota_exhaustion":
      return "quota_burn";
    case "cdn_saturation":
      return "cdn_saturation";
    case "compute_overload":
      return "compute_overload";
    default:
      return null; // external_provider_outage / application_bug / unknown
  }
}

/** Would this SKU's effect actually pull the signals out of the danger zone? */
function project(cls: IncidentClass, sku: CatalogSku, snap: SimSnapshot): { adequate: boolean; note: string } {
  const m = snap.metrics;
  if (cls === "quota_burn") {
    const burn = snap.derived.quota_burn_pct_per_hr;
    if (burn <= 0) return { adequate: true, note: "burn already stopped" };
    const hoursAfter = (m.quota_remaining_pct + sku.effect.delta) / burn;
    const hoursToMorning = snap.minutes_until_morning / 60;
    const adequate = hoursAfter > hoursToMorning + 0.25; // margin past 07:00
    return {
      adequate,
      note: `+${sku.effect.delta}% quota at ${burn}%/hr burn → ~${hoursAfter.toFixed(1)}h runway vs ${hoursToMorning.toFixed(1)}h until morning`,
    };
  }
  if (cls === "cdn_saturation") {
    const after = m.bandwidth_util_pct + sku.effect.delta;
    const adequate = after < 85;
    return { adequate, note: `util ${m.bandwidth_util_pct.toFixed(0)}% ${sku.effect.delta}pt → ~${after.toFixed(0)}% (${adequate ? "below" : "still at/above"} the 85% error threshold)` };
  }
  const after = m.cpu_util_pct + sku.effect.delta;
  return { adequate: after < 85, note: `cpu ${m.cpu_util_pct.toFixed(0)}% ${sku.effect.delta}pt → ~${after.toFixed(0)}%` };
}

export interface RemedySelection {
  chosen: RemedyOption | null;
  alternatives: RemedyOption[]; // every candidate considered, adequacy noted
}

/** Cheapest ADEQUATE remedy wins; the cap is gate 1's business, not selection's. */
export function selectRemedy(category: CauseCategory, snap: SimSnapshot, paybackNote?: string): RemedySelection {
  const cls = categoryToClass(category);
  if (!cls) return { chosen: null, alternatives: [] };
  const options: RemedyOption[] = [];
  for (const cat of catalogs.values()) {
    for (const sku of cat.skus) {
      if (sku.class_served !== cls) continue;
      const p = project(cls, sku, snap);
      options.push({
        vendor: cat.vendor,
        vendor_name: cat.display_name,
        sku: sku.sku,
        name: sku.name,
        price: sku.price,
        effect: sku.effect,
        adequate: p.adequate,
        projection_note: p.note,
        payback_note: paybackNote,
      });
    }
  }
  options.sort((a, b) => a.price - b.price);
  const chosen = options.find((o) => o.adequate) ?? null;
  return { chosen, alternatives: options };
}

// ---------- economics (gate 4 + notification severity share one number) ----------

/** $/hr the incident costs RIGHT NOW (0 for a predictive quota alert pre-exhaustion). */
export function bleedPerHr(cls: IncidentClass, snap: SimSnapshot, revenuePerHr: number, mitigated: boolean): number {
  if (cls === "cdn_saturation") {
    // A failed checkout loses the whole cart, not one request: amplification 5,
    // degraded-static-page mitigation softens it to 3.
    const amp = mitigated ? 3 : 5;
    return Math.round(revenuePerHr * Math.min(1, (snap.metrics.error_rate_5xx_pct / 100) * amp));
  }
  if (cls === "quota_burn") {
    return snap.metrics.quota_remaining_pct <= 0 ? revenuePerHr : 0;
  }
  if (cls === "compute_overload") {
    return snap.metrics.cpu_util_pct >= 90 ? Math.round(revenuePerHr * 0.5) : 0;
  }
  return 0;
}

/** Cost of doing nothing until the 07:00 human, given current signals. */
export function waitingCostUntilMorning(cls: IncidentClass, snap: SimSnapshot, revenuePerHr: number, mitigated: boolean): { cost: number; formula: string } {
  const hoursToMorning = snap.minutes_until_morning / 60;
  if (cls === "quota_burn") {
    const eta = snap.derived.quota_exhaust_eta_min;
    if (eta === null) return { cost: 0, formula: "no active burn" };
    const outageHours = Math.max(0, hoursToMorning - eta / 60);
    const cost = Math.round(outageHours * revenuePerHr);
    return {
      cost,
      formula: `quota dead by ${snap.derived.quota_exhaust_eta_hhmm} → ${outageHours.toFixed(1)}h of full outage before 07:00 × $${revenuePerHr}/hr = $${cost}`,
    };
  }
  const bleed = bleedPerHr(cls, snap, revenuePerHr, mitigated);
  const cost = Math.round(bleed * hoursToMorning);
  return { cost, formula: `$${bleed}/hr bleed × ${hoursToMorning.toFixed(1)}h until 07:00 = $${cost}` };
}
