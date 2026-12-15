const test = require("node:test");
const assert = require("node:assert/strict");
const { projectNetlifyFacts, buildNetlifyProducerBatch } = require("../netlify/functions/_shared/netlify-intake-release-analytics");
const { sha256Hex } = require("../netlify/functions/_shared/analytics-contract");
const { classifyLeadLogLayout, projectIntakeLeadRow, releaseIdentityProjection } = require("../netlify/functions/_shared/leadlog-identity-projection");
const headers = require("./fixtures/leadlog-active-headers.json");

const scope = { environment: "UAT", client_id: "CLIENT-1", coverage_epoch_id: "EPOCH-1", source_id: "NETLIFY_INTAKE" };
const timestamp = "2026-12-15T10:00:00.000Z";
const subject = { environment: "UAT", client_id: "CLIENT-1", lead_id: "L-1", lifecycle_id: "L-1", policy_snapshot_id: "ps-1" };
const acceptance = { ...subject, intake_mode: "IMMEDIATE", accepted_ts_utc: timestamp,
  lifecycle_opened_ts_utc: timestamp, authoritative_acceptance_record_id: "INTAKE-1",
  intake_source_reference: "SRC-1", authoritative_lifecycle_record_id: "OPEN-1" };
const assignment = { ...subject, assignment_id: "as-1", assignment_sequence: 1, owner_epoch_id: "oe-1",
  agent_id_snapshot: "AGENT-1", assigned_agent_id: "AGENT-1", assignment_ts_utc: timestamp,
  authoritative_acceptance_record_id: "INTAKE-1" };
const gateway = { ...assignment, gateway_id: "gw-1", gateway_context: "INITIAL_RESPONSE_GATEWAY",
  created_ts_utc: timestamp, expires_ts_utc: "", gateway_correlation_hash: "a".repeat(64),
  token: "SecretGatewayToken", short_code: "SecretCode" };
const immediate = { kind: "IMMEDIATE_INTAKE", acceptance, assignment, gateway };
const held = { kind: "HELD_INTAKE", acceptance: { ...acceptance, intake_mode: "HOLD", release_id: "REL-1" } };
const released = { kind: "AFTER_HOURS_RELEASE", acceptance: held.acceptance, assignment, gateway,
  release: { ...subject, release_id: "REL-1", assignment_id: "as-1", assigned_agent_id: "AGENT-1",
    released_ts_utc: timestamp, status: "RELEASED", release_result: "RELEASED_TO_AGENT" } };

test("named identity writes leave physical columns 63–74 blank and keep legacy layouts compatible", () => {
  const prefix = Array(62).fill("");
  prefix[0] = "L-1";
  const identity = { lifecycle_id: "L-1", policy_snapshot_id: "ps-1", assignment_id: "as-1",
    owner_epoch_id: "oe-1", assignment_sequence: 1, agent_id_snapshot: "AGENT-1" };
  assert.deepEqual(projectIntakeLeadRow(prefix, headers, identity).slice(62, 74), Array(12).fill(""));
  assert.deepEqual(projectIntakeLeadRow(prefix, headers, identity).slice(74),
    ["L-1", "as-1", 1, "oe-1", "AGENT-1", "ps-1"]);
  assert.deepEqual(projectIntakeLeadRow(prefix, headers, subject).slice(74), ["L-1", "", "", "", "", "ps-1"]);
  assert.deepEqual(projectIntakeLeadRow(prefix, headers.slice(0, 74), identity), prefix);
  assert.throws(() => projectIntakeLeadRow(prefix, headers.slice(0, 74), identity, { requireIdentity: true }), /Unsupported/);
  assert.throws(() => projectIntakeLeadRow(prefix, headers.slice(0, 79), identity), /Unsupported/);
  assert.deepEqual(releaseIdentityProjection(headers, identity), identity);
  assert.deepEqual(releaseIdentityProjection(headers.slice(0, 74), null), {});
  assert.throws(() => releaseIdentityProjection(headers.slice(0, 74), identity), /Unsupported/);
  assert.throws(() => releaseIdentityProjection(headers.filter(name => name !== "assignment_sequence"), null), /Unsupported/);
  assert.throws(() => projectIntakeLeadRow(prefix, [...headers, "lifecycle_id"], subject), /Unsupported/);
  assert.equal(classifyLeadLogLayout([...headers.slice(0, 74), " Lifecycle_ID "]).kind, "INVALID");
  assert.equal(classifyLeadLogLayout(headers.filter(name => name !== "trace_id")).kind, "INVALID");
});

test("held intake opens the lifecycle; immediate intake adds initial assignment and gateway; release does not reopen", () => {
  const types = evidence => projectNetlifyFacts(scope, evidence).map(x => x.record_type);
  assert.deepEqual(types(held), ["LEAD_ACCEPTED", "LIFECYCLE_OPENED"]);
  assert.deepEqual(types(immediate), ["LEAD_ACCEPTED", "LIFECYCLE_OPENED", "ASSIGNMENT_CREATED", "GATEWAY_CREATED"]);
  assert.deepEqual(types(released), ["ASSIGNMENT_CREATED", "GATEWAY_CREATED"]);
  const output = JSON.stringify(projectNetlifyFacts(scope, released));
  assert.doesNotMatch(output, /SecretGatewayToken|SecretCode|NOTIFICATION_/);
});

test("release assignment write carries named identity and skips unrelated LeadLog cells", async () => {
  const releaseHandler = require("../netlify/functions/release-lead");
  let update;
  await releaseHandler._test.updateLeadLogAfterReleaseAssignment({
    sheets: { spreadsheets: { values: { update(request) { update = request; } } } },
    spreadsheetId: "synth", leadLogHeaders: headers, leadLogRowNumber: 2,
    assignedAgentId: "AGENT-1", nowUtc: timestamp, assignmentIdentity: assignment
  });
  const row = update.requestBody.values[0];
  assert.equal(update.range, "LeadLog_Active!A2:CB2");
  assert.equal(row[headers.indexOf("assignment_id")], "as-1");
  assert.equal(row[headers.indexOf("assignment_ts_utc")], timestamp);
  for (const name of ["full_name", "notes", "property_state", "admin_resolution_status"]) {
    assert.equal(row[headers.indexOf(name)], null);
  }
});

test("bound replay preserves exact sequence, event IDs, timestamps and hashes", () => {
  const facts = projectNetlifyFacts(scope, released);
  const allocation = { ...scope, projection_sha256: sha256Hex(facts), batch_id: "BATCH-1", first_source_sequence: 10 };
  const first = buildNetlifyProducerBatch({ scope, evidence: released, allocation });
  const replay = buildNetlifyProducerBatch({ scope, evidence: structuredClone(released), allocation });
  assert.deepEqual(first, replay);
  assert.deepEqual(first.records.map(x => x.source_sequence), [10, 11]);
  assert.ok(first.records.every(x => x.event_id && x.fact_hash && x.event_ts_utc === timestamp));
  assert.throws(() => buildNetlifyProducerBatch({ scope, evidence: immediate, allocation }), /UNBOUND/);
  assert.throws(() => buildNetlifyProducerBatch({ scope, evidence: released }), /UNBOUND/);
});

test("legacy blanks, uncommitted releases and conflicting authoritative identities produce no facts", () => {
  assert.throws(() => projectNetlifyFacts(scope, { ...held, acceptance: { ...held.acceptance, lifecycle_id: "" } }), /UNBOUND/);
  assert.throws(() => projectNetlifyFacts(scope, { ...released, release: { ...released.release, status: "PROCESSING" } }), /NOT_BOUND/);
  assert.throws(() => projectNetlifyFacts(scope, { ...released, release: { ...released.release, environment: "PRODUCTION" } }), /SUBJECT_MISMATCH/);
  assert.throws(() => projectNetlifyFacts(scope, { ...immediate, gateway: { ...gateway, owner_epoch_id: "other" } }), /GATEWAY_MISMATCH/);
  assert.throws(() => projectNetlifyFacts(scope, { ...immediate, assignment: { ...assignment, assignment_sequence: 2 } }), /GATEWAY_MISMATCH/);
});
