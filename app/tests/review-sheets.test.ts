import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  canonicalJson, compileReviewSheet, parseReviewSheetRequest, ReviewSheetFailure,
  type ReviewSheetSource, type ReviewSheetSelection,
} from "../src/lib/review-sheets/core";
import { renderReviewSheetHtml } from "../src/lib/review-sheets/html";

function source(): ReviewSheetSource {
  return {
    subjectId: "subject-canonical", catalogVersionId: "catalog-v2", catalogVersion: 2,
    nodes: [
      { id: "root", parentId: null, siblingOrder: 0, title: "函数极限", definition: "当自变量趋近时，函数值趋近确定常数。", formula: "$\\lim\\limits_{x\\to a}f(x)=A$" },
      { id: "child-b", parentId: "root", siblingOrder: 2, title: "极限四则运算", definition: "收敛数列可做四则运算。", formula: "" },
      { id: "child-a", parentId: "root", siblingOrder: 1, title: "左右极限", definition: "左右极限各自存在且相等。", formula: "f(x^-)=f(x^+)" },
      { id: "grandchild-z", parentId: "child-a", siblingOrder: 0, title: "单侧", definition: "从一侧趋近。", formula: "" },
      { id: "empty", parentId: null, siblingOrder: 20, title: "空节点", definition: "", formula: "" },
      { id: "only-definition", parentId: null, siblingOrder: 30, title: "仅有定义", definition: "这是唯一的已发布正文。", formula: "" },
    ],
    understandings: [
      { id: "u-root", nodeId: "root", revision: 3, body: "先看趋近方向，再看值。", createdAt: "2026-02-01T00:00:00.000Z" },
      { id: "u-child-a", nodeId: "child-a", revision: 1, body: "分别算两侧。", createdAt: "2026-02-02T00:00:00.000Z" },
    ],
    notes: [
      { id: "note-shared", revision: 4, title: "共享笔记", body: "一条笔记可以关联多个知识点。", createdAt: "2026-01-02T00:00:00.000Z", linkedNodeIds: ["child-b", "root", "child-a", "outside-published"] },
      { id: "note-root", revision: 1, title: null, body: "只关联根节点。", createdAt: "2026-01-01T00:00:00.000Z", linkedNodeIds: ["root"] },
    ],
    mistakes: [
      { id: "mistake-one", revision: 2, title: "左极限题", content: "计算左极限。", userNote: "忽略了定义域。", createdAt: "2026-01-03T00:00:00.000Z", linkedNodeIds: ["child-b", "root"], answer: { originalAnswer: "1", explanation: "先化简再求值。" } },
      { id: "mistake-two", revision: 1, title: "四则运算题", content: "计算两个收敛数列的商。", userNote: null, createdAt: "2026-01-04T00:00:00.000Z", linkedNodeIds: ["child-b", "root"] },
    ],
  };
}

const allTypes = ["ANSWERS_AND_EXPLANATIONS", "MISTAKES", "MISTAKE_REASONS", "NOTES", "PERSONAL_UNDERSTANDINGS", "FORMULAS", "DEFINITIONS"];
const selection = (extra: Record<string, unknown> = {}) => {
  const contentTypes = (extra.contentTypes ?? allTypes) as string[];
  const assets = extra.assets ?? {
    ...(contentTypes.includes("NOTES") ? { noteIds: ["note-root", "note-shared"] } : {}),
    ...(contentTypes.includes("MISTAKES") ? { mistakeIds: ["mistake-one", "mistake-two"] } : {}),
  };
  return parseReviewSheetRequest({
    title: "  期末  复习单 ", subjectId: "subject-canonical", nodeIds: ["child-b", "root", "child-a"], contentTypes: allTypes, ...extra, assets,
  }, "preview");
};
const failure = (code: string, status: number) => (error: unknown) => {
  assert.ok(error instanceof ReviewSheetFailure);
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  return true;
};

test("image-only notes preserve image order and bind images to the preview digest", () => {
  const fixture = source();
  const note = fixture.notes[0];
  note.body = "";
  note.images = ["first", "second"].map(attachmentId => ({ attachmentId, sha256: attachmentId, mimeType: "image/png" }));
  const selected = selection({ contentTypes: ["NOTES"], assets: { noteIds: [note.id] } });
  const preview = compileReviewSheet(fixture, selected);
  const block = preview.sections.flatMap(section => section.blocks).find(item => item.assetId === note.id);
  assert.deepEqual(block?.images?.map(image => image.attachmentId), ["first", "second"]);
  assert.throws(() => renderReviewSheetHtml(preview), /Verified print image/);
  const images = new Map([["first", "data:image/png;base64,AAAA"], ["second", "data:image/png;base64,BBBB"]]);
  assert.match(renderReviewSheetHtml(preview, images), /AAAA[\s\S]*BBBB/);
  assert.match(renderReviewSheetHtml(preview, images), /img-src data:/);
  note.images.reverse();
  assert.notEqual(compileReviewSheet(fixture, selected).sourceDigest, preview.sourceDigest);
});

test("approved mistake figures are printed without answers and affect the digest", () => {
  const fixture = source();
  const selected = selection({ contentTypes: ["MISTAKES"], assets: { mistakeIds: ["mistake-one"] } });
  const without = compileReviewSheet(fixture, selected);
  fixture.mistakes[0].images = [{ attachmentId: "approved", sha256: "fixture", mimeType: "image/png" }];
  const preview = compileReviewSheet(fixture, selected);
  assert.notEqual(preview.sourceDigest, without.sourceDigest);
  const html = renderReviewSheetHtml(preview, new Map([["approved", "data:image/png;base64,AAAA"]]));
  assert.match(html, /计算左极限。[\s\S]*data:image\/png;base64,AAAA/);
  assert.doesNotMatch(html, /先化简再求值。/);
});

test("structured mistakes render ordered prompts and formulas without raw answers or private metadata", () => {
  const fixture = source();
  fixture.mistakes[0].content = JSON.stringify({
    units: [
      { prompt: "第一小题", latex: "x^2", answer: "PRIVATE_UNIT_ANSWER" },
      { prompt: "第二小题", latex: "\\frac{1}{x}", reasoning: "PRIVATE_REASONING" },
    ],
    originalAttachmentId: "PRIVATE_ATTACHMENT",
  });
  const preview = compileReviewSheet(fixture, selection({ contentTypes: ["MISTAKES"] }));
  const html = renderReviewSheetHtml(preview);
  assert.match(html, /第一小题[\s\S]*第二小题/);
  assert.match(html, /katex/);
  assert.doesNotMatch(JSON.stringify(preview) + html, /PRIVATE_/);
});

test("ambiguous structured mistakes reject the whole export", () => {
  for (const unit of [
    { prompt: { text: "stem", answer: "private" }, latex: "x" },
    { prompt: "stem", latex: ["x"] },
    { prompt: "stem", nested: { attachmentId: "private" } },
  ]) {
    const fixture = source();
    fixture.mistakes[0].content = JSON.stringify({ units: [{ prompt: "valid first unit" }, unit] });
    assert.throws(() => compileReviewSheet(fixture, selection({ contentTypes: ["MISTAKES"] })),
      failure("REVIEW_SHEET_SELECTION_INVALID", 422));
  }
});

test("approved answers without explanations disclose the gap only in answer layouts", () => {
  const fixture = source();
  fixture.mistakes[0].answer = { originalAnswer: "1", explanation: "" };
  for (const answerPlacement of ["AFTER_EACH_QUESTION", "AT_END"]) {
    const preview = compileReviewSheet(fixture, selection({ answerPlacement }));
    assert.ok(preview.warnings.some(warning => warning.assetId === "mistake-one" && warning.message.includes("暂无已确认解析")));
    assert.match(renderReviewSheetHtml(preview), /暂无已确认解析/);
  }
  const preview = compileReviewSheet(fixture, selection({ contentTypes: ["MISTAKES"] }));
  assert.doesNotMatch(renderReviewSheetHtml(preview), /暂无已确认解析/);
});

test("review sheet request is strict, normalized and rejects owner, unknown and malformed fields", () => {
  const parsed = selection();
  assert.equal(parsed.title, "期末 复习单");
  assert.deepEqual(parsed.contentTypes, ["DEFINITIONS", "FORMULAS", "PERSONAL_UNDERSTANDINGS", "NOTES", "MISTAKES", "MISTAKE_REASONS", "ANSWERS_AND_EXPLANATIONS"]);
  assert.equal(parsed.answerPlacement, "AFTER_EACH_QUESTION");
  assert.equal(parsed.handwritingSpace, false);
  assert.equal(parsed.sourceDigest, undefined);
  const invalid = [
    { ...parsed, ownerUserId: "another-user" }, { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], sourceDigest: "a".repeat(64) },
    { subjectId: "subject-canonical", nodeIds: ["root", "root"], contentTypes: ["DEFINITIONS"] },
    { subjectId: "subject-canonical", nodeIds: ["../secret"], contentTypes: ["DEFINITIONS"] },
    { subjectId: "subject-canonical", nodeIds: Array.from({ length: 33 }, (_, i) => `n${i}`), contentTypes: ["DEFINITIONS"] },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS", "DEFINITIONS"] },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], extra: true },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], title: "x".repeat(181) },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], handwritingSpace: "yes" },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["NOTES"], assets: { noteIds: ["note-root"], other: [] } },
    null, [], "root",
  ];
  for (const input of invalid) assert.throws(() => parseReviewSheetRequest(input, "preview"), failure("INVALID_REQUEST", 400));
});

test("review sheet request enforces semantic combinations and PDF digest format", () => {
  for (const input of [
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], assets: { noteIds: ["note-root"] } },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], assets: { mistakeIds: ["mistake-one"] } },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["MISTAKE_REASONS"] },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["ANSWERS_AND_EXPLANATIONS"] },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], answerPlacement: "AT_END" },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"], handwritingSpace: true },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["NOTES"] },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["NOTES"], assets: { noteIds: [] } },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["MISTAKES", "MISTAKE_REASONS"] },
    { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["MISTAKES"], assets: { mistakeIds: [] } },
  ]) assert.throws(() => parseReviewSheetRequest(input, "preview"), failure("REVIEW_SHEET_SELECTION_INVALID", 422));
  const base = { subjectId: "subject-canonical", nodeIds: ["root"], contentTypes: ["DEFINITIONS"] };
  assert.throws(() => parseReviewSheetRequest(base, "pdf"), failure("INVALID_REQUEST", 400));
  assert.throws(() => parseReviewSheetRequest({ ...base, sourceDigest: "A".repeat(64) }, "pdf"), failure("INVALID_REQUEST", 400));
  const pdf = parseReviewSheetRequest({ ...base, sourceDigest: "a".repeat(64) }, "pdf");
  assert.equal(pdf.sourceDigest, "a".repeat(64));
});

test("review sheet compiles canonical DFS order, deduplicates assets and pins current revisions and answers", () => {
  const input = source();
  const preview = compileReviewSheet(input, selection());
  assert.equal(preview.title, "期末 复习单");
  assert.equal(preview.subjectId, "subject-canonical");
  assert.equal(preview.catalogVersionId, "catalog-v2");
  assert.equal(preview.catalogVersion, 2);
  assert.deepEqual(preview.sections.map(section => section.nodeId), ["root", "child-a", "child-b"]);
  assert.deepEqual(preview.sections[0].blocks.map(block => block.id), ["definition:root", "formula:root", "understanding:u-root", "note:note-root", "note:note-shared", "mistake:mistake-one", "mistake:mistake-two"]);
  assert.deepEqual(preview.sections[1].blocks.map(block => block.id), ["definition:child-a", "formula:child-a", "understanding:u-child-a"]);
  assert.deepEqual(preview.sections[2].blocks.map(block => block.id), ["definition:child-b"]);
  assert.equal(preview.sections[0].blocks.filter(block => block.assetId === "note-shared").length, 1);
  assert.equal(preview.sections[0].blocks.filter(block => block.assetId === "note-shared")[0].nodeId, "root");
  assert.deepEqual(preview.sections[0].blocks.find(block => block.assetId === "note-shared")!.linkedNodeIds, ["root", "child-a", "child-b"]);
  const firstMistake = preview.sections[0].blocks.find(block => block.assetId === "mistake-one")!;
  assert.equal(firstMistake.revision, 2);
  assert.equal(firstMistake.questionNumber, 1);
  assert.equal(firstMistake.personalReason, "忽略了定义域。");
  assert.deepEqual(firstMistake.answer, { originalAnswer: "1", explanation: "先化简再求值。" });
  assert.equal(preview.answerAppendix.length, 0);
  assert.ok(preview.warnings.some(warning => warning.code === "MISSING_MISTAKE_REASON" && warning.assetId === "mistake-two"));
  assert.ok(preview.warnings.some(warning => warning.code === "MISSING_ANSWER_OR_EXPLANATION" && warning.assetId === "mistake-two"));
  assert.ok(preview.warnings.some(warning => warning.code === "NO_PERSONAL_UNDERSTANDING" && warning.nodeId === "child-b"));
  const hash = createHash("sha256").update(canonicalJson(preview as unknown as Record<string, unknown>)).digest("hex");
  assert.notEqual(hash, preview.sourceDigest, "sourceDigest excludes itself and is not a content checksum of the response envelope");
});

test("review sheet digest is stable across property/order noise and changes with canonical content", () => {
  const first = compileReviewSheet(source(), selection());
  const reordered: ReviewSheetSource = {
    ...source(), notes: [...source().notes].reverse(), mistakes: [...source().mistakes].reverse(), understandings: [...source().understandings].reverse(),
  };
  const again = parseReviewSheetRequest({
    contentTypes: [...allTypes].reverse(), nodeIds: ["child-b", "root", "child-a"], subjectId: "subject-canonical", title: "  期末  复习单 ",
    assets: { noteIds: ["note-root", "note-shared"], mistakeIds: ["mistake-one", "mistake-two"] },
  }, "preview");
  const second = compileReviewSheet(reordered, again);
  assert.equal(second.sourceDigest, first.sourceDigest);
  const changed = source();
  changed.notes[0].revision += 1;
  assert.notEqual(compileReviewSheet(changed, again).sourceDigest, first.sourceDigest);
  const atEnd = compileReviewSheet(source(), selection({ answerPlacement: "AT_END" }));
  assert.notEqual(atEnd.sourceDigest, first.sourceDigest);
  assert.equal(atEnd.sections[0].blocks.find(block => block.assetId === "mistake-one")!.answer, undefined);
  assert.deepEqual(atEnd.answerAppendix, [{ questionNumber: 1, assetId: "mistake-one", nodeId: "root", originalAnswer: "1", explanation: "先化简再求值。" }]);
});

test("review sheet explicit asset filters only accept owned active selects linked to a selected node", () => {
  const preview = compileReviewSheet(source(), selection({ nodeIds: ["child-b"], contentTypes: ["NOTES", "MISTAKES", "MISTAKE_REASONS", "ANSWERS_AND_EXPLANATIONS"], assets: { noteIds: ["note-shared"], mistakeIds: ["mistake-one"] } }));
  assert.deepEqual(preview.sections.map(section => section.nodeId), ["child-b"]);
  assert.deepEqual(preview.sections[0].blocks.map(block => block.id), ["note:note-shared", "mistake:mistake-one"]);
  assert.equal(preview.sections[0].blocks[0].nodeId, "child-b");
  assert.equal(preview.sections[0].blocks[1].nodeId, "child-b");
  assert.equal(preview.sections[0].blocks[1].personalReason, "忽略了定义域。");
  assert.throws(() => compileReviewSheet(source(), selection({ nodeIds: ["child-a"], contentTypes: ["NOTES"], assets: { noteIds: ["note-root"] } })), failure("REVIEW_SHEET_SELECTION_INVALID", 422));
  assert.throws(() => compileReviewSheet(source(), selection({ nodeIds: ["child-a"], contentTypes: ["NOTES"], assets: { noteIds: ["another-account-note"] } })), failure("RESOURCE_NOT_FOUND", 404));
  assert.throws(() => compileReviewSheet(source(), selection({ nodeIds: ["missing-node"], contentTypes: ["DEFINITIONS"] })), failure("RESOURCE_NOT_FOUND", 404));
});

test("review sheet handles empty selections, missing published content and oversized answer payloads", () => {
  const parsed = selection({ nodeIds: ["empty"], contentTypes: ["DEFINITIONS"] });
  assert.throws(() => compileReviewSheet(source(), parsed), failure("REVIEW_SHEET_EMPTY", 422));
  assert.throws(() => compileReviewSheet(source(), selection({ nodeIds: ["empty"], contentTypes: ["DEFINITIONS", "FORMULAS", "PERSONAL_UNDERSTANDINGS"] })), failure("REVIEW_SHEET_EMPTY", 422));
  const missing = compileReviewSheet(source(), selection({ nodeIds: ["only-definition"], contentTypes: ["DEFINITIONS", "FORMULAS", "PERSONAL_UNDERSTANDINGS"] }));
  assert.deepEqual(missing.sections[0].blocks.map(block => block.id), ["definition:only-definition"]);
  assert.deepEqual(new Set(missing.warnings.map(warning => warning.code)), new Set(["NO_PUBLISHED_FORMULA", "NO_PERSONAL_UNDERSTANDING"]));
  const mixed = compileReviewSheet(source(), selection({ nodeIds: ["root", "empty"], contentTypes: ["NOTES", "MISTAKES"] }));
  assert.ok(mixed.warnings.some(warning => warning.code === "NO_LINKED_NOTES" && warning.nodeId === "empty"));
  assert.ok(mixed.warnings.some(warning => warning.code === "NO_LINKED_MISTAKES" && warning.nodeId === "empty"));
  const huge = source();
  huge.mistakes[0].answer = { originalAnswer: "a".repeat(120_000), explanation: "b".repeat(120_001) };
  assert.throws(() => compileReviewSheet(huge, selection()), failure("REVIEW_SHEET_TOO_LARGE", 422));
  huge.mistakes[0].answer = { originalAnswer: "a".repeat(100_000), explanation: "b".repeat(100_000) };
  assert.doesNotThrow(() => compileReviewSheet(huge, selection()));
});

test("review sheet HTML escapes authored content, confines math and renders placement and space", () => {
  const input = source();
  input.nodes[0].title = `<img src=x onerror=alert(1)> & "title"`;
  input.nodes[0].definition = `正文 <script>globalThis.pwned=true</script> **重点** $x^2$`;
  input.nodes[0].formula = `\\href{javascript:alert(1)}{x}`;
  input.mistakes[0].answer = { originalAnswer: `<b>1</b>`, explanation: `**先化简** <iframe srcdoc="x">` };
  const preview = compileReviewSheet(input, selection({ handwritingSpace: true }));
  const html = renderReviewSheetHtml(preview);
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("Content-Security-Policy"));
  assert.ok(html.includes("default-src 'none'; style-src 'unsafe-inline'"));
  assert.equal((html.match(/<script/gi) ?? []).length, 0);
  assert.equal((html.match(/<iframe/gi) ?? []).length, 0);
  assert.equal((html.match(/<img\b/gi) ?? []).length, 0);
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;title&quot;"));
  assert.ok(html.includes("&lt;script&gt;globalThis.pwned=true&lt;/script&gt; <strong>重点</strong>"));
  assert.ok(html.includes("<math") || html.includes("class=\"katex\""), "valid math should render through KaTeX");
  assert.ok(html.includes("&lt;b&gt;1&lt;/b&gt;"));
  assert.ok(html.includes("<strong>先化简</strong>"));
  assert.ok(html.includes("class=\"working-space\""));
  assert.ok(html.includes("class=\"answer\""));
  assert.ok(html.includes("class=\"reason\""));
  assert.equal(html.includes("class=\"appendix\""), false);
  const atEnd = renderReviewSheetHtml(compileReviewSheet(source(), selection({ answerPlacement: "AT_END" })));
  assert.ok(atEnd.includes("class=\"appendix\""));
  assert.ok(atEnd.includes("参考答案与解析"));
  assert.ok(atEnd.includes("答案：</strong><div><p>1</p></div>") || atEnd.includes("第 1 题"));
  // Input strings are never trusted as markup, even if an error path falls back from KaTeX.
  const direct: ReviewSheetSelection = selection();
  const directPreview = compileReviewSheet(input, direct);
  const directHtml = renderReviewSheetHtml(directPreview);
  assert.equal((directHtml.match(/href="javascript:/i) ?? []).length, 0);
});
