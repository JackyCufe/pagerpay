// Three-act rehearsal driver: plays act1 → act2 (auto-approving the wake card
// unless --manual) → act3 against a running app, printing beat-by-beat progress
// and a final scorecard against the demo contract (design.md §7).
// Usage: npm run rehearse [-- --manual]
const APP = process.env.APP_BASE ?? "http://localhost:4000";
const MANUAL = process.argv.includes("--manual");

interface StateShape {
  sim: { virtual_hhmm: string; metrics: Record<string, number>; derived: Record<string, unknown> };
  incidents: Array<{
    id: string;
    class: string;
    status: string;
    recurrence_of?: string;
    mitigations_applied: string[];
    opened_at_virtual: string;
  }>;
  gate_checks: Array<{ incident_id: string; gate: number; name: string; pass: boolean; detail: string }>;
  envelopes: Array<{ vendor: string; status: string; cap: number }>;
  purchases: Array<{ id: string; vendor: string; name: string; amount: number; autonomous: boolean; result: string }>;
  approvals: Array<{ id: string; incident_id: string; status: string; reason: string; reasons_all: string[]; severity: string; card: Record<string, string> }>;
  notifications: Array<{ severity: string; title: string }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const state = async (): Promise<StateShape> => (await fetch(`${APP}/api/state`)).json() as Promise<StateShape>;
const post = async (path: string) => {
  const res = await fetch(`${APP}${path}`, { method: "POST" });
  if (!res.ok) throw new Error(`${path}: ${JSON.stringify(await res.json())}`);
  return res.json();
};

async function waitFor(label: string, pred: (s: StateShape) => boolean, timeoutMs = 240_000): Promise<StateShape> {
  const t0 = Date.now();
  for (;;) {
    const s = await state();
    if (pred(s)) {
      console.log(`  ✓ ${label} (virtual ${s.sim.virtual_hhmm})`);
      return s;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`TIMEOUT waiting for: ${label}`);
    await sleep(2000);
  }
}

const incidentOf = (s: StateShape, cls: string) => s.incidents.find((i) => i.class === cls);

console.log(`rehearsal against ${APP} (${MANUAL ? "manual approvals" : "auto-approve"})\n`);

// ---- Act 1: fully autonomous ----
console.log("▶ ACT 1 — quota burn, fully autonomous");
await post("/api/act/act1");
await waitFor("incident opened", (s) => Boolean(incidentOf(s, "quota_burn")));
const s1 = await waitFor("RESOLVED after autonomous purchase", (s) => incidentOf(s, "quota_burn")?.status === "RESOLVED");
const act1inc = incidentOf(s1, "quota_burn")!;
const act1gates = s1.gate_checks.filter((g) => g.incident_id === act1inc.id);
console.log(`  gates: ${act1gates.map((g) => `${g.gate}:${g.pass ? "PASS" : "FAIL"}`).join(" ")}`);
console.log(`  purchase: ${s1.purchases.map((p) => `${p.vendor} $${p.amount} ${p.autonomous ? "auto" : "human"}`).join(", ")}`);

// ---- Act 2: blocked at the boundary ----
console.log("\n▶ ACT 2 — CDN saturation, blocked at the cap");
await post("/api/act/act2");
const s2a = await waitFor(
  "escalation card (OVER_CAP)",
  (s) => s.approvals.some((a) => a.status === "pending" && a.reasons_all.includes("OVER_CAP")),
);
const approval = s2a.approvals.find((a) => a.status === "pending" && a.reasons_all.includes("OVER_CAP"))!;
const act2inc = s2a.incidents.find((i) => i.id === approval.incident_id)!;
console.log(`  reasons=${approval.reasons_all.join("+")} severity=${approval.severity} incident=${act2inc.status}`);
console.log(`  mitigations: ${act2inc.mitigations_applied.join(", ") || "none"}`);
console.log(`  card[1] ${approval.card.situation}`);
console.log(`  card[2] ${approval.card.proposal_and_blocker}`);
console.log(`  card[3] ${approval.card.exact_grant}`);
if (MANUAL) {
  console.log(`  ⏸ manual mode: approve at POST ${APP}/api/approvals/${approval.id}/approve — waiting…`);
} else {
  await sleep(3000); // let the wake beat breathe on the board
  await post(`/api/approvals/${approval.id}/approve`);
  console.log("  → approved (simulated 3am passkey)");
}
await waitFor("RESOLVED after human-approved purchase", (s) => s.incidents.find((i) => i.id === act2inc.id)?.status === "RESOLVED", 300_000);

// ---- Act 3: two brakes at once ----
console.log("\n▶ ACT 3 — quota burns again, two brakes");
await post("/api/act/act3");
const s3 = await waitFor(
  "STOP_LOSS escalation",
  (s) => s.incidents.some((i) => i.class === "quota_burn" && i.status === "STOP_LOSS"),
);
const act3inc = s3.incidents.find((i) => i.class === "quota_burn" && i.status === "STOP_LOSS")!;
const act3approval = s3.approvals.find((a) => a.incident_id === act3inc.id);
console.log(`  recurrence_of=${act3inc.recurrence_of ?? "NONE (bug!)"} reasons=${act3approval?.reasons_all.join("+")}`);
console.log(`  card[2] ${act3approval?.card.proposal_and_blocker}`);

// ---- scorecard ----
const fin = await state();
const brake = fin.gate_checks.filter((g) => g.incident_id === act3inc.id && !g.pass);
const checks: Array<[string, boolean]> = [
  ["act1 resolved autonomously", fin.incidents.some((i) => i.id === act1inc.id && i.status === "RESOLVED")],
  ["act1 purchase was $60 autonomous", fin.purchases.some((p) => p.amount === 60 && p.autonomous)],
  ["act2 blocked OVER_CAP with wake severity", approval.reasons_all.includes("OVER_CAP") && approval.severity === "wake"],
  ["act2 mitigations applied while waiting", act2inc.mitigations_applied.length > 0],
  ["act2 human purchase was $250 non-autonomous", fin.purchases.some((p) => p.amount === 250 && !p.autonomous)],
  ["act3 linked as recurrence", Boolean(act3inc.recurrence_of)],
  ["act3 carries BOTH brakes (STOP_LOSS + CONSUMED)", (act3approval?.reasons_all.includes("STOP_LOSS") ?? false) && (act3approval?.reasons_all.includes("CONSUMED") ?? false)],
  ["act3 made NO purchase", !fin.purchases.some((p) => fin.incidents.find((i) => i.id === act3inc.id)?.id === act3inc.id && p.id.startsWith("nope")) && fin.purchases.length === 2],
  // act2's $250 went through a HUMAN one-time credential, so the edgecache
  // envelope must stay armed — only tokenup's was opened (by act1).
  ["envelopes: tokenup spent; edgecache+cloudburst still armed",
    fin.envelopes.filter((e) => e.status === "spent").map((e) => e.vendor).join(",") === "tokenup" &&
    fin.envelopes.filter((e) => e.status === "armed").map((e) => e.vendor).sort().join(",") === "cloudburst,edgecache"],
  ["morning queue has aftermath cards", fin.notifications.filter((n) => n.severity === "morning").length >= 2],
];
console.log("\n━━━ SCORECARD ━━━");
let pass = 0;
for (const [label, ok] of checks) {
  console.log(` ${ok ? "✅" : "❌"} ${label}`);
  if (ok) pass++;
}
console.log(`\n${pass}/${checks.length} — failed brake rows on act3: ${brake.map((b) => b.name).join(", ")}`);
if (pass !== checks.length) process.exit(1);
