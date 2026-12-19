"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {createNetlifyAnalyticsSource,intakeSourceIdentity}=require("../netlify/functions/_shared/netlify-analytics-source");
test("independent: one immediate transition cannot acquire a second epoch plan through alternate operational key", async()=>{
  const records=new Map();
  const storage={
    async readStrong(key){return records.has(key)?{status:"FOUND",qualified:true,record:structuredClone(records.get(key))}:{status:"ABSENT",settled:true};},
    async createIfAbsent(key,value){if(!records.has(key))records.set(key,structuredClone(value));}
  };
  const api=createNetlifyAnalyticsSource({storage,census:{},authority:{}});
  const scope={environment:"UAT",client_id:"probe-client",coverage_epoch_id:"epoch-a",source_id:"NETLIFY_INTAKE"};
  const kind="IMMEDIATE_INTAKE", source_event_id="event-probe", lead_id="lead-probe", policy_snapshot_id="policy-probe",
    trace_id="trace-probe", ts="2026-12-18T00:00:00.000Z";
  const transition_key={kind,authoritative_record_id:intakeSourceIdentity(scope,kind,source_event_id).acceptance_id};
  const key={scope,transition_key,operational_key:"route-probe-a"};
  const subject={environment:scope.environment,client_id:scope.client_id,lead_id};
  const owner={lifecycle_id:lead_id,policy_snapshot_id,assignment_id:"assignment-probe",assignment_sequence:1,
    owner_epoch_id:"owner-probe",agent_id_snapshot:"agent-probe",assigned_agent_id:"agent-probe"};
  const w=(store,record_id,values)=>({store,record_id,actor_type:"SYSTEM",values:{...subject,...values}});
  const plan={layout:"COMPLETE",admission_mode:"COORDINATED",lead_id,policy_snapshot_id,trace_id,
    issuer:"probe-issuer",epoch_binding_ref:"epoch-binding-a",source_event_id,
    snapshot_refs:{policy:{event_key:"policy-probe",fact_hash:"a".repeat(64)},agent:{event_key:"agent-probe",fact_hash:"b".repeat(64)}},
    expected_phases:{
      ACCEPTANCE:w("LeadLog_Active",lead_id,{created_timestamp:ts,status:"NEW",lifecycle_id:lead_id,policy_snapshot_id,lead_index_bound:true,idempotency_bound:true}),
      OPENING:w("LeadLog_Active","opening-probe",{event_ts_utc:ts,event_type:"INITIAL_LEADLOG_CREATION",trace_id}),
      ASSIGNMENT:w("LeadLog_Active",lead_id,{...owner,assignment_ts_utc:ts}),
      GATEWAY:w("ActionLinkMap","gateway-probe",{...owner,gateway_id:"gateway-probe",gateway_context:"INITIAL_RESPONSE_GATEWAY",created_ts_utc:ts,expires_ts_utc:null})
    }};
  assert.equal((await api.createPlanOrRead(key,plan)).status,"VERIFIED");
  const alternate={...key,scope:{...scope,coverage_epoch_id:"epoch-b"},operational_key:"route-probe-b"};
  const outcome=await api.createPlanOrRead(alternate,{...plan,epoch_binding_ref:"epoch-binding-b"});
  assert.equal(outcome.status,"CONFLICT","same authoritative transition must not establish another immutable plan by changing caller-supplied operational key and epoch");
  assert.equal(records.size,1);
});
