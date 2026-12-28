import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recognizeDeepSeekCandidate } from "../src/lib/w3-ai/deepseek-candidate.mjs";
import { createJob, jobView, runAiOne } from "../src/lib/w3-ai/store.mjs";
import { openCandidateDatabase } from "../src/lib/w3/candidate-db.mjs";

const bytes = Buffer.from("synthetic-image-transport-fixture");
const digest = createHash("sha256").update(bytes).digest("hex");
const job = {id:"job",owner:"owner",digest};
const raw = {model:"deepseek-flash",usage:{prompt_tokens:100,completion_tokens:50,total_tokens:150},
  choices:[{finish_reason:"tool_calls",message:{tool_calls:[{type:"function",function:{
    name:"submit_math_result",arguments:JSON.stringify({uncertainty:"",questions:[
      {id:1,units:[{prompt:"Solve x+1=2",latex:"x+1=2",answer:"1",reasoning:"Subtract 1"}]}
    ]})}}]}}]};
const permit = {owner:"owner",jobId:"job",digest,model:"deepseek-flash",expiresAt:Date.now()+60_000};
function options() {
  let reserved = false;
  return {job,bytes,mimeType:"image/png",apiKey:"synthetic-test-only",permit,
    reserve:async()=>{if(reserved)return false;reserved=true;return true;},
    transport:async()=>Response.json(raw)};
}
test("DeepSeek candidate: bound reservation, one request, structured result, no retry",async()=>{
  const opt=options(); let calls=0;
  const transport=async(url:string,init:RequestInit)=>{
    calls++; assert.equal(url,"https://api.deepseek.com/chat/completions");
    assert.equal(init.redirect,"error");
    const body=JSON.parse(String(init.body));
    assert.equal(body.max_tokens,512); assert.equal(body.model,"deepseek-flash");
    assert.deepEqual(body.thinking,{type:"disabled"});
    assert.equal(body.messages[0].content[1].image_url.detail,"high");
    assert.equal(body.tools[0].function.parameters.properties.questions.minItems,1);
    return Response.json(raw);
  };
  const result=await recognizeDeepSeekCandidate({...opt,transport});
  assert.equal(result.candidate.questions[0].units[0].answer,"1");
  assert.equal(result.usage.total,150);
  await assert.rejects(recognizeDeepSeekCandidate({...opt,transport}),/AI_BUDGET_DENIED/);
  assert.equal(calls,1);
});
test("DeepSeek candidate: wrong owner, digest, expired authorization, missing key all fail before I/O",async()=>{
  let calls=0;
  const transport=async()=>{calls++;return Response.json(raw);};
  for(const override of [{permit:{...permit,owner:"other"}},{permit:{...permit,expiresAt:0}},
    {bytes:Buffer.from("different")},{apiKey:""}]) {
    await assert.rejects(recognizeDeepSeekCandidate({...options(),transport,...override}));
  }
  assert.equal(calls,0);
});
test("DeepSeek candidate: no automatic retry for 429, 5xx, timeout, invalid output",async()=>{
  for(const [code,status] of [["AI_RATE_LIMIT",429],["AI_UPSTREAM",503]] as const){
    let calls=0;
    await assert.rejects(recognizeDeepSeekCandidate({...options(),transport:async()=>{
      calls++;return new Response("error",{status});}}),new RegExp(code));assert.equal(calls,1);
  }
  await assert.rejects(recognizeDeepSeekCandidate({...options(),timeoutMs:20,transport:async(_url:string,init:RequestInit)=>{
    await new Promise((_,reject)=>{init.signal?.addEventListener("abort",()=>reject(Error("abort")));setTimeout(()=>reject(Error("timeout")),100);});
    return Response.json(raw);
  }}),/AI_TIMEOUT/);
  await assert.rejects(recognizeDeepSeekCandidate({...options(),transport:async()=>Response.json({...raw,model:"unexpected"})}),/AI_INVALID_RESPONSE/);
});
test("DeepSeek synthetic capture can be consumed by real replay worker with owner and immutable version",async()=>{
  const root=mkdtempSync(join(tmpdir(),"w3-deepseek-replay-"));
  const db=openCandidateDatabase(join(root,"candidate.sqlite"));
  try{
    const created=createJob(db,"owner","operation","attachment",digest)!;
    const result=await recognizeDeepSeekCandidate({...options(),job:{...job,id:created.id},
      permit:{...permit,jobId:created.id}});
    await runAiOne(db,async()=>result.raw);
    const current=jobView(db,"owner",created.id);
    assert.ok(current);
    assert.equal(current.status,"READY");
    assert.equal(jobView(db,"other",created.id),null);
    const version=jobView(db,"owner",created.id,1);
    assert.ok(version);
    assert.equal(version.questions[0].units[0].answer,"1");
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
