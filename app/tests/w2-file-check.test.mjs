import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkPages } from '../src/lib/w2/file-check.mjs';
test('verify original bytes and reject corrupt metadata',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'w2-check-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'page.png');
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  await writeFile(file,bytes);
  const page={openStream:()=>createReadStream(file,{highWaterMark:3}),mediaType:'image/png',byteSize:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  assert.equal((await checkPages([page])).byteSize,bytes.length);
  for(const change of [{mediaType:'image/jpeg'},{byteSize:1},{sha256:'invalid'}])
    await assert.rejects(checkPages([{...page,...change}]),/FILE_INTEGRITY_FAILED/);
});
