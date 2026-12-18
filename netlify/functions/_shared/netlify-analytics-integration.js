"use strict";

const { projectNetlifyFacts, SOURCE_ID } = require("./netlify-intake-release-analytics");
const { buildEvent, canonicalize, sha256Hex, CONTRACT_VERSION, SCHEMA_VERSION } = require("./analytics-contract");
const { createRequestEnvelope, preserveOperationalOutcome } = require("./analytics-client");
const { verifyResponse } = require("./analytics-auth");

const factTypes = {
  HELD_INTAKE: ["LEAD_ACCEPTED", "LIFECYCLE_OPENED"],
  IMMEDIATE_INTAKE: ["LEAD_ACCEPTED", "LIFECYCLE_OPENED", "ASSIGNMENT_CREATED", "GATEWAY_CREATED"],
  AFTER_HOURS_RELEASE: ["ASSIGNMENT_CREATED", "GATEWAY_CREATED"]
};
const scopeFields = ["environment", "client_id", "coverage_epoch_id", "source_id"];
// Match the reviewed GAS PR9 buildManifest identity convention.
const reservationConvention = "EP_NETLIFY_TRANSITION_RESERVATION_V1";
const deriveReservationId = (domain, value) =>
  domain + "_" + sha256Hex([reservationConvention, domain, value]);
const id = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const same = (left, right) => canonicalize(left) === canonicalize(right);
const copy = value => JSON.parse(canonicalize(value));

function canonicalUtcTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validSnapshots(refs, kind) {
  const names = kind === "HELD_INTAKE" ? ["policy"] : ["policy", "agent"];
  return refs && Object.keys(refs).length === names.length && names.every(name => {
    const ref = refs[name];
    return ref && Object.keys(ref).length === 2 &&
      typeof ref.event_key === "string" && ref.event_key.length > 0 && hash(ref.fact_hash);
  });
}

function validCommand({ scope, transition_key: key }, config) {
  return scope && Object.keys(scope).length === scopeFields.length &&
    scopeFields.every(field => Object.hasOwn(scope, field)) &&
    ["UAT", "PRODUCTION"].includes(scope.environment) && scope.environment === config.environment &&
    scope.source_id === SOURCE_ID && config.sourceId === SOURCE_ID && id(config.issuer) &&
    id(scope.client_id) && id(scope.coverage_epoch_id) && key && Object.keys(key).length === 2 &&
    typeof key.kind === "string" && Object.hasOwn(factTypes, key.kind) && id(key.authoritative_record_id);
}

function removeEventMetadata(record) {
  const { schema_version, contract_version, event_key, event_id, fact_hash, source_sequence, ...fact } = record;
  return fact;
}

function validReservation(saved, command, expected) {
  const { scope, transition_key: key } = command;
  if (!saved || !same(saved.scope, scope) || !same(saved.transition_key, key) ||
      !id(saved.epoch_binding_ref) || !validSnapshots(saved.snapshot_refs, key.kind)) return false;

  const { request, member_obligations: members } = saved;
  const records = request?.payload?.records;
  const types = factTypes[key.kind];
  const first = saved.first_source_sequence;
  const identity = { scope, transition_key: key };
  const reservationId = deriveReservationId("res", identity);
  if (!positive(first) || !positive(saved.last_source_sequence) ||
      saved.last_source_sequence !== first + types.length - 1 || saved.batch_count !== types.length ||
      saved.reservation_id !== reservationId ||
      saved.request_id !== deriveReservationId("req", identity) ||
      saved.batch_id !== deriveReservationId("batch", identity) ||
      !Array.isArray(records) || records.length !== types.length ||
      !Array.isArray(members) || members.length !== types.length ||
      saved.payload_sha256 !== sha256Hex(request.payload)) return false;

  const facts = records.map(removeEventMetadata);
  if (saved.projection_sha256 !== sha256Hex(facts) ||
      (expected && (!same(facts, expected.ordered_facts) ||
        !same(saved.snapshot_refs, expected.snapshot_refs) ||
        saved.epoch_binding_ref !== expected.epoch_binding_ref))) return false;

  return records.every((record, index) => {
    const member = members[index];
    const sequence = first + index;
    return record.record_type === types[index] && record.actor_type === "SYSTEM" &&
      record.source_correlation_id === key.authoritative_record_id &&
      scopeFields.every(field => record[field] === scope[field]) &&
      record.source_sequence === sequence && same(record, buildEvent({ ...facts[index], source_sequence: sequence })) &&
      member && member.obligation_id === deriveReservationId("obl", [reservationId, index + 1]) &&
      member.source_sequence === sequence &&
      member.event_key === record.event_key && member.fact_hash === record.fact_hash;
  });
}

function verifiedCommit(response, envelope, resolveResponseKey) {
  verifyResponse(response, envelope, resolveResponseKey);
  const request = envelope.request;
  const committed = response.result === "COMMITTED" || response.result === "DUPLICATE_COMMITTED";
  return committed && response.contract_version === CONTRACT_VERSION &&
    response.schema_version === SCHEMA_VERSION && id(response.receipt_id) &&
    canonicalUtcTimestamp(response.server_ts_utc) &&
    response.duplicate === (response.result === "DUPLICATE_COMMITTED") &&
    response.retryable === false && response.error_code === null &&
    response.committed_batch_count === request.batch_count &&
    positive(response.first_ledger_sequence_no) && positive(response.last_ledger_sequence_no) &&
    response.last_ledger_sequence_no - response.first_ledger_sequence_no === request.batch_count &&
    positive(response.committed_source_watermark) &&
    response.committed_source_watermark >= request.last_source_sequence;
}

function createNetlifyAnalyticsIntegration({ source, allocator, writer, config, resolveResponseKey, now }) {
  const withheld = reason => ({ status: "WITHHELD", reason });
  const unconfirmed = reason => ({ status: "UNCONFIRMED", reason });

  async function deliver(command, replay) {
    let stage = "SOURCE";
    try {
      const frozenCommand = copy(command);
      if (!validCommand(frozenCommand, config)) return withheld("UNQUALIFIED");
      const { scope, transition_key } = frozenCommand;
      let input;
      if (!replay) {
        const binding = await source.readTransition(copy(frozenCommand));
        if (binding?.qualified !== true || binding.independently_enumerable !== true ||
            binding.layout !== "COMPLETE" || !same(binding.scope, scope) ||
            !same(binding.transition_key, transition_key) ||
            !id(binding.epoch_binding_ref) || !validSnapshots(binding.snapshot_refs, transition_key.kind) ||
            binding.evidence?.kind !== transition_key.kind) return withheld("UNQUALIFIED");
        const evidence = copy(binding.evidence);
        const facts = projectNetlifyFacts(scope, evidence);
        if (!facts.every(fact => fact.source_correlation_id === transition_key.authoritative_record_id)) {
          return withheld("UNQUALIFIED");
        }
        input = copy({ scope, transition_key, epoch_binding_ref: binding.epoch_binding_ref,
          snapshot_refs: binding.snapshot_refs, projection_sha256: sha256Hex(facts), ordered_facts: facts });
      }

      stage = "ALLOCATION";
      const result = replay ? await allocator.readReservation(copy(frozenCommand))
        : await allocator.reserveOrRead(copy(input));
      if (!(replay ? result?.status === "EXISTING" :
        ["RESERVED", "EXISTING"].includes(result?.status))) {
        if (["CONFLICT", "UNQUALIFIED", "SOURCE_SEQUENCE_GAP", "INCOMPLETE_BATCH", "NOT_FOUND"].includes(result?.status)) {
          return withheld(result.status);
        }
        return unconfirmed("UNKNOWN_RESERVATION");
      }
      if (result.submission_status !== "EARLIER_OBLIGATIONS_CONFIRMED") return withheld("OBLIGATION_UNCONFIRMED");
      const saved = copy(result.reservation);
      if (!validReservation(saved, frozenCommand, input)) return unconfirmed("INVALID_RESERVATION");
      const envelope = createRequestEnvelope({ config, clientId: scope.client_id, coverageEpochId: scope.coverage_epoch_id,
        batchId: saved.batch_id, requestId: saved.request_id, firstSourceSequence: saved.first_source_sequence,
        records: saved.request.payload.records, now: now() });
      if (!same(saved.request, envelope.request)) return unconfirmed("INVALID_RESERVATION");

      stage = "SUBMISSION";
      const response = copy(await writer.submit(copy(envelope)));
      if (!verifiedCommit(response, envelope, resolveResponseKey)) {
        return unconfirmed(response.result === "REJECTED" ? "WRITER_REJECTED" : "INVALID_COMMIT_RECEIPT");
      }
      // This is the configured writer's attestation. Durable confirmation and coverage belong to GAS.
      return { status: "VERIFIED_RECEIPT", reservation_id: saved.reservation_id, response };
    } catch {
      if (stage === "SOURCE") return withheld("UNQUALIFIED");
      return unconfirmed(stage === "ALLOCATION" ? "UNKNOWN_RESERVATION" : "UNKNOWN_SUBMISSION_RESULT");
    }
  }

  return {
    submitTransition: command => deliver(command, false),
    replayReservation: command => deliver(command, true),
    preserveCompletedOutcome: (outcome, command) =>
      preserveOperationalOutcome(() => outcome, () => deliver(command, false))
  };
}

module.exports = { createNetlifyAnalyticsIntegration };
