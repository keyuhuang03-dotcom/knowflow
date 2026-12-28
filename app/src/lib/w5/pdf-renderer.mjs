import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const run = promisify(execFile);
const escape = value => value.replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

export function authorizedExportImages(owner, resolveAttachment, objectsDir) {
  const root = realpathSync(objectsDir);
  const cache = new Map();
  let bytesRead = 0;
  return id => {
    if (cache.has(id)) return cache.get(id);
    const row = resolveAttachment(owner, id);
    if (!row || !/^[A-Za-z0-9_-]{1,128}$/.test(row.storageKey) ||
      !["image/png", "image/jpeg", "image/webp"].includes(row.mimeType) ||
      !Number.isSafeInteger(row.byteSize) || row.byteSize < 1 || row.byteSize > 4 * 1024 * 1024 ||
      bytesRead + row.byteSize > 16 * 1024 * 1024) return null;
    const path = join(root, row.storageKey);
    const link = lstatSync(path);
    if (!link.isFile() || link.nlink !== 1) return null;
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd);
      if (stat.ino !== link.ino || stat.dev !== link.dev || stat.size !== row.byteSize) return null;
      const bytes = readFileSync(fd);
      if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) return null;
      bytesRead += bytes.length;
      const url = `data:${row.mimeType};base64,${bytes.toString("base64")}`;
      cache.set(id, url);
      return url;
    } finally { closeSync(fd); }
  };
}

export function exportHtml(input, { latex, image }) {
  const references = new Map(input.references.map(item => [item.itemId, item.text]));
  const math = value => {
    try { return latex(value, { output: "mathml", trust: false, strict: "error", maxExpand: 100, maxSize: 10 }); }
    catch { return `<span class="formula-fallback">${escape(value)}</span>`; }
  };
  const rich = value => value.split(/(\$\$[^$]+\$\$|\$[^$\n]+\$)/g).map((part, index) =>
    index % 2 ? math(part.startsWith("$$") ? part.slice(2, -2) : part.slice(1, -1)) : escape(part)).join("");
  const answer = item => {
    const value = references.get(item.id);
    return value === undefined ? "" : `<p class="answer">第 ${input.items.indexOf(item) + 1} 题答案：${rich(value)}</p>`;
  };
  const block = entry => {
    if (entry.kind === "latex") {
      return `<p class="formula">${math(entry.value)}</p>`;
    }
    if (entry.kind === "image") {
      const src = image(entry.value);
      if (!src || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(src)) throw new Error("Export image unavailable");
      return `<img alt="题目插图" src="${src}">`;
    }
    return `<p>${escape(entry.value)}</p>`;
  };
  const questions = input.items.map((item, index) => `<section><h2>第 ${index + 1} 题</h2>${
    item.blocks.map(block).join("")
  }${input.layout === "FOLLOW_QUESTION" ? answer(item) : ""}</section>`).join("");
  const appendix = input.layout === "AT_END" && references.size
    ? `<section class="appendix"><h2>参考答案</h2>${input.items.map(answer).join("")}</section>` : "";
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${escape(input.title)}</title><style>
@page { size: A4 portrait; margin: 16mm; }
body { font: 11pt "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; color: #000; overflow-wrap: anywhere; }
h2 { break-after: avoid; } p { white-space: pre-wrap; orphans: 2; widows: 2; }
img { max-width: 100%; max-height: 210mm; display: block; break-inside: avoid; }
.formula { break-inside: avoid; } .appendix { break-before: page; }
</style><h1>${escape(input.title)}</h1>${questions}${appendix}</html>`;
}

/** Low-level A4 renderer. Callers must supply complete, escaped HTML. */
export async function renderHtmlPdf(html, { browser, tempRoot }) {
  const work = await mkdtemp(join(tempRoot, "w5-pdf-"));
  try {
    const input = join(work, "input.html");
    const pdf = join(work, "export.pdf");
    await writeFile(input, html);
    await run(browser, ["--headless", "--disable-gpu", "--disable-background-networking",
      "--no-first-run", "--no-pdf-header-footer", `--user-data-dir=${join(work, "profile")}`,
      `--print-to-pdf=${pdf}`, pathToFileURL(input).href], { timeout: 25000, windowsHide: true });
    if ((await stat(pdf)).size > 20 * 1024 * 1024) throw new Error("PDF exceeds candidate size limit");
    const bytes = await readFile(pdf);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("Missing PDF signature");
    return bytes;
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function renderPdf(input, { browser, tempRoot, latex, image }) {
  return renderHtmlPdf(exportHtml(input, { latex, image }), { browser, tempRoot });
}
