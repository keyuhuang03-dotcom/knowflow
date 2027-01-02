import { approvedReview, type QuestionReview } from "@/lib/w5/practice-review";
import { getMaterialRuntime } from "@/lib/w5/material-runtime";
import os from "node:os";
import { prisma } from "@/lib/prisma";
import { getKnowledgeRuntime } from "@/lib/w4/runtime";
import { defaultBrowser } from "@/lib/w5/practice-runtime";
import { renderHtmlPdf } from "@/lib/w5/pdf-renderer.mjs";
import {
  compileReviewSheet, ReviewSheetFailure, type ReviewCatalogNode, type ReviewMistakeSource,
  type ReviewNoteSource, type ReviewSheetPreview, type ReviewSheetSelection,
  type ReviewSheetSource, type ReviewUnderstandingSource,
} from "./core";
import { renderReviewSheetHtml } from "./html";
import { collectActivePracticeProtection } from "@/lib/w5/practice-access";
import { GET as readAttachment } from "@/app/api/v1/attachments/[attachmentId]/content/route";
import { createHash } from "node:crypto";
import sharp from "sharp";

const pdfImages = new WeakMap<ReviewSheetPreview, Map<string, string>>();

type Row = Record<string, unknown>;
const unavailable = (message = "当前权威知识库或个人资产来源暂不可用") =>
  new ReviewSheetFailure(503, "REVIEW_SHEET_SOURCE_UNAVAILABLE", message);
const iso = (value: Date | string) => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

/**
 * Reads the current PUBLISHED W4 snapshot (SELECT only) and canonical W3 Prisma assets.
 * The owner comes from the authenticated request; no request field can select another owner.
 */
export async function loadReviewSheetSource(owner: string, requestedSubjectId: string): Promise<ReviewSheetSource> {
  let system: Row | undefined;
  let nodes: Row[];
  try {
    // getKnowledgeRuntime supplies the already-validated isolated SQLite path and schema.
    const db = getKnowledgeRuntime().db;
    const published = `SELECT s.id AS systemId, s.subject_id AS systemSubjectId,
      s.current_version_id AS currentVersionId, v.version AS catalogVersion
      FROM knowledge_system s JOIN knowledge_version v
        ON v.id = s.current_version_id AND v.system_id = s.id AND v.status = 'PUBLISHED'
      WHERE s.is_active = 1 AND `;
    system = db.prepare(published + "s.subject_id = ?").get(requestedSubjectId) as Row | undefined;
    if (!system) {
      system = db.prepare(published + `s.subject_id = (
        SELECT subject_key FROM subject_ref WHERE w3_subject_id = ? LIMIT 1
      )`).get(requestedSubjectId) as Row | undefined;
    }
    if (!system) throw unavailable("该学科的已发布知识体系不可用");
    nodes = db.prepare(`SELECT node_id, parent_id, sibling_order, title, definition, formula
      FROM knowledge_version_node WHERE version_id = ?`).all(String(system.currentVersionId)) as Row[];
  } catch (error) {
    if (error instanceof ReviewSheetFailure) throw error;
    throw unavailable();
  }

  const catalogNodes: ReviewCatalogNode[] = nodes.map((row) => ({
    id: String(row.node_id), parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
    siblingOrder: Number(row.sibling_order), title: String(row.title), definition: String(row.definition), formula: String(row.formula),
  }));
  let canonicalW3SubjectId: string;
  try {
    const db = getKnowledgeRuntime().db;
    const ref = db.prepare("SELECT w3_subject_id FROM subject_ref WHERE subject_key = ?").get(String(system.systemSubjectId)) as Row | undefined;
    canonicalW3SubjectId = ref && typeof ref.w3_subject_id === "string" ? ref.w3_subject_id : String(system.systemSubjectId);
    if (!await prisma.subject.findUnique({ where: { id: canonicalW3SubjectId }, select: { id: true } })) throw unavailable();
  } catch (error) {
    if (error instanceof ReviewSheetFailure) throw error;
    throw unavailable();
  }

  try {
    const [noteRows, understandingRows, mistakeRows] = await Promise.all([
      prisma.accountNote.findMany({
        where: { userId: owner, subjectId: canonicalW3SubjectId, deletedAt: null },
        include: { nodeLinks: { select: { nodeId: true } }, attachments: {
          orderBy: { position: "asc" }, select: { attachmentId: true, attachment: { select: { sha256: true, mimeType: true } } },
        } },
      }),
      prisma.accountUnderstanding.findMany({
        where: { userId: owner, subjectId: canonicalW3SubjectId, deletedAt: null },
        select: { id: true, revision: true, nodeId: true, body: true, createdAt: true },
      }),
      prisma.accountMistake.findMany({
        where: { userId: owner, subjectId: canonicalW3SubjectId, deletedAt: null },
        include: { nodeLinks: { select: { nodeId: true } } },
      }),
    ]);
    const notes: ReviewNoteSource[] = noteRows.filter((row) => row.body.trim() || row.attachments.length).map((row) => ({
      id: row.id, revision: row.revision, title: row.title, body: row.body, createdAt: iso(row.createdAt),
      linkedNodeIds: row.nodeLinks.map((link) => link.nodeId),
      images: row.attachments.map(({ attachmentId, attachment }) => ({ attachmentId, ...attachment })),
    }));
    const understandings: ReviewUnderstandingSource[] = understandingRows
      .filter((row) => typeof row.body === "string" && row.body.trim()).map((row) => ({
        id: row.id, revision: row.revision, nodeId: row.nodeId, body: row.body, createdAt: iso(row.createdAt),
      }));
    const protection = collectActivePracticeProtection(owner);
    const visibleMistakeRows = mistakeRows.filter((row) => !protection.mistakeIds.has(row.id));
    const mistakes: ReviewMistakeSource[] = visibleMistakeRows.map((row) => ({
      id: row.id, revision: row.revision, title: row.title, content: row.content,
      userNote: row.userNote, createdAt: iso(row.createdAt),
      linkedNodeIds: row.nodeLinks.map((link) => link.nodeId),
    }));
    const storage = getMaterialRuntime().storage.db;
    const row = storage.prepare(
      "SELECT payload FROM practice_document WHERE collection='setHeads' AND owner_id=? AND item_key='question-reviews'"
    ).get(owner) as {payload: string} | undefined;
    const reviews: QuestionReview[] = row ? JSON.parse(row.payload) : [];
    const aiOrigins = await prisma.accountMistakeHistory.findMany({
      where: {
        userId: owner,
        revision: 1,
        event: "ai-batch-confirmed",
        mistakeId: { in: mistakes.map(({ id }) => id) },
      },
      select: { mistakeId: true },
    });
    const aiMistakeIds = new Set(aiOrigins.map(({ mistakeId }) => mistakeId));
    const figureMetadata = storage.prepare(
      "SELECT mime_type AS mimeType FROM w5_material_image WHERE owner_id = ? AND id = ? AND sha256 = ?",
    );
    for (const mistake of mistakes) {
      // Legacy AI batch bodies flattened the stem, answer and reasoning into the same text.
      // Only explicitly structured edits can be projected without guessing their boundaries.
      if (aiMistakeIds.has(mistake.id) && !mistake.content.trimStart().startsWith("{")) {
        mistake.content = "";
      }
      const approval = approvedReview(reviews, {kind:"mistake",id:mistake.id,revision:mistake.revision});
      if (approval?.figures?.length) {
        const hashes = new Map(approval.figures.map(figure => [figure.id, figure.sha256]));
        const imageIds = new Set((approval.blocks ?? []).filter(block => block.kind === "image").map(block => block.value));
        mistake.images = [...imageIds].map(attachmentId => {
          const sha256 = hashes.get(attachmentId) ?? "";
          const image = figureMetadata.get(owner, attachmentId, sha256) as { mimeType: string } | undefined;
          return { attachmentId, sha256, mimeType: image?.mimeType ?? "" };
        });
      }
      if (approval?.referenceText?.trim()) {
        mistake.answer = { originalAnswer: approval.referenceText, explanation: "" };
      }
    }
    const finalProtection = collectActivePracticeProtection(owner);
    return {
      subjectId: canonicalW3SubjectId, catalogVersionId: String(system.currentVersionId),
      catalogVersion: Number(system.catalogVersion), nodes: catalogNodes, notes, understandings, mistakes: mistakes.filter((row) => !finalProtection.mistakeIds.has(row.id)),
    };
  } catch (error) {
    if (error instanceof ReviewSheetFailure) throw error;
    throw unavailable();
  }
}

export async function readReviewSheet(owner: string, selection: ReviewSheetSelection, request: Request): Promise<ReviewSheetPreview> {
  const source = await loadReviewSheetSource(owner, selection.subjectId);
  // compileReviewSheet validates node IDs against this exact current PUBLISHED snapshot.
  const protection = collectActivePracticeProtection(owner);
  const preview = compileReviewSheet({ ...source, mistakes: source.mistakes.filter(({ id }) => !protection.mistakeIds.has(id)) }, selection);
  const images = new Map<string, string>();
  let total = 0;
  for (const section of preview.sections) for (const block of section.blocks) for (const image of block.images ?? []) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)) {
      throw new ReviewSheetFailure(422, "REVIEW_SHEET_SELECTION_INVALID", "所选笔记含不支持的图片格式");
    }
    const response = await readAttachment(new Request(request.url, { headers: request.headers }),
      { params: Promise.resolve({ attachmentId: image.attachmentId }) });
    if (!response.ok) {
      throw new ReviewSheetFailure(response.status === 409 ? 409 : 422, "REVIEW_SHEET_SELECTION_INVALID",
        response.status === 409 ? "练习进行中，所选笔记的图片暂不可访问" : "所选笔记的图片缺失、损坏或不可访问");
    }
    const length = Number(response.headers.get("content-length"));
    total += length;
    if (!Number.isSafeInteger(length) || length < 1 || total > 16 * 1024 * 1024) {
      await response.body?.cancel();
      throw new ReviewSheetFailure(422, "REVIEW_SHEET_SELECTION_INVALID", "所选笔记图片总量超过 16 MiB");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== length || response.headers.get("content-type") !== image.mimeType ||
        createHash("sha256").update(bytes).digest("hex") !== image.sha256) {
      throw new ReviewSheetFailure(422, "REVIEW_SHEET_SELECTION_INVALID", "所选笔记图片已变化或损坏");
    }
    try {
      await sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" }).stats();
    } catch {
      throw new ReviewSheetFailure(422, "REVIEW_SHEET_SELECTION_INVALID", "所选笔记的图片无法解码或像素超限");
    }
    if (selection.sourceDigest) images.set(image.attachmentId, `data:${image.mimeType};base64,${bytes.toString("base64")}`);
  }
  const current = collectActivePracticeProtection(owner);
  if (preview.sections.some(section => section.blocks.some(block =>
    (block.type === "MISTAKE" && block.assetId && current.mistakeIds.has(block.assetId)) ||
    block.images?.some(image => current.attachmentIds.has(image.attachmentId))))) {
    throw new ReviewSheetFailure(409, "REVIEW_SHEET_SELECTION_INVALID", "练习进行中，所选资源暂不可访问");
  }
  pdfImages.set(preview, images);
  return preview;
}

/** Renders the exact preview just read for this request; it never reuses stored content. */
export async function generateReviewSheetPdf(preview: ReviewSheetPreview): Promise<Buffer> {
  try {
    return await renderHtmlPdf(renderReviewSheetHtml(preview, pdfImages.get(preview)), { browser: defaultBrowser(), tempRoot: os.tmpdir() });
  } catch (error) {
    console.error("[review-sheet-pdf]", error instanceof Error ? error.message : "render failed");
    throw unavailable("复习单生成服务暂不可用，请稍后重试");
  }
}
