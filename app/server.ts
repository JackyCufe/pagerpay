// HTTP API + SSE for the board UI (UI itself lands tomorrow AM; the API is
// shaped now so the frontend only reads /api/state and listens to /api/events).
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, json, sse } from "../shared/http.js";
import type { ActScript, SimEngine } from "../sim/engine.js";
import type { AgentLoop } from "./loop.js";
import type { Store } from "./store.js";

const here = dirname(fileURLToPath(import.meta.url));

export function buildServer(store: Store, engine: SimEngine, loop: AgentLoop): Server {
  const acts = new Map<string, ActScript>();
  for (const f of readdirSync(join(here, "..", "sim", "acts"))) {
    if (!f.endsWith(".json")) continue;
    const script = JSON.parse(readFileSync(join(here, "..", "sim", "acts", f), "utf8")) as ActScript;
    acts.set(script.name, script);
  }

  const app = new Server();

  const fullState = () => ({
    sim: engine.snapshot(),
    history: engine.history.slice(-240),
    paused: store.state.paused,
    services: store.state.services,
    incidents: Object.values(store.state.incidents).sort((a, b) => b.opened_at_real - a.opened_at_real),
    diagnoses: store.state.diagnoses,
    verdicts: store.state.verdicts,
    gate_checks: store.state.gate_checks.slice(-80),
    envelopes: Object.values(store.state.envelopes),
    purchases: Object.values(store.state.purchases).sort((a, b) => b.at_real - a.at_real),
    approvals: Object.values(store.state.approvals).sort((a, b) => b.created_at_real - a.created_at_real),
    notifications: store.state.notifications.slice(-40),
    events: store.state.events.slice(-120),
    acts: [...acts.values()].map((a) => ({ name: a.name, title: a.title })),
  });

  app.get("/api/state", ({ res }) => json(res, 200, fullState()));

  app.get("/api/events", ({ res }) => {
    const stream = sse(res);
    stream.send("state", fullState());
    const onTick = () => stream.send("state", fullState());
    const onEvent = (entry: unknown) => stream.send("log", entry);
    store.on("tick", onTick);
    store.on("event", onEvent);
    res.on("close", () => {
      store.off("tick", onTick);
      store.off("event", onEvent);
      stream.close();
    });
  });

  app.post("/api/act/:name", ({ res, params }) => {
    const script = acts.get(params.name);
    if (!script) return json(res, 404, { error: { code: "ACT_NOT_FOUND", message: params.name } });
    // Each act is a scene: clear leftover faults so scripted numbers hold, but
    // keep all incident/purchase/envelope history — that history IS the plot.
    engine.clearFaults();
    engine.loadAct(script);
    store.event("director", `▶ ${script.title}`);
    json(res, 200, { ok: true, title: script.title, sim: engine.snapshot() });
  });

  app.post("/api/inject", ({ res, body }) => {
    const b = body as { class?: "quota_burn" | "cdn_saturation" | "compute_overload"; params?: Record<string, number> };
    if (!b.class) return json(res, 400, { error: { code: "MISSING_CLASS", message: "class required" } });
    const fault = engine.injectFault(b.class, b.params ?? {});
    json(res, 200, { ok: true, fault });
  });

  app.post("/api/approvals/:id/approve", async ({ res, params }) => {
    try {
      const result = await loop.approve(params.id);
      json(res, 200, { ok: true, ...result });
    } catch (e) {
      json(res, 400, { error: { code: "APPROVE_FAILED", message: e instanceof Error ? e.message : String(e) } });
    }
  });

  app.post("/api/approvals/:id/reject", ({ res, params }) => {
    try {
      loop.reject(params.id);
      json(res, 200, { ok: true });
    } catch (e) {
      json(res, 400, { error: { code: "REJECT_FAILED", message: e instanceof Error ? e.message : String(e) } });
    }
  });

  // Arm a live envelope (Setup scene / weekly re-arm). Costs 1 test-card txn.
  app.post("/api/envelopes/arm", async ({ res, body }) => {
    const b = body as { vendor?: string; cap?: number };
    const vendor = b.vendor as "tokenup" | "edgecache" | "cloudburst" | undefined;
    if (!vendor || !["tokenup", "edgecache", "cloudburst"].includes(vendor))
      return json(res, 400, { error: { code: "BAD_VENDOR", message: "vendor must be tokenup|edgecache|cloudburst" } });
    try {
      const { armLiveEnvelope } = await import("./envelopes.js");
      const out = await armLiveEnvelope(store, vendor, b.cap);
      json(res, 200, { ok: true, envelope_id: out.envelope.id, checkout_url: out.checkout_url });
    } catch (e) {
      json(res, 400, { error: { code: "ARM_FAILED", message: e instanceof Error ? e.message : String(e) } });
    }
  });

  app.post("/api/pause", ({ res }) => {
    store.state.paused = true;
    store.event("mode", "PAUSED — agent drops to advise-only; nothing is bought without the human");
    json(res, 200, { ok: true, paused: true });
  });

  app.post("/api/resume", ({ res }) => {
    store.state.paused = false;
    store.event("mode", "RESUMED — autonomous purchasing re-enabled inside the envelopes");
    json(res, 200, { ok: true, paused: false });
  });

  app.get("/api/morning", ({ res }) => {
    json(res, 200, {
      queue: store.state.notifications.filter((n) => n.severity === "morning"),
      pending_approvals: Object.values(store.state.approvals).filter((a) => a.status === "pending"),
      purchases: Object.values(store.state.purchases),
      envelopes: Object.values(store.state.envelopes),
    });
  });

  app.static(join(here, "web"));
  return app;
}
