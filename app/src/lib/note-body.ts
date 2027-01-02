/** Recognize image directives without rendering untrusted Markdown or HTML. */
export function hasInlineNoteImage(body: string) {
  return /!\[[^\]]*\]\s*(?:\(|\[)|!\[[^\]]+\]|<\s*\/?\s*(?:img|picture|svg)\b/i.test(body);
}
