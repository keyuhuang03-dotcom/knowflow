export type Revision = number;
export type AssetRef = { kind: 'mistake' | 'question-set' | 'understanding' | 'note'; id: string; revision: Revision };
export type Block = { kind: 'text' | 'latex' | 'image'; value: string };
export type Selection = { subjectId: string; catalogVersion: string; nodeIds: string[]; limit: number };
export type Item = { id: string; blocks: Block[]; source: AssetRef; referenceRevision: Revision };
export type QuestionSet = { id: string; revision: Revision; title: string; items: Item[]; deletedAt?: string };
export type Start = { setId: string; setRevision: Revision };
export type Answer = { itemId: string; text: string; attachmentIds: string[] };
export type Attempt = Start & { id: string; revision: Revision; status: 'IN_PROGRESS' | 'SUBMITTED' | 'ABANDONED'; abandonedAt?: string; items: Item[]; answers: Answer[] };
export type ReviewDecision = { subjectId: string; catalogVersion: string; mistakeId: string; sourceRevision: Revision } &
  ({ action: 'APPROVE'; blocks: Block[]; referenceText?: string } | { action: 'REVOKE' });
export type ApprovedFigure = { id: string; sha256: string };
export type Transition = { expectedRevision: Revision };
export type Save = Transition & { answers: Answer[] };
export type EditSet = Transition & { title: string; itemIds: string[] };
/** Append selected COMPLETE questions from an immutable formal Material set; duplicates are rejected. */
export type ExtendSet = Transition & { materialSetId: string; materialSetRevision: Revision; questionIds: string[] };
export type Outcome = 'CORRECT' | 'INCORRECT' | 'UNDETERMINED';
export type Judgment = Transition & { itemId: string; outcome: Outcome; rationale: string; referenceRevision: Revision };
/** Human-written grade. Supersedes manual revisions only; AUTO history remains retained separately. */
export type Grade = { id: string; attemptId: string; submissionRevision: Revision; revision: Revision; answer: Answer; referenceRevision: Revision; outcome: Outcome; rationale: string; gradingMode: 'MANUAL'; supersedesGradeId?: string };
export type AutoGrade = { id: string; attemptId: string; itemId: string; submissionRevision: Revision; revision: Revision; answer: Answer; referenceRevision: Revision; outcome: 'CORRECT' | 'INCORRECT'; gradingMode: 'AUTO'; reason: 'OBJECTIVE_OPTION_EXACT' };
export type GradingState = { itemId: string; status: 'AUTO_GRADED' | 'MANUAL_GRADED' | 'NEEDS_MANUAL'; outcome: Outcome | null; gradingMode: 'AUTO' | 'MANUAL' | null; referenceRevision: Revision | null; manualOverridesAuto: boolean };
export type Layout = 'FOLLOW_QUESTION' | 'AT_END';
/** Supply scope for authority assets, or setId+setRevision for an immutable snapshot. Do not invent a catalogVersion for snapshots. */
export type ExportRequest = { title: string; scope?: Selection; sections: ('definition' | 'formula' | 'understanding' | 'note' | 'mistake' | 'cause' | 'answer')[]; layout: Layout; setId?: string; setRevision?: Revision; attemptId?: string };
export type ExportSource = { kind: 'authority'; scope: Selection } | { kind: 'question-set'; setId: string; setRevision: Revision; attemptId?: string };
export type ExportJob = { id: string; status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED'; layout: Layout; pageFormat: 'A4_PORTRAIT'; revision?: Revision; source?: ExportSource };
export type ReferenceEdit = Transition & { itemId: string; text: string };
export type Reference = { itemId: string; revision: Revision; text: string };
/** grades=manual history; autoGrades=immutable automatic judgments; gradingStates=final materialized view. */
export type History = { attempt: Attempt; grades: Grade[]; references: Reference[]; autoGrades: AutoGrade[]; gradingStates: GradingState[] };
export type ExportPreview = { title: string; layout: Layout; items: Item[]; references: Reference[]; source: ExportSource };
export type ErrorCode = 'INVALID_REQUEST' | 'SESSION_INVALID' | 'RESOURCE_NOT_FOUND' | 'NO_ELIGIBLE_QUESTIONS' | 'ASSET_RULES_UNAVAILABLE' | 'REVISION_CONFLICT' | 'IDEMPOTENCY_CONFLICT' | 'INVALID_STATE' | 'EXPORT_UNAVAILABLE' | 'SERVICE_UNAVAILABLE'
  | 'FILE_TOO_LARGE' | 'UNSUPPORTED_MEDIA_TYPE' | 'LIVE_AI_NOT_ENABLED' | 'INCOMPLETE_REQUIRED_FIGURES' | 'MISTAKE_NOT_ELIGIBLE' | 'CATALOG_SCOPE_INVALID' | 'MISTAKE_HISTORY_RETAINED';
export type ErrorResponse = { error: { code: ErrorCode; message: string; requestId: string } };
export type Success<T> = { data: T };

// W5-B.T01/T02 素材提题候选契约。所有路径仍位于 /api/v1/practice，归属人来自已认证会话。
export type MaterialJobStatus = 'QUEUED' | 'PROCESSING' | 'PARTIAL' | 'READY' | 'FAILED' | 'ABANDONED';
/** ARCHIVE_REPLAY is the default and only server-internal replay path. LIVE_AI is an operator opt-in. */
export type MaterialRecognitionMode = 'ARCHIVE_REPLAY' | 'LIVE_AI';
export type MaterialImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export type MaterialQuestionStatus = 'COMPLETE' | 'INCOMPLETE';
export type MaterialFigureRole = 'REQUIRED' | 'OPTIONAL';
export type MaterialFigureStatus = 'PRESENT' | 'MISSING';
export type MaterialAnswerStatus = 'PRESENT' | 'MISSING' | 'UNMATCHED';
export type MaterialAttemptStatus = 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'LEASE_EXPIRED';

export type MaterialImage = { id: string; fileName: string; mimeType: MaterialImageMimeType; byteSize: number; sha256: string; createdAt: string };
export type UploadMaterialImage = { fileName: string; mimeType: MaterialImageMimeType; contentBase64: string };
/**
 * `LIVE_AI` is accepted only when the server process was explicitly started with
 * W5_MATERIAL_AI_MODE=live-deepseek. Otherwise it returns LIVE_AI_NOT_ENABLED and creates nothing.
 * Creating a LIVE_AI job only queues it; the archive worker never claims it and no paid call is made
 * until an operator runs the separate live worker with a one-job, one-call authorization ticket.
 */
export type CreateMaterialJob = { attachmentId: string; mode: MaterialRecognitionMode };

export type MaterialBlock = { kind: 'text' | 'latex'; value: string };
export type MaterialOption = { label: string; text: string };
export type MaterialAnswer = { status: MaterialAnswerStatus; text: string };
export type MaterialFigure = {
  id: string; role: MaterialFigureRole; status: MaterialFigureStatus; caption: string;
  /** Present only when status is PRESENT. Must belong to the authenticated owner. */
  attachmentId?: string;
};
export type MaterialQuestionContent = {
  stem: MaterialBlock[]; options: MaterialOption[]; answer: MaterialAnswer;
  analysis: string; figures: MaterialFigure[];
};
export type MaterialQuestionSource = {
  kind: 'material-image'; jobId: string; attachmentId: string; sourceKey: string; page: number; revision: number;
};
export type MaterialQuestion = {
  id: string; revision: number; status: MaterialQuestionStatus;
  /** Server-derived; a client cannot erase missing figure markers or declare them present. */
  reasonCodes: ('REQUIRED_FIGURE_MISSING')[];
  missingRequiredFigureIds: string[]; optionalMissingFigureIds: string[];
  content: MaterialQuestionContent; source: MaterialQuestionSource; createdAt: string;
};
export type MaterialAttempt = {
  attemptNo: number; status: MaterialAttemptStatus; startedAt: string; finishedAt: string | null;
  failureCode: string | null; leaseExpiresAt?: string;
};
export type MaterialJobSource = {
  attachmentId: string; fileName: string; mimeType: MaterialImageMimeType; byteSize: number; sha256: string;
};
export type MaterialJobFailure = { code: string; retryable: boolean; message: string };
export type MaterialRecognition = {
  mode: MaterialRecognitionMode;
  /** True only when an immutable version was produced by the LIVE_DEEPSEEK provider. Replay results are never live AI output. */
  liveAiUsed: boolean;
  /** Only present for ARCHIVE_REPLAY results. It is always null for LIVE_AI jobs. */
  archive: { archiveId: string; archiveVersion: string } | null;
  /** Present only when liveAiUsed is true; describes the paid DeepSeek call that produced the preview. */
  origin?: 'LIVE_DEEPSEEK'; provider?: string; model?: string; uncertainty?: string;
};
export type MaterialJob = {
  id: string; revision: number; status: MaterialJobStatus; mode: MaterialRecognitionMode;
  recognition: MaterialRecognition; source: MaterialJobSource;
  failure: MaterialJobFailure | null; notices: string[]; questions: MaterialQuestion[];
  counts: { activeQuestions: number; completeQuestions: number; incompleteQuestions: number; missingAnswerQuestions: number };
  attempts: MaterialAttempt[]; createdAt: string; updatedAt: string;
};

/** Edits the current preview; figureRoles must cover every current figure id exactly once. */
export type CorrectMaterialQuestion = {
  expectedRevision: number; stem: MaterialBlock[]; options: MaterialOption[]; answer: MaterialAnswer;
  analysis: string; figureRoles: { id: string; role: MaterialFigureRole }[];
};
/** Attach a same-owner uploaded image to one missing figure; the server derives PRESENT status. */
export type SupplementMaterialFigure = { expectedRevision: number; attachmentId: string };
export type ReviseMaterialJob = { expectedRevision: number };
/** Original preview order is kept; selected items must currently be COMPLETE. */
export type CreateFormalQuestionSet = { title: string; jobId: string; expectedJobRevision: number; questionIds: string[] };
/** Creates a new immutable snapshot using each selected question's newest curated revision. */
export type UpdateFormalQuestionSet = { expectedRevision: number; title: string; questionIds: string[] };
export type FormalQuestionSet = {
  id: string; revision: number; status: 'CONFIRMED'; title: string;
  source: { kind: 'material-intake'; jobId: string; jobRevision: number };
  /** Frozen item snapshots, not mutable draft views. */
  items: MaterialQuestion[]; createdAt: string;
};

/** T07: latest manual INCORRECT judgment, immutable submitted attempt, explicit active catalog selection. */
export type MistakeReturn = { itemId: string; attemptRevision: Revision; judgmentRevision: Revision; subjectId: string; catalogVersion: string; nodeIds: string[] };
export type MistakeReturnProvenance = { source: AssetRef; itemId: string; setId: string; setRevision: Revision; attemptId: string; attemptRevision: Revision; judgmentId: string; judgmentRevision: Revision; referenceRevision: Revision; subjectId: string; catalogVersion: string; nodeIds: string[] };
export type MistakeReturnReceipt = { mistakeId: string; created: boolean; provenance: MistakeReturnProvenance };

// RC2-B05 首页知识点复习单。无持久化任务/历史；两步均为已认证本人的只读聚合。
// 来源是当前 PUBLISHED W4 目录与 W3 canonical AccountNote/AccountUnderstanding/AccountMistake。
// 只有 revision=1 的 w5-mistake-return 不可变回执可提供参考答案/解析；普通 W3 错题不得猜测答案。
export type ReviewSheetContentType =
  | 'DEFINITIONS' | 'FORMULAS' | 'PERSONAL_UNDERSTANDINGS' | 'NOTES'
  | 'MISTAKES' | 'MISTAKE_REASONS' | 'ANSWERS_AND_EXPLANATIONS';
export type ReviewSheetAnswerPlacement = 'AFTER_EACH_QUESTION' | 'AT_END';
export type ReviewSheetWarningCode =
  | 'NO_PUBLISHED_DEFINITION' | 'NO_PUBLISHED_FORMULA' | 'NO_PERSONAL_UNDERSTANDING'
  | 'NO_LINKED_NOTES' | 'NO_LINKED_MISTAKES' | 'MISSING_MISTAKE_REASON'
  | 'MISSING_ANSWER_OR_EXPLANATION';
export type ReviewSheetErrorCode =
  | 'REVIEW_SHEET_STALE' | 'REVIEW_SHEET_EMPTY' | 'REVIEW_SHEET_SELECTION_INVALID'
  | 'REVIEW_SHEET_SOURCE_UNAVAILABLE' | 'REVIEW_SHEET_TOO_LARGE';

/** Personal assets are never implicit: NOTES requires explicit non-empty assets.noteIds and MISTAKES requires explicit non-empty assets.mistakeIds. */
export type ReviewSheetRequest = {
  title?: string; // normalized whitespace, max 180 characters; omitted/blank uses a server-generated title
  subjectId: string;
  nodeIds: string[]; // 1..32 distinct published W4 node IDs; output uses canonical catalog DFS order, not request array order
  assets?: { noteIds: string[]; mistakeIds: string[] }; // each 0..200 distinct IDs; non-empty when its content type is selected; [] when not selected; never another owner's IDs
  contentTypes: ReviewSheetContentType[]; // canonical output order is fixed by the server
  answerPlacement?: ReviewSheetAnswerPlacement; // default AFTER_EACH_QUESTION
  handwritingSpace?: boolean; // default false; only allowed when MISTAKES is selected
};
/** PDF call is a second stateless render: pass the digest from the latest preview to prevent stale confirmation. */
export type ReviewSheetPdfRequest = ReviewSheetRequest & { sourceDigest: string };
export type ReviewSheetAnswer = { originalAnswer: string; explanation: string };
export type ReviewSheetBlock = {
  id: string;
  type: 'DEFINITION' | 'FORMULA' | 'PERSONAL_UNDERSTANDING' | 'NOTE' | 'MISTAKE';
  nodeId: string;
  body: string;
  assetId?: string;
  revision?: Revision;
  title?: string;
  linkedNodeIds?: string[];
  personalReason?: string;
  answer?: ReviewSheetAnswer;
  questionNumber?: Revision;
};
export type ReviewSheetWarning = { code: ReviewSheetWarningCode; message: string; nodeId?: string; assetId?: string };
export type ReviewSheetAnswerAppendixEntry = ReviewSheetAnswer & { questionNumber: Revision; assetId: string; nodeId: string };
export type ReviewSheetSection = {
  nodeId: string;
  title: string;
  blocks: ReviewSheetBlock[];
};
export type ReviewSheetPreview = {
  title: string;
  subjectId: string; // canonical W3 Subject.id resolved server-side from the published catalog
  catalogVersionId: string;
  catalogVersion: Revision;
  answerPlacement: ReviewSheetAnswerPlacement;
  handwritingSpace: boolean;
  sections: ReviewSheetSection[];
  answerAppendix: ReviewSheetAnswerAppendixEntry[]; // only for AT_END; answers are absent from MISTAKE blocks
  warnings: ReviewSheetWarning[];
  sourceDigest: string; // 64 lowercase hex; computed from canonical preview content excluding this digest
};
