import { InputError, record, text } from "@/lib/mistake-contract";
import { hasInlineNoteImage } from "@/lib/note-body";
import { existingNodes } from "@/lib/input-validation";
import { withAccess } from "@/lib/request-guard";
import { prisma } from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";

async function PATCHHandler(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = record(await req.json());
  const title = body.title === undefined ? undefined : text(body.title, "笔记标题", 180);
  const content = body.content === undefined ? undefined : text(body.content, "笔记内容", 100000);
  if (content !== undefined && (!content.trim() || hasInlineNoteImage(content))) {
    throw new InputError("旧版笔记正文不能保存为空或包含内嵌图片。历史图片仍可只读查看。");
  }
  if (content !== undefined) {
    const prior = await prisma.note.findUnique({ where: { id }, select: { content: true } });
    if (prior && hasInlineNoteImage(prior.content)) {
      throw new InputError("含历史内嵌图片的正文仅供查看，原文已保留。");
    }
  }
  const tags = body.tags === undefined ? undefined : body.tags === null ? null : text(body.tags, "标签", 1000);
  const knowledgeNodeIds = body.knowledgeNodeIds === undefined ? undefined : await existingNodes(body.knowledgeNodeIds);

  // If knowledgeNodeIds provided, set the connections (replace all)
  const note = await prisma.note.update({
    where: { id },
    data: {
      ...(title !== undefined && { title }),
      ...(content !== undefined && { content }),
      ...(tags !== undefined && { tags }),
      ...(knowledgeNodeIds !== undefined && {
        knowledgeNodes: { set: knowledgeNodeIds.map((kid: string) => ({ id: kid })) },
      }),
    },
    include: { knowledgeNodes: { select: { id: true, name: true } } },
  });
  return NextResponse.json(note);
}

async function DELETEHandler(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  await prisma.note.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}

export const PATCH = withAccess(PATCHHandler);
export const DELETE = withAccess(DELETEHandler);
