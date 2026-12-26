// W5 material-intake structured adapter on top of the proven single-call
// DeepSeek transport. W5 needs its own tool schema: the W3 math "units" shape
// cannot represent stems, options, answer status, analysis or figures.
//
// This module performs no I/O on its own. The caller injects an atomic
// reserve(permit) and transport; the shared core reserves before the one paid
// request, never retries, and only returns allow-listed field diagnostics.
import { callDeepSeekStructured, DEEPSEEK_MODEL } from '../w3-ai/deepseek-candidate.mjs';
import { normalizeContent } from './material-domain.mjs';

export const MATERIAL_AI_PROVIDER = 'deepseek';
export const MATERIAL_AI_MODEL = DEEPSEEK_MODEL;
const toolName = 'submit_material_result';
const QUESTION_KEYS = ['id', 'stem', 'options', 'answer', 'analysis', 'figures'];
const textBlock = { type: 'object', additionalProperties: false, required: ['kind', 'value'], properties: {
  kind: { type: 'string', enum: ['text', 'latex'] },
  value: { type: 'string', minLength: 1, maxLength: 20000 },
} };
const option = { type: 'object', additionalProperties: false, required: ['label', 'text'], properties: {
  label: { type: 'string', minLength: 1, maxLength: 8 },
  text: { type: 'string', minLength: 1, maxLength: 5000 },
} };
const figure = { type: 'object', additionalProperties: false, required: ['id', 'role', 'caption'], properties: {
  id: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' },
  role: { type: 'string', enum: ['REQUIRED', 'OPTIONAL'] },
  caption: { type: 'string', maxLength: 500 },
} };
const tool = {
  type: 'function',
  function: {
    name: toolName,
    description: 'Return the material questions recognized from the image using the W5 preview structure. Never invent missing text, answers, options, figures or attachment ids.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['questions', 'uncertainty'],
      properties: {
        uncertainty: { type: 'string', maxLength: 12000 },
        questions: { type: 'array', minItems: 1, maxItems: 100, items: {
          type: 'object', additionalProperties: false, required: QUESTION_KEYS,
          properties: {
            id: { type: 'integer', minimum: 1, maximum: 100 },
            stem: { type: 'array', minItems: 1, maxItems: 100, items: textBlock },
            options: { type: 'array', maxItems: 20, items: option },
            answer: { type: 'object', additionalProperties: false, required: ['status', 'text'], properties: {
              status: { type: 'string', enum: ['PRESENT', 'MISSING', 'UNMATCHED'] },
              text: { type: 'string', maxLength: 20000 },
            } },
            analysis: { type: 'string', maxLength: 20000 },
            figures: { type: 'array', maxItems: 20, items: figure },
          },
        } },
      },
    },
  },
};
const prompt = '请识别图片中的学习题目，并用 submit_material_result 工具一次返回全部结果。只依据图片可见内容：题干文字与公式分别放入 stem 的 text/latex 块；选择题选项放入 options（label 为 A/B/C/D 等）；图片给出答案时 answer.status 为 PRESENT 并填写 text，未给出答案时为 MISSING 且 text 为空，无法确认对应关系时为 UNMATCHED；推导或解析放入 analysis。图片中的插图只需在 figures 中用 id、role（REQUIRED 表示缺图会导致题目不完整）和 caption 标记，不要编造 attachmentId、不要补造缺失的文字、选项、答案或图形；不确定之处写入 uncertainty。questions 内 id 从 1 开始且不重复。只调用一次 submit_material_result 工具，返回符合 schema 的严格 JSON。';

function normalizedQuestion(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('INVALID_RESPONSE');
  const keys = Object.keys(item);
  if (keys.length !== QUESTION_KEYS.length || !QUESTION_KEYS.every(key => Object.hasOwn(item, key))) {
    throw Error('INVALID_RESPONSE');
  }
  if (!Number.isSafeInteger(item.id) || item.id < 1 || item.id > 100) throw Error('INVALID_RESPONSE');
  if (!Array.isArray(item.figures)) throw Error('INVALID_RESPONSE');
  const figures = item.figures.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== 3 ||
        typeof value.id !== 'string' || typeof value.role !== 'string' || typeof value.caption !== 'string') {
      throw Error('INVALID_RESPONSE');
    }
    // The model may describe a figure but can never attach an upload id.
    return { id: value.id, role: value.role, caption: value.caption, attachmentId: null };
  });
  return normalizeContent({ stem: item.stem, options: item.options, answer: item.answer,
    analysis: item.analysis, figures }, () => false);
}

/** Strict validator for the W5 material tool payload. Throws on any deviation. */
export function parseMaterialCandidate(raw) {
  const choice = raw?.choices?.[0];
  const message = choice?.message;
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const call = calls[0];
  if (choice?.finish_reason !== 'tool_calls' || calls.length !== 1 || call?.type !== 'function' ||
      call.function?.name !== toolName || typeof call.function?.arguments !== 'string') {
    throw Error('INVALID_RESPONSE');
  }
  const result = JSON.parse(call.function.arguments);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('INVALID_RESPONSE');
  if (Object.keys(result).length !== 2 || !Object.hasOwn(result, 'questions') ||
      !Object.hasOwn(result, 'uncertainty')) throw Error('INVALID_RESPONSE');
  if (typeof result.uncertainty !== 'string' || result.uncertainty.length > 12000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(result.uncertainty)) throw Error('INVALID_RESPONSE');
  if (!Array.isArray(result.questions) || result.questions.length < 1 || result.questions.length > 100) {
    throw Error('INVALID_RESPONSE');
  }
  const seen = new Set();
  const questions = result.questions.map(item => {
    const content = normalizedQuestion(item);
    if (seen.has(item.id)) throw Error('INVALID_RESPONSE');
    seen.add(item.id);
    return { sourceKey: `live:${item.id}`, content };
  });
  return { questions, uncertainty: result.uncertainty };
}

/** Allow-listed diagnostic field names for an invalid material tool payload. */
export function materialFailureFields(raw) {
  const failed = [];
  const choices = Array.isArray(raw?.choices) ? raw.choices : [];
  if (!choices.length) return ['choices'];
  const choice = choices[0];
  if (!choice || typeof choice !== 'object') return ['choices[0]'];
  if (choice.finish_reason !== 'tool_calls') failed.push('choices[0].finish_reason');
  const message = choice.message;
  if (!message || typeof message !== 'object') { failed.push('choices[0].message'); return failed; }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (calls.length !== 1) failed.push('choices[0].message.tool_calls.length');
  const call = calls[0];
  if (!call || typeof call !== 'object') {
    if (calls.length) failed.push('choices[0].message.tool_calls[0]');
    return failed;
  }
  if (call.type !== 'function') failed.push('choices[0].message.tool_calls[0].type');
  if (call.function?.name !== toolName) failed.push('choices[0].message.tool_calls[0].function.name');
  const args = call.function?.arguments;
  if (typeof args !== 'string') { failed.push('choices[0].message.tool_calls[0].function.arguments'); return failed; }
  let result;
  try { result = JSON.parse(args); } catch {
    failed.push('choices[0].message.tool_calls[0].function.arguments');
    return failed;
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) { failed.push('arguments'); return failed; }
  if (typeof result.uncertainty !== 'string' || result.uncertainty.length > 12000) failed.push('arguments.uncertainty');
  if (!Array.isArray(result.questions)) { failed.push('arguments.questions'); return failed; }
  if (result.questions.length === 0 || result.questions.length > 100) {
    failed.push('arguments.questions.length');
  } else {
    const seen = new Set();
    for (let qi = 0; qi < result.questions.length; qi++) {
      const item = result.questions[qi];
      if (!item || typeof item !== 'object' || Array.isArray(item)) { failed.push(`arguments.questions[${qi}]`); break; }
      if (!Number.isSafeInteger(item.id) || item.id < 1 || item.id > 100 || seen.has(item.id)) {
        failed.push(`arguments.questions[${qi}].id`);
        break;
      }
      seen.add(item.id);
      try { normalizedQuestion(item); } catch { failed.push(`arguments.questions[${qi}]`); break; }
    }
  }
  return failed;
}

/**
 * One paid DeepSeek call for a W5 material image. Inputs and the permit are
 * validated before reserve(); reserve() runs before any transport I/O and the
 * provider is never called twice.
 */
export async function recognizeMaterialWithDeepSeek({ job, bytes, mimeType, apiKey, permit,
  reserve, transport, timeoutMs = 15000 }) {
  return callDeepSeekStructured({ job, bytes, mimeType, apiKey, permit, reserve, transport, timeoutMs,
    expectedModel: MATERIAL_AI_MODEL,
    buildRequest: () => ({ model: MATERIAL_AI_MODEL, stream: false, max_tokens: 512, temperature: 0,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + bytes.toString('base64'), detail: 'high' } },
      ] }],
      tools: [tool],
      tool_choice: { type: 'function', function: { name: toolName } } }),
    validate: parseMaterialCandidate,
    failureFields: materialFailureFields,
    validationStage: 'material-validation',
  });
}
