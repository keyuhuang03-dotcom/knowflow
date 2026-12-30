/** The Android editor stores each problem as an object containing ordered units.
 * Project only explicit stem fields. Unrecognized JSON cannot become printable text.
 */
const privateFields = new Set([
  "answer", "reasoning", "analysis", "explanation", "userWork", "userNote",
  "attachmentId", "attachmentIds", "originalAttachmentId",
]);

export function projectMistakeStem(content: string): string {
  const text = content.trim();
  if (/^(?:"\s*[\[{]|```(?:json\s|\s*[\[{]))/i.test(text)) return "";
  if (!/^[\[{]/.test(text)) return content;
  let decoded: unknown;
  try { decoded = JSON.parse(text); }
  catch {
    // Preserve ordinary bracketed mathematical text, but reject broken editor JSON.
    if (/^\s*\{\s*"/.test(text) || /^\s*\[\s*\{/.test(text)) return "";
    return content;
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return "";
  if (Object.keys(decoded).some((key) => key !== "units" && !privateFields.has(key))) return "";
  const { units } = decoded as { units?: unknown };
  if (!Array.isArray(units) || !units.length || units.length > 100) return "";
  const stems: string[] = [];
  for (const raw of units) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
    if (Object.keys(raw).some((key) => key !== "prompt" && key !== "latex" && !privateFields.has(key))) return "";
    const { prompt, latex } = raw as { prompt?: unknown; latex?: unknown };
    if ((Object.hasOwn(raw, "prompt") && typeof prompt !== "string") ||
        (Object.hasOwn(raw, "latex") && typeof latex !== "string")) return "";
    const prose = typeof prompt === "string" ? prompt.trim() : "";
    const formula = typeof latex === "string" ? latex.trim() : "";
    if (!prose && !formula) return "";
    const math = formula && !/^(?:\$|\\\(|\\\[)/.test(formula) ? `$${formula}$` : formula;
    stems.push([prose, math].filter(Boolean).join("\n"));
  }
  return stems.join("\n\n");
}
