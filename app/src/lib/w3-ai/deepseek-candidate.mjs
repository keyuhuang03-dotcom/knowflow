// Explicit, single-call candidate transport. This module is not invoked by
// the replay service or routes, and has no ambient environment-key fallback.
// A caller must bind a fresh, externally budgeted permit to one owner and job
// and inject its transport/atomic reservation. Never retry a paid request.
import { createHash } from 'node:crypto';
import { parseReplay } from './store.mjs';

const endpoint = 'https://api.deepseek.com/chat/completions';
const model = 'deepseek-flash';
const fields = ['prompt','latex','answer','reasoning'];
const tool = { type:'function', function:{ name:'submit_math_result',
  description:'Return the extracted math questions, answers and reasoning; state uncertainty.',
  parameters:{ type:'object', additionalProperties:false, required:['questions','uncertainty'],
    properties:{ uncertainty:{type:'string'}, questions:{type:'array',items:{
      type:'object',additionalProperties:false,required:['id','units'],
      properties:{id:{type:'integer',minimum:1},units:{type:'array',items:{
        type:'object',additionalProperties:false,required:fields,
        properties:Object.fromEntries(fields.map(field=>[field,{type:'string'}])),
      }}}}} },
  },
} };

async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('AI_INVALID_RESPONSE');
  const pieces = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256 * 1024) throw Error('AI_INVALID_RESPONSE');
      pieces.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(pieces).toString('utf8'));
  } finally {
    await reader.cancel().catch(()=>{});
  }
}

export async function recognizeDeepSeekCandidate({job, bytes, mimeType, apiKey, permit,
  reserve, transport, timeoutMs=15000}) {
  if (!job?.owner || !job?.id || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length>2*1024*1024 ||
      !['image/png','image/jpeg','image/webp'].includes(mimeType) ||
      createHash('sha256').update(bytes).digest('hex') !== job.digest) throw Error('AI_INPUT_INVALID');
  if (typeof apiKey !== 'string' || !apiKey.trim() || typeof reserve !== 'function' ||
      typeof transport !== 'function' || permit?.owner !== job.owner || permit?.jobId !== job.id ||
      permit?.digest !== job.digest || permit?.model !== model ||
      !Number.isFinite(permit?.expiresAt) || permit.expiresAt <= Date.now() ||
      !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>20000) throw Error('AI_NOT_AUTHORIZED');
  // Reserve before I/O. Never refund on timeout: the upstream may have billed.
  // The caller is responsible for persistent reservation and verified pricing.
  if (await reserve(permit) !== true || permit.expiresAt <= Date.now()) throw Error('AI_BUDGET_DENIED');
  // Keep the timeout timer referenced until the request settles. An unref'd
  // abort timer lets a Node process with no other handles exit while the
  // transport promise is still pending, skipping failure accounting.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const signal = controller.signal;
  const body = {model,stream:false,max_tokens:512,temperature:0,
    messages:[{role:'user',content:[
      {type:'text',text:'Read the attached math exercise. Preserve the question wording; do not invent missing text or diagrams. Return answers and reasoning separately using the tool. Record uncertainties.'},
      {type:'image_url',image_url:{url:'data:'+mimeType+';base64,'+bytes.toString('base64')}},
    ]}],tools:[tool],tool_choice:{type:'function',function:{name:'submit_math_result'}}};
  try {
    let response;
    try {
      response = await transport(endpoint,{method:'POST',redirect:'error',signal,
        headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},body:JSON.stringify(body)});
    } catch {
      throw Error(signal.aborted ? 'AI_TIMEOUT' : 'AI_NETWORK');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(()=>{});
      throw Error(response.status===429 ? 'AI_RATE_LIMIT' : response.status>=500 ? 'AI_UPSTREAM' : 'AI_REJECTED');
    }
    let raw;
    try {
      raw = await boundedJson(response);
      if (signal.aborted) throw Error('AI_TIMEOUT');
      if (raw.model !== model || !Number.isSafeInteger(raw.usage?.prompt_tokens) ||
          !Number.isSafeInteger(raw.usage?.completion_tokens) || raw.usage.prompt_tokens<0 ||
          raw.usage.completion_tokens<0 || raw.usage.completion_tokens>512 ||
          raw.usage.total_tokens!==raw.usage.prompt_tokens+raw.usage.completion_tokens) throw Error('AI_INVALID_RESPONSE');
      const candidate = parseReplay(raw);
      if (!candidate.questions.length) throw Error('AI_INVALID_RESPONSE');
      return {raw, candidate, usage:{input:raw.usage.prompt_tokens,output:raw.usage.completion_tokens,
        total:raw.usage.total_tokens}};
    } catch {
      throw Error(signal.aborted ? 'AI_TIMEOUT' : 'AI_INVALID_RESPONSE');
    }
  } finally {
    clearTimeout(timeout);
  }
}
