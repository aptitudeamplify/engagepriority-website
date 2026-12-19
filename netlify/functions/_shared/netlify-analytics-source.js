"use strict";

const { canonicalize, sha256Hex } = require("./analytics-contract");
const { projectNetlifyFacts, SOURCE_ID } = require("./netlify-intake-release-analytics");

const HELD = "HELD_INTAKE";
const IMMEDIATE = "IMMEDIATE_INTAKE";
const RELEASE = "AFTER_HOURS_RELEASE";
const phasesByKind = {
  [HELD]: ["ACCEPTANCE", "OPENING", "HOLD_QUEUE"],
  [IMMEDIATE]: ["ACCEPTANCE", "OPENING", "ASSIGNMENT", "GATEWAY"],
  [RELEASE]: ["ASSIGNMENT", "GATEWAY", "RELEASE_QUEUE", "RELEASE_EVENT"]
};
const owner = ["lifecycle_id", "policy_snapshot_id", "assignment_id", "assignment_sequence",
  "owner_epoch_id", "agent_id_snapshot", "assigned_agent_id"];
const scopeKeys = ["environment", "client_id", "coverage_epoch_id", "source_id"];
const id = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const utc = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const same = (left, right) => canonicalize(left) === canonicalize(right);
const copy = value => JSON.parse(canonicalize(value));
const domainHash = (domain, value) => sha256Hex(["EP_NETLIFY_SOURCE_V1", domain, value]);
const phaseStores = {
  ACCEPTANCE: "LeadLog_Active", OPENING: "LeadLog_Active", HOLD_QUEUE: "ReleaseQueue",
  ASSIGNMENT: "LeadLog_Active", GATEWAY: "ActionLinkMap", RELEASE_QUEUE: "ReleaseQueue",
  RELEASE_EVENT: "LeadLifecycleLog"
};

class SourceError extends Error {}
function requireThat(condition, status = "UNQUALIFIED") {
  if (!condition) throw new SourceError(status);
}
function checkScope(scope) {
  requireThat(exact(scope, scopeKeys) && ["UAT", "PRODUCTION"].includes(scope.environment) &&
    id(scope.client_id) && id(scope.coverage_epoch_id) && scope.source_id === SOURCE_ID);
}
function checkTransition(transition) {
  requireThat(exact(transition, ["kind", "authoritative_record_id"]) &&
    Object.hasOwn(phasesByKind, transition.kind) && id(transition.authoritative_record_id));
}

// Input is an already qualified, opaque website source-event identifier.
function intakeSourceIdentity(scope, kind, sourceEventId) {
  checkScope(scope);
  requireThat([HELD, IMMEDIATE].includes(kind) && id(sourceEventId) && sourceEventId.length <= 128);
  const identity = [scope.environment, scope.client_id, "WEBSITE", "website-lead-form-v1", sourceEventId];
  return {
    acceptance_id: "accept_" + domainHash("acceptance", identity),
    source_reference: "source_" + domainHash("website-event", identity),
    hold_operational_key: "held_" + domainHash("held-admission", identity)
  };
}

function identifiers(values) {
  return values.every(id);
}

function checkSnapshots(refs, kind) {
  const required = kind === HELD ? ["policy"] : ["policy", "agent"];
  requireThat(exact(refs, required) && required.every(name => {
    const ref = refs[name];
    return exact(ref, ["event_key", "fact_hash"]) && typeof ref.event_key === "string" &&
      ref.event_key.length > 0 && ref.event_key.length <= 512 &&
      /^[A-Za-z0-9_.:|\-]+$/.test(ref.event_key) && digest(ref.fact_hash);
  }));
}

function phaseKey(key, phase) {
  const { scope, operational_key, transition_key } = key;
  // Immediate intake has one authoritative acceptance across caller keys and epochs.
  // The sealed record still binds the winning operational key and epoch on every read.
  const identity = transition_key.kind === IMMEDIATE ? transition_key.authoritative_record_id : operational_key;
  return "analytics-source/v1/" + domainHash("record-key",
    [scope.environment, scope.client_id, transition_key.kind, identity, phase]);
}
function reference(record, key) {
  return { key, record_sha256: record.record_sha256 };
}
function seal(key, phase, payload, predecessor_refs) {
  const { scope, operational_key, transition_key } = key;
  const record = { version: 1, phase, producer: SOURCE_ID, environment: scope.environment,
    client_id: scope.client_id, coverage_epoch_id: scope.coverage_epoch_id,
    kind: transition_key.kind, operational_key, transition_key,
    layout: "COMPLETE", predecessor_refs, payload, payload_sha256: sha256Hex(payload) };
  return { ...record, record_sha256: sha256Hex(record) };
}

function checkKey(key) {
  requireThat(exact(key, ["scope", "transition_key", "operational_key"]) && id(key.operational_key));
  checkScope(key.scope);
  checkTransition(key.transition_key);
  if (key.transition_key.kind === RELEASE) {
    requireThat(key.operational_key === key.transition_key.authoritative_record_id);
  }
}

function checkPlan(key, plan) {
  const kind = key.transition_key.kind;
  const fields = ["layout", "admission_mode", "lead_id", "policy_snapshot_id", "trace_id",
    "issuer", "epoch_binding_ref", "snapshot_refs", "expected_phases"];
  if (kind === RELEASE) fields.push("hold");
  else fields.push("source_event_id");
  requireThat(exact(plan, fields) && plan.layout === "COMPLETE" &&
    identifiers([plan.lead_id, plan.policy_snapshot_id, plan.trace_id, plan.issuer, plan.epoch_binding_ref]) &&
    ["COORDINATED", "HELD", "DIRECT"].includes(plan.admission_mode) &&
    (kind === HELD ? plan.admission_mode === "HELD" : plan.admission_mode !== "HELD"));
  checkSnapshots(plan.snapshot_refs, kind);
  if (kind === RELEASE) {
    const hold = plan.hold;
    requireThat(exact(hold, ["key", "record_sha256"]) && digest(hold.record_sha256));
    checkKey(hold.key);
    requireThat(hold.key.transition_key.kind === HELD && hold.key.scope.environment === key.scope.environment &&
      hold.key.scope.client_id === key.scope.client_id);
  } else {
    const identity = intakeSourceIdentity(key.scope, kind, plan.source_event_id);
    requireThat(key.transition_key.authoritative_record_id === identity.acceptance_id &&
      (kind !== HELD || key.operational_key === identity.hold_operational_key));
  }
  requireThat(exact(plan.expected_phases, phasesByKind[kind]));
  for (const phase of phasesByKind[kind]) checkPhase(key, plan, phase, plan.expected_phases[phase]);
}

function checkPhase(key, plan, phase, witness) {
  const { scope, transition_key: transition } = key;
  const kind = transition.kind;
  const subjectKeys = ["environment", "client_id", "lead_id"];
  const values = witness?.values;
  requireThat(exact(witness, ["store", "record_id", "actor_type", "values"]) &&
    witness.actor_type === "SYSTEM" && id(witness.record_id) &&
    witness.store === (phase === "OPENING" && kind === HELD ? "LeadLifecycleLog" : phaseStores[phase]) &&
    values && values.environment === scope.environment && values.client_id === scope.client_id &&
    values.lead_id === plan.lead_id);
  switch (phase) {
    case "ACCEPTANCE":
      requireThat(exact(values, [...subjectKeys, "created_timestamp", "status", "lifecycle_id",
        "policy_snapshot_id", "lead_index_bound", "idempotency_bound"]) &&
        witness.record_id === plan.lead_id && utc(values.created_timestamp) &&
        values.lifecycle_id === plan.lead_id && values.policy_snapshot_id === plan.policy_snapshot_id &&
        values.status === (kind === HELD ? "PENDING_RELEASE" : "NEW") &&
        values.lead_index_bound === true && values.idempotency_bound === true);
      return;
    case "OPENING":
      requireThat(exact(values, [...subjectKeys, "event_ts_utc", "event_type", "trace_id"]) &&
        utc(values.event_ts_utc) && values.event_ts_utc === plan.expected_phases.ACCEPTANCE.values.created_timestamp &&
        values.trace_id === plan.trace_id &&
        values.event_type === (kind === HELD ? "LEAD_HELD_AFTER_HOURS" : "INITIAL_LEADLOG_CREATION"));
      return;
    case "HOLD_QUEUE":
      requireThat(exact(values, [...subjectKeys, "release_id", "lifecycle_id", "policy_snapshot_id",
        "created_ts_utc", "status", "lifecycle_event_id"]) &&
        witness.record_id === values.release_id && values.lifecycle_id === plan.lead_id &&
        values.policy_snapshot_id === plan.policy_snapshot_id && utc(values.created_ts_utc) &&
        values.created_ts_utc === plan.expected_phases.ACCEPTANCE.values.created_timestamp &&
        values.status === "PENDING" && values.lifecycle_event_id === plan.expected_phases.OPENING.record_id);
      return;
    case "ASSIGNMENT":
    case "GATEWAY": {
      const additional = phase === "ASSIGNMENT" ? ["assignment_ts_utc"] :
        ["gateway_id", "gateway_context", "created_ts_utc", "expires_ts_utc"];
      requireThat(exact(values, [...subjectKeys, ...owner, ...additional]) &&
        values.lifecycle_id === plan.lead_id && values.policy_snapshot_id === plan.policy_snapshot_id &&
        values.assignment_sequence === 1 &&
        identifiers([values.assignment_id, values.owner_epoch_id, values.assigned_agent_id]) &&
        values.assigned_agent_id === values.agent_id_snapshot);
      if (phase === "ASSIGNMENT") {
        requireThat(witness.record_id === plan.lead_id && utc(values.assignment_ts_utc));
      } else {
        requireThat(witness.record_id === values.gateway_id &&
          values.gateway_context === "INITIAL_RESPONSE_GATEWAY" && utc(values.created_ts_utc) &&
          (values.expires_ts_utc === null || utc(values.expires_ts_utc)) &&
          owner.every(field => values[field] === plan.expected_phases.ASSIGNMENT.values[field]));
      }
      return;
    }
    case "RELEASE_QUEUE":
      requireThat(exact(values, [...subjectKeys, "release_id", "lifecycle_id", "policy_snapshot_id",
        "released_ts_utc", "status", "release_result", "assigned_agent_id"]) &&
        witness.record_id === transition.authoritative_record_id && values.release_id === witness.record_id &&
        values.lifecycle_id === plan.lead_id && values.policy_snapshot_id === plan.policy_snapshot_id &&
        utc(values.released_ts_utc) && values.status === "RELEASED" && values.release_result === "RELEASED_TO_AGENT" &&
        values.assigned_agent_id === plan.expected_phases.ASSIGNMENT.values.assigned_agent_id);
      return;
    case "RELEASE_EVENT":
      requireThat(exact(values, [...subjectKeys, "event_type", "event_ts_utc", "trace_id", "assigned_agent_id"]) &&
        values.event_type === "LEAD_RELEASED" && utc(values.event_ts_utc) &&
        values.event_ts_utc >= plan.expected_phases.RELEASE_QUEUE.values.released_ts_utc &&
        values.trace_id === plan.trace_id &&
        values.assigned_agent_id === plan.expected_phases.ASSIGNMENT.values.assigned_agent_id);
      return;
    default:
      throw new SourceError("UNQUALIFIED");
  }
}

function createNetlifyAnalyticsSource({ storage, census, authority }) {
  // readStrong returns FOUND with record, or ABSENT with positive settlement.
  async function read(key, phase) {
    const address = phaseKey(key, phase);
    const result = await storage.readStrong(address);
    if (result?.status === "ABSENT" && result.settled === true) return null;
    requireThat(result?.status === "FOUND" && result.qualified === true, "UNSETTLED");
    const record = result.record;
    requireThat(record && same(record, seal(key, phase, record.payload, record.predecessor_refs)), "CONFLICT");
    return record;
  }

  async function put(key, phase, record) {
    let existing = await read(key, phase);
    if (existing) {
      requireThat(same(existing, record), "CONFLICT");
      return { status: "EXISTING", ref: reference(existing, phaseKey(key, phase)) };
    }
    try {
      await storage.createIfAbsent(phaseKey(key, phase), copy(record));
    } catch {
      // An acknowledgement may be lost on either side of the durable write.
    }
    existing = await read(key, phase);
    requireThat(existing, "UNCONFIRMED_WRITE");
    requireThat(same(existing, record), "CONFLICT");
    return { status: "VERIFIED", ref: reference(existing, phaseKey(key, phase)) };
  }

  async function planFor(key) {
    const record = await read(key, "PLAN");
    requireThat(record && same(record.predecessor_refs, []), "MISSING_PLAN");
    checkPlan(key, record.payload);
    return record;
  }

  async function admission(key, plan) {
    const proof = await census.lookup(copy({ scope: key.scope, transition_key: key.transition_key }));
    requireThat(proof?.status === "FOUND" && proof.qualified === true && proof.independently_enumerable === true &&
      proof.complete === true && proof.cursor_complete === true && id(proof.cursor) &&
      proof.admission_mode === plan.admission_mode && same(proof.key, key) &&
      (plan.admission_mode === "COORDINATED" || proof.crash_safe_admission === true), "INCOMPLETE_CENSUS");
  }

  async function verifiedWitness(key, phase, witness) {
    const proof = { key, phase, witness_sha256: sha256Hex(witness) };
    const result = await authority.verifyWitness(copy(proof));
    requireThat(result?.qualified === true && same(result.proof, proof), "UNVERIFIED_WITNESS");
  }

  async function buildCommit(key, replay) {
    const planRecord = await planFor(key);
    const plan = planRecord.payload;
    await admission(key, plan);
    const kind = key.transition_key.kind;
    const refs = [reference(planRecord, phaseKey(key, "PLAN"))];
    const stages = {};
    for (const phase of phasesByKind[kind]) {
      const witness = await read(key, phase);
      requireThat(witness, "PARTIAL");
      checkPhase(key, plan, phase, witness.payload);
      requireThat(same(witness.predecessor_refs, refs.slice(0, 1)) &&
        same(witness.payload, plan.expected_phases[phase]), "CONFLICT");
      await verifiedWitness(key, phase, witness.payload);
      refs.push(reference(witness, phaseKey(key, phase)));
      stages[phase] = witness.payload;
    }

    let acceptance;
    if (kind === RELEASE) {
      const holdKey = plan.hold.key;
      const holdRecord = await getCommit(holdKey);
      const hold = holdRecord.payload;
      acceptance = hold.evidence.acceptance;
      requireThat(holdRecord.record_sha256 === plan.hold.record_sha256 &&
        acceptance.lead_id === plan.lead_id && acceptance.policy_snapshot_id === plan.policy_snapshot_id &&
        acceptance.release_id === key.transition_key.authoritative_record_id &&
        same(hold.snapshot_refs.policy, plan.snapshot_refs.policy), "HOLD_MISMATCH");
      refs.push(reference(holdRecord, phaseKey(holdKey, "COMMIT")));
    } else {
      const source = intakeSourceIdentity(key.scope, kind, plan.source_event_id);
      acceptance = { environment: key.scope.environment, client_id: key.scope.client_id,
        lead_id: plan.lead_id, lifecycle_id: plan.lead_id, policy_snapshot_id: plan.policy_snapshot_id,
        intake_mode: kind === HELD ? "HOLD" : "IMMEDIATE",
        authoritative_acceptance_record_id: source.acceptance_id,
        intake_source_reference: source.source_reference, authoritative_lifecycle_record_id: stages.OPENING.record_id,
        accepted_ts_utc: stages.ACCEPTANCE.values.created_timestamp,
        lifecycle_opened_ts_utc: stages.OPENING.values.event_ts_utc };
      if (kind === HELD) acceptance.release_id = stages.HOLD_QUEUE.record_id;
    }
    const evidence = { kind, acceptance };
    if (kind !== HELD) {
      evidence.assignment = { ...stages.ASSIGNMENT.values };
      if (kind === IMMEDIATE) {
        evidence.assignment.authoritative_acceptance_record_id = acceptance.authoritative_acceptance_record_id;
      }
      const gateway = stages.GATEWAY.values;
      evidence.gateway = { ...gateway, gateway_correlation_hash: domainHash("gateway",
        [gateway.environment, gateway.client_id, gateway.gateway_id]) };
    }
    if (kind === RELEASE) {
      evidence.release = { ...stages.RELEASE_QUEUE.values, assignment_id: evidence.assignment.assignment_id };
    }

    const facts = projectNetlifyFacts(key.scope, evidence);
    const { scope, transition_key } = key;
    const projection_sha256 = sha256Hex(facts);
    const query = { scope, transition_key, issuer: plan.issuer, epoch_binding_ref: plan.epoch_binding_ref,
      snapshot_refs: plan.snapshot_refs, projection_sha256, replay };
    const proof = await authority.verifyBinding(copy(query));
    const epoch = proof?.epoch;
    requireThat(proof?.qualified === true && same(proof.binding, query) &&
      same(proof.ordered_facts, facts) && epoch?.binding_ref === plan.epoch_binding_ref &&
      utc(epoch.from_utc) && (epoch.until_utc === null || utc(epoch.until_utc)) &&
      facts.every(fact => fact.event_ts_utc >= epoch.from_utc &&
        (epoch.until_utc === null || fact.event_ts_utc < epoch.until_utc)) &&
      (kind !== RELEASE || proof.held_policy_bound === true), "UNQUALIFIED_AUTHORITY");
    return seal(key, "COMMIT", { scope, epoch_binding_ref: plan.epoch_binding_ref,
      snapshot_refs: plan.snapshot_refs, evidence, projection_sha256 }, refs);
  }

  async function getCommit(key) {
    const existing = await read(key, "COMMIT");
    requireThat(existing, "MISSING_COMMIT");
    requireThat(same(existing, await buildCommit(key, true)), "CONFLICT");
    return existing;
  }

  async function classify(fn) {
    try {
      return await fn();
    } catch (error) {
      return { status: error instanceof SourceError ? error.message : "UNQUALIFIED" };
    }
  }

  return {
    createPlanOrRead: (key, plan) => classify(async () => {
      key = copy(key);
      plan = copy(plan);
      checkKey(key);
      checkPlan(key, plan);
      return put(key, "PLAN", seal(key, "PLAN", plan, []));
    }),
    recordVerifiedPhaseOrRead: (key, phase, witness) => classify(async () => {
      key = copy(key);
      witness = copy(witness);
      checkKey(key);
      const plan = await planFor(key);
      requireThat(phasesByKind[key.transition_key.kind].includes(phase));
      checkPhase(key, plan.payload, phase, witness);
      requireThat(same(witness, plan.payload.expected_phases[phase]), "CONFLICT");
      await verifiedWitness(key, phase, witness);
      return put(key, phase, seal(key, phase, witness, [reference(plan, phaseKey(key, "PLAN"))]));
    }),
    commitOrRead: key => classify(async () => {
      key = copy(key);
      checkKey(key);
      const previous = await read(key, "COMMIT");
      return put(key, "COMMIT", await buildCommit(key, Boolean(previous)));
    }),
    readTransition: command => classify(async () => {
      command = copy(command);
      requireThat(exact(command, ["scope", "transition_key"]));
      checkScope(command.scope);
      checkTransition(command.transition_key);
      const proof = await census.lookup(copy(command));
      requireThat(proof?.qualified === true && proof.independently_enumerable === true &&
        proof.complete === true && proof.cursor_complete === true && id(proof.cursor), "INCOMPLETE_CENSUS");
      if (proof.status === "ABSENT") {
        requireThat(proof.settled === true, "UNSETTLED");
        return { status: "NOT_FOUND" };
      }
      requireThat(proof.status === "FOUND", "INCOMPLETE_CENSUS");
      const key = copy(proof.key);
      checkKey(key);
      requireThat(same(key.scope, command.scope) && same(key.transition_key, command.transition_key));
      const { payload } = await getCommit(key);
      const { projection_sha256, ...binding } = payload;
      return { qualified: true, independently_enumerable: true, layout: "COMPLETE", ...binding,
        transition_key: key.transition_key };
    })
  };
}

module.exports = { createNetlifyAnalyticsSource, intakeSourceIdentity };
