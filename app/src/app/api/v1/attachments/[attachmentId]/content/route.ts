import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { withAccountAccess } from "@/lib/auth-v1";
import { imageType } from "@/lib/mistake-files";
import { prisma } from "@/lib/prisma";
import { getMaterialRuntime } from "@/lib/w5/material-runtime";
import { getActivePracticeProtection } from "@/lib/w5/practice-access";

export const runtime = "nodejs";

type Context = { params: Promise<{ attachmentId: string }> };
const responseHeaders = { "Cache-Control": "private, no-store" };
const error = (status: number, code: string) =>
  Response.json({ error: { code, message: "请求未完成，请按错误码处理。", requestId: randomUUID() } }, { status, headers: status === 401 ? { ...responseHeaders, "WWW-Authenticate": "Bearer" } : responseHeaders });
const invalidSession = async () => error(401, "SESSION_INVALID");

async function readContent(req: Request, userId: string, { params }: Context) {
  const expected = req.headers.get("x-expected-user-id");
  if (expected !== null && expected !== userId) return invalidSession();

  const { attachmentId } = await params;
  const missing = () => error(404, "RESOURCE_NOT_FOUND");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(attachmentId)) return missing();
  const protectedResponse = () => Response.json({
      error: {
        code: "PRACTICE_RESOURCE_PROTECTED",
        message: "Practice is in progress; answer-bearing resources are unavailable until formal submit or abandon.",
        requestId: randomUUID(),
      },
    }, { status: 409, headers: responseHeaders });

  const unavailable = () => error(503, "ATTACHMENT_UNAVAILABLE");
  const [item] = await prisma.$queryRaw<{ storageKey: string; mimeType: string; byteSize: number; sha256: string }[]>`
    SELECT storageKey, mimeType, byteSize, sha256 FROM Attachment
    WHERE id=${attachmentId} AND userId=${userId} AND state='READY'`;

  if (!item) {
    // Canonical IDs remain authoritative even when not visible to the requester.
    // Never consult another store for a foreign or non-READY canonical attachment.
    const [canonical] = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM Attachment WHERE id=${attachmentId} LIMIT 1`;
    if (canonical) return missing();
    // Material-intake figures live in the separate W5 SQLite store and keep
    // their MaterialImage id in frozen practice snapshot blocks. Existing
    // clients resolve image blocks through this shared attachment endpoint.
    // Resolve that id only after the canonical W2/W3 Attachment lookup
    // misses, only for the same authenticated owner, and without editing
    // any frozen snapshot payload. W3 attachments retain precedence.
    try {
      const image = getMaterialRuntime().service.getImageContent(userId, attachmentId);
      if (!image) return missing();
      if ((await getActivePracticeProtection(userId)).attachmentIds.has(attachmentId)) return protectedResponse();
      const bytes = Buffer.from(image.bytes);
      if (!Number.isSafeInteger(bytes.length) || bytes.length < 1 || bytes.length > 10 * 1024 * 1024 ||
          imageType(bytes) !== image.mimeType ||
          createHash("sha256").update(bytes).digest("hex") !== image.sha256) return unavailable();
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...responseHeaders,
          "Content-Type": image.mimeType,
          "Content-Length": String(bytes.length),
          "X-Content-Type-Options": "nosniff",
          ETag: `"sha256-${image.sha256}"`,
        },
      });
    } catch {
      return unavailable();
    }
  }

  if ((await getActivePracticeProtection(userId)).attachmentIds.has(attachmentId)) return protectedResponse();

  const root = process.env.W2_PRIVATE_ATTACHMENT_ROOT;
  if (!root || !path.isAbsolute(root) || !/^[A-Za-z0-9_-]{1,128}$/.test(item.storageKey)) {
    return unavailable();
  }

  if (!Number.isSafeInteger(item.byteSize) || item.byteSize < 1 || item.byteSize > 10 * 1024 * 1024) {
    return unavailable();
  }
  // Read at most the verified metadata size plus one byte to detect a larger file.
  const buffer = Buffer.allocUnsafe(item.byteSize + 1);
  const bytes = buffer.subarray(0, item.byteSize);
  try {
    const file = await open(path.join(root, item.storageKey), "r");
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== item.byteSize) return unavailable();
    } finally {
      await file.close();
    }
  } catch {
    return unavailable();
  }
  if (bytes.length !== item.byteSize || imageType(bytes) !== item.mimeType ||
      createHash("sha256").update(bytes).digest("hex") !== item.sha256) {
    return unavailable();
  }
  return new Response(new Uint8Array(bytes), {
    headers: {
      ...responseHeaders,
      "Content-Type": item.mimeType,
      "Content-Length": String(item.byteSize),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export const GET = withAccountAccess<[Context]>(invalidSession, readContent);
