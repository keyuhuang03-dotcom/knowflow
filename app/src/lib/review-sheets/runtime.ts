import os from "node:os";
import { prisma } from "@/lib/prisma";
import { getKnowledgeRuntime } from "@/lib/w4/runtime";
import { defaultBrowser } from "@/lib/w5/practice-runtime";
import { renderHtmlPdf } from "@/lib/w5/pdf-renderer.mjs";
import {
  compileReviewSheet, ReviewSheetFailure, type ReviewCatalogNode, type ReviewMistakeSource,
  type ReviewNoteSource, type ReviewSheetAnswer, type ReviewSheetPreview, type ReviewSheetSelection,
  type ReviewSheetSource, type ReviewUnderstandingSource,
} from "./core";
import { renderReviewSheetHtml } from "./html";
import { getActivePracticeProtection } from "@/lib/w5/practice-access";

type Row = Record<string, unknown>;
const unavailable = (message = "当前权威知识库或个人资产来源暂不可用") =>
  new ReviewSheetFailure(503, "REVIEW_SHEET_SOURCE_UNAVAILABLE", message);
const iso = (value: Date | string) => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

function answerFromHistory(snapshot: string): ReviewSheetAnswer | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(snapshot); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const raw = record.originalAnswer;
  const originalAnswer = raw && typeof raw === "object" && !Array.isArray(raw) &&
    typeof (raw as Record<string, unknown>).text === "string" ? String((raw as Record<string, unknown>).text) : "";
  const explanation = typeof record.judgmentRationale === "string" ? record.judgmentRationale : "";
  if (!originalAnswer.trim() && !explanation.trim()) return undefined;
  return { originalAnswer, explanation };
}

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
        include: { nodeLinks: { select: { nodeId: true } } },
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
    const notes: ReviewNoteSource[] = noteRows.filter((row) => typeof row.body === "string" && row.body.trim()).map((row) => ({
      id: row.id, revision: row.revision, title: row.title, body: row.body, createdAt: iso(row.createdAt),
      linkedNodeIds: row.nodeLinks.map((link) => link.nodeId),
    }));
    const understandings: ReviewUnderstandingSource[] = understandingRows
      .filter((row) => typeof row.body === "string" && row.body.trim()).map((row) => ({
        id: row.id, revision: row.revision, nodeId: row.nodeId, body: row.body, createdAt: iso(row.createdAt),
      }));
    const protection = await getActivePracticeProtection(owner);
    const visibleMistakeRows = mistakeRows.filter((row) => !protection.mistakeIds.has(row.id));
    const mistakes: ReviewMistakeSource[] = visibleMistakeRows.map((row) => ({
      id: row.id, revision: row.revision, title: row.title, content: row.content,
      userNote: row.userNote, createdAt: iso(row.createdAt),
      linkedNodeIds: row.nodeLinks.map((link) => link.nodeId),
    }));
    // Only the immutable revision-1 W5 return receipt has signed answer/explanation semantics.
    // If the current mistake was later edited, its current title/content still wins; the old
    // receipt is never rewritten or silently substituted for current content.
    const history = await prisma.accountMistakeHistory.findMany({
      where: {
        userId: owner, revision: 1, event: "w5-mistake-return",
        mistakeId: { in: visibleMistakeRows.map((row) => row.id) },
      },
      select: { mistakeId: true, snapshot: true },
    });
    const answers = new Map<string, ReviewSheetAnswer>();
    for (const row of history) {
      const answer = answerFromHistory(row.snapshot);
      if (answer) answers.set(row.mistakeId, answer);
    }
    for (const mistake of mistakes) {
      const answer = answers.get(mistake.id);
      if (answer) mistake.answer = answer;
    }
    return {
      subjectId: canonicalW3SubjectId, catalogVersionId: String(system.currentVersionId),
      catalogVersion: Number(system.catalogVersion), nodes: catalogNodes, notes, understandings, mistakes,
    };
  } catch (error) {
    if (error instanceof ReviewSheetFailure) throw error;
    throw unavailable();
  }
}

export async function readReviewSheet(owner: string, selection: ReviewSheetSelection): Promise<ReviewSheetPreview> {
  const source = await loadReviewSheetSource(owner, selection.subjectId);
  // compileReviewSheet validates node IDs against this exact current PUBLISHED snapshot.
  return compileReviewSheet(source, selection);
}

/** Renders the exact preview just read for this request; it never reuses stored content. */
export async function generateReviewSheetPdf(preview: ReviewSheetPreview): Promise<Buffer> {
  try {
    return await renderHtmlPdf(renderReviewSheetHtml(preview), { browser: defaultBrowser(), tempRoot: os.tmpdir() });
  } catch (error) {
    console.error("[review-sheet-pdf]", error instanceof Error ? error.message : "render failed");
    throw unavailable("复习单生成服务暂不可用，请稍后重试");
  }
}
