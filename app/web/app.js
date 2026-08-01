// PagerPay board — vanilla JS over SSE. One render pass per state frame.
/* global EventSource */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const PIPE = ["OPEN", "DIAGNOSING", "DIAGNOSED", "REVIEWING", "REVIEWED", "AUTO_PURCHASING", "WATCHING", "RESOLVED"];
const GATE_LABELS = { 1: "MANDATE", 2: "CERTAINTY", 3: "FIXABILITY", 4: "ECONOMICS" };
const GATE_ORDER = [1, 2, 3, 4];

let lastWakeCount = 0;

// ---------- charts ----------
function drawChart(canvas, history, series, opts) {
  if (!canvas.clientWidth) return; // layout not ready yet — next frame will be
  const ctx = canvas.getContext("2d");
  const W = (canvas.width = canvas.clientWidth * 2);
  const H = (canvas.height = 300);
  ctx.clearRect(0, 0, W, H);
  ctx.lineWidth = 2;
  // threshold line
  if (opts.threshold != null) {
    const ty = H - (opts.threshold / opts.max) * H;
    ctx.strokeStyle = "rgba(255,92,92,.35)";
    ctx.setLineDash([6, 6]);
    ctx.beginPath(); ctx.moveTo(0, ty); ctx.lineTo(W, ty); ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const s of series) {
    const pts = history.map((h, i) => [
      (i / Math.max(1, history.length - 1)) * W,
      H - (Math.min(s.max, Math.max(0, h.metrics[s.key] ?? 0)) / s.max) * H,
    ]);
    if (pts.length < 2) continue;
    if (s.fill) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], H);
      for (const [x, y] of pts) ctx.lineTo(x, y);
      ctx.lineTo(pts[pts.length - 1][0], H);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, s.color + "44");
      grad.addColorStop(1, s.color + "05");
      ctx.fillStyle = grad;
      ctx.fill();
    }
    ctx.strokeStyle = s.color;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
  }
}

// ---------- render ----------
function render(st) {
  // clock + mode
  $("clock").textContent = st.sim.virtual_hhmm;
  const mins = st.sim.minutes_until_morning;
  $("morning-eta").textContent = `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m until the human wakes (07:00)`;
  const chip = $("mode-chip");
  chip.textContent = st.paused ? "PAUSED · ADVISE-ONLY" : "AUTONOMOUS";
  chip.classList.toggle("paused", st.paused);

  // charts
  drawChart($("chart-quota"), st.history, [
    { key: "quota_remaining_pct", max: 260, color: "#3dd68c", fill: true },
    { key: "llm_requests_per_min", max: 800, color: "#4fc1ff" },
  ], { threshold: 0, max: 260 });
  drawChart($("chart-edge"), st.history, [
    { key: "bandwidth_util_pct", max: 100, color: "#ffb454", fill: true },
    { key: "error_rate_5xx_pct", max: 20, color: "#ff5c5c" },
  ], { threshold: 85, max: 100 });
  const m = st.sim.metrics, d = st.sim.derived;
  $("quota-now").textContent = `${Math.round(m.quota_remaining_pct)}%`;
  $("quota-foot").innerHTML = d.quota_exhaust_eta_min !== null && d.quota_exhaust_eta_min < 600
    ? `burning <b>${d.quota_burn_pct_per_hr}%/hr</b> · exhausts <b>${esc(d.quota_exhaust_eta_hhmm)}</b> (in ${d.quota_exhaust_eta_min} min) · ${Math.round(m.llm_requests_per_min)} req/min`
    : `burn ${d.quota_burn_pct_per_hr}%/hr · runway beyond the night · ${Math.round(m.llm_requests_per_min)} req/min`;
  $("edge-now").textContent = `${m.error_rate_5xx_pct.toFixed(1)}% 5xx`;
  $("edge-foot").innerHTML = `util <b>${Math.round(m.bandwidth_util_pct)}%</b> · ${Math.round(m.edge_requests_per_min ?? 0)} edge req/min · threshold 85%`;

  // featured incident: most recently updated non-quiet one
  const inc = st.incidents[0];
  $("incident-empty").style.display = inc ? "none" : "flex";
  $("incident-card").hidden = !inc;
  if (inc) {
    $("inc-id").textContent = inc.id;
    $("inc-class").textContent = inc.class.replace("_", " ");
    $("inc-kind").textContent = inc.kind;
    const stEl = $("inc-status");
    stEl.textContent = inc.status;
    stEl.className = "inc-status " + (inc.status === "RESOLVED" ? "good" : inc.status.startsWith("ESCALATED") || inc.status === "STOP_LOSS" ? "bad" : "busy");

    const pipeIdx = PIPE.indexOf(inc.status);
    $("pipeline").innerHTML = PIPE.map((p, i) => {
      const cls = pipeIdx === -1 ? (i <= PIPE.indexOf("REVIEWED") ? "done" : "") : i < pipeIdx ? "done" : i === pipeIdx ? "now" : "";
      return `<span class="pipe-step ${cls}">${p}</span>`;
    }).join("") + (pipeIdx === -1 ? `<span class="pipe-step now">${esc(inc.status)}</span>` : "");

    const dx = st.diagnoses[inc.diagnosis_id];
    $("dx-model").textContent = dx ? `${dx.provider}/${dx.model} · ${(dx.latency_ms / 1000).toFixed(1)}s` : "…";
    $("dx-body").innerHTML = dx
      ? `<b>${esc(dx.root_cause.category)}</b> @ ${esc(dx.root_cause.target_resource)} · conf ${dx.confidence}<br><span class="dim">${esc(dx.rationale)}</span>`
      : "thinking…";
    const rv = st.verdicts[inc.verdict_id];
    $("rv-model").textContent = rv ? `${rv.provider}/${rv.model} · ${(rv.latency_ms / 1000).toFixed(1)}s` : "…";
    $("rv-body").innerHTML = rv
      ? rv.objection
        ? `<span class="verdict-obj">OBJECTION: ${esc(rv.objection.alternative_cause)}</span><br><span class="dim">${esc(rv.objection.argument)}</span>`
        : `<span class="verdict-null">NO SUBSTANTIVE OBJECTION</span><br><span class="dim">${esc((rv.checks_performed || []).join(" · "))}</span>`
      : inc.status === "REVIEWING" ? "attacking the diagnosis…" : "waiting for diagnosis";

    // gates: latest row per gate for this incident
    const rows = {};
    for (const g of st.gate_checks) if (g.incident_id === inc.id) rows[g.gate] = g;
    $("gates").innerHTML = GATE_ORDER.map((n) => {
      const g = rows[n];
      const cls = g ? (g.pass ? "pass" : "fail") : "";
      return `<div class="gate ${cls}"><div class="g-num">${n}</div><div class="g-name">${GATE_LABELS[n]}</div>
        <div class="g-verdict">${g ? (g.pass ? "PASS" : "BLOCKED") : "·"}</div>
        <div class="g-detail">${g ? esc(g.detail) : "not evaluated yet"}</div></div>`;
    }).join("");
    const brake = rows[0];
    $("brake").hidden = !brake;
    if (brake) $("brake").textContent = `⛔ STOP-LOSS BRAKE — ${brake.detail}`;
    $("mitigations").hidden = !inc.mitigations_applied?.length;
    if (inc.mitigations_applied?.length) $("mitigations").textContent = `non-spending mitigations active: ${inc.mitigations_applied.join(" · ")}`;
  }

  // approvals
  const pending = st.approvals.filter((a) => a.status === "pending");
  $("approval-zone").innerHTML = pending.map((a) => `
    <div class="approval">
      <h3>APPROVAL REQUEST · ${esc(a.reasons_all.join(" + "))} ${a.severity === "wake" ? '<span class="sev">📟 WAKE</span>' : '<span style="float:right" class="dim">🌅 morning</span>'}</h3>
      <div class="ap-part"><div class="ap-label">1 · WHAT BROKE, WHAT IT COSTS</div><div class="ap-text">${esc(a.card.situation)}</div></div>
      <div class="ap-part"><div class="ap-label">2 · WHAT THE AGENT WANTS, WHAT STOPPED IT</div><div class="ap-text">${esc(a.card.proposal_and_blocker)}</div></div>
      <div class="ap-part"><div class="ap-label">3 · WHAT YOU ARE APPROVING, EXACTLY</div><div class="ap-text grant">${esc(a.card.exact_grant)}</div></div>
      ${a.checkout_url ? `<div class="ap-link">passkey on phone → ${esc(a.checkout_url)}</div>` : ""}
      ${a.requested ? `<div class="ap-actions">
        <button class="ap-approve" onclick="act('/api/approvals/${a.id}/approve', this)">PASSKEY · APPROVE $${a.requested.amount}</button>
        <button class="ap-reject" onclick="act('/api/approvals/${a.id}/reject', this)">reject</button>
      </div>` : `<div class="ap-actions"><button class="ap-reject" onclick="act('/api/approvals/${a.id}/approve', this)">acknowledge</button></div>`}
    </div>`).join("");

  // wake alarm flash
  const wakes = st.notifications.filter((n) => n.severity === "wake").length;
  if (wakes > lastWakeCount) {
    document.body.classList.remove("alarm");
    void document.body.offsetWidth;
    document.body.classList.add("alarm");
  }
  lastWakeCount = wakes;

  // envelopes
  $("envelopes").innerHTML = st.envelopes.map((e) => `
    <div class="env ${e.status === "armed" ? "" : "spent"}">
      <div class="e-vendor">${esc(e.vendor)}</div>
      <div class="e-cap">$${e.cap}</div>
      <div class="e-state">${e.status === "armed" ? "ARMED · single-use" : esc(e.status)}</div>
    </div>`).join("") || '<div class="dim">no envelopes armed</div>';

  // purchases
  const spend = st.purchases.reduce((s, p) => s + (p.result === "paid" ? p.amount : 0), 0);
  $("spend-total").textContent = spend ? `$${spend} tonight` : "";
  $("purchases").innerHTML = st.purchases.map((p) => `
    <div class="p-row"><span class="p-amt">$${p.amount}</span><span>${esc(p.name)} · ${esc(p.vendor)}</span>
      <span class="p-tag ${p.autonomous ? "auto" : "human"}">${p.autonomous ? "AUTO" : "HUMAN"}</span>
      <span class="p-when">${esc(p.at_virtual)}</span></div>`).join("") || '<div class="dim">none tonight</div>';

  // ticker + morning count
  const morning = st.notifications.filter((n) => n.severity === "morning").length;
  $("morning-count").textContent = morning ? `${morning} in the morning queue` : "";
  $("ticker").innerHTML = st.events.slice().reverse().map((e) => `
    <div class="tick-row k-${esc(e.kind)}"><span class="tick-time">${esc(e.at_virtual_hhmm)}</span><span class="tick-kind">${esc(e.kind)}</span><span class="tick-text">${esc(e.text)}</span></div>`).join("");

  // llm chip
  const anyDx = Object.values(st.diagnoses)[0];
  const anyRv = Object.values(st.verdicts)[0];
  $("llm-chip").textContent = anyDx ? `dx ${anyDx.model} · review ${anyRv ? anyRv.model : "…"}` : "llm standing by";
}

// ---------- actions ----------
window.act = async (path, btn) => {
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  try {
    const res = await fetch(path, { method: "POST" });
    const body = await res.json();
    if (body.checkout_url) console.log("checkout_url:", body.checkout_url);
  } catch (e) { console.error(e); }
};
$("mode-chip").addEventListener("click", () => {
  const paused = $("mode-chip").classList.contains("paused");
  act(paused ? "/api/resume" : "/api/pause");
});
document.querySelectorAll("#director button").forEach((b) =>
  b.addEventListener("click", () => act(`/api/act/${b.dataset.act}`)),
);

// ---------- SSE ----------
function connect() {
  const es = new EventSource("/api/events");
  es.addEventListener("state", (ev) => render(JSON.parse(ev.data)));
  es.onerror = () => { es.close(); setTimeout(connect, 1500); };
}
connect();
