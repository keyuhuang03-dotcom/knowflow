import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { uploadFingerprint, batchFingerprint, retryFingerprint } from '../src/lib/w2/fingerprint.mjs';
const hash = s => createHash('sha256').update(s).digest('hex');
test('candidate fingerprint vectors', () => {
  const digest = 'a'.repeat(64);
  assert.equal(uploadFingerprint(digest, 9, 'image/png'), hash('[1,"UPLOAD_ATTACHMENT","'+digest+'",9,"image/png"]'));
  assert.equal(batchFingerprint(['p1','p2']),hash('[1,"CREATE_INTAKE",["p1","p2"]]'));
  assert.notEqual(batchFingerprint(['p1','p2']),batchFingerprint(['p2','p1']));
  assert.equal(retryFingerprint('j',1,3),hash('[1,"RETRY_INTAKE","j",1,3]'));
});
