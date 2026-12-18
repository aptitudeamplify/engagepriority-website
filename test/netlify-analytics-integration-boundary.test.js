"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const contract = require("../netlify/functions/_shared/analytics-contract");
const {projectNetlifyFacts} = require("../netlify/functions/_shared/netlify-intake-release-analytics");
const {createNetlifyAnalyticsIntegration} = require("../netlify/functions/_shared/netlify-analytics-integration");
const {base64UrlHmac,responseFactHashObject,responseSigningObject} = require("../netlify/functions/_shared/analytics-auth");
const {createNetlifyReservation} = require(path.resolve(process.env.EP_RESERVATION_FIXTURE));
const base = require("./fixtures/analytics/netlify/immutable-boundaries.json");
const responseTemplate = require("./fixtures/analytics/gas/signed-response.json");
const stamp = "2026-12-18T00:10:00.000Z";
function independentCase() {
  const b = structuredClone(base.held);
  const command = {scope:b.scope,transition_key:b.transition_key};
  const config = {url:"https://example.invalid/reviewer",environment:"UAT",issuer:"reviewer-fixture",sourceId:"NETLIFY_INTAKE",requestKeyId:"review-request-key",requestSecret:"test-only-req",responseKeyId:"review-response-key",responseSecret:"test-only-res"};
  const state = {qualified:true, scope:b.scope, openings:[], earlier_writes_settled:true,
    prefix:{kind:"VERIFIED_EMPTY",verified:true,last_sequence:0,event_keys:[]},
    submission_gate:{qualified:true,client_complete:true,verified_through:0,prefix_last:0,confirmed_manifest_sha256:[]}};
  let clock = Date.parse(stamp);
  let writerCalls = [];
  let initialResult;
  let mutateReserve = r=>r, mutateRead = r=>r, receiptChanges = {};
  const journal = createNetlifyReservation({contract,now:()=>stamp,
    authority:{verifyScope:s=>({qualified:true,scope:s,issuer:config.issuer}),
      verifyBinding:q=>({qualified:true,scope:b.scope,issuer:config.issuer,transition_key:b.transition_key,
        snapshot_refs:b.snapshot_refs, ordered_facts:projectNetlifyFacts(b.scope,b.evidence),
        held_policy_bound:true,epoch:{binding_ref:b.epoch_binding_ref,from_utc:"2026-12-17T00:00:00.000Z",until_utc:null}})},
    storage:{withFence:(s,fn)=>fn({qualified:true,read:()=>structuredClone(state),
      appendAtomic:rows=>{state.openings.push(...structuredClone(rows));return {status:"APPENDED"};}})}});
  const api = createNetlifyAnalyticsIntegration({config, now:()=>new Date(clock),
    source:{readTransition:()=>structuredClone(b)},
    allocator:{reserveOrRead:i=>{initialResult=journal.reserveOrRead(i);return mutateReserve(structuredClone(initialResult));},
      readReservation:i=>mutateRead(journal.readReservation(i))},
    resolveResponseKey:q=>q.environment==="UAT"&&q.intended_issuer===config.issuer&&q.source_id==="NETLIFY_INTAKE"&&q.response_key_id===config.responseKeyId?config.responseSecret:null,
    writer:{submit:e=>{
      writerCalls.push(structuredClone(e));const r=e.request;
      const res={...responseTemplate,contract_version:r.contract_version,schema_version:r.schema_version,
      environment:e.auth.environment,intended_issuer:e.auth.issuer,request_id:r.request_id,batch_id:r.batch_id,
      client_id:r.client_id,coverage_epoch_id:r.coverage_epoch_id,source_id:r.source_id,
      first_source_sequence:r.first_source_sequence,last_source_sequence:r.last_source_sequence,
      result:"COMMITTED",duplicate:false,retryable:false,error_code:null,receipt_id:"review-receipt",
      committed_batch_count:r.batch_count,first_ledger_sequence_no:97,last_ledger_sequence_no:97+r.batch_count,
      committed_source_watermark:r.last_source_sequence,server_ts_utc:stamp,response_key_id:config.responseKeyId,...receiptChanges};
      res.response_fact_hash=contract.sha256Hex(responseFactHashObject(res));
      res.response_signature=base64UrlHmac(config.responseSecret,responseSigningObject(res));return res;
    }}});
  return {api,command,writerCalls,state,setReserve:f=>mutateReserve=f,setRead:f=>mutateRead=f,
    response:c=>receiptChanges=c,tick:()=>clock+=60000,initial:()=>initialResult};
}
test("independent: valid noninitial ledger bounds and duplicate exact semantic replay with later fresh auth",async()=>{
  const c=independentCase();
  assert.equal((await c.api.submitTransition(c.command)).status,"VERIFIED_RECEIPT");
  c.tick();c.response({result:"DUPLICATE_COMMITTED",duplicate:true});
  assert.equal((await c.api.replayReservation(c.command)).status,"VERIFIED_RECEIPT");
  assert.deepEqual(c.writerCalls[0].request,c.writerCalls[1].request);
  assert.notEqual(c.writerCalls[0].auth.issued_at_utc,c.writerCalls[1].auth.issued_at_utc);
  assert.notEqual(c.writerCalls[0].auth.nonce,c.writerCalls[1].auth.nonce);
  assert.equal(c.state.openings.length,2);
});
test("independent: signed commit with noncanonical server timestamp must not confirm",async()=>{
  const c=independentCase();c.response({server_ts_utc:"not-a-timestamp"});
  const o=await c.api.submitTransition(c.command);
  assert.equal(o.status,"UNCONFIRMED", "signed malformed receipt accepted: "+o.status);
});
test("independent: altered reservation ID must not attach signed receipt to unrelated reservation",async()=>{
  const c=independentCase();
  c.setReserve(r=>{r.reservation.reservation_id="different-reservation";return r;});
  const o=await c.api.submitTransition(c.command);
  assert.notEqual(o.status,"VERIFIED_RECEIPT","returned reservation identity differs from actual pinned journal: "+o.reservation_id);
  assert.equal(c.writerCalls.length,0);
});
test("independent: coherent but changed request/batch IDs on replay must not mint new semantic identity",async()=>{
  const c=independentCase();
  assert.equal((await c.api.submitTransition(c.command)).status,"VERIFIED_RECEIPT");
  c.setRead(r=>{r.reservation.request_id="replacement-request";r.reservation.request.request_id="replacement-request";
    r.reservation.batch_id="replacement-batch";r.reservation.request.batch_id="replacement-batch";return r;});
  c.tick();c.response({result:"DUPLICATE_COMMITTED",duplicate:true});
  const o=await c.api.replayReservation(c.command);
  assert.notEqual(o.status,"VERIFIED_RECEIPT","mutated semantic request identity received confirmation");
  assert.equal(c.writerCalls.length,1);
});
test("independent: ambiguous read outcome cannot issue writer submission or replacement allocation",async()=>{
  const c=independentCase();
  assert.equal((await c.api.submitTransition(c.command)).status,"VERIFIED_RECEIPT");
  c.setRead(()=>({status:"UNKNOWN_RESERVATION"}));
  assert.deepEqual(await c.api.replayReservation(c.command),{status:"UNCONFIRMED",reason:"UNKNOWN_RESERVATION"});
  assert.equal(c.writerCalls.length,1);assert.equal(c.state.openings.length,2);
});
