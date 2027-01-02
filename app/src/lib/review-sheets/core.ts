import { projectMistakeStem } from "./mistake-stem";
import { createHash } from "node:crypto";

export const REVIEW_SHEET_MAX_TITLE = 180;
export const REVIEW_SHEET_MAX_NODES = 32;
export const REVIEW_SHEET_MAX_ASSETS = 200;
export const REVIEW_SHEET_MAX_TEXT = 240_000;

export const REVIEW_SHEET_CONTENT_TYPES = [
  "DEFINITIONS", "FORMULAS", "PERSONAL_UNDERSTANDINGS", "NOTES",
  "MISTAKES", "MISTAKE_REASONS", "ANSWERS_AND_EXPLANATIONS",
] as const;
export type ReviewSheetContentType = typeof REVIEW_SHEET_CONTENT_TYPES[number];
export type ReviewSheetMode = "preview" | "pdf";
export type ReviewSheetAnswerPlacement = "AFTER_EACH_QUESTION" | "AT_END";

export type ReviewSheetErrorCode =
  | "INVALID_REQUEST" | "RESOURCE_NOT_FOUND" | "REVIEW_SHEET_STALE"
  | "REVIEW_SHEET_EMPTY" | "REVIEW_SHEET_SELECTION_INVALID"
  | "REVIEW_SHEET_SOURCE_UNAVAILABLE" | "REVIEW_SHEET_TOO_LARGE";

export class ReviewSheetFailure extends Error {
  constructor(readonly status: number, readonly code: ReviewSheetErrorCode, message: string) {
    super(message);
    this.name = "ReviewSheetFailure";
  }
}

const invalid = (message: string) => new ReviewSheetFailure(400, "INVALID_REQUEST", message);
const selectionInvalid = (message: string) => new ReviewSheetFailure(422, "REVIEW_SHEET_SELECTION_INVALID", message);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const has = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface ReviewSheetSelection {
  title?: string;
  subjectId: string;
  nodeIds: string[];
  assets: { noteIds: string[]; mistakeIds: string[] };
  contentTypes: ReviewSheetContentType[];
  answerPlacement: ReviewSheetAnswerPlacement;
  handwritingSpace: boolean;
  sourceDigest?: string;
}

export interface ReviewSheetAnswer {
  originalAnswer: string;
  explanation: string;
}

export interface ReviewSheetBlock {
  id: string;
  type: "DEFINITION" | "FORMULA" | "PERSONAL_UNDERSTANDING" | "NOTE" | "MISTAKE";
  nodeId: string;
  body: string;
  images?: ReviewNoteImage[];
  assetId?: string;
  revision?: number;
  title?: string;
  linkedNodeIds?: string[];
  personalReason?: string;
  answer?: ReviewSheetAnswer;
  questionNumber?: number;
}

export interface ReviewSheetWarning {
  code:
    | "NO_PUBLISHED_DEFINITION" | "NO_PUBLISHED_FORMULA" | "NO_PERSONAL_UNDERSTANDING"
    | "NO_LINKED_NOTES" | "NO_LINKED_MISTAKES" | "MISSING_MISTAKE_REASON"
    | "MISSING_ANSWER_OR_EXPLANATION";
  message: string;
  nodeId?: string;
  assetId?: string;
}

export interface ReviewSheetAnswerAppendixEntry extends ReviewSheetAnswer {
  questionNumber: number;
  assetId: string;
  nodeId: string;
}

export interface ReviewSheetSection {
  nodeId: string;
  title: string;
  blocks: ReviewSheetBlock[];
}

export interface ReviewSheetPreview {
  title: string;
  subjectId: string;
  catalogVersionId: string;
  catalogVersion: number;
  answerPlacement: ReviewSheetAnswerPlacement;
  handwritingSpace: boolean;
  sections: ReviewSheetSection[];
  answerAppendix: ReviewSheetAnswerAppendixEntry[];
  warnings: ReviewSheetWarning[];
  sourceDigest: string;
}

export interface ReviewCatalogNode {
  id: string;
  parentId: string | null;
  siblingOrder: number;
  title: string;
  definition: string;
  formula: string;
}
export interface ReviewNoteImage { attachmentId: string; sha256: string; mimeType: string }
export interface ReviewNoteSource {
  id: string; revision: number; title: string | null; body: string;
  createdAt: string; linkedNodeIds: string[];
  images?: ReviewNoteImage[];
}
export interface ReviewUnderstandingSource {
  id: string; revision: number; nodeId: string; body: string; createdAt: string;
}
export interface ReviewMistakeSource {
  id: string; revision: number; title: string; content: string;
  userNote: string | null; createdAt: string; linkedNodeIds: string[];
  answer?: ReviewSheetAnswer;
  images?: ReviewNoteImage[];
}
export interface ReviewSheetSource {
  subjectId: string;
  catalogVersionId: string;
  catalogVersion: number;
  nodes: ReviewCatalogNode[];
  notes: ReviewNoteSource[];
  understandings: ReviewUnderstandingSource[];
  mistakes: ReviewMistakeSource[];
}

function stringArray(value: unknown, label: string, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) throw invalid(`${label} 格式或数量不合法`);
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !SAFE_ID.test(item)) throw invalid(`${label} 含非法 ID`);
    if (result.includes(item)) throw invalid(`${label} 不得包含重复 ID`);
    result.push(item);
  }
  return result;
}

/** Strict parser: contents, owner and catalog version are never accepted from the client. */
export function parseReviewSheetRequest(input: unknown, mode: ReviewSheetMode): ReviewSheetSelection {
  if (!plainObject(input)) throw invalid("请求体必须是 JSON 对象");
  const allowed = new Set([
    "title", "subjectId", "nodeIds", "assets", "contentTypes", "answerPlacement",
    "handwritingSpace", ...(mode === "pdf" ? ["sourceDigest"] : []),
  ]);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw invalid("请求包含未支持字段");
  if (typeof input.subjectId !== "string" || !SAFE_ID.test(input.subjectId)) throw invalid("subjectId 不合法");
  if (!has(input, "nodeIds")) throw invalid("缺少 nodeIds");
  const nodeIds = stringArray(input.nodeIds, "nodeIds", REVIEW_SHEET_MAX_NODES);
  if (nodeIds.length === 0) throw invalid("nodeIds 不能为空");
  if (!Array.isArray(input.contentTypes) || input.contentTypes.length === 0) throw invalid("缺少 contentTypes");
  const requestedTypes: ReviewSheetContentType[] = [];
  for (const value of input.contentTypes) {
    if (typeof value !== "string" || !(REVIEW_SHEET_CONTENT_TYPES as readonly string[]).includes(value)) {
      throw invalid("contentTypes 含不支持的类型");
    }
    if (requestedTypes.includes(value as ReviewSheetContentType)) throw invalid("contentTypes 不得重复");
    requestedTypes.push(value as ReviewSheetContentType);
  }
  const contentTypes = REVIEW_SHEET_CONTENT_TYPES.filter((type) => requestedTypes.includes(type));

  let noteIds: string[] = [];
  let mistakeIds: string[] = [];
  if (has(input, "assets")) {
    if (!plainObject(input.assets)) throw invalid("assets 必须是对象");
    if (Object.keys(input.assets).some((key) => !["noteIds", "mistakeIds"].includes(key))) throw invalid("assets 含未支持字段");
    if (has(input.assets, "noteIds")) noteIds = stringArray(input.assets.noteIds, "assets.noteIds", REVIEW_SHEET_MAX_ASSETS);
    if (has(input.assets, "mistakeIds")) mistakeIds = stringArray(input.assets.mistakeIds, "assets.mistakeIds", REVIEW_SHEET_MAX_ASSETS);
  }
  const hasType = (type: ReviewSheetContentType) => contentTypes.includes(type);
  if (noteIds.length && !hasType("NOTES")) throw selectionInvalid("未选择 NOTES 却指定了 noteIds");
  if (mistakeIds.length && !hasType("MISTAKES")) throw selectionInvalid("未选择 MISTAKES 却指定了 mistakeIds");
  // 产品确认：个人资料范围必须显式选择，不得把“未传筛选条件”解释为整科/整节点的全部资产。
  if (hasType("NOTES") && noteIds.length === 0) throw selectionInvalid("选择 NOTES 时必须显式选择至少一条个人笔记");
  if (hasType("MISTAKES") && mistakeIds.length === 0) throw selectionInvalid("选择 MISTAKES 时必须显式选择至少一道个人错题");
  if ((hasType("MISTAKE_REASONS") || hasType("ANSWERS_AND_EXPLANATIONS")) && !hasType("MISTAKES")) {
    throw selectionInvalid("错因或答案解析必须同时选择 MISTAKES");
  }
  if (!contentTypes.some((type) => ["DEFINITIONS", "FORMULAS", "PERSONAL_UNDERSTANDINGS", "NOTES", "MISTAKES"].includes(type))) {
    throw selectionInvalid("至少选择一种实际内容类型");
  }

  let answerPlacement: ReviewSheetAnswerPlacement = "AFTER_EACH_QUESTION";
  if (has(input, "answerPlacement")) {
    if (input.answerPlacement !== "AFTER_EACH_QUESTION" && input.answerPlacement !== "AT_END") throw invalid("answerPlacement 不合法");
    if (input.answerPlacement === "AT_END" && !hasType("ANSWERS_AND_EXPLANATIONS")) throw selectionInvalid("未选择答案解析却设置 AT_END");
    answerPlacement = input.answerPlacement;
  }
  let handwritingSpace = false;
  if (has(input, "handwritingSpace")) {
    if (typeof input.handwritingSpace !== "boolean") throw invalid("handwritingSpace 必须是布尔值");
    handwritingSpace = input.handwritingSpace;
  }
  if (handwritingSpace && !hasType("MISTAKES")) throw selectionInvalid("手写作答空间只对选入错题开放");

  let title: string | undefined;
  if (has(input, "title")) {
    if (typeof input.title !== "string") throw invalid("title 必须是字符串");
    const normalized = input.title.trim().replace(/\s+/g, " ");
    if (normalized.length > REVIEW_SHEET_MAX_TITLE) throw invalid("title 超过 180 字符");
    if (normalized) title = normalized;
  }
  let sourceDigest: string | undefined;
  if (mode === "pdf") {
    if (typeof input.sourceDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.sourceDigest)) throw invalid("PDF 请求必须提供最新 sourceDigest");
    sourceDigest = input.sourceDigest;
  }
  return {
    ...(title ? { title } : {}), subjectId: input.subjectId, nodeIds, assets: { noteIds, mistakeIds },
    contentTypes, answerPlacement, handwritingSpace, ...(sourceDigest ? { sourceDigest } : {}),
  };
}

/** Stable JSON for hashing; object key order in callers' response builders cannot change the digest. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in canonical JSON");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (plainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new Error("Unsupported value in canonical JSON");
}

function orderedCatalog(nodes: ReviewCatalogNode[]): ReviewCatalogNode[] {
  const ids = new Set(nodes.map((node) => node.id));
  if (ids.size !== nodes.length) throw new ReviewSheetFailure(503, "REVIEW_SHEET_SOURCE_UNAVAILABLE", "已发布目录出现重复节点标识");
  const children = new Map<string | null, ReviewCatalogNode[]>();
  for (const node of nodes) {
    if (node.parentId !== null && !ids.has(node.parentId)) throw new ReviewSheetFailure(503, "REVIEW_SHEET_SOURCE_UNAVAILABLE", "已发布目录层级不完整");
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => a.siblingOrder - b.siblingOrder || a.id.localeCompare(b.id));
  }
  const ordered: ReviewCatalogNode[] = [];
  const seen = new Set<string>();
  const pending = [...(children.get(null) ?? [])].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (seen.has(node.id)) throw new ReviewSheetFailure(503, "REVIEW_SHEET_SOURCE_UNAVAILABLE", "已发布目录层级存在环");
    seen.add(node.id);
    ordered.push(node);
    pending.push(...[...(children.get(node.id) ?? [])].reverse());
  }
  if (ordered.length !== nodes.length) throw new ReviewSheetFailure(503, "REVIEW_SHEET_SOURCE_UNAVAILABLE", "已发布目录层级存在不可达节点");
  return ordered;
}

const byCreation = <T extends { createdAt: string; id: string }>(a: T, b: T) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const nonblank = (value: string | null | undefined): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * Pure, owner-independent compiler. Runtime must supply only the authenticated owner's
 * active canonical assets and the current PUBLISHED snapshot. Compilation never writes.
 */
export function compileReviewSheet(source: ReviewSheetSource, selection: ReviewSheetSelection): ReviewSheetPreview {
  const catalog = orderedCatalog(source.nodes);
  const orderIndex = new Map(catalog.map((node, index) => [node.id, index]));
  const selectedSet = new Set(selection.nodeIds);
  const selected = catalog.filter((node) => selectedSet.has(node.id));
  if (selected.length !== selection.nodeIds.length) {
    throw new ReviewSheetFailure(404, "RESOURCE_NOT_FOUND", "知识点不存在于当前已发布目录");
  }
  const types = new Set(selection.contentTypes);
  const warnings: ReviewSheetWarning[] = [];
  const linkedOrder = (ids: string[]) => [...new Set(ids)]
    .filter((id) => orderIndex.has(id))
    .sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
  const notes = [...source.notes].sort(byCreation).map((note) => ({ ...note, linkedNodeIds: linkedOrder(note.linkedNodeIds) }));
  const mistakes = [...source.mistakes].sort(byCreation).map((item) => ({ ...item, linkedNodeIds: linkedOrder(item.linkedNodeIds) }));
  const understandings = [...source.understandings].sort(byCreation);
  const noteIds = new Set(selection.assets.noteIds);
  const mistakeIds = new Set(selection.assets.mistakeIds);
  if (types.has("NOTES") && noteIds.size === 0) throw selectionInvalid("选择 NOTES 时必须显式选择至少一条个人笔记");
  if (types.has("MISTAKES") && mistakeIds.size === 0) throw selectionInvalid("选择 MISTAKES 时必须显式选择至少一道个人错题");

  for (const id of noteIds) {
    const note = notes.find((item) => item.id === id);
    if (!note) throw new ReviewSheetFailure(404, "RESOURCE_NOT_FOUND", "笔记不存在或不可用");
    if (!note.linkedNodeIds.some((nodeId) => selectedSet.has(nodeId))) throw selectionInvalid("所选笔记未关联任何已选知识点");
  }
  for (const id of mistakeIds) {
    const mistake = mistakes.find((item) => item.id === id);
    if (!mistake) throw new ReviewSheetFailure(404, "RESOURCE_NOT_FOUND", "错题不存在或不可用");
    if (!mistake.linkedNodeIds.some((nodeId) => selectedSet.has(nodeId))) throw selectionInvalid("所选错题未关联任何已选知识点");
  }

  const sections: ReviewSheetSection[] = selected.map((node) => ({ nodeId: node.id, title: node.title, blocks: [] }));
  const byNode = new Map(sections.map((section) => [section.nodeId, section]));
  const placedNotes = new Set<string>();
  const placedMistakes = new Set<string>();
  const answerAppendix: ReviewSheetAnswerAppendixEntry[] = [];
  let questionNumber = 0;
  let textLength = 0;

  for (const node of selected) {
    const section = byNode.get(node.id)!;
    const add = (block: ReviewSheetBlock) => {
      textLength += block.title?.length ?? 0;
      textLength += block.body.length + (block.personalReason?.length ?? 0);
      section.blocks.push(block);
    };
    if (types.has("DEFINITIONS")) {
      if (nonblank(node.definition)) add({ id: `definition:${node.id}`, type: "DEFINITION", nodeId: node.id, body: node.definition.trim() });
      else warnings.push({ code: "NO_PUBLISHED_DEFINITION", message: "当前发布版本没有定义", nodeId: node.id });
    }
    if (types.has("FORMULAS")) {
      if (nonblank(node.formula)) add({ id: `formula:${node.id}`, type: "FORMULA", nodeId: node.id, body: node.formula.trim() });
      else warnings.push({ code: "NO_PUBLISHED_FORMULA", message: "当前发布版本没有公式", nodeId: node.id });
    }
    if (types.has("PERSONAL_UNDERSTANDINGS")) {
      const own = understandings.filter((item) => item.nodeId === node.id && nonblank(item.body));
      if (!own.length) warnings.push({ code: "NO_PERSONAL_UNDERSTANDING", message: "本人尚未保存该知识点的个人理解", nodeId: node.id });
      for (const item of own) add({
        id: `understanding:${item.id}`, type: "PERSONAL_UNDERSTANDING", nodeId: node.id,
        assetId: item.id, revision: item.revision, body: item.body,
      });
    }
    if (types.has("NOTES")) {
      const linked = notes.filter((note) => note.linkedNodeIds.includes(node.id) && noteIds.has(note.id));
      if (!linked.length) warnings.push({ code: "NO_LINKED_NOTES", message: "本人没有关联到该知识点的笔记", nodeId: node.id });
      for (const note of linked) {
        if (placedNotes.has(note.id)) continue;
        placedNotes.add(note.id);
        add({
          id: `note:${note.id}`, type: "NOTE", nodeId: node.id, assetId: note.id, revision: note.revision,
          ...(note.title?.trim() ? { title: note.title.trim() } : {}), body: note.body, linkedNodeIds: note.linkedNodeIds,
          ...(note.images?.length ? { images: note.images } : {}),
        });
      }
    }
    if (types.has("MISTAKES")) {
      const linked = mistakes.filter((item) => item.linkedNodeIds.includes(node.id) && mistakeIds.has(item.id));
      if (!linked.length) warnings.push({ code: "NO_LINKED_MISTAKES", message: "本人没有关联到该知识点的错题", nodeId: node.id });
      for (const mistake of linked) {
        if (placedMistakes.has(mistake.id)) continue;
        placedMistakes.add(mistake.id);
        const stem = projectMistakeStem(mistake.content);
        if (!stem) throw new ReviewSheetFailure(422, "REVIEW_SHEET_SELECTION_INVALID", "该错题缺少可安全导出的结构化题干");
        const number = ++questionNumber;
        const block: ReviewSheetBlock = {
          id: `mistake:${mistake.id}`, type: "MISTAKE", nodeId: node.id, assetId: mistake.id,
          revision: mistake.revision, title: mistake.title, body: stem, linkedNodeIds: mistake.linkedNodeIds,
          questionNumber: number,
          ...(mistake.images?.length ? { images: mistake.images } : {}),
        };
        if (types.has("MISTAKE_REASONS")) {
          if (nonblank(mistake.userNote)) block.personalReason = mistake.userNote;
          else warnings.push({ code: "MISSING_MISTAKE_REASON", message: "该错题未填写个人错因", nodeId: node.id, assetId: mistake.id });
        }
        if (types.has("ANSWERS_AND_EXPLANATIONS")) {
          const answer = mistake.answer && (nonblank(mistake.answer.originalAnswer) || nonblank(mistake.answer.explanation)) ? mistake.answer : undefined;
          if (answer) {
            if (!nonblank(answer.explanation)) {
              warnings.push({ code: "MISSING_ANSWER_OR_EXPLANATION", message: "该错题暂无已确认解析", nodeId: node.id, assetId: mistake.id });
            }
            textLength += answer.originalAnswer.length + answer.explanation.length;
            if (selection.answerPlacement === "AFTER_EACH_QUESTION") block.answer = answer;
            else answerAppendix.push({ questionNumber: number, assetId: mistake.id, nodeId: node.id, ...answer });
          } else {
            warnings.push({ code: "MISSING_ANSWER_OR_EXPLANATION", message: "该错题没有可信的结构化答案与解析来源", nodeId: node.id, assetId: mistake.id });
          }
        }
        add(block);
      }
    }
  }
  if (!sections.some((section) => section.blocks.length > 0)) {
    throw new ReviewSheetFailure(422, "REVIEW_SHEET_EMPTY", "所选范围没有可渲染的真实内容");
  }
  if (textLength > REVIEW_SHEET_MAX_TEXT) {
    throw new ReviewSheetFailure(422, "REVIEW_SHEET_TOO_LARGE", "复习单内容超过单次生成上限，请减少知识点或资料范围");
  }
  const title = selection.title || (selected.length === 1 ? `${selected[0].title}复习单` : `${selected[0].title}等 ${selected.length} 个知识点复习单`);
  const unsigned = {
    title, subjectId: source.subjectId, catalogVersionId: source.catalogVersionId,
    catalogVersion: source.catalogVersion, answerPlacement: selection.answerPlacement,
    handwritingSpace: selection.handwritingSpace, sections, answerAppendix, warnings,
  };
  return { ...unsigned, sourceDigest: createHash("sha256").update(canonicalJson(unsigned)).digest("hex") };
}
