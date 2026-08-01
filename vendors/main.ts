// Process B — the three mock merchants in ONE process, route-prefixed.
// Separate from `app` so "the merchant is not us" stays architecturally honest
// (tech-design §1). Vendors NEVER call Prava: they accept a card-shaped payload
// (exactly what a Prava single-use credential looks like) and return a receipt
// whose EffectSpec is the "antidote" the app applies to the simulation.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Server, json, html } from "../shared/http.js";
import type { CheckoutRequest, CheckoutResponse, VendorCatalog } from "../shared/types.js";

const PORT = Number(process.env.VENDORS_PORT ?? 4100);
const here = dirname(fileURLToPath(import.meta.url));

// ---------- catalogs ----------
const catalogs = new Map<string, VendorCatalog>();
for (const f of readdirSync(join(here, "catalogs"))) {
  if (!f.endsWith(".json")) continue;
  const cat = JSON.parse(readFileSync(join(here, "catalogs", f), "utf8")) as VendorCatalog;
  catalogs.set(cat.vendor, cat);
}

// Idempotency ledger: same vendor+reference returns the original order instead
// of double-charging — mirrors Prava's own `reference` semantics.
const orders = new Map<string, CheckoutResponse>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function validateCard(card: CheckoutRequest["card"]): string | null {
  if (!card || typeof card !== "object") return "missing card payload";
  if (!/^\d{12,19}$/.test(String(card.token ?? "").replace(/\s/g, ""))) return "card token must be a 12-19 digit PAN";
  if (!/^\d{3,4}$/.test(String(card.cvv ?? ""))) return "cvv must be 3-4 digits";
  const mm = Number(card.expiry_month), yy = Number(String(card.expiry_year ?? "").slice(-2));
  if (!(mm >= 1 && mm <= 12)) return "bad expiry month";
  const now = new Date();
  const expiryEnd = new Date(2000 + yy, mm, 1); // first day after expiry month
  if (!(expiryEnd > now)) return "card expired";
  return null;
}

const app = new Server();

app.get("/", ({ res }) => {
  const list = [...catalogs.values()]
    .map((c) => `<li><a href="/${c.vendor}/">${c.display_name}</a> — ${c.tagline}</li>`)
    .join("");
  html(res, 200, `<h1>PagerPay demo mall</h1><p>Three fictional vendors (no real merchants exist in the Prava sandbox by design):</p><ul>${list}</ul>`);
});

app.get("/:vendor/catalog", ({ res, params }) => {
  const cat = catalogs.get(params.vendor);
  if (!cat) return json(res, 404, { error: { code: "VENDOR_NOT_FOUND", message: params.vendor } });
  json(res, 200, cat);
});

app.get("/:vendor/", ({ res, params }) => {
  const cat = catalogs.get(params.vendor);
  if (!cat) return json(res, 404, { error: { code: "VENDOR_NOT_FOUND", message: params.vendor } });
  const rows = cat.skus
    .map(
      (s) =>
        `<tr><td><b>${s.name}</b><br><small>${s.description}</small></td><td style="text-align:right">$${s.price.toFixed(2)}</td></tr>`,
    )
    .join("");
  html(
    res,
    200,
    `<!doctype html><meta charset="utf-8"><title>${cat.display_name}</title>
<body style="font-family:system-ui;max-width:640px;margin:3rem auto;line-height:1.5">
<h1>${cat.display_name}</h1><p><i>${cat.tagline}</i></p>
<table style="width:100%;border-collapse:collapse">${rows}</table>
<p><small>Fictional vendor for the PagerPay demo — checkout accepts Prava single-use credentials at <code>POST /${cat.vendor}/checkout</code>.</small></p>`,
  );
});

app.post("/:vendor/checkout", async ({ res, params, body }) => {
  const cat = catalogs.get(params.vendor);
  if (!cat) return json(res, 404, { error: { code: "VENDOR_NOT_FOUND", message: params.vendor } });
  const reqBody = body as Partial<CheckoutRequest>;
  const sku = cat.skus.find((s) => s.sku === reqBody.sku);
  if (!sku) return json(res, 404, { error: { code: "SKU_NOT_FOUND", message: String(reqBody.sku) } });
  if (typeof reqBody.reference !== "string" || !reqBody.reference)
    return json(res, 400, { error: { code: "MISSING_REFERENCE", message: "reference (idempotency key) required" } });

  const idemKey = `${params.vendor}:${reqBody.reference}`;
  const prior = orders.get(idemKey);
  if (prior) return json(res, 200, { ...prior, deduplicated: true });

  if (Number(reqBody.amount) !== sku.price)
    return json(res, 400, { error: { code: "AMOUNT_MISMATCH", message: `expected ${sku.price}` } });
  const cardErr = validateCard(reqBody.card as CheckoutRequest["card"]);
  if (cardErr) return json(res, 402, { error: { code: "CARD_DECLINED", message: cardErr } });

  await sleep(300 + Math.floor(Math.random() * 600)); // merchant processing latency

  const order: CheckoutResponse = {
    order_id: `ord_${params.vendor}_${randomUUID().slice(0, 8)}`,
    status: "paid",
    vendor: params.vendor,
    sku: sku.sku,
    amount: sku.price,
    effect: sku.effect,
    fulfilled_at: new Date().toISOString(),
  };
  orders.set(idemKey, order);
  console.log(`[${cat.display_name}] paid $${sku.price} · ${sku.sku} · ref=${reqBody.reference} → ${order.order_id}`);
  json(res, 200, order);
});

await app.listen(PORT);
console.log(`vendors up on :${PORT} — ${[...catalogs.keys()].join(", ")}`);
