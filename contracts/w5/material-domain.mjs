import { createHash } from "node:crypto";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_QUESTIONS_PER_JOB = 100;
export const MATERIAL_MODES = Object.freeze(["ARCHIVE_REPLAY", "LIVE_AI"]);
export const MATERIAL_STATUSES = Object.freeze(["QUEUED", "PROCESSING", "PARTIAL", "READY", "FAILED", "ABANDONED"]);
export const QUESTION_STATUSES = Object.freeze(["COMPLETE", "INCOMPLETE"]);
export const ATTACHMENT_ROLES = Object.freeze(["REQUIRED", "OPTIONAL"]);
export const MIME_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp"]);

export class AppError extends Error {
  constructor(status, code, message = code) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
  }
}

const bad = (message = "请求内容不符合素材提题契约") => new AppError(400, "INVALID_REQUEST", message);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, allowed, required = allowed) => {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return required.every(key => keys.includes(key)) && keys.every(key => allowed.includes(key));
};
const text = (value, min, max, label) => {
  if (typeof value !== "string" || value.length < min || value.length > max) throw bad(`${label} 长度不合法`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw bad(`${label} 含控制字符`);
  return value;
};

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export function digest(value) {
  return createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(canonical(value))).digest("hex");
}

export function normalizeUpload(input, maxBytes = MAX_IMAGE_BYTES) {
  if (!exact(input, ["fileName", "mimeType", "contentBase64"])) throw bad();
  const rawName = text(input.fileName, 1, 255, "fileName").trim();
  if (!rawName || /[\\/]/.test(rawName)) throw bad("fileName 只能是文件名，不能包含路径");
  const fileName = rawName.normalize("NFC");
  if (!MIME_TYPES.includes(input.mimeType)) {
    throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "仅接受 PNG、JPEG 或 WebP 图片");
  }
  const encoded = text(input.contentBase64, 1, Math.ceil(maxBytes / 3) * 4 + 8, "contentBase64");
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw bad("图片不是有效的 Base64");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length) throw bad("图片不能为空");
  if (bytes.length > maxBytes) throw new AppError(413, "FILE_TOO_LARGE", `单张图片不得超过 ${maxBytes} 字节`);
  const expected = encoded.replace(/=+$/, "").length * 3 / 4;
  if (Math.floor(expected) !== bytes.length) throw bad("图片不是有效的 Base64");
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const webp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if ((input.mimeType === "image/png" && !png) || (input.mimeType === "image/jpeg" && !jpeg) || (input.mimeType === "image/webp" && !webp)) {
    throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "图片内容与声明的 MIME 类型不一致");
  }
  return { fileName, mimeType: input.mimeType, bytes, byteSize: bytes.length, sha256: digest(bytes) };
}

function normalizeBlock(value) {
  if (!exact(value, ["kind", "value"])) throw bad("题干块必须只含 kind/value");
  if (!["text", "latex"].includes(value.kind)) throw bad("题干块只支持 text/latex");
  const size = text(value.value.trim(), 1, value.kind === "latex" ? 4000 : 20000, "题干块");
  return { kind: value.kind, value: size };
}

function normalizeOption(value) {
  if (!exact(value, ["label", "text"])) throw bad("选项必须只含 label/text");
  return { label: text(value.label.trim(), 1, 8, "选项标签"), text: text(value.text.trim(), 1, 5000, "选项内容") };
}

function normalizeAnswer(value) {
  if (!exact(value, ["status", "text"])) throw bad("answer 必须只含 status/text");
  if (!["PRESENT", "MISSING", "UNMATCHED"].includes(value.status)) throw bad("答案状态不合法");
  const answer = text(value.text.trim(), 0, 20000, "答案");
  if (value.status === "PRESENT" && !answer) throw bad("PRESENT 答案不能为空");
  if (value.status === "MISSING" && answer) throw bad("MISSING 答案不能携带文本");
  return { status: value.status, text: answer };
}

function normalizeExtractedFigure(value) {
  if (!exact(value, ["id", "role", "attachmentId", "caption"])) throw bad("figure 字段不完整");
  if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.id)) throw bad("figure.id 不合法");
  if (!ATTACHMENT_ROLES.includes(value.role)) throw bad("figure.role 不合法");
  let attachmentId = null;
  if (value.attachmentId !== null) {
    if (typeof value.attachmentId !== "string" || !/^[a-z0-9-]{1,64}$/i.test(value.attachmentId)) throw bad("figure.attachmentId 不合法");
    attachmentId = value.attachmentId;
  }
  return { id: value.id, role: value.role, attachmentId, caption: text(value.caption, 0, 500, "figure.caption").trim() };
}

/** Validates persisted/extracted content. Presence is always derived from attachmentId, never a client status. */
export function normalizeContent(value, ownAttachment = () => false) {
  if (!exact(value, ["stem", "options", "answer", "analysis", "figures"])) throw bad();
  if (!Array.isArray(value.stem) || value.stem.length < 1 || value.stem.length > 100) throw bad("stem 数量不合法");
  if (!Array.isArray(value.options) || value.options.length > 20) throw bad("options 数量不合法");
  const stem = value.stem.map(normalizeBlock);
  const options = value.options.map(normalizeOption);
  if (new Set(options.map(x => x.label)).size !== options.length) throw bad("选项标签不能重复");
  const answer = normalizeAnswer(value.answer);
  const analysis = text(value.analysis.trim(), 0, 20000, "analysis");
  if (!Array.isArray(value.figures) || value.figures.length > 20) throw bad("figures 数量不合法");
  const figures = value.figures.map(normalizeExtractedFigure);
  if (new Set(figures.map(x => x.id)).size !== figures.length) throw bad("figure.id 不能重复");
  if (figures.some(x => x.attachmentId && !ownAttachment(x.attachmentId))) throw bad("图片引用不存在或不属于当前账号");
  return { stem, options, answer, analysis, figures };
}

export function questionView(id, revision, content, source, createdAt) {
  const missing = content.figures.filter(x => x.role === "REQUIRED" && !x.attachmentId).map(x => x.id);
  const optionalMissing = content.figures.filter(x => x.role === "OPTIONAL" && !x.attachmentId).map(x => x.id);
  return {
    id, revision, status: missing.length ? "INCOMPLETE" : "COMPLETE",
    reasonCodes: missing.length ? ["REQUIRED_FIGURE_MISSING"] : [],
    missingRequiredFigureIds: missing,
    optionalMissingFigureIds: optionalMissing,
    content: {
      stem: structuredClone(content.stem), options: structuredClone(content.options),
      answer: { ...content.answer }, analysis: content.analysis,
      figures: content.figures.map(figure => ({
        id: figure.id, role: figure.role, status: figure.attachmentId ? "PRESENT" : "MISSING",
        caption: figure.caption,
        ...(figure.attachmentId ? { attachmentId: figure.attachmentId } : {}),
      })),
    },
    source: { ...source, revision },
    createdAt,
  };
}

export function normalizeTitle(value) {
  return text(value.trim(), 1, 200, "title");
}

export function normalizeQuestionIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_QUESTIONS_PER_JOB ||
    value.some(id => typeof id !== "string" || !/^[a-z0-9-]{1,64}$/i.test(id)) ||
    new Set(value).size !== value.length) throw bad("questionIds 必须是非空、去重的题目ID列表");
  return [...value];
}

/**
 * Live material AI is an explicit operator opt-in. It is accepted only when the
 * server process was deliberately started with this exact mode; an unset or
 * misspelled value fails closed and never changes archive replay behavior.
 */
export function materialLiveAiEnabled() {
  return process.env.W5_MATERIAL_AI_MODE === "live-deepseek";
}

export function normalizedJobMode(value) {
  if (value === "LIVE_AI") {
    if (!materialLiveAiEnabled()) {
      throw new AppError(400, "LIVE_AI_NOT_ENABLED", "实时付费AI未获预算授权；当前仅支持 ARCHIVE_REPLAY");
    }
    return value;
  }
  if (!MATERIAL_MODES.includes(value)) throw bad("mode 不合法");
  return value;
}

export const nowIso = ms => new Date(ms).toISOString();
