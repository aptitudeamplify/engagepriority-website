const { LIFECYCLE_IDENTITY_FIELDS } = require("./lifecycle-identity");

const LEAD_LOG_RANGE = "LeadLog_Active!A1:CB10000";
const LEAD_LOG_HEADER_RANGE = "LeadLog_Active!A1:CB1";

function identityColumns(headers) {
  const indexes = LIFECYCLE_IDENTITY_FIELDS.map(name => headers.indexOf(name));
  if (indexes.some((index, i) => index !== headers.lastIndexOf(LIFECYCLE_IDENTITY_FIELDS[i]))) {
    throw new Error("Ambiguous LeadLog identity header");
  }
  return indexes;
}

function projectIntakeLeadRow(prefix, headers, identity) {
  if (headers[0] !== "lead_id" || headers[1] !== "client_id" ||
      headers[19] !== "lead_status" || headers[prefix.length - 1] !== "scenario_ended_ts_utc") {
    throw new Error("Invalid LeadLog operational header projection");
  }
  const columns = identityColumns(headers);
  if (columns.some(index => index >= 0 && index < prefix.length)) {
    throw new Error("LeadLog identity overlaps operational columns");
  }
  // Older layouts may have no identity tail. Do not guess a destination or
  // write a partial identity into a partially installed tail.
  if (columns.some(index => index < 0)) return [...prefix];
  const row = [...prefix];
  const end = Math.max(...columns);
  while (row.length <= end) row.push("");
  columns.forEach((index, i) => { row[index] = identity[LIFECYCLE_IDENTITY_FIELDS[i]] ?? ""; });
  return row;
}

function releaseIdentityProjection(headers, identity) {
  if (!identity) return {};
  const columns = identityColumns(headers);
  if (columns.some(index => index < 0)) return {};
  return Object.fromEntries(LIFECYCLE_IDENTITY_FIELDS.map(name => [name, identity[name]]));
}

module.exports = { LEAD_LOG_RANGE, LEAD_LOG_HEADER_RANGE, projectIntakeLeadRow, releaseIdentityProjection };
