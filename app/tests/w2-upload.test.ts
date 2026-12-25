import assert from "node:assert/strict";
import test from "node:test";
import { intakeFingerprint, retryFingerprint, uploadFingerprint } from "../src/lib/w2/operation-fingerprint";
import { UploadBudget } from "../src/lib/w2/upload-budget";

const B = BigInt;
const fileDigest = "f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d";

test("canonical hashes match independent UTF-8 SHA-256 vectors for all three writes", () => {
  assert.equal(uploadFingerprint(fileDigest, 7, "image/webp"), "b9be034aea02fa03285127fa937a52dab002ce08fd3b9ae809863ce7cac14d8d");
  assert.equal(intakeFingerprint(["page-A", "page_B"]), "331528f54e6a5e2af8b9ebea44c823b663ba4fa51af27c7c885cabb334947152");
  assert.equal(retryFingerprint("job-a", 1, 3), "a1d41b3c8568b717743edf1eccb9bf065522cba2e8c09d4c1e727cc159fab81e");
});

test("fingerprints distinguish payload changes and retain order", () => {
  const upload = uploadFingerprint(fileDigest, 7, "image/webp");
  assert.notEqual(upload, uploadFingerprint("0".repeat(64), 7, "image/webp"));
  assert.notEqual(upload, uploadFingerprint(fileDigest, 8, "image/webp"));
  assert.notEqual(upload, uploadFingerprint(fileDigest, 7, "image/png"));
  assert.notEqual(intakeFingerprint(["a", "b"]), intakeFingerprint(["b", "a"]));
  assert.notEqual(retryFingerprint("job-a", 1, 3), retryFingerprint("job-a", 1, 4));
});

const limits = {
  perAccountSlots: 1, totalSlots: 2, privateLimitBytes: B(100),
  minimumFreeBytes: B(10), minimumFreePercent: 15, databaseReserveBytes: B(5),
};
const volume = { privateBytes: B(55), availableBytes: B(100), volumeBytes: B(200) };

test("active promises consume private budget, written bytes count once, slot release is idempotent", () => {
  const budget = new UploadBudget(limits);
  const disk = { ...volume };
  const sample = () => disk;
  const a = budget.acquire("a", B(30), sample);
  assert.ok(a.ok);
  assert.deepEqual(budget.acquire("a", B(1), sample), { ok: false, code: "RATE_LIMITED" });
  assert.deepEqual(budget.acquire("b", B(16), sample), { ok: false, code: "UPLOAD_CAPACITY_REACHED" });
  disk.privateBytes += B(20);
  disk.availableBytes -= B(20);
  a.written(B(20));
  const b = budget.acquire("b", B(15), sample);
  assert.ok(b.ok);
  assert.deepEqual(budget.acquire("c", B(0), sample), { ok: false, code: "RATE_LIMITED" });
  assert.throws(() => a.written(B(11)), RangeError);
  b.release();
  b.release();
  assert.ok(a.canWrite(B(10)));
  assert.equal(a.canWrite(B(11)), false);
  disk.availableBytes = B(35); // thresholds must still hold while streaming
  assert.equal(a.canWrite(B(0)), false);
  a.release();
  assert.equal(a.canWrite(B(0)), false);
});

test("absolute and percentage low-water floors include DB reserve and fail closed on invalid samples", () => {
  const budget = new UploadBudget({ ...limits, minimumFreeBytes: B(40) });
  const acquire = (free: number, volumeBytes: number) =>
    budget.acquire("a", B(5), () => ({ privateBytes: B(5), availableBytes: B(free), volumeBytes: B(volumeBytes) }));
  assert.equal(acquire(49, 200).ok, false); // after reservations 39 < 40
  assert.equal(acquire(69, 400).ok, false); // 59 < 15% of 400
  assert.equal(acquire(501, 400).ok, false);
  assert.equal(acquire(70, 400).ok, true); // both floors satisfied exactly
});

test("hash-only replay bypasses attachment space admission and takes a slot", () => {
  const budget = new UploadBudget(limits);
  const replay = budget.acquire("a", B(0), () => { throw Error("read-only path sampled disk"); });
  assert.ok(replay.ok);
  assert.deepEqual(budget.acquire("a", B(0), () => volume), { ok: false, code: "RATE_LIMITED" });
  replay.release();
  assert.throws(() => budget.acquire("a", B(1), () => { throw Error("statfs failed"); }), /statfs failed/);
  assert.ok(budget.acquire("a", B(1), () => volume).ok);
});
