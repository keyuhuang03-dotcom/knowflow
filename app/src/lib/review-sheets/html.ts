import katex from "katex";
import type { ReviewSheetAnswer, ReviewSheetBlock, ReviewSheetPreview } from "./core";

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]!));

function math(value: string, displayMode: boolean, fallback: string): string {
  try {
    return katex.renderToString(value, {
      output: "mathml", displayMode, trust: false, strict: "ignore", maxExpand: 100, maxSize: 10,
    });
  } catch {
    return `<span class="formula-fallback">${escapeHtml(fallback)}</span>`;
  }
}

/** Small, deterministic and fully escaped text formatter for the print view. */
function richText(value: string): string {
  return value.split(/(\$\$[^$]+\$\$|\$[^$\n]+\$)/g).filter(Boolean).map((token) => {
    if (token.startsWith("$$") && token.endsWith("$$") && token.length > 4) {
      return `<span class="math-display">${math(token.slice(2, -2).trim(), true, token)}</span>`;
    }
    if (token.startsWith("$") && token.endsWith("$") && token.length > 2) {
      return `<span class="math-inline">${math(token.slice(1, -1).trim(), false, token)}</span>`;
    }
    return escapeHtml(token)
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\n/g, "<br>");
  }).join("");
}

function prose(value: string): string {
  const lines = value.replace(/\r\n?/g, "\n").split(/(\$\$[^$]+\$\$)/g)
    .flatMap((part, index) => index % 2 ? [part] : part.split("\n"));
  return lines.map((line) => {
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) return `<h4>${richText(heading[1])}</h4>`;
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) return `<p class="bullet">• ${richText(bullet[1])}</p>`;
    if (!line.trim()) return `<div class="line-gap" aria-hidden="true"></div>`;
    return `<p>${richText(line)}</p>`;
  }).join("");
}

function formula(value: string): string {
  try {
    return `<div class="formula">${katex.renderToString(value, {
      output: "mathml", displayMode: true, trust: false, strict: "ignore", maxExpand: 100, maxSize: 10,
    })}</div>`;
  } catch {
    // Some canonical formulas are prose or partially converted notation. Keep the author's text.
    return `<div class="formula formula-fallback">${prose(value)}</div>`;
  }
}

function answerBody(answer: ReviewSheetAnswer): string {
  return `<div class="answer"><div class="answer-label">答案与解析</div>${
    answer.originalAnswer.trim() ? `<div class="answer-row"><strong>答案：</strong>${prose(answer.originalAnswer)}</div>` : ""
  }${answer.explanation.trim() ? `<div class="answer-row"><strong>解析：</strong>${prose(answer.explanation)}</div>` : '<div class="answer-row">暂无已确认解析</div>'}</div>`;
}

function blockHtml(block: ReviewSheetBlock, preview: ReviewSheetPreview, images?: ReadonlyMap<string, string>): string {
  if (block.type === "DEFINITION") {
    return `<div class="content-block"><h3>定义</h3>${prose(block.body)}</div>`;
  }
  if (block.type === "FORMULA") {
    return `<div class="content-block"><h3>公式</h3>${formula(block.body)}</div>`;
  }
  if (block.type === "PERSONAL_UNDERSTANDING") {
    return `<div class="content-block personal"><h3>个人理解</h3>${prose(block.body)}</div>`;
  }
  const illustrations = (block.images ?? []).map(({ attachmentId }) => {
    const src = images?.get(attachmentId);
    if (!src || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(src)) {
      throw new Error("Verified print image is unavailable");
    }
    return `<figure class="note-image"><img src="${src}" alt=""></figure>`;
  }).join("");
  if (block.type === "NOTE") {
    return `<div class="content-block personal"><h3>笔记${block.title ? ` · ${escapeHtml(block.title)}` : ""}</h3>${prose(block.body)}${
      block.linkedNodeIds?.length ? `<div class="links">关联知识点：${escapeHtml(block.linkedNodeIds.join("、"))}</div>` : ""
    }${illustrations}</div>`;
  }
  const answer = preview.answerPlacement === "AFTER_EACH_QUESTION" ? block.answer : undefined;
  return `<article class="content-block question"><h2>第 ${block.questionNumber} 题</h2><h3>${escapeHtml(block.title ?? "")}</h3>${
    prose(block.body)
  }${block.linkedNodeIds?.length ? `<div class="links">关联知识点：${escapeHtml(block.linkedNodeIds.join("、"))}</div>` : ""}${
    block.personalReason ? `<div class="reason"><strong>个人错因：</strong>${prose(block.personalReason)}</div>` : ""
  }${illustrations}${preview.handwritingSpace ? `<div class="working-space" aria-label="手写作答区"><span>作答区</span></div>` : ""
  }${answer ? answerBody(answer) : ""}</article>`;
}

/**
 * Produces the complete print document for an already authorized, server-compiled preview.
 * Raw request fields are never accepted here; every string is escaped or passed through KaTeX
 * with trust disabled and MathML output.
 */
export function renderReviewSheetHtml(preview: ReviewSheetPreview, images?: ReadonlyMap<string, string>): string {
  const body = preview.sections.map((section) => `<section class="node-section"><h1 class="node-title">${escapeHtml(section.title)}</h1>${
    section.blocks.map((block) => blockHtml(block, preview, images)).join("")
  }</section>`).join("");
  const appendix = preview.answerAppendix.length ? `<section class="appendix"><h2>参考答案与解析</h2>${
    preview.answerAppendix.map((entry) => `<div class="appendix-item"><h3>第 ${entry.questionNumber} 题</h3>${answerBody({
      originalAnswer: entry.originalAnswer, explanation: entry.explanation,
    })}</div>`).join("")
  }</section>` : "";
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${escapeHtml(preview.title)}</title><style>
@page { size: A4 portrait; margin: 17mm 18mm; }
* { box-sizing: border-box; }
body { margin: 0; color: #111; background: #fff; font: 11pt/1.68 "Microsoft YaHei", "Noto Sans CJK SC", "PingFang SC", sans-serif; overflow-wrap: anywhere; }
.document-title { margin: 0 0 8mm; padding-bottom: 3mm; border-bottom: 1.5pt solid #111; font-size: 21pt; line-height: 1.3; letter-spacing: .02em; }
.node-title { margin: 7mm 0 3mm; padding-left: 3mm; border-left: 2.5pt solid #111; font-size: 15pt; line-height: 1.4; break-after: avoid; page-break-after: avoid; }
.node-section:first-of-type .node-title { margin-top: 0; }
h2 { margin: 4mm 0 1mm; font-size: 12.5pt; break-after: avoid; page-break-after: avoid; }
h3 { margin: 3mm 0 1mm; font-size: 11.5pt; break-after: avoid; page-break-after: avoid; }
h4 { margin: 2mm 0 .5mm; font-size: 11pt; }
p { margin: 0 0 .65em; white-space: normal; orphans: 2; widows: 2; }
.content-block { margin: 0 0 4mm; }
.content-block.personal { padding-left: 3mm; border-left: .6pt solid #aaa; }
.question { padding: 1mm 0 2mm; }
.links { margin: .6mm 0; color: #555; font-size: 8.5pt; }
.reason { margin: 2mm 0; padding: 1.5mm 2mm; border: .5pt dashed #777; }
.reason > strong { display: block; margin-bottom: .4mm; }
.answer { margin-top: 2.5mm; padding-top: 1.5mm; border-top: .6pt dotted #777; }
.answer-label { margin-bottom: .5mm; font-weight: 700; }
.answer-row { margin-bottom: .5mm; }
.answer-row > strong { display: block; }
.answer-row > div { display: inline; }
.working-space { position: relative; height: 45mm; margin: 3mm 0 1mm; border: .55pt dashed #999; }
.working-space span { position: absolute; top: 1.2mm; left: 2mm; color: #999; font-size: 8pt; }
.formula, .math-display { margin: 1.8mm 0; text-align: center; break-inside: avoid; page-break-inside: avoid; }
.note-image { margin: 3mm 0; break-inside: avoid; text-align: center; }
.note-image img { display: block; margin: auto; width: auto; height: auto; max-width: 100%; max-height: 220mm; object-fit: contain; }
.math-inline math { font-size: 1.04em; }
.formula-fallback { text-align: left; }
code { padding: .05em .25em; background: #f1f1f1; font: 9.5pt Consolas, monospace; }
.bullet { padding-left: 1.2mm; }
.line-gap { height: .7em; }
.appendix { break-before: page; page-break-before: always; }
.appendix h2 { margin-top: 0; padding-bottom: 2mm; border-bottom: 1pt solid #111; font-size: 16pt; }
.appendix-item { margin: 3mm 0; }
.appendix .answer { border-top: 0; margin-top: .8mm; }
</style><body><div class="document-title">${escapeHtml(preview.title)}</div>${body}${appendix}</body></html>`;
}
