import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { readBounded } from "./request-guard";
import { collectActivePracticeProtection, getActivePracticeProtection, practiceProtectedResponse } from "./w5/practice-access";

// W1 resources have no account ownership column, including their historical images and jobs.
// Isolate W2 rows from legacy global lists, backup/restore, workers and file handlers.
const fields = Prisma.sql`id,title,content,userNote,userWork,source,reviewStatus,createdAt,updatedAt,deletedAt,revision`;
type Saved = {
  id: string; title: string; content: string; userNote: string | null; userWork: string | null;
  source: string | null; reviewStatus: string; createdAt: Date; updatedAt: Date;
  deletedAt: Date | null; revision: number;
};
type Context = { params: Promise<{ id: string }> };
const limits = { title:180, content:16000, userNote:16000, userWork:16000, source:500, reviewStatus:30 };
type Field = keyof typeof limits;
const confirmationKeys = ["confirmed", "nodeIds", "clientActionId"] as const;
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
type ConfirmedInput = { subjectId: string; nodeIds: string[]; clientActionId: string; attachmentIds: string[] };
type ParsedCreate =
  | { kind: "plain"; patch: Partial<Record<Field, string>> }
  | { kind: "confirmed"; patch: Partial<Record<Field, string>>; knowledge: ConfirmedInput };
class ConfirmedMistakeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const patchError = () => Response.json({ error: "请求包含无效或暂不支持的错题字段" }, { status:400 });
const notFound = () => Response.json({ error: "错题不存在" }, { status:404 });
function publicView(item: Saved, nodeIds: string[] = [], attachmentIds: string[] = []) {
  const urls = attachmentIds.map(id => "/api/v1/attachments/" + id + "/content");
  return { ...item, attachmentIds, imageUrl: urls[0] ?? null, imageUrls: urls.length ? JSON.stringify(urls) : null, answer:null, errorType:null, errorReason:null,
    aiAnalysis:null, relatedKnowledge:null, processingStatus:"complete", processingError:null,
    subject:null, knowledgeNode:null, linkedNodes:[], knowledgeNodeIds:nodeIds,
    inputVersion:nodeIds.length ? 1 : 0, linksConfirmed:nodeIds.length > 0 };
}

async function readFields(req: Request) {
  const raw = await readBounded(req, 64 * 1024);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(raw)); }
  catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const patch: Partial<Record<Field,string>> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(limits,key) || typeof entry !== "string") return null;
    const field = key as Field;
    if (entry.length > limits[field] || ((field === "title" || field === "content") && !entry.trim())) return null;
    if (field === "reviewStatus" && !["pending","reviewing","mastered"].includes(entry)) return null;
    patch[field] = entry;
  }
  return Object.keys(patch).length ? patch : null;
}

// POST 保留 W3 历史纯文本创建；只有调用方在同一请求中显式给出人工确认元数据时才走
// 规范资产保存。PATCH 不调用这个解析器，不能借此更改已保存的节点关系。
async function readCreateBody(req: Request): Promise<ParsedCreate | null> {
  const raw = await readBounded(req, 64 * 1024);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const patch: Partial<Record<Field, string>> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (confirmationKeys.includes(key as typeof confirmationKeys[number]) || key === "subjectId" || key === "attachmentIds") continue;
    if (!Object.hasOwn(limits, key) || typeof entry !== "string") return null;
    const field = key as Field;
    if (entry.length > limits[field] || ((field === "title" || field === "content") && !entry.trim())) return null;
    if (field === "reviewStatus" && !["pending", "reviewing", "mastered"].includes(entry)) return null;
    patch[field] = entry;
  }
  const present = confirmationKeys.some((key) => Object.hasOwn(source, key)) || Object.hasOwn(source, "subjectId");
  if (!present) return !Object.hasOwn(source, "attachmentIds") && Object.keys(patch).length ? { kind: "plain", patch } : null;
  if (!patch.title || !patch.content || source.confirmed !== true) return null;
  if (typeof source.subjectId !== "string" || !safeId.test(source.subjectId)) return null;
  if (typeof source.clientActionId !== "string" || source.clientActionId.length < 8 || !safeId.test(source.clientActionId)) return null;
  if (!Array.isArray(source.nodeIds) || source.nodeIds.length < 1 || source.nodeIds.length > 3) return null;
  const nodeIds: string[] = [];
  for (const nodeId of source.nodeIds) {
    if (typeof nodeId !== "string" || !safeId.test(nodeId) || nodeIds.includes(nodeId)) return null;
    nodeIds.push(nodeId);
  }
  const attachmentIds = source.attachmentIds === undefined ? [] : source.attachmentIds;
  if (!Array.isArray(attachmentIds) || attachmentIds.length > 6 || new Set(attachmentIds).size !== attachmentIds.length ||
      attachmentIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) return null;
  return {
    kind: "confirmed", patch,
    knowledge: { subjectId: source.subjectId, nodeIds: nodeIds.sort(), clientActionId: source.clientActionId, attachmentIds },
  };
}

function confirmationHash(patch: Partial<Record<Field, string>>, title: string, content: string, knowledge: ConfirmedInput) {
  return createHash("sha256").update(JSON.stringify([
    "w3-account-mistake-confirmed-v1", title, content, patch.userNote ?? null,
    patch.userWork ?? null, patch.source ?? null, patch.reviewStatus ?? "pending",
    knowledge.subjectId, knowledge.nodeIds,
    ...(knowledge.attachmentIds.length ? [knowledge.attachmentIds] : []),
  ])).digest("hex");
}

function confirmedView(row: Saved, nodeIds: string[], replayed: boolean, attachmentIds: string[]) {
  return { ...publicView(row, nodeIds, attachmentIds), inputVersion: 1, idempotencyReplay: replayed };
}

// Append-only evidence for the unified authoritative record. The live row is
// the current projection; history is never rewritten or removed by user edits.
async function writeHistory(
  tx: Prisma.TransactionClient, row: Saved, userId: string, event: string, suppliedNodeIds?: string[],
) {
  const nodeIds = suppliedNodeIds ?? (await tx.$queryRaw<Array<{ nodeId: string }>>`
    SELECT nodeId FROM AccountMistakeNode WHERE mistakeId = ${row.id} ORDER BY nodeId`).map((link) => link.nodeId);
  const attachments = await tx.accountMistakeAttachment.findMany({ where: { userId, mistakeId: row.id }, orderBy: { position: "asc" }, select: { attachmentId: true } });
  const snapshot = JSON.stringify({
    attachmentIds: attachments.map(link => link.attachmentId),
    schemaVersion: 1, id: row.id, title: row.title, content: row.content,
    userNote: row.userNote, userWork: row.userWork, source: row.source, reviewStatus: row.reviewStatus,
    createdAt: row.createdAt, updatedAt: row.updatedAt, deletedAt: row.deletedAt, revision: row.revision,
    knowledgeNodeIds: [...nodeIds].sort(), linksConfirmed: nodeIds.length > 0,
  });
  await tx.$executeRaw`INSERT INTO AccountMistakeHistory
    (id,mistakeId,userId,revision,event,snapshot,createdAt)
    VALUES (${randomUUID()},${row.id},${userId},${row.revision},${event},${snapshot},CURRENT_TIMESTAMP)`;
}

// Project current canonical node links on reads, without changing the saved history
// or manufacturing a second relationship model for the legacy response fields.
const withNodeIds = Prisma.sql`(SELECT json_group_array(nodeId) FROM AccountMistakeNode
  WHERE mistakeId=AccountMistake.id) AS nodeIdsJson, (SELECT json_group_array(attachmentId) FROM (SELECT attachmentId FROM AccountMistakeAttachment
  WHERE mistakeId=AccountMistake.id AND userId=AccountMistake.userId ORDER BY position)) AS attachmentIdsJson`;
type SavedWithLinks = Saved & { nodeIdsJson: string; attachmentIdsJson: string };
function linkedView({nodeIdsJson, attachmentIdsJson, ...row}: SavedWithLinks) {
  return publicView(row, (JSON.parse(nodeIdsJson) as string[]).sort(), JSON.parse(attachmentIdsJson));
}
export async function listOwned(_req: Request, userId: string) {
  const protection = await getActivePracticeProtection(userId);
  const rows = await prisma.$queryRaw<SavedWithLinks[]>`SELECT ${fields}, ${withNodeIds} FROM AccountMistake
    WHERE userId=${userId} AND deletedAt IS NULL ORDER BY createdAt DESC, id DESC`;
  return Response.json(rows.filter((row) => !protection.mistakeIds.has(row.id)).map(linkedView));
}

export async function createOwned(req: Request, userId: string) {
  const input = await readCreateBody(req);
  if (!input) return patchError();
  const patch = input.patch;
  const title = patch.title;
  const content = patch.content;
  if (!title || !content) return patchError();
  if (input.kind === "plain") {
    const row = await prisma.$transaction(async (tx) => {
      const [created] = await tx.$queryRaw<Saved[]>`
        INSERT INTO AccountMistake (id,userId,title,content,userNote,userWork,source,reviewStatus,updatedAt)
        VALUES (${randomUUID()},${userId},${title},${content},${patch.userNote ?? null},
          ${patch.userWork ?? null},${patch.source ?? null},${patch.reviewStatus ?? "pending"},CURRENT_TIMESTAMP)
        RETURNING ${fields}`;
      await writeHistory(tx, created, userId, "created");
      return created;
    });
    return Response.json(publicView(row), { status: 201 });
  }

  const knowledge = input.knowledge;
  const requestHash = confirmationHash(patch, title, content, knowledge);
  try {
    const result = await prisma.$transaction(async (tx) => {
      const prior = await tx.$queryRaw<Array<{ requestHash: string; mistakeId: string }>>`
        SELECT requestHash, mistakeId FROM AccountMistakeConfirmation
        WHERE userId = ${userId} AND actionId = ${knowledge.clientActionId}`;
      if (prior.length) {
        if (prior[0].requestHash !== requestHash) {
          throw new ConfirmedMistakeError(409, "IDEMPOTENCY_CONFLICT", "同一确认操作键不能用于不同内容或节点");
        }
        const [existing] = await tx.$queryRaw<Saved[]>`
          SELECT ${fields} FROM AccountMistake WHERE id = ${prior[0].mistakeId} AND userId = ${userId}`;
        if (!existing) throw new ConfirmedMistakeError(409, "CONFIRMATION_INCONSISTENT", "确认记录对应的错题不存在");
        if (existing.deletedAt) {
          throw new ConfirmedMistakeError(409, "CONFIRMATION_HISTORY_RETAINED", "该确认操作对应的错题已逻辑删除并保留历史，不能重放复活"); }
        const links = await tx.$queryRaw<Array<{ nodeId: string }>>`
          SELECT nodeId FROM AccountMistakeNode WHERE mistakeId = ${existing.id} ORDER BY nodeId`;
        return { row: existing, nodeIds: links.map((link) => link.nodeId), replayed: true };
      }

      const nodes = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM KnowledgeNode WHERE id IN (${Prisma.join(knowledge.nodeIds)})
          AND subjectId = ${knowledge.subjectId} AND catalogArchived = 0 AND bindingClass = 'KNOWLEDGE'`;
      if (nodes.length !== knowledge.nodeIds.length) {
        throw new ConfirmedMistakeError(400, "INVALID_KNOWLEDGE_NODE", "人工确认的知识点必须属于该学科且未归档");
      }
      const attachmentIds = knowledge.attachmentIds;
      if (attachmentIds.length) {
        const count = await tx.attachment.count({ where: { userId, id: { in: attachmentIds }, state: "READY",
          mimeType: { in: ["image/png", "image/jpeg", "image/webp"] } } });
        if (count !== attachmentIds.length) throw new ConfirmedMistakeError(404, "RESOURCE_NOT_FOUND", "附件不存在");
      }
      const id = randomUUID();
      const [row] = await tx.$queryRaw<Saved[]>`
        INSERT INTO AccountMistake (id,userId,subjectId,title,content,userNote,userWork,source,reviewStatus,createdAt,updatedAt)
        VALUES (${id},${userId},${knowledge.subjectId},${title},${content},${patch.userNote ?? null},
          ${patch.userWork ?? null},${patch.source ?? null},${patch.reviewStatus ?? "pending"},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        RETURNING ${fields}`;
      // 以下写入与正文插入同属一个交互事务；任一失败均由数据库回滚正文及全部关系。
      for (const nodeId of knowledge.nodeIds) {
        await tx.$executeRaw`
          INSERT INTO AccountMistakeNode (mistakeId,nodeId,createdAt)
          VALUES (${id},${nodeId},CURRENT_TIMESTAMP)`;
      }
      await tx.$executeRaw`
        INSERT INTO AccountMistakeConfirmation (userId,actionId,requestHash,mistakeId,createdAt)
        VALUES (${userId},${knowledge.clientActionId},${requestHash},${id},CURRENT_TIMESTAMP)`;
      if (attachmentIds.length) await tx.accountMistakeAttachment.createMany({
        data: attachmentIds.map((attachmentId, position) => ({ mistakeId: id, userId, attachmentId, position })),
      });
      await writeHistory(tx, row, userId, "confirmed_created", knowledge.nodeIds);
      return { row, nodeIds: knowledge.nodeIds, replayed: false };
    });
    if (result.replayed && collectActivePracticeProtection(userId).mistakeIds.has(result.row.id)) {
      return practiceProtectedResponse();
    }
    return Response.json(confirmedView(result.row, result.nodeIds, result.replayed, knowledge.attachmentIds), { status: result.replayed ? 200 : 201 });
  } catch (error) {
    if (error instanceof ConfirmedMistakeError) {
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
    }
    throw error;
  }
}

export async function getOwned(_req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  if ((await getActivePracticeProtection(userId)).mistakeIds.has(id)) return practiceProtectedResponse();
  const [row] = await prisma.$queryRaw<SavedWithLinks[]>`SELECT ${fields}, ${withNodeIds}
    FROM AccountMistake WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL`;
  return row ? Response.json(linkedView(row)) : notFound();
}

export async function patchOwned(req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  if ((await getActivePracticeProtection(userId)).mistakeIds.has(id)) return practiceProtectedResponse();
  const patch = await readFields(req);
  if (!patch) return patchError();
  const row = await prisma.$transaction(async (tx) => {
    const [active] = await tx.$queryRaw<Saved[]>`SELECT ${fields} FROM AccountMistake
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL`;
    if (!active) return null;
    const [updated] = await tx.$queryRaw<Saved[]>`UPDATE AccountMistake SET
      title=coalesce(${patch.title ?? null},title), content=coalesce(${patch.content ?? null},content),
      userNote=coalesce(${patch.userNote ?? null},userNote), userWork=coalesce(${patch.userWork ?? null},userWork),
      source=coalesce(${patch.source ?? null},source), reviewStatus=coalesce(${patch.reviewStatus ?? null},reviewStatus),
      updatedAt=CURRENT_TIMESTAMP, revision=revision+1
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL RETURNING ${fields}`;
    const nodeIds = (await tx.$queryRaw<Array<{ nodeId: string }>>`
      SELECT nodeId FROM AccountMistakeNode WHERE mistakeId=${id} ORDER BY nodeId`).map(link => link.nodeId);
    await writeHistory(tx, updated, userId, "updated", nodeIds);
    const attachments = await tx.accountMistakeAttachment.findMany({
      where: { userId, mistakeId: id }, orderBy: { position: "asc" }, select: { attachmentId: true },
    });
    return publicView(updated, nodeIds, attachments.map(link => link.attachmentId));
  });
  return row ? Response.json(row) : notFound();
}

export async function deleteOwned(_req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  if ((await getActivePracticeProtection(userId)).mistakeIds.has(id)) return practiceProtectedResponse();
  const result = await prisma.$transaction(async (tx) => {
    const [active] = await tx.$queryRaw<Saved[]>`SELECT ${fields} FROM AccountMistake
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL`;
    if (!active) return null;
    // v1 controlled logical deletion: retain the row, all node links, confirmation
    // idempotency evidence and immutable snapshots. Physical erasure requires a
    // separately approved retention/erasure decision and is not exposed here.
    const [deleted] = await tx.$queryRaw<Saved[]>`UPDATE AccountMistake SET
      deletedAt=CURRENT_TIMESTAMP, updatedAt=CURRENT_TIMESTAMP, revision=revision+1
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL RETURNING ${fields}`;
    await writeHistory(tx, deleted, userId, "deleted");
    return deleted;
  });
  return result ? Response.json({ ok: true, id: result.id, deleted: true, deletedAt: result.deletedAt,
    revision: result.revision }) : notFound();
}

export async function listHistoryOwned(_req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  if ((await getActivePracticeProtection(userId)).mistakeIds.has(id)) return practiceProtectedResponse();
  const rows = await prisma.$queryRaw<Array<{
    revision: number; event: string; snapshot: string; createdAt: Date;
  }>>`SELECT revision,event,snapshot,createdAt FROM AccountMistakeHistory
    WHERE userId=${userId} AND mistakeId=${id} ORDER BY revision ASC`;
  // Re-evaluate W5 protection after the awaited history read.
  if (collectActivePracticeProtection(userId).mistakeIds.has(id)) return practiceProtectedResponse();
  if (!rows.length) return notFound();
  return Response.json({
    mistakeId: id,
    history: rows.map((row) => ({
      revision: row.revision, event: row.event, createdAt: row.createdAt,
      snapshot: JSON.parse(row.snapshot) as unknown,
    })),
  });
}
