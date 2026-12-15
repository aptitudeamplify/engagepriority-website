const { google } = require("googleapis");
const twilio = require("twilio");
const { randomBytes, randomUUID } = require("crypto");
const {
  LIFECYCLE_IDENTITY_FIELDS,
  createAssignmentIdentity,
  createGatewayIdentity,
  identityValues
} = require("./_shared/lifecycle-identity");
const {
  CONTRACTS,
  DECISION_TYPES,
  buildSemanticRequest,
  routingStateFingerprint
} = require("./_shared/routing-coordination-contract");
const { createRoutingCoordinationClient, loadRoutingCoordinationConfig } = require("./_shared/routing-coordination-client");
const { LEAD_LOG_RANGE, classifyLeadLogLayout, releaseIdentityProjection } = require("./_shared/leadlog-identity-projection");
const { createRoutingCoordinationObligationStore } = require("./_shared/routing-coordination-obligation-store");
const {
  coordinateRoutingCommit,
  isCompletedConsequence,
  isSmsDownstreamAuthorized,
  routingCoordinationMode,
  routingOperationKey,
  validateRoutingObligation
} = require("./_shared/routing-coordination");
const { inspectUniqueRows, reconcileCreateStep, reconcileMutationStep, runAtMostOnceDispatch } = require("./_shared/routing-continuation");

const SHEET_ID = "18x83a1VZIZoXrjASqTNfKdzYi1gDKLQD4fgx5WbyoWQ";
const ACTION_LINK_MAP_SHEET_ID = "1xNhypMirxoz9IjMWxO0H8gxNSqqavs2W17pzx8HiZfw";
let releaseTestRuntime = null;

exports.handler = async (event, context) => {
  const routingStateMode = routingCoordinationMode();

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      body: JSON.stringify({
        error: "Method not allowed"
      })
    };
  }

  const providedSecret =
    event.headers["x-ep-release-secret"];

  if (
    !providedSecret ||
    providedSecret !== process.env.EP_RELEASE_SHARED_SECRET
  ) {
    console.log("release_auth_failed");

    return {
      statusCode: 403,
      body: JSON.stringify({
        error: "Forbidden"
      })
    };
  }

  let payload = {};

  try {
    payload = JSON.parse(event.body || "{}");
  } catch (err) {
    return {
      statusCode: 400,
      body: JSON.stringify({
        error: "Invalid JSON payload"
      })
    };
  }

  const release_id =
    String(payload.release_id || "").trim();

  if (!release_id) {
    return {
      statusCode: 400,
      body: JSON.stringify({
        error: "Missing release_id"
      })
    };
  }

  console.log("release_request_received", {
    release_id
  });

  let nowUtc =
    new Date().toISOString();

  const credentials = JSON.parse(
    process.env.GOOGLE_SERVICE_ACCOUNT
  );

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets"
    ]
  });

  const sheets = releaseTestRuntime?.sheets || google.sheets({
    version: "v4",
    auth
  });

  const releaseQueueRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: "ReleaseQueue!A1:Z10000"
    });

  const rows = releaseQueueRes.data.values || [];

  if (rows.length < 2) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "ReleaseQueue empty"
      })
    };
  }

  const headers = rows[0];

  const releaseHeaders =
    headers;

  const releaseIdIndex =
    headers.indexOf("release_id");

  if (releaseIdIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Missing release_id column"
      })
    };
  }

  let matchedRow = null;
  let matchedRowNumber = null;

  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];

    if (
      String(row[releaseIdIndex] || "").trim() === release_id
    ) {
      matchedRow = row;
      matchedRowNumber = index + 1;
      break;
    }
  }

  if (!matchedRow) {
    return {
      statusCode: 404,
      body: JSON.stringify({
        error: "ReleaseQueue row not found"
      })
    };
  }

  console.log("release_row_found", {
    release_id,
    matched_row_number: matchedRowNumber
  });

  const clientIdIndex =
    headers.indexOf("client_id");

  const leadIdIndex =
    headers.indexOf("lead_id");

  const statusIndex =
    headers.indexOf("status");

  const releasedTsIndex =
    headers.indexOf("released_ts_utc");

  if (statusIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Missing status column"
      })
    };
  }

  if (releasedTsIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Missing released_ts_utc column"
      })
    };
  }

  if (clientIdIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Missing client_id column"
      })
    };
  }

  if (leadIdIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Missing lead_id column"
      })
    };
  }
  
  const status =
    String(matchedRow[statusIndex] || "").trim().toUpperCase();

  const releasedTsUtc =
    String(matchedRow[releasedTsIndex] || "").trim();

  const clientId =
    String(matchedRow[clientIdIndex] || "").trim();

  const leadId =
    String(matchedRow[leadIdIndex] || "").trim();

  if (!clientId || !leadId) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: "ReleaseQueue row missing client_id or lead_id"
      })
    };
  }

  const coordinatedLogicalReference = routingStateMode === "GAS_COORDINATED"
    ? { logical_reference_contract: CONTRACTS.afterHoursRelease, client_id: clientId, release_id }
    : null;
  const coordinatedConfig = routingStateMode === "GAS_COORDINATED"
    ? (releaseTestRuntime?.routingCoordinationConfig || loadRoutingCoordinationConfig())
    : null;
  const coordinatedObligationStore = routingStateMode === "GAS_COORDINATED"
    ? (releaseTestRuntime?.routingCoordinationObligationStore || createRoutingCoordinationObligationStore())
    : null;
  const coordinatedClient = routingStateMode === "GAS_COORDINATED"
    ? (releaseTestRuntime?.routingCoordinationClient || createRoutingCoordinationClient({ config: coordinatedConfig }))
    : null;
  const coordinatedOperationKey = routingStateMode === "GAS_COORDINATED"
    ? routingOperationKey(coordinatedConfig.environment, coordinatedLogicalReference)
    : null;
  const existingCoordinationEvidence = coordinatedObligationStore
    ? await coordinatedObligationStore.read(coordinatedOperationKey)
    : null;
  if (existingCoordinationEvidence) {
    validateRoutingObligation({
      record: existingCoordinationEvidence.record,
      key: coordinatedOperationKey,
      environment: coordinatedConfig.environment,
      logicalReference: coordinatedLogicalReference,
      verifyResponse: coordinatedClient.verify
    });
  }
  const coordinationPhase = existingCoordinationEvidence?.record?.phase || "NONE";
  const admission = classifyReleaseAdmission({ coordinationPhase, queueStatus: status, releasedTsUtc });
  if (!admission.allowed) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: admission.error,
        status,
        coordination_phase: coordinationPhase
      })
    };
  }

  const clientsRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: "Clients!A1:Z10000"
    });

  const clientRows = clientsRes.data.values || [];

  if (clientRows.length < 2) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Clients table empty"
      })
    };
  }

  const clientHeaders = clientRows[0];

  const clientIdClientIndex =
    clientHeaders.indexOf("client_id");

  const leadDataSpreadsheetIdIndex =
    clientHeaders.indexOf("lead_data_spreadsheet_id");

  if (clientIdClientIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Clients table missing client_id column"
      })
    };
  }

  if (leadDataSpreadsheetIdIndex === -1) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        error: "Clients table missing lead_data_spreadsheet_id column"
      })
    };
  }

  const clientRow =
    clientRows.slice(1).find(row => {
      return (
        String(row[clientIdClientIndex] || "").trim() === clientId
      );
    });

  if (!clientRow) {
    return {
      statusCode: 404,
      body: JSON.stringify({
        error: "Client not found"
      })
    };
  }

  const leadDataSpreadsheetId =
    String(
      clientRow[leadDataSpreadsheetIdIndex] || ""
    ).trim();

  if (!leadDataSpreadsheetId) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: "Client missing lead_data_spreadsheet_id"
      })
    };
  }

  const client =
    {};

  clientHeaders.forEach((header, index) => {
    client[header] =
      clientRow[index];
  });

  console.log("release_client_resolved", {
    release_id,
    client_id: clientId
  });

  const leadLogRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId: leadDataSpreadsheetId,
      range: LEAD_LOG_RANGE
    });

  const leadLogRows = leadLogRes.data.values || [];

  if (leadLogRows.length < 2) {
    return {
      statusCode: 404,
      body: JSON.stringify({
        error: "LeadLog_Active empty"
      })
    };
  }

  const leadLogHeaders = leadLogRows[0];
  const leadLogLayout = classifyLeadLogLayout(leadLogHeaders);
  if (leadLogLayout.kind === "INVALID") {
    return { statusCode: 500, body: JSON.stringify({ error: "Unsupported LeadLog identity layout", release_id }) };
  }

  const leadLogLeadIdIndex =
    leadLogHeaders.indexOf("lead_id");

  const leadLogClientIdIndex =
    leadLogHeaders.indexOf("client_id");

  const leadStatusIndex =
    leadLogHeaders.indexOf("lead_status");

  const traceIdIndex =
    leadLogHeaders.indexOf("trace_id");

  let leadLogRow = null;
  let leadLogRowNumber = null;

  for (let index = 1; index < leadLogRows.length; index++) {
    const row = leadLogRows[index];

    if (
      String(row[leadLogLeadIdIndex] || "").trim() === leadId &&
      String(row[leadLogClientIdIndex] || "").trim() === clientId
    ) {
      leadLogRow = row;
      leadLogRowNumber = index + 1;
      break;
    }
  }

  if (!leadLogRow) {
    return {
      statusCode: 404,
      body: JSON.stringify({
        error: "Held lead not found in LeadLog_Active"
      })
    };
  }

  const leadStatus =
    String(leadLogRow[leadStatusIndex] || "").trim().toUpperCase();

  let traceId =
    String(leadLogRow[traceIdIndex] || "").trim();

  const heldIdentity = resolveHeldIdentity(leadLogHeaders, leadLogRow, releaseHeaders, matchedRow);
  if (!heldIdentity.valid) {
    return { statusCode: 409, body: JSON.stringify({ error: "Inconsistent held LeadLog identity", release_id }) };
  }
  const heldLifecycleIdentity = heldIdentity.lifecycle;

  if (existingCoordinationEvidence) {
    if (Boolean(existingCoordinationEvidence.record.continuation.lifecycle_identity) !== Boolean(heldLifecycleIdentity)) {
      return { statusCode: 409, body: JSON.stringify({ error: "Inconsistent held LeadLog identity", release_id }) };
    }
    assertReleaseContinuationBinding({
      continuation: existingCoordinationEvidence.record.continuation,
      clientId,
      leadId,
      releaseId: release_id,
      releaseHeaders,
      releaseRow: matchedRow,
      leadLogHeaders,
      leadLogRow,
      phase: coordinationPhase
    });
  }

  const leadAdmission = classifyReleaseLeadAdmission({ coordinationPhase, leadStatus });
  if (!leadAdmission.allowed) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: "Lead is not pending release",
        lead_status: leadStatus
      })
    };
  }

  if (coordinationPhase === "PENDING") {
    await assertNoPendingReleaseConsequences({
      sheets,
      continuation: existingCoordinationEvidence.record.continuation,
      clientId,
      leadId,
      leadDataSpreadsheetId
    });
  }

  console.log("release_held_lead_found", {
    release_id,
    client_id: clientId,
    lead_id: leadId,
    leadlog_row_number: leadLogRowNumber
  });

  const claimResult =
    await claimReleaseQueueByReleaseId({
      sheets,
      spreadsheetId: SHEET_ID,
      release_id,
      nowUtc
    });

  const resumableCoordinatedClaim =
    routingStateMode === "GAS_COORDINATED" &&
    (claimResult.status === "RELEASE_ALREADY_CLAIMED" ||
      (coordinationPhase === "ACCEPTED" && new Set(["RELEASE_ALREADY_PROCESSED", "RELEASE_NOT_ELIGIBLE"]).has(claimResult.status)));

  if (resumableCoordinatedClaim && !existingCoordinationEvidence) {
    const recoveryLeadLog = await sheets.spreadsheets.values.get({
      spreadsheetId: leadDataSpreadsheetId,
      range: LEAD_LOG_RANGE
    });
    const recoveryRows = recoveryLeadLog.data.values || [];
    const recoveryHeaders = recoveryRows[0] || [];
    if (JSON.stringify(recoveryHeaders) !== JSON.stringify(leadLogHeaders)) {
      throw new Error("Claimed release recovery no longer matches the LeadLog header layout.");
    }
    const recoveryLeadIdIndex = recoveryHeaders.indexOf("lead_id");
    const recoveryClientIdIndex = recoveryHeaders.indexOf("client_id");
    const recoveryMatches = recoveryRows.slice(1).map((row, index) => ({ row, rowNumber: index + 2 })).filter(({ row }) =>
      String(row[recoveryLeadIdIndex] || "").trim() === leadId &&
      String(row[recoveryClientIdIndex] || "").trim() === clientId
    );
    if (recoveryMatches.length !== 1 ||
        String(recoveryMatches[0].row[recoveryHeaders.indexOf("lead_status")] || "").trim().toUpperCase() !== "PENDING_RELEASE") {
      throw new Error("Claimed release recovery no longer matches the authoritative held lead.");
    }
    const recovered = resolveHeldIdentity(recoveryHeaders, recoveryMatches[0].row, releaseHeaders, matchedRow);
    if (!recovered.valid || JSON.stringify(recovered.lifecycle) !== JSON.stringify(heldLifecycleIdentity)) {
      throw new Error("Claimed release recovery no longer matches the held LeadLog identity.");
    }
    leadLogRow = recoveryMatches[0].row;
    leadLogRowNumber = recoveryMatches[0].rowNumber;
  }

  if (!claimResult.claimed && !resumableCoordinatedClaim) {
    return {
      statusCode: 200,
      body: JSON.stringify({
        status: claimResult.status,
        release_id,
        client_id: clientId,
        lead_id: leadId,
        routing_state_updated: false,
        downstream_writes_enabled: false,
        message: claimResult.message
      })
    };
  }

  console.log("release_queue_claimed", {
    release_id,
    client_id: clientId,
    lead_id: leadId,
    dispatch_claimed_ts_utc: claimResult.dispatch_claimed_ts_utc,
    release_attempts: claimResult.release_attempts
  });

  const agentsRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: "Agents!A1:Z10000"
    });

  const routingRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: "RoutingState!A1:Z10000"
    });

  const agents =
    rowsToObjects(agentsRes.data.values || []);

  const routingValues =
    routingRes.data.values || [];

  const routingHeaders =
    routingValues[0] || [];

  const routingStates =
    routingValues.slice(1).map((row, index) => {
      const obj = {};

      routingHeaders.forEach((header, headerIndex) => {
        obj[header] = row[headerIndex];
      });

      obj._row_number = index + 2;
      obj._row_values = row;

      return obj;
    });

  const eligibleAgents =
    agents.filter(agent => {
      return (
        String(agent.client_id || "").trim() === clientId &&
        String(agent.agent_status || "").trim().toUpperCase() === "ACTIVE"
      );
    });

  if (eligibleAgents.length === 0 && !existingCoordinationEvidence) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: "No active agents available for release"
      })
    };
  }

  const routingStrategy =
    String(clientRow[clientHeaders.indexOf("routing_strategy")] || "").trim();

  if (!routingStrategy && !existingCoordinationEvidence) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: "Client missing routing_strategy"
      })
    };
  }

  let routingState;
  let assignmentResult;
  let assignmentIdentity = null;
  let releaseContinuationContext = null;

  if (routingStateMode === "GAS_COORDINATED") {
    const logicalReference = coordinatedLogicalReference;
    const config = coordinatedConfig;
    const coordinationClient = coordinatedClient;
    const obligationStore = coordinatedObligationStore;
    const buildAttempt = async ({ reason }) => {
      let attemptRoutingValues = routingValues;
      let attemptAgents = agents;
      if (reason === "STALE") {
        const [freshAgents, freshRouting] = await Promise.all([
          sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "Agents!A1:Z10000" }),
          sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "RoutingState!A1:Z10000" })
        ]);
        attemptAgents = rowsToObjects(freshAgents.data.values || []);
        attemptRoutingValues = freshRouting.data.values || [];
      }
      const currentState = getCoordinatedReleaseRoutingState({ values: attemptRoutingValues, clientId });
      const currentAgents = attemptAgents.filter(agent =>
        String(agent.client_id || "").trim() === clientId &&
        String(agent.agent_status || "").trim().toUpperCase() === "ACTIVE"
      );
      const result = routeByStrategy({ routing_strategy: routingStrategy, agents: currentAgents, routing_pointer: currentState.routing_pointer });
      const candidateIdentity = heldLifecycleIdentity?.lifecycle_id && heldLifecycleIdentity?.policy_snapshot_id
        ? createAssignmentIdentity({ lifecycleIdentity: heldLifecycleIdentity, assignedAgentId: result.assigned_agent_id })
        : null;
      const createdTsUtc = new Date().toISOString();
      const gatewayIdentity = candidateIdentity ? createGatewayIdentity(candidateIdentity) : null;
      const reminderDelay = parseInt(client.reminder_1_delay_minutes, 10);
      if (!Number.isFinite(reminderDelay) || reminderDelay <= 0) throw new Error("Invalid coordinated reminder delay.");
      const request = buildSemanticRequest({
        environment: config.environment,
        decision_type: DECISION_TYPES.AFTER_HOURS_RELEASE,
        client_id: clientId,
        logical_reference: logicalReference,
        expected_state: {
          routing_state_version: currentState.routing_state_version,
          routing_pointer: currentState.routing_pointer,
          routing_state_fingerprint: routingStateFingerprint(currentState).fingerprint
        },
        proposal: {
          selected_agent_id: result.assigned_agent_id,
          routing_pointer_after: result.routing_pointer_after,
          total_assignments_today_after: currentState.total_assignments_today + 1,
          notes_after: currentState.notes
        },
        semantic_evidence: {}
      });
      return {
        request,
        continuation: {
          operation_kind: DECISION_TYPES.AFTER_HOURS_RELEASE,
          client_id: clientId,
          release_id,
          lead_id: leadId,
          lifecycle_identity: heldLifecycleIdentity?.lifecycle_id ? heldLifecycleIdentity : null,
          assignment_result: result,
          assignment_identity: candidateIdentity,
          plan: {
            trace_id: traceId || release_id,
            created_ts_utc: createdTsUtc,
            reminder_due_ts_utc: new Date(new Date(createdTsUtc).getTime() + reminderDelay * 60000).toISOString(),
            lifecycle_event_id: randomUUID(),
            ...(gatewayIdentity ? { gateway_id: gatewayIdentity.gateway_id } : {})
          }
        }
      };
    };
    const coordinated = await coordinateRoutingCommit({ logicalReference, environment: config.environment, buildAttempt, obligationStore, client: coordinationClient });
    assignmentResult = coordinated.continuation.assignment_result;
    assignmentIdentity = coordinated.continuation.assignment_identity;
    routingState = coordinated.response.result_payload;
    traceId = coordinated.continuation.plan.trace_id;
    releaseContinuationContext = {
      config,
      logicalReference,
      obligationStore,
      operationKey: coordinatedOperationKey,
      coordinationClient,
      continuation: coordinated.continuation,
      obligation: coordinated.obligation
    };
    nowUtc = coordinated.continuation.plan.created_ts_utc;
  } else {
    routingState = routingStates.find(row => String(row.client_id || "").trim() === clientId);
    if (!routingState) return { statusCode: 500, body: JSON.stringify({ error: "RoutingState missing for client" }) };
    const routingPointer = parseInt(routingState.routing_pointer || "0", 10);
    if (!Number.isFinite(routingPointer) || routingPointer < 0) return { statusCode: 500, body: JSON.stringify({ error: "Invalid routing_pointer" }) };
    assignmentResult = routeByStrategy({ routing_strategy: routingStrategy, agents: eligibleAgents, routing_pointer: routingPointer });
    assignmentIdentity = heldLifecycleIdentity?.lifecycle_id && heldLifecycleIdentity?.policy_snapshot_id
      ? createAssignmentIdentity({ lifecycleIdentity: heldLifecycleIdentity, assignedAgentId: assignmentResult.assigned_agent_id })
      : null;
  }

  let assignedAgentPool = agents;
  if (routingStateMode === "GAS_COORDINATED") {
    const assignedAgentRefresh = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: "Agents!A1:Z10000"
    });
    assignedAgentPool = rowsToObjects(assignedAgentRefresh.data.values || []);
  }
  const assignedAgent =
    assignedAgentPool.find(agent => {
      return String(agent.agent_id || "").trim() ===
        String(assignmentResult.assigned_agent_id || "").trim();
    });

  const releaseSmsState = releaseContinuationContext?.obligation?.consequence_state?.SMS?.status || "";
  const releaseSmsSettled = ["COMPLETED", "AMBIGUOUS", "MANUAL_RECONCILIATION"].includes(releaseSmsState);
  if ((!assignedAgent || !assignedAgent.agent_phone) && !releaseSmsSettled) {
    throw new Error(`Assigned agent phone not found for agent_id: ${assignmentResult.assigned_agent_id}`);
  }

  let downstreamStage =
    "IDENTITY_CREATE";

  let actionLinks;
  let reminderQueue;
  let smsPayload;
  let smsResult;
  let releaseCompletion;

  try {
    downstreamStage =
      "IDENTITY_CREATE";

    downstreamStage =
      "ROUTINGSTATE_UPDATE";

    if (routingStateMode === "LEGACY_DIRECT") {
      await updateRoutingStateAfterReleaseAssignment({
        sheets,
        spreadsheetId: SHEET_ID,
        routingHeaders,
        routingState,
        routingPointerAfter: assignmentResult.routing_pointer_after,
        assignedAgentId: assignmentResult.assigned_agent_id,
        nowUtc
      });
    }

    downstreamStage =
      "LEADLOG_UPDATE";

    await reconcileReleaseMutation({
      context: releaseContinuationContext,
      step: "LEAD_LOG",
      inspect: async () => {
        const values = (await sheets.spreadsheets.values.get({ spreadsheetId: leadDataSpreadsheetId, range: LEAD_LOG_RANGE })).data.values || [];
        if (JSON.stringify(values[0] || []) !== JSON.stringify(leadLogHeaders)) return { state: "CONFLICT" };
        const rows = rowsToObjects(values).filter(value => value.lead_id === leadId && value.client_id === clientId);
        if (rows.length !== 1) return { state: "CONFLICT" };
        const value = rows[0];
        const identityProjection = releaseIdentityProjection(leadLogHeaders, assignmentIdentity);
        const exact = String(value.lead_status || "").toUpperCase() === "NEW" &&
          value.assigned_agent_id === assignmentResult.assigned_agent_id &&
          LIFECYCLE_IDENTITY_FIELDS.every(field =>
            String(value[field] ?? "") === String(identityProjection[field] ?? ""));
        if (exact) return { state: "EXACT", evidence: { lead_id: leadId } };
        return String(value.lead_status || "").toUpperCase() === "PENDING_RELEASE"
          ? { state: "NEEDS_APPLY" }
          : { state: "CONFLICT" };
      },
      apply: () => updateLeadLogAfterReleaseAssignment({
        sheets,
        spreadsheetId: leadDataSpreadsheetId,
        leadLogHeaders,
        leadLogRowNumber,
        assignedAgentId: assignmentResult.assigned_agent_id,
        assignmentIdentity,
        nowUtc
      })
    });

    downstreamStage =
      "ACTIONLINK_CREATE";

    actionLinks =
      await createReleaseInitialActionLink({
        sheets,
        lead_id: leadId,
        client,
        assigned_agent_id: assignmentResult.assigned_agent_id,
        trace_id: traceId,
        nowUtc,
        assignment_identity: assignmentIdentity,
        planned_gateway: releaseContinuationContext?.continuation?.plan,
        continuation_context: releaseContinuationContext
        });

    downstreamStage =
      "REMINDERQUEUE_CREATE";

    reminderQueue =
      await createReleaseReminderQueueRow({
        sheets,
        client,
        lead_id: leadId,
        assigned_agent_id: assignmentResult.assigned_agent_id,
        trace_id: traceId,
        nowUtc,
        assignment_identity: assignmentIdentity,
        continuation_context: releaseContinuationContext
        });

    downstreamStage =
      "SMS_SEND";

    smsPayload = {
        to: assignedAgent?.agent_phone || "",
        message:
        `New EngagePriority lead assigned.\n\n` +
        `${actionLinks.INITIAL_RESPONSE_GATEWAY.public_url}`
    };

    console.log("release_before_sms_send", {
        trace_id: traceId,
        lead_id: leadId,
        assigned_agent_id: assignmentResult.assigned_agent_id,
        phone: assignedAgent?.agent_phone || ""
    });

    try {
      if (releaseContinuationContext) {
        const dispatched = await runAtMostOnceDispatch({
          store: releaseContinuationContext.obligationStore,
          key: releaseContinuationContext.operationKey,
          validate: createReleaseObligationValidator(releaseContinuationContext),
          step: "SMS",
          dispatch: () => sendSmsIfEnabled(smsPayload),
          retryGuard: record => isCompletedConsequence(record, "RELEASE_QUEUE"),
          disabled: String(process.env.ENABLE_SMS_SEND || "").toLowerCase() !== "true"
        });
        const current = await releaseContinuationContext.obligationStore.read(releaseContinuationContext.operationKey);
        if (!current) throw new Error("Routing coordination obligation disappeared.");
        createReleaseObligationValidator(releaseContinuationContext)(current.record, releaseContinuationContext.operationKey);
        if (dispatched.status === "AMBIGUOUS" && !isCompletedConsequence(current.record, "RELEASE_QUEUE")) {
          return { statusCode: 202, body: JSON.stringify({ status: "SMS_MANUAL_RECONCILIATION_REQUIRED", release_id, lead_id: leadId }) };
        }
        smsResult = dispatched.result || {
          sent: false,
          reason: dispatched.status === "PREREQUISITE_BLOCKED"
            ? "RELEASE_QUEUE_COMPLETION_REQUIRED"
            : (dispatched.evidence.provider_status || dispatched.evidence.reason)
        };
      } else {
        smsResult = await sendSmsIfEnabled(smsPayload);
      }
    } catch (smsError) {
        console.error("release_sms_send_error", {
          trace_id: traceId,
          lead_id: leadId,
          assigned_agent_id: assignmentResult.assigned_agent_id,
          error: smsError.message
        });

        smsResult = {
        sent: false,
        reason: smsError.message,
        error: true
        };
    }

    downstreamStage =
      "RELEASEQUEUE_COMPLETE";

    await reconcileReleaseMutation({
      context: releaseContinuationContext,
      step: "RELEASE_QUEUE",
      authorizeBeforeApply: isSmsDownstreamAuthorized,
      inspect: async () => {
        const values = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "ReleaseQueue!A1:Z10000" })).data.values || [];
        const rows = rowsToObjects(values).filter(value => value.release_id === release_id);
        if (rows.length !== 1) return { state: "CONFLICT" };
        const value = rows[0];
        const exact = String(value.status || "").toUpperCase() === "RELEASED" && value.assigned_agent_id === assignmentResult.assigned_agent_id;
        if (exact) return { state: "EXACT", evidence: { release_id } };
        return new Set(["PROCESSING", "RELEASE_FAILED"]).has(String(value.status || "").toUpperCase())
          ? { state: "NEEDS_APPLY" }
          : { state: "CONFLICT" };
      },
      apply: async () => {
        releaseCompletion = await completeReleaseQueueRow({
        sheets,
        spreadsheetId: SHEET_ID,
        releaseHeaders,
        releaseRowNumber: matchedRowNumber,
        assignedAgentId: assignmentResult.assigned_agent_id,
        nowUtc
        });
      }
    });

    downstreamStage =
      "LIFECYCLE_RELEASE_EVENT";

    await reconcileReleaseCreate({
      context: releaseContinuationContext,
      step: "LIFECYCLE_EVENT",
      sheets,
      spreadsheetId: leadDataSpreadsheetId,
      range: "LeadLifecycleLog!A1:L10000",
      match: value => value.event_id === (releaseContinuationContext?.continuation?.plan?.lifecycle_event_id || ""),
      exact: value => value.client_id === clientId && value.lead_id === leadId && value.event_type === "LEAD_RELEASED",
      evidence: value => ({ event_id: value.event_id, lead_id: value.lead_id, row_number: value._row_number }),
      create: () => appendLeadLifecycleEvent({
      sheets,
      spreadsheetId: leadDataSpreadsheetId,
      event_id: releaseContinuationContext?.continuation?.plan?.lifecycle_event_id || randomUUID(),
      event_ts_utc: nowUtc,
      client_id: clientId,
      lead_id: leadId,
      trace_id: traceId,
      event_type: "LEAD_RELEASED",
      event_stage: "RELEASE",
      event_source: "NETLIFY",
      assigned_agent_id: assignmentResult.assigned_agent_id,
      gateway_context: "INITIAL_RESPONSE_GATEWAY",
      selected_action: "",
      notes: "Released from after-hours hold to assigned agent"
      })
    });

  } catch (downstreamError) {
      if (downstreamStage === "LIFECYCLE_RELEASE_EVENT") {
        return {
          statusCode: 500,
          body: JSON.stringify({
            status: "RELEASE_LIFECYCLE_EVENT_FAILED",
            release_id,
            client_id: clientId,
            lead_id: leadId,
            trace_id: traceId,
            failed_stage: downstreamStage,
            error: downstreamError.message,
            releasequeue_completed: true,
            releasequeue_completion: releaseCompletion
          })
        };
      }
    if (releaseContinuationContext) {
      return { statusCode: 500, body: JSON.stringify({ status: "RELEASE_CONTINUATION_RECOVERABLE", release_id, lead_id: leadId, failed_stage: downstreamStage, error: downstreamError.message }) };
    }
    const failure =
      await markReleaseQueueFailed({
        sheets,
        spreadsheetId: SHEET_ID,
        releaseHeaders,
        releaseRowNumber: matchedRowNumber,
        failedStage: downstreamStage,
        errorMessage: downstreamError.message,
        nowUtc
      });

    return {
      statusCode: 500,
      body: JSON.stringify({
        status: "RELEASE_FAILED",
        release_id,
        client_id: clientId,
        lead_id: leadId,
        trace_id: traceId,
        failed_stage: downstreamStage,
        error: downstreamError.message,
        failure
      })
    };
  }

  console.log("release_assignment_computed", {
    release_id,
    client_id: clientId,
    lead_id: leadId,
    assigned_agent_id: assignmentResult.assigned_agent_id,
    routing_pointer_before: assignmentResult.routing_pointer_before,
    routing_pointer_after: assignmentResult.routing_pointer_after
  });

  console.log("release_row_eligible", {
    release_id,
    status
  });

  return {
    statusCode: 200,
    body: JSON.stringify({
      status: "RELEASE_CLAIMED_ROUTINGSTATE_UPDATED",
      release_id,
      client_id: clientId,
      lead_id: leadId,
      matched_row_number: matchedRowNumber,
      release_status_before_claim: status,
      release_claim: {
        status: claimResult.status,
        dispatch_claimed_ts_utc: claimResult.dispatch_claimed_ts_utc,
        release_attempts: claimResult.release_attempts
      },
      lead_status: leadStatus,
      leadlog_row_number: leadLogRowNumber,
      trace_id: traceId,
      assignment: assignmentResult,
      routing_state_updated: true,
      downstream_writes_enabled: true,
      leadlog_updated: true,
      leadlog_update: {
        lead_status: "NEW",
        assigned_agent_id: assignmentResult.assigned_agent_id,
        assigned_timestamp: nowUtc,
        assignment_ts_utc: nowUtc,
        assignment_attempt_count: 1,
        last_updated_timestamp: nowUtc,
        routing_reason: leadLogHeaders.includes("routing_reason")
          ? "RELEASE_FROM_HOLD"
          : null
      },
      actionlink_created: true,
      action_links: actionLinks,
      reminderqueue_created: true,
      reminder_queue: reminderQueue,
      sms_payload_preview: smsPayload,
      sms_send_result: smsResult,
      releasequeue_completed: true,
      releasequeue_completion: releaseCompletion,
      lifecycle_event_created: true,
      lifecycle_event_type: "LEAD_RELEASED"
    })
  };
};

function routeByStrategy({ routing_strategy, agents, routing_pointer }) {
  const normalizedStrategy = String(routing_strategy || "").trim();

  if (normalizedStrategy === "WEIGHTED_INTERLEAVED") {
    return routeWeightedInterleaved({
      agents,
      routing_pointer
    });
  }

  throw new Error(`Unsupported routing_strategy: ${normalizedStrategy}`);
}

function classifyReleaseAdmission({ coordinationPhase, queueStatus, releasedTsUtc }) {
  const phase = String(coordinationPhase || "NONE").toUpperCase();
  const status = String(queueStatus || "").toUpperCase();
  if (phase === "PENDING") {
    return status === "PROCESSING" && !releasedTsUtc
      ? { allowed: true, kind: "PRE_ACCEPT_RETRY" }
      : { allowed: false, error: "Pending routing obligation is incompatible with ReleaseQueue state" };
  }
  if (phase === "ACCEPTED") {
    return new Set(["PROCESSING", "RELEASE_FAILED", "RELEASED"]).has(status)
      ? { allowed: true, kind: "POST_ACCEPT_RECOVERY" }
      : { allowed: false, error: "Accepted routing obligation is incompatible with ReleaseQueue state" };
  }
  if (phase !== "NONE") return { allowed: false, error: "Unsupported routing obligation phase" };
  if (releasedTsUtc || status === "RELEASED" || status === "RELEASE_FAILED") {
    return { allowed: false, error: "ReleaseQueue row already passed initial admission without accepted coordination evidence" };
  }
  return new Set(["PENDING", "ACTIVE", "PROCESSING"]).has(status)
    ? { allowed: true, kind: status === "PROCESSING" ? "CLAIM_RECONSTRUCTION" : "FRESH" }
    : { allowed: false, error: "ReleaseQueue row is not eligible for release" };
}

function classifyReleaseLeadAdmission({ coordinationPhase, leadStatus }) {
  const phase = String(coordinationPhase || "NONE").toUpperCase();
  const status = String(leadStatus || "").toUpperCase();
  if (status === "PENDING_RELEASE") return { allowed: true };
  if (phase === "ACCEPTED" && status === "NEW") return { allowed: true };
  return { allowed: false, error: "Lead is not pending release for the obligation phase" };
}

function rowValue(headers, row, field) {
  const index = headers.indexOf(field);
  return index === -1 ? "" : String(row[index] || "").trim();
}

function resolveHeldIdentity(leadHeaders, leadRow, queueHeaders, queueRow) {
  const lifecycle_id = rowValue(leadHeaders, leadRow, "lifecycle_id");
  const policy_snapshot_id = rowValue(leadHeaders, leadRow, "policy_snapshot_id");
  if (!lifecycle_id && !policy_snapshot_id) {
    const blank = LIFECYCLE_IDENTITY_FIELDS.every(field => !rowValue(leadHeaders, leadRow, field)) &&
      ["lifecycle_id", "policy_snapshot_id"].every(field => !rowValue(queueHeaders, queueRow, field));
    return { valid: blank, lifecycle: null };
  }
  const lifecycle = { lifecycle_id, policy_snapshot_id };
  const valid = Boolean(lifecycle_id && policy_snapshot_id) &&
    Object.entries(lifecycle).every(([field, expected]) => {
      const queued = rowValue(queueHeaders, queueRow, field);
      return !queued || queued === expected;
    });
  return { valid, lifecycle };
}

function assertReleaseContinuationBinding({
  continuation,
  clientId,
  leadId,
  releaseId,
  releaseHeaders,
  releaseRow,
  leadLogHeaders,
  leadLogRow,
  phase
}) {
  if (continuation.client_id !== clientId || continuation.lead_id !== leadId || continuation.release_id !== releaseId) {
    throw new Error("Routing obligation continuation does not match the authoritative release identity.");
  }
  for (const [headers, row, field, expected] of [
    [releaseHeaders, releaseRow, "client_id", clientId],
    [releaseHeaders, releaseRow, "lead_id", leadId],
    [releaseHeaders, releaseRow, "release_id", releaseId],
    [leadLogHeaders, leadLogRow, "client_id", clientId],
    [leadLogHeaders, leadLogRow, "lead_id", leadId]
  ]) {
    if (rowValue(headers, row, field) !== expected) throw new Error(`Authoritative release binding mismatch: ${field}`);
  }
  if (continuation.lifecycle_identity) {
    for (const field of ["lifecycle_id", "policy_snapshot_id"]) {
      const expected = continuation.lifecycle_identity[field];
      const leadValue = rowValue(leadLogHeaders, leadLogRow, field);
      const queueValue = rowValue(releaseHeaders, releaseRow, field);
      if (leadValue !== expected) throw new Error(`Authoritative LeadLog identity mismatch: ${field}`);
      if (queueValue && queueValue !== expected) throw new Error(`Authoritative ReleaseQueue identity mismatch: ${field}`);
    }
  }
  if (phase === "ACCEPTED" && continuation.assignment_identity &&
      rowValue(leadLogHeaders, leadLogRow, "lead_status").toUpperCase() === "NEW") {
    for (const field of ["lifecycle_id", "assignment_id", "assignment_sequence", "owner_epoch_id", "agent_id_snapshot", "policy_snapshot_id"]) {
      if (rowValue(leadLogHeaders, leadLogRow, field) !== String(continuation.assignment_identity[field])) {
        throw new Error(`Authoritative LeadLog assignment mismatch: ${field}`);
      }
    }
  }
}

async function assertNoPendingReleaseConsequences({ sheets, continuation, clientId, leadId, leadDataSpreadsheetId }) {
  const [actionResponse, reminderResponse, lifecycleResponse] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId: ACTION_LINK_MAP_SHEET_ID, range: "ActionLinkMap!A1:Y10000" }),
    sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: "ReminderQueue!A1:Z10000" }),
    sheets.spreadsheets.values.get({ spreadsheetId: leadDataSpreadsheetId, range: "LeadLifecycleLog!A1:L10000" })
  ]);
  const assignmentId = continuation.assignment_identity?.assignment_id || "";
  const gatewayId = continuation.plan?.gateway_id || "";
  const actions = rowsToObjects(actionResponse.data.values || []).filter(value =>
    value.client_id === clientId && value.lead_id === leadId &&
    ((gatewayId && value.gateway_id === gatewayId) || (assignmentId && value.assignment_id === assignmentId))
  );
  const reminders = rowsToObjects(reminderResponse.data.values || []).filter(value =>
    value.client_id === clientId && value.lead_id === leadId && assignmentId && value.assignment_id === assignmentId
  );
  const lifecycleEvents = rowsToObjects(lifecycleResponse.data.values || []).filter(value =>
    value.client_id === clientId && value.lead_id === leadId &&
    value.event_id === continuation.plan?.lifecycle_event_id
  );
  if (actions.length || reminders.length || lifecycleEvents.length) {
    throw new Error("Pending routing obligation has post-assignment consequences and cannot be admitted.");
  }
}

function routeWeightedInterleaved({ agents, routing_pointer }) {
  const activeAgents = agents.filter(agent => {
    return String(agent.agent_status || "").trim() === "ACTIVE";
  });

  if (activeAgents.length === 0) {
    throw new Error("No ACTIVE agents available for WEIGHTED_INTERLEAVED routing.");
  }

  const sortedAgents = [...activeAgents].sort((a, b) => {
    return parseInt(a.priority_slot, 10) - parseInt(b.priority_slot, 10);
  });

  const weights = sortedAgents.map(agent => {
    const weight = parseInt(agent.assignment_weight, 10);

    if (!Number.isFinite(weight) || weight <= 0) {
      throw new Error(`Invalid assignment_weight for agent_id ${agent.agent_id}: ${agent.assignment_weight}`);
    }

    return weight;
  });

  const reducedDivisor = weights.reduce((currentGcd, weight) => {
    return gcd(currentGcd, weight);
  });

  const remainingCounts = sortedAgents.map((agent, index) => {
    return {
      agent,
      remaining: weights[index] / reducedDivisor
    };
  });

  const cycle = [];

  while (remainingCounts.some(item => item.remaining > 0)) {
    for (const item of remainingCounts) {
      if (item.remaining > 0) {
        cycle.push(item.agent);
        item.remaining -= 1;
      }
    }
  }

  const routingPointerBefore = routing_pointer % cycle.length;
  const assignedAgent = cycle[routingPointerBefore];
  const routingPointerAfter =
    routingPointerBefore + 1 >= cycle.length
      ? 0
      : routingPointerBefore + 1;

  return {
    assigned_agent_id: assignedAgent.agent_id,
    routing_pointer_before: routingPointerBefore,
    routing_pointer_after: routingPointerAfter,
    cycle_length: cycle.length,
    cycle_preview: cycle.map(agent => agent.agent_id),
    active_agents_count: activeAgents.length
  };
}

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);

  while (y !== 0) {
    const temp = y;
    y = x % y;
    x = temp;
  }

  return x;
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

function getCoordinatedReleaseRoutingState({ values, clientId }) {
  const headers = values[0] || [];
  const required = [
    "client_id", "routing_state_version", "routing_pointer", "last_assigned_agent_id",
    "last_assignment_timestamp", "total_assignments_today", "notes", "updated_ts_utc"
  ];
  const missing = required.filter(header => !headers.includes(header));
  if (missing.length) throw new Error(`RoutingState is missing required coordinated headers: ${missing.join(", ")}`);
  const matches = rowsToObjects(values).filter(row => String(row.client_id || "").trim() === clientId);
  if (matches.length !== 1) throw new Error(`RoutingState must contain exactly one row for client_id ${clientId}; found ${matches.length}.`);
  const row = { ...matches[0] };
  for (const field of ["routing_state_version", "routing_pointer", "total_assignments_today"]) {
    if (!/^\d+$/.test(String(row[field] ?? ""))) throw new Error(`RoutingState ${field} must be a nonnegative integer.`);
    row[field] = Number(row[field]);
    if (!Number.isSafeInteger(row[field])) throw new Error(`RoutingState ${field} exceeds the safe integer range.`);
  }
  routingStateFingerprint(row);
  return row;
}

function getRequiredHeaderIndex(headers, headerName) {
  const index = headers.indexOf(headerName);

  if (index === -1) {
    throw new Error(`Missing required header: ${headerName}`);
  }

  return index;
}

function columnNumberToLetter(columnNumber) {
  let temp = columnNumber;
  let letter = "";

  while (temp > 0) {
    const remainder = (temp - 1) % 26;
    letter = String.fromCharCode(65 + remainder) + letter;
    temp = Math.floor((temp - 1) / 26);
  }

  return letter;
}

async function claimReleaseQueueByReleaseId({
  sheets,
  spreadsheetId,
  release_id,
  nowUtc
}) {
  const releaseRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: "ReleaseQueue!A1:Z10000"
    });

  const values = releaseRes.data.values || [];
  const headers = values[0] || [];
  const rows = values.slice(1);

  const releaseIdIndex =
    getRequiredHeaderIndex(headers, "release_id");

  const statusIndex =
    getRequiredHeaderIndex(headers, "status");

  const releasedTsIndex =
    getRequiredHeaderIndex(headers, "released_ts_utc");

  const dispatchClaimedTsIndex =
    getRequiredHeaderIndex(headers, "dispatch_claimed_ts_utc");

  const releaseAttemptsIndex =
    headers.indexOf("release_attempts");

  const notesIndex =
    headers.indexOf("notes");

  const matchedIndex =
    rows.findIndex(row => {
      return (
        String(row[releaseIdIndex] || "").trim() ===
        String(release_id || "").trim()
      );
    });

  if (matchedIndex === -1) {
    throw new Error(`ReleaseQueue row not found for release_id: ${release_id}`);
  }

  const rowNumber = matchedIndex + 2;
  const row = [...rows[matchedIndex]];

  while (row.length < headers.length) {
    row.push("");
  }

  const currentStatus =
    String(row[statusIndex] || "").trim().toUpperCase();

  const releasedTsUtc =
    String(row[releasedTsIndex] || "").trim();

  const dispatchClaimedTsUtc =
    String(row[dispatchClaimedTsIndex] || "").trim();

  if (releasedTsUtc || currentStatus === "RELEASED") {
    return {
      claimed: false,
      status: "RELEASE_ALREADY_PROCESSED",
      message: "ReleaseQueue row is already released."
    };
  }

  if (dispatchClaimedTsUtc || currentStatus === "PROCESSING") {
    return {
      claimed: false,
      status: "RELEASE_ALREADY_CLAIMED",
      message: "ReleaseQueue row is already claimed for processing."
    };
  }

  if (
    currentStatus !== "PENDING" &&
    currentStatus !== "ACTIVE"
  ) {
    return {
      claimed: false,
      status: "RELEASE_NOT_ELIGIBLE",
      message: `ReleaseQueue row is not eligible for claim. Current status: ${currentStatus || "BLANK"}`
    };
  }

  row[dispatchClaimedTsIndex] = nowUtc;
  row[statusIndex] = "PROCESSING";

  let releaseAttempts = null;

  if (releaseAttemptsIndex !== -1) {
    const previousAttempts =
      parseInt(row[releaseAttemptsIndex] || "0", 10);

    releaseAttempts =
      Number.isFinite(previousAttempts)
        ? previousAttempts + 1
        : 1;

    row[releaseAttemptsIndex] = releaseAttempts;
  }

  if (notesIndex !== -1) {
    const existingNotes =
      String(row[notesIndex] || "").trim();

    const claimNote =
      `[${nowUtc}] Netlify release claim accepted; RoutingState milestone only.`;

    row[notesIndex] =
      existingNotes
        ? `${existingNotes}\n${claimNote}`
        : claimNote;
  }

  const endColumn =
    columnNumberToLetter(headers.length);

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `ReleaseQueue!A${rowNumber}:${endColumn}${rowNumber}`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [row]
    }
  });

  return {
    claimed: true,
    status: "RELEASE_CLAIMED",
    dispatch_claimed_ts_utc: nowUtc,
    release_attempts: releaseAttempts
  };
}

async function updateRoutingStateAfterReleaseAssignment({
  sheets,
  spreadsheetId,
  routingHeaders,
  routingState,
  routingPointerAfter,
  assignedAgentId,
  nowUtc
}) {
  const routingPointerIndex =
    getRequiredHeaderIndex(routingHeaders, "routing_pointer");

  const updatedTsIndex =
    getRequiredHeaderIndex(routingHeaders, "updated_ts_utc");

  const lastAssignedAgentIndex =
    getRequiredHeaderIndex(routingHeaders, "last_assigned_agent_id");

  const lastAssignmentTimestampIndex =
    getRequiredHeaderIndex(routingHeaders, "last_assignment_timestamp");

  const rowNumber =
    routingState._row_number;

  if (!rowNumber) {
    throw new Error("RoutingState row number missing for update.");
  }

  const row =
    [...routingState._row_values];

  while (row.length < routingHeaders.length) {
    row.push("");
  }

  row[routingPointerIndex] =
    routingPointerAfter;

  row[updatedTsIndex] =
    nowUtc;

  row[lastAssignedAgentIndex] =
    assignedAgentId;

  row[lastAssignmentTimestampIndex] =
    nowUtc;

  const endColumn =
    columnNumberToLetter(routingHeaders.length);

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `RoutingState!A${rowNumber}:${endColumn}${rowNumber}`,
    valueInputOption: "USER_ENTERED",
    requestBody: {
      values: [row]
    }
  });
}

async function updateLeadLogAfterReleaseAssignment({
  sheets,
  spreadsheetId,
  leadLogHeaders,
  leadLogRowNumber,
  assignedAgentId,
  assignmentIdentity,
  nowUtc
}) {
  const leadStatusIndex =
    getRequiredHeaderIndex(leadLogHeaders, "lead_status");

  const assignedAgentIdIndex =
    getRequiredHeaderIndex(leadLogHeaders, "assigned_agent_id");

  const assignedTimestampIndex =
    getRequiredHeaderIndex(leadLogHeaders, "assigned_timestamp");

  const assignmentTsUtcIndex =
    getRequiredHeaderIndex(leadLogHeaders, "assignment_ts_utc");

  const assignmentAttemptCountIndex =
    getRequiredHeaderIndex(leadLogHeaders, "assignment_attempt_count");

  const lastUpdatedTimestampIndex =
    getRequiredHeaderIndex(leadLogHeaders, "last_updated_timestamp");

  const routingReasonIndex =
    leadLogHeaders.indexOf("routing_reason");

  // Null means skip this cell, not clear it. A wider read must not turn into
  // a stale overwrite of unrelated operational or administrative fields.
  const row = Array(leadLogHeaders.length).fill(null);

  row[leadStatusIndex] =
    "NEW";

  row[assignedAgentIdIndex] =
    assignedAgentId;

  row[assignedTimestampIndex] =
    nowUtc;

  row[assignmentTsUtcIndex] =
    nowUtc;

  row[assignmentAttemptCountIndex] =
    "1";

  row[lastUpdatedTimestampIndex] =
    nowUtc;

  if (routingReasonIndex !== -1) {
    row[routingReasonIndex] =
      "RELEASE_FROM_HOLD";
  }

  for (const [field, value] of Object.entries(releaseIdentityProjection(leadLogHeaders, assignmentIdentity))) {
    row[leadLogHeaders.indexOf(field)] = value;
  }

  const endColumn =
    columnNumberToLetter(leadLogHeaders.length);

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `LeadLog_Active!A${leadLogRowNumber}:${endColumn}${leadLogRowNumber}`,
    valueInputOption: "RAW",
    requestBody: {
      values: [row]
    }
  });
}

function generateShortCode(length = 6) {
  const alphabet =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

  const bytes =
    randomBytes(length);

  let shortCode =
    "";

  for (let i = 0; i < length; i++) {
    shortCode +=
      alphabet[bytes[i] % alphabet.length];
  }

  return shortCode;
}

async function createReleaseInitialActionLink({
  sheets,
  lead_id,
  client,
  assigned_agent_id,
  trace_id,
  nowUtc,
  assignment_identity,
  planned_gateway,
  continuation_context
}) {
  const gateway_context =
    "INITIAL_RESPONSE_GATEWAY";

  const created_ts_utc =
    nowUtc;
  const gatewayIdentity = assignment_identity
    ? (planned_gateway?.gateway_id
      ? { ...assignment_identity, gateway_id: planned_gateway.gateway_id }
      : createGatewayIdentity(assignment_identity))
    : null;

  const existingRes =
    await sheets.spreadsheets.values.get({
      spreadsheetId: ACTION_LINK_MAP_SHEET_ID,
      range: "ActionLinkMap!A1:N1000"
    });

  const existingRows =
    existingRes.data.values || [];

  const existingShortCodes =
    new Set(existingRows.slice(1).map(row => row[0]));

  let short_code = "";
  let attempts = 0;

  while (!short_code && attempts < 3) {
    const candidate =
      generateShortCode();

    if (!existingShortCodes.has(candidate)) {
      short_code =
        candidate;
      break;
    }

    attempts++;
  }

  if (!short_code) {
    throw new Error("Failed to generate unique short_code for release INITIAL_RESPONSE_GATEWAY after 3 attempts");
  }

  let public_url =
    `https://engagepriority.com/a/${short_code}`;

  const append = () => sheets.spreadsheets.values.append({
    spreadsheetId: ACTION_LINK_MAP_SHEET_ID,
    range: "ActionLinkMap!A:Y",
    valueInputOption: "RAW",
    requestBody: {
      values: [[
        short_code,
        public_url,
        gateway_context,
        "",
        lead_id,
        client.client_id,
        client.lead_data_spreadsheet_id,
        assigned_agent_id,
        "",
        "TRUE",
        created_ts_utc,
        "",
        "",
        "",
        "",
        trace_id,
        ...identityValues(gatewayIdentity),
        gatewayIdentity?.gateway_id || "",
        "", // action_attempt_id (created on a fresh gateway action)
        ""  // operational_action_record_id (Make-owned)
      ]]
    }
  });
  const observed = await reconcileReleaseCreate({
    context: continuation_context,
    step: "ACTION_LINK",
    sheets,
    spreadsheetId: ACTION_LINK_MAP_SHEET_ID,
    range: "ActionLinkMap!A1:Y10000",
    match: value => gatewayIdentity?.gateway_id
      ? value.gateway_id === gatewayIdentity.gateway_id || value.short_code === short_code
      : value.lead_id === lead_id && value.trace_id === trace_id && value.gateway_context === gateway_context,
    exact: value => value.client_id === client.client_id && value.assigned_agent_id === assigned_agent_id &&
      (!gatewayIdentity || value.gateway_id === gatewayIdentity.gateway_id),
    evidence: value => ({
      gateway_id: value.gateway_id || "",
      lead_id: value.lead_id,
      row_number: value._row_number
    }),
    create: append
  });
  if (observed?.row) {
    short_code = observed.row.short_code;
    public_url = observed.row.public_url;
  }

  return {
    INITIAL_RESPONSE_GATEWAY: {
      short_code,
      token: short_code,
      public_url,
      gateway_id: gatewayIdentity?.gateway_id || ""
    }
  };
}

async function createReleaseReminderQueueRow({
  sheets,
  client,
  lead_id,
  assigned_agent_id,
  trace_id,
  nowUtc,
  assignment_identity,
  continuation_context
}) {
  const reminderDelayMinutes =
    parseInt(client.reminder_1_delay_minutes, 10);

  if (!Number.isFinite(reminderDelayMinutes) || reminderDelayMinutes <= 0) {
    throw new Error(`Invalid reminder_1_delay_minutes for client_id: ${client.client_id}`);
  }

  const nextActionDue = continuation_context?.continuation?.plan?.reminder_due_ts_utc ||
    new Date(new Date(nowUtc).getTime() + reminderDelayMinutes * 60000).toISOString();

  const reminderRow = [
    trace_id,
    client.client_id,
    lead_id,
    "",
    client.lead_data_spreadsheet_id,
    assigned_agent_id,
    "TRUE",
    nextActionDue,
    "REMINDER_1",
    "",
    "",
    "",
    ...identityValues(assignment_identity)
  ];

  await reconcileReleaseCreate({
    context: continuation_context,
    step: "REMINDER",
    sheets,
    spreadsheetId: SHEET_ID,
    range: "ReminderQueue!A1:Z10000",
    match: value => value.lead_id === lead_id &&
      (assignment_identity ? value.assignment_id === assignment_identity.assignment_id : value.trace_id === trace_id),
    exact: value => value.client_id === client.client_id && value.assigned_agent_id === assigned_agent_id &&
      value.next_action_due_ts_utc === nextActionDue && value.active_monitoring === "TRUE" && value.trace_id === trace_id &&
      (!assignment_identity || value.lifecycle_id === assignment_identity.lifecycle_id),
    evidence: value => ({
      assignment_id: value.assignment_id || "",
      lead_id: value.lead_id,
      row_number: value._row_number
    }),
    create: () => sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: "ReminderQueue!A1",
      valueInputOption: "RAW",
      requestBody: { values: [reminderRow] }
    })
  });

  return {
    active_monitoring: true,
    next_action_due_ts_utc: nextActionDue,
    next_action_type: "REMINDER_1"
  };
}

const SMS_COMPLIANCE_FOOTER =
  "\n\nReply STOP to opt out. Reply HELP for help.";

function createReleaseObligationValidator(context) {
  return (record, key) => validateRoutingObligation({
    record,
    key,
    environment: context.config.environment,
    logicalReference: context.logicalReference,
    verifyResponse: context.coordinationClient.verify
  });
}

async function reconcileReleaseCreate({ context, step, sheets, spreadsheetId, range, match, exact, evidence, create }) {
  if (!context) {
    await create();
    return { state: "EXACT" };
  }
  const inspect = async () => {
    const values = (await sheets.spreadsheets.values.get({ spreadsheetId, range })).data.values || [];
    const objects = rowsToObjects(values);
    return inspectUniqueRows(objects, {
      match,
      exact,
      evidence: value => evidence
        ? evidence({ ...value, _row_number: objects.indexOf(value) + 2 })
        : { row_number: objects.indexOf(value) + 2 }
    });
  };
  return reconcileCreateStep({
    store: context.obligationStore,
    key: context.operationKey,
    validate: createReleaseObligationValidator(context),
    step,
    inspect,
    create,
    afterCreate: releaseTestRuntime?.afterRoutingConsequenceCreate
  });
}

async function reconcileReleaseMutation({ context, step, inspect, apply, authorizeBeforeApply }) {
  if (!context) {
    await apply();
    return { state: "EXACT" };
  }
  return reconcileMutationStep({
    store: context.obligationStore,
    key: context.operationKey,
    validate: createReleaseObligationValidator(context),
    step,
    inspect,
    apply,
    authorizeBeforeApply,
    afterApply: releaseTestRuntime?.afterRoutingConsequenceCreate
  });
}

function appendSmsComplianceFooter(message) {
  const normalizedMessage =
    String(message || "");

  if (
    normalizedMessage.includes("Reply STOP to opt out.") ||
    normalizedMessage.includes("Reply HELP for help.")
  ) {
    return normalizedMessage;
  }

  return `${normalizedMessage}${SMS_COMPLIANCE_FOOTER}`;
}

async function sendSmsIfEnabled({ to, message }) {
  const enabled =
    String(process.env.ENABLE_SMS_SEND || "").toLowerCase() === "true";

  const finalMessage =
    appendSmsComplianceFooter(message);

  if (!enabled) {
    return {
      sent: false,
      reason: "SMS sending disabled (ENABLE_SMS_SEND != true)",
      final_message: finalMessage
    };
  }

  const accountSid =
    process.env.TWILIO_ACCOUNT_SID;

  const authToken =
    process.env.TWILIO_AUTH_TOKEN;

  const from =
    process.env.TWILIO_FROM_PHONE;

  if (!accountSid || !authToken || !from) {
    throw new Error("Missing Twilio environment variables.");
  }

  const client =
    twilio(accountSid, authToken);

  const result =
    await client.messages.create({
      body: finalMessage,
      from,
      to
    });

  return {
    sent: true,
    sid: result.sid,
    final_message: finalMessage
  };
}

async function completeReleaseQueueRow({
  sheets,
  spreadsheetId,
  releaseHeaders,
  releaseRowNumber,
  assignedAgentId,
  nowUtc
}) {
  const statusIndex =
    getRequiredHeaderIndex(releaseHeaders, "status");

  const releasedTsUtcIndex =
    getRequiredHeaderIndex(releaseHeaders, "released_ts_utc");

  const releaseResultIndex =
    getRequiredHeaderIndex(releaseHeaders, "release_result");

  const assignedAgentIdIndex =
    getRequiredHeaderIndex(releaseHeaders, "assigned_agent_id");

  const updates = [
    {
      index: statusIndex,
      value: "RELEASED"
    },
    {
      index: releasedTsUtcIndex,
      value: nowUtc
    },
    {
      index: releaseResultIndex,
      value: "RELEASED_TO_AGENT"
    },
    {
      index: assignedAgentIdIndex,
      value: assignedAgentId
    }
  ];

  for (const update of updates) {
    const column =
      columnNumberToLetter(update.index + 1);

    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `ReleaseQueue!${column}${releaseRowNumber}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[update.value]]
      }
    });
  }

  return {
    status: "RELEASED",
    released_ts_utc: nowUtc,
    release_result: "RELEASED_TO_AGENT",
    assigned_agent_id: assignedAgentId
  };
}

async function appendLeadLifecycleEvent({
  sheets,
  spreadsheetId,
  event_id,
  event_ts_utc,
  client_id,
  lead_id,
  trace_id,
  event_type,
  event_stage,
  event_source,
  assigned_agent_id,
  gateway_context,
  selected_action,
  notes
}) {
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "LeadLifecycleLog!A1",
    valueInputOption: "RAW",
    requestBody: {
      values: [[
        event_id,
        event_ts_utc,
        client_id,
        lead_id,
        trace_id,
        event_type,
        event_stage,
        event_source,
        assigned_agent_id || "",
        gateway_context || "",
        selected_action || "",
        notes || ""
      ]]
    }
  });
}

async function markReleaseQueueFailed({
  sheets,
  spreadsheetId,
  releaseHeaders,
  releaseRowNumber,
  failedStage,
  errorMessage,
  nowUtc
}) {
  const statusIndex =
    getRequiredHeaderIndex(releaseHeaders, "status");

  const releaseResultIndex =
    getRequiredHeaderIndex(releaseHeaders, "release_result");

  const notesIndex =
    releaseHeaders.indexOf("notes");

  const failedResult =
    `FAILED_${failedStage}`;

  const updates = [
    {
      index: statusIndex,
      value: "RELEASE_FAILED"
    },
    {
      index: releaseResultIndex,
      value: failedResult
    }
  ];

  for (const update of updates) {
    const column =
      columnNumberToLetter(update.index + 1);

    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `ReleaseQueue!${column}${releaseRowNumber}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[update.value]]
      }
    });
  }

  if (notesIndex !== -1) {
    const column =
      columnNumberToLetter(notesIndex + 1);

    const existingNotesRes =
      await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `ReleaseQueue!${column}${releaseRowNumber}`
      });

    const existingNotes =
      existingNotesRes.data.values?.[0]?.[0] || "";

    const appendedNotes =
      `${existingNotes}\n[${nowUtc}] Release failed at ${failedStage}: ${errorMessage}`.trim();

    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `ReleaseQueue!${column}${releaseRowNumber}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[appendedNotes]]
      }
    });
  }

  return {
    status: "RELEASE_FAILED",
    release_result: failedResult,
    failed_stage: failedStage,
    error_message: errorMessage
  };
}

exports._test = {
  assertNoPendingReleaseConsequences,
  assertReleaseContinuationBinding,
  classifyReleaseAdmission,
  classifyReleaseLeadAdmission,
  createReleaseInitialActionLink,
  createReleaseReminderQueueRow,
  getCoordinatedReleaseRoutingState,
  updateLeadLogAfterReleaseAssignment,
  setRuntime(runtime) { releaseTestRuntime = runtime; }
};
