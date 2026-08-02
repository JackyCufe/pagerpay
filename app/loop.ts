// The agent loop — tech-design §5, LOCKED as a state machine.
// tick: signals → detectors → per-incident pipeline:
//   diagnose (LLM-1) → adversarial review (LLM-2) → gate2 → gate3 → gate4 →
//   stop-loss brake → gate1 (envelope) → purchase → WATCHING → RESOLVED | STOP_LOSS
// Any failure escalates with the blocking reason printed on the card.
import type { CheckoutResponse, IncidentClass } from "../shared/types.js";
import type { SimEngine, SimSnapshot } from "../sim/engine.js";
import { composeAftermathCard, composeApprovalCard } from "./cards.js";
import {
  checkEnvelope,
  mintLiveCredential,
  mockEnvelopesEnabled,
  settleLive,
  spendEnvelope,
} from "./envelopes.js";
import { diagnose, review } from "./llm.js";
import { notify } from "./notify.js";
import { bleedPerHr, selectRemedy, vendorsBase, waitingCostUntilMorning } from "./remedy.js";
import type {
  ApprovalRequest,
  EscalationReason,
  Incident,
  Purchase,
  RemedyOption,
  Store,
} from "./store.js";

const WAKE_BLEED_PER_HR = 50; // $/hr at/above which we ring the phone
const WAKE_QUOTA_ETA_MIN = 120; // or quota dies within 2h
const RECURRENCE_LOOKBACK_HR = 6;

interface Failure {
  reason: EscalationReason;
  detail: string;
}

export class AgentLoop {
  private cdnStreak = 0;
  private cpuStreak = 0;
  private inFlight = new Set<string>(); // incidents with an async stage running
  private lastTick = Date.now();

  constructor(
    private store: Store,
    private engine: SimEngine,
  ) {}

  tick(): void {
    const now = Date.now();
    const dt = now - this.lastTick;
    this.lastTick = now;
    this.engine.step(dt);
    const snap = this.engine.snapshot();
    this.detect(snap);
    for (const incident of Object.values(this.store.state.incidents)) {
      this.advance(incident, snap).catch((e) => {
        this.store.event("error", `${incident.id} pipeline error: ${e instanceof Error ? e.message : String(e)}`);
        this.inFlight.delete(incident.id);
      });
    }
    this.store.emit("tick", snap);
  }

  // ---------- detectors ----------

  private hasUnresolved(cls: IncidentClass): boolean {
    return Object.values(this.store.state.incidents).some((i) => i.class === cls && i.status !== "RESOLVED");
  }

  private findRecurrence(cls: IncidentClass, snap: SimSnapshot): Incident | undefined {
    const nowV = new Date(snap.virtual_iso).getTime();
    return Object.values(this.store.state.incidents)
      .filter((i) => i.class === cls && i.status === "RESOLVED")
      .filter((i) => {
        const diffHr = (nowV - new Date(i.opened_at_virtual).getTime()) / 3600_000;
        return diffHr >= 0 && diffHr < RECURRENCE_LOOKBACK_HR;
      })
      .sort((a, b) => b.opened_at_real - a.opened_at_real)[0];
  }

  private openIncident(cls: IncidentClass, kind: "predictive" | "reactive", snap: SimSnapshot, headline: string): void {
    const recurrence = this.findRecurrence(cls, snap);
    const incident: Incident = {
      id: this.store.newId("inc"),
      service_id: this.store.state.services[0].id,
      class: cls,
      kind,
      status: "OPEN",
      opened_at_virtual: snap.virtual_iso,
      opened_at_real: Date.now(),
      signal_snapshot: snap as unknown as Record<string, unknown>,
      recurrence_of: recurrence?.id,
      purchases: [],
      mitigations_applied: [],
      updated_at_real: Date.now(),
    };
    this.store.state.incidents[incident.id] = incident;
    this.store.event(
      "alert",
      `${kind.toUpperCase()} alert at ${snap.virtual_hhmm} — ${headline}${recurrence ? ` (recurrence of ${recurrence.id})` : ""} → ${incident.id}`,
    );
    this.store.touch();
  }

  private detect(snap: SimSnapshot): void {
    const eta = snap.derived.quota_exhaust_eta_min;
    if (eta !== null && eta < 180 && !this.hasUnresolved("quota_burn")) {
      this.openIncident(
        "quota_burn",
        "predictive",
        snap,
        `LLM quota ${snap.metrics.quota_remaining_pct}% burning at ${snap.derived.quota_burn_pct_per_hr}%/hr — exhausts ~${snap.derived.quota_exhaust_eta_hhmm} (in ${eta} min)`,
      );
    }
    this.cdnStreak = snap.metrics.error_rate_5xx_pct > 2 ? this.cdnStreak + 1 : 0;
    if (this.cdnStreak >= 3 && !this.hasUnresolved("cdn_saturation")) {
      this.openIncident(
        "cdn_saturation",
        "reactive",
        snap,
        `5xx at ${snap.metrics.error_rate_5xx_pct.toFixed(1)}% with CDN util ${snap.metrics.bandwidth_util_pct.toFixed(0)}%`,
      );
    }
    this.cpuStreak = snap.metrics.cpu_util_pct > 90 ? this.cpuStreak + 1 : 0;
    if (this.cpuStreak >= 3 && !this.hasUnresolved("compute_overload")) {
      this.openIncident("compute_overload", "reactive", snap, `CPU ${snap.metrics.cpu_util_pct.toFixed(0)}% with queue ${snap.metrics.queue_depth.toFixed(0)}`);
    }
  }

  // ---------- pipeline ----------

  private buildEvidence(incident: Incident, snap: SimSnapshot): string {
    const svc = this.store.state.services[0];
    const hist = this.engine.history.filter((_, idx, arr) => idx % Math.max(1, Math.floor(arr.length / 12)) === 0).slice(-12);
    const recentIncidents = Object.values(this.store.state.incidents)
      .filter((i) => i.id !== incident.id)
      .slice(-4)
      .map((i) => {
        const d = i.diagnosis_id ? this.store.state.diagnoses[i.diagnosis_id] : null;
        return `${i.opened_at_virtual.slice(11, 16)} ${i.class} → ${i.status}${d ? ` (diagnosed ${d.root_cause.category})` : ""}`;
      });
    const recentPurchases = Object.values(this.store.state.purchases)
      .slice(-4)
      .map((p) => `${p.at_virtual} bought ${p.name} ($${p.amount}) from ${p.vendor} for ${p.incident_id}${p.autonomous ? " [autonomous]" : ""}`);
    return [
      `=== SERVICE ===`,
      `${svc.name} — revenue ≈ $${svc.revenue_rate_per_hr}/hr. Solo founder, asleep until 07:00.`,
      `Topology: AI-writing API product behind a SINGLE edge/CDN proxy (EdgeCache fronts EVERYTHING: API responses, app pages, and static assets — like a Cloudflare setup). The origin web tier is a thin async proxy; LLM API calls are the hot path and dominant cost. Key failure mode: when the edge bandwidth allotment saturates, the EDGE itself serves 5xx and requests never reach origin — so origin CPU/queue stay calm during an edge outage. error_rate_5xx_pct is measured at the edge (what users see); edge_requests_per_min counts all edge traffic.`,
      `Context pinned by the founder: launched on Product Hunt this week — overnight usage surges from US-timezone signups are expected and legitimate.`,
      `=== ALERT ===`,
      `${incident.kind} alert, class hint from monitoring: { "class": "${incident.class}" }, opened ${incident.opened_at_virtual}`,
      incident.recurrence_of ? `NOTE: monitoring links this to earlier incident ${incident.recurrence_of} (same class, resolved, recurred within ${RECURRENCE_LOOKBACK_HR}h).` : "",
      `=== CURRENT SIGNALS ===`,
      // Redacted view: the LLMs see what monitoring sees — never the fault
      // scripts or pending effects (that would be an oracle leak).
      JSON.stringify(
        {
          virtual_time: snap.virtual_hhmm,
          minutes_until_morning: snap.minutes_until_morning,
          metrics: snap.metrics,
          derived: snap.derived,
        },
        null,
        1,
      ),
      `=== RECENT SAMPLES (oldest→newest) ===`,
      hist.map((h) => `${h.virtual_hhmm} ${JSON.stringify(h.metrics)}`).join("\n"),
      `=== TONIGHT'S HISTORY ===`,
      recentIncidents.length ? recentIncidents.join("\n") : "(no earlier incidents)",
      recentPurchases.length ? recentPurchases.join("\n") : "(no purchases tonight)",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private async advance(incident: Incident, snap: SimSnapshot): Promise<void> {
    if (this.inFlight.has(incident.id)) return;

    if (incident.status === "OPEN") {
      this.inFlight.add(incident.id);
      this.store.setIncidentStatus(incident, "DIAGNOSING");
      const evidence = this.buildEvidence(incident, snap);
      const { out, meta } = await diagnose(evidence);
      const d = {
        id: this.store.newId("dx"),
        incident_id: incident.id,
        ...out,
        ...meta,
      };
      this.store.state.diagnoses[d.id] = d;
      incident.diagnosis_id = d.id;
      this.store.setIncidentStatus(incident, "DIAGNOSED", `${out.root_cause.category} @ ${out.root_cause.target_resource} (conf ${out.confidence})`);
      this.inFlight.delete(incident.id);
      return;
    }

    if (incident.status === "DIAGNOSED") {
      this.inFlight.add(incident.id);
      this.store.setIncidentStatus(incident, "REVIEWING");
      const diagnosisRow = this.store.state.diagnoses[incident.diagnosis_id!];
      const evidence = this.buildEvidence(incident, snap);
      // The reviewer judges decision-relevance, so it must see what would be
      // bought if the diagnosis stands (preliminary selection, same math gate 3
      // will run).
      const prelim = selectRemedy(diagnosisRow.root_cause.category, snap);
      const econ = waitingCostUntilMorning(incident.class, snap, this.revenue(), incident.mitigations_applied.length > 0);
      const remedyContext = prelim.chosen
        ? `The agent would buy: ${prelim.chosen.vendor_name} ${prelim.chosen.name} for $${prelim.chosen.price} (${prelim.chosen.projection_note}). Cost of waiting until 07:00 instead: ${econ.formula}.`
        : `No purchasable remedy maps to this cause — the agent would escalate to the human rather than buy anything.`;
      const { out, meta } = await review(
        evidence,
        {
          root_cause: diagnosisRow.root_cause,
          confidence: diagnosisRow.confidence,
          rationale: diagnosisRow.rationale,
          alternatives_considered: diagnosisRow.alternatives_considered,
        },
        remedyContext,
      );
      const v = {
        id: this.store.newId("rv"),
        incident_id: incident.id,
        diagnosis_id: diagnosisRow.id,
        ...out,
        ...meta,
      };
      this.store.state.verdicts[v.id] = v;
      incident.verdict_id = v.id;
      this.store.setIncidentStatus(incident, "REVIEWED", out.objection ? `OBJECTION: ${out.objection.alternative_cause}` : "no objection");
      this.inFlight.delete(incident.id);
      return;
    }

    if (incident.status === "REVIEWED") {
      await this.evaluateGates(incident, snap);
      return;
    }

    if (incident.status === "WATCHING") {
      this.checkRecovery(incident, snap);
      return;
    }
    // Escalated / terminal states wait for the human (API) or the demo director.
  }

  // ---------- gates ----------

  private async evaluateGates(incident: Incident, snap: SimSnapshot): Promise<void> {
    this.inFlight.add(incident.id);
    try {
      const diagnosis = this.store.state.diagnoses[incident.diagnosis_id!];
      const verdict = this.store.state.verdicts[incident.verdict_id!];
      const failures: Failure[] = [];
      const mitigated = incident.mitigations_applied.length > 0;

      // Gate 2 — certainty (adversarial cross-check).
      const certain = verdict.objection === null && diagnosis.root_cause.category !== "unknown";
      this.store.addGateCheck(
        incident.id,
        2,
        "certainty",
        certain,
        certain
          ? `unique cause: ${diagnosis.root_cause.category} (reviewer ${verdict.provider} found no substantive objection)`
          : verdict.objection
            ? `reviewer sustains alternative: ${verdict.objection.alternative_cause} — ${verdict.objection.argument}`
            : "diagnosis category is 'unknown'",
      );
      if (!certain)
        failures.push({
          reason: "UNCERTAIN",
          detail: verdict.objection ? `two candidate causes: ${diagnosis.root_cause.category} vs ${verdict.objection.alternative_cause}` : "no unique cause",
        });

      // Gate 3 — fixability (only meaningful if the cause stands).
      const econPreview = waitingCostUntilMorning(incident.class, snap, this.revenue(), mitigated);
      const selection = certain
        ? selectRemedy(diagnosis.root_cause.category, snap, `waiting ≈ $${econPreview.cost} (${econPreview.formula})`)
        : { chosen: null, alternatives: [] };
      incident.chosen_remedy = selection.chosen ?? undefined;
      incident.remedy_alternatives = selection.alternatives;
      if (certain) {
        const fixable = selection.chosen !== null;
        this.store.addGateCheck(
          incident.id,
          3,
          "fixability",
          fixable,
          fixable
            ? `${selection.chosen!.vendor_name} ${selection.chosen!.name} $${selection.chosen!.price} — ${selection.chosen!.projection_note}` +
                (selection.alternatives.length > 1
                  ? ` (rejected: ${selection.alternatives.filter((a) => a.sku !== selection.chosen!.sku).map((a) => `${a.name} $${a.price}${a.adequate ? "" : " inadequate"}`).join(", ")})`
                  : "")
            : `cause ${diagnosis.root_cause.category} has no adequate purchasable remedy${selection.alternatives.length ? ` (considered: ${selection.alternatives.map((a) => `${a.name} — ${a.projection_note}`).join("; ")})` : " — buying does not help"}`,
        );
        if (!fixable) failures.push({ reason: "UNBUYABLE", detail: `no adequate remedy for ${diagnosis.root_cause.category}` });
      }

      // Gate 4 — economics.
      if (selection.chosen) {
        const econ = econPreview;
        const worth = econ.cost > selection.chosen.price;
        this.store.addGateCheck(
          incident.id,
          4,
          "economics",
          worth,
          `${econ.formula} vs remedy $${selection.chosen.price} → ${worth ? "buying is cheaper than waiting" : "waiting is cheaper — recommend NOT buying"}`,
        );
        if (!worth) failures.push({ reason: "UNECONOMICAL", detail: `waiting ≈ $${econ.cost} < remedy $${selection.chosen.price}` });
      }

      // Stop-loss brake — behavior ceiling, independent of the wallet ceiling.
      const priorAutonomous = this.store.chainAutonomousPurchases(incident);
      if (priorAutonomous.length >= 1) {
        this.store.addGateCheck(
          incident.id,
          0,
          "stop-loss",
          false,
          `incident chain already spent autonomously (${priorAutonomous.map((p) => `${p.name} $${p.amount} @ ${p.at_virtual}`).join(", ")}) and the problem is back — a second autonomous purchase is forbidden, whatever it costs`,
        );
        failures.push({ reason: "STOP_LOSS", detail: `${priorAutonomous.length} autonomous purchase(s) already made in this chain` });
      }

      // Gate 1 — the authorization boundary (envelope under the contingency).
      if (selection.chosen) {
        const check = checkEnvelope(this.store, selection.chosen.vendor, selection.chosen.price);
        this.store.addGateCheck(
          incident.id,
          1,
          "mandate/envelope",
          check.ok,
          check.ok
            ? `armed envelope ${check.envelope.id}: $${selection.chosen.price} ≤ $${check.envelope.cap} cap for ${selection.chosen.vendor}`
            : check.detail,
        );
        if (!check.ok) failures.push({ reason: check.reason, detail: check.detail });
      }

      if (failures.length === 0 && selection.chosen) {
        if (this.store.state.paused) {
          await this.escalate(incident, snap, [{ reason: "PAUSED", detail: "agent is paused — advise-only mode; queued for your review" }], selection.chosen);
          return;
        }
        this.store.setIncidentStatus(incident, "AUTO_PURCHASING");
        const env = checkEnvelope(this.store, selection.chosen.vendor, selection.chosen.price);
        if (env.ok) await this.purchase(incident, selection.chosen, { autonomous: true, envelopeId: env.envelope.id });
        return;
      }
      await this.escalate(incident, snap, failures, selection.chosen);
    } finally {
      this.inFlight.delete(incident.id);
    }
  }

  private revenue(): number {
    return this.store.state.services[0].revenue_rate_per_hr;
  }

  // ---------- escalation ----------

  private async escalate(incident: Incident, snap: SimSnapshot, failures: Failure[], remedy: RemedyOption | null): Promise<void> {
    const diagnosis = incident.diagnosis_id ? this.store.state.diagnoses[incident.diagnosis_id] : null;
    const verdict = incident.verdict_id ? this.store.state.verdicts[incident.verdict_id] : null;

    // Non-spending mitigations first (design §6): slow the bleed while asking.
    if (incident.class === "cdn_saturation" && incident.mitigations_applied.length === 0) {
      incident.mitigations_applied = ["rate-limit non-paying traffic", "degrade to static pages"];
      this.engine.applyEffect({ metric: "bandwidth_util_pct", delta: -14, applies_after_s: 5, note: "rate-limit shed" }, "mitigation: rate-limit + static degrade");
      this.store.event("mitigate", `${incident.id}: applied non-spending mitigations — ${incident.mitigations_applied.join(", ")}`);
    }

    const mitigated = incident.mitigations_applied.length > 0;
    const bleed = bleedPerHr(incident.class, snap, this.revenue(), mitigated);
    const waiting = waitingCostUntilMorning(incident.class, snap, this.revenue(), mitigated);
    const eta = snap.derived.quota_exhaust_eta_min;
    // design.md §5: the economics-gate waiting-cost number doubles as the
    // notification-severity switch — judge on the projected hourly cost of
    // waiting, not the instantaneous (possibly just-mitigated) bleed.
    const projectedHourly = waiting.cost / Math.max(0.1, snap.minutes_until_morning / 60);
    const severity: "wake" | "morning" =
      projectedHourly >= WAKE_BLEED_PER_HR || (incident.class === "quota_burn" && eta !== null && eta < WAKE_QUOTA_ETA_MIN) ? "wake" : "morning";

    const card = composeApprovalCard({
      incident,
      diagnosis,
      verdict,
      remedy,
      reasons: failures,
      bleed_per_hr: bleed,
      waiting_formula: waiting.formula,
      mitigations: incident.mitigations_applied,
    });

    const primary = failures.find((f) => f.reason === "STOP_LOSS") ?? failures[0];
    const wantsPurchase = remedy !== null && failures.every((f) => f.reason !== "UNBUYABLE");
    const notificationOnly = failures.length === 1 && failures[0].reason === "UNECONOMICAL";

    let approval: ApprovalRequest | null = null;
    if (!notificationOnly) {
      approval = {
        id: this.store.newId("apr"),
        incident_id: incident.id,
        reason: primary.reason,
        reasons_all: failures.map((f) => f.reason),
        severity,
        card,
        requested: wantsPurchase && remedy ? { vendor: remedy.vendor, sku: remedy.sku, name: remedy.name, amount: remedy.price } : null,
        status: "pending",
        created_at_virtual: snap.virtual_hhmm,
        created_at_real: Date.now(),
      };
      this.store.state.approvals[approval.id] = approval;
      incident.approval_id = approval.id;
    }

    const status =
      primary.reason === "STOP_LOSS"
        ? "STOP_LOSS"
        : primary.reason === "PAUSED"
          ? "MITIGATED_WAITING"
          : (`ESCALATED_${primary.reason}` as Incident["status"]);
    this.store.setIncidentStatus(incident, status, failures.map((f) => f.reason).join("+"));
    if (mitigated && (primary.reason === "OVER_CAP" || primary.reason === "CONSUMED")) {
      this.store.setIncidentStatus(incident, "MITIGATED_WAITING", "bleed slowed while waiting for the human");
    }

    await notify(
      this.store,
      severity,
      `[${failures.map((f) => f.reason).join("+")}] ${incident.class.replace("_", " ")} — ${remedy ? `wants ${remedy.vendor_name} ${remedy.name} $${remedy.price}` : "needs eyes"}`,
      `${card.situation}\n\n${card.proposal_and_blocker}\n\n${card.exact_grant}`,
      { incident_id: incident.id, approval_id: approval?.id },
    );
  }

  // ---------- purchasing ----------

  private async purchase(
    incident: Incident,
    remedy: RemedyOption,
    opts: { autonomous: boolean; envelopeId?: string; approvalId?: string; sessionId?: string; txnRefId?: string; card?: { token: string; cvv: string; expiry_month: string; expiry_year: string } },
  ): Promise<void> {
    const envelope = opts.envelopeId ? this.store.state.envelopes[opts.envelopeId] : undefined;
    const card = opts.card ?? envelope?.credentials;
    if (!card) throw new Error(`no credentials to pay with for ${incident.id}`);
    const reference = opts.autonomous ? incident.id : `${incident.id}:${opts.approvalId}`;

    let order: CheckoutResponse | null = null;
    for (let attempt = 1; attempt <= 2 && !order; attempt++) {
      try {
        const res = await fetch(`${vendorsBase()}/${remedy.vendor}/checkout`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sku: remedy.sku, amount: remedy.price, reference, card }),
        });
        const body = (await res.json()) as CheckoutResponse & { error?: { code: string; message: string } };
        if (!res.ok || body.error) throw new Error(`${body.error?.code}: ${body.error?.message}`);
        order = body;
      } catch (e) {
        this.store.event("purchase", `checkout attempt ${attempt} at ${remedy.vendor} failed: ${e instanceof Error ? e.message : String(e)}`);
        if (attempt === 2) {
          const snap = this.engine.snapshot();
          await this.escalate(incident, snap, [{ reason: "UNBUYABLE", detail: `vendor checkout failed twice: ${e instanceof Error ? e.message : String(e)}` }], remedy);
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    const snap = this.engine.snapshot();
    const purchase: Purchase = {
      id: this.store.newId("pur"),
      incident_id: incident.id,
      vendor: remedy.vendor,
      sku: remedy.sku,
      name: remedy.name,
      amount: remedy.price,
      autonomous: opts.autonomous,
      envelope_id: opts.envelopeId,
      approval_id: opts.approvalId,
      order_id: order!.order_id,
      prava_session_id: opts.sessionId ?? envelope?.prava_session_id,
      txn_ref_id: opts.txnRefId ?? envelope?.txn_ref_id,
      result: "paid",
      settled: "PENDING",
      at_virtual: snap.virtual_hhmm,
      at_real: Date.now(),
    };
    this.store.state.purchases[purchase.id] = purchase;
    incident.purchases.push(purchase.id);
    if (envelope) spendEnvelope(this.store, envelope, purchase);

    // Settlement: the app reports, never the vendor (DECISIONS item #5).
    if (purchase.prava_session_id && purchase.txn_ref_id && !envelope?.mock) {
      try {
        await settleLive(purchase.prava_session_id, purchase.txn_ref_id);
        purchase.settled = "APPROVED";
        this.store.event("prava", `settled ${purchase.id} via report-status APPROVED (session ${purchase.prava_session_id})`);
      } catch (e) {
        this.store.event("prava", `settlement failed for ${purchase.id}: ${e instanceof Error ? e.message : String(e)} — will need manual report`);
      }
    } else {
      purchase.settled = "SKIPPED_MOCK";
    }

    this.engine.applyEffect(order!.effect, `purchase ${purchase.id} (${remedy.vendor_name} ${remedy.name})`);
    incident.watch = { until_real: Date.now() + order!.effect.applies_after_s * 1000 + 90_000, purchase_id: purchase.id };
    this.store.setIncidentStatus(incident, "WATCHING", `$${remedy.price} ${opts.autonomous ? "autonomous" : "human-approved"} purchase ${purchase.id}; watching for recovery`);
    this.store.touch();
  }

  // ---------- recovery watch ----------

  private recovered(cls: IncidentClass, snap: SimSnapshot): { ok: boolean; note: string } {
    if (cls === "quota_burn") {
      const eta = snap.derived.quota_exhaust_eta_min;
      const ok = eta === null || eta > snap.minutes_until_morning + 15;
      return { ok, note: eta === null ? "burn stopped" : `runway now ${Math.round(eta / 60)}h (${snap.derived.quota_exhaust_eta_hhmm}) — ${ok ? "safely past" : "still short of"} the 07:00 line` };
    }
    if (cls === "cdn_saturation") {
      const ok = snap.metrics.error_rate_5xx_pct < 1.5 && snap.metrics.bandwidth_util_pct < 85;
      return { ok, note: `5xx ${snap.metrics.error_rate_5xx_pct.toFixed(1)}%, util ${snap.metrics.bandwidth_util_pct.toFixed(0)}%` };
    }
    const ok = snap.metrics.cpu_util_pct < 85;
    return { ok, note: `cpu ${snap.metrics.cpu_util_pct.toFixed(0)}%` };
  }

  private checkRecovery(incident: Incident, snap: SimSnapshot): void {
    const r = this.recovered(incident.class, snap);
    const purchase = incident.watch ? this.store.state.purchases[incident.watch.purchase_id] : null;
    if (r.ok) {
      this.store.setIncidentStatus(incident, "RESOLVED", r.note);
      const diagnosis = incident.diagnosis_id ? this.store.state.diagnoses[incident.diagnosis_id] : null;
      if (purchase) {
        const env = purchase.envelope_id ? this.store.state.envelopes[purchase.envelope_id] : null;
        const card = composeAftermathCard({
          incident,
          diagnosis,
          purchase,
          recovery_note: `Metrics recovered: ${r.note}.`,
          envelope_note: env ? `${env.vendor} envelope SPENT this cycle (was $${env.cap} cap)` : "no envelope used (human-approved one-time credential)",
        });
        void notify(this.store, "morning", `[aftermath] ${incident.class.replace("_", " ")} auto-resolved — $${purchase.amount} at ${purchase.vendor}`, `${card.situation}\n\n${card.proposal_and_blocker}\n\n${card.exact_grant}`, {
          incident_id: incident.id,
        });
      }
      return;
    }
    if (incident.watch && Date.now() > incident.watch.until_real) {
      // Bought but not fixed — the judge's "what if it buys wrong?" moment.
      void this.escalate(incident, snap, [
        {
          reason: "STOP_LOSS",
          detail: `purchased ${purchase?.name ?? "remedy"} ($${purchase?.amount ?? "?"}) but metrics did not recover (${r.note}) — root cause likely misjudged; a second purchase, however cheap, requires a human`,
        },
      ], incident.chosen_remedy ?? null);
    }
  }

  // ---------- human actions (called from the API) ----------

  async approve(approvalId: string): Promise<{ checkout_url?: string }> {
    const approval = this.store.state.approvals[approvalId];
    if (!approval) throw new Error(`approval ${approvalId} not found`);
    // Re-mint: approved but the hosted-checkout tab died before the passkey
    // (sessions are single-context and expire in 15 min). Authorization was
    // already given for exactly this purchase — only the ceremony restarts.
    const isRemint = approval.status === "approved" && !!approval.requested && !approval.purchase_id;
    if (approval.status !== "pending" && !isRemint) throw new Error(`approval ${approvalId} is ${approval.status}`);
    if (isRemint) this.store.event("approval", `${approvalId} re-minting the one-time credential — previous session was lost before the passkey`);
    const incident = this.store.incident(approval.incident_id);
    if (!approval.requested) {
      approval.status = "approved";
      approval.resolved_at_real = Date.now();
      this.store.event("approval", `${approvalId} acknowledged (no purchase attached)`);
      this.store.touch();
      return {};
    }
    const remedy =
      incident.chosen_remedy && incident.chosen_remedy.sku === approval.requested.sku
        ? incident.chosen_remedy
        : incident.remedy_alternatives?.find((r) => r.sku === approval.requested!.sku);
    if (!remedy) throw new Error(`requested sku ${approval.requested.sku} no longer resolvable`);

    approval.status = "approved";
    approval.resolved_at_real = Date.now();
    this.store.event("approval", `${approvalId} APPROVED by the human — minting one-time credential for ${remedy.vendor} $${remedy.price}`);

    if (mockEnvelopesEnabled()) {
      await this.purchase(incident, remedy, {
        autonomous: false,
        approvalId,
        card: { token: "4622000000009999", cvv: "999", expiry_month: "12", expiry_year: "30" },
      });
      approval.purchase_id = incident.purchases[incident.purchases.length - 1];
      this.store.touch();
      return {};
    }

    // Live: real one-time session, passkey on the phone, then purchase+settle.
    const mint = await mintLiveCredential({
      vendorKey: remedy.vendor as "tokenup" | "edgecache" | "cloudburst",
      amount: remedy.price,
      description: `PagerPay one-time approval ${approvalId} for ${incident.id}`,
      effective_minutes: 10080,
    });
    approval.one_time_session_id = mint.session_id;
    approval.checkout_url = mint.checkout_url;
    this.store.event("prava", `one-time session ${mint.session_id} created — complete the passkey at ${mint.checkout_url}`);
    this.store.touch();
    void mint.credentials
      .then(async ({ card, txn_ref_id }) => {
        await this.purchase(incident, remedy, { autonomous: false, approvalId, card, sessionId: mint.session_id, txnRefId: txn_ref_id });
        approval.purchase_id = incident.purchases[incident.purchases.length - 1];
        this.store.touch();
      })
      .catch((e) => this.store.event("error", `one-time mint failed: ${e instanceof Error ? e.message : String(e)}`));
    return { checkout_url: mint.checkout_url };
  }

  reject(approvalId: string): void {
    const approval = this.store.state.approvals[approvalId];
    if (!approval) throw new Error(`approval ${approvalId} not found`);
    if (approval.status !== "pending") throw new Error(`approval ${approvalId} is ${approval.status}`);
    approval.status = "rejected";
    approval.resolved_at_real = Date.now();
    const incident = this.store.incident(approval.incident_id);
    incident.human_rejected = true;
    this.store.event("approval", `${approvalId} REJECTED — accepted; non-spending mitigations stay on; will not re-ask for this remedy`);
    this.store.touch();
  }
}
