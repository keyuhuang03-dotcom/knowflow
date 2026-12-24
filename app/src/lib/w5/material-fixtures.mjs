import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { digest } from "./material-domain.mjs";

const exported = JSON.parse(readFileSync(resolve(process.cwd(), "src/lib/w5/export-fixture.json"), "utf8"));
const basePng = Buffer.from(exported.images["synthetic-diagram"].base64, "base64");
const EXTRA = "w5-b-t01-t02-synthetic-only:";
const raw = {
  ready: Buffer.concat([basePng, Buffer.from(EXTRA + "ready")]),
  partial: Buffer.concat([basePng, Buffer.from(EXTRA + "partial")]),
  retryOnce: Buffer.concat([basePng, Buffer.from(EXTRA + "retry-once")]),
  fail: Buffer.concat([basePng, Buffer.from(EXTRA + "always-fail")]),
};

/** Deterministic, self-authored fixtures. These bytes are synthetic and never contain learner data. */
export function syntheticMaterialImage(variant) {
  if (!Object.hasOwn(raw, variant)) throw new Error("Unknown synthetic material image");
  const bytes = raw[variant];
  return { variant, fileName: `w5-${variant}.png`, mimeType: "image/png", bytes, byteSize: bytes.length,
    sha256: digest(bytes), contentBase64: bytes.toString("base64") };
}

const completeQuestion = {
  sourceKey: "replay:algebra:1",
  content: {
    stem: [{ kind: "text", value: "已知一次函数 f(x)=2x+1，求 f(3) 的值。" }],
    options: [{ label: "A", text: "5" }, { label: "B", text: "6" }, { label: "C", text: "7" }, { label: "D", text: "8" }],
    answer: { status: "PRESENT", text: "C" },
    analysis: "f(3)=2×3+1=7，故选 C。",
    figures: [],
  },
};
const missingRequired = {
  sourceKey: "replay:geometry:2",
  content: {
    stem: [{ kind: "text", value: "如图，在直角三角形 ABC 中，∠C=90°，AC=3，BC=4，求斜边 AB 的长。" }],
    options: [{ label: "A", text: "3" }, { label: "B", text: "4" }, { label: "C", text: "5" }, { label: "D", text: "7" }],
    answer: { status: "PRESENT", text: "C" },
    analysis: "由勾股定理，AB²=3²+4²=25，所以 AB=5。",
    figures: [{ id: "fig-hypotenuse", role: "REQUIRED", attachmentId: null, caption: "直角边为 3 和 4 的三角形示意图" }],
  },
};
const missingOptionalAndAnswer = {
  sourceKey: "replay:arithmetic:3",
  content: {
    stem: [{ kind: "text", value: "计算 √16 的值，并说明依据。" }],
    options: [],
    answer: { status: "MISSING", text: "" },
    analysis: "",
    figures: [{ id: "fig-optional", role: "OPTIONAL", attachmentId: null, caption: "可选示意图" }],
  },
};

const archive = { archiveId: "w5-synthetic-math", archiveVersion: "2026-12-23.v1" };
const byDigest = new Map([
  [syntheticMaterialImage("ready").sha256, () => ({ ...archive, outcome: "READY", questions: [completeQuestion], omittedCount: 0 })],
  [syntheticMaterialImage("partial").sha256, () => ({ ...archive, outcome: "PARTIAL", questions: [completeQuestion, missingRequired, missingOptionalAndAnswer], omittedCount: 1 })],
  [syntheticMaterialImage("retryOnce").sha256, () => ({ ...archive, outcome: "READY", questions: [completeQuestion], omittedCount: 0 })],
  [syntheticMaterialImage("fail").sha256, () => { throw Object.assign(new Error("Synthetic archive timeout"), { code: "ARCHIVE_TIMEOUT" }); }],
]);

/**
 * Explicit archive-replay adapter. It has no network or AI client. Only the four fixture digests are known;
 * every other digest fails closed as ARCHIVE_REPLAY_UNAVAILABLE.
 */
export function createArchiveReplayExtractor({ retryOnceDigest = syntheticMaterialImage("retryOnce").sha256 } = {}) {
  const failedOnce = new Set();
  return {
    async extract({ attachment }) {
      const actual = digest(attachment.bytes);
      if (actual !== attachment.sha256) throw Object.assign(new Error("Stored image integrity check failed"), { code: "EXTRACTION_FAILED" });
      const found = byDigest.get(actual);
      if (!found) throw Object.assign(new Error("No synthetic archive replay for this source"), { code: "ARCHIVE_REPLAY_UNAVAILABLE" });
      if (actual === retryOnceDigest && !failedOnce.has(actual)) {
        failedOnce.add(actual);
        throw Object.assign(new Error("Synthetic first-attempt timeout"), { code: "ARCHIVE_TIMEOUT" });
      }
      return structuredClone(found());
    },
  };
}
