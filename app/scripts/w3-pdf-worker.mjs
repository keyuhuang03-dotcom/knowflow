import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pdfStore, runPdfJob } from '../src/lib/w3/pdf-product.mjs';

const { W3_PDF_PRIVATE_ROOT: root, W3_PDF_PYTHON: python, W3_PDF_EXTRACTOR: extractor,
  W3_PDF_OCR_EVIDENCE: ocrEvidence, W3_PDF_NATIVE_EXTRACTOR: nativeExtractor,
  W3_PDF_OCR_ADAPTER: ocrAdapter, W3_PDF_LOCAL_OCR_EXTRACTOR: localOcrExtractor } = process.env;
if (![root, python, extractor].every(value => value && isAbsolute(value))) {
  throw new Error('Configure absolute PDF storage, Python and extractor paths');
}
if (nativeExtractor && (!isAbsolute(nativeExtractor) || nativeExtractor === extractor)) {
  throw new Error('Configure a distinct absolute native extractor path');
}
if (ocrAdapter && (!isAbsolute(ocrAdapter) || ocrAdapter === extractor || ocrAdapter === nativeExtractor)) {
  throw new Error('Configure a distinct absolute OCR adapter path');
}
if (localOcrExtractor && (!isAbsolute(localOcrExtractor) || !ocrAdapter ||
    [extractor, nativeExtractor, ocrAdapter].includes(localOcrExtractor))) {
  throw new Error('Configure a distinct absolute local OCR extractor and adapter path');
}
const db = pdfStore(root);
let stopping = false;
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { stopping = true; });
console.log('W3 PDF worker ready');
try {
  while (!stopping) {
    if (!await runPdfJob(db,root,python,extractor,ocrEvidence,120000,nativeExtractor,ocrAdapter,localOcrExtractor)) await delay(250);
  }
} finally {
  db.close();
}
