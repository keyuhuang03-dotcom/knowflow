import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { digest, transaction } from '../w2/intake-store.mjs';
import { openCandidateDatabase, ensureCandidateUser, insertCandidateAttempt } from './candidate-db.mjs';

const execute = promisify(execFile);
const privateHeaders = { 'Cache-Control': 'private, no-store' };
const json = (data, status = 200) => Response.json({ data }, { status, headers: privateHeaders });
const fail = (status, code) => Response.json({ error: { code, message: code, requestId: randomUUID() } },
  { status, headers: privateHeaders });
// The PDF contract is 20 MiB of file bytes. Android's picker can declare a
// real PDF as application/octet-stream or leave the part type empty, so those
// declarations are accepted only together with the signature check below.
// The request allowance also covers multipart headers and boundaries; the
// actual file size is still enforced separately.
export const PDF_SOURCE_MAX_BYTES = 20 * 1024 * 1024;
export const PDF_SOURCE_MAX_REQUEST_BYTES = PDF_SOURCE_MAX_BYTES + 32 * 1024;
const pdfSourceMediaTypes = new Set(['application/pdf', 'application/octet-stream', '']);
// Only remove objects created by the current, uncommitted operation.
function removeUncommitted(path, recursive = false) {
  try { rmSync(path, {force:true,recursive}); }
  catch { console.error('W3_PDF_UNCOMMITTED_CLEANUP_FAILED'); }
}
export function pdfStore(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // Candidate 13-table schema in a dedicated isolated database. The legacy
  // pdf.sqlite (if present) is never modified or deleted.
  return openCandidateDatabase(join(root, 'pdf-candidate.sqlite'));
}

export function pdfRoutes(db, root, withAccountAccess, readBounded) {
  async function readJson(req) {
    // Allow 500 answers of up to 10000 characters with UTF-8 and JSON framing.
    const bytes = await readBounded(req, 32 * 1024 * 1024);
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return null; }
  }
  const asset = (user, id) => db.prepare('SELECT * FROM PdfAsset WHERE owner=? AND id=?').get(user, id);
  function verifiedBytes(row) {
    if (!row) return null;
    try {
      const bytes = readFileSync(join(root,row.object));
      return digest(bytes) === row.hash ? bytes : null;
    } catch { return null; }
  }
  const job = (user, id) => db.prepare('SELECT * FROM PdfJob WHERE owner=? AND id=?').get(user, id);
  const status = row => ({ jobId: row.id, sourceId: row.source, status: row.status, revision: row.revision,
    totalQuestionCount: null, detectedQuestionCount: row.draft ? JSON.parse(row.draft).questions.length : 0,
    failure: row.failure ? { code: row.failure, retryable: true } : null });
  function validBlocks(value) {
    return Array.isArray(value) && value.length > 0 && value.length <= 100 &&
      value.every(b => b?.type === 'text' ? typeof b.text === 'string' && b.text.length <= 10000 :
        b?.type === 'math' && typeof b.latex === 'string' && b.latex.length <= 10000);
  }
  function draftView(row, candidate) {
    const answers = [];
    const evidence = [];
    const issues = [];
    const questions = candidate.questions.filter(q => !q.excluded).map(
      ({pdfAnswer,aiAnswer,manualAnswer,answerUnits,excluded,regions,missingFigure,...question}) => {
        const {questionId} = question;
        answers.push({questionId,unitId:null,pdfAnswer,aiAnswer,manualAnswer});
        evidence.push(...regions.map(region=>({questionId,unitId:null,sourceKind:'pdf',...region})));
        issues.push({questionId,unitId:null,code:'FORMULA_REVIEW'});
        if (missingFigure) issues.push({questionId,unitId:null,code:'REQUIRED_IMAGE_MISSING'});
        return {...question,derivation:question.derivation ?? null,
          answerUnits:answerUnits.map(({pdfAnswer,aiAnswer,manualAnswer,...unit}) => {
          answers.push({questionId,unitId:unit.unitId,pdfAnswer,aiAnswer,manualAnswer});
          return unit;
        })};
      });
    return { preview:{jobId:row.id,revision:row.revision,totalQuestionCount:null,partial:true,
      candidate:{...candidate,questions}}, answers,evidence,issues };
  }
  // Persist the complete immutable snapshot, but use the same public question
  // projection for creation, reads, saves and old idempotency replay records.
  function publicAttemptQuestions(questions) {
    const withoutAnswers = value => Object.fromEntries(Object.entries(value).filter(
      ([key]) => !['pdfAnswer','aiAnswer','manualAnswer'].includes(key)));
    return questions.filter(q => !q.excluded).map(q => {
      const question = withoutAnswers(q);
      for (const key of ['excluded','regions','missingFigure']) delete question[key];
      return {...question,derivation:question.derivation ?? null,
        answerUnits:question.answerUnits.map(withoutAnswers)};
    });
  }
  // The SQL candidate uses an absent unitId for a whole-question response,
  // while the frozen HTTP DTO uses explicit null. Normalize at the boundary.
  const publicAttemptResponses = responses => responses.map(({questionId,unitId,answer}) =>
    ({questionId,unitId:unitId ?? null,answer}));
  function write(req, user, payload, execute, validateReplay) {
    const key = req.headers.get('idempotency-key');
    if (!key || !/^[\w-]{1,128}$/.test(key)) return fail(400, 'INVALID_REQUEST');
    const hash = digest(JSON.stringify([req.method, new URL(req.url).pathname, payload]));
    return transaction(db, () => {
      const prior = db.prepare('SELECT * FROM PdfOperation WHERE owner=? AND key=?').get(user, key);
      if (prior) {
        if (prior.hash !== hash) return fail(409, 'IDEMPOTENCY_CONFLICT');
        const result = JSON.parse(prior.result);
        const path = new URL(req.url).pathname;
        if (/^\/api\/v1\/(?:pdf-attempts\/[^/]+|pdf-sets\/[^/]+\/attempts)$/.test(path) &&
            Array.isArray(result.questions)) {
          result.questions = publicAttemptQuestions(result.questions);
          if (Array.isArray(result.responses)) result.responses = publicAttemptResponses(result.responses);
        }
        if (validateReplay && !validateReplay(result)) return fail(503,'FILE_INTEGRITY_FAILED');
        return json(result, prior.status);
      }
      const result = execute();
      if (result instanceof Response) return result;
      db.prepare('INSERT INTO PdfOperation VALUES (?,?,?,?,?)').run(user,key,hash,result.status,JSON.stringify(result.data));
      return json(result.data,result.status);
    });
  }
  function start(user, source) {
    const id = randomUUID();
    db.prepare("INSERT INTO PdfJob(id,owner,source,status) VALUES (?,?,?,'QUEUED')").run(id,user,source);
    return { status: 202, data: status(job(user,id)) };
  }
  const attemptView = row => ({attemptId:row.id,questionSetId:row.setId,revision:row.revision,
    questions:publicAttemptQuestions(JSON.parse(row.snapshot)),responses:publicAttemptResponses(JSON.parse(row.responses))});
  function setView(row) {
    return draftView({id:row.job,revision:1}, {questions:JSON.parse(row.content)});
  }
  return withAccountAccess(async () => fail(401,'SESSION_INVALID'), async (req,user) => {
    if (!req.headers.get('authorization') || req.headers.get('x-expected-user-id') !== user) return fail(401,'SESSION_INVALID');
    ensureCandidateUser(db, user);
    const url = new URL(req.url);
    const [collection,id,action,extra] = url.pathname.slice('/api/v1/'.length).split('/');
    if (collection === 'pdf-sets') {
      if (!id && req.method === 'GET') {
        const cursor = url.searchParams.get('cursor');
        const rows = db.prepare('SELECT id,job,content FROM PdfSet WHERE owner=? AND id>? ORDER BY id LIMIT 51').all(user,cursor ?? '');
        return json({items:rows.slice(0,50).map(row=>({questionSetId:row.id,jobId:row.job,
          questionCount:JSON.parse(row.content).length})),nextCursor:rows.length>50?rows[49].id:null});
      }
      const row = id && db.prepare('SELECT * FROM PdfSet WHERE owner=? AND id=?').get(user,id);
      if (!row) return fail(404,'RESOURCE_NOT_FOUND');
      const view = setView(row);
      const questions = view.preview.candidate.questions;
      if (req.method === 'GET' && !action) return json({questionSetId:id,jobId:row.job,questions,answers:view.answers});
      if (req.method === 'GET' && action === 'questions') {
        const question = questions.find(q=>q.questionId===extra);
        return question ? json(question) : fail(404,'RESOURCE_NOT_FOUND');
      }
      if (req.method === 'POST' && action === 'attempts' && !extra) {
        return write(req,user,{},()=>{
          const attempt=insertCandidateAttempt(db,user,id);
          return {status:201,data:{attemptId:attempt.id,questionSetId:id,revision:1,questions:publicAttemptQuestions(JSON.parse(attempt.snapshot)),responses:[]}};
        });
      }
      return fail(404,'RESOURCE_NOT_FOUND');
    }
    if (collection === 'pdf-attempts' && id && !action) {
      const read = () => db.prepare('SELECT * FROM PdfAttempt WHERE owner=? AND id=?').get(user,id);
      const row = read();
      if (!row) return fail(404,'RESOURCE_NOT_FOUND');
      if (req.method === 'GET') return json(attemptView(row));
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        return write(req,user,body,()=>{
          const current = attemptView(read());
          if (current.revision !== body?.revision) return fail(409,'REVISION_CONFLICT');
          const allowed = new Map(current.questions.map(q=>[q.questionId,new Set(q.answerUnits.map(u=>u.unitId))]));
          const responseKey = r=>JSON.stringify([r.questionId,r.unitId]);
          if (!Array.isArray(body.responses) || body.responses.length>500 || !body.responses.every(r=>
            allowed.has(r?.questionId) && (r.unitId===null || allowed.get(r.questionId).has(r.unitId)) &&
            typeof r.answer==='string' && r.answer.length<=10000) ||
            new Set(body.responses.map(responseKey)).size!==body.responses.length) return fail(400,'INVALID_REQUEST');
          const stored = body.responses.map(({questionId,unitId,answer}) =>
            unitId === null ? {questionId,answer} : {questionId,unitId,answer});
          db.prepare('UPDATE PdfAttempt SET responses=?,revision=revision+1 WHERE owner=? AND id=?')
            .run(JSON.stringify(stored),user,id);
          return {status:200,data:attemptView(read())};
        });
      }
    }
    if (extra) return fail(404,'RESOURCE_NOT_FOUND');
    if (collection === 'pdf-assets' && id && !action && req.method === 'GET') {
      const row = asset(user,id);
      if (!row) return fail(404,'RESOURCE_NOT_FOUND');
      const bytes = verifiedBytes(row);
      if (!bytes) return fail(503,'FILE_INTEGRITY_FAILED');
      return new Response(bytes,{ headers: { ...privateHeaders, 'Content-Type': row.mime,'X-Content-Type-Options':'nosniff' } });
    }
    if (collection === 'pdf-sources' && !id && req.method === 'POST') {
      const reader = req.body?.getReader();
      if (!reader) return fail(400,'INVALID_REQUEST');
      const parts = [];
      let size = 0;
      for (;;) {
        const { done,value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > PDF_SOURCE_MAX_REQUEST_BYTES) { await reader.cancel(); return fail(413,'FILE_TOO_LARGE'); }
        parts.push(value);
      }
      let form;
      try {
        form = await new Response(Buffer.concat(parts), {
          headers: { 'content-type': req.headers.get('content-type') ?? '' },
        }).formData();
      } catch { return fail(400,'INVALID_REQUEST'); }
      const file = form.get('file');
      if (!(file instanceof File)) return fail(400,'INVALID_REQUEST');
      if (!pdfSourceMediaTypes.has(file.type.toLowerCase())) return fail(415,'UNSUPPORTED_MEDIA_TYPE');
      if (file.size > PDF_SOURCE_MAX_BYTES) return fail(413,'FILE_TOO_LARGE');
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length > PDF_SOURCE_MAX_BYTES) return fail(413,'FILE_TOO_LARGE');
      if (bytes.length < 5 || bytes.toString('ascii',0,5) !== '%PDF-') return fail(400,'INVALID_REQUEST');
      const hash = digest(bytes);
      let createdPath;
      try {
        return write(req,user,hash,() => {
          const sourceId = randomUUID();
          const object = join(root,sourceId);
          const fd = openSync(object,'wx',0o600);
          createdPath = object;
          try { writeFileSync(fd,bytes); }
          finally { closeSync(fd); }
          db.prepare('INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)').run(sourceId,user,sourceId,'application/pdf',sourceId,hash);
          return { status:201,data:{sourceId,state:'READY',mediaType:'application/pdf',byteSize:file.size} };
        }, result => Boolean(verifiedBytes(asset(user,result.sourceId))));
      } catch (error) {
        if (createdPath) removeUncommitted(createdPath);
        throw error;
      }
    }
    if (collection !== 'pdf-extractions') return fail(404,'RESOURCE_NOT_FOUND');
    if (req.method === 'GET') {
      const row = id && job(user,id);
      if (!row) return fail(404,'RESOURCE_NOT_FOUND');
      if (!action) return json(status(row));
      if (!row.draft) return fail(409,'INVALID_JOB_STATE');
      const candidate = JSON.parse(row.draft);
      if (action === 'draft') return json(draftView(row,candidate));
      if (action === 'preview') return json(draftView(row,candidate).preview);
      return fail(404,'RESOURCE_NOT_FOUND');
    }
    const body = await readJson(req);
    return write(req,user,body,() => {
      if (!id && req.method === 'POST') {
        if (typeof body?.sourceId !== 'string' || asset(user,body.sourceId)?.mime !== 'application/pdf') return fail(404,'RESOURCE_NOT_FOUND');
        return start(user,body.sourceId);
      }
      const row = id && job(user,id);
      if (!row) return fail(404,'RESOURCE_NOT_FOUND');
      if (req.method === 'POST' && action === 'retry' && ['FAILED','TIMED_OUT','PARTIAL'].includes(row.status)) return start(user,row.source);
      if (req.method === 'POST' && action === 'cancel' && ['QUEUED','RUNNING'].includes(row.status)) {
        db.prepare("UPDATE PdfJob SET status='CANCELED',lease=NULL WHERE id=?").run(id);
        return {status:200,data:status(job(user,id))};
      }
      if (!['PARTIAL','READY'].includes(row.status)) return fail(409,'INVALID_JOB_STATE');
      if (body?.revision !== row.revision) return fail(409,'REVISION_CONFLICT');
      const candidate = JSON.parse(row.draft);
      if (req.method === 'PATCH' && action === 'draft') {
        if (!Array.isArray(body.edits) || !body.edits.length || body.edits.length > 100) return fail(400,'INVALID_REQUEST');
        for (const edit of body.edits) {
          const question = candidate.questions.find(q => q.questionId === edit?.questionId);
          const target = edit?.unitId ? question?.answerUnits.find(u => u.unitId === edit.unitId) : question;
          if (!target) return fail(400,'INVALID_REQUEST');
          if (Object.hasOwn(edit,'manualAnswer')) {
            if (edit.manualAnswer !== null &&
                (typeof edit.manualAnswer !== 'string' || !edit.manualAnswer.trim() || edit.manualAnswer.length > 10000)) {
              return fail(400,'INVALID_REQUEST');
            }
            target.manualAnswer = edit.manualAnswer;
          }
          if (Object.hasOwn(edit,'stem')) {
            if (!validBlocks(edit.stem)) return fail(400,'INVALID_REQUEST');
            target.stem = edit.stem;
          }
          if (Object.hasOwn(edit,'derivation')) {
            if (edit.unitId || (edit.derivation !== null && !validBlocks(edit.derivation))) return fail(400,'INVALID_REQUEST');
            question.derivation = edit.derivation;
          }
          if (Object.hasOwn(edit,'excluded')) {
            if (edit.unitId || typeof edit.excluded !== 'boolean') return fail(400,'INVALID_REQUEST');
            question.excluded = edit.excluded;
          }
          if (Object.hasOwn(edit,'replacementImageIds')) {
            const refs = edit.replacementImageIds;
            if (edit.unitId || !Array.isArray(refs) || !refs.length || refs.length > 30 ||
                !refs.every(ref => typeof ref === 'string' && asset(user,ref)?.source === row.source &&
                  asset(user,ref)?.mime === 'image/png')) return fail(404,'RESOURCE_NOT_FOUND');
            question.sourceImageRefs = refs.map(attachmentId=>({attachmentId}));
            question.missingFigure = false;
          }
        }
        db.prepare('UPDATE PdfJob SET draft=?,revision=revision+1 WHERE id=?').run(JSON.stringify(candidate),id);
        return {status:200,data:draftView({...row,revision:row.revision+1},candidate)};
      }
      if (req.method === 'POST' && action === 'confirm') {
        const ids = body.selectedQuestionIds;
        if (!Array.isArray(ids) || !ids.length || (row.status==='PARTIAL' && body.acceptPartial !== true)) return fail(400,'INVALID_REQUEST');
        const selected = candidate.questions.filter(q => !q.excluded && ids.includes(q.questionId));
        if (selected.length !== ids.length) return fail(400,'INVALID_REQUEST');
        if (selected.some(q=>q.missingFigure)) return fail(422,'REQUIRED_IMAGE_MISSING');
        // The immutable set must not depend on missing or corrupted source evidence.
        const evidenceIds = new Set([row.source, ...selected.flatMap(q => [
          ...q.sourceImageRefs.map(ref => ref.attachmentId),
          ...q.regions.map(region => region.cropAttachmentId).filter(Boolean),
        ])]);
        if ([...evidenceIds].some(ref => !verifiedBytes(asset(user,ref)))) return fail(503,'FILE_INTEGRITY_FAILED');
        const questionSetId = randomUUID();
        db.prepare('INSERT INTO PdfSet VALUES (?,?,?,?)').run(questionSetId,user,id,JSON.stringify(selected));
        db.prepare("UPDATE PdfJob SET status='SAVED' WHERE id=?").run(id);
        return {status:201,data:{jobId:id,revision:row.revision,questionSetId}};
      }
      return fail(404,'RESOURCE_NOT_FOUND');
    });
  });
}

// Only transcribe unambiguous, single-symbol native-text scripts. Keep
// fractions, roots and other layout-sensitive expressions as source text;
// the original page and FORMULA_REVIEW remain available for correction.
function nativeStemBlocks(text) {
  const sup = Object.fromEntries(Array.from('⁰¹²³⁴⁵⁶⁷⁸⁹ⁿ⁺⁻').map((c,i)=>[c,'0123456789n+-'[i]]));
  const sub = Object.fromEntries(Array.from('₀₁₂₃₄₅₆₇₈₉ₙ₊₋').map((c,i)=>[c,'0123456789n+-'[i]]));
  const matches = text.matchAll(/(?<![A-Za-z0-9])([A-Za-z0-9])([⁰¹²³⁴⁵⁶⁷⁸⁹ⁿ⁺⁻]+|[₀₁₂₃₄₅₆₇₈₉ₙ₊₋]+)(?![A-Za-z0-9⁰¹²³⁴⁵⁶⁷⁸⁹ⁿ⁺⁻₀₁₂₃₄₅₆₇₈₉ₙ₊₋])/gu);
  const blocks = [];
  let offset = 0;
  for (const match of matches) {
    const [token,base,scripts] = match;
    const isSuper = Object.hasOwn(sup,scripts[0]);
    const value = Array.from(scripts,c=>(isSuper?sup:sub)[c]).join('');
    if (!/^[0-9n]+(?:[+-][0-9n]+)*$/.test(value)) continue;
    if (match.index > offset) blocks.push({type:'text',text:text.slice(offset,match.index)});
    blocks.push({type:'math',latex:base+(isSuper?'^':'_')+'{'+value+'}'});
    offset = match.index + token.length;
  }
  if (offset < text.length || !blocks.length) blocks.push({type:'text',text:text.slice(offset)});
  // The existing edit DTO permits at most 100 blocks; preserve the source
  // rather than create an uneditable draft.
  return blocks.length > 100 ? [{type:'text',text}] : blocks;
}

function solutionDerivation(solution) {
  if (!solution || !Array.isArray(solution.blocks)) return null;
  const blocks = solution.blocks
    .filter(block => typeof block?.text === 'string' &&
      /^\s*(?:参考答案|答案|解析|解答|证明[:：]|解[:：]|Answer|Solution)/i.test(block.text))
    .map(block => ({type:'text',text:block.text}));
  return blocks.length ? blocks : null;
}

// Test callers may shorten the process deadline; the worker entry point keeps
// the production limit. Never expose these options through HTTP or user input.
/** @param {string} [nativeExtractor] @param {string} [ocrAdapter] @param {string} [localOcrExtractor] */
export async function runPdfJob(db,root,python,extractor,ocrEvidence,timeoutMs = 120000, nativeExtractor = undefined, ocrAdapter = undefined, localOcrExtractor = undefined) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new RangeError('Invalid PDF extraction timeout');
  }
  const claim = transaction(db,() => {
    db.prepare("UPDATE PdfJob SET status='TIMED_OUT',failure='EXTRACTION_TIMEOUT',lease=NULL WHERE status='RUNNING' AND deadline<=?").run(Date.now());
    const job = db.prepare("SELECT * FROM PdfJob WHERE status='QUEUED' ORDER BY rowid LIMIT 1").get();
    if (!job) return;
    job.lease = randomUUID();
    db.prepare("UPDATE PdfJob SET status='RUNNING',lease=?,deadline=? WHERE id=?").run(job.lease,Date.now()+timeoutMs+10000,job.id);
    return job;
  });
  if (!claim) return false;
  const output = join(root,claim.lease);
  const finishBy = performance.now() + timeoutMs;
  let published = false;
  let outputReserved = false;
  try {
    const source = db.prepare('SELECT * FROM PdfAsset WHERE id=? AND owner=?').get(claim.source,claim.owner);
    const input = join(root,source.object);
    if (digest(readFileSync(input)) !== source.hash) throw Error('INTEGRITY');
    // Keep the existing extractor contract: it creates its own output directory.
    if (existsSync(output)) throw Error('OUTPUT_EXISTS');
    outputReserved = true;
    const remaining = () => Math.max(0, Math.floor(finishBy - performance.now()));
    const stillOwned = () => db.prepare("SELECT 1 FROM PdfJob WHERE id=? AND status='RUNNING' AND lease=? AND deadline>?")
      .get(claim.id,claim.lease,Date.now());
    async function invoke(args, limit) {
      if (!remaining() || !limit) throw Object.assign(Error('EXTRACTION_TIMEOUT'), { killed:true });
      await execute(python,args,{ timeout:Math.min(limit,remaining()),killSignal:'SIGKILL' });
      if (!remaining()) throw Object.assign(Error('EXTRACTION_TIMEOUT'), { killed:true });
      const value = JSON.parse(readFileSync(join(output,'result.json'),'utf8'));
      if (!Array.isArray(value?.layout?.questions) || !value.layout.questions.length ||
          value.layout.questions.length > 100) throw Error('QUESTION_LIMIT');
      return value;
    }
    let result;
    if (nativeExtractor) {
      try {
        // Reserve most of the single job deadline for the established OCR path.
        result = await invoke([nativeExtractor,input,output,'--strict-native'],
          Math.min(15000,Math.max(1,Math.floor(timeoutMs/5))));
        if (result.extractor !== 'native-text-v1' || !Array.isArray(result.pages) ||
            !result.pages.length || !result.layout.questions.every(q =>
              Array.isArray(q.pages) && q.pages.length && q.pages.every(n =>
                Number.isInteger(n) && n > 0 && n <= result.pages.length &&
                /^[\w-]+\.png$/.test(result.pages[n-1]?.render ?? '') &&
                existsSync(join(output,result.pages[n-1].render))) &&
              Array.isArray(q.blocks) && q.blocks.length &&
              q.blocks.every(b => typeof b?.text === 'string') &&
              Array.isArray(q.formulaRegions) && Array.isArray(q.imageCandidates) &&
              Array.isArray(q.units))) throw Error('NATIVE_RESULT_INVALID');
      } catch {
        // Never publish a partial native result or mix its files with OCR.
        result = undefined;
        removeUncommitted(output,true);
        if (existsSync(output)) throw Error('NATIVE_CLEANUP_FAILED');
      }
    }
    if (!result) {
      if (!stillOwned()) return true;
      const args = [extractor,input,output];
      // Preserve the archived historical fixture as an explicit transcript
      // replay. Every other upload may use the configured live local OCR
      // adapter; OCR output is always an unreviewed candidate, never saved
      // truth and never a reason to bypass the existing job deadline.
      if (ocrEvidence && source.hash === '07eaf3710bb569881f24406dabc484dc0b1b1e6fa6dadedd8bd439df7d94b341') args.push('--ocr-text-dir',ocrEvidence);
      else if (ocrAdapter) {
        // Keep historical transcript replay on its existing extractor; use
        // the repository-owned alternative only for an explicit local opt-in.
        if (localOcrExtractor) args[0] = localOcrExtractor;
        args.push('--ocr-adapter',ocrAdapter);
      }
      result = await invoke(args,remaining());
    }
    const extracted = result.layout.questions;
    published = transaction(db,() => {
      if (!db.prepare("SELECT 1 FROM PdfJob WHERE id=? AND status='RUNNING' AND lease=? AND deadline>?")
        .get(claim.id,claim.lease,Date.now())) return false;
      const assets = new Map();
      function image(file) {
        if (!/^[\w-]+\.png$/.test(file ?? '')) return null;
        if (!assets.has(file)) {
          const attachmentId = randomUUID();
          const object = join(claim.lease,file);
          db.prepare('INSERT INTO PdfAsset VALUES (?,?,?,?,?,?)').run(attachmentId,claim.owner,claim.source,'image/png',object,
            digest(readFileSync(join(root,object))));
          assets.set(file,{attachmentId});
        }
        return assets.get(file);
      }
      const questions = extracted.map(q => {
        const questionId = randomUUID();
        const filenames = new Set([...q.pages.map(n => result.pages[n-1].render),...q.formulaRegions.map(r => r.crop),
          ...q.imageCandidates.map(r => r.crop)]);
        return {questionId,parentQuestionId:null,subjectId:null,sourceType:'pdf_extraction',sourceDocumentId:claim.source,
          sourcePageNumbers:q.pages,sourceImageRefs:[...filenames].map(image).filter(Boolean),
          stem:result.extractor === 'native-text-v1'
            ? (() => { const blocks = q.blocks.flatMap(b => nativeStemBlocks(b.text));
              return blocks.length <= 100 ? blocks : q.blocks.map(b=>({type:'text',text:b.text})); })()
            : q.blocks.map(b => ({type:'text',text:b.text})),derivation:solutionDerivation(q.sourceSolution),
          confidence:null,reviewStatus:'HUMAN_REVIEW_REQUIRED',
          regions:q.pages.map(page=>({page,cropAttachmentId:image(result.pages[page-1].render)?.attachmentId ?? null,bounds:[0,0,1,1]})),
          missingFigure:q.figureStatus==='MISSING_CANDIDATE',
          pdfAnswer:q.sourceAnswers?.map(a=>a.text).join('\n') || null,aiAnswer:null,manualAnswer:null,
          answerUnits:q.units.map(u => ({unitId:randomUUID(),parentQuestionId:questionId,stem:[{type:'text',
            text:q.blocks.find(b => b.page===u.page && JSON.stringify(b.box)===JSON.stringify(u.box))?.text ?? u.number}],
            pdfAnswer:null,aiAnswer:null,manualAnswer:null}))};
      });
      db.prepare("UPDATE PdfJob SET status='PARTIAL',draft=?,revision=1,lease=NULL WHERE id=? AND lease=?")
        .run(JSON.stringify({schemaVersion:'w3-question-candidate-2',state:'pending_human_review',questions}),claim.id,claim.lease);
      return true;
    });
  } catch (error) {
    db.prepare("UPDATE PdfJob SET status=?,failure=?,lease=NULL WHERE id=? AND status='RUNNING' AND lease=? AND deadline>?")
      .run(error.killed?'TIMED_OUT':'FAILED',error.killed?'EXTRACTION_TIMEOUT':'PDF_INVALID',claim.id,claim.lease,Date.now());
  } finally {
    if (outputReserved && !published) removeUncommitted(output,true);
  }
  return true;
}
