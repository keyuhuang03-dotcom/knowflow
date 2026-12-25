import { createHash } from 'node:crypto';

// Call after validating request values. Page order is part of the fingerprint.
function fingerprint(parts) {
  return createHash('sha256').update(JSON.stringify([1, ...parts])).digest('hex');
}
export const uploadFingerprint = (digest, size, mediaType) =>
  fingerprint(['UPLOAD_ATTACHMENT', digest, size, mediaType]);
export const batchFingerprint = ids => fingerprint(['CREATE_INTAKE', ids]);
export const retryFingerprint = (jobId, inputVersion, stateVersion) =>
  fingerprint(['RETRY_INTAKE', jobId, inputVersion, stateVersion]);
