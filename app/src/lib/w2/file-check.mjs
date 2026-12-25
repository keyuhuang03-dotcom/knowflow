import { createHash } from 'node:crypto';

// The caller supplies streams opened from authorized READY private objects.
export async function checkPages(pages) {
  if (!pages.length || pages.length > 6) throw Error('CHECK_FAILED');
  let total = 0;
  for (const page of pages) {
    const digest = createHash('sha256');
    let bytes = 0;
    let header = Buffer.alloc(0);
    for await (const chunk of page.openStream()) {
      bytes += chunk.length;
      if (bytes > page.byteSize) throw Error('FILE_INTEGRITY_FAILED');
      header = Buffer.concat([header, chunk.subarray(0, 12-header.length)]);
      digest.update(chunk);
    }
    const media = header.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) ? 'image/png'
      : header.subarray(0,3).equals(Buffer.from('ffd8ff','hex')) ? 'image/jpeg'
      : header.toString('ascii',0,4)==='RIFF' && header.toString('ascii',8,12)==='WEBP' ? 'image/webp' : null;
    if (!media || media !== page.mediaType || bytes !== page.byteSize || digest.digest('hex') !== page.sha256)
      throw Error('FILE_INTEGRITY_FAILED');
    total += bytes;
  }
  return {schemaVersion:1,inputVersion:1,mode:'FILE_CHECK',verifiedPages:pages.length,byteSize:total};
}
