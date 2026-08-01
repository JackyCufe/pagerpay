// Process A — the product. Boot order: catalogs (vendors must be up) → store →
// engine → envelopes → agent loop → HTTP/SSE. `--resume` reloads data/state.json;
// default is a fresh night (rehearsals want clean starts).
import { SimEngine } from "../sim/engine.js";
import { mockEnvelopesEnabled, seedMockEnvelopes } from "./envelopes.js";
import { llmMode } from "./llm.js";
import { AgentLoop } from "./loop.js";
import { loadCatalogs } from "./remedy.js";
import { buildServer } from "./server.js";
import { Store } from "./store.js";

const PORT = Number(process.env.APP_PORT ?? 4000);
const TICK_MS = Number(process.env.TICK_MS ?? 2000);

const store = new Store(process.argv.includes("--resume"));
const engine = new SimEngine();
store.virtualHhmm = () => engine.hhmm();
engine.onEvent = (text) => store.event("sim", text);

await loadCatalogs();
if (mockEnvelopesEnabled()) seedMockEnvelopes(store);
else store.event("envelope", "LIVE_ENVELOPES=1 — arm real envelopes with `npm run arm` before running acts");

const loop = new AgentLoop(store, engine);
const server = buildServer(store, engine, loop);
await server.listen(PORT);

store.event(
  "boot",
  `PagerPay app up on :${PORT} — llm=${llmMode()}${llmMode() === "live" ? ` (${process.env.OPENAI_MODEL ?? "gpt-5-mini"} + reviewer ${process.env.ANTHROPIC_API_KEY ? (process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5") : (process.env.OPENAI_REVIEWER_MODEL ?? "gpt-5") + " [openai-fallback]"})` : ""}, envelopes=${mockEnvelopesEnabled() ? "mock" : "LIVE"}, sim ${engine.speed}x, tick ${TICK_MS}ms`,
);

setInterval(() => loop.tick(), TICK_MS);
