// W4-B.T01 图谱后端契约原型（SQLite 内存夹具）
// 仅用于隔离原型验证；不连接正式数据库，不修改 W3-unified 生产代码。
import { createHash, randomUUID } from 'node:crypto';
import { BUILTIN_SUBJECTS, findBuiltinSubject } from './builtin-subjects.mjs';

// 第五轮：跨知识体系关联仅预留，首版不开放编辑。不得通过放宽 standard_edge 的同版本复合 FK
// 或复用 W4-D15（个人资产跨学科关联）/W4-D29（历史节点展示）的候选口径来实现。
export const CROSS_SYSTEM_ASSOCIATION_POLICY = Object.freeze({
  status: 'reserved-not-enabled',
  editingEnabled: false,
  httpRoute: null,
  storage: 'standard_edge remains same-version only; no cross-system edge table in this prototype',
  signoff: 'future candidate decision required; see decision list section 4 (unnumbered suggestion)',
});

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const EXTERNAL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$/;
const SYSTEM_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SUBJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class KnowledgeServiceError extends Error {
  constructor(status, code, message = code) {
    super(message);
    this.name = 'KnowledgeServiceError';
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new KnowledgeServiceError(status, code, message);
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

function isId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function snapshotHash(nodes, edges) {
  const payload = {
    nodes: [...nodes].map((node) => ({
      id: node.id,
      parentId: node.parentId ?? null,
      order: node.siblingOrder,
      title: node.title,
      definition: node.definition,
      formula: node.formula,
    })).sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...edges].map((edge) => ({
      id: edge.id,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      kind: edge.kind,
    })).sort((a, b) => `${a.id}:${a.sourceId}:${a.targetId}`.localeCompare(`${b.id}:${b.sourceId}:${b.targetId}`)),
  };
  return sha256(canonical(payload));
}

function validateSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    fail(400, 'INVALID_REQUEST', 'source must be an object with kind and ref');
  }
  if (typeof source.kind !== 'string' || !source.kind.trim() || source.kind.length > 64) {
    fail(400, 'INVALID_REQUEST', 'source.kind must be a non-empty string <= 64 chars');
  }
  if (typeof source.ref !== 'string' || !source.ref.trim() || source.ref.length > 256) {
    fail(400, 'INVALID_REQUEST', 'source.ref must be a non-empty string <= 256 chars');
  }
  return { kind: source.kind.trim(), ref: source.ref.trim() };
}

function validateNodePayload(node, index) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}] must be an object`);
  }
  if (node.id !== undefined && !isId(node.id)) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].id must match node id format`);
  }
  if (node.externalKey !== undefined
    && (typeof node.externalKey !== 'string' || !EXTERNAL_KEY_RE.test(node.externalKey))) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].externalKey is invalid`);
  }
  if (typeof node.title !== 'string' || !node.title.trim() || node.title.length > 200) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].title must be 1..200 chars`);
  }
  if (typeof node.definition !== 'string' || node.definition.length > 4000) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].definition must be a string <= 4000 chars`);
  }
  if (typeof node.formula !== 'string' || node.formula.length > 2000) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].formula must be a string <= 2000 chars`);
  }
  if (node.order !== undefined
    && (!Number.isInteger(node.order) || node.order < 0 || node.order > 1000000)) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].order must be a non-negative integer`);
  }
  if ('parentId' in node && node.parentId !== null && !isId(node.parentId)) {
    fail(400, 'INVALID_REQUEST', `nodes[${index}].parentId must be null or a node id`);
  }
}

function validateEdgePayload(edge, index) {
  if (!edge || typeof edge !== 'object' || Array.isArray(edge)) {
    fail(400, 'INVALID_REQUEST', `edges[${index}] must be an object`);
  }
  if (edge.id !== undefined && !isId(edge.id)) {
    fail(400, 'INVALID_REQUEST', `edges[${index}].id must match edge id format`);
  }
  if (!isId(edge.sourceId) || !isId(edge.targetId)) {
    fail(400, 'INVALID_REQUEST', `edges[${index}] requires sourceId and targetId`);
  }
  if (edge.sourceId === edge.targetId) {
    fail(400, 'INVALID_REQUEST', `edges[${index}] cannot be a self relation`);
  }
  if (edge.kind !== undefined && edge.kind !== 'related') {
    fail(400, 'INVALID_REQUEST', `edges[${index}].kind only supports 'related' in this prototype`);
  }
}

function orderNodes(nodes) {
  const children = new Map();
  for (const node of nodes) {
    const key = node.parentId ?? null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(node);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.siblingOrder - b.siblingOrder || a.id.localeCompare(b.id));
  }
  const roots = children.get(null) ?? [];
  const ordered = [];
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    ordered.push(node);
    const kids = children.get(node.id) ?? [];
    for (let index = kids.length - 1; index >= 0; index -= 1) stack.push(kids[index]);
  }
  if (ordered.length !== nodes.length) {
    fail(409, 'CATALOG_CYCLE', 'directory hierarchy contains a cycle or unreachable node');
  }
  return ordered;
}

function validateHierarchy(nodes, { parentMissingCode = 'INVALID_REQUEST', parentMissingStatus = 400 } = {}) {
  const byId = new Map();
  for (const node of nodes) {
    if (byId.has(node.id)) fail(400, 'INVALID_REQUEST', 'duplicate node id in snapshot');
    if (!Number.isInteger(node.siblingOrder) || node.siblingOrder < 0) {
      fail(400, 'INVALID_REQUEST', 'invalid sibling order');
    }
    byId.set(node.id, node);
  }
  const siblingKeys = new Set();
  for (const node of nodes) {
    if (node.parentId !== null) {
      if (!byId.has(node.parentId)) {
        fail(parentMissingStatus, parentMissingCode, `parent not found in snapshot: ${node.parentId}`);
      }
      if (node.parentId === node.id) fail(409, 'CATALOG_CYCLE', 'node cannot be its own parent');
    }
    const siblingKey = `${node.parentId ?? '~root'}|${node.siblingOrder}`;
    if (siblingKeys.has(siblingKey)) {
      fail(409, 'CATALOG_SIBLING_CONFLICT', `sibling order conflict under ${node.parentId ?? 'root'}`);
    }
    siblingKeys.add(siblingKey);
  }
  orderNodes(nodes);
  for (const node of nodes) {
    let cursor = node;
    const seen = new Set();
    while (cursor) {
      if (seen.has(cursor.id)) fail(409, 'CATALOG_CYCLE', 'directory hierarchy contains a cycle');
      seen.add(cursor.id);
      cursor = cursor.parentId === null ? null : byId.get(cursor.parentId);
    }
  }
}

function validateEdges(edges, nodeIds) {
  const ids = new Set();
  const triples = new Set();
  for (const edge of edges) {
    if (!isId(edge.id)) fail(400, 'INVALID_REQUEST', 'edge id is invalid');
    if (ids.has(edge.id)) fail(400, 'INVALID_REQUEST', `duplicate edge id: ${edge.id}`);
    if (!nodeIds.has(edge.sourceId) || !nodeIds.has(edge.targetId)) {
      fail(400, 'INVALID_REQUEST', `edge endpoints must exist in the same version snapshot: ${edge.id}`);
    }
    if (edge.sourceId === edge.targetId) fail(400, 'INVALID_REQUEST', 'self relation is not allowed');
    if (edge.kind !== 'related') fail(400, 'INVALID_REQUEST', 'only related edges are supported in this prototype');
    const triple = `${edge.sourceId}|${edge.targetId}|${edge.kind}`;
    if (triples.has(triple)) fail(400, 'INVALID_REQUEST', 'duplicate edge between the same endpoints');
    ids.add(edge.id);
    triples.add(triple);
  }
}

function loadSnapshot(db, versionId) {
  const nodeRows = db.prepare(`SELECT node_id, parent_id, sibling_order, title, definition, formula
    FROM knowledge_version_node WHERE version_id = ?`).all(versionId);
  const edgeRows = db.prepare(`SELECT edge_id, source_id, target_id, kind
    FROM standard_edge WHERE version_id = ? ORDER BY source_id, target_id, edge_id`).all(versionId);
  return {
    nodes: nodeRows.map((row) => ({
      id: row.node_id,
      parentId: row.parent_id ?? null,
      siblingOrder: row.sibling_order,
      title: row.title,
      definition: row.definition,
      formula: row.formula,
    })),
    edges: edgeRows.map((row) => ({
      id: row.edge_id,
      sourceId: row.source_id,
      targetId: row.target_id,
      kind: row.kind,
    })),
  };
}

function mapVersion(row) {
  return {
    id: row.id,
    systemId: row.system_id,
    version: row.version,
    status: row.status,
    parentVersionId: row.parent_version_id ?? null,
    mode: row.mode,
    source: { kind: row.source_kind, ref: row.source_ref },
    revision: row.revision,
    snapshotHash: row.snapshot_hash,
    createdAt: row.created_at,
    publishedAt: row.published_at ?? null,
  };
}

function mapSystem(row) {
  return {
    id: row.id,
    key: row.key,
    subjectId: row.subject_id,
    name: row.name,
    isActive: row.is_active === 1,
    currentVersionId: row.current_version_id ?? null,
    createdAt: row.created_at,
  };
}

function nodeStats(db, userId, subjectId, nodeId) {
  const mistakeCount = Number(db.prepare(`SELECT COUNT(*) AS count
    FROM asset_node link
    JOIN asset a ON a.user_id = link.user_id AND a.kind = link.kind AND a.id = link.asset_id
    WHERE link.user_id = ? AND link.kind = 'mistake' AND link.node_id = ?
      AND a.subject_id = ? AND a.saved = 1 AND a.archived = 0`).get(userId, nodeId, subjectId).count);
  const linkedNoteCount = Number(db.prepare(`SELECT COUNT(*) AS count
    FROM asset_node link
    JOIN asset a ON a.user_id = link.user_id AND a.kind = link.kind AND a.id = link.asset_id
    WHERE link.user_id = ? AND link.kind = 'note' AND link.node_id = ?
      AND a.subject_id = ? AND a.saved = 1 AND a.archived = 0`).get(userId, nodeId, subjectId).count);
  const understanding = db.prepare(`SELECT 1 AS present FROM personal_understanding
    WHERE user_id = ? AND node_id = ? AND saved = 1 AND length(trim(body)) > 0 LIMIT 1`)
    .get(userId, nodeId);
  return { mistakeCount, linkedNoteCount, hasUnderstanding: Boolean(understanding) };
}

function buildNodeDto(db, userId, system, versionRow, node, position, canonicalStats = null) {
  const stats = nodeStats(db, userId, system.subject_id, node.id);
  // 联合候选：全部正式个人资产统计只取 W3 权威记录。节点口径与首页口径
  // 不同：here only assets linked to this stable node in the visible snapshot count.
  const mistakeCount = canonicalStats === null ? stats.mistakeCount : (canonicalStats.mistake.get(node.id) ?? 0);
  const linkedNoteCount = canonicalStats === null ? stats.linkedNoteCount : (canonicalStats.note.get(node.id) ?? 0);
  const hasUnderstanding = canonicalStats === null ? stats.hasUnderstanding : canonicalStats.understanding.has(node.id);
  const noteCount = linkedNoteCount + (hasUnderstanding ? 1 : 0);
  const lit = mistakeCount > 0 || noteCount > 0;
  return {
    id: node.id,
    position,
    title: node.title,
    definition: node.definition,
    formula: node.formula,
    mistakeCount,
    noteCount,
    hasUnderstanding,
    lit,
    systemId: system.id,
    versionId: versionRow.id,
    parentId: node.parentId,
    order: node.siblingOrder,
  };
}

function readCanonicalMistakes(db, identity, system, reader) {
  if (typeof reader !== 'function') return null;
  const mapping = db.prepare('SELECT w3_subject_id FROM subject_ref WHERE subject_key = ?').get(system.subject_id);
  // 联合候选允许目录直接使用 W3 Subject.id；若登记了别名则仍按映射读取对应 W3 学科。
  const w3SubjectId = mapping?.w3_subject_id ?? system.subject_id;
  if (typeof w3SubjectId !== 'string') {
    fail(503, 'ASSET_SOURCE_UNAVAILABLE', 'canonical W3 subject mapping is missing');
  }
  let rows;
  try {
    rows = reader(identity.userId, w3SubjectId);
  } catch {
    fail(503, 'ASSET_SOURCE_UNAVAILABLE', 'canonical W3 asset source is unavailable');
  }
  if (!Array.isArray(rows)) fail(503, 'ASSET_SOURCE_UNAVAILABLE', 'canonical W3 asset source is unavailable');
  // A home mistake is one stable asset ID, no matter how many nodes it links to.
  // Canonical adapters normally return unique rows, but the contract is enforced
  // here as well so an adapter retry/join cannot double-count on either page.
  const byKind = { mistake: new Map(), note: new Map(), understanding: new Map() };
  for (const row of rows) {
    const kind = row?.kind ?? 'mistake';
    if (!row || !['mistake', 'note', 'understanding'].includes(kind) || !isId(row.id) || !Array.isArray(row.nodeIds)) {
      fail(503, 'ASSET_SOURCE_UNAVAILABLE', 'canonical W3 asset rows are invalid');
    }
    if (kind === 'understanding' && (typeof row.text !== 'string' || !row.text.trim())) continue;
    const group = byKind[kind];
    const existing = group.get(row.id) ?? { id: row.id, kind, nodeIds: new Set(), text: row.text, title: row.title, attachmentIds: row.attachmentIds };
    for (const nodeId of row.nodeIds) if (typeof nodeId === 'string') existing.nodeIds.add(nodeId);
    group.set(row.id, existing);
  }
  const normalizedRows = Object.values(byKind).flatMap((group) => [...group.values()]
    .map((row) => ({ ...row, nodeIds: [...row.nodeIds] })));
  const counts = { mistake: new Map(), note: new Map(), understanding: new Set() };
  for (const row of normalizedRows) {
    for (const nodeId of row.nodeIds) {
      if (row.kind === 'understanding') counts.understanding.add(nodeId);
      else counts[row.kind].set(nodeId, (counts[row.kind].get(nodeId) ?? 0) + 1);
    }
  }
  return { rows: normalizedRows, counts };
}

function buildGraphDto(db, identity, system, versionRow, canonicalMistakeReader = null) {
  const snapshot = loadSnapshot(db, versionRow.id);
  if (snapshot.nodes.length === 0) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge version has no nodes');
  const ordered = orderNodes(snapshot.nodes);
  validateEdges(snapshot.edges, new Set(ordered.map((node) => node.id)));
  const canonical = readCanonicalMistakes(db, identity, system, canonicalMistakeReader);
  const nodes = ordered.map((node, index) => buildNodeDto(
    db, identity.userId, system, versionRow, node, index + 1, canonical ? canonical.counts : null,
  ));
  const independentNotes = canonical ? canonical.rows.filter((row) => row.kind === 'note').length
    : Number(db.prepare(`SELECT COUNT(*) AS count FROM asset
      WHERE user_id = ? AND kind = 'note' AND subject_id = ? AND saved = 1 AND archived = 0`)
      .get(identity.userId, system.subject_id).count);
  const mistakes = canonical ? canonical.rows.filter((row) => row.kind === 'mistake').length
    : Number(db.prepare(`SELECT COUNT(*) AS count FROM asset
    WHERE user_id = ? AND kind = 'mistake' AND subject_id = ? AND saved = 1 AND archived = 0`)
    .get(identity.userId, system.subject_id).count);
  // D8/D29 统一：首页笔记 = 当前学科（按 subject，不按 system/版本）已保存独立笔记
  // + 已保存且非空的个人理解文档（按用户+节点文档去重）。个人理解节点须至少进入过一个
  // 版本快照（与 linkAsset 的节点范围一致）；因此仅关联历史版本的资产/理解仍计入首页，
  // 但不会出现在当前版本节点列表/节点统计中（totals 可大于可见节点统计之和，D-010）。
  const understandingDocs = canonical ? canonical.rows.filter((row) => row.kind === 'understanding').length
    : Number(db.prepare(`SELECT COUNT(*) AS count
    FROM personal_understanding pu
    JOIN standard_node n ON n.id = pu.node_id
    JOIN knowledge_system s ON s.id = n.system_id
    WHERE pu.user_id = ? AND s.subject_id = ? AND pu.saved = 1
      AND length(trim(pu.body)) > 0
      AND EXISTS (SELECT 1 FROM knowledge_version_node kvn WHERE kvn.node_id = n.id)`)
    .get(identity.userId, system.subject_id).count);
  const litNodes = nodes.filter((node) => node.lit).length;
  const subjectRefRow = db.prepare(`SELECT w3_subject_id, display_name, unit
    FROM subject_ref WHERE subject_key = ?`).get(system.subject_id);
  return {
    subjectId: system.subject_id,
    subjectRef: subjectRefRow ? {
      subjectKey: system.subject_id,
      w3SubjectId: subjectRefRow.w3_subject_id,
      displayName: subjectRefRow.display_name ?? null,
      unit: subjectRefRow.unit ?? null,
    } : null,
    systemId: system.id,
    systemKey: system.key,
    systemName: system.name,
    versionId: versionRow.id,
    version: versionRow.version,
    nodes,
    edges: snapshot.edges.map((edge) => ({
      id: edge.id,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      kind: edge.kind,
    })),
    totals: {
      mistakes,
      notes: independentNotes + understandingDocs,
      nodes: nodes.length,
      litNodes,
    },
  };
}

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      ...extraHeaders,
    },
  });
}

// errorEnvelope='w3' 时对齐共享后端错误信封（附带 requestId；401 带 WWW-Authenticate），
// 默认 'w4' 保持现有原型响应不变，避免在签核前单方面改契约（W4-D10/W4-D12）。
function errorResponse(status, code, message, errorEnvelope = 'w4') {
  if (errorEnvelope === 'w3') {
    const headers = status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {};
    return json(status, {
      error: { code, message: message ?? code, requestId: randomUUID() },
    }, headers);
  }
  return json(status, { error: { code, ...(message ? { message } : {}) } });
}

function parseQuery(url, allowed) {
  const result = {};
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key)) fail(400, 'INVALID_REQUEST', `unexpected query parameter: ${key}`);
    if (Object.hasOwn(result, key)) fail(400, 'INVALID_REQUEST', `duplicate query parameter: ${key}`);
    result[key] = value;
  }
  return result;
}

async function readJson(request) {
  let text;
  try {
    text = await request.text();
  } catch {
    fail(400, 'INVALID_REQUEST', 'request body must be valid UTF-8 JSON');
  }
  if (text.length > 1024 * 1024) fail(400, 'INVALID_REQUEST', 'request body exceeds 1 MiB');
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail(400, 'INVALID_REQUEST', 'request body must be a JSON object');
    }
    return body;
  } catch (error) {
    if (error instanceof KnowledgeServiceError) throw error;
    fail(400, 'INVALID_REQUEST', 'request body must be valid JSON');
  }
}

function parseImportRequest(body, headers) {
  const mode = body.mode ?? 'replace';
  if (mode !== 'replace' && mode !== 'merge') {
    fail(400, 'INVALID_REQUEST', "mode must be 'replace' or 'merge'");
  }
  const publish = body.publish ?? false;
  if (typeof publish !== 'boolean') fail(400, 'INVALID_REQUEST', 'publish must be boolean');
  const dryRun = body.dryRun ?? false;
  if (typeof dryRun !== 'boolean') fail(400, 'INVALID_REQUEST', 'dryRun must be boolean');
  const source = validateSource(body.source);

  if (body.nodes !== undefined && !Array.isArray(body.nodes)) {
    fail(400, 'INVALID_REQUEST', 'nodes must be an array');
  }
  const nodes = body.nodes ?? [];
  if (nodes.length > 2000) fail(400, 'INVALID_REQUEST', 'nodes exceeds 2000 per import');
  if (mode === 'replace' && nodes.length === 0) {
    fail(400, 'INVALID_REQUEST', 'replace import requires at least one node');
  }
  if (body.edges !== undefined && body.edges !== null && !Array.isArray(body.edges)) {
    fail(400, 'INVALID_REQUEST', 'edges must be an array');
  }
  const edges = body.edges === undefined ? undefined : (body.edges ?? []);
  if (edges && edges.length > 5000) fail(400, 'INVALID_REQUEST', 'edges exceeds 5000 per import');
  if (mode === 'merge' && nodes.length === 0 && edges === undefined) {
    fail(400, 'INVALID_REQUEST', 'merge import needs nodes or edges');
  }
  for (const [index, node] of nodes.entries()) validateNodePayload(node, index);
  if (edges) {
    for (const [index, edge] of edges.entries()) validateEdgePayload(edge, index);
  }
  const seenNodeIds = new Set();
  const seenExternalKeys = new Set();
  for (const node of nodes) {
    if (node.id !== undefined) {
      if (seenNodeIds.has(node.id)) fail(400, 'INVALID_REQUEST', `duplicate node id in import: ${node.id}`);
      seenNodeIds.add(node.id);
    }
    if (node.externalKey !== undefined) {
      if (seenExternalKeys.has(node.externalKey)) {
        fail(400, 'INVALID_REQUEST', `duplicate externalKey in import: ${node.externalKey}`);
      }
      seenExternalKeys.add(node.externalKey);
    }
  }
  if (edges) {
    const seenEdgeIds = new Set();
    const seenEndpoints = new Set();
    for (const edge of edges) {
      if (edge.id !== undefined) {
        if (seenEdgeIds.has(edge.id)) fail(400, 'INVALID_REQUEST', `duplicate edge id in import: ${edge.id}`);
        seenEdgeIds.add(edge.id);
      }
      const key = `${edge.sourceId}|${edge.targetId}|${edge.kind ?? 'related'}`;
      if (seenEndpoints.has(key)) fail(400, 'INVALID_REQUEST', 'duplicate edge endpoints in import');
      seenEndpoints.add(key);
    }
  }

  if (body.systemId !== undefined && !isId(body.systemId)) {
    fail(400, 'INVALID_REQUEST', 'systemId must match id format');
  }
  if (body.system !== undefined) {
    if (!body.system || typeof body.system !== 'object' || Array.isArray(body.system)) {
      fail(400, 'INVALID_REQUEST', 'system must be an object');
    }
    if (body.system.id !== undefined && !isId(body.system.id)) {
      fail(400, 'INVALID_REQUEST', 'system.id is invalid');
    }
    if (typeof body.system.key !== 'string' || !SYSTEM_KEY_RE.test(body.system.key)) {
      fail(400, 'INVALID_REQUEST', 'system.key must match ^[a-z0-9][a-z0-9._-]{1,63}$');
    }
    if (typeof body.system.subjectId !== 'string' || !SUBJECT_RE.test(body.system.subjectId)) {
      fail(400, 'INVALID_REQUEST', 'system.subjectId is invalid');
    }
    if (typeof body.system.name !== 'string' || !body.system.name.trim() || body.system.name.length > 200) {
      fail(400, 'INVALID_REQUEST', 'system.name must be 1..200 chars');
    }
  }
  if (body.systemId === undefined && body.system === undefined) {
    fail(400, 'INVALID_REQUEST', 'either systemId or system is required');
  }
  if (body.baseVersionId !== undefined && !isId(body.baseVersionId)) {
    fail(400, 'INVALID_REQUEST', 'baseVersionId is invalid');
  }
  const headerKey = headers.get('idempotency-key') ?? undefined;
  const bodyKey = body.idempotencyKey;
  if (headerKey !== undefined && bodyKey !== undefined && headerKey !== bodyKey) {
    fail(400, 'INVALID_REQUEST', 'Idempotency-Key header and body.idempotencyKey differ');
  }
  const idempotencyKey = headerKey ?? bodyKey;
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200)) {
    fail(400, 'INVALID_REQUEST', 'Idempotency-Key must be a string of 8..200 chars');
  }
  if (!dryRun && idempotencyKey === undefined) {
    fail(400, 'INVALID_REQUEST', 'Idempotency-Key header is required for persisted imports');
  }
  return {
    mode,
    publish,
    dryRun,
    source,
    nodes,
    edges,
    systemId: body.systemId ?? null,
    system: body.system ?? null,
    baseVersionId: body.baseVersionId ?? null,
    idempotencyKey: idempotencyKey ?? null,
  };
}

function importRequestHash(req) {
  return sha256(canonical({
    mode: req.mode,
    publish: req.publish,
    source: req.source,
    systemId: req.systemId ?? null,
    system: req.system ?? null,
    baseVersionId: req.baseVersionId ?? null,
    nodes: req.nodes,
    edges: req.edges === undefined ? null : req.edges,
  }));
}

// 第三轮候选（W4-D21）：本地 subject key 与 W3 Subject.id 的映射解析。
// 未登记映射时原样返回（本地 key 直接可用，兼容 math-limits 等既有值）；不修改 W3 Subject 数据。
function resolveSubjectKey(db, subjectId) {
  const ref = db.prepare('SELECT subject_key FROM subject_ref WHERE w3_subject_id = ?').get(subjectId);
  return ref ? ref.subject_key : subjectId;
}

function resolveSystemForImport(db, req) {
  if (req.systemId !== null) {
    const row = db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(req.systemId);
    if (!row) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge system not found');
    if (req.system) {
      if (req.system.id !== undefined && req.system.id !== row.id) {
        fail(400, 'INVALID_REQUEST', 'system.id and systemId disagree');
      }
      if (req.system.key !== row.key) fail(409, 'SYSTEM_CONFLICT', 'system key does not match systemId');
      if (resolveSubjectKey(db, req.system.subjectId) !== row.subject_id) {
        fail(409, 'SYSTEM_CONFLICT', 'subjectId does not match systemId');
      }
    }
    return row;
  }
  const system = req.system;
  const subjectId = resolveSubjectKey(db, system.subjectId);
  const byKey = db.prepare('SELECT * FROM knowledge_system WHERE key = ?').get(system.key);
  if (byKey) {
    if (byKey.subject_id !== subjectId) fail(409, 'SYSTEM_CONFLICT', 'system key is bound to another subject');
    if (system.id !== undefined && system.id !== byKey.id) fail(409, 'SYSTEM_CONFLICT', 'system id does not match system key');
    return byKey;
  }
  const id = system.id ?? makeId('ks');
  if (db.prepare('SELECT 1 AS present FROM knowledge_system WHERE id = ?').get(id)) {
    fail(409, 'SYSTEM_CONFLICT', 'system id is already used by another key');
  }
  const active = db.prepare('SELECT 1 AS present FROM knowledge_system WHERE subject_id = ? AND is_active = 1')
    .get(subjectId);
  db.prepare(`INSERT INTO knowledge_system(id, key, subject_id, name, is_active, current_version_id, created_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?)`)
    .run(id, system.key, subjectId, system.name.trim(), active ? 0 : 1, nowIso());
  return db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(id);
}

function resolveNodeIdForImport(db, systemId, node) {
  const mapped = node.externalKey
    ? db.prepare('SELECT * FROM standard_node WHERE system_id = ? AND external_key = ?').get(systemId, node.externalKey)
    : undefined;
  let id;
  if (node.id !== undefined) {
    if (mapped && mapped.id !== node.id) {
      fail(409, 'NODE_ID_CONFLICT', `externalKey ${node.externalKey} is mapped to another node id`);
    }
    const existing = db.prepare('SELECT * FROM standard_node WHERE id = ?').get(node.id);
    if (existing) {
      if (existing.system_id !== systemId) fail(409, 'NODE_ID_CONFLICT', `node id belongs to another system: ${node.id}`);
      if (existing.external_key && node.externalKey && existing.external_key !== node.externalKey) {
        fail(409, 'NODE_ID_CONFLICT', `node ${node.id} already has another externalKey`);
      }
      if (node.externalKey && !existing.external_key) {
        db.prepare('UPDATE standard_node SET external_key = ? WHERE id = ?').run(node.externalKey, node.id);
      }
      id = node.id;
    } else {
      db.prepare('INSERT INTO standard_node(id, system_id, external_key, created_at) VALUES (?, ?, ?, ?)')
        .run(node.id, systemId, node.externalKey ?? null, nowIso());
      id = node.id;
    }
  } else if (mapped) {
    id = mapped.id;
  } else {
    id = makeId('kn');
    while (db.prepare('SELECT 1 AS present FROM standard_node WHERE id = ?').get(id)) id = makeId('kn');
    db.prepare('INSERT INTO standard_node(id, system_id, external_key, created_at) VALUES (?, ?, ?, ?)')
      .run(id, systemId, node.externalKey ?? null, nowIso());
  }
  return id;
}

function buildImportSnapshot(db, system, req, baseVersion) {
  const base = baseVersion ? loadSnapshot(db, baseVersion.id) : { nodes: [], edges: [] };
  const baseNodeById = new Map(base.nodes.map((node) => [node.id, node]));
  const resultNodes = new Map();
  if (req.mode === 'merge') {
    for (const node of base.nodes) resultNodes.set(node.id, { ...node });
  }
  const resolvedPayloadNodes = [];
  for (const node of req.nodes) {
    const id = resolveNodeIdForImport(db, system.id, node);
    const baseNode = req.mode === 'merge' ? (baseNodeById.get(id) ?? resultNodes.get(id)) : undefined;
    const parentId = Object.hasOwn(node, 'parentId')
      ? (node.parentId ?? null)
      : (baseNode ? baseNode.parentId : null);
    const siblingOrder = node.order !== undefined
      ? node.order
      : (baseNode ? baseNode.siblingOrder : 0);
    const next = {
      id,
      parentId,
      siblingOrder,
      title: node.title.trim(),
      definition: node.definition,
      formula: node.formula,
    };
    if (resultNodes.has(id)) {
      if (req.mode === 'replace') fail(400, 'INVALID_REQUEST', `duplicate resolved node id: ${id}`);
      resultNodes.set(id, next);
    } else {
      resultNodes.set(id, next);
    }
    resolvedPayloadNodes.push({ id, externalKey: node.externalKey ?? null });
  }
  if (req.mode === 'merge' && req.edges === undefined) {
    // keep base edges
  }
  const nodes = [...resultNodes.values()];
  validateHierarchy(nodes);

  const baseEdgeByTriple = new Map(base.edges.map((edge) => [`${edge.sourceId}|${edge.targetId}|${edge.kind}`, edge]));
  let edges;
  if (req.mode === 'merge' && req.edges === undefined) {
    edges = base.edges.map((edge) => ({ ...edge }));
  } else {
    const payloadEdges = req.edges ?? [];
    edges = payloadEdges.map((edge) => {
      const kind = edge.kind ?? 'related';
      const preserved = req.mode === 'merge'
        ? baseEdgeByTriple.get(`${edge.sourceId}|${edge.targetId}|${kind}`)
        : undefined;
      return {
        id: edge.id ?? preserved?.id ?? makeId('ke'),
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        kind,
      };
    });
  }
  validateEdges(edges, new Set(nodes.map((node) => node.id)));
  return { nodes, edges };
}

function writeSnapshot(db, versionId, nodes, edges) {
  const insertNode = db.prepare(`INSERT INTO knowledge_version_node
    (version_id, node_id, parent_id, sibling_order, title, definition, formula)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const node of orderNodes(nodes)) {
    insertNode.run(versionId, node.id, node.parentId, node.siblingOrder, node.title, node.definition, node.formula);
  }
  const insertEdge = db.prepare(`INSERT INTO standard_edge
    (version_id, edge_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)`);
  for (const edge of edges) {
    insertEdge.run(versionId, edge.id, edge.sourceId, edge.targetId, edge.kind);
  }
}

function applyImport(db, req, system, requestHash, actorUserId) {
  let baseVersion = null;
  if (req.baseVersionId !== null) {
    baseVersion = db.prepare('SELECT * FROM knowledge_version WHERE id = ? AND system_id = ?')
      .get(req.baseVersionId, system.id);
    if (!baseVersion) fail(404, 'RESOURCE_NOT_FOUND', 'baseVersionId not found in this system');
  }
  if (req.mode === 'merge' && !baseVersion) {
    fail(400, 'INVALID_REQUEST', 'baseVersionId is required for merge imports');
  }
  if (baseVersion && baseVersion.status === 'ARCHIVED') {
    fail(409, 'VERSION_CONFLICT', 'baseVersionId is an archived version; import from current or draft');
  }
  if (baseVersion && baseVersion.status === 'PUBLISHED'
    && system.current_version_id !== baseVersion.id) {
    fail(409, 'VERSION_CONFLICT', 'baseVersionId is not the current published version');
  }

  const snapshot = buildImportSnapshot(db, system, req, baseVersion);
  const hash = snapshotHash(snapshot.nodes, snapshot.edges);
  const nextVersionRow = db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM knowledge_version WHERE system_id = ?')
    .get(system.id);
  const versionNumber = Number(nextVersionRow.next);
  const versionId = makeId('kv');
  const createdAt = nowIso();
  const parentVersionId = baseVersion?.id ?? system.current_version_id ?? null;
  db.prepare(`INSERT INTO knowledge_version
    (id, system_id, version, status, parent_version_id, mode, source_kind, source_ref, revision, snapshot_hash, created_at, published_at)
    VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, 1, ?, ?, NULL)`)
    .run(versionId, system.id, versionNumber, parentVersionId, req.mode, req.source.kind, req.source.ref, hash, createdAt);
  writeSnapshot(db, versionId, snapshot.nodes, snapshot.edges);
  if (req.publish) {
    db.prepare(`UPDATE knowledge_version SET status = 'ARCHIVED'
      WHERE system_id = ? AND status = 'PUBLISHED' AND id <> ?`).run(system.id, versionId);
    db.prepare(`UPDATE knowledge_version SET status = 'PUBLISHED', published_at = ? WHERE id = ?`)
      .run(nowIso(), versionId);
    db.prepare('UPDATE knowledge_system SET current_version_id = ? WHERE id = ?').run(versionId, system.id);
  }
  if (!req.dryRun) {
    db.prepare(`INSERT INTO knowledge_import
      (system_id, actor_user_id, idempotency_key, request_hash, version_id, mode, source_kind, source_ref, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(system.id, actorUserId, req.idempotencyKey, requestHash, versionId, req.mode, req.source.kind, req.source.ref, createdAt);
  }
  return {
    versionId,
    versionNumber,
    hash,
    nodes: snapshot.nodes,
    edges: snapshot.edges,
  };
}

// 角色来源（第三轮候选，W4-D25）：HTTP 路径只信任服务端角色解析。
// undefined roleResolver 时回退到本原型 app_user 表；authenticate 返回值里的 role 一律忽略，
// 防止适配层/客户端夹带 role:'admin' 提权。诊断方法（linkAsset 等）的 identity 由测试/服务端直接构造。
async function parseIdentity(request, authenticate, db, roleResolver) {
  const raw = await authenticate(request);
  if (!raw) return null;
  let userId;
  if (typeof raw === 'string') {
    userId = raw;
  } else if (raw && typeof raw === 'object' && typeof (raw.userId ?? raw.id) === 'string') {
    userId = raw.userId ?? raw.id;
  } else {
    return null;
  }
  let role;
  if (typeof roleResolver === 'function') {
    role = await roleResolver(userId, raw);
  } else {
    role = db.prepare('SELECT role FROM app_user WHERE id = ?').get(userId)?.role ?? 'user';
  }
  if (!['user', 'admin', 'readonly'].includes(role)) role = 'user';
  return { userId, role };
}

// RC2-B02：个人可访问的学科 = 代码内置学科（尚未发布也不伪造正文）或本人 user_subject 清单内的学科。
// 仅用于把“目录未发布”表达为显式 409；普通未知学科仍返回 404，不泄露其他用户清单。
function hasPersonalSubject(db, identity, subjectId) {
  if (typeof subjectId !== 'string') return false;
  if (findBuiltinSubject(subjectId)) return true;
  if (!identity || typeof identity.userId !== 'string' || !identity.userId) return false;
  return Boolean(db.prepare('SELECT 1 AS present FROM user_subject WHERE user_id = ? AND subject_key = ?')
    .get(identity.userId, subjectId));
}

// subjectAccess 为可选的目录权限适配器（同步，返回 boolean）。拒绝时按“不存在”404 处理，避免泄露目录/体系存在性。
function resolveReadContext(db, url, identity, subjectAccess) {
  const params = parseQuery(url, ['subjectId', 'systemId', 'version']);
  let system = null;
  let requestedSubjectId = null;
  if (params.systemId !== undefined) {
    if (!isId(params.systemId)) fail(400, 'INVALID_REQUEST', 'systemId is invalid');
    system = db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(params.systemId) ?? null;
    if (system && params.subjectId !== undefined
      && resolveSubjectKey(db, params.subjectId) !== system.subject_id) {
      fail(404, 'RESOURCE_NOT_FOUND', 'system and subject do not match');
    }
    if (system) requestedSubjectId = system.subject_id;
  } else {
    const rawSubjectId = params.subjectId ?? 'math-limits';
    if (typeof rawSubjectId !== 'string' || !SUBJECT_RE.test(rawSubjectId)) {
      fail(400, 'INVALID_REQUEST', 'subjectId is invalid');
    }
    const subjectId = resolveSubjectKey(db, rawSubjectId);
    requestedSubjectId = subjectId;
    system = db.prepare('SELECT * FROM knowledge_system WHERE subject_id = ? AND is_active = 1')
      .get(subjectId) ?? null;
  }
  if (!system) {
    const deniedByAccess = typeof subjectAccess === 'function'
      && requestedSubjectId !== null && !subjectAccess(identity, requestedSubjectId);
    if (!deniedByAccess && requestedSubjectId !== null
      && hasPersonalSubject(db, identity, requestedSubjectId)) {
      fail(409, 'CATALOG_NOT_PUBLISHED', 'subject catalog is not published');
    }
    fail(404, 'RESOURCE_NOT_FOUND', 'knowledge system not found');
  }
  if (typeof subjectAccess === 'function' && !subjectAccess(identity, system.subject_id)) {
    fail(404, 'RESOURCE_NOT_FOUND', 'knowledge system not found');
  }
  let versionRow = null;
  if (params.version !== undefined) {
    if (!/^[1-9][0-9]*$/.test(params.version)) fail(400, 'INVALID_REQUEST', 'version must be a positive integer');
    versionRow = db.prepare('SELECT * FROM knowledge_version WHERE system_id = ? AND version = ?')
      .get(system.id, Number(params.version)) ?? null;
  } else if (system.current_version_id) {
    versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(system.current_version_id) ?? null;
  }
  if (!versionRow) {
    if (params.version === undefined && hasPersonalSubject(db, identity, system.subject_id)) {
      fail(409, 'CATALOG_NOT_PUBLISHED', 'subject catalog is not published');
    }
    fail(404, 'RESOURCE_NOT_FOUND', 'knowledge version not found');
  }
  if (identity.role !== 'admin' && versionRow.status === 'DRAFT') {
    fail(404, 'RESOURCE_NOT_FOUND', 'knowledge version not found');
  }
  return { system, versionRow };
}

function validateCatalogOperation(operation, index) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    fail(400, 'INVALID_REQUEST', `operations[${index}] must be an object`);
  }
  if (!isId(operation.nodeId)) fail(400, 'INVALID_REQUEST', `operations[${index}].nodeId is invalid`);
  if (!('title' in operation) && !('parentId' in operation) && !('order' in operation)) {
    fail(400, 'INVALID_REQUEST', `operations[${index}] needs title, parentId or order`);
  }
  if ('title' in operation && (typeof operation.title !== 'string' || !operation.title.trim() || operation.title.length > 200)) {
    fail(400, 'INVALID_REQUEST', `operations[${index}].title must be 1..200 chars`);
  }
  if ('parentId' in operation && operation.parentId !== null && !isId(operation.parentId)) {
    fail(400, 'INVALID_REQUEST', `operations[${index}].parentId must be null or a node id`);
  }
  if ('order' in operation && (!Number.isInteger(operation.order) || operation.order < 0 || operation.order > 1000000)) {
    fail(400, 'INVALID_REQUEST', `operations[${index}].order must be a non-negative integer`);
  }
}

export function createKnowledgeService(
  db, { authenticate, roleResolver, subjectAccess, canonicalMistakeReader, errorEnvelope = 'w4' } = {},
) {
  if (typeof authenticate !== 'function') throw new TypeError('authenticate function is required');
  if (roleResolver !== undefined && typeof roleResolver !== 'function') {
    throw new TypeError('roleResolver must be a function when provided');
  }
  if (subjectAccess !== undefined && typeof subjectAccess !== 'function') {
    throw new TypeError('subjectAccess must be a function when provided');
  }
  if (canonicalMistakeReader !== undefined && typeof canonicalMistakeReader !== 'function') {
    throw new TypeError('canonicalMistakeReader must be a function when provided');
  }
  if (errorEnvelope !== 'w4' && errorEnvelope !== 'w3') {
    throw new TypeError("errorEnvelope must be 'w4' or 'w3'");
  }
  const envelope = errorEnvelope;

  async function requireAuth(request) {
    const identity = await parseIdentity(request, authenticate, db, roleResolver);
    if (!identity) fail(401, 'SESSION_INVALID', 'authentication required');
    return identity;
  }

  function requireAdmin(identity) {
    if (identity.role !== 'admin') fail(403, 'FORBIDDEN', 'admin role required');
  }

  async function handleImport(request, identity) {
    requireAdmin(identity);
    const body = await readJson(request);
    const req = parseImportRequest(body, request.headers);
    const requestHash = importRequestHash(req);
    db.exec('BEGIN IMMEDIATE');
    try {
      const system = resolveSystemForImport(db, req);
      if (!req.dryRun) {
        const existing = db.prepare(`SELECT * FROM knowledge_import
          WHERE system_id = ? AND actor_user_id = ? AND idempotency_key = ?`)
          .get(system.id, identity.userId, req.idempotencyKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            fail(409, 'IDEMPOTENCY_CONFLICT', 'idempotency key was used with a different import payload');
          }
          const versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(existing.version_id);
          db.exec('ROLLBACK');
          return json(200, {
            data: { replayed: true, systemId: system.id, system: mapSystem(system), version: mapVersion(versionRow) },
          });
        }
      }
      const result = applyImport(db, req, system, requestHash, identity.userId);
      if (req.dryRun) {
        db.exec('ROLLBACK');
        return json(200, {
          data: {
            dryRun: true,
            systemId: system.id,
            plan: {
              mode: req.mode,
              publish: req.publish,
              baseVersionId: req.baseVersionId,
              versionNumber: result.versionNumber,
              nodeCount: result.nodes.length,
              edgeCount: result.edges.length,
              snapshotHash: result.hash,
              validation: 'passed',
            },
          },
        });
      }
      const versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(result.versionId);
      const updatedSystem = db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(system.id);
      db.exec('COMMIT');
      return json(201, {
        data: {
          replayed: false,
          systemId: system.id,
          system: mapSystem(updatedSystem),
          version: mapVersion(versionRow),
          idempotencyKey: req.idempotencyKey,
        },
      });
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }

  async function handleCatalogOperations(request, versionId) {
    const identity = await requireAuth(request);
    requireAdmin(identity);
    const body = await readJson(request);
    if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) {
      fail(400, 'INVALID_REQUEST', 'expectedRevision must be a positive integer');
    }
    if (!Array.isArray(body.operations) || body.operations.length === 0 || body.operations.length > 200) {
      fail(400, 'INVALID_REQUEST', 'operations must contain 1..200 items');
    }
    body.operations.forEach(validateCatalogOperation);
    const seenNodes = new Set();
    for (const operation of body.operations) {
      if (seenNodes.has(operation.nodeId)) fail(400, 'INVALID_REQUEST', 'duplicate operation nodeId');
      seenNodes.add(operation.nodeId);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(versionId);
      if (!versionRow) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge version not found');
      if (versionRow.status !== 'DRAFT') fail(409, 'VERSION_IMMUTABLE', 'published or archived versions are immutable');
      if (versionRow.revision !== body.expectedRevision) {
        fail(409, 'VERSION_CONFLICT', 'expectedRevision does not match the current draft revision');
      }
      const snapshot = loadSnapshot(db, versionId);
      const byId = new Map(snapshot.nodes.map((node) => [node.id, { ...node }]));
      for (const operation of body.operations) {
        const node = byId.get(operation.nodeId);
        if (!node) fail(404, 'RESOURCE_NOT_FOUND', `node not found in draft version: ${operation.nodeId}`);
        if ('title' in operation) node.title = operation.title.trim();
        if ('parentId' in operation) node.parentId = operation.parentId ?? null;
        if ('order' in operation) node.siblingOrder = operation.order;
      }
      const nodes = [...byId.values()];
      validateHierarchy(nodes, { parentMissingCode: 'CATALOG_PARENT_INVALID', parentMissingStatus: 409 });
      validateEdges(snapshot.edges, new Set(nodes.map((node) => node.id)));
      const updatedHash = snapshotHash(nodes, snapshot.edges);
      // 整版重写时父子自引用 FK 的检查顺序不确定；在事务内延迟到提交时校验。
      db.exec('PRAGMA defer_foreign_keys = ON');
      db.prepare('DELETE FROM standard_edge WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM knowledge_version_node WHERE version_id = ?').run(versionId);
      writeSnapshot(db, versionId, nodes, snapshot.edges);
      const updated = db.prepare(`UPDATE knowledge_version SET revision = revision + 1, snapshot_hash = ?
        WHERE id = ? AND revision = ? AND status = 'DRAFT'`)
        .run(updatedHash, versionId, body.expectedRevision);
      if (updated.changes !== 1) fail(409, 'VERSION_CONFLICT', 'draft revision changed concurrently');
      const nextRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(versionId);
      db.exec('COMMIT');
      return json(200, { data: { version: mapVersion(nextRow) } });
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  async function handlePublish(request, versionId) {
    const identity = await requireAuth(request);
    requireAdmin(identity);
    const body = await readJson(request);
    if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) {
      fail(400, 'INVALID_REQUEST', 'expectedRevision must be a positive integer');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(versionId);
      if (!versionRow) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge version not found');
      if (versionRow.status !== 'DRAFT') fail(409, 'VERSION_IMMUTABLE', 'only DRAFT versions can be published');
      if (versionRow.revision !== body.expectedRevision) {
        fail(409, 'VERSION_CONFLICT', 'expectedRevision does not match the current draft revision');
      }
      const snapshot = loadSnapshot(db, versionId);
      validateHierarchy(snapshot.nodes);
      validateEdges(snapshot.edges, new Set(snapshot.nodes.map((node) => node.id)));
      if (snapshot.nodes.length === 0) fail(400, 'INVALID_REQUEST', 'cannot publish an empty version');
      const system = db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(versionRow.system_id);
      db.prepare(`UPDATE knowledge_version SET status = 'ARCHIVED'
        WHERE system_id = ? AND status = 'PUBLISHED' AND id <> ?`).run(system.id, versionId);
      db.prepare(`UPDATE knowledge_version SET status = 'PUBLISHED', published_at = ?, revision = revision + 1
        WHERE id = ? AND status = 'DRAFT' AND revision = ?`)
        .run(nowIso(), versionId, body.expectedRevision);
      db.prepare('UPDATE knowledge_system SET current_version_id = ? WHERE id = ?').run(versionId, system.id);
      const nextRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(versionId);
      db.exec('COMMIT');
      return json(200, { data: { version: mapVersion(nextRow), system: mapSystem(db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(system.id)) } });
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  async function handleVersions(request, identity) {
    const url = new URL(request.url);
    const params = parseQuery(url, ['systemId']);
    if (params.systemId === undefined) fail(400, 'INVALID_REQUEST', 'systemId is required');
    if (!isId(params.systemId)) fail(400, 'INVALID_REQUEST', 'systemId is invalid');
    const system = db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(params.systemId);
    if (!system) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge system not found');
    const rows = db.prepare('SELECT * FROM knowledge_version WHERE system_id = ? ORDER BY version DESC').all(system.id);
    const visible = identity.role === 'admin' ? rows : rows.filter((row) => row.status !== 'DRAFT');
    return json(200, {
      data: {
        systemId: system.id,
        currentVersionId: system.current_version_id ?? null,
        versions: visible.map(mapVersion),
      },
    });
  }

  async function handleRequest(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    try {
      if (path === '/api/v1/knowledge/imports') {
        if (method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only POST is allowed', envelope);
        const identity = await requireAuth(request);
        return await handleImport(request, identity);
      }
      if (path === '/api/v1/knowledge/versions') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only GET is allowed', envelope);
        const identity = await requireAuth(request);
        return await handleVersions(request, identity);
      }
      if (path === '/api/v1/knowledge/subjects') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only GET is allowed', envelope);
        return json(200, { data: { subjects: listSubjects(await requireAuth(request)) } });
      }
      if (path === '/api/v1/knowledge/my-subjects') {
        if (method === 'GET') {
          return json(200, { data: listMySubjects(await requireAuth(request)) });
        }
        if (method === 'POST') {
          const identity = await requireAuth(request);
          const body = await readJson(request);
          const result = addMySubject(identity, body);
          return json(result.created ? 201 : 200, { data: result });
        }
        return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only GET and POST are allowed', envelope);
      }
      if (path === '/api/v1/knowledge/my-subjects/current') {
        if (method !== 'PUT') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only PUT is allowed', envelope);
        const identity = await requireAuth(request);
        const body = await readJson(request);
        return json(200, { data: selectMySubject(identity, body) });
      }
      if (path === '/api/v1/knowledge/personal-assets') {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only GET is allowed', envelope);
        return json(200, { data: readPersonalAssets(await requireAuth(request), {
          subjectId: url.searchParams.get('subjectId'),
        }) });
      }
      let match = path.match(/^\/api\/v1\/knowledge\/versions\/([^/]+)\/(catalog-operations|publish)$/);
      if (match) {
        const versionId = decodeURIComponent(match[1]);
        if (!isId(versionId)) return errorResponse(404, 'RESOURCE_NOT_FOUND', undefined, envelope);
        if (method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only POST is allowed', envelope);
        if (match[2] === 'catalog-operations') return await handleCatalogOperations(request, versionId);
        return await handlePublish(request, versionId);
      }
      match = path.match(/^\/api\/v1\/knowledge(?:\/([^/]+))?$/);
      if (match) {
        if (method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only GET is allowed', envelope);
        const identity = await requireAuth(request);
        const context = resolveReadContext(db, url, identity, subjectAccess);
        if (match[1] === undefined) {
          return json(200, {
            data: buildGraphDto(db, identity, context.system, context.versionRow, canonicalMistakeReader),
          });
        }
        const nodeId = decodeURIComponent(match[1]);
        if (!isId(nodeId)) return errorResponse(404, 'RESOURCE_NOT_FOUND', undefined, envelope);
        const graph = buildGraphDto(db, identity, context.system, context.versionRow, canonicalMistakeReader);
        const node = graph.nodes.find((item) => item.id === nodeId);
        if (!node) return errorResponse(404, 'RESOURCE_NOT_FOUND', 'knowledge node not found in this version', envelope);
        return json(200, { data: node });
      }
      return errorResponse(404, 'RESOURCE_NOT_FOUND', 'route not found', envelope);
    } catch (error) {
      if (error instanceof KnowledgeServiceError) {
        return errorResponse(error.status, error.code, error.message, envelope);
      }
      // 认证适配层（auth-adapters.mjs）可在凭据冲突/CSRF 校验失败时抛出带 status+code 的 AuthAdapterError。
      if (error && Number.isInteger(error.status) && typeof error.code === 'string') {
        return errorResponse(error.status, error.code, error.message, envelope);
      }
      throw error;
    }
  }

  // 学科映射登记（原型诊断接口，未新增正式 HTTP 契约，待 W4-D21 签核）。
  // 仅管理员可登记；映射表维护本地 subject key 与 W3 Subject.id 的对应，不改写任一体系的 subject_id。
  function registerSubjectRef(identity, input = {}) {
    if (!identity || typeof identity.userId !== 'string' || !identity.userId) {
      fail(401, 'SESSION_INVALID', 'authentication required');
    }
    if (identity.role !== 'admin') fail(403, 'FORBIDDEN', 'admin role required');
    const { subjectKey, w3SubjectId, displayName = null, unit = null } = input;
    if (typeof subjectKey !== 'string' || !SUBJECT_RE.test(subjectKey)) {
      fail(400, 'INVALID_REQUEST', 'subjectKey is invalid');
    }
    if (typeof w3SubjectId !== 'string' || !isId(w3SubjectId)) {
      fail(400, 'INVALID_REQUEST', 'w3SubjectId is invalid');
    }
    if (displayName !== null && (typeof displayName !== 'string' || displayName.length > 200)) {
      fail(400, 'INVALID_REQUEST', 'displayName must be a string <= 200 chars');
    }
    if (unit !== null && (typeof unit !== 'string' || unit.length > 64)) {
      fail(400, 'INVALID_REQUEST', 'unit must be a string <= 64 chars');
    }
    if (BUILTIN_SUBJECTS.some((item) => item.subjectId === w3SubjectId && item.subjectId !== subjectKey)) {
      fail(409, 'SUBJECT_MAPPING_CONFLICT', 'a builtin subject key cannot be used as a W3 alias for another subject');
    }
    const existingByKey = db.prepare('SELECT * FROM subject_ref WHERE subject_key = ?').get(subjectKey);
    const existingByW3 = db.prepare('SELECT * FROM subject_ref WHERE w3_subject_id = ?').get(w3SubjectId);
    if ((existingByKey && existingByKey.w3_subject_id !== w3SubjectId)
      || (existingByW3 && existingByW3.subject_key !== subjectKey)) {
      fail(409, 'SUBJECT_MAPPING_CONFLICT', 'subject key or W3 subject id is already mapped to another value');
    }
    const aliasCollision = db.prepare(`SELECT 1 AS present FROM subject_ref
      WHERE (subject_key = ? OR w3_subject_id = ?)
        AND NOT (subject_key = ? AND w3_subject_id = ?)`)
      .get(w3SubjectId, subjectKey, subjectKey, w3SubjectId);
    if (aliasCollision) {
      fail(409, 'SUBJECT_MAPPING_CONFLICT', 'subject key and W3 subject id collide with another mapping alias');
    }
    const systemUsingAlias = db.prepare('SELECT id FROM knowledge_system WHERE subject_id = ?').get(w3SubjectId);
    if (systemUsingAlias && systemUsingAlias.subject_id !== subjectKey) {
      // w3SubjectId 已被当作某个体系的本地 key 使用；再把它映射到别的本地 key 会造成解析歧义。
      fail(409, 'SUBJECT_MAPPING_CONFLICT', 'w3SubjectId is already used as a local subject key');
    }
    if (existingByKey) {
      db.prepare(`UPDATE subject_ref SET display_name = ?, unit = ? WHERE subject_key = ?`)
        .run(displayName, unit, subjectKey);
    } else {
      db.prepare(`INSERT INTO subject_ref(subject_key, w3_subject_id, display_name, unit, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(subjectKey, w3SubjectId, displayName, unit, nowIso());
    }
    return { subjectKey, w3SubjectId, displayName, unit };
  }

  // 个人资产-标准节点关联（原型诊断接口，不新增 HTTP 契约）。
  // 资产内容/列表 API 仍待正式个人资产 API（W4-B.T01-权限矩阵.md 待决策项），此处只验证关联语义：
  // 只能为本人资产建立关联；跨账号 403/404、跨目录允许（同科目）、跨科目 409、重复关联幂等、已归档 409。
  function requirePersonalAsset(identity, input = {}) {
    if (!identity || typeof identity.userId !== 'string' || !identity.userId) {
      fail(401, 'SESSION_INVALID', 'authentication required');
    }
    if (identity.role === 'readonly') {
      fail(403, 'FORBIDDEN', 'readonly role cannot modify personal assets');
    }
    if (Object.hasOwn(input, 'userId') && input.userId !== identity.userId) {
      fail(403, 'FORBIDDEN', 'cannot modify personal assets for another account');
    }
    const { kind, assetId } = input;
    if (kind !== 'mistake' && kind !== 'note') {
      fail(400, 'INVALID_REQUEST', 'kind must be mistake or note');
    }
    if (!isId(assetId)) fail(400, 'INVALID_REQUEST', 'assetId is invalid');
    const asset = db.prepare('SELECT * FROM asset WHERE user_id = ? AND kind = ? AND id = ?')
      .get(identity.userId, kind, assetId);
    if (!asset) fail(404, 'RESOURCE_NOT_FOUND', 'personal asset not found for this account');
    return asset;
  }

  // 隔离候选的只读投影：仅返回当前隔离 W4 SQLite 内本人已保存的记录，用于
  // 验证页面读取与权限边界。尚未接入 W3 权威资产表，不构成正式真源或 API 签核。
  function readPersonalAssets(identity, { subjectId } = {}) {
    if (!isId(subjectId)) fail(400, 'INVALID_REQUEST', 'subjectId is required');
    if (typeof canonicalMistakeReader === 'function') {
      // 联合候选的唯一错题真源：W3 AccountMistake + 人工确认的节点关系。
      // 此模式不返回 W4 隔离夹具的错题/笔记/理解，避免同一用户看到两套资产。
      const alias = db.prepare('SELECT subject_key FROM subject_ref WHERE w3_subject_id = ?').get(subjectId);
      const localSubjectId = alias ? alias.subject_key : subjectId;
      const canonical = readCanonicalMistakes(db, identity, { subject_id: localSubjectId }, canonicalMistakeReader);
      const currentNodeIds = currentNodeIdsForSubject(localSubjectId);
      return {
        subjectId: localSubjectId,
        assets: canonical.rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          status: 'saved',
          nodeIds: row.nodeIds,
          ...(row.kind === 'mistake' ? {} : { text: row.text }),
          ...(row.kind === 'note' && typeof row.title === 'string' ? { title: row.title } : {}),
          ...(row.kind === 'note' && Array.isArray(row.attachmentIds) ? { attachmentIds: row.attachmentIds } : {}),
          graphState: row.nodeIds.length === 0 ? 'unlinked'
            : row.nodeIds.some((nodeId) => currentNodeIds.has(nodeId)) ? 'linked' : 'off_graph',
          offCurrentGraph: row.nodeIds.length > 0 && !row.nodeIds.some((nodeId) => currentNodeIds.has(nodeId)),
        })),
      };
    }
    const rows = db.prepare(`SELECT a.kind, a.id, a.subject_id
      FROM asset a
      WHERE a.user_id = ? AND a.subject_id = ? AND a.saved = 1 AND a.archived = 0
      ORDER BY a.created_at, a.kind, a.id`).all(identity.userId, subjectId);
    const links = db.prepare(`SELECT node_id FROM asset_node
      WHERE user_id = ? AND kind = ? AND asset_id = ? ORDER BY node_id`);
    const assets = rows.map((row) => ({
      id: row.id,
      kind: row.kind === 'note' ? 'note' : 'mistake',
      status: 'saved',
      nodeIds: links.all(identity.userId, row.kind, row.id).map((link) => link.node_id),
    }));
    const understanding = db.prepare(`SELECT pu.id, pu.node_id, pu.body
      FROM personal_understanding pu
      JOIN standard_node n ON n.id = pu.node_id
      JOIN knowledge_system s ON s.id = n.system_id
      WHERE pu.user_id = ? AND s.subject_id = ? AND pu.saved = 1
        AND length(trim(pu.body)) > 0
        AND EXISTS (SELECT 1 FROM knowledge_version_node kvn WHERE kvn.node_id = n.id)
      ORDER BY pu.id`).all(identity.userId, subjectId);
    for (const row of understanding) {
      assets.push({ id: row.id, kind: 'understanding', status: 'saved', nodeIds: [row.node_id], text: row.body });
    }
    return { subjectId, assets };
  }

  // 隔离候选的只读学科入口，供 Android 切换学科。正式目录授权仍待签核。
  function listSubjects(identity) {
    return db.prepare(`SELECT s.subject_id AS subjectId, s.name AS systemName,
        r.display_name AS displayName, r.unit AS unit
      FROM knowledge_system s LEFT JOIN subject_ref r ON r.subject_key = s.subject_id
      WHERE s.is_active = 1 AND s.current_version_id IS NOT NULL
      ORDER BY s.subject_id`).all()
      .filter((row) => typeof subjectAccess !== 'function' || subjectAccess(identity, row.subjectId))
      .map((row) => ({
        subjectId: row.subjectId,
        displayName: row.displayName ?? row.systemName,
        unit: row.unit ?? '',
      }));
  }

  // RC2-B02：个人学科清单。只读写 user_subject（按 user_id 隔离），不写 knowledge_system /
  // knowledge_version / standard_node，也不改 app_user.role；目录正文仍只能由管理员导入发布。
  function requireSubjectIdentity(identity) {
    if (!identity || typeof identity.userId !== 'string' || !identity.userId) {
      fail(401, 'SESSION_INVALID', 'authentication required');
    }
  }

  function publishedSubjectSystem(subjectId) {
    return db.prepare(`SELECT s.id, s.current_version_id, v.version
        FROM knowledge_system s
        JOIN knowledge_version v ON v.id = s.current_version_id AND v.system_id = s.id
       WHERE s.subject_id = ? AND s.is_active = 1 AND v.status = 'PUBLISHED'`).get(subjectId) ?? null;
  }

  function isKnownCatalogSubject(subjectId) {
    return Boolean(findBuiltinSubject(subjectId)) || Boolean(publishedSubjectSystem(subjectId));
  }

  function normalizePersonalSubjectId(input) {
    const subjectId = input && typeof input === 'object' && !Array.isArray(input) ? input.subjectId : undefined;
    if (typeof subjectId !== 'string' || !SUBJECT_RE.test(subjectId)) {
      fail(400, 'INVALID_REQUEST', 'subjectId is invalid');
    }
    return resolveSubjectKey(db, subjectId);
  }

  function listMySubjects(identity) {
    requireSubjectIdentity(identity);
    const memberships = db.prepare('SELECT subject_key, is_selected FROM user_subject WHERE user_id = ?')
      .all(identity.userId);
    const memberByKey = new Map(memberships.map((row) => [row.subject_key, row]));
    const systems = db.prepare(`SELECT s.id, s.subject_id, s.name, s.is_active, s.current_version_id, s.created_at,
        v.status AS version_status, v.version AS version_number, r.display_name AS ref_display_name
      FROM knowledge_system s
      LEFT JOIN knowledge_version v ON v.id = s.current_version_id
      LEFT JOIN subject_ref r ON r.subject_key = s.subject_id
      ORDER BY s.created_at, s.id`).all();
    const systemsBySubject = new Map();
    for (const row of systems) {
      const list = systemsBySubject.get(row.subject_id) ?? [];
      list.push(row);
      systemsBySubject.set(row.subject_id, list);
    }
    const keys = BUILTIN_SUBJECTS.map((item) => item.subjectId);
    for (const key of [...memberByKey.keys()].sort()) {
      if (!keys.includes(key)) keys.push(key);
    }
    const accessAllowed = (subjectId) => typeof subjectAccess !== 'function'
      || subjectAccess(identity, subjectId);
    const subjects = keys.map((subjectId) => {
      const builtin = findBuiltinSubject(subjectId);
      const member = memberByKey.get(subjectId);
      const rows = systemsBySubject.get(subjectId) ?? [];
      const allowed = accessAllowed(subjectId);
      const published = rows.find((row) => allowed && row.is_active === 1 && row.current_version_id
        && row.version_status === 'PUBLISHED') ?? null;
      const anySystem = rows.find((row) => row.is_active === 1) ?? rows[0] ?? null;
      return {
        subjectId,
        displayName: builtin
          ? builtin.displayName
          : (published?.ref_display_name ?? anySystem?.ref_display_name ?? anySystem?.name ?? subjectId),
        builtin: Boolean(builtin),
        added: Boolean(member),
        selected: member?.is_selected === 1,
        catalogStatus: published ? 'published' : 'unpublished',
        systemId: published ? published.id : null,
        versionId: published ? published.current_version_id : null,
        version: published ? Number(published.version_number) : null,
      };
    });
    const selected = memberships.find((row) => row.is_selected === 1);
    return { current: selected?.subject_key ?? null, subjects };
  }

  function addMySubject(identity, input = {}) {
    requireSubjectIdentity(identity);
    const subjectId = normalizePersonalSubjectId(input);
    if (!isKnownCatalogSubject(subjectId)) fail(404, 'SUBJECT_NOT_FOUND', 'subject is not available');
    const result = db.prepare(`INSERT OR IGNORE INTO user_subject(user_id, subject_key, added_at, is_selected)
      VALUES (?, ?, ?, 0)`).run(identity.userId, subjectId, nowIso());
    return { subjectId, added: true, created: Number(result.changes) === 1 };
  }

  function selectMySubject(identity, input = {}) {
    requireSubjectIdentity(identity);
    const subjectId = normalizePersonalSubjectId(input);
    const membership = db.prepare('SELECT is_selected FROM user_subject WHERE user_id = ? AND subject_key = ?')
      .get(identity.userId, subjectId);
    if (!membership) {
      if (isKnownCatalogSubject(subjectId)) fail(409, 'SUBJECT_NOT_ADDED', 'subject has not been added');
      fail(404, 'SUBJECT_NOT_FOUND', 'subject not found');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      // 先清空该用户旧选中项，再选中目标；单条 CASE 更新可能先给目标行写 1 而撞部分唯一索引。
      db.prepare('UPDATE user_subject SET is_selected = 0 WHERE user_id = ? AND subject_key <> ?')
        .run(identity.userId, subjectId);
      db.prepare('UPDATE user_subject SET is_selected = 1 WHERE user_id = ? AND subject_key = ?')
        .run(identity.userId, subjectId);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
      throw error;
    }
    return { current: subjectId };
  }

  function linkAsset(identity, input = {}) {
    const asset = requirePersonalAsset(identity, input);
    if (asset.archived === 1) {
      fail(409, 'ASSET_ARCHIVED', 'archived personal asset cannot be linked to knowledge nodes');
    }
    const { kind, assetId, nodeId } = input;
    if (!isId(nodeId)) fail(400, 'INVALID_REQUEST', 'nodeId is invalid');
    // 只允许关联到至少进入过一个版本快照的标准节点；孤立 standard_node 不可挂个人资产。
    const node = db.prepare(`SELECT n.id, s.subject_id
      FROM standard_node n JOIN knowledge_system s ON s.id = n.system_id
      WHERE n.id = ? AND EXISTS (
        SELECT 1 FROM knowledge_version_node kvn WHERE kvn.node_id = n.id
      )`).get(nodeId);
    if (!node) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge node not found in any version');
    // 跨目录允许：只要求同科目；不同知识体系但同 subject 的节点也可关联。
    if (asset.subject_id !== node.subject_id) {
      fail(409, 'ASSET_NODE_SUBJECT_MISMATCH', 'personal asset subject does not match knowledge node subject');
    }
    const result = db.prepare(`INSERT OR IGNORE INTO asset_node
      (user_id, kind, asset_id, node_id, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(identity.userId, kind, assetId, nodeId, nowIso());
    return {
      userId: identity.userId,
      kind,
      assetId,
      nodeId,
      linked: true,
      created: result.changes === 1,
    };
  }

  // 资产-节点解除关联（仅本人；不存在/不属于本人按同一 404 处理，重复解除幂等返回 removed:false）。
  function unlinkAsset(identity, input = {}) {
    requirePersonalAsset(identity, input);
    const { kind, assetId, nodeId } = input;
    if (!isId(nodeId)) fail(400, 'INVALID_REQUEST', 'nodeId is invalid');
    const result = db.prepare(`DELETE FROM asset_node
      WHERE user_id = ? AND kind = ? AND asset_id = ? AND node_id = ?`)
      .run(identity.userId, kind, assetId, nodeId);
    return {
      userId: identity.userId,
      kind,
      assetId,
      nodeId,
      unlinked: true,
      removed: result.changes === 1,
    };
  }

  // 归档/恢复资产（候选语义，W4-D24）：归档保留既有 node 关联，图谱统计（saved 且未归档）不计入；
  // 归档后不允许新建关联；恢复后可继续使用既有/新增关联。saved 与 archived 正交，均不改内容。
  function setAssetArchived(identity, input = {}, archived) {
    const asset = requirePersonalAsset(identity, input);
    if (asset.archived === (archived ? 1 : 0)) {
      return { userId: identity.userId, kind: input.kind, assetId: input.assetId, archived, changed: false };
    }
    const result = db.prepare(`UPDATE asset SET archived = ?, revision = revision + 1
      WHERE user_id = ? AND kind = ? AND id = ?`)
      .run(archived ? 1 : 0, identity.userId, input.kind, input.assetId);
    return {
      userId: identity.userId,
      kind: input.kind,
      assetId: input.assetId,
      archived,
      changed: result.changes === 1,
      revision: asset.revision + (result.changes === 1 ? 1 : 0),
    };
  }

  function archiveAsset(identity, input = {}) {
    return setAssetArchived(identity, input, true);
  }

  function restoreAsset(identity, input = {}) {
    return setAssetArchived(identity, input, false);
  }

  // 删除资产：仅本人；asset_node 由 FK ON DELETE CASCADE 级联删除，返回删除的关联条数供审计。
  function deleteAsset(identity, input = {}) {
    requirePersonalAsset(identity, input);
    const removedLinks = Number(db.prepare(`SELECT COUNT(*) AS count FROM asset_node
      WHERE user_id = ? AND kind = ? AND asset_id = ?`)
      .get(identity.userId, input.kind, input.assetId).count);
    const result = db.prepare('DELETE FROM asset WHERE user_id = ? AND kind = ? AND id = ?')
      .run(identity.userId, input.kind, input.assetId);
    return {
      userId: identity.userId,
      kind: input.kind,
      assetId: input.assetId,
      deleted: result.changes === 1,
      removedLinks,
    };
  }

  // 版本回滚（候选语义，W4-D23）：不复活旧版本、不改写历史；以目标历史快照创建一个新的 DRAFT
  // （source.kind='restore', source.ref=目标版本 id），parent 指向当前已发布版本，再走既有 publish CAS 流程。
  // 失败时整体回滚，不留下半个版本（依赖 BEGIN IMMEDIATE + 单个事件循环内同步执行）。
  function restoreVersionAsDraft(identity, input = {}) {
    if (!identity || typeof identity.userId !== 'string' || !identity.userId) {
      fail(401, 'SESSION_INVALID', 'authentication required');
    }
    requireAdmin(identity);
    const { versionId } = input;
    if (!isId(versionId)) fail(400, 'INVALID_REQUEST', 'versionId is invalid');
    const idempotencyKey = input.idempotencyKey;
    if (idempotencyKey !== undefined
      && (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200)) {
      fail(400, 'INVALID_REQUEST', 'idempotencyKey must be a string of 8..200 chars');
    }
    const requestHash = idempotencyKey === undefined
      ? null
      : sha256(canonical({ operation: 'restore', versionId }));
    db.exec('BEGIN IMMEDIATE');
    try {
      const source = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(versionId);
      if (!source) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge version not found');
      const system = db.prepare('SELECT * FROM knowledge_system WHERE id = ?').get(source.system_id);
      if (!system) fail(404, 'RESOURCE_NOT_FOUND', 'knowledge system not found');
      if (idempotencyKey !== undefined) {
        const existing = db.prepare(`SELECT * FROM knowledge_import
          WHERE system_id = ? AND actor_user_id = ? AND idempotency_key = ?`)
          .get(system.id, identity.userId, idempotencyKey);
        if (existing) {
          if (existing.request_hash !== requestHash) {
            fail(409, 'IDEMPOTENCY_CONFLICT', 'idempotency key was used with a different restore target');
          }
          const versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(existing.version_id);
          db.exec('ROLLBACK');
          return { replayed: true, version: mapVersion(versionRow), system: mapSystem(system) };
        }
      }
      const snapshot = loadSnapshot(db, versionId);
      if (snapshot.nodes.length === 0) fail(400, 'INVALID_REQUEST', 'cannot restore an empty version');
      validateHierarchy(snapshot.nodes);
      validateEdges(snapshot.edges, new Set(snapshot.nodes.map((node) => node.id)));
      const hash = snapshotHash(snapshot.nodes, snapshot.edges);
      const versionNumber = Number(db.prepare(
        'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM knowledge_version WHERE system_id = ?',
      ).get(system.id).next);
      const newVersionId = makeId('kv');
      const createdAt = nowIso();
      db.prepare(`INSERT INTO knowledge_version
        (id, system_id, version, status, parent_version_id, mode, source_kind, source_ref, revision, snapshot_hash, created_at, published_at)
        VALUES (?, ?, ?, 'DRAFT', ?, 'replace', 'restore', ?, 1, ?, ?, NULL)`)
        .run(newVersionId, system.id, versionNumber, system.current_version_id ?? null, versionId, hash, createdAt);
      writeSnapshot(db, newVersionId, snapshot.nodes, snapshot.edges);
      if (idempotencyKey !== undefined) {
        db.prepare(`INSERT INTO knowledge_import
          (system_id, actor_user_id, idempotency_key, request_hash, version_id, mode, source_kind, source_ref, created_at)
          VALUES (?, ?, ?, ?, ?, 'replace', 'restore', ?, ?)`)
          .run(system.id, identity.userId, idempotencyKey, requestHash, newVersionId, versionId, createdAt);
      }
      const versionRow = db.prepare('SELECT * FROM knowledge_version WHERE id = ?').get(newVersionId);
      db.exec('COMMIT');
      return { replayed: false, version: mapVersion(versionRow), system: mapSystem(system) };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }

  function currentNodeIdsForSubject(subjectId) {
    return new Set(db.prepare(`SELECT kvn.node_id AS id
      FROM knowledge_version_node kvn
      JOIN knowledge_system s ON s.current_version_id = kvn.version_id
      WHERE s.subject_id = ?`).all(subjectId).map((row) => row.id));
  }

  return {
    handleRequest,
    // 以下方法供隔离测试/诊断使用，不构成正式 HTTP 契约之外的承诺
    linkAsset,
    unlinkAsset,
    archiveAsset,
    restoreAsset,
    deleteAsset,
    registerSubjectRef,
    restoreVersionAsDraft,
    readGraph(identity, { systemId, subjectId, version } = {}) {
      const url = new URL('https://local/api/v1/knowledge');
      if (subjectId !== undefined) url.searchParams.set('subjectId', subjectId);
      if (systemId !== undefined) url.searchParams.set('systemId', systemId);
      if (version !== undefined) url.searchParams.set('version', String(version));
      const context = resolveReadContext(db, url, identity, subjectAccess);
      return buildGraphDto(db, identity, context.system, context.versionRow, canonicalMistakeReader);
    },
    readPersonalAssets,
    readAssetGraphState(subjectId, nodeIds) {
      const alias = db.prepare('SELECT subject_key FROM subject_ref WHERE w3_subject_id = ?').get(subjectId);
      const currentNodeIds = currentNodeIdsForSubject(alias ? alias.subject_key : subjectId);
      return {
        graphState: nodeIds.length === 0 ? 'unlinked'
          : nodeIds.some((nodeId) => currentNodeIds.has(nodeId)) ? 'linked' : 'off_graph',
        offCurrentGraph: nodeIds.length > 0 && !nodeIds.some((nodeId) => currentNodeIds.has(nodeId)),
      };
    },
    listSubjects,
    listMySubjects,
    addMySubject,
    selectMySubject,
  };
}

export const __test = {
  KnowledgeServiceError,
  canonical,
  snapshotHash,
  validateHierarchy,
  orderNodes,
};
