// Signal engine — "poison/antidote" symmetry (tech-design §4).
// Faults are injected as signal scripts (poison); purchased SKUs carry
// EffectSpecs (antidote) that bend the same curves back. The engine is pure
// simulation physics: no store, no HTTP, no Prava — the app process drives it.
//
// Clock model: a virtual night. SIM_SPEED=60 means 1 real second = 1 virtual
// minute, so "quota exhausts in ~2h" plays out in ~2 minutes of demo time.
// EffectSpec.applies_after_s is REAL seconds (provisioning drama should be
// watchable on the board, not compressed away).
import type { EffectSpec, IncidentClass } from "../shared/types.js";

export interface FaultParams {
  burn_pct_per_hr?: number; // quota_burn: how fast quota drains
  surge_util?: number; // cdn_saturation: bandwidth util points added at plateau
  surge_cpu?: number; // compute_overload: cpu points added at plateau
  tau_min?: number; // rise time constant (virtual minutes)
  duration_min?: number; // optional: fault decays after this age
}

export interface ActiveFault {
  id: string;
  class: IncidentClass;
  params: FaultParams;
  started_virtual: number; // virtual ms
}

interface PendingEffect {
  effect: EffectSpec;
  source: string; // e.g. "purchase ord_… (Surge Pack)" | "mitigation rate_limit"
  applies_at_real: number;
}

export interface ActScript {
  name: string;
  title: string;
  set_clock?: string; // "HH:MM" virtual
  metric_presets?: Record<string, number>;
  faults: Array<{ class: IncidentClass; params: FaultParams; at_offset_min?: number }>;
  notes?: string;
}

export interface SimSnapshot {
  virtual_iso: string;
  virtual_hhmm: string;
  minutes_until_morning: number;
  metrics: Record<string, number>;
  derived: {
    quota_burn_pct_per_hr: number;
    quota_exhaust_eta_min: number | null;
    quota_exhaust_eta_hhmm: string | null;
    // Observed slopes (pt per virtual minute over ~5 virtual min of history) —
    // the agent's honest way to see that a surge is still growing, without
    // peeking at fault-script internals.
    bandwidth_util_slope: number;
    cpu_util_slope: number;
  };
  active_faults: Array<{ id: string; class: IncidentClass; age_min: number; params: FaultParams }>;
  pending_effects: number;
}

const BASELINE = {
  quota_remaining_pct: 62,
  error_rate_5xx_pct: 0.2,
  bandwidth_util_pct: 42,
  cpu_util_pct: 35,
  queue_depth: 3,
  llm_requests_per_min: 14,
  edge_requests_per_min: 900,
};

const MORNING_HH = 7; // the human wakes at 07:00 virtual

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class SimEngine {
  readonly speed: number; // virtual ms per real ms
  private virtualNow: number;
  private metrics: Record<string, number> = { ...BASELINE };
  private baseline = { ...BASELINE };
  // Persistent capacity offsets from effects (bought headroom stays bought).
  private offsets: Record<string, number> = {};
  private faults: ActiveFault[] = [];
  private pending: PendingEffect[] = [];
  private faultSeq = 0;
  /** Ring of samples for LLM evidence + UI curves. */
  readonly history: Array<{ virtual_iso: string; virtual_hhmm: string; metrics: Record<string, number> }> = [];
  /** Engine-level narration hook (fault started, effect landed, quota exhausted). */
  onEvent: (text: string) => void = () => {};

  constructor(opts?: { speed?: number; start_clock?: string }) {
    this.speed = opts?.speed ?? Number(process.env.SIM_SPEED ?? 60);
    this.virtualNow = this.clockToVirtual(opts?.start_clock ?? "01:50");
  }

  // The demo night is a fixed virtual date; only the time-of-day matters.
  private clockToVirtual(hhmm: string): number {
    const [hh, mm] = hhmm.split(":").map(Number);
    return Date.UTC(2026, 7, 2, hh, mm, 0);
  }

  setClock(hhmm: string): void {
    this.virtualNow = this.clockToVirtual(hhmm);
  }

  virtualDate(): Date {
    return new Date(this.virtualNow);
  }

  hhmm(ms = this.virtualNow): string {
    const d = new Date(ms);
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  }

  minutesUntilMorning(): number {
    const d = new Date(this.virtualNow);
    let morning = Date.UTC(2026, 7, d.getUTCDate(), MORNING_HH, 0, 0);
    if (morning <= this.virtualNow) morning += 24 * 3600_000;
    return (morning - this.virtualNow) / 60_000;
  }

  loadAct(script: ActScript): void {
    if (script.set_clock) this.setClock(script.set_clock);
    for (const [k, v] of Object.entries(script.metric_presets ?? {})) this.metrics[k] = v;
    // Scene cut: drop the pre-cut samples. Presets + clock jumps are stage
    // directions, and mixing them into one continuous history hands the
    // adversarial reviewer impossible physics (a quota counter that jumps UP
    // mid-window was correctly flagged as a metering artifact in live review).
    // Capacity offsets and in-flight effects reset with the scene too —
    // otherwise a prior act's purchased headroom skews this act's baseline.
    this.history.length = 0;
    this.offsets = {};
    this.pending = [];
    for (const f of script.faults) {
      // at_offset_min > 0 would need a scheduler; all current acts inject at 0.
      this.injectFault(f.class, f.params);
    }
    this.onEvent(`act loaded: ${script.title} (clock ${this.hhmm()})`);
  }

  injectFault(cls: IncidentClass, params: FaultParams): ActiveFault {
    const fault: ActiveFault = {
      id: `flt_${++this.faultSeq}`,
      class: cls,
      params,
      started_virtual: this.virtualNow,
    };
    this.faults.push(fault);
    this.onEvent(`fault injected: ${cls} ${JSON.stringify(params)}`);
    return fault;
  }

  clearFaults(cls?: IncidentClass): void {
    this.faults = cls ? this.faults.filter((f) => f.class !== cls) : [];
  }

  /** Schedule an antidote. Source string is used for narration when it lands. */
  applyEffect(effect: EffectSpec, source: string): void {
    this.pending.push({ effect, source, applies_at_real: Date.now() + effect.applies_after_s * 1000 });
    this.onEvent(`effect provisioning (${effect.applies_after_s}s): ${effect.metric} ${effect.delta > 0 ? "+" : ""}${effect.delta} — ${source}`);
  }

  private faultAgeMin(f: ActiveFault): number {
    return (this.virtualNow - f.started_virtual) / 60_000;
  }

  /** Rise-and-optional-decay envelope for surge-type faults. */
  private surgeFactor(f: ActiveFault): number {
    const age = this.faultAgeMin(f);
    const tau = f.params.tau_min ?? 8;
    const rise = 1 - Math.exp(-age / tau);
    if (f.params.duration_min && age > f.params.duration_min) {
      return rise * Math.exp(-(age - f.params.duration_min) / tau);
    }
    return rise;
  }

  // Idle services still consume quota — a perfectly flat line pre-fault is a
  // simulation tell (a live adversarial reviewer caught exactly that).
  private static BASELINE_QUOTA_BURN = 1.5; // %/hr organic background usage

  quotaBurnRate(): number {
    // Faults ramp in (same envelope as CDN surges): organic demand grows on a
    // curve — an instantaneous step reads as a deploy/bug to a sharp reviewer.
    return (
      SimEngine.BASELINE_QUOTA_BURN +
      this.faults
        .filter((f) => f.class === "quota_burn")
        .reduce((sum, f) => sum + (f.params.burn_pct_per_hr ?? 0) * this.surgeFactor(f), 0)
    );
  }

  /** Advance the simulation by realDtMs of wall-clock time. */
  step(realDtMs: number): void {
    const dtMin = (realDtMs * this.speed) / 60_000;
    this.virtualNow += realDtMs * this.speed;

    // Land due effects (real-clock provisioning).
    const nowReal = Date.now();
    const due = this.pending.filter((p) => p.applies_at_real <= nowReal);
    this.pending = this.pending.filter((p) => p.applies_at_real > nowReal);
    for (const p of due) {
      if (p.effect.metric === "quota_remaining_pct") {
        this.metrics.quota_remaining_pct = clamp(this.metrics.quota_remaining_pct + p.effect.delta, 0, 500);
      } else {
        this.offsets[p.effect.metric] = (this.offsets[p.effect.metric] ?? 0) + p.effect.delta;
      }
      this.onEvent(`effect LANDED: ${p.effect.metric} ${p.effect.delta > 0 ? "+" : ""}${p.effect.delta} — ${p.source}`);
    }

    // Quota physics: integrate burn with organic jitter — request traffic is
    // bursty, so the per-tick rate wanders ±40% around the mean (the mean is
    // what monitoring smooths to; derived ETA uses the mean deliberately).
    // The SAME jitter draw drives the request-rate metric, so quota burn is
    // corroborated by a co-moving load signal (a live adversarial reviewer
    // flagged uncorroborated burn as a likely metering artifact — fair point).
    const burn = this.quotaBurnRate();
    if (burn > 0) {
      const jitter = 0.6 + Math.random() * 0.8;
      const before = this.metrics.quota_remaining_pct;
      this.metrics.quota_remaining_pct = clamp(before - (burn * jitter * dtMin) / 60, 0, 500);
      this.metrics.llm_requests_per_min = clamp(
        this.baseline.llm_requests_per_min * (burn / SimEngine.BASELINE_QUOTA_BURN) * jitter,
        1,
        10000,
      );
      if (before > 0 && this.metrics.quota_remaining_pct === 0) this.onEvent("QUOTA EXHAUSTED — LLM API calls now failing");
    }

    // Bandwidth util: baseline + surge contributions + bought headroom.
    const surge = this.faults
      .filter((f) => f.class === "cdn_saturation")
      .reduce((sum, f) => sum + (f.params.surge_util ?? 0) * this.surgeFactor(f), 0);
    // LLM traffic is real bytes on the wire (prompts + completions upstream).
    const llmBandwidth = (this.metrics.llm_requests_per_min ?? 0) * 0.018;
    this.metrics.bandwidth_util_pct = clamp(
      this.baseline.bandwidth_util_pct + surge + llmBandwidth + (this.offsets.bandwidth_util_pct ?? 0) + (Math.random() - 0.5) * 1.6,
      3,
      100,
    );

    // Edge request volume co-moves with edge utilization (viral traffic is the
    // driver of both) — the corroborating signal for a genuine demand surge.
    const util = this.metrics.bandwidth_util_pct;
    this.metrics.edge_requests_per_min = clamp(
      this.baseline.edge_requests_per_min * (util / this.baseline.bandwidth_util_pct) * (0.9 + Math.random() * 0.2),
      50,
      50000,
    );

    // 5xx is served BY the edge once its bandwidth allotment saturates —
    // tightly coupled to utilization (short lag), origin never sees the drop.
    const errTarget = util >= 85 ? clamp(2 + (util - 85) * 1.0, 2, 15) : this.baseline.error_rate_5xx_pct;
    const errAlpha = 1 - Math.exp(-dtMin / 1.5);
    this.metrics.error_rate_5xx_pct = clamp(
      this.metrics.error_rate_5xx_pct + (errTarget - this.metrics.error_rate_5xx_pct) * errAlpha + (Math.random() - 0.5) * 0.06,
      0,
      100,
    );

    // Compute class (3rd act class, minimal physics — built cheap, used if idle time appears).
    const cpuSurge = this.faults
      .filter((f) => f.class === "compute_overload")
      .reduce((sum, f) => sum + (f.params.surge_cpu ?? 0) * this.surgeFactor(f), 0);
    // LLM-heavy load leaks a little into the worker tier (thin proxy, but not zero).
    const llmLoadBleed = Math.min(12, (this.metrics.llm_requests_per_min ?? 0) / 30);
    this.metrics.cpu_util_pct = clamp(
      this.baseline.cpu_util_pct + cpuSurge + llmLoadBleed + (this.offsets.cpu_util_pct ?? 0) + (Math.random() - 0.5) * 2.4,
      2,
      100,
    );
    // Async LLM jobs sit in the queue while in flight — depth tracks load.
    const qTarget =
      this.metrics.cpu_util_pct >= 90
        ? this.metrics.queue_depth + 4 * dtMin
        : this.baseline.queue_depth + (this.metrics.llm_requests_per_min ?? 0) / 40 + (Math.random() - 0.5) * 1.6;
    this.metrics.queue_depth = clamp(this.metrics.queue_depth + (qTarget - this.metrics.queue_depth) * (1 - Math.exp(-dtMin / 2)), 0, 500);

    this.history.push({ virtual_iso: new Date(this.virtualNow).toISOString(), virtual_hhmm: this.hhmm(), metrics: { ...this.metrics } });
    if (this.history.length > 600) this.history.shift();
  }

  /** Slope of a metric in pt per virtual minute over the last `windowMin`. */
  private slope(metric: string, windowMin = 5): number {
    if (this.history.length < 2) return 0;
    const nowMs = this.virtualNow;
    const windowStart = nowMs - windowMin * 60_000;
    const inWindow = this.history.filter((h) => new Date(h.virtual_iso).getTime() >= windowStart);
    const first = inWindow[0] ?? this.history[this.history.length - 2];
    const last = this.history[this.history.length - 1];
    const dtMin = (new Date(last.virtual_iso).getTime() - new Date(first.virtual_iso).getTime()) / 60_000;
    if (dtMin <= 0) return 0;
    return ((last.metrics[metric] ?? 0) - (first.metrics[metric] ?? 0)) / dtMin;
  }

  snapshot(): SimSnapshot {
    const burn = this.quotaBurnRate();
    const etaMin = burn > 0 && this.metrics.quota_remaining_pct > 0 ? (this.metrics.quota_remaining_pct / burn) * 60 : null;
    const round = (v: number) => Math.round(v * 100) / 100;
    return {
      virtual_iso: new Date(this.virtualNow).toISOString(),
      virtual_hhmm: this.hhmm(),
      minutes_until_morning: Math.round(this.minutesUntilMorning()),
      metrics: Object.fromEntries(Object.entries(this.metrics).map(([k, v]) => [k, round(v)])),
      derived: {
        quota_burn_pct_per_hr: round(burn),
        quota_exhaust_eta_min: etaMin === null ? null : Math.round(etaMin),
        quota_exhaust_eta_hhmm: etaMin === null ? null : this.hhmm(this.virtualNow + etaMin * 60_000),
        bandwidth_util_slope: round(this.slope("bandwidth_util_pct")),
        cpu_util_slope: round(this.slope("cpu_util_pct")),
      },
      active_faults: this.faults.map((f) => ({ id: f.id, class: f.class, age_min: Math.round(this.faultAgeMin(f)), params: f.params })),
      pending_effects: this.pending.length,
    };
  }
}
