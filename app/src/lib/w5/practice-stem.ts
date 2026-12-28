type Block = { kind: 'text' | 'latex' | 'image'; value: string }

const marker = /(?:【(?:参考答案|正确答案|答案|解析|分析|解答|详解)】|(?:参考答案|正确答案|正确选项|答案|解析|分析|解答|解题思路|详解|错因|\banswer|\breasoning|\banalysis|\bexplanation|\bsolution)\s*(?:[:：]|\r?\n|$))/i
const serialized = /^\s*(?:[\[{]|"(?:\\.|[^"])*"\s*$)|(?:\\?["'])(?:units|answer|reasoning|analysis|explanation|solution|correctOption|correctAnswer|referenceAnswer|gradingResult)(?:\\?["'])\s*:/i
const unavailable: Block = { kind: 'text', value: '此题内容需人工校对后才能用于练习。' }

export function practiceStem(blocks: Block[]): { blocks: Block[]; review?: string } {
  const visible: Block[] = [], review: string[] = []
  const invalid = () => ({ blocks: [{ ...unavailable }] })
  for (const block of blocks) {
    if (!block || typeof block.value !== 'string' || !['text', 'latex', 'image'].includes(block.kind)) return invalid()
    const { kind, value } = block
    if (kind === 'image') {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return invalid()
      visible.push({ kind, value })
      continue
    }
    if (kind === 'text' && serialized.test(value)) {
      try {
        const decoded = JSON.parse(value)
        const data = typeof decoded === 'string' ? JSON.parse(decoded) : decoded
        const questions = Array.isArray(data) ? data : data?.questions ?? [data]
        if (!Array.isArray(questions) || questions.length < 1 || questions.length > 100) return invalid()
        for (const question of questions) {
          if (!Array.isArray(question?.units) || !question.units.length || question.units.length > 100) return invalid()
          for (const unit of question.units) {
            if (typeof unit?.prompt !== 'string' || typeof unit.latex !== 'string') return invalid()
            const prompt = unit.prompt.trim(), latex = unit.latex.trim()
            if ((!prompt && !latex) || [prompt, latex].some(v => serialized.test(v) || marker.test(v))) return invalid()
            if (prompt) visible.push({ kind: 'text', value: prompt })
            if (latex) visible.push({ kind: 'latex', value: latex })
            if (typeof unit.answer === 'string' && unit.answer.trim()) review.push('答案：' + unit.answer)
            if (typeof unit.reasoning === 'string' && unit.reasoning.trim()) review.push('解析：' + unit.reasoning)
          }
        }
      } catch { return invalid() }
      continue
    }
    if (marker.test(value)) return invalid()
    visible.push({ kind, value })
  }
  return visible.length ? { blocks: visible, ...(review.length ? { review: review.join('\n') } : {}) } : invalid()
}
