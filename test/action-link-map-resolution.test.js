const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const handlerPath = require.resolve("../netlify/functions/handle-action");
const handlerSource = fs.readFileSync(handlerPath, "utf8");
const headers = [
  "short_code", "token", "gateway_context", "selected_action", "lead_id", "client_id",
  "lead_data_spreadsheet_id", "assigned_agent_id", "expires_ts_utc", "is_active",
  "created_ts_utc", "used_ts_utc", "notes", "deactivated_ts_utc", "deactivation_reason", "trace_id",
  "lifecycle_id", "assignment_id", "assignment_sequence", "owner_epoch_id", "agent_id_snapshot",
  "policy_snapshot_id", "gateway_id", "action_attempt_id", "operational_action_record_id"
];
const gridRow = values => ({ values: values.map(formattedValue => ({ formattedValue })) });
const gateway = (code, context = "INITIAL_RESPONSE_GATEWAY", active = "TRUE") =>
  gridRow([code, "", context, "", "L-TEST", "C-TEST", "synthetic-lead-sheet", "A-TEST", "", active]);

function harness(rows, alter = () => {}) {
  const effects = { claims: 0, writes: 0, handoffs: [], leadReads: 0 };
  const sheets = { spreadsheets: {
    async get(options) {
      assert.deepEqual(Array.from(options.ranges), ["'ActionLinkMap'!A:Y"]);
      const data = { spreadsheetId: options.spreadsheetId, sheets: [{
        properties: { title: "ActionLinkMap", sheetType: "GRID", gridProperties: { rowCount: 15000, columnCount: 26 } },
        data: [{ rowData: rows }]
      }] };
      alter(data);
      return { data };
    },
    values: {
      async get() { effects.leadReads++; return { data: { values: [
        ["lead_id", "client_id", "full_name", "phone"], ["L-TEST", "C-TEST", "Synthetic", "+12025550123"]
      ] } }; },
      async batchUpdate() { effects.writes++; },
      async update() { effects.writes++; },
      async append() { effects.writes++; }
    }
  } };
  const sandbox = {
    exports: {}, console: { log() {}, error() {} },
    require: name => name === "googleapis" ? { google: {
      auth: { GoogleAuth: class {} }, sheets: () => sheets
    } } : require(require.resolve(name, { paths: [path.dirname(handlerPath)] })),
    process: { env: { GOOGLE_SERVICE_ACCOUNT: "{}", MAKE_INITIAL_RESPONSE_WEBHOOK_URL: "https://example.invalid/initial",
      MAKE_OUTCOME_RESPONSE_WEBHOOK_URL: "https://example.invalid/outcome" } },
    fakeClaimStore: async () => ({ async set() { effects.claims++; return { modified: true }; } }),
    fetch: async (url, options) => {
      effects.handoffs.push([url, JSON.parse(options.body)]);
      return { ok: true, status: 200, text: async () => "ok" };
    }
  };
  vm.runInNewContext(handlerSource + "\ngetGatewayActionClaimStore = fakeClaimStore;", sandbox);
  return { effects, call: (shortCode, extra = {}) => sandbox.exports.handler({
    httpMethod: "POST", queryStringParameters: { short_code: shortCode, selected_action: "REASSIGN" }, ...extra
  }) };
}

function noEffects(effects) {
  assert.deepEqual(effects, { claims: 0, writes: 0, handoffs: [], leadReads: 0 });
}

test("legacy mixed-case link remains usable past row 10,000 with blank identity/expiry", async () => {
  const rows = [gridRow(headers.slice(0, 16)), ...Array.from({ length: 10000 }, () => ({})), gateway(" AbC123 ")];
  const { call, effects } = harness(rows);
  assert.equal((await call("AbC123")).statusCode, 200);
  assert.equal(effects.claims, 1);
  assert.equal(effects.writes, 1);
  assert.equal(effects.handoffs[0][0], "https://example.invalid/initial");
  assert.equal(effects.handoffs[0][1].short_code, "AbC123");
  assert.equal(effects.handoffs[0][1].assignment_id, "");
});

test("outcome gateway resolves with the original case and original handoff", async () => {
  const { call, effects } = harness([gridRow(headers), gateway("AbC123", "OUTCOME_GATEWAY")]);
  const response = await call("AbC123", { queryStringParameters: {
    short_code: "AbC123", selected_action: "CONTACTED_SET_APPOINTMENT"
  } });
  assert.equal(response.statusCode, 200);
  assert.equal(effects.claims, 1);
  assert.equal(effects.handoffs[0][0], "https://example.invalid/outcome");
});

test("wrong case, missing code, exact duplicate and folded duplicate fail before side effects", async () => {
  for (const [code, tail] of [
    ["abc123", [gateway("AbC123")]], ["Absent", [gateway("AbC123")]],
    ["AbC123", [gateway("AbC123"), gateway(" AbC123 ", "OUTCOME_GATEWAY", "FALSE")]],
    ["AbC123", [gateway("AbC123"), ...Array.from({ length: 10000 }, () => ({})), gateway(" ABC123 ")]]
  ]) {
    for (const httpMethod of ["GET", "POST"]) {
      const { call, effects } = harness([gridRow(headers), ...tail]);
      assert.match((await call(code, { httpMethod })).body, /Link expired or invalid/);
      noEffects(effects);
    }
  }
});

test("missing, malformed or inconsistent grid reads fail closed before any side effects", async () => {
  const block = data => data.sheets[0].data[0];
  for (const alter of [
    data => { data.sheets = []; }, data => { delete block(data).rowData; },
    data => { block(data).startRow = 1; }, data => { block(data).startColumn = 1; },
    data => { data.sheets[0].data.push({}); }, data => { data.spreadsheetId = "wrong"; },
    data => { block(data).rowData[0].values[11] = { formattedValue: "notes" }; },
    data => { block(data).rowData[1] = null; },
    data => { block(data).rowData[1].values[0] = { effectiveValue: { errorValue: {} } }; },
    data => { block(data).rowData[1].values[9] = {}; }
  ]) {
    const { call, effects } = harness([gridRow(headers), gateway("AbC123")], alter);
    assert.equal((await call("AbC123")).statusCode, 503);
    noEffects(effects);
  }
});

test("unsupported context with a stored action fails closed on GET and POST", async () => {
  const row = gateway("AbC123", "UNSUPPORTED_GATEWAY");
  row.values[3] = { formattedValue: "CALL_NOW" };
  for (const httpMethod of ["GET", "POST"]) {
    const { call, effects } = harness([gridRow(headers), row]);
    const response = await call("AbC123", { httpMethod });
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /Link expired or invalid/);
    noEffects(effects);
  }
});

test("administrator gateway renders on GET and cannot dispatch through direct POST", async () => {
  const { call, effects } = harness([gridRow(headers), gateway("AbC123", "ADMIN_ESCALATION_GATEWAY")]);
  const rejected = await call("AbC123");
  assert.equal(rejected.statusCode, 200);
  assert.match(rejected.body, /Link expired or invalid/);
  noEffects(effects);

  const rendered = await call("AbC123", { httpMethod: "GET" });
  assert.equal(rendered.statusCode, 200);
  assert.match(rendered.body, /Administrator Review/);
  assert.doesNotMatch(rendered.body, /<form/);
  assert.deepEqual(effects, { claims: 0, writes: 0, handoffs: [], leadReads: 1 });
});
