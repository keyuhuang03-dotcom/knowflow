import { fileURLToPath } from "node:url"
import { readBatchProtection } from "../w3-ai/mistake-batch.mjs"
import { prisma } from "../prisma"
import { getMaterialRuntime } from "./material-runtime"
import { approvedReview, type QuestionReview } from "./practice-review"

/**
 * Server-side, persisted practice protection.  A source stays protected for the
 * authenticated owner until every attempt that references it reaches a terminal
 * state.  This is deliberately derived from the stored IN_PROGRESS attempts, not
 * from a request id, a set id, or an answer-policy flag.
 */
export type ActivePracticeProtection = {
  mistakeIds: Set<string>
  attachmentIds: Set<string>
  materialSetIds: Set<string>
  materialJobIds: Set<string>
}

type StoredAttempt = {
  status?: string
  items?: { id?: string; source?: { kind?: string; id?: string; revision?: number }; blocks?: { kind?: string; value?: string }[] }[]
}

type PracticeDb = { prepare(sql: string): { all?: (...args: unknown[]) => unknown[] } }

/** Synchronous core for callers (for example W4's read-only projection) that cannot await. */
export function collectActivePracticeProtection(owner: string): ActivePracticeProtection {
  const result: ActivePracticeProtection = {
    mistakeIds: new Set(), attachmentIds: new Set(), materialSetIds: new Set(), materialJobIds: new Set(),
  }
  const db = getMaterialRuntime().storage.db as unknown as PracticeDb
  const reviewRow = db.prepare("SELECT payload FROM practice_document WHERE collection='setHeads' AND owner_id=? AND item_key='question-reviews'")
    .all?.(owner)[0] as { payload: string } | undefined
  const reviews: QuestionReview[] = reviewRow ? JSON.parse(reviewRow.payload) : []
  const rows = (db.prepare(
    "SELECT payload FROM practice_document WHERE collection = 'attempts' AND owner_id = ?",
  ).all?.(owner) ?? []) as { payload?: unknown }[]
  for (const row of rows) {
    if (typeof row.payload !== "string") continue
    let attempt: StoredAttempt
    try { attempt = JSON.parse(row.payload) as StoredAttempt } catch { continue }
    if (!attempt || attempt.status !== "IN_PROGRESS" || !Array.isArray(attempt.items)) continue
    for (const item of attempt.items) {
      if (!item || typeof item !== "object") continue
      const sourceKind = item.source?.kind, sourceId = item.source?.id
      if (sourceKind === "mistake" && typeof sourceId === "string") result.mistakeIds.add(sourceId)
      if (typeof item.id === "string" && item.id) result.mistakeIds.add(item.id)
      if (sourceKind === "question-set" && typeof sourceId === "string") result.materialSetIds.add(sourceId)
      if (Array.isArray(item.blocks)) {
        for (const block of item.blocks) {
          if (block?.kind === "image" && typeof block.value === "string" && block.value) {
            if (sourceKind === "mistake" && sourceId && item.source?.revision) {
              const review = approvedReview(reviews, { kind: sourceKind, id: sourceId, revision: item.source.revision })
              const figure = review?.figures?.find(entry => entry.id === block.value)
              if (figure && db.prepare("SELECT 1 FROM w5_material_image WHERE owner_id=? AND id=? AND sha256=?")
                .all?.(owner, figure.id, figure.sha256).length) continue
            }
            result.attachmentIds.add(block.value)
          }
        }
      }
    }
  }
  for (const setId of result.materialSetIds) {
    const rows = (db.prepare(
      "SELECT DISTINCT source_job_id AS job_id FROM w5_formal_set_version WHERE owner_id = ? AND set_id = ?",
    ).all?.(owner, setId) ?? []) as { job_id?: unknown }[]
    for (const row of rows) if (typeof row.job_id === "string" && row.job_id) result.materialJobIds.add(row.job_id)
  }
  if (process.env.W3_AI_MISTAKE_BATCH_CANDIDATE === 'true') {
    return readBatchProtection(fileURLToPath(new URL(process.env.DATABASE_URL ?? '')), owner, result)
  }
  return result
}

export async function getActivePracticeProtection(owner: string): Promise<ActivePracticeProtection> {
  const result = collectActivePracticeProtection(owner)
  if (result.mistakeIds.size) {
    const mistakeIds = [...result.mistakeIds]
    const [links, mistakes, history] = await Promise.all([
      prisma.accountMistakeAttachment.findMany({
        where: { userId: owner, mistakeId: { in: mistakeIds } },
        select: { attachmentId: true },
      }),
      prisma.accountMistake.findMany({
        where: { userId: owner, id: { in: mistakeIds } },
        select: { content: true },
      }),
      prisma.accountMistakeHistory.findMany({
        where: { userId: owner, mistakeId: { in: mistakeIds } },
        select: { snapshot: true },
      }),
    ])
    for (const link of links) result.attachmentIds.add(link.attachmentId)
    const protectLegacyImages = (content: string) => {
      for (const marker of content.matchAll(/\[原题插图[:：]\s*([\w-]{1,128})\]/gu)) {
        result.attachmentIds.add(marker[1])
      }
    }
    for (const mistake of mistakes) protectLegacyImages(mistake.content)
    for (const entry of history) {
      const snapshot = JSON.parse(entry.snapshot) as { content?: unknown; attachmentIds?: unknown } | null
      if (typeof snapshot?.content === "string") protectLegacyImages(snapshot.content)
      if (!Array.isArray(snapshot?.attachmentIds)) continue
      for (const id of snapshot.attachmentIds) {
        if (typeof id === "string" && /^[\w-]{1,128}$/u.test(id)) result.attachmentIds.add(id)
      }
    }
  }
  return result
}

export async function isMistakePracticeProtected(owner: string, mistakeId: string): Promise<boolean> {
  return (await getActivePracticeProtection(owner)).mistakeIds.has(mistakeId)
}

export async function isAttachmentPracticeProtected(owner: string, attachmentId: string): Promise<boolean> {
  return (await getActivePracticeProtection(owner)).attachmentIds.has(attachmentId)
}

export const practiceProtectedResponse = () => Response.json({
  error: { code: "PRACTICE_RESOURCE_PROTECTED", message: "Practice is in progress; answer-bearing resources are unavailable until formal submit or abandon." },
}, { status: 409 })
