// API V1.1 §4.1. Inputs come from request validation and server-side file inspection.
// Account and operation ID identify the receipt separately from its request hash.
import { createHash } from "node:crypto";

function hashTuple(tuple: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(tuple), "utf8").digest("hex");
}

export function uploadFingerprint(sha256Hex: string, byteSize: number, detectedMediaType: string): string {
  return hashTuple([1, "UPLOAD_ATTACHMENT", sha256Hex, byteSize, detectedMediaType]);
}

export function intakeFingerprint(orderedAttachmentIds: readonly string[]): string {
  return hashTuple([1, "CREATE_INTAKE", orderedAttachmentIds]);
}

export function retryFingerprint(jobId: string, inputVersion: number, expectedStateVersion: number): string {
  return hashTuple([1, "RETRY_INTAKE", jobId, inputVersion, expectedStateVersion]);
}
