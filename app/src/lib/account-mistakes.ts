import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { readBounded } from "./request-guard";

// W1 resources have no account ownership column, including their historical images and jobs.
// Isolate W2 rows from legacy global lists, backup/restore, workers and file handlers.
const fields = Prisma.sql`id,title,content,userNote,userWork,source,reviewStatus,createdAt,updatedAt`;
type Saved = {
  id: string; title: string; content: string; userNote: string | null; userWork: string | null;
  source: string | null; reviewStatus: string; createdAt: Date; updatedAt: Date;
};
type Context = { params: Promise<{ id: string }> };
const limits = { title:180, content:16000, userNote:16000, userWork:16000, source:500, reviewStatus:30 };
type Field = keyof typeof limits;
const patchError = () => Response.json({ error: "请求包含无效或暂不支持的错题字段" }, { status:400 });
const notFound = () => Response.json({ error: "错题不存在" }, { status:404 });
function publicView(item: Saved) {
  return { ...item, imageUrl:null, imageUrls:null, answer:null, errorType:null, errorReason:null,
    aiAnalysis:null, relatedKnowledge:null, processingStatus:"complete", processingError:null,
    subject:null, knowledgeNode:null, linkedNodes:[], inputVersion:0, linksConfirmed:false };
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

export async function listOwned(_req: Request, userId: string) {
  const rows = await prisma.$queryRaw<Saved[]>`SELECT ${fields} FROM AccountMistake
    WHERE userId=${userId} ORDER BY createdAt DESC, id DESC`;
  return Response.json(rows.map(publicView));
}

export async function createOwned(req: Request, userId: string) {
  const patch = await readFields(req);
  if (!patch?.title || !patch.content) return patchError();
  const [row] = await prisma.$queryRaw<Saved[]>`
    INSERT INTO AccountMistake (id,userId,title,content,userNote,userWork,source,reviewStatus,updatedAt)
    VALUES (${randomUUID()},${userId},${patch.title},${patch.content},${patch.userNote ?? null},
      ${patch.userWork ?? null},${patch.source ?? null},${patch.reviewStatus ?? "pending"},CURRENT_TIMESTAMP)
    RETURNING ${fields}`;
  return Response.json(publicView(row), { status:201 });
}

export async function getOwned(_req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  const [row] = await prisma.$queryRaw<Saved[]>`SELECT ${fields}
    FROM AccountMistake WHERE id=${id} AND userId=${userId}`;
  return row ? Response.json(publicView(row)) : notFound();
}

export async function patchOwned(req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  const patch = await readFields(req);
  if (!patch) return patchError();
  const [row] = await prisma.$queryRaw<Saved[]>`UPDATE AccountMistake SET
    title=coalesce(${patch.title ?? null},title), content=coalesce(${patch.content ?? null},content),
    userNote=coalesce(${patch.userNote ?? null},userNote), userWork=coalesce(${patch.userWork ?? null},userWork),
    source=coalesce(${patch.source ?? null},source), reviewStatus=coalesce(${patch.reviewStatus ?? null},reviewStatus),
    updatedAt=CURRENT_TIMESTAMP
    WHERE id=${id} AND userId=${userId} RETURNING ${fields}`;
  return row ? Response.json(publicView(row)) : notFound();
}

export async function deleteOwned(_req: Request, userId: string, { params }: Context) {
  const { id } = await params;
  const count = await prisma.$executeRaw`DELETE FROM AccountMistake WHERE id=${id} AND userId=${userId}`;
  return count ? Response.json({ ok:true }) : notFound();
}
