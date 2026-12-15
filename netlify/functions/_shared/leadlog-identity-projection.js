const { LIFECYCLE_IDENTITY_FIELDS } = require("./lifecycle-identity");

const LEAD_LOG_RANGE = "LeadLog_Active!A1:CB10000";
const LEAD_LOG_HEADER_RANGE = "LeadLog_Active!A1:CB1";
const RELEASE_HEADERS = [
  "lead_id", "client_id", "lead_status", "trace_id", "assigned_agent_id",
  "assigned_timestamp", "assignment_ts_utc", "assignment_attempt_count", "last_updated_timestamp"
];

function classifyLeadLogLayout(headers, { intakePrefixLength } = {}) {
  const names = headers.map(header => String(header ?? "").trim().toLowerCase());
  const required = intakePrefixLength
    ? [[0, "lead_id"], [1, "client_id"], [15, "assigned_agent_id"], [19, "lead_status"],
        [22, "trace_id"], [intakePrefixLength - 1, "scenario_ended_ts_utc"]]
    : RELEASE_HEADERS.map(name => [headers.indexOf(name), name]);
  const exactUnique = (index, name) => index >= 0 && headers[index] === name &&
    names.indexOf(name) === index && names.lastIndexOf(name) === index;
  if (!required.every(([index, name]) => exactUnique(index, name)) ||
      (!intakePrefixLength && names.includes("routing_reason") &&
        !exactUnique(headers.indexOf("routing_reason"), "routing_reason"))) {
    return { kind: "INVALID" };
  }
  const columns = LIFECYCLE_IDENTITY_FIELDS.map(name => names.indexOf(name));
  if (columns.every(index => index === -1)) return { kind: "LEGACY" };
  if (!columns.every((index, i) => index >= (intakePrefixLength || 0) &&
      exactUnique(index, LIFECYCLE_IDENTITY_FIELDS[i]))) return { kind: "INVALID" };
  return { kind: "COMPLETE", columns };
}

function projectIntakeLeadRow(prefix, headers, identity, { requireIdentity = false } = {}) {
  const { kind, columns } = classifyLeadLogLayout(headers, { intakePrefixLength: prefix.length });
  if (kind === "LEGACY" && !requireIdentity) return [...prefix];
  if (kind !== "COMPLETE") throw new Error("Unsupported LeadLog identity layout for intake");
  const row = [...prefix];
  const end = Math.max(...columns);
  while (row.length <= end) row.push("");
  columns.forEach((index, i) => { row[index] = identity[LIFECYCLE_IDENTITY_FIELDS[i]] ?? ""; });
  return row;
}

function releaseIdentityProjection(headers, identity) {
  const { kind } = classifyLeadLogLayout(headers);
  if (kind === "INVALID" || (kind === "LEGACY" && identity)) {
    throw new Error("Unsupported LeadLog identity layout for release");
  }
  if (!identity) return {};
  return Object.fromEntries(LIFECYCLE_IDENTITY_FIELDS.map(name => [name, identity[name]]));
}

module.exports = { LEAD_LOG_RANGE, LEAD_LOG_HEADER_RANGE, classifyLeadLogLayout, projectIntakeLeadRow, releaseIdentityProjection };
