/** A human-reviewed public question stem.
 *
 * Only text and LaTeX are accepted here. Original screenshots are deliberately
 * excluded because they can contain the owner's handwriting and the answer.
 * The source revision is part of the identity, so an approval never silently
 * carries over to a later revision of the source mistake.
 */
export type ReviewBlock = { kind: 'text' | 'latex'; value: string }

export type QuestionReview = {
  kind: 'question-review'
  schemaVersion: 1
  id: string
  source: { kind: 'mistake'; id: string; revision: number }
  version: number
  status: 'APPROVED' | 'REVOKED'
  blocks?: ReviewBlock[]
  referenceText?: string
  note?: string
  createdAt: string
  updatedAt: string
}

type ReviewSource = { kind: string; id: string; revision: number }

export function reviewSourceKey(source: ReviewSource): string {
  return JSON.stringify([source.kind, source.id, source.revision])
}

export function reviewBlocks(value: unknown): ReviewBlock[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) return null
  const blocks: ReviewBlock[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const block = raw as Record<string, unknown>
    if (Object.keys(block).some(key => key !== 'kind' && key !== 'value')) return null
    if (block.kind !== 'text' && block.kind !== 'latex') return null
    if (typeof block.value !== 'string') return null
    const value = block.value.trim()
    if (!value || value.length > 12000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) return null
    blocks.push({ kind: block.kind, value })
  }
  return blocks
}

export function latestReview(reviews: QuestionReview[], source: ReviewSource): QuestionReview | undefined {
  const key = reviewSourceKey(source)
  return reviews.filter(review => review.kind === 'question-review' && reviewSourceKey(review.source) === key)
    .sort((a, b) => b.version - a.version)[0]
}

export function approvedReview(reviews: QuestionReview[], source: ReviewSource): QuestionReview | undefined {
  const latest = latestReview(reviews, source)
  return latest?.status === 'APPROVED' && latest.blocks?.length ? latest : undefined
}

export function reviewReceipt(review: QuestionReview): Omit<QuestionReview, 'kind'> & { kind: 'reviewed-question' } {
  const { kind: _kind, ...rest } = review
  return { kind: 'reviewed-question', ...rest }
}
