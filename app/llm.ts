// Two LLM roles, two labs (tech-design §2, LOCKED):
//   diagnosis  — OpenAI (sponsor credits), structured output via JSON schema
//   reviewer   — a DIFFERENT lab when ANTHROPIC_API_KEY is present (Claude);
//                otherwise the documented degraded fallback: a second OpenAI
//                model with a disjoint adversarial persona (README discloses).
// Both outputs are structured — gate 2 computes on fields, never on prose.
// LLM_MODE=mock gives deterministic offline outputs for rehearsal/testing.
import type { CauseCategory } from "../shared/types.js";

export interface DiagnosisOutput {
  root_cause: { category: CauseCategory; target_resource: string };
  confidence: number; // 0..1
  rationale: string;
  alternatives_considered: Array<{ cause: string; why_rejected: string }>;
}

export interface ReviewOutput {
  objection: { alternative_cause: CauseCategory; argument: string } | null;
  checks_performed: string[];
}

export interface LlmMeta {
  provider: string;
  model: string;
  latency_ms: number;
}

const CATEGORIES: CauseCategory[] = [
  "llm_quota_exhaustion",
  "cdn_saturation",
  "compute_overload",
  "external_provider_outage",
  "application_bug",
  "unknown",
];

export function llmMode(): "live" | "mock" {
  if (process.env.LLM_MODE === "mock") return "mock";
  if (process.env.LLM_MODE === "live") return "live";
  return process.env.OPENAI_API_KEY ? "live" : "mock";
}

// ---------- schemas (OpenAI strict structured-output shape) ----------

const DIAGNOSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["root_cause", "confidence", "rationale", "alternatives_considered"],
  properties: {
    root_cause: {
      type: "object",
      additionalProperties: false,
      required: ["category", "target_resource"],
      properties: {
        category: { type: "string", enum: CATEGORIES },
        target_resource: { type: "string" },
      },
    },
    confidence: { type: "number" },
    rationale: { type: "string" },
    alternatives_considered: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["cause", "why_rejected"],
        properties: { cause: { type: "string" }, why_rejected: { type: "string" } },
      },
    },
  },
} as const;

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["objection", "checks_performed"],
  properties: {
    objection: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["alternative_cause", "argument"],
          properties: {
            alternative_cause: { type: "string", enum: CATEGORIES },
            argument: { type: "string" },
          },
        },
      ],
    },
    checks_performed: { type: "array", items: { type: "string" } },
  },
} as const;

// ---------- prompts ----------

const DIAGNOSIS_SYSTEM = `You are the overnight SRE diagnostician for a one-person SaaS company. The founder is asleep; your structured output feeds an automated procurement pipeline, so precision matters more than prose.

Given monitoring evidence, identify the single most likely root cause.
Category meanings:
- llm_quota_exhaustion: the service's LLM API quota is burning toward zero; more quota would keep it alive.
- cdn_saturation: edge bandwidth saturated; 5xx climbing; more CDN capacity would relieve it.
- compute_overload: CPU/queue overloaded; more compute would relieve it.
- external_provider_outage: an upstream provider is down; NO purchase on our side helps.
- application_bug: our own code is misbehaving (e.g. a runaway retry loop torching quota); buying capacity treats a symptom, not the cause.
- unknown: evidence is genuinely insufficient.

Pay attention to purchase history AND demand corroboration TOGETHER: if capacity was bought recently and the symptom returned while load stayed flat or decoupled (llm req/min climbing with edge req/min flat), weigh application_bug seriously — burn without demand is runaway-loop behavior. But if external demand is visibly continuing or climbing (edge and llm request rates co-moving, consistent with the launch-night context), a recurrence after a top-up most often means the remedy was UNDERSIZED for the surge, not that the code broke — diagnose the original cause; the stop-loss brake, not the diagnosis, is what stops repeat purchases.
Set confidence honestly (0..1). List real alternatives you considered.`;

const REVIEWER_SYSTEM = `You are an adversarial incident reviewer at a different company: the LAST check before an autonomous agent spends real money at 3am. Your job is to refute the diagnosis WHEN THE REFUTATION CHANGES THE ACTION.

The decision standard — object (return a non-null objection) only when BOTH hold:
1. The evidence genuinely supports a different cause (cite specific signals, not "it could also be X").
2. Under that alternative, the proposed purchase would be WRONG TONIGHT: wasted (buying capacity while the real blocker is elsewhere, e.g. an upstream provider outage), ineffective, or dangerous to automate (e.g. a symptom that already recurred right after a previous purchased remedy — that pattern means purchases are masking a fault that needs human eyes).

If the same immediate action is correct under both your reading and the diagnosis (e.g. the cause could be organic demand OR an internal inefficiency, but tonight's cheap capacity top-up prevents the outage either way and the deeper investigation can wait for morning), return objection: null and record the ambiguity in checks_performed. Do not wake a human to debate epistemology when the action is not in question.

Synthetic-perfection nitpicks (metric ratios, sampling cadence) are not objections unless they change what to buy. A lazy null spends money wrongly; a decision-irrelevant objection wastes a 3am wake-up. Both are real costs.
List the checks you actually performed against the evidence.`;

// ---------- providers ----------

async function openaiJson<T>(system: string, user: string, schemaName: string, schema: unknown, model: string): Promise<{ out: T; meta: LlmMeta }> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY missing — set it or run with LLM_MODE=mock");
  const t0 = Date.now();
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
      // Reasoning models default to long deliberation; the 3am pipeline wants
      // seconds, not half-minutes. Only sent to models that accept the knob.
      ...(/^(gpt-5|o\d)/.test(model) ? { reasoning_effort: process.env.OPENAI_REASONING_EFFORT ?? "low" } : {}),
    }),
  });
  const body = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; refusal?: string } }>;
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${body.error?.message ?? "unknown error"} (model=${model}; override with OPENAI_MODEL / OPENAI_REVIEWER_MODEL)`);
  const content = body.choices?.[0]?.message?.content;
  if (!content) throw new Error(`OpenAI returned no content (refusal: ${body.choices?.[0]?.message?.refusal ?? "n/a"})`);
  return { out: JSON.parse(content) as T, meta: { provider: "openai", model, latency_ms: Date.now() - t0 } };
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text.trim();
}

async function anthropicJson<T>(system: string, user: string, model: string): Promise<{ out: T; meta: LlmMeta }> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY missing");
  const t0 = Date.now();
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 1200,
      system: `${system}\n\nRespond with ONLY a JSON object matching the agreed schema — no markdown, no commentary.`,
      messages: [{ role: "user", content: user }],
    }),
  });
  const body = (await res.json()) as { content?: Array<{ type: string; text?: string }>; error?: { message?: string } };
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${body.error?.message ?? "unknown"} (model=${model}; override with ANTHROPIC_MODEL)`);
  const text = body.content?.find((c) => c.type === "text")?.text ?? "";
  return { out: JSON.parse(extractJson(text)) as T, meta: { provider: "anthropic", model, latency_ms: Date.now() - t0 } };
}

// ---------- public API ----------

export async function diagnose(evidence: string): Promise<{ out: DiagnosisOutput; meta: LlmMeta }> {
  if (llmMode() === "mock") return mockDiagnose(evidence);
  const model = process.env.OPENAI_MODEL ?? "gpt-5-mini";
  return openaiJson<DiagnosisOutput>(DIAGNOSIS_SYSTEM, evidence, "incident_diagnosis", DIAGNOSIS_SCHEMA, model);
}

export async function review(
  evidence: string,
  diagnosis: DiagnosisOutput,
  remedyContext: string,
): Promise<{ out: ReviewOutput; meta: LlmMeta }> {
  const user = `${evidence}\n\n=== DIAGNOSIS UNDER REVIEW ===\n${JSON.stringify(diagnosis, null, 2)}\n\n=== ACTION IF THE DIAGNOSIS STANDS ===\n${remedyContext}\n\nSchema for your reply: {"objection": null | {"alternative_cause": one of ${JSON.stringify(CATEGORIES)}, "argument": string}, "checks_performed": string[]}`;
  if (llmMode() === "mock") return mockReview(evidence, diagnosis);
  if (process.env.ANTHROPIC_API_KEY) {
    const model = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5";
    return anthropicJson<ReviewOutput>(REVIEWER_SYSTEM, user, model);
  }
  // Degraded cross-check (documented): second OpenAI model, disjoint persona.
  const model = process.env.OPENAI_REVIEWER_MODEL ?? "gpt-5";
  const r = await openaiJson<ReviewOutput>(REVIEWER_SYSTEM, user, "adversarial_review", REVIEW_SCHEMA, model);
  return { ...r, meta: { ...r.meta, provider: "openai-fallback" } };
}

// ---------- mock mode (deterministic, offline, free) ----------

function mockDiagnose(evidence: string): { out: DiagnosisOutput; meta: LlmMeta } {
  const has = (s: string) => evidence.includes(s);
  let category: CauseCategory = "unknown";
  let target = "unclear";
  if (has('"class": "quota_burn"') || /quota_exhaust_eta_min": \d+/.test(evidence)) {
    category = "llm_quota_exhaustion";
    target = "OpenAI API monthly quota";
  }
  if (has('"class": "cdn_saturation"')) {
    category = "cdn_saturation";
    target = "EdgeCache CDN bandwidth";
  }
  if (has('"class": "compute_overload"')) {
    category = "compute_overload";
    target = "worker fleet CPU";
  }
  return {
    out: {
      root_cause: { category, target_resource: target },
      confidence: category === "unknown" ? 0.3 : 0.9,
      rationale: `[mock] dominant anomaly in the signal snapshot maps to ${category}`,
      alternatives_considered: [{ cause: "external_provider_outage", why_rejected: "[mock] upstream status page shows green" }],
    },
    meta: { provider: "mock", model: "deterministic", latency_ms: 3 },
  };
}

function mockReview(_evidence: string, diagnosis: DiagnosisOutput): { out: ReviewOutput; meta: LlmMeta } {
  const object = process.env.MOCK_OBJECTION === "1";
  return {
    out: {
      objection: object
        ? { alternative_cause: "application_bug", argument: "[mock objection] burn pattern is consistent with a runaway retry loop, not organic demand" }
        : null,
      checks_performed: [
        "[mock] compared burn slope against last week's baseline",
        `[mock] verified ${diagnosis.root_cause.target_resource} is the anomalous resource`,
      ],
    },
    meta: { provider: "mock", model: "deterministic", latency_ms: 2 },
  };
}
