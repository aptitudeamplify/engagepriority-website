const { buildEvent, sha256Hex } = require("./analytics-contract");

// An offline projection of trusted, immutable operational evidence. This is
// not a runtime hook or an authority to infer commitment from a request,
// mutable Sheet row, a routing receipt alone, or an SMS response.
const SOURCE_ID = "NETLIFY_INTAKE";
const OWNER = ["lifecycle_id", "policy_snapshot_id", "assignment_id",
  "assignment_sequence", "owner_epoch_id", "agent_id_snapshot"];

function requireEvidence(condition, code) {
  if (!condition) throw new Error(code);
}

function id(value) {
  requireEvidence(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value),
    "INVALID_ANALYTICS_REFERENCE");
  return value;
}

function time(value) {
  const date = new Date(value);
  requireEvidence(typeof value === "string" && Number.isFinite(date.getTime()) &&
    date.toISOString() === value, "INVALID_ANALYTICS_TIMESTAMP");
  return value;
}

function matchSubject(row, scope, leadId) {
  requireEvidence(row && row.environment === scope.environment && row.client_id === scope.client_id &&
    row.lead_id === leadId, "ANALYTICS_BOUNDARY_SUBJECT_MISMATCH");
}

function projectNetlifyFacts(scope, evidence) {
  const { kind, acceptance, assignment, gateway, release } = evidence;
  requireEvidence(["HELD_INTAKE", "IMMEDIATE_INTAKE", "AFTER_HOURS_RELEASE"].includes(kind),
    "UNKNOWN_NETLIFY_ANALYTICS_BOUNDARY");
  requireEvidence(scope.source_id === SOURCE_ID && ["UAT", "PRODUCTION"].includes(scope.environment),
    "INVALID_NETLIFY_ANALYTICS_SCOPE");
  const leadId = id(acceptance?.lead_id);
  matchSubject(acceptance, scope, leadId);
  requireEvidence(acceptance.lifecycle_id === leadId, "UNBOUND_LIFECYCLE_IDENTITY");
  const base = { environment: scope.environment, client_id: id(scope.client_id),
    coverage_epoch_id: id(scope.coverage_epoch_id), source_id: SOURCE_ID, actor_type: "SYSTEM",
    lifecycle_id: leadId, lead_id: leadId, policy_snapshot_id: id(acceptance.policy_snapshot_id) };
  const facts = [];
  const add = (record_type, timestamp, correlation, event_payload, fields = {}) =>
    facts.push({ ...base, ...fields, record_type, event_ts_utc: time(timestamp),
      source_correlation_id: id(correlation), event_payload });
  const held = kind === "HELD_INTAKE";
  const released = kind === "AFTER_HOURS_RELEASE";
  requireEvidence(acceptance.intake_mode === ((held || released) ? "HOLD" : "IMMEDIATE"),
    "ANALYTICS_INTAKE_MODE_MISMATCH");
  const acceptedTime = time(acceptance.accepted_ts_utc);
  const openedTime = time(acceptance.lifecycle_opened_ts_utc);
  requireEvidence(openedTime >= acceptedTime, "ANALYTICS_INTAKE_TIME_MISMATCH");
  const acceptanceId = id(acceptance.authoritative_acceptance_record_id);
  if (!released) {
    add("LEAD_ACCEPTED", acceptedTime, acceptanceId, {
      accepted_ts_utc: acceptedTime,
      intake_source_reference: id(acceptance.intake_source_reference),
      authoritative_acceptance_record_id: acceptanceId
    });
    add("LIFECYCLE_OPENED", openedTime, acceptanceId, {
      lifecycle_opened_ts_utc: openedTime,
      authoritative_lifecycle_record_id: id(acceptance.authoritative_lifecycle_record_id)
    });
  }
  if (held) {
    requireEvidence(!assignment && !gateway && !release, "UNEXPECTED_HELD_ASSIGNMENT_EVIDENCE");
    return facts;
  }

  matchSubject(assignment, scope, leadId);
  matchSubject(gateway, scope, leadId);
  requireEvidence(assignment.lifecycle_id === leadId && assignment.policy_snapshot_id === base.policy_snapshot_id &&
    assignment.assignment_sequence === 1 && OWNER.every(field => gateway[field] === assignment[field]) &&
    gateway.assigned_agent_id === assignment.assigned_agent_id, "ANALYTICS_ASSIGNMENT_GATEWAY_MISMATCH");
  const assignmentId = id(assignment.assignment_id);
  const fields = { assignment_id: assignmentId, assignment_sequence: 1,
    owner_epoch_id: id(assignment.owner_epoch_id), agent_id_snapshot: id(assignment.agent_id_snapshot) };
  const assignedAt = time(assignment.assignment_ts_utc);
  const gatewayTime = time(gateway.created_ts_utc);
  requireEvidence(assignedAt >= openedTime && gatewayTime >= assignedAt,
    "ANALYTICS_ASSIGNMENT_TIME_MISMATCH");
  let correlation = acceptanceId;
  if (released) {
    matchSubject(release, scope, leadId);
    requireEvidence(release.status === "RELEASED" && release.release_result === "RELEASED_TO_AGENT" &&
      release.lifecycle_id === leadId && release.policy_snapshot_id === base.policy_snapshot_id &&
      release.release_id === acceptance.release_id && release.assignment_id === assignmentId &&
      release.assigned_agent_id === assignment.assigned_agent_id &&
      time(release.released_ts_utc) >= gatewayTime, "RELEASE_COMMIT_NOT_BOUND");
    correlation = id(release.release_id);
  } else {
    requireEvidence(!release && assignment.authoritative_acceptance_record_id === acceptanceId,
      "INTAKE_ASSIGNMENT_NOT_BOUND");
  }
  add("ASSIGNMENT_CREATED", assignedAt, correlation, {
    assignment_created_ts_utc: assignedAt, assignment_created_reason: "INITIAL_ASSIGNMENT",
    assigned_agent_id: id(assignment.assigned_agent_id), owner_epoch_started_ts_utc: assignedAt
  }, fields);
  requireEvidence(gateway.gateway_context === "INITIAL_RESPONSE_GATEWAY" &&
    /^[a-f0-9]{64}$/.test(gateway.gateway_correlation_hash || ""), "INVALID_GATEWAY_EVIDENCE");
  const expires = gateway.expires_ts_utc === "" || gateway.expires_ts_utc === null
    ? null : time(gateway.expires_ts_utc);
  requireEvidence(expires === null || expires >= gatewayTime, "INVALID_GATEWAY_EXPIRY");
  add("GATEWAY_CREATED", gatewayTime, correlation, {
    gateway_type: gateway.gateway_context, gateway_created_ts_utc: gatewayTime,
    gateway_expires_ts_utc: expires, gateway_correlation_hash: gateway.gateway_correlation_hash
  }, { ...fields, gateway_id: id(gateway.gateway_id) });
  return facts;
}

// The caller must supply the same durable allocation on replay. This function
// never allocates a sequence, chooses a coverage epoch, or submits to a writer.
function buildNetlifyProducerBatch({ scope, evidence, allocation }) {
  const facts = projectNetlifyFacts(scope, evidence);
  requireEvidence(Boolean(allocation) && Object.keys(scope).length === 4 &&
    ["environment", "client_id", "coverage_epoch_id", "source_id"].every(key => allocation[key] === scope[key]) &&
    allocation.projection_sha256 === sha256Hex(facts) &&
    Number.isSafeInteger(allocation.first_source_sequence) && allocation.first_source_sequence > 0 &&
    Number.isSafeInteger(allocation.first_source_sequence + facts.length - 1),
  "UNBOUND_ANALYTICS_SEQUENCE_ALLOCATION");
  return { clientId: scope.client_id, coverageEpochId: scope.coverage_epoch_id,
    batchId: id(allocation.batch_id), firstSourceSequence: allocation.first_source_sequence,
    records: facts.map((fact, index) => buildEvent({ ...fact,
      source_sequence: allocation.first_source_sequence + index })) };
}

module.exports = { SOURCE_ID, projectNetlifyFacts, buildNetlifyProducerBatch };
