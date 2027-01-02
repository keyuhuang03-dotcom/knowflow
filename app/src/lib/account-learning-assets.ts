import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { hasInlineNoteImage } from "./note-body";
import { prisma } from "./prisma";
import { getKnowledgeRuntime } from "./w4/runtime";
import { readBounded } from "./request-guard";
import { collectActivePracticeProtection, getActivePracticeProtection } from "./w5/practice-access";

// V1.1 engineering candidate. These rows live in the W3 Prisma database only;
// W4's SQLite graph/home reads them through a read-only projection.
type Kind = "mistake" | "note" | "understanding";
type Row = {
  id: string; userId: string; subjectId: string | null; nodeId?: string; title?: string | null;
  body?: string; content?: string; userNote?: string | null; userWork?: string | null;
  source?: string | null; reviewStatus?: string; createdAt: Date; updatedAt: Date;
  deletedAt: Date | null; revision: number;
};
type Tx = Prisma.TransactionClient;
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const limits = { body: 16000, title: 180 };
const MAX_LINKS = 32;
const MAX_NOTE_IMAGES = 6;
const attachmentIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
class AssetError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
function isAssetError(error: unknown): error is AssetError {
  // Prisma interactive transactions can surface the same class from a second
  // tsx module instance, so do not rely on a single instanceof realm boundary.
  const prototype = typeof error === "object" && error !== null ? Object.getPrototypeOf(error) as { constructor?: { name?: unknown } } : null;
  return error instanceof AssetError || (prototype?.constructor?.name === "AssetError"
    && typeof (error as Partial<AssetError>).status === "number"
    && typeof (error as Partial<AssetError>).code === "string");
}
function fail(status: number, code: string, message: string): never { throw new AssetError(status, code, message); }
async function readObject(req: Request) {
  let raw: Uint8Array;
  try { raw = await readBounded(req, 64 * 1024); } catch { fail(400, "INVALID_REQUEST", "request body is invalid or too large"); }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { fail(400, "INVALID_REQUEST", "request body must be JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "INVALID_REQUEST", "request body must be an object");
  return value as Record<string, unknown>;
}
function revisionOf(body: Record<string, unknown>) {
  if (!Number.isInteger(body.expectedRevision) || (body.expectedRevision as number) < 1) {
    fail(400, "INVALID_REQUEST", "expectedRevision must be a positive integer");
  }
  return body.expectedRevision as number;
}
function bodyOf(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > limits.body) {
    fail(400, "INVALID_REQUEST", "body must be non-blank and at most 16000 characters");
  }
  return value;
}
function noteBodyOf(value: unknown) {
  if (typeof value !== "string" || value.length > limits.body) {
    fail(400, "INVALID_REQUEST", "note body must be text of at most 16000 characters");
  }
  return value.trim() ? value : "";
}
function attachmentIdsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_NOTE_IMAGES ||
      value.some(id => typeof id !== "string" || !attachmentIdPattern.test(id)) ||
      new Set(value).size !== value.length) {
    fail(400, "INVALID_REQUEST", "attachmentIds must contain at most six unique image ids in page order");
  }
  return value as string[];
}
function assertNoteContent(body: string, attachmentIds: string[]) {
  if (!body.trim() && !attachmentIds.length) fail(400, "INVALID_REQUEST", "note requires text or at least one image");
}
async function assertNoteAttachments(tx: Tx, userId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM Attachment WHERE userId=${userId} AND id IN (${Prisma.join(ids)})
      AND state='READY' AND mimeType IN ('image/jpeg','image/png','image/webp')`;
  if (rows.length !== ids.length) fail(404, "RESOURCE_NOT_FOUND", "one or more note images are unavailable");
}
async function noteAttachments(tx: Tx | typeof prisma, id: string, userId: string) {
  return (await tx.$queryRaw<{ attachmentId: string }[]>`
    SELECT attachmentId FROM AccountNoteAttachment WHERE noteId=${id} AND userId=${userId} ORDER BY position`)
    .map(row => row.attachmentId);
}
async function replaceNoteAttachments(tx: Tx, id: string, userId: string, ids: string[]) {
  await tx.$executeRaw`DELETE FROM AccountNoteAttachment WHERE noteId=${id} AND userId=${userId}`;
  for (const [position, attachmentId] of ids.entries()) {
    await tx.$executeRaw`INSERT INTO AccountNoteAttachment(noteId,userId,attachmentId,position)
      VALUES (${id},${userId},${attachmentId},${position})`;
  }
}
function titleOf(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > limits.title) {
    fail(400, "INVALID_REQUEST", "title must be text of at most 180 characters");
  }
  return value.trim() || null;
}
function nodeIdsOf(value: unknown, required = false) {
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length > MAX_LINKS) {
    fail(400, "INVALID_REQUEST", `nodeIds must be an array of at most ${MAX_LINKS} ids`);
  }
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== "string" || !safeId.test(id)) fail(400, "INVALID_KNOWLEDGE_NODE", "node id is invalid");
    if (ids.includes(id)) fail(400, "INVALID_KNOWLEDGE_NODE", "node ids must be unique");
    ids.push(id);
  }
  return ids.sort();
}
async function assertSubject(tx: Tx, subjectId: unknown): Promise<string> {
  if (typeof subjectId !== "string" || !safeId.test(subjectId)) fail(400, "INVALID_SUBJECT", "subjectId is required");
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM Subject WHERE id = ${subjectId}`;
  if (!rows.length) fail(400, "INVALID_SUBJECT", "subject does not exist");
  return subjectId;
}
async function assertNodes(tx: Tx, subjectId: string, nodeIds: string[]) {
  if (!nodeIds.length) return;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM KnowledgeNode WHERE id IN (${Prisma.join(nodeIds)})
      AND subjectId = ${subjectId} AND catalogArchived = 0 AND bindingClass = 'KNOWLEDGE'`;
  if (rows.length !== nodeIds.length) {
    fail(400, "INVALID_KNOWLEDGE_NODE", "nodes must belong to the owning subject and not be archived");
  }
}
function conflict(kind: string) {
  return fail(409, "REVISION_CONFLICT", `${kind} changed since it was read; keep both drafts and reload before saving`);
}

async function mistakeLinks(tx: Tx | typeof prisma, id: string) {
  return (await tx.$queryRaw<Array<{ nodeId: string }>>`
    SELECT nodeId FROM AccountMistakeNode WHERE mistakeId = ${id} ORDER BY nodeId`).map((row) => row.nodeId);
}
async function noteLinks(tx: Tx | typeof prisma, id: string) {
  return (await tx.$queryRaw<Array<{ nodeId: string }>>`
    SELECT nodeId FROM AccountNoteNode WHERE noteId = ${id} ORDER BY nodeId`).map((row) => row.nodeId);
}
function publicAsset(kind: Kind, row: Row, nodeIds: string[], attachmentIds: string[] = []) {
  const base = {
    id: row.id, kind, subjectId: row.subjectId, status: "saved",
    createdAt: row.createdAt, updatedAt: row.updatedAt, revision: row.revision,
  };
  if (kind === "mistake") return {
    ...base, title: row.title ?? "", body: row.content ?? "", text: undefined,
    userNote: row.userNote ?? null, userWork: row.userWork ?? null,
    source: row.source ?? null, reviewStatus: row.reviewStatus ?? "pending", nodeIds,
    ...getKnowledgeRuntime().service.readAssetGraphState(String(row.subjectId), nodeIds),
  };
  if (kind === "note") return { ...base, title: row.title ?? null, body: row.body ?? "", text: row.body ?? "", nodeIds, attachmentIds,
    ...getKnowledgeRuntime().service.readAssetGraphState(String(row.subjectId), nodeIds) };
  return { ...base, title: null, body: row.body ?? "", text: row.body ?? "", nodeIds,
    ...getKnowledgeRuntime().service.readAssetGraphState(String(row.subjectId), nodeIds) };
}
async function history(tx: Tx, kind: Kind, row: Row, nodeIds: string[], event: string) {
  const snapshot = JSON.stringify({
    schemaVersion: kind === "note" ? 3 : 2, id: row.id, kind, userId: row.userId, subjectId: row.subjectId,
    title: row.title ?? null, body: row.body ?? row.content ?? "", userNote: row.userNote ?? null,
    userWork: row.userWork ?? null, source: row.source ?? null,
    reviewStatus: row.reviewStatus ?? null, createdAt: row.createdAt, updatedAt: row.updatedAt,
    deletedAt: row.deletedAt, revision: row.revision, knowledgeNodeIds: [...nodeIds].sort(),
    ...(kind === "note" ? { attachmentIds: await noteAttachments(tx, row.id, row.userId) } : {}),
  });
  if (kind === "mistake") {
    await tx.$executeRaw`INSERT INTO AccountMistakeHistory
      (id,mistakeId,userId,revision,event,snapshot,createdAt)
      VALUES (${randomUUID()},${row.id},${row.userId},${row.revision},${event},${snapshot},CURRENT_TIMESTAMP)`;
  } else if (kind === "note") {
    await tx.$executeRaw`INSERT INTO AccountNoteHistory
      (id,noteId,userId,revision,event,snapshot,createdAt)
      VALUES (${randomUUID()},${row.id},${row.userId},${row.revision},${event},${snapshot},CURRENT_TIMESTAMP)`;
  } else {
    await tx.$executeRaw`INSERT INTO AccountUnderstandingHistory
      (id,understandingId,userId,revision,event,snapshot,createdAt)
      VALUES (${randomUUID()},${row.id},${row.userId},${row.revision},${event},${snapshot},CURRENT_TIMESTAMP)`;
  }
}
async function listAll(userId: string, subjectId: string) {
  const protection = await getActivePracticeProtection(userId);
  const mistakes = await prisma.$queryRaw<Row[]>`SELECT * FROM AccountMistake
    WHERE userId=${userId} AND subjectId=${subjectId} AND deletedAt IS NULL ORDER BY createdAt,id`;
  const notes = await prisma.$queryRaw<Row[]>`SELECT * FROM AccountNote
    WHERE userId=${userId} AND subjectId=${subjectId} AND deletedAt IS NULL ORDER BY createdAt,id`;
  const understandings = await prisma.$queryRaw<Row[]>`SELECT * FROM AccountUnderstanding
    WHERE userId=${userId} AND subjectId=${subjectId} AND deletedAt IS NULL ORDER BY createdAt,id`;
  const assets = await Promise.all([
    ...mistakes.filter((row) => !protection.mistakeIds.has(row.id))
      .map(async (row) => publicAsset("mistake", row, await mistakeLinks(prisma, row.id))),
    ...notes.map(async (row) => publicAsset("note", row, await noteLinks(prisma, row.id), await noteAttachments(prisma, row.id, userId))),
    ...understandings.map(async (row) => publicAsset("understanding", row, await understandingLinks(prisma, row.id))),
  ]);
  return assets;
}
async function aliveMistake(tx: Tx, userId: string, id: string) {
  const [row] = await tx.$queryRaw<Row[]>`SELECT * FROM AccountMistake
    WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL`;
  if (!row) fail(404, "RESOURCE_NOT_FOUND", "personal asset not found for this account");
  return row;
}
async function aliveNote(tx: Tx, userId: string, id: string) {
  const [row] = await tx.$queryRaw<Row[]>`SELECT * FROM AccountNote
    WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL`;
  if (!row) fail(404, "RESOURCE_NOT_FOUND", "personal note not found for this account");
  return row;
}
async function aliveUnderstanding(tx: Tx, userId: string, id: string) {
  const [row] = await tx.$queryRaw<Row[]>`SELECT * FROM AccountUnderstanding
    WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL`;
  if (!row) fail(404, "RESOURCE_NOT_FOUND", "personal understanding not found for this account");
  return row;
}

async function createNote(userId: string, input: Record<string, unknown>, key: string | null) {
  const body = input.body === undefined ? "" : noteBodyOf(input.body);
  const title = input.title === undefined ? null : titleOf(input.title);
  const nodeIds = nodeIdsOf(input.nodeIds) ?? [];
  const attachmentIds = input.attachmentIds === undefined ? [] : attachmentIdsOf(input.attachmentIds);
  assertNoteContent(body, attachmentIds);
  if ((key !== null && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(key)) || (attachmentIds.length && !key)) {
    fail(400, "INVALID_REQUEST", "valid Idempotency-Key is required for image notes");
  }
  const id = randomUUID();
  const requestHash = createHash("sha256").update(JSON.stringify({
    subjectId: input.subjectId, title, body, nodeIds, attachmentIds,
  })).digest("hex");
  const result = await prisma.$transaction(async (tx) => {
    if (key) {
      // Reserve the scope before reading so concurrent creates cannot both insert.
      const inserted = await tx.$executeRaw`INSERT INTO ClientOperation
        (userId,operationId,kind,requestHash,resultKind,resultId)
        VALUES (${userId},${key},'NOTE_CREATE',${requestHash},'NOTE',${id})
        ON CONFLICT(userId,operationId) DO NOTHING`;
      if (!inserted) {
        const [prior] = await tx.$queryRaw<{ kind: string; requestHash: string; resultId: string }[]>`
          SELECT kind,requestHash,resultId FROM ClientOperation WHERE userId=${userId} AND operationId=${key}`;
        if (!prior || prior.kind !== "NOTE_CREATE" || prior.requestHash !== requestHash) {
          fail(409, "IDEMPOTENCY_CONFLICT", "operation key already used with different content");
        }
        const row = await aliveNote(tx, userId, prior.resultId);
        return { row, nodeIds: await noteLinks(tx, row.id), attachmentIds: await noteAttachments(tx, row.id, userId), replayed: true };
      }
    }
    if (hasInlineNoteImage(body)) fail(400, "INVALID_REQUEST", "attach images separately from the note body");
    const subjectId = await assertSubject(tx, input.subjectId);
    await assertNodes(tx, subjectId, nodeIds);
    await assertNoteAttachments(tx, userId, attachmentIds);
    const [created] = await tx.$queryRaw<Row[]>`INSERT INTO AccountNote
      (id,userId,subjectId,title,body,createdAt,updatedAt,revision)
      VALUES (${id},${userId},${subjectId},${title},${body},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1)
      RETURNING *`;
    for (const nodeId of nodeIds) {
      await tx.$executeRaw`INSERT INTO AccountNoteNode(noteId,nodeId,createdAt)
        VALUES (${created.id},${nodeId},CURRENT_TIMESTAMP)`;
    }
    await replaceNoteAttachments(tx, created.id, userId, attachmentIds);
    await history(tx, "note", created, nodeIds, "created");
    return { row: created, nodeIds, attachmentIds, replayed: false };
  });
  return Response.json({ data: publicAsset("note", result.row, result.nodeIds, result.attachmentIds),
    replayed: result.replayed }, { status: result.replayed ? 200 : 201 });
}

async function patchNote(userId: string, id: string, input: Record<string, unknown>) {
  const expectedRevision = revisionOf(input);
  const hasTitle = Object.hasOwn(input, "title");
  const hasBody = Object.hasOwn(input, "body");
  const hasLinks = Object.hasOwn(input, "nodeIds");
  const hasAttachments = Object.hasOwn(input, "attachmentIds");
  if (!hasTitle && !hasBody && !hasLinks && !hasAttachments) fail(400, "INVALID_REQUEST", "no editable note fields supplied");
  const patchTitle = hasTitle ? titleOf(input.title) : undefined;
  const patchBody = hasBody ? noteBodyOf(input.body) : undefined;
  const patchAttachments = hasAttachments ? attachmentIdsOf(input.attachmentIds) : undefined;
  const patchLinks = hasLinks ? nodeIdsOf(input.nodeIds, true)! : undefined;
  const result = await prisma.$transaction(async (tx) => {
    const active = await aliveNote(tx, userId, id);
    if (active.revision !== expectedRevision) conflict("note");
    const oldLinks = await noteLinks(tx, id);
    const nextTitle = hasTitle ? patchTitle : active.title;
    const nextBody = hasBody ? patchBody : active.body;
    if (hasBody && nextBody !== active.body &&
        (hasInlineNoteImage(active.body ?? "") || hasInlineNoteImage(nextBody ?? ""))) {
      fail(400, "INVALID_REQUEST", "attach images separately from the note body");
    }
    const nextLinks = patchLinks ?? oldLinks;
    const oldAttachments = await noteAttachments(tx, id, userId);
    const nextAttachments = patchAttachments ?? oldAttachments;
    assertNoteContent(nextBody ?? "", nextAttachments);
    if (patchAttachments) await assertNoteAttachments(tx, userId, patchAttachments);
    if (patchLinks) await assertNodes(tx, active.subjectId!, patchLinks);
    if (nextTitle === active.title && nextBody === active.body && JSON.stringify(nextLinks) === JSON.stringify(oldLinks) &&
        JSON.stringify(nextAttachments) === JSON.stringify(oldAttachments)) {
      return { row: active, links: oldLinks, attachmentIds: oldAttachments, replay: true };
    }
    const [updated] = await tx.$queryRaw<Row[]>`UPDATE AccountNote SET
      title=${nextTitle ?? null},body=${nextBody},updatedAt=CURRENT_TIMESTAMP,revision=revision+1
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL AND revision=${expectedRevision}
      RETURNING *`;
    if (!updated) conflict("note");
    if (patchLinks && JSON.stringify(patchLinks) !== JSON.stringify(oldLinks)) {
      await tx.$executeRaw`DELETE FROM AccountNoteNode WHERE noteId=${id}`;
      for (const nodeId of patchLinks) {
        await tx.$executeRaw`INSERT INTO AccountNoteNode(noteId,nodeId,createdAt)
          VALUES (${id},${nodeId},CURRENT_TIMESTAMP)`;
      }
    }
    if (patchAttachments) await replaceNoteAttachments(tx, id, userId, nextAttachments);
    await history(tx, "note", updated, nextLinks, patchLinks ? "updated_with_links" : "updated");
    return { row: updated, links: nextLinks, attachmentIds: nextAttachments, replay: false };
  });
  return Response.json({ data: publicAsset("note", result.row, result.links, result.attachmentIds), replayed: result.replay });
}

async function understandingLinks(tx: Tx, id: string) {
  const rows = await tx.$queryRaw<{nodeId: string}[]>`SELECT nodeId FROM AccountUnderstandingNode WHERE understandingId=${id} ORDER BY nodeId`;
  return rows.map(row => row.nodeId);
}

async function replaceUnderstandingLinks(tx: Tx, id: string, nodeIds: string[]) {
  await tx.$executeRaw`DELETE FROM AccountUnderstandingNode WHERE understandingId=${id}`;
  for (const nodeId of nodeIds) {
    await tx.$executeRaw`INSERT INTO AccountUnderstandingNode(understandingId,nodeId) VALUES (${id},${nodeId})`;
  }
}

function understandingNodeIds(input: Record<string, unknown>) {
  if (input.nodeIds === undefined && input.nodeId === undefined) return undefined;
  const nodes = nodeIdsOf(input.nodeIds ?? [input.nodeId], true)!;
  if (!nodes.length) fail(400, "INVALID_KNOWLEDGE_NODE", "at least one node is required");
  const first = Array.isArray(input.nodeIds) ? input.nodeIds[0] : input.nodeId;
  if (input.nodeId !== undefined && input.nodeId !== first) {
    fail(400, "INVALID_KNOWLEDGE_NODE", "nodeId must match the first element of nodeIds");
  }
  return [String(first), ...nodes.filter(id => id !== first)];
}

async function createUnderstanding(userId: string, input: Record<string, unknown>) {
  const body = bodyOf(input.body);
  const nodes = understandingNodeIds(input);
  if (!nodes?.length) fail(400, "INVALID_KNOWLEDGE_NODE", "at least one node is required");
  const anchor = nodes[0];
  const row = await prisma.$transaction(async (tx) => {
    const subjectId = await assertSubject(tx, input.subjectId);
    await assertNodes(tx, subjectId, nodes);
    const prior = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
      SELECT id,deletedAt FROM AccountUnderstanding WHERE userId=${userId} AND nodeId=${anchor}`;
    if (prior.length) {
      fail(409, prior[0].deletedAt ? "HISTORY_RETAINED" : "ASSET_ALREADY_EXISTS",
        prior[0].deletedAt ? "deleted understanding is retained; it cannot be recreated" : "understanding already exists for this node; edit it with expectedRevision");
    }
    const [created] = await tx.$queryRaw<Row[]>`INSERT INTO AccountUnderstanding
      (id,userId,subjectId,nodeId,body,createdAt,updatedAt,revision)
      VALUES (${randomUUID()},${userId},${subjectId},${anchor},${body},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1)
      RETURNING *`;
    await replaceUnderstandingLinks(tx, created.id, nodes);
    await history(tx, "understanding", created, nodes, "created");
    return created;
  });
  return Response.json({ data: publicAsset("understanding", row, [...nodes].sort()) }, { status: 201 });
}

async function patchUnderstanding(userId: string, id: string, input: Record<string, unknown>) {
  const expectedRevision = revisionOf(input);
  const requested = understandingNodeIds(input);
  if (!Object.hasOwn(input, "body") && !requested) fail(400, "INVALID_REQUEST", "body or nodes are required");
  const result = await prisma.$transaction(async (tx) => {
    const active = await aliveUnderstanding(tx, userId, id);
    if (active.revision !== expectedRevision) conflict("understanding");
    const body = Object.hasOwn(input, "body") ? bodyOf(input.body) : String(active.body);
    const before = await understandingLinks(tx, id);
    const nodes = input.nodeIds !== undefined && requested ? [...requested].sort() : before;
    if (input.nodeIds === undefined && requested && requested[0] !== active.nodeId) {
      fail(409, "INVALID_KNOWLEDGE_NODE", "the legacy anchor must be retained");
    }
    if (requested && !nodes.includes(String(active.nodeId))) {
      fail(409, "INVALID_KNOWLEDGE_NODE", "the legacy anchor must be retained");
    }
    if (requested) await assertNodes(tx, active.subjectId!, nodes.filter(node => !before.includes(node)));
    const changed = JSON.stringify(before) !== JSON.stringify(nodes);
    if (body === active.body && !changed) return { row: active, nodes, replay: true };
    const [updated] = await tx.$queryRaw<Row[]>`UPDATE AccountUnderstanding SET
      body=${body},updatedAt=CURRENT_TIMESTAMP,revision=revision+1
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL AND revision=${expectedRevision}
      RETURNING *`;
    if (!updated) conflict("understanding");
    if (changed) await replaceUnderstandingLinks(tx, id, nodes);
    await history(tx, "understanding", updated, nodes, "updated");
    return { row: updated, nodes, replay: false };
  });
  return Response.json({
    data: publicAsset("understanding", result.row, result.nodes),
    replayed: result.replay,
  });
}

async function retainedUnderstanding(userId: string, subjectId: unknown, nodeId: unknown, restore?: Record<string, unknown>) {
  const assetId = restore?.assetId;
  if (restore && Object.keys(restore).some((key) => !["assetId", "subjectId", "nodeId", "expectedRevision"].includes(key))) {
    fail(400, "INVALID_REQUEST", "restore does not accept asset or association edits");
  }
  if (assetId === undefined && (typeof subjectId !== "string" || !safeId.test(subjectId) || typeof nodeId !== "string" || !safeId.test(nodeId))) {
    fail(400, "INVALID_REQUEST", "subjectId and nodeId are required");
  }
  if (assetId !== undefined && (typeof assetId !== "string" || !safeId.test(assetId) || nodeId !== undefined || subjectId !== undefined)) {
    fail(400, "INVALID_REQUEST", "provide assetId alone or the legacy subjectId and nodeId");
  }
  const result = await prisma.$transaction(async (tx) => {
    const [retained] = assetId === undefined ? await tx.$queryRaw<Row[]> `SELECT * FROM AccountUnderstanding
      WHERE userId=${userId} AND subjectId=${subjectId} AND nodeId=${nodeId} AND deletedAt IS NOT NULL`
      : await tx.$queryRaw<Row[]>`SELECT * FROM AccountUnderstanding WHERE userId=${userId} AND id=${assetId} AND deletedAt IS NOT NULL`;
    if (!retained) fail(404, "RESOURCE_NOT_FOUND", "retained understanding not found");
    const nodes = await understandingLinks(tx, retained.id);
    if (!restore) return { row: retained, nodes };
    const expectedRevision = revisionOf(restore);
    if (retained.revision !== expectedRevision) conflict("understanding");
    // A restore only reactivates the exact associations frozen at deletion.
    // Current binding rules still apply to creation and to any added links.
    const [deletion] = await tx.$queryRaw<{ snapshot: string }[]> `SELECT snapshot FROM AccountUnderstandingHistory
      WHERE understandingId=${retained.id} AND userId=${userId} AND revision=${expectedRevision} AND event='deleted' AND json_valid(snapshot)`;
    const snapshot = deletion ? JSON.parse(deletion.snapshot) as Record<string, unknown> | null : null;
    if (snapshot?.id !== retained.id || snapshot.userId !== userId || snapshot.subjectId !== retained.subjectId ||
        snapshot.revision !== expectedRevision || !retained.nodeId || !nodes.includes(retained.nodeId) ||
        !Array.isArray(snapshot.knowledgeNodeIds) ||
        JSON.stringify([...snapshot.knowledgeNodeIds].sort()) !== JSON.stringify(nodes)) {
      fail(409, "REVISION_CONFLICT", "retained associations do not match the deletion revision");
    }
    const [updated] = await tx.$queryRaw<Row[]> `UPDATE AccountUnderstanding
      SET deletedAt=NULL, updatedAt=CURRENT_TIMESTAMP, revision=revision+1
      WHERE id=${retained.id} AND userId=${userId} AND revision=${expectedRevision} AND deletedAt IS NOT NULL
      RETURNING *`;
    if (!updated) conflict("understanding");
    await history(tx, "understanding", updated, nodes, "restored");
    return { row: updated, nodes };
  });
  return Response.json({ data: publicAsset("understanding", result.row, result.nodes) });
}

async function relinkMistake(userId: string, id: string, input: Record<string, unknown>) {
  const expectedRevision = revisionOf(input);
  const nodeIds = nodeIdsOf(input.nodeIds, true)!;
  const result = await prisma.$transaction(async (tx) => {
    const active = await aliveMistake(tx, userId, id);
    if (active.revision !== expectedRevision) conflict("mistake");
    if (!active.subjectId) fail(409, "SUBJECT_OWNERSHIP_UNASSIGNED", "legacy mistake has no authoritative subject owner");
    await assertNodes(tx, active.subjectId, nodeIds);
    const oldLinks = await mistakeLinks(tx, id);
    if (JSON.stringify(oldLinks) === JSON.stringify(nodeIds)) return { row: active, links: nodeIds, replay: true };
    await tx.$executeRaw`DELETE FROM AccountMistakeNode WHERE mistakeId=${id}`;
    for (const nodeId of nodeIds) {
      await tx.$executeRaw`INSERT INTO AccountMistakeNode(mistakeId,nodeId,createdAt)
        VALUES (${id},${nodeId},CURRENT_TIMESTAMP)`;
    }
    const [updated] = await tx.$queryRaw<Row[]>`UPDATE AccountMistake SET
      updatedAt=CURRENT_TIMESTAMP,revision=revision+1
      WHERE id=${id} AND userId=${userId} AND deletedAt IS NULL AND revision=${expectedRevision}
      RETURNING *`;
    if (!updated) conflict("mistake");
    await history(tx, "mistake", updated, nodeIds, nodeIds.length ? "nodes_updated" : "unlinked");
    return { row: updated, links: nodeIds, replay: false };
  });
  return Response.json({ data: publicAsset("mistake", result.row, result.links), replayed: result.replay });
}

async function softDelete(userId: string, kind: "note" | "understanding", id: string, input: Record<string, unknown>) {
  const expectedRevision = revisionOf(input);
  const result = await prisma.$transaction(async (tx) => {
    const active = kind === "note" ? await aliveNote(tx, userId, id) : await aliveUnderstanding(tx, userId, id);
    if (active.revision !== expectedRevision) conflict(kind);
    const links = kind === "note" ? await noteLinks(tx, id) : await understandingLinks(tx, id);
    const updated = kind === "note"
      ? (await tx.$queryRaw<Row[]>`UPDATE AccountNote SET deletedAt=CURRENT_TIMESTAMP,
          updatedAt=CURRENT_TIMESTAMP,revision=revision+1 WHERE id=${id} AND userId=${userId}
          AND deletedAt IS NULL AND revision=${expectedRevision} RETURNING *`)[0]
      : (await tx.$queryRaw<Row[]>`UPDATE AccountUnderstanding SET deletedAt=CURRENT_TIMESTAMP,
          updatedAt=CURRENT_TIMESTAMP,revision=revision+1 WHERE id=${id} AND userId=${userId}
          AND deletedAt IS NULL AND revision=${expectedRevision} RETURNING *`)[0];
    if (!updated) conflict(kind);
    await history(tx, kind, updated, links, "deleted");
    return updated;
  });
  return Response.json({ data: { id: result.id, kind, deleted: true, deletedAt: result.deletedAt, revision: result.revision } });
}

async function getAsset(userId: string, kind: Kind, id: string) {
  const value = kind === "mistake" ? await aliveMistake(prisma, userId, id)
    : kind === "note" ? await aliveNote(prisma, userId, id) : await aliveUnderstanding(prisma, userId, id);
  if (kind === "mistake" && (await getActivePracticeProtection(userId)).mistakeIds.has(id)) {
    fail(409, "PRACTICE_RESOURCE_PROTECTED",
      "Practice is in progress; answer-bearing resources are unavailable until formal submit or abandon.");
  }
  const links = kind === "mistake" ? await mistakeLinks(prisma, id)
    : kind === "note" ? await noteLinks(prisma, id) : await understandingLinks(prisma, id);
  if (kind === "mistake" && collectActivePracticeProtection(userId).mistakeIds.has(id)) {
    fail(409, "PRACTICE_RESOURCE_PROTECTED", "Practice is in progress");
  }
  return Response.json({ data: publicAsset(kind, value, links, kind === "note" ? await noteAttachments(prisma, id, userId) : []) });
}

async function getHistory(userId: string, kind: Kind, id: string) {
  if (kind === "mistake" && (await getActivePracticeProtection(userId)).mistakeIds.has(id)) {
    fail(409, "PRACTICE_RESOURCE_PROTECTED",
      "Practice is in progress; answer-bearing resources are unavailable until formal submit or abandon.");
  }
  type H = { revision: number; event: string; createdAt: Date; snapshot: string };
  let rows: H[];
  if (kind === "mistake") {
    rows = await prisma.$queryRaw<H[]>`SELECT revision,event,createdAt,snapshot FROM AccountMistakeHistory
      WHERE userId=${userId} AND mistakeId=${id} ORDER BY revision`;
  } else if (kind === "note") {
    rows = await prisma.$queryRaw<H[]>`SELECT revision,event,createdAt,snapshot FROM AccountNoteHistory
      WHERE userId=${userId} AND noteId=${id} ORDER BY revision`;
  } else {
    rows = await prisma.$queryRaw<H[]>`SELECT revision,event,createdAt,snapshot FROM AccountUnderstandingHistory
      WHERE userId=${userId} AND understandingId=${id} ORDER BY revision`;
  }
  if (kind === "mistake" && collectActivePracticeProtection(userId).mistakeIds.has(id)) {
    fail(409, "PRACTICE_RESOURCE_PROTECTED", "Practice is in progress");
  }
  if (!rows.length) fail(404, "RESOURCE_NOT_FOUND", "personal asset history not found for this account");
  return Response.json({ data: { assetId: id, kind, history: rows.map((row) => ({
    revision: row.revision, event: row.event, createdAt: row.createdAt,
    snapshot: JSON.parse(row.snapshot) as unknown,
  })) } });
}

export async function handleAccountAssetRequest(request: Request, userId: string, segments: string[]) {
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  try {
    if (segments.length === 1 && segments[0] === "recent" && method === "GET") {
      const subjectId = url.searchParams.get("subjectId");
      if (!subjectId) fail(400, "INVALID_SUBJECT", "subjectId is required");
      const limitRaw = Number(url.searchParams.get("limit") ?? 20);
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 && limitRaw <= 100 ? limitRaw : 20;
      const assets = await listAll(userId, subjectId);
      assets.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      return Response.json({ data: { subjectId, activities: assets.slice(0, limit).map((asset) => ({
        assetId: asset.id, kind: asset.kind, title: asset.title || null, updatedAt: asset.updatedAt,
        revision: asset.revision, event: "saved",
      })) } });
    }
    if (segments.length === 0 && method === "GET") {
      const subjectId = url.searchParams.get("subjectId");
      if (!subjectId) fail(400, "INVALID_SUBJECT", "subjectId is required");
      const nodeId = url.searchParams.get("nodeId");
      if (nodeId !== null && !safeId.test(nodeId)) fail(400, "INVALID_KNOWLEDGE_NODE", "nodeId is invalid");
      const assets = await listAll(userId, subjectId);
      return Response.json({ data: { subjectId, assets: nodeId === null ? assets : assets.filter(asset => asset.nodeIds.includes(nodeId)) } });
    }
    if (segments[0] === "notes") {
      if (segments.length === 1 && method === "POST") return await createNote(userId, await readObject(request), request.headers.get("idempotency-key"));
      if (segments.length === 2 && method === "PATCH") return await patchNote(userId, segments[1], await readObject(request));
      if (segments.length === 2 && method === "DELETE") return await softDelete(userId, "note", segments[1], await readObject(request));
      if (segments.length === 3 && segments[2] === "history" && method === "GET") return await getHistory(userId, "note", segments[1]);
      if (segments.length === 2 && method === "GET") return await getAsset(userId, "note", segments[1]);
    }
    if (segments[0] === "understandings") {
      if (segments.length === 2 && segments[1] === "retained") {
        if (method === "GET") return await retainedUnderstanding(userId, url.searchParams.get("subjectId"), url.searchParams.get("nodeId"));
        if (method === "POST") {
          const input = await readObject(request);
          return await retainedUnderstanding(userId, input.subjectId, input.nodeId, input);
        }
      }
      if (segments.length === 1 && method === "POST") return await createUnderstanding(userId, await readObject(request));
      if (segments.length === 2 && method === "PATCH") return await patchUnderstanding(userId, segments[1], await readObject(request));
      if (segments.length === 2 && method === "DELETE") return await softDelete(userId, "understanding", segments[1], await readObject(request));
      if (segments.length === 3 && segments[2] === "history" && method === "GET") return await getHistory(userId, "understanding", segments[1]);
      if (segments.length === 2 && method === "GET") return await getAsset(userId, "understanding", segments[1]);
    }
    if (segments[0] === "mistakes") {
      if (segments.length === 2 && method === "GET") return await getAsset(userId, "mistake", segments[1]);
      if (segments.length === 3 && segments[2] === "nodes" && method === "PUT") return await relinkMistake(userId, segments[1], await readObject(request));
      if (segments.length === 3 && segments[2] === "history" && method === "GET") return await getHistory(userId, "mistake", segments[1]);
    }
    if (segments[0] === "understanding" && segments.length === 1 && method === "GET") {
      // Not a separate truth: understanding is materialized as a normal asset above.
    }
    fail(404, "RESOURCE_NOT_FOUND", "personal asset route not found");
  } catch (error) {
    if (isAssetError(error)) {
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
    }
    throw error;
  }
}
