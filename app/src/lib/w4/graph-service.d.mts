export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
}

export interface KnowledgeIdentity {
  userId: string;
  role: "user" | "readonly" | "admin";
}

export interface MySubject {
  subjectId: string;
  displayName: string;
  builtin: boolean;
  added: boolean;
  selected: boolean;
  catalogStatus: "published" | "unpublished";
  systemId: string | null;
  versionId: string | null;
  version: number | null;
}

export interface KnowledgeServiceOptions {
  authenticate: (request: Request) => Promise<unknown> | unknown;
  roleResolver?: (userId: string, raw: unknown) => Promise<string> | string;
  subjectAccess?: (identity: KnowledgeIdentity, subjectKey: string) => boolean;
  canonicalMistakeReader?: (userId: string, w3SubjectId: string) => Array<{
    id: string;
    nodeIds: string[];
    kind?: "mistake" | "note" | "understanding";
    text?: string;
    title?: string | null;
    attachmentIds?: string[];
  }>;
  errorEnvelope?: "w4" | "w3";
}

export interface KnowledgeService {
  handleRequest(request: Request): Promise<Response>;
  linkAsset(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  unlinkAsset(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  archiveAsset(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  restoreAsset(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  deleteAsset(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  registerSubjectRef(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  restoreVersionAsDraft(identity: KnowledgeIdentity, input: Record<string, unknown>): unknown;
  readGraph(identity: KnowledgeIdentity, input?: Record<string, unknown>): unknown;
  readPersonalAssets(identity: KnowledgeIdentity, input?: { subjectId?: string }): unknown;
  readAssetGraphState(subjectId: string, nodeIds: string[]): {
    graphState: "linked" | "off_graph" | "unlinked";
    offCurrentGraph: boolean;
  };
  listSubjects(identity: KnowledgeIdentity): unknown;
  listMySubjects(identity: KnowledgeIdentity): { current: string | null; subjects: MySubject[] };
  addMySubject(
    identity: KnowledgeIdentity,
    input?: Record<string, unknown>,
  ): { subjectId: string; added: true; created: boolean };
  selectMySubject(identity: KnowledgeIdentity, input?: Record<string, unknown>): { current: string };
}

export class KnowledgeServiceError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message?: string);
}

export const CROSS_SYSTEM_ASSOCIATION_POLICY: Readonly<{
  status: string;
  editingEnabled: boolean;
  httpRoute: string | null;
  storage: string;
  signoff: string;
}>;

export function createKnowledgeService(
  db: SqliteDatabase,
  options: KnowledgeServiceOptions,
): KnowledgeService;
