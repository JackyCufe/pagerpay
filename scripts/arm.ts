// Arm the standing envelopes with REAL Prava credentials (Setup scene).
// BUDGET: 1 test-card transaction per envelope (3 for the full roster).
// The app must be running with LIVE_ENVELOPES=1. For each vendor this prints a
// hosted-checkout URL — complete it with the passkey (one-touch on the bound
// Mac; on the phone for the mobile test) and the board flips it to ARMED.
//
// Usage: npm run arm            (all three vendors)
//        npm run arm -- tokenup (single vendor)
const APP = process.env.APP_BASE ?? "http://localhost:4000";
const vendors = process.argv[2] ? [process.argv[2]] : ["tokenup", "edgecache", "cloudburst"];

console.log(`arming ${vendors.length} envelope(s) — costs ${vendors.length} of the 30/day test-card budget\n`);

for (const vendor of vendors) {
  const res = await fetch(`${APP}/api/envelopes/arm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vendor }),
  });
  const body = (await res.json()) as { ok?: boolean; checkout_url?: string; envelope_id?: string; error?: { message: string } };
  if (!res.ok) {
    console.log(`✗ ${vendor}: ${body.error?.message}`);
    continue;
  }
  console.log(`👉 ${vendor} (${body.envelope_id}) — approve with passkey:\n   ${body.checkout_url}\n`);
}

console.log("waiting for passkey approvals (watch the board's night log)…");
for (;;) {
  await new Promise((r) => setTimeout(r, 4000));
  const st = (await fetch(`${APP}/api/state`).then((r) => r.json())) as {
    envelopes: Array<{ vendor: string; status: string; valid_until: string }>;
  };
  const mine = st.envelopes.filter((e) => vendors.includes(e.vendor));
  const line = mine.map((e) => `${e.vendor}=${e.status}`).join(" · ");
  process.stdout.write(`\r   ${line}    `);
  if (mine.length && mine.every((e) => e.status === "armed" || e.status === "revoked")) {
    console.log("\ndone.");
    for (const e of mine) console.log(`   ${e.vendor}: ${e.status}${e.status === "armed" ? ` (valid until ${e.valid_until})` : ""}`);
    break;
  }
}
