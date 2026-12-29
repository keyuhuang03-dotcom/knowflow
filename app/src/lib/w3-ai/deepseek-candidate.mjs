// Explicit, single-call structured transport shared by the W3 AI-intake
// candidate and the W5 material-intake candidate. This module is not invoked
// by the replay service or routes, and has no ambient environment-key fallback.
// A caller must bind a fresh, externally budgeted permit to one owner and job
// and inject its transport/atomic reservation. Never retry a paid request.
import { createHash } from 'node:crypto';
import { parseReplay, validQuestions } from './store.mjs';

const endpoint = 'https://api.deepseek.com/chat/completions';
export const DEEPSEEK_MODEL = 'deepseek-flash';
const model = DEEPSEEK_MODEL;
const unitFields = ['prompt','latex','answer','reasoning'];
const safeLabel = value => value == null ? null :
  (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : '<unexpected>');
const safeInteger = value => Number.isSafeInteger(value) ? value : null;
const tool = { type:'function', function:{ name:'submit_math_result',
  description:'Return the extracted math questions, answers and reasoning; state uncertainty.',
  parameters:{ type:'object', additionalProperties:false, required:['questions','uncertainty'],
    properties:{ uncertainty:{type:'string',maxLength:12000}, questions:{type:'array',minItems:1,maxItems:100,items:{
      type:'object',additionalProperties:false,required:['id','units'],
      properties:{id:{type:'integer',minimum:1},units:{type:'array',minItems:1,maxItems:100,items:{
        type:'object',additionalProperties:false,required:unitFields,
        properties:Object.fromEntries(unitFields.map(field=>[field,{type:'string',maxLength:12000}])),
      }}}}} },
  },
} };

// The diagnostic is deliberately a closed, allow-listed projection. Never add
// arbitrary response fields, upstream error bodies, prompts or credentials.
export function responseDiagnostics(raw, httpStatus = null) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const choices = Array.isArray(source.choices) ? source.choices : [];
  const choice = choices[0];
  const message = choice && typeof choice === 'object' ? choice.message : undefined;
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const call = calls[0];
  const args = call?.function?.arguments;
  let argumentsJson = 'absent';
  if (typeof args === 'string') {
    argumentsJson = 'invalid';
    try { JSON.parse(args); argumentsJson = 'valid'; } catch {}
  }
  const knownTopLevelKeys = new Set(['id','object','created','model','choices','usage','system_fingerprint']);
  const topLevelKeys = Object.keys(source);
  const usage = source.usage && typeof source.usage === 'object' ? source.usage : {};
  return {
    httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
    model: safeLabel(source.model),
    finishReason: safeLabel(choice?.finish_reason),
    usage: {
      prompt_tokens: safeInteger(usage.prompt_tokens),
      completion_tokens: safeInteger(usage.completion_tokens),
      total_tokens: safeInteger(usage.total_tokens),
      prompt_cache_hit_tokens: safeInteger(usage.prompt_cache_hit_tokens),
      prompt_cache_miss_tokens: safeInteger(usage.prompt_cache_miss_tokens),
      reasoning_tokens: safeInteger(usage.completion_tokens_details?.reasoning_tokens),
    },
    response: {
      topLevelKeys: topLevelKeys.filter(key => knownTopLevelKeys.has(key)),
      unknownTopLevelKeyCount: topLevelKeys.filter(key => !knownTopLevelKeys.has(key)).length,
      choiceCount: choices.length,
      messagePresent: !!message && typeof message === 'object',
      messageContentType: Array.isArray(message?.content) ? 'array' : typeof message?.content,
      messageContentLength: typeof message?.content === 'string' ? message.content.length : null,
      reasoningContentLength: typeof message?.reasoning_content === 'string' ? message.reasoning_content.length : null,
      toolCallCount: calls.length,
      toolCallTypes: calls.slice(0, 5).map(item => safeLabel(item?.type)),
      toolNames: calls.slice(0, 5).map(item => safeLabel(item?.function?.name)),
      toolArgumentsLength: typeof args === 'string' ? args.length : null,
      toolArgumentsJson: argumentsJson,
    },
    failedFields: [],
  };
}

function usageFailures(raw, expectedModel = model, maxOutputTokens = 512) {
  const failed = [];
  if (raw?.model !== expectedModel) failed.push('model');
  const usage = raw?.usage;
  if (!Number.isSafeInteger(usage?.prompt_tokens) || usage.prompt_tokens < 0) failed.push('usage.prompt_tokens');
  if (!Number.isSafeInteger(usage?.completion_tokens) || usage.completion_tokens < 0 ||
      usage.completion_tokens > maxOutputTokens) failed.push('usage.completion_tokens');
  if (!Number.isSafeInteger(usage?.total_tokens) || usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) {
    failed.push('usage.total_tokens');
  }
  return failed;
}

// Mirror parseReplay's checks, but only report field locations, never content.
export function replayFailureFields(raw) {
  const failed = [];
  const choices = Array.isArray(raw?.choices) ? raw.choices : [];
  if (!choices.length) return ['choices'];
  const choice = choices[0];
  if (!choice || typeof choice !== 'object') return ['choices[0]'];
  if (choice.finish_reason !== 'tool_calls') failed.push('choices[0].finish_reason');
  const message = choice.message;
  if (!message || typeof message !== 'object') {
    failed.push('choices[0].message');
    return failed;
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (calls.length !== 1) failed.push('choices[0].message.tool_calls.length');
  const call = calls[0];
  if (!call || typeof call !== 'object') {
    if (calls.length) failed.push('choices[0].message.tool_calls[0]');
    return failed;
  }
  if (call.type !== 'function') failed.push('choices[0].message.tool_calls[0].type');
  if (call.function?.name !== 'submit_math_result') failed.push('choices[0].message.tool_calls[0].function.name');
  const args = call.function?.arguments;
  if (typeof args !== 'string') {
    failed.push('choices[0].message.tool_calls[0].function.arguments');
    return failed;
  }
  let result;
  try { result = JSON.parse(args); } catch {
    failed.push('choices[0].message.tool_calls[0].function.arguments');
    return failed;
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    failed.push('arguments');
    return failed;
  }
  if (typeof result.uncertainty !== 'string' || result.uncertainty.length > 12000) failed.push('arguments.uncertainty');
  if (!Array.isArray(result.questions)) {
    failed.push('arguments.questions');
    return failed;
  }
  if (result.questions.length === 0 || result.questions.length > 100) {
    failed.push('arguments.questions.length');
  } else if (!validQuestions(result.questions)) {
    let tagged = false;
    const seen = new Set();
    for (let qi = 0; qi < result.questions.length && !tagged; qi++) {
      const q = result.questions[qi];
      if (!q || typeof q !== 'object' || !Number.isSafeInteger(q.id) || q.id < 1 || seen.has(q.id)) {
        failed.push(`arguments.questions[${qi}].id`);
        break;
      }
      seen.add(q.id);
      if (Object.keys(q).some(key => !['id','units'].includes(key))) {
        failed.push(`arguments.questions[${qi}]`);
        break;
      }
      if (!Array.isArray(q.units) || q.units.length === 0 || q.units.length > 100) {
        failed.push(`arguments.questions[${qi}].units`);
        break;
      }
      for (let ui = 0; ui < q.units.length; ui++) {
        const unit = q.units[ui];
        if (!unit || typeof unit !== 'object' || Object.keys(unit).length !== 4 ||
            unitFields.some(key => typeof unit[key] !== 'string' || unit[key].length > 12000 ||
              /[\u0000-\u001f]/.test(unit[key]))) {
          failed.push(`arguments.questions[${qi}].units[${ui}]`);
          tagged = true;
          break;
        }
      }
    }
    if (!failed.some(field => field.startsWith('arguments.questions'))) failed.push('arguments.questions');
  }
  return failed;
}

async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) {
    const error = Error('AI_INVALID_RESPONSE');
    error.responseStage = 'response-body';
    throw error;
  }
  const pieces = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256 * 1024) {
        const error = Error('AI_INVALID_RESPONSE');
        error.responseStage = 'response-size';
        throw error;
      }
      pieces.push(Buffer.from(value));
    }
    try {
      return JSON.parse(Buffer.concat(pieces).toString('utf8'));
    } catch {
      const error = Error('AI_INVALID_RESPONSE');
      error.responseStage = 'response-json';
      throw error;
    }
  } finally {
    await reader.cancel().catch(()=>{});
  }
}

/**
 * Shared single-call structured completion core. `buildRequest()` returns the
 * provider request body; `validate(raw)` returns the accepted candidate or
 * throws/null. Only allow-listed diagnostic fields ever leave this function.
 * The caller owns the durable reservation and must never automatically retry.
 */
export async function callDeepSeekStructured({job, bytes, mimeType, apiKey, permit,
  reserve, transport, timeoutMs=15000, expectedModel=model, buildRequest, validate,
  failureFields, maxOutputTokens=512, validationStage='candidate-validation'}) {
  if (!job?.owner || !job?.id || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length>2*1024*1024 ||
      !['image/png','image/jpeg','image/webp'].includes(mimeType) ||
      createHash('sha256').update(bytes).digest('hex') !== job.digest) throw Error('AI_INPUT_INVALID');
  if (typeof apiKey !== 'string' || !apiKey.trim() || typeof reserve !== 'function' ||
      typeof transport !== 'function' || permit?.owner !== job.owner || permit?.jobId !== job.id ||
      permit?.digest !== job.digest || permit?.model !== expectedModel ||
      !Number.isFinite(permit?.expiresAt) || permit.expiresAt <= Date.now() ||
      !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>20000) throw Error('AI_NOT_AUTHORIZED');
  if (typeof buildRequest !== 'function' || typeof validate !== 'function' || typeof failureFields !== 'function') {
    throw Error('AI_NOT_AUTHORIZED');
  }
  // Reserve before I/O. Never refund on timeout: the upstream may have billed.
  // The caller is responsible for persistent reservation and verified pricing.
  if (await reserve(permit) !== true || permit.expiresAt <= Date.now()) throw Error('AI_BUDGET_DENIED');
  // Keep the timeout timer referenced until the request settles. An unref'd
  // abort timer lets a Node process with no other handles exit while the
  // transport promise is still pending, skipping failure accounting.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const signal = controller.signal;
  const diagnostic = { ...responseDiagnostics(null), stage: 'transport' };
  const fail = (code, patch = {}) => {
    const error = Error(code);
    error.diagnostic = { ...diagnostic, ...patch };
    return error;
  };
  try {
    // deepseek-flash enables thinking by default. A named tool_choice is not
    // accepted while thinking is on, and thinking tokens can consume the small
    // structured-output budget. Each W3/W5 request body disables it explicitly.
    const body = buildRequest();
    let response;
    try {
      response = await transport(endpoint,{method:'POST',redirect:'error',signal,
        headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},body:JSON.stringify(body)});
    } catch {
      throw fail(signal.aborted ? 'AI_TIMEOUT' : 'AI_NETWORK', { stage: signal.aborted ? 'timeout' : 'transport' });
    }
    diagnostic.httpStatus = Number.isInteger(response?.status) ? response.status : null;
    if (!response.ok) {
      await response.body?.cancel().catch(()=>{});
      throw fail(response.status===429 ? 'AI_RATE_LIMIT' : response.status>=500 ? 'AI_UPSTREAM' : 'AI_REJECTED',
        { stage: 'http', httpStatus: response.status });
    }
    let raw;
    try {
      raw = await boundedJson(response);
    } catch (error) {
      if (signal.aborted) throw fail('AI_TIMEOUT', { stage: 'timeout' });
      throw fail('AI_INVALID_RESPONSE', { stage: error.responseStage || 'response-body' });
    }
    if (signal.aborted) throw fail('AI_TIMEOUT', { stage: 'timeout' });
    Object.assign(diagnostic, responseDiagnostics(raw, response.status));
    diagnostic.stage = 'validate-usage';
    diagnostic.failedFields = usageFailures(raw, expectedModel, maxOutputTokens);
    if (diagnostic.failedFields.length) throw fail('AI_INVALID_RESPONSE');
    diagnostic.stage = validationStage;
    let candidate = null;
    try {
      candidate = validate(raw);
    } catch {
      candidate = null;
    }
    if (!candidate) {
      diagnostic.failedFields = failureFields(raw);
      if (!diagnostic.failedFields.length) diagnostic.failedFields = ['response-validation'];
      throw fail('AI_INVALID_RESPONSE');
    }
    return {raw, candidate, usage:{input:raw.usage.prompt_tokens,output:raw.usage.completion_tokens,
      total:raw.usage.total_tokens}};
  } finally {
    clearTimeout(timeout);
  }
}

// W3 AI-intake adapter: the request, tool and replay validation are unchanged.
export async function recognizeDeepSeekCandidate({job, bytes, mimeType, apiKey, permit,
  reserve, transport, timeoutMs=15000}) {
  const multi = permit?.taskType === "THREE_QUESTION_EXTRACTION";
  if (permit?.taskType !== undefined && !multi) throw Error("AI_NOT_AUTHORIZED");
  const maxOutputTokens = multi ? 1024 : 512;
  return callDeepSeekStructured({job, bytes, mimeType, apiKey, permit, reserve, transport, timeoutMs,
    expectedModel: model, maxOutputTokens,
    buildRequest: () => ({model,stream:false,max_tokens:maxOutputTokens,temperature:0,thinking:{type:'disabled'},
      messages:[{role:'user',content:[
        {type:'text',text:'请识别图片中的数学题目并完成解答。保留题干原意，不要补造缺失的文本或图形；不确定之处写入 uncertainty。每题把题干与公式分别放在 prompt、latex，答案放 answer，推导放 reasoning。只调用一次 submit_math_result 工具，返回符合 schema 的严格 JSON。' + (multi ? '按顺序返回恰好三道题，ID依次为1、2、3。' : '')},
        {type:'image_url',image_url:{url:'data:'+mimeType+';base64,'+bytes.toString('base64'),detail:'high'}},
      ]}],tools:[tool],tool_choice:{type:'function',function:{name:'submit_math_result'}}}),
    validate: raw => {
      const candidate = parseReplay(raw);
      if (multi && (candidate.questions.length !== 3 ||
        candidate.questions.some((q, i) => q.id !== i + 1))) return null;
      return candidate.questions.length ? candidate : null;
    },
    failureFields: replayFailureFields,
    validationStage: 'replay-validation',
  });
}
