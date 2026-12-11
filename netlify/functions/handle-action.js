const { google } = require("googleapis");
const { createHash, randomUUID } = require("crypto");
const { createActionAttemptId } = require("./_shared/lifecycle-identity");

const GATEWAY_ACTION_CLAIM_STORE = "gateway-action-claims";

const MAKE_INITIAL_RESPONSE_WEBHOOK =
  process.env.MAKE_INITIAL_RESPONSE_WEBHOOK_URL;

const MAKE_OUTCOME_RESPONSE_WEBHOOK =
  process.env.MAKE_OUTCOME_RESPONSE_WEBHOOK_URL;

const ACTION_LINK_MAP_SHEET_ID = "1xNhypMirxoz9IjMWxO0H8gxNSqqavs2W17pzx8HiZfw";
const SHEET_ID = "18x83a1VZIZoXrjASqTNfKdzYi1gDKLQD4fgx5WbyoWQ";

const noCacheHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
  "Pragma": "no-cache",
  "Expires": "0",
  "Surrogate-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow"
};

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#039;");
}

function page(title, body) {
  return `<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body style="font-family: Arial; text-align:center; padding:40px;">
${body}
</body>
</html>`;
}

function errorPage(message) {
  return page("Error", `<h2>${escapeHtml(message)}</h2>`);
}

function temporaryUnavailablePage() {
  return page(
    "Temporary Unavailable",
    `<h2>Temporary Unavailable</h2>
     <p>EngagePriority is temporarily unable to load this secure action page. Please wait a moment and try the link again.</p>`
  );
}

function isSheetsQuotaOrTransientError(error) {
  const status = error?.response?.status || error?.code || error?.status;
  const message = String(error?.message || "").toLowerCase();

  return status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    message.includes("quota exceeded") ||
    message.includes("rate limit") ||
    message.includes("read requests per minute") ||
    message.includes("sheets.googleapis.com");
}

function rowsToObjects(rows) {
  const headers = rows[0] || [];

  return rows.slice(1).map(row => {
    const obj = {};
    headers.forEach((header, index) => {
      obj[header] = row[index];
    });
    return obj;
  });
}

function isExpired(expiresTsUtc) {
  const value = String(expiresTsUtc || "").trim();

  if (!value) {
    return false;
  }

  const expiresAt = new Date(value).getTime();

  if (!Number.isFinite(expiresAt)) {
    return true;
  }

  return expiresAt <= Date.now();
}

async function getSheetsClient() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT);

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"]
  });

  return google.sheets({ version: "v4", auth });
}

async function lookupActionLinkMapRow(sheets, shortCode) {
  const exactCode = String(shortCode || "").trim();
  if (!exactCode) return null;

  // One response covers every row in the gateway schema, without a fixed
  // row cap or a sequence of pages that can shift between requests.
  const res = await sheets.spreadsheets.get({
    spreadsheetId: ACTION_LINK_MAP_SHEET_ID,
    ranges: ["'ActionLinkMap'!A:Y"],
    fields: "spreadsheetId,sheets(properties(title,sheetType,gridProperties(rowCount,columnCount))," +
      "data(startRow,startColumn,rowData(values(formattedValue,effectiveValue(errorValue)))))"
  });

  const workbook = res?.data;
  const sheet = workbook?.sheets?.[0];
  const block = sheet?.data?.[0];
  const rows = block?.rowData;
  const { rowCount, columnCount } = sheet?.properties?.gridProperties || {};
  if (workbook?.spreadsheetId !== ACTION_LINK_MAP_SHEET_ID ||
      !Array.isArray(workbook.sheets) || workbook.sheets.length !== 1 ||
      sheet?.properties?.title !== "ActionLinkMap" || sheet.properties.sheetType !== "GRID" ||
      !Number.isSafeInteger(rowCount) || rowCount < 1 ||
      !Number.isSafeInteger(columnCount) || columnCount < 25 ||
      !Array.isArray(sheet.data) || sheet.data.length !== 1 ||
      (block?.startRow !== undefined && block.startRow !== 0) ||
      (block?.startColumn !== undefined && block.startColumn !== 0) ||
      !Array.isArray(rows) || rows.length < 1 || rows.length > rowCount) {
    throw actionLinkMapReadError();
  }

  const headers = actionLinkMapGridRow(rows[0]);
  const requiredHeaders = [
    "short_code", "gateway_context", "selected_action", "lead_id", "client_id",
    "lead_data_spreadsheet_id", "expires_ts_utc", "is_active", "used_ts_utc", "notes"
  ];
  const namedHeaders = headers.filter(Boolean);
  if (headers[0] !== "short_code" || headers[11] !== "used_ts_utc" || headers[12] !== "notes" ||
      new Set(namedHeaders.map(name => name.trim().toUpperCase())).size !== namedHeaders.length ||
      !requiredHeaders.every(name => headers.includes(name))) {
    throw actionLinkMapReadError();
  }

  // Trim + uppercase is for ambiguity detection only. It does not grant
  // case-insensitive access or change the code sent downstream.
  const comparisonCode = exactCode.toUpperCase();
  let matches = 0;
  let exactMatch = null;
  for (let index = 1; index < rows.length; index++) {
    const values = actionLinkMapGridRow(rows[index]);
    const code = (values[0] || "").trim();
    if (values.some((value, col) => value.trim() && (!code || !headers[col]))) {
      throw actionLinkMapReadError();
    }
    if (code.toUpperCase() !== comparisonCode) continue;
    matches++;
    if (code === exactCode) {
      exactMatch = {
        ...Object.fromEntries(headers.flatMap((name, col) => name ? [[name, values[col]]] : [])),
        _sheet_row_number: index + 1,
        _headers: headers
      };
    }
  }

  if (matches !== 1 || !exactMatch) return null;
  if (!String(exactMatch.gateway_context || "").trim() ||
      !["TRUE", "FALSE"].includes(String(exactMatch.is_active || "").trim().toUpperCase())) {
    throw actionLinkMapReadError();
  }
  return exactMatch;
}

function actionLinkMapReadError() {
  return Object.assign(new Error("ActionLinkMap response is incomplete or inconsistent."), {
    code: "ACTION_LINK_MAP_UNAVAILABLE"
  });
}

function actionLinkMapGridRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw actionLinkMapReadError();
  const values = row.values === undefined ? [] : row.values;
  if (!Array.isArray(values) || values.length > 25) throw actionLinkMapReadError();
  return Array.from(values, cell => {
    if (!cell || typeof cell !== "object" || Array.isArray(cell) || cell.effectiveValue?.errorValue ||
        (cell.formattedValue !== undefined && typeof cell.formattedValue !== "string")) {
      throw actionLinkMapReadError();
    }
    return cell.formattedValue || "";
  });
}

function columnNumberToLetter(columnNumber) {
  let value = columnNumber;
  let result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

function actionAttemptIdForClaim(actionRow) {
  const existing = String(actionRow?.action_attempt_id || "").trim();
  if (existing) {
    return existing;
  }
  const headerIndex = (actionRow?._headers || []).indexOf("action_attempt_id");
  if (headerIndex === -1 || !actionRow?._sheet_row_number) {
    return "";
  }
  return createActionAttemptId();
}

function gatewayActionClaimKey(actionRow, shortCode) {
  const gatewayId = String(actionRow?.gateway_id || "").trim();
  const stableIdentity = gatewayId
    ? `gateway_id:${gatewayId}`
    : `short_code:${String(shortCode || actionRow?.short_code || "").trim()}`;
  return `v1/${createHash("sha256").update(stableIdentity).digest("hex")}`;
}

async function getGatewayActionClaimStore() {
  const { getStore } = await import("@netlify/blobs");
  return getStore({ name: GATEWAY_ACTION_CLAIM_STORE, consistency: "strong" });
}

function gatewayDispatchNote(actionRow, state, selectedAction, actionAttemptId, detail = "") {
  const prior = String(actionRow?.notes || "").trim();
  const marker = [
    "NETLIFY_GATEWAY_DISPATCH",
    `state=${state}`,
    `action_attempt_id=${actionAttemptId || "LEGACY_COLUMN_UNAVAILABLE"}`,
    `selected_action=${selectedAction}`,
    detail
  ].filter(Boolean).join("|");
  return prior ? `${prior}\n${marker}` : marker;
}

async function claimActionLinkForDispatch(
  sheets,
  actionRow,
  claimedTsUtc,
  selectedAction,
  actionAttemptId
) {
  if (!actionRow?._sheet_row_number) {
    throw new Error("Cannot claim action link without sheet row number.");
  }

  const data = [];
  const actionAttemptHeaderIndex = (actionRow?._headers || [])
    .indexOf("action_attempt_id");
  if (actionAttemptId && actionAttemptHeaderIndex !== -1) {
    data.push({
      range: `ActionLinkMap!${columnNumberToLetter(actionAttemptHeaderIndex + 1)}` +
        `${actionRow._sheet_row_number}`,
      values: [[actionAttemptId]]
    });
  }
  data.push(
    {
      range: `ActionLinkMap!L${actionRow._sheet_row_number}`,
      values: [[claimedTsUtc]]
    },
    {
      range: `ActionLinkMap!M${actionRow._sheet_row_number}`,
      values: [[gatewayDispatchNote(
        actionRow,
        "DISPATCH_ATTEMPTED",
        selectedAction,
        actionAttemptId
      )]]
    }
  );

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: ACTION_LINK_MAP_SHEET_ID,
    requestBody: {
      valueInputOption: "RAW",
      data
    }
  });
  actionRow.action_attempt_id = actionAttemptId;
  actionRow.used_ts_utc = claimedTsUtc;
}

async function establishGatewayActionClaim({
  sheets,
  claimStore,
  actionRow,
  shortCode,
  selectedAction,
  claimedTsUtc = new Date().toISOString()
}) {
  const store = claimStore || await getGatewayActionClaimStore();
  const actionAttemptId = actionAttemptIdForClaim(actionRow);
  const claimKey = gatewayActionClaimKey(actionRow, shortCode);
  const claimRecord = {
    version: 1,
    gateway_id: String(actionRow?.gateway_id || "").trim(),
    short_code: String(shortCode || actionRow?.short_code || "").trim(),
    action_attempt_id: actionAttemptId,
    selected_action: String(selectedAction || "").trim().toUpperCase(),
    claimed_ts_utc: claimedTsUtc
  };
  const result = await store.set(
    claimKey,
    JSON.stringify(claimRecord),
    { onlyIfNew: true }
  );

  if (!result?.modified) {
    return {
      won: false,
      claimKey,
      actionAttemptId: "",
      claimedTsUtc: ""
    };
  }

  await claimActionLinkForDispatch(
    sheets,
    actionRow,
    claimedTsUtc,
    claimRecord.selected_action,
    actionAttemptId
  );

  return {
    won: true,
    claimKey,
    actionAttemptId,
    claimedTsUtc
  };
}

async function recordGatewayDispatchResult({
  sheets,
  actionRow,
  selectedAction,
  actionAttemptId,
  state,
  detail = ""
}) {
  const note = gatewayDispatchNote(
    actionRow,
    state,
    selectedAction,
    actionAttemptId,
    detail
  );
  let noteError = null;
  try {
    await sheets.spreadsheets.values.update({
      spreadsheetId: ACTION_LINK_MAP_SHEET_ID,
      range: `ActionLinkMap!M${actionRow._sheet_row_number}`,
      valueInputOption: "RAW",
      requestBody: { values: [[note]] }
    });
  } catch (error) {
    noteError = error;
  }

  if (state === "MAKE_HANDOFF_FAILED") {
    let systemEventError = null;
    try {
      await sheets.spreadsheets.values.append({
        spreadsheetId: SHEET_ID,
        range: "SystemEvents!A1",
        valueInputOption: "RAW",
        requestBody: {
          values: [[
            randomUUID(),
            new Date().toISOString(),
            actionRow.client_id || "",
            "GATEWAY_MAKE_HANDOFF_FAILED",
            actionAttemptId || actionRow.gateway_id || actionRow.lead_id || "",
            "ERROR",
            `Gateway Make handoff failed (${detail || "UNKNOWN"})`,
            "netlify-handle-action",
            "FALSE",
            actionRow.trace_id || ""
          ]]
        }
      });
    } catch (error) {
      systemEventError = error;
      console.error("gateway_failure_system_event_error", {
        action_attempt_id: actionAttemptId || "",
        error_message: error.message
      });
    }
    if (noteError && systemEventError) {
      const evidenceError = new Error(
        "Unable to persist gateway Make handoff failure evidence."
      );
      evidenceError.code = "GATEWAY_FAILURE_EVIDENCE_WRITE_FAILED";
      evidenceError.cause = noteError;
      throw evidenceError;
    }
  } else if (noteError) {
    throw noteError;
  }
}

async function lookupLeadRow(sheets, leadDataSpreadsheetId, leadId, clientId) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: leadDataSpreadsheetId,
    range: "LeadLog_Active!A1:BO10000"
  });

  const rows = rowsToObjects(res.data.values || []);

  return rows.find(row => {
    return String(row.lead_id || "").trim() === String(leadId || "").trim() &&
      String(row.client_id || "").trim() === String(clientId || "").trim();
  });
}

async function processAction({
  shortCode,
  selectedAction,
  gatewayContext,
  actionRow,
  actionAttemptId
}) {

  let webhookUrl = null;

  if (gatewayContext === "INITIAL_RESPONSE_GATEWAY") {
    webhookUrl = MAKE_INITIAL_RESPONSE_WEBHOOK;
  } else if (gatewayContext === "OUTCOME_GATEWAY") {
    webhookUrl = MAKE_OUTCOME_RESPONSE_WEBHOOK;
  }

  if (!webhookUrl) {
    throw new Error(`Unsupported gateway context: ${gatewayContext}`);
  }

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      short_code: shortCode,
      gateway_context: gatewayContext,
      selected_action: selectedAction,
      lifecycle_id: actionRow?.lifecycle_id || "",
      assignment_id: actionRow?.assignment_id || "",
      assignment_sequence: actionRow?.assignment_sequence || "",
      owner_epoch_id: actionRow?.owner_epoch_id || "",
      agent_id_snapshot: actionRow?.agent_id_snapshot || "",
      policy_snapshot_id: actionRow?.policy_snapshot_id || "",
      gateway_id: actionRow?.gateway_id || "",
      action_attempt_id: actionAttemptId || "",
      action_trigger_source: "ACTION_GATEWAY_BUTTON",
      agent_action_ts_utc: new Date().toISOString()
    })
  });

  const text = await response.text();

  return {
    ok: response.ok,
    statusCode: response.status,
    body: text
  };
}

async function dispatchClaimedAction({
  sheets,
  shortCode,
  selectedAction,
  gatewayContext,
  actionRow,
  actionAttemptId
}) {
  let data;
  try {
    data = await processAction({
      shortCode,
      selectedAction,
      gatewayContext,
      actionRow,
      actionAttemptId
    });
  } catch (error) {
    await recordGatewayDispatchResult({
      sheets,
      actionRow,
      selectedAction,
      actionAttemptId,
      state: "MAKE_HANDOFF_FAILED",
      detail: `NETWORK_${String(error?.code || "ERROR")}`
    });
    throw error;
  }

  if (!data.ok) {
    await recordGatewayDispatchResult({
      sheets,
      actionRow,
      selectedAction,
      actionAttemptId,
      state: "MAKE_HANDOFF_FAILED",
      detail: `HTTP_${data.statusCode}`
    });
  }
  return data;
}

function validateActiveGatewayRow(actionRow) {
  if (!actionRow) {
    return false;
  }

  if (String(actionRow.is_active || "").trim().toUpperCase() !== "TRUE") {
    return false;
  }

  if (String(actionRow.used_ts_utc || "").trim()) {
    return false;
  }

  if (isExpired(actionRow.expires_ts_utc)) {
    return false;
  }
  return true;
}

exports.handler = async function (event) {
  try {
    const shortCode =
     event.queryStringParameters?.short_code ||
     event.path?.split("/").filter(Boolean).pop();

    console.log("gateway_request_received", {
      short_code: shortCode || "",
      method: event.httpMethod || "",
      event_ts_utc: new Date().toISOString()
    });

    if (!shortCode) {
      console.log("gateway_invalid_request", {
        reason: "MISSING_SHORT_CODE",
        method: event.httpMethod || "",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 400,
        headers: noCacheHeaders,
        body: errorPage("Invalid link")
      };
    }

    const sheets = await getSheetsClient();
    const actionRow = await lookupActionLinkMapRow(sheets, shortCode);

    if (!actionRow) {
      console.log("gateway_lookup_result", {
        short_code: shortCode,
        found: false,
        reason: "SHORT_CODE_NOT_FOUND",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: errorPage("Link expired or invalid")
      };
    }

    const gatewayContext = String(
        actionRow.gateway_context || ""
    ).trim().toUpperCase();

    const dispatchSupported = gatewayContext === "INITIAL_RESPONSE_GATEWAY" ||
      gatewayContext === "OUTCOME_GATEWAY";
    const adminRenderOnly = gatewayContext === "ADMIN_ESCALATION_GATEWAY";
    if ((!dispatchSupported && !adminRenderOnly) ||
        (adminRenderOnly && event.httpMethod === "POST")) {
      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: errorPage("Link expired or invalid")
      };
    }

    console.log("gateway_lookup_result", {
      short_code: shortCode,
      found: true,
      trace_id: actionRow.trace_id || "",
      lead_id: actionRow.lead_id || "",
      client_id: actionRow.client_id || "",
      assigned_agent_id: actionRow.assigned_agent_id || "",
      gateway_context: gatewayContext,
      is_active: String(actionRow.is_active || "").trim().toUpperCase(),
      has_used_ts_utc: Boolean(String(actionRow.used_ts_utc || "").trim()),
      is_expired: isExpired(actionRow.expires_ts_utc),
      event_ts_utc: new Date().toISOString()
    });

    // The legacy fallback is no longer reachable for unrecognized contexts.
    // Keep its existing mechanics outside this bounded eligibility correction.
    if (
        gatewayContext !== "INITIAL_RESPONSE_GATEWAY" &&
        gatewayContext !== "OUTCOME_GATEWAY" &&
        gatewayContext !== "ADMIN_ESCALATION_GATEWAY"
      ) {
        if (String(actionRow.is_active || "").trim().toUpperCase() !== "TRUE") {
            console.log("gateway_invalid_state", {
                short_code: shortCode,
                trace_id: actionRow.trace_id || "",
                lead_id: actionRow.lead_id || "",
                client_id: actionRow.client_id || "",
                gateway_context: gatewayContext,
                reason: "LINK_INACTIVE",
                event_ts_utc: new Date().toISOString()
            });

            return {
                statusCode: 200,
                headers: noCacheHeaders,
                body: errorPage("Link already used or expired")
            };
        }

        if (String(actionRow.used_ts_utc || "").trim()) {
            console.log("gateway_invalid_state", {
                short_code: shortCode,
                trace_id: actionRow.trace_id || "",
                lead_id: actionRow.lead_id || "",
                client_id: actionRow.client_id || "",
                gateway_context: gatewayContext,
                reason: "LINK_ALREADY_USED",
                event_ts_utc: new Date().toISOString()
            });

            return {
                statusCode: 200,
                headers: noCacheHeaders,
                body: errorPage("Link already used or expired")
            };
        }

        if (isExpired(actionRow.expires_ts_utc)) {
            console.log("gateway_invalid_state", {
                short_code: shortCode,
                trace_id: actionRow.trace_id || "",
                lead_id: actionRow.lead_id || "",
                client_id: actionRow.client_id || "",
                gateway_context: gatewayContext,
                reason: "LINK_EXPIRED",
                event_ts_utc: new Date().toISOString()
            });

            return {
                statusCode: 200,
                headers: noCacheHeaders,
                body: errorPage("Link already used or expired")
            };
        }

        const storedSelectedAction = String(
            actionRow.selected_action || ""
        ).trim().toUpperCase();

        if (!storedSelectedAction) {
            console.log("gateway_invalid_state", {
                short_code: shortCode,
                trace_id: actionRow.trace_id || "",
                lead_id: actionRow.lead_id || "",
                client_id: actionRow.client_id || "",
                gateway_context: gatewayContext,
                reason: "MISSING_STORED_SELECTED_ACTION",
                event_ts_utc: new Date().toISOString()
            });

            return {
                statusCode: 200,
                headers: noCacheHeaders,
                body: errorPage("Link expired or invalid")
            };
        }

        const claim = await establishGatewayActionClaim({
          sheets,
          actionRow,
          shortCode,
          selectedAction: storedSelectedAction
        });
        if (!claim.won) {
          return {
            statusCode: 200,
            headers: noCacheHeaders,
            body: errorPage("Link already used or expired")
          };
        }
        const durableActionAttemptId = claim.actionAttemptId;
        const claimedTsUtc = claim.claimedTsUtc;

        console.log("gateway_action_claimed", {
            short_code: shortCode,
            trace_id: actionRow.trace_id || "",
            lead_id: actionRow.lead_id || "",
            client_id: actionRow.client_id || "",
            gateway_context: gatewayContext,
            action_attempt_id: durableActionAttemptId,
            claimed_ts_utc: claimedTsUtc,
            event_ts_utc: new Date().toISOString()
        });

        console.log("gateway_action_selected", {
            short_code: shortCode,
            trace_id: actionRow.trace_id || "",
            lead_id: actionRow.lead_id || "",
            client_id: actionRow.client_id || "",
            gateway_context: gatewayContext,
            selected_action: storedSelectedAction,
            selection_source: "STORED_ACTION",
            event_ts_utc: new Date().toISOString()
        });

        const data = await dispatchClaimedAction({
            sheets,
            shortCode,
            selectedAction: storedSelectedAction,
            gatewayContext,
            actionRow,
            actionAttemptId: durableActionAttemptId
        });

        console.log("gateway_make_handoff_result", {
            short_code: shortCode,
            trace_id: actionRow.trace_id || "",
            lead_id: actionRow.lead_id || "",
            client_id: actionRow.client_id || "",
            gateway_context: gatewayContext,
            selected_action: storedSelectedAction,
            ok: data.ok,
            http_status: data.statusCode,
            event_ts_utc: new Date().toISOString()
        });

        if (!data.ok) {
            return {
                statusCode: 200,
                headers: noCacheHeaders,
                body: errorPage("Link expired or invalid")
            };
        }

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: page(
            "Action Recorded",
            `<h1>Action Recorded</h1>
            <p>Your response has been received successfully.</p>`
            )
      };
    }

    if (!validateActiveGatewayRow(actionRow)) {
      console.log("gateway_invalid_state", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: actionRow.lead_id || "",
        client_id: actionRow.client_id || "",
        gateway_context: gatewayContext,
        reason: String(actionRow.is_active || "").trim().toUpperCase() !== "TRUE"
          ? "LINK_INACTIVE"
          : String(actionRow.used_ts_utc || "").trim()
            ? "LINK_ALREADY_USED"
            : isExpired(actionRow.expires_ts_utc)
              ? "LINK_EXPIRED"
              : "UNKNOWN_INVALID_GATEWAY_ROW",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: errorPage("Link expired or invalid")
      };
    }

    const leadDataSpreadsheetId = String(actionRow.lead_data_spreadsheet_id || "").trim();
    const leadId = String(actionRow.lead_id || "").trim();
    const clientId = String(actionRow.client_id || "").trim();

    if (!leadDataSpreadsheetId || !leadId || !clientId) {
      console.log("gateway_invalid_state", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: leadId,
        client_id: clientId,
        gateway_context: gatewayContext,
        reason: "MISSING_REQUIRED_LINK_IDENTIFIERS",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: errorPage("Link expired or invalid")
      };
    }

    if (event.httpMethod === "POST") {
        const selectedAction = String(
            event.queryStringParameters?.selected_action || ""
        ).trim().toUpperCase();
                
      if (!selectedAction) {
        console.log("gateway_invalid_action", {
            short_code: shortCode,
            trace_id: actionRow.trace_id || "",
            lead_id: leadId,
            client_id: clientId,
            gateway_context: gatewayContext,
            reason: "MISSING_ACTION",
            event_ts_utc: new Date().toISOString()
        });

        return {
            statusCode: 400,
            headers: noCacheHeaders,
            body: errorPage("Missing action")
        };
       } 

       const allowedActions = [
        "CALL_NOW",
        "REMIND_ME_5_MIN",
        "REASSIGN",
        "NO_ANSWER",
        "CONTACTED_SET_APPOINTMENT",
        "CONTACTED_NOT_INTERESTED"
       ];

       if (!allowedActions.includes(selectedAction)) {
         console.log("gateway_invalid_action", {
            short_code: shortCode,
            trace_id: actionRow.trace_id || "",
            lead_id: leadId,
            client_id: clientId,
            gateway_context: gatewayContext,
            selected_action: selectedAction,
            reason: "ACTION_NOT_ALLOWED",
            event_ts_utc: new Date().toISOString()
         });

         return {
            statusCode: 400,
            headers: noCacheHeaders,
            body: errorPage("Invalid action")
         };
       }

      const claim = await establishGatewayActionClaim({
        sheets,
        actionRow,
        shortCode,
        selectedAction
      });

      if (!claim.won) {
        console.log("gateway_invalid_state", {
          short_code: shortCode,
          trace_id: actionRow.trace_id || "",
          lead_id: leadId,
          client_id: clientId,
          gateway_context: gatewayContext,
          selected_action: selectedAction,
          reason: "GATEWAY_CLAIM_LOST",
          event_ts_utc: new Date().toISOString()
        });

        return {
          statusCode: 200,
          headers: noCacheHeaders,
          body: errorPage("Link already used or expired")
        };
      }
      const durableActionAttemptId = claim.actionAttemptId;
      const claimedTsUtc = claim.claimedTsUtc;

    console.log("gateway_action_claimed", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: leadId,
        client_id: clientId,
        gateway_context: gatewayContext,
        selected_action: selectedAction,
        claimed_ts_utc: claimedTsUtc,
        event_ts_utc: new Date().toISOString()
    });

    console.log("gateway_action_selected", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: leadId,
        client_id: clientId,
        gateway_context: gatewayContext,
        selected_action: selectedAction,
        selection_source: "GATEWAY_BUTTON",
        event_ts_utc: new Date().toISOString()
    });

    const data = await dispatchClaimedAction({
        sheets,
        shortCode,
        selectedAction,
        gatewayContext,
        actionRow,
        actionAttemptId: durableActionAttemptId
    });

    console.log("gateway_make_handoff_result", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: leadId,
        client_id: clientId,
        gateway_context: gatewayContext,
        selected_action: selectedAction,
        ok: data.ok,
        http_status: data.statusCode,
        event_ts_utc: new Date().toISOString()
    });

      if (!data.ok) {
        return {
          statusCode: 200,
          headers: noCacheHeaders,
          body: errorPage("Link expired or invalid")
        };
      }

      if (selectedAction !== "CALL_NOW") {
        return {
            statusCode: 200,
            headers: noCacheHeaders,
            body: page(
            "Action Recorded",
            `<h1>Action Recorded</h1>
            <p>Your response has been received successfully.</p>`
            )
        };
      }

      const leadRow = await lookupLeadRow(sheets, leadDataSpreadsheetId, leadId, clientId);

      if (!leadRow) {
        console.log("gateway_invalid_state", {
          short_code: shortCode,
          trace_id: actionRow.trace_id || "",
          lead_id: leadId,
          client_id: clientId,
          gateway_context: gatewayContext,
          selected_action: selectedAction,
          reason: "LEAD_ROW_NOT_FOUND_FOR_CALL_NOW",
          event_ts_utc: new Date().toISOString()
        });

        return {
          statusCode: 200,
          headers: noCacheHeaders,
          body: errorPage("Lead not found")
        };
      }

      const phone = String(leadRow.phone || "").trim();

      if (!phone) {
        console.log("gateway_invalid_state", {
          short_code: shortCode,
          trace_id: actionRow.trace_id || "",
          lead_id: leadId,
          client_id: clientId,
          gateway_context: gatewayContext,
          selected_action: selectedAction,
          reason: "LEAD_PHONE_NOT_AVAILABLE_FOR_CALL_NOW",
          event_ts_utc: new Date().toISOString()
        });

        return {
          statusCode: 200,
          headers: noCacheHeaders,
          body: errorPage("Lead phone not available")
        };
      }

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: page(
          "Calling Lead",
          `<h1>Calling lead...</h1>
           <p>Your phone dialer should open now.</p>
           <script>
             window.location.href = "tel:${escapeHtml(phone)}";
           </script>
           <a href="tel:${escapeHtml(phone)}" style="font-size:20px;">Tap here if the dialer did not open</a>`
        )
      };
    }

    const leadRow = await lookupLeadRow(sheets, leadDataSpreadsheetId, leadId, clientId);

    if (!leadRow) {
      console.log("gateway_invalid_state", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: leadId,
        client_id: clientId,
        gateway_context: gatewayContext,
        reason: "LEAD_ROW_NOT_FOUND",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: errorPage("Lead not found")
      };
    }

    const phone = String(leadRow.phone || "").trim();
    const name = String(leadRow.full_name || "Lead").trim();

    if (!phone) {
      console.log("gateway_invalid_state", {
        short_code: shortCode,
        trace_id: actionRow.trace_id || "",
        lead_id: leadId,
        client_id: clientId,
        gateway_context: gatewayContext,
        reason: "LEAD_PHONE_NOT_AVAILABLE",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 200,
        headers: noCacheHeaders,
        body: errorPage("Lead phone not available")
      };
    }

if (gatewayContext === "ADMIN_ESCALATION_GATEWAY") {
  console.log("gateway_rendered", {
    short_code: shortCode,
    trace_id: actionRow.trace_id || "",
    lead_id: leadId,
    client_id: clientId,
    gateway_context: gatewayContext,
    render_state: "ADMIN_ESCALATION_GATEWAY",
    event_ts_utc: new Date().toISOString()
  });

  const assignedAgentId = String(
    actionRow.assigned_agent_id ||
    leadRow.assigned_agent_id ||
    ""
  ).trim();

  return {
    statusCode: 200,
    headers: noCacheHeaders,
    body: page(
      "Administrator Review",
      `<div style="max-width:420px; margin:0 auto; text-align:left; border:1px solid #ddd; border-radius:16px; padding:24px; box-shadow:0 4px 14px rgba(0,0,0,0.08);">

        <div style="text-align:center; margin-bottom:20px;">
          <div style="font-size:14px; color:#666; margin-bottom:6px;">Administrator Review</div>
          <h1 style="font-size:26px; margin:0;">${escapeHtml(name)}</h1>
        </div>

        <div style="margin:22px 0; text-align:center;">
          <div style="font-size:13px; color:#666; margin-bottom:6px;">Phone</div>
          <div style="font-size:28px; font-weight:bold;">${escapeHtml(phone)}</div>
        </div>

        <div style="margin:18px 0; padding:14px; background:#f6f6f6; border-radius:10px; font-size:15px; line-height:1.4;">
          This lead was escalated for administrator review.
        </div>

        <div style="margin:18px 0; font-size:14px; color:#555;">
          <strong>Assigned Agent:</strong> ${escapeHtml(assignedAgentId || "Not available")}
        </div>

        <a href="tel:${escapeHtml(phone)}" style="display:block; width:100%; box-sizing:border-box; text-align:center; font-size:22px; padding:16px 20px; border:0; border-radius:12px; cursor:pointer; background:#111; color:#fff; text-decoration:none; margin-top:24px;">
          Call Lead
        </a>

      </div>`
    )
  };
}    

if (gatewayContext === "OUTCOME_GATEWAY") {

  console.log("gateway_rendered", {
    short_code: shortCode,
    trace_id: actionRow.trace_id || "",
    lead_id: leadId,
    client_id: clientId,
    gateway_context: gatewayContext,
    render_state: "OUTCOME_GATEWAY",
    event_ts_utc: new Date().toISOString()
  });

  return {
    statusCode: 200,
    headers: noCacheHeaders,
    body: page(
      "Lead Outcome",
      `<div style="max-width:420px; margin:0 auto; text-align:left; border:1px solid #ddd; border-radius:16px; padding:24px; box-shadow:0 4px 14px rgba(0,0,0,0.08);">

        <div style="text-align:center; margin-bottom:20px;">
          <div style="font-size:14px; color:#666; margin-bottom:6px;">Lead Outcome</div>
          <h1 style="font-size:26px; margin:0;">${escapeHtml(name)}</h1>
        </div>

        <div style="margin:22px 0; text-align:center;">
          <div style="font-size:13px; color:#666; margin-bottom:6px;">Phone</div>
          <div style="font-size:28px; font-weight:bold;">${escapeHtml(phone)}</div>
        </div>

        <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=CONTACTED_SET_APPOINTMENT" style="margin-top:24px;">
          <button type="submit" style="width:100%; font-size:18px; padding:14px 18px; border:0; border-radius:12px; cursor:pointer; background:#111; color:#fff;">
            Contacted - Appointment Set
          </button>
        </form>

        <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=CONTACTED_NOT_INTERESTED" style="margin-top:12px;">
          <button type="submit" style="width:100%; font-size:18px; padding:14px 18px; border:1px solid #ccc; border-radius:12px; cursor:pointer; background:#fff; color:#111;">
            Contacted - Not Interested
          </button>
        </form>

        <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=NO_ANSWER" style="margin-top:12px;">
          <button type="submit" style="width:100%; font-size:18px; padding:14px 18px; border:1px solid #ccc; border-radius:12px; cursor:pointer; background:#fff; color:#111;">
            No Answer
          </button>
        </form>

        <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=REASSIGN" style="margin-top:12px;">
          <button type="submit" style="width:100%; font-size:18px; padding:14px 18px; border:1px solid #ccc; border-radius:12px; cursor:pointer; background:#fff; color:#111;">
            Reassign
          </button>
        </form>

      </div>`
    )
  };
}

    console.log("gateway_rendered", {
      short_code: shortCode,
      trace_id: actionRow.trace_id || "",
      lead_id: leadId,
      client_id: clientId,
      gateway_context: gatewayContext,
      render_state: "INITIAL_RESPONSE_GATEWAY",
      event_ts_utc: new Date().toISOString()
    });

    return {
      statusCode: 200,
      headers: noCacheHeaders,
      body: page(
        "EngagePriority Lead",
        `<div style="max-width:420px; margin:0 auto; text-align:left; border:1px solid #ddd; border-radius:16px; padding:24px; box-shadow:0 4px 14px rgba(0,0,0,0.08);">
          <div style="text-align:center; margin-bottom:20px;">
            <div style="font-size:14px; color:#666; margin-bottom:6px;">EngagePriority Lead</div>
            <h1 style="font-size:26px; margin:0;">${escapeHtml(name)}</h1>
          </div>

          <div style="margin:22px 0; text-align:center;">
            <div style="font-size:13px; color:#666; margin-bottom:6px;">Phone</div>
            <div style="font-size:28px; font-weight:bold;">${escapeHtml(phone)}</div>
          </div>

          <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=CALL_NOW" style="margin-top:24px;">
            <button type="submit" style="width:100%; font-size:22px; padding:16px 20px; border:0; border-radius:12px; cursor:pointer; background:#111; color:#fff;">
              Call Lead
            </button>
          </form>
            
          <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=REMIND_ME_5_MIN" style="margin-top:12px;">
            <button type="submit" style="width:100%; font-size:18px; padding:14px 18px; border:1px solid #ccc; border-radius:12px; cursor:pointer; background:#fff; color:#111;">
              Remind Me In 5 Minutes
            </button>
          </form>

          <form method="POST" action="/.netlify/functions/handle-action?short_code=${escapeHtml(shortCode)}&selected_action=REASSIGN" style="margin-top:12px;">
            <button type="submit" style="width:100%; font-size:18px; padding:14px 18px; border:1px solid #ccc; border-radius:12px; cursor:pointer; background:#fff; color:#111;">
              Reassign
            </button>
          </form>

          <p style="font-size:13px; color:#666; line-height:1.4; text-align:center; margin-top:18px;">
            Pressing Call Lead records the action and opens your phone dialer.
          </p>
        </div>`
      )
    };

  } catch (err) {
    if (err?.code === "ACTION_LINK_MAP_UNAVAILABLE" || isSheetsQuotaOrTransientError(err)) {
      console.error("gateway_error", {
        safe_error_category: "SHEETS_TEMPORARY_UNAVAILABLE",
        event_ts_utc: new Date().toISOString()
      });

      return {
        statusCode: 503,
        headers: noCacheHeaders,
        body: temporaryUnavailablePage()
      };
    }

    console.error("gateway_error", {
      error_message: err.message,
      event_ts_utc: new Date().toISOString()
    });

    return {
      statusCode: 500,
      headers: noCacheHeaders,
      body: errorPage("System error")
    };
  }
};

exports._test = {
  actionAttemptIdForClaim,
  claimActionLinkForDispatch,
  dispatchClaimedAction,
  establishGatewayActionClaim,
  gatewayActionClaimKey,
  gatewayDispatchNote,
  processAction,
  recordGatewayDispatchResult,
  validateActiveGatewayRow
};
