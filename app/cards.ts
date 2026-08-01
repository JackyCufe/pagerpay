// Card composition — design.md §5. The three-part approval card is a LOCKED
// design decision: situation / proposal+blocker / exact grant, readable in 10
// seconds at 3am, with the full diagnosis chain collapsed underneath.
import type { ApprovalCard, Diagnosis, EscalationReason, Incident, Purchase, RemedyOption, ReviewVerdict } from "./store.js";

const REASON_TEXT: Record<EscalationReason, string> = {
  UNCERTAIN: "diagnosis is not unique — the adversarial reviewer sustains an alternative cause",
  UNBUYABLE: "no purchase fixes this — the confirmed cause has no remedy in any vendor catalog",
  OVER_CAP: "blocked by the pre-authorized cap",
  CONSUMED: "vendor's pre-authorized envelope is already spent this cycle",
  UNECONOMICAL: "not worth buying — waiting until morning costs less than the remedy",
  STOP_LOSS: "stop-loss: this incident chain already used its one autonomous purchase and the problem came back",
  PAUSED: "agent is paused (advise-only mode) — nothing is bought without you",
};

export function composeApprovalCard(opts: {
  incident: Incident;
  diagnosis: Diagnosis | null;
  verdict: ReviewVerdict | null;
  remedy: RemedyOption | null;
  reasons: Array<{ reason: EscalationReason; detail: string }>;
  bleed_per_hr: number;
  waiting_formula: string;
  mitigations: string[];
}): ApprovalCard {
  const { incident, diagnosis, remedy, reasons } = opts;
  const cause = diagnosis ? `${diagnosis.root_cause.category} (${diagnosis.root_cause.target_resource})` : "cause unresolved";

  const situation =
    `${incident.class.replace("_", " ")} on ${incident.service_id} since ${incident.opened_at_virtual} — ` +
    (opts.bleed_per_hr > 0 ? `bleeding ~$${opts.bleed_per_hr}/hr. ` : "not bleeding yet, but on a timer. ") +
    opts.waiting_formula +
    (opts.mitigations.length ? ` Mitigations already applied: ${opts.mitigations.join(", ")}.` : "");

  // 10-second readability (LOCKED): part 2 carries short reason clauses only;
  // the full per-gate detail lives in the collapsed diagnosis section.
  const want = remedy
    ? `Fix identified: ${remedy.vendor_name} ${remedy.name}, $${remedy.price} (${remedy.projection_note}).`
    : `No purchasable fix identified.`;
  const blockers = reasons.map((r) => REASON_TEXT[r.reason]).join("; AND ");
  const proposal_and_blocker = `${want} BLOCKED: ${blockers}. Diagnosed cause: ${cause}.`;

  const exact_grant = remedy && reasons.every((r) => r.reason !== "UNBUYABLE" && r.reason !== "STOP_LOSS")
    ? `Approving grants EXACTLY: one single-use credential for ${remedy.vendor_name}, $${remedy.price}, this purchase only, expires in 7 days. Nothing broader.`
    : remedy
      ? `No purchase is requested. Recommendation: human intervention (${reasons.map((r) => r.reason).join(" + ")}). If you still want the ${remedy.vendor_name} ${remedy.name} ($${remedy.price}), approving mints a single-use credential for exactly that.`
      : `No purchase is requested — nothing to grant. Recommendation attached.`;

  const full_diagnosis = [
    `BLOCKERS (full detail):`,
    ...reasons.map((r) => `- ${r.reason}: ${r.detail}`),
    diagnosis ? `DIAGNOSIS (${diagnosis.provider}/${diagnosis.model}, conf ${diagnosis.confidence}): ${diagnosis.rationale}` : "no diagnosis",
    diagnosis?.alternatives_considered.length
      ? `alternatives considered: ${diagnosis.alternatives_considered.map((a) => `${a.cause} (rejected: ${a.why_rejected})`).join("; ")}`
      : "",
    opts.verdict
      ? `ADVERSARIAL REVIEW (${opts.verdict.provider}/${opts.verdict.model}): ${
          opts.verdict.objection ? `OBJECTION — ${opts.verdict.objection.alternative_cause}: ${opts.verdict.objection.argument}` : "no substantive objection"
        } [checks: ${opts.verdict.checks_performed.join("; ")}]`
      : "no review",
  ]
    .filter(Boolean)
    .join("\n");

  return { situation, proposal_and_blocker, exact_grant, full_diagnosis };
}

/** Mirror of the approval card for auto-executed purchases (morning queue). */
export function composeAftermathCard(opts: {
  incident: Incident;
  diagnosis: Diagnosis | null;
  purchase: Purchase;
  recovery_note: string;
  envelope_note: string;
}): ApprovalCard {
  const { incident, diagnosis, purchase } = opts;
  return {
    situation: `${incident.class.replace("_", " ")} at ${incident.opened_at_virtual} — ${diagnosis ? diagnosis.root_cause.category : "?"} (${diagnosis?.root_cause.target_resource ?? "?"}).`,
    proposal_and_blocker: `Auto-purchased ${purchase.name} from ${purchase.vendor} for $${purchase.amount} under the pre-authorized envelope. ${opts.recovery_note}`,
    exact_grant: `Envelope state now: ${opts.envelope_note}. Re-arming requires your passkey.`,
    full_diagnosis: diagnosis ? `${diagnosis.rationale}` : "",
  };
}
