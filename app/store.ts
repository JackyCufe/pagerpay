// Domain model (tech-design §3, LOCKED) + a JSON write-through store.
// Persistence choice (FREE): in-memory + debounced JSON snapshot — zero-ops,
// survives crashes via --resume, and the whole demo state stays inspectable
// as one file. GateCheck rows are first-class: the board renders THIS table.
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CardPayload, CauseCategory, EffectSpec, IncidentClass } from "../shared/types.js";

export type IncidentStatus =
  | "OPEN"
  | "DIAGNOSING"
  | "DIAGNOSED"
  | "REVIEWING"
  | "REVIEWED"
  | "AUTO_PURCHASING"
  | "WATCHING"
  | "RESOLVED"
  | "ESCALATED_UNCERTAIN"
  | "ESCALATED_UNBUYABLE"
  | "ESCALATED_OVER_CAP"
  | "ESCALATED_CONSUMED"
  | "ESCALATED_UNECONOMICAL"
  | "MITIGATED_WAITING"
  | "STOP_LOSS";

// The five designed reasons + two extensions (fields FREE to extend):
// UNECONOMICAL (gate-4 morning-queue entry) and PAUSED (advise-only mode).
export type EscalationReason = "UNCERTAIN" | "UNBUYABLE" | "OVER_CAP" | "CONSUMED" | "UNECONOMICAL" | "STOP_LOSS" | "PAUSED";

export interface Service {
  id: string;
  name: string;
  revenue_rate_per_hr: number;
}

export interface Incident {
  id: string;
  service_id: string;
  class: IncidentClass;
  kind: "predictive" | "reactive";
  status: IncidentStatus;
  opened_at_virtual: string;
  opened_at_real: number;
  signal_snapshot: Record<string, unknown>;
  recurrence_of?: string;
  diagnosis_id?: string;
  verdict_id?: string;
  chosen_remedy?: RemedyOption;
  remedy_alternatives?: RemedyOption[];
  purchases: string[];
  mitigations_applied: string[];
  approval_id?: string;
  human_rejected?: boolean;
  watch?: { until_real: number; purchase_id: string };
  resolution_note?: string;
  updated_at_real: number;
}

export interface Diagnosis {
  id: string;
  incident_id: string;
  root_cause: { category: CauseCategory; target_resource: string };
  confidence: number;
  rationale: string;
  alternatives_considered: Array<{ cause: string; why_rejected: string }>;
  provider: string;
  model: string;
  latency_ms: number;
}

export interface ReviewVerdict {
  id: string;
  incident_id: string;
  diagnosis_id: string;
  objection: { alternative_cause: CauseCategory; argument: string } | null;
  checks_performed: string[];
  provider: string;
  model: string;
  latency_ms: number;
}

export interface RemedyOption {
  vendor: string;
  vendor_name: string;
  sku: string;
  name: string;
  price: number;
  effect: EffectSpec;
  adequate: boolean;
  projection_note: string;
  payback_note?: string;
}

// The audit trail the judges ask for. gate 0 = the stop-loss behavior brake
// (not one of the four gates, but it lives in the same table for the board).
export interface GateCheck {
  id: string;
  incident_id: string;
  gate: 0 | 1 | 2 | 3 | 4;
  name: string;
  pass: boolean;
  detail: string;
  checked_at_virtual: string;
  checked_at_real: number;
}

// Envelope contingency (DECISIONS 2026-08-01 ~18:05): standing layer = one
// pre-minted single-use credential per vendor per cycle. Truth about the
// credential lives in Prava; this row is the bookkeeping shadow.
export interface Envelope {
  id: string;
  vendor: string;
  cap: number;
  status: "arming" | "armed" | "spent" | "expired" | "revoked";
  cycle: string; // ISO week, e.g. "2026-W31"
  minted_at: string;
  valid_until: string;
  mock: boolean;
  prava_session_id?: string;
  txn_ref_id?: string;
  credentials?: CardPayload;
  spent_at?: string;
  spent_purchase_id?: string;
}

export interface Purchase {
  id: string;
  incident_id: string;
  vendor: string;
  sku: string;
  name: string;
  amount: number;
  autonomous: boolean;
  envelope_id?: string;
  approval_id?: string;
  order_id?: string;
  prava_session_id?: string;
  txn_ref_id?: string;
  result: "paid" | "failed";
  settled: "APPROVED" | "SKIPPED_MOCK" | "PENDING";
  at_virtual: string;
  at_real: number;
}

export interface ApprovalCard {
  situation: string;
  proposal_and_blocker: string;
  exact_grant: string;
  full_diagnosis: string;
}

export interface ApprovalRequest {
  id: string;
  incident_id: string;
  reason: EscalationReason;
  reasons_all: EscalationReason[]; // act 3 carries two brakes on one card
  severity: "wake" | "morning";
  card: ApprovalCard;
  requested: { vendor: string; sku: string; name: string; amount: number } | null;
  status: "pending" | "approved" | "rejected" | "expired";
  created_at_virtual: string;
  created_at_real: number;
  resolved_at_real?: number;
  one_time_session_id?: string;
  checkout_url?: string;
  purchase_id?: string;
}

export interface Notification {
  id: string;
  channel: "console" | "telegram" | "morning_queue";
  severity: "wake" | "morning";
  title: string;
  body: string;
  incident_id?: string;
  approval_id?: string;
  at_virtual: string;
  sent_at_real: number;
}

export interface EventEntry {
  at_real: number;
  at_virtual_hhmm: string;
  kind: string;
  text: string;
}

export interface State {
  services: Service[];
  incidents: Record<string, Incident>;
  diagnoses: Record<string, Diagnosis>;
  verdicts: Record<string, ReviewVerdict>;
  gate_checks: GateCheck[];
  envelopes: Record<string, Envelope>;
  purchases: Record<string, Purchase>;
  approvals: Record<string, ApprovalRequest>;
  notifications: Notification[];
  events: EventEntry[];
  paused: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));
const DATA_FILE = join(here, "..", "data", "state.json");

export function freshState(): State {
  return {
    services: [{ id: "svc_api", name: "Nightjar API (solo-founder SaaS)", revenue_rate_per_hr: 180 }],
    incidents: {},
    diagnoses: {},
    verdicts: {},
    gate_checks: [],
    envelopes: {},
    purchases: {},
    approvals: {},
    notifications: [],
    events: [],
    paused: false,
  };
}

export class Store extends EventEmitter {
  state: State;
  private seq = 0;
  private saveTimer: NodeJS.Timeout | null = null;
  /** Set by main.ts so events can carry the virtual clock. */
  virtualHhmm: () => string = () => "--:--";

  constructor(resume: boolean) {
    super();
    let loaded: State | null = null;
    if (resume) {
      try {
        loaded = JSON.parse(readFileSync(DATA_FILE, "utf8")) as State;
        console.log(`store: resumed from ${DATA_FILE}`);
      } catch {
        console.log("store: no snapshot to resume — starting fresh");
      }
    }
    this.state = loaded ?? freshState();
  }

  newId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}${(++this.seq).toString(36)}`;
  }

  /** Record a narrated event (board ticker) and schedule persistence. */
  event(kind: string, text: string): void {
    const entry: EventEntry = { at_real: Date.now(), at_virtual_hhmm: this.virtualHhmm(), kind, text };
    this.state.events.push(entry);
    if (this.state.events.length > 800) this.state.events.shift();
    console.log(`[${entry.at_virtual_hhmm}] ${kind}: ${text}`);
    this.emit("event", entry);
    this.touch();
  }

  /** Persist (debounced) + notify SSE listeners that state changed. */
  touch(): void {
    this.emit("change");
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        mkdirSync(dirname(DATA_FILE), { recursive: true });
        writeFileSync(DATA_FILE, JSON.stringify(this.state));
      } catch (e) {
        console.error("store: persist failed", e);
      }
    }, 500);
  }

  incident(id: string): Incident {
    const it = this.state.incidents[id];
    if (!it) throw new Error(`incident ${id} not found`);
    return it;
  }

  setIncidentStatus(incident: Incident, status: IncidentStatus, note?: string): void {
    incident.status = status;
    incident.updated_at_real = Date.now();
    if (note) incident.resolution_note = note;
    this.event("incident", `${incident.id} → ${status}${note ? ` (${note})` : ""}`);
  }

  addGateCheck(incidentId: string, gate: GateCheck["gate"], name: string, pass: boolean, detail: string): GateCheck {
    const row: GateCheck = {
      id: this.newId("gc"),
      incident_id: incidentId,
      gate,
      name,
      pass,
      detail,
      checked_at_virtual: this.virtualHhmm(),
      checked_at_real: Date.now(),
    };
    this.state.gate_checks.push(row);
    this.event("gate", `${incidentId} gate${gate} ${name}: ${pass ? "PASS" : "FAIL"} — ${detail}`);
    return row;
  }

  /** Autonomous purchases across the recurrence chain — the stop-loss counter. */
  chainAutonomousPurchases(incident: Incident): Purchase[] {
    const chain: Incident[] = [];
    let cur: Incident | undefined = incident;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.recurrence_of ? this.state.incidents[cur.recurrence_of] : undefined;
    }
    return chain
      .flatMap((i) => i.purchases)
      .map((pid) => this.state.purchases[pid])
      .filter((p): p is Purchase => Boolean(p) && p.autonomous && p.result === "paid");
  }
}
