"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { createNetlifyAnalyticsIntegration } = require("../netlify/functions/_shared/netlify-analytics-integration");
const contract = require("../netlify/functions/_shared/analytics-contract");
const { projectNetlifyFacts } = require("../netlify/functions/_shared/netlify-intake-release-analytics");
const { base64UrlHmac, responseFactHashObject, responseSigningObject, requestSigningObject } =
  require("../netlify/functions/_shared/analytics-auth");
const fixtures = require("./fixtures/analytics/netlify/immutable-boundaries.json");
const requestFixture = require("./fixtures/analytics/gas/signed-request.json");
const responseFixture = require("./fixtures/analytics/gas/signed-response.json");

// The fixture-only GAS reference is supplied out of the separate pinned repository.
const gasPath = path.resolve(process.env.EP_RESERVATION_FIXTURE || "");
const gasBytes = readFileSync(gasPath);
assert.equal(createHash("sha1").update("blob " + gasBytes.length + "\0").update(gasBytes).digest("hex"),
  "6e218881fa62c3fd7b75229521dc37651dfd86ef");
const { createNetlifyReservation } = require(gasPath);

const stamp = "2026-12-18T00:10:00.000Z";
const scope = fixtures.held.scope;
const config = {
  url: "https://example.invalid/fixture", environment: "UAT", issuer: "fixture-netlify",
  sourceId: "NETLIFY_INTAKE", requestKeyId: "fixture-req-key", requestSecret: "synthetic-request",
  responseKeyId: "fixture-res-key", responseSecret: "synthetic-response"
};

function key(binding) { return { scope: binding.scope, transition_key: binding.transition_key }; }

function receipt(envelope, changes = {}) {
  const r = envelope.request;
  const result = { ...responseFixture, contract_version: r.contract_version, schema_version: r.schema_version,
    environment: envelope.auth.environment, intended_issuer: envelope.auth.issuer,
    request_id: r.request_id, batch_id: r.batch_id, client_id: r.client_id,
    coverage_epoch_id: r.coverage_epoch_id, source_id: r.source_id,
    first_source_sequence: r.first_source_sequence, last_source_sequence: r.last_source_sequence,
    committed_batch_count: r.batch_count, first_ledger_sequence_no: 1, last_ledger_sequence_no: r.batch_count + 1,
    committed_source_watermark: r.last_source_sequence, server_ts_utc: stamp,
    result: "COMMITTED", duplicate: false, retryable: false, error_code: null, receipt_id: "fixture-receipt",
    response_key_id: config.responseKeyId, ...changes };
  result.response_fact_hash = contract.sha256Hex(responseFactHashObject(result));
  result.response_signature = base64UrlHmac(config.responseSecret, responseSigningObject(result));
  return result;
}

function setup() {
  const inputs = structuredClone(fixtures);
  const state = { qualified: true, scope, openings: [], earlier_writes_settled: true,
    prefix: { kind: "VERIFIED_EMPTY", verified: true, last_sequence: 0, event_keys: [] },
    submission_gate: { qualified: true, client_complete: true, verified_through: 0,
      prefix_last: 0, confirmed_manifest_sha256: [] } };
  const calls = { source: 0, reserve: 0, read: 0, append: 0, submissions: [] };
  const controls = {};
  let entered = false;
  const find = query => Object.values(inputs).find(value =>
    contract.canonicalize(value.transition_key) === contract.canonicalize(query.transition_key));
  const journal = createNetlifyReservation({ contract, now: () => stamp,
    authority: {
      verifyScope: candidate => ({ qualified: true, issuer: config.issuer, scope: candidate }),
      verifyBinding(query) {
        const binding = Object.values(fixtures).find(value =>
          contract.canonicalize(value.transition_key) === contract.canonicalize(query.transition_key));
        return { qualified: Boolean(binding), scope, issuer: config.issuer, transition_key: query.transition_key,
          snapshot_refs: binding?.snapshot_refs, held_policy_bound: true,
          ordered_facts: binding && projectNetlifyFacts(scope, binding.evidence),
          epoch: { binding_ref: binding?.epoch_binding_ref, from_utc: "2026-12-17T00:00:00.000Z", until_utc: null } };
      }
    },
    storage: {
      withFence(candidate, fn) {
        if (entered) return { status: "BUSY" };
        assert.deepEqual(candidate, scope);
        entered = true;
        try {
          return fn({ qualified: true, read: () => structuredClone(state), appendAtomic(rows) {
            calls.append++;
            if (controls.compete) controls.compete();
            if (controls.partial) {
              state.openings.push(rows[0]);
              throw new Error("fixture partial");
            }
            state.openings.push(...rows);
            return { status: "APPENDED" };
          } });
        } finally { entered = false; }
      }
    }
  });
  const deps = {
    source: { readTransition(req) { calls.source++; return controls.sourceThrow ? Promise.reject(new Error("fixture")) : find(req); } },
    allocator: {
      reserveOrRead(req) {
        calls.reserve++;
        const result = journal.reserveOrRead(req);
        if (controls.lostAllocation) throw new Error("fixture lost allocation");
        if (controls.tamper && result.reservation) controls.tamper(result.reservation);
        return result;
      },
      readReservation(req) { calls.read++; return journal.readReservation(req); }
    },
    writer: { submit(envelope) {
      calls.submissions.push(envelope);
      if (controls.lostWrite) throw new Error("fixture lost writer reply");
      return controls.response ? controls.response(envelope) : receipt(envelope);
    } },
    config,
    resolveResponseKey: binding => binding.environment === scope.environment &&
      binding.intended_issuer === config.issuer && binding.source_id === scope.source_id &&
      binding.response_key_id === config.responseKeyId ? config.responseSecret : null,
    now: () => new Date(stamp)
  };
  return { api: createNetlifyAnalyticsIntegration(deps), deps, inputs, calls, controls, state, journal };
}

test("exact held, immediate and release batches preserve approved signed envelope and source semantics", async () => {
  for (const [name, types] of [
    ["held", ["LEAD_ACCEPTED", "LIFECYCLE_OPENED"]],
    ["immediate", ["LEAD_ACCEPTED", "LIFECYCLE_OPENED", "ASSIGNMENT_CREATED", "GATEWAY_CREATED"]],
    ["release", ["ASSIGNMENT_CREATED", "GATEWAY_CREATED"]]
  ]) {
    const f = setup();
    const result = await f.api.submitTransition(key(f.inputs[name]));
    assert.equal(result.status, "VERIFIED_RECEIPT");
    assert.equal(f.calls.append, 1);
    const [request] = f.calls.submissions;
    assert.deepEqual(Object.keys(request.request).sort(), Object.keys(requestFixture.request).sort());
    assert.deepEqual(request.request.payload.records.map(r => r.record_type), types);
    assert.equal(request.auth.signature, base64UrlHmac(config.requestSecret, requestSigningObject(request)));
    assert.equal(result.response.committed_batch_count, types.length);
  }
});

test("incomplete, conflicting, unsupported and legacy evidence withhold before allocation", async () => {
  for (const mutate of [
    x => { x.independently_enumerable = false; },
    x => { delete x.snapshot_refs.agent; },
    x => { x.layout = "LEGACY"; },
    x => { x.layout = "PARTIAL"; },
    x => { x.evidence.release.status = "CLAIMED"; },
    x => { x.evidence.gateway.owner_epoch_id = "another-owner"; },
    x => { delete x.evidence.acceptance; }
  ]) {
    const f = setup();
    const command = key(f.inputs.release);
    mutate(f.inputs.release);
    assert.equal((await f.api.submitTransition(command)).status, "WITHHELD");
    assert.equal(f.calls.reserve, 0);
    assert.equal(f.calls.submissions.length, 0);
  }
});

test("lost allocation and writer acknowledgements recover only by explicit immutable replay", async () => {
  const f = setup();
  const command = key(f.inputs.held);
  f.controls.lostAllocation = true;
  assert.deepEqual(await f.api.submitTransition(command), { status: "UNCONFIRMED", reason: "UNKNOWN_RESERVATION" });
  assert.equal(f.calls.read, 0);
  assert.equal(f.calls.submissions.length, 0);
  f.controls.sourceThrow = true;
  f.controls.lostWrite = true;
  assert.deepEqual(await f.api.replayReservation(command), { status: "UNCONFIRMED", reason: "UNKNOWN_SUBMISSION_RESULT" });
  f.controls.lostWrite = false;
  f.controls.response = env => receipt(env, { result: "DUPLICATE_COMMITTED", duplicate: true });
  assert.equal((await f.api.replayReservation(command)).status, "VERIFIED_RECEIPT");
  const [left, right] = f.calls.submissions;
  assert.deepEqual(left.request, right.request);
  assert.notEqual(left.auth.nonce, right.auth.nonce);
  assert.notEqual(left.auth.signature, right.auth.signature);
  assert.equal(f.calls.append, 1);
  assert.equal(f.calls.source, 1);
});

test("contending allocation, unconfirmed predecessor and a sequence gap withhold safely", async () => {
  const f = setup();
  let competing;
  f.controls.compete = () => {
    const b = f.inputs.immediate;
    const facts = projectNetlifyFacts(scope, b.evidence);
    competing = f.journal.reserveOrRead({ ...key(b), epoch_binding_ref: b.epoch_binding_ref, snapshot_refs: b.snapshot_refs,
      projection_sha256: contract.sha256Hex(facts), ordered_facts: facts });
  };
  assert.equal((await f.api.submitTransition(key(f.inputs.held))).status, "VERIFIED_RECEIPT");
  assert.equal(competing.status, "UNKNOWN_RESERVATION");
  delete f.controls.compete;
  assert.deepEqual(await f.api.submitTransition(key(f.inputs.immediate)), { status: "WITHHELD", reason: "OBLIGATION_UNCONFIRMED" });
  assert.equal(f.calls.submissions.length, 1);
  f.state.openings.splice(0, 2);
  assert.deepEqual(await f.api.replayReservation(key(f.inputs.immediate)), { status: "WITHHELD", reason: "SOURCE_SEQUENCE_GAP" });
  assert.equal(f.calls.append, 2);
});

test("partial opening and conflict cannot submit or reopen an obligation", async () => {
  const partial = setup();
  partial.controls.partial = true;
  assert.deepEqual(await partial.api.submitTransition(key(partial.inputs.held)), { status: "WITHHELD", reason: "INCOMPLETE_BATCH" });
  assert.equal(partial.calls.submissions.length, 0);
  const f = setup();
  assert.equal((await f.api.submitTransition(key(f.inputs.held))).status, "VERIFIED_RECEIPT");
  f.inputs.held.evidence.acceptance.intake_source_reference = "changed-source";
  assert.deepEqual(await f.api.submitTransition(key(f.inputs.held)), { status: "WITHHELD", reason: "CONFLICT" });
  assert.equal(f.calls.append, 1);
  assert.equal(f.calls.submissions.length, 1);
});

test("tampered immutable allocation never reaches the injected writer", async () => {
  for (const mutate of [x => { x.request.request_id = "changed"; }, x => { x.member_obligations.pop(); },
    x => { x.scope.coverage_epoch_id = "other-epoch"; }]) {
    const f = setup();
    f.controls.tamper = mutate;
    const outcome = await f.api.submitTransition(key(f.inputs.held));
    assert.equal(outcome.status, "UNCONFIRMED");
    assert.equal(f.calls.submissions.length, 0);
  }
});

test("signed rejection, mismatched scope, key, hash, signature or bounds never confirm", async () => {
  for (const make of [
    e => receipt(e, { result: "REJECTED", error_code: "INCOMPLETE_BATCH" }),
    e => receipt(e, { result: "DUPLICATE_COMMITTED", duplicate: false }),
    e => receipt(e, { schema_version: "99.0.0" }),
    e => receipt(e, { client_id: "other-client" }),
    e => receipt(e, { response_key_id: "wrong-key" }),
    e => ({ ...receipt(e), response_fact_hash: "f".repeat(64) }),
    e => ({ ...receipt(e), response_signature: "wrong" }),
    e => receipt(e, { committed_batch_count: 1 }),
    e => receipt(e, { last_ledger_sequence_no: 2 }),
    () => ({ ok: true })
  ]) {
    const f = setup();
    f.controls.response = make;
    assert.equal((await f.api.submitTransition(key(f.inputs.held))).status, "UNCONFIRMED");
    assert.equal(f.calls.append, 1);
    assert.equal(f.calls.submissions.length, 1);
  }
});

test("an already completed operational result stays independent of source, allocator and writer failure", async () => {
  const outcome = Object.freeze({ statusCode: 200, body: "synthetic-success" });
  const broken = () => { throw new Error("fixture unavailable"); };
  const f = setup();
  for (const failed of [{ source: { readTransition: broken } }, { allocator: { reserveOrRead: broken } },
    { writer: { submit: broken } }]) {
    const api = createNetlifyAnalyticsIntegration({ ...f.deps, ...failed });
    assert.equal(await api.preserveCompletedOutcome(outcome, key(f.inputs.held)), outcome);
  }
});

test("independently conflicting snapshot proof is rejected by the reservation boundary", async () => {
  const f = setup();
  f.inputs.release.snapshot_refs.agent.fact_hash = "d".repeat(64);
  assert.deepEqual(await f.api.submitTransition(key(f.inputs.release)),
    { status: "WITHHELD", reason: "UNQUALIFIED" });
  assert.equal(f.calls.append, 0);
  assert.equal(f.calls.submissions.length, 0);
});

test("a pending writer cannot delay or replace an already completed outcome", async () => {
  const f = setup();
  const outcome = Object.freeze({ statusCode: 201 });
  let finish;
  let entered;
  const writerEntered = new Promise(resolve => { entered = resolve; });
  const api = createNetlifyAnalyticsIntegration({ ...f.deps, writer: { submit() {
    return new Promise(resolve => { finish = resolve; entered(); });
  } } });
  assert.equal(await api.preserveCompletedOutcome(outcome, key(f.inputs.held)), outcome);
  await writerEntered;
  finish({ ok: true });
});
