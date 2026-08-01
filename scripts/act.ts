// Demo director CLI: `npm run act -- 1|2|3` starts an act on the running app;
// `npm run act -- status` prints a one-screen situation report.
const APP = process.env.APP_BASE ?? "http://localhost:4000";
const arg = process.argv[2];

if (!arg) {
  console.log("usage: npm run act -- 1|2|3|status|pause|resume");
  process.exit(1);
}

async function post(path: string): Promise<unknown> {
  const res = await fetch(`${APP}${path}`, { method: "POST" });
  const body = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(body));
  return body;
}

if (arg === "status") {
  const res = await fetch(`${APP}/api/state`);
  const s = (await res.json()) as {
    sim: { virtual_hhmm: string; metrics: Record<string, number>; derived: Record<string, unknown> };
    paused: boolean;
    incidents: Array<{ id: string; class: string; status: string; opened_at_virtual: string }>;
    envelopes: Array<{ vendor: string; status: string; cap: number }>;
    approvals: Array<{ id: string; status: string; reason: string; severity: string }>;
    purchases: Array<{ id: string; vendor: string; amount: number; autonomous: boolean; result: string }>;
  };
  console.log(`⏰ virtual ${s.sim.virtual_hhmm} ${s.paused ? "· ⏸ PAUSED (advise-only)" : ""}`);
  console.log(`📈 ${JSON.stringify(s.sim.metrics)}`);
  console.log(`   ${JSON.stringify(s.sim.derived)}`);
  console.log(`🧾 envelopes: ${s.envelopes.map((e) => `${e.vendor}=$${e.cap}[${e.status}]`).join(" · ") || "none"}`);
  console.log(`🔥 incidents:`);
  for (const i of s.incidents) console.log(`   ${i.opened_at_virtual.slice(11, 16)} ${i.id} ${i.class} → ${i.status}`);
  console.log(`💳 purchases: ${s.purchases.map((p) => `${p.vendor} $${p.amount} ${p.autonomous ? "auto" : "human"} (${p.result})`).join(" · ") || "none"}`);
  console.log(`🙋 approvals: ${s.approvals.map((a) => `${a.id} ${a.reason} [${a.status}]`).join(" · ") || "none"}`);
} else if (arg === "pause" || arg === "resume") {
  console.log(JSON.stringify(await post(`/api/${arg}`)));
} else {
  const name = `act${arg}`;
  const out = (await post(`/api/act/${name}`)) as { title: string };
  console.log(`▶ ${out.title}`);
}
