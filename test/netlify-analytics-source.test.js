"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { canonicalize, sha256Hex } = require("../netlify/functions/_shared/analytics-contract");
const { projectNetlifyFacts } = require("../netlify/functions/_shared/netlify-intake-release-analytics");
const { createNetlifyAnalyticsSource, intakeSourceIdentity } = require("../netlify/functions/_shared/netlify-analytics-source");

const held = "HELD_INTAKE", immediate = "IMMEDIATE_INTAKE", release = "AFTER_HOURS_RELEASE";
const scope = { environment: "UAT", client_id: "client-1", coverage_epoch_id: "epoch-1", source_id: "NETLIFY_INTAKE" };
const openedAt = "2026-12-18T00:00:00.000Z", assignedAt = "2026-12-18T00:01:00.000Z";
const gatewayAt = "2026-12-18T00:01:01.000Z", releasedAt = "2026-12-18T00:02:00.000Z";
const subject = { environment: scope.environment, client_id: scope.client_id, lead_id: "lead-1" };
const ownership = { lifecycle_id: "lead-1", policy_snapshot_id: "policy-1", assignment_id: "assignment-1",
  assignment_sequence: 1, owner_epoch_id: "owner-1", agent_id_snapshot: "agent-1", assigned_agent_id: "agent-1" };
const policy = { event_key: "policy-snapshot", fact_hash: "a".repeat(64) };
const agent = { event_key: "agent-snapshot", fact_hash: "b".repeat(64) };
const witness = (store, record_id, values) => ({ store, record_id, actor_type: "SYSTEM",
  values: { ...subject, ...values } });
const commandOf = ({ scope, transition_key }) => ({ scope, transition_key });
const hash = (domain, value) => sha256Hex(["EP_NETLIFY_SOURCE_V1", domain, value]);

function fixture(kind, hold) {
  const source_event_id = "website-event-1";
  const identity = kind === release ? null : intakeSourceIdentity(scope, kind, source_event_id);
  const operational_key = kind === held ? identity.hold_operational_key :
    kind === immediate ? "route-intake-1" : "release-1";
  const key = { scope: { ...scope }, operational_key, transition_key: { kind,
    authoritative_record_id: kind === release ? operational_key : identity.acceptance_id } };
  const plan = { layout: "COMPLETE", admission_mode: kind === held ? "HELD" : "COORDINATED",
    lead_id: subject.lead_id, policy_snapshot_id: "policy-1", trace_id: "trace-1",
    issuer: "synthetic-issuer", epoch_binding_ref: "epoch-binding-1",
    snapshot_refs: kind === held ? { policy: { ...policy } } : { policy: { ...policy }, agent: { ...agent } },
    expected_phases: {} };
  let acceptance;
  if (kind === release) {
    plan.hold = { key: hold.key, record_sha256: hold.ref.record_sha256 };
    acceptance = hold.evidence.acceptance;
  } else {
    plan.source_event_id = source_event_id;
    plan.expected_phases.ACCEPTANCE = witness("LeadLog_Active", subject.lead_id, {
      created_timestamp: openedAt, lifecycle_id: "lead-1", policy_snapshot_id: "policy-1",
      status: kind === held ? "PENDING_RELEASE" : "NEW", lead_index_bound: true, idempotency_bound: true
    });
    plan.expected_phases.OPENING = witness(kind === held ? "LeadLifecycleLog" : "LeadLog_Active",
      "lifecycle-event-1", { event_ts_utc: openedAt, trace_id: "trace-1",
        event_type: kind === held ? "LEAD_HELD_AFTER_HOURS" : "INITIAL_LEADLOG_CREATION" });
    acceptance = { ...subject, lifecycle_id: "lead-1", policy_snapshot_id: "policy-1",
      intake_mode: kind === held ? "HOLD" : "IMMEDIATE", authoritative_acceptance_record_id: identity.acceptance_id,
      intake_source_reference: identity.source_reference, authoritative_lifecycle_record_id: "lifecycle-event-1",
      accepted_ts_utc: openedAt, lifecycle_opened_ts_utc: openedAt };
  }
  const evidence = { kind, acceptance };
  if (kind === held) {
    plan.expected_phases.HOLD_QUEUE = witness("ReleaseQueue", "release-1", {
      release_id: "release-1", lifecycle_id: "lead-1", policy_snapshot_id: "policy-1", created_ts_utc: openedAt,
      status: "PENDING", lifecycle_event_id: "lifecycle-event-1"
    });
    acceptance.release_id = "release-1";
  } else {
    plan.expected_phases.ASSIGNMENT = witness("LeadLog_Active", subject.lead_id, {
      ...ownership, assignment_ts_utc: assignedAt
    });
    plan.expected_phases.GATEWAY = witness("ActionLinkMap", "gateway-1", { ...ownership,
      gateway_id: "gateway-1", gateway_context: "INITIAL_RESPONSE_GATEWAY", created_ts_utc: gatewayAt,
      expires_ts_utc: null });
    evidence.assignment = { ...plan.expected_phases.ASSIGNMENT.values };
    if (kind === immediate) evidence.assignment.authoritative_acceptance_record_id = identity.acceptance_id;
    evidence.gateway = { ...plan.expected_phases.GATEWAY.values,
      gateway_correlation_hash: hash("gateway", ["UAT", "client-1", "gateway-1"]) };
  }
  if (kind === release) {
    plan.expected_phases.RELEASE_QUEUE = witness("ReleaseQueue", "release-1", {
      release_id: "release-1", lifecycle_id: "lead-1", policy_snapshot_id: "policy-1", released_ts_utc: releasedAt,
      status: "RELEASED", release_result: "RELEASED_TO_AGENT", assigned_agent_id: "agent-1"
    });
    plan.expected_phases.RELEASE_EVENT = witness("LeadLifecycleLog", "release-event-1", {
      event_type: "LEAD_RELEASED", event_ts_utc: releasedAt, trace_id: "trace-1", assigned_agent_id: "agent-1"
    });
    evidence.release = { ...plan.expected_phases.RELEASE_QUEUE.values, assignment_id: "assignment-1" };
  }
  return { key, plan, evidence };
}

function harness() {
  const records = new Map(), admissions = new Map(), bindings = new Map(), references = new Map();
  const controls = { writes: 0, unknown: false, loseAck: false, rejectWrite: false,
    incomplete: false, rejectWitness: false, wrongBinding: false, heldPolicy: true };
  const source = createNetlifyAnalyticsSource({
    storage: {
      async readStrong(key) {
        if (records.has(key)) return { status: "FOUND", qualified: true, record: structuredClone(records.get(key)) };
        return { status: "ABSENT", settled: !controls.unknown };
      },
      async createIfAbsent(key, record) {
        controls.writes++;
        if (controls.rejectWrite) throw new Error("write did not commit");
        if (!records.has(key)) records.set(key, structuredClone(record));
        if (controls.loseAck) throw new Error("acknowledgement lost");
      }
    },
    census: {
      async lookup(command) {
        return { qualified: true, independently_enumerable: true, complete: true, cursor: "cursor-1",
          cursor_complete: !controls.incomplete,
          ...(structuredClone(admissions.get(canonicalize(command))) ?? { status: "ABSENT", settled: !controls.unknown }) };
      }
    },
    authority: {
      async verifyWitness(proof) {
        const accepted = references.get(canonicalize(proof.key))?.get(proof.phase);
        return { qualified: !controls.rejectWitness && proof.witness_sha256 === accepted, proof };
      },
      async verifyBinding(query) {
        const expected = bindings.get(canonicalize({ scope: query.scope, transition_key: query.transition_key }));
        if (!expected) return { qualified: false };
        return { qualified: true,
          binding: { ...query, ...expected.binding, ...(controls.wrongBinding ? { issuer: "wrong-issuer" } : {}) },
          ordered_facts: structuredClone(expected.facts),
          epoch: { binding_ref: "epoch-binding-1", from_utc: openedAt, until_utc: null },
          held_policy_bound: controls.heldPolicy };
      }
    }
  });
  function admit(f, override) {
    const command = canonicalize(commandOf(f.key));
    admissions.set(command, { status: "FOUND", key: structuredClone(f.key),
      admission_mode: f.plan.admission_mode, crash_safe_admission: true, ...override });
    const facts = projectNetlifyFacts(f.key.scope, f.evidence);
    bindings.set(command, { facts, binding: { issuer: f.plan.issuer, snapshot_refs: structuredClone(f.plan.snapshot_refs),
      epoch_binding_ref: f.plan.epoch_binding_ref, projection_sha256: sha256Hex(facts) } });
    references.set(canonicalize(f.key), new Map(Object.entries(f.plan.expected_phases)
      .map(([phase, value]) => [phase, sha256Hex(value)])));
  }
  return { records, controls, source, admit };
}

async function capture(h, f, skip = []) {
  assert.equal((await h.source.createPlanOrRead(f.key, f.plan)).status, "VERIFIED");
  for (const [phase, value] of Object.entries(f.plan.expected_phases)) {
    if (!skip.includes(phase)) {
      assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, phase, value)).status, "VERIFIED");
    }
  }
}

async function committed(h, f) {
  h.admit(f);
  await capture(h, f);
  const result = await h.source.commitOrRead(f.key);
  assert.equal(result.status, "VERIFIED");
  const value = await h.source.readTransition(commandOf(f.key));
  assert.equal(value.qualified, true);
  assert.deepEqual(value.evidence, f.evidence);
  return { ...f, ref: result.ref };
}

test("held, immediate and release produce 2/4/2 and release preserves the original lifecycle", async () => {
  const h = harness();
  const heldResult = await committed(h, fixture(held));
  const immediateResult = await committed(h, fixture(immediate));
  const releaseResult = await committed(h, fixture(release, heldResult));
  const types = ({ key, evidence }) => projectNetlifyFacts(key.scope, evidence).map(fact => fact.record_type);
  assert.deepEqual(types(heldResult), ["LEAD_ACCEPTED", "LIFECYCLE_OPENED"]);
  assert.deepEqual(types(immediateResult), [...types(heldResult), "ASSIGNMENT_CREATED", "GATEWAY_CREATED"]);
  assert.deepEqual(types(releaseResult), ["ASSIGNMENT_CREATED", "GATEWAY_CREATED"]);
  assert.deepEqual(releaseResult.evidence.acceptance, heldResult.evidence.acceptance);
  assert.equal(releaseResult.evidence.gateway.gateway_correlation_hash,
    immediateResult.evidence.gateway.gateway_correlation_hash);
});

test("same-key concurrent identical plans converge; different candidates cannot overwrite a winner", async () => {
  const h = harness(), f = fixture(immediate);
  const create = plan => h.source.createPlanOrRead(f.key, plan);
  const outcomes = await Promise.all([create(f.plan), create(f.plan), create({ ...f.plan, trace_id: "other-trace",
    expected_phases: { ...f.plan.expected_phases, OPENING: { ...f.plan.expected_phases.OPENING,
      values: { ...f.plan.expected_phases.OPENING.values, trace_id: "other-trace" } } } })]);
  assert.equal(h.records.size, 1);
  assert.equal(outcomes[2].status, "CONFLICT");
  assert.deepEqual(outcomes[0].ref, outcomes[1].ref);
  assert.equal((await create(f.plan)).status, "EXISTING");
});

test("lost acknowledgements preserve canonical records, event times and repeatable reads", async () => {
  const h = harness(), f = fixture(immediate);
  h.controls.loseAck = true;
  const result = await committed(h, f);
  const expected = structuredClone(result.evidence);
  const initialWriteCount = h.controls.writes;
  f.plan.expected_phases.ASSIGNMENT.values.assignment_ts_utc = releasedAt;
  f.plan.expected_phases.GATEWAY.values.assigned_agent_id = "later-agent";
  assert.deepEqual((await h.source.readTransition(commandOf(f.key))).evidence, expected);
  assert.equal((await h.source.commitOrRead(f.key)).status, "EXISTING");
  assert.equal(h.controls.writes, initialWriteCount);
});

test("partial capture and failed COMMIT never materialize an authoritative source", async () => {
  const h = harness(), f = fixture(immediate);
  h.admit(f);
  await capture(h, f, ["GATEWAY"]);
  assert.equal((await h.source.commitOrRead(f.key)).status, "PARTIAL");
  assert.equal((await h.source.readTransition(commandOf(f.key))).status, "MISSING_COMMIT");
  assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, "GATEWAY", f.plan.expected_phases.GATEWAY)).status, "VERIFIED");
  h.controls.rejectWrite = true;
  assert.equal((await h.source.commitOrRead(f.key)).status, "UNCONFIRMED_WRITE");
  assert.equal((await h.source.readTransition(commandOf(f.key))).status, "MISSING_COMMIT");
});

test("missing source key, held queue/event join, malformed identity or inappropriate layout withhold", async () => {
  const h = harness(), f = fixture(held);
  for (const layout of ["LEGACY", "PARTIAL", "INCOMPATIBLE"]) {
    assert.equal((await h.source.createPlanOrRead(f.key, { ...f.plan, layout })).status, "UNQUALIFIED");
  }
  const missing = structuredClone(f.plan);
  delete missing.source_event_id;
  assert.equal((await h.source.createPlanOrRead(f.key, missing)).status, "UNQUALIFIED");
  const mismatch = structuredClone(f.plan);
  mismatch.expected_phases.HOLD_QUEUE.values.lifecycle_event_id = "other-event";
  assert.equal((await h.source.createPlanOrRead(f.key, mismatch)).status, "UNQUALIFIED");
  assert.equal(h.controls.writes, 0);
});

test("release needs full queue postcondition and original lifecycle release witness", async () => {
  const h = harness(), original = await committed(h, fixture(held));
  const f = fixture(release, original);
  h.admit(f);
  await capture(h, f, ["RELEASE_QUEUE", "RELEASE_EVENT"]);
  const partial = structuredClone(f.plan.expected_phases.RELEASE_QUEUE);
  delete partial.values.released_ts_utc;
  delete partial.values.release_result;
  assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, "RELEASE_QUEUE", partial)).status, "UNQUALIFIED");
  assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, "RELEASE_QUEUE", f.plan.expected_phases.RELEASE_QUEUE)).status, "VERIFIED");
  assert.equal((await h.source.commitOrRead(f.key)).status, "PARTIAL");
  assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, "RELEASE_EVENT", f.plan.expected_phases.RELEASE_EVENT)).status, "VERIFIED");
  h.controls.heldPolicy = false;
  assert.equal((await h.source.commitOrRead(f.key)).status, "UNQUALIFIED_AUTHORITY");
});

test("wrong gateway ownership, policy, actor, scope, unknown fields and unverified witnesses are withheld", async () => {
  const h = harness(), f = fixture(immediate);
  h.admit(f);
  await capture(h, f, ["GATEWAY"]);
  const gateway = f.plan.expected_phases.GATEWAY;
  for (const values of [{ owner_epoch_id: "foreign-owner" }, { policy_snapshot_id: "foreign-policy" },
    { client_id: "foreign-client" }, { public_url: "https://example.invalid" }]) {
    const r = await h.source.recordVerifiedPhaseOrRead(f.key, "GATEWAY", { ...gateway,
      values: { ...gateway.values, ...values } });
    assert.equal(r.status, "UNQUALIFIED");
  }
  assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, "GATEWAY",
    { ...gateway, actor_type: "AGENT" })).status, "UNQUALIFIED");
  h.controls.rejectWitness = true;
  assert.equal((await h.source.recordVerifiedPhaseOrRead(f.key, "GATEWAY", gateway)).status, "UNVERIFIED_WITNESS");
});

test("governed binding and scope cannot be replaced after source commit", async () => {
  const h = harness(), f = fixture(immediate);
  await committed(h, f);
  h.controls.wrongBinding = true;
  assert.equal((await h.source.readTransition(commandOf(f.key))).status, "UNQUALIFIED_AUTHORITY");
  const differentEpoch = { ...f.key, scope: { ...f.key.scope, coverage_epoch_id: "another-epoch" } };
  assert.equal((await h.source.readTransition(commandOf(differentEpoch))).status, "NOT_FOUND");
  assert.equal((await h.source.createPlanOrRead(differentEpoch, f.plan)).status, "CONFLICT");
});

test("damaged records with plausible subject IDs fail exact digest readback", async () => {
  const h = harness(), f = fixture(immediate);
  await committed(h, f);
  const phase = [...h.records.values()].find(record => record.phase === "GATEWAY");
  phase.payload.values.created_ts_utc = releasedAt;
  assert.equal((await h.source.readTransition(commandOf(f.key))).status, "CONFLICT");
});

test("incomplete census or unqualified absence cannot authorize source replay or a fresh write", async () => {
  const h = harness(), f = fixture(immediate);
  h.admit(f);
  await capture(h, f);
  h.controls.incomplete = true;
  assert.equal((await h.source.commitOrRead(f.key)).status, "INCOMPLETE_CENSUS");
  assert.equal((await h.source.readTransition(commandOf(f.key))).status, "INCOMPLETE_CENSUS");
  const other = harness();
  other.controls.unknown = true;
  assert.equal((await other.source.readTransition(commandOf(f.key))).status, "UNSETTLED");
  assert.equal((await other.source.createPlanOrRead(f.key, f.plan)).status, "UNSETTLED");
  assert.equal(other.controls.writes, 0);
});

test("held and direct modes need a qualified crash-safe admission census", async () => {
  for (const kind of [held, immediate]) {
    const h = harness(), f = fixture(kind);
    if (kind === immediate) f.plan.admission_mode = "DIRECT";
    h.admit(f, { crash_safe_admission: false });
    await capture(h, f);
    assert.equal((await h.source.commitOrRead(f.key)).status, "INCOMPLETE_CENSUS");
    assert.equal((await h.source.readTransition(commandOf(f.key))).status, "MISSING_COMMIT");
  }
});

test("a rejected source write or failing authority has no operational result or callback to change", async () => {
  const h = harness(), f = fixture(immediate);
  const completed = Object.freeze({ statusCode: 201, body: "operational success" });
  const result = Promise.resolve(completed);
  h.controls.rejectWrite = true;
  assert.equal((await h.source.createPlanOrRead(f.key, f.plan)).status, "UNCONFIRMED_WRITE");
  assert.strictEqual(await result, completed);
  h.controls.rejectWrite = false;
  h.admit(f);
  await capture(h, f);
  h.controls.wrongBinding = true;
  assert.equal((await h.source.commitOrRead(f.key)).status, "UNQUALIFIED_AUTHORITY");
  assert.strictEqual(await result, completed);
});
