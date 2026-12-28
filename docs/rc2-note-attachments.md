# RC2 P0：图片笔记与已上传附件接线（候选）
基线：PR #24，`88dfdc04bbb259e41019a3f08a55d67c03fe7d88`。仅追加正式笔记附件关系，不创建第二套资产/文件、不重传、不修改旧笔记内容。不涉及付费 AI 授权或启用。

## 1. 正式笔记 API（保留原有文字笔记入口）

请求使用 RC2 Staging 的正式 Bearer 会话与 `X-Expected-User-Id`。创建使用稳定的**专属** UUID `Idempotency-Key`（不要复用附件上传/建批的操作键）；网络丢响应时使用同一键和同一内容重发。

```http
POST /api/v1/assets/notes
Authorization: Bearer <session>
X-Expected-User-Id: <User.id>
Idempotency-Key: 11111111-2222-4333-8444-555555555555
Content-Type: application/json
```
```json
{
  "subjectId": "math",
  "title": "纸质笔记",
  "body": "",
  "nodeIds": [],
  "attachmentIds": ["<READY attachmentId 1>", "<READY attachmentId 2>"]
}
```
- `subjectId` 是 W3 规范 Subject.id，不是任意目录 ID；`nodeIds` 可空，可以先保存到待关联，最多32个，同学科活跃节点。
- `attachmentIds` 0–6 个唯一 ID，数组顺序就是页序；仅当前账号 READY PNG/JPEG/WebP 附件。正文可省略、空字符串或空白（规范化为 ""），但正文与图片不得同时为空。标题可省略或 null。
- 201 新建，200 同键同规范化内容回读现有笔记，响应 `{data: NoteView, replayed: boolean}`；同键不同内容（包括不同页序或复用 W2 操作键）409 IDEMPOTENCY_CONFLICT。历史文字创建不带键仍兼容；图片创建必须提供 UUID；RC2 客户端所有笔记创建都应带键。
- 400 INVALID_REQUEST（两者皆空、重复附件、超过6张、无效键）；400 INVALID_SUBJECT/INVALID_KNOWLEDGE_NODE；404 RESOURCE_NOT_FOUND（附件不可用、他人附件或笔记）；401 SESSION_INVALID。已软删除笔记同键重放仍拒绝，不重新创建。失败事务不留操作票据。

```ts
type NoteView = {
  id: string; kind: "note"; subjectId: string; status: "saved";
  title: string | null; body: string; text: string;
  nodeIds: string[]; attachmentIds: string[];
  revision: number; createdAt: string; updatedAt: string;
  // 既有 graphState/offCurrentGraph 字段不变
};
```

- `GET /api/v1/assets/notes/{id}` 以及 `GET /api/v1/assets?subjectId=...` 返回有序 attachmentIds；W4 `GET /api/v1/knowledge/personal-assets?subjectId=...` 的笔记投影也返回 attachmentIds。旧文字笔记返回 []，纯图笔记正文为 ""；Android 不应因 text 为空丢弃笔记。
- `PATCH /api/v1/assets/notes/{id}`：原 CAS `expectedRevision` 保留；attachmentIds 缺省保留原图，传数组完整替换并按数组排序；传 [] 仅在仍有正文时允许。修改后 revision 加一，旧 revision 返回 409 REVISION_CONFLICT；历史中保留当时有序 attachmentIds。旧历史无该字段视作 []。软删除不删附件或历史。
- `GET /api/v1/attachments/{attachmentId}/content` 使用原私有流，200 真实字节、private/no-store、MIME、长度、SHA 校验；另一账号请求 canonical ID 返回404。不要上传相同字节或使用公开 URL。
- `GET /api/v1/operations/{uuid}` 可获取 NOTE_CREATE/NOTE 结果路径；也可直接重放相同创建 POST。
- 迁移仅增加 AccountNoteAttachment 及索引；两组组合外键限制同一 userId；不重建、不清理现有表。应用需先执行增量迁移（独立库演练、备份，获授权后才执行共享 RC2）。W4 只读投影，不复制图片。

## 2. 快速错题
原 `GET /api/v1/intake-jobs/{jobId}` 返回 FILE_CHECK READY 的 attachmentIds。READY 只表示文件核验已完成，不表示题目已经识别。每张已上传图分别用一个新 AI 操作 UUID（保留于本地草稿）调用：
```http
POST /api/v1/ai-intake
Authorization: Bearer <session>
X-Expected-User-Id: <User.id>
Idempotency-Key: <unique UUID for this attachment's AI job>
Content-Type: application/json

{"attachmentId":"<original W2 attachmentId>"}
```
202 首次入队；200 幂等回读；409 同键不同图片；404 非本人或非 READY。轮询 `GET /api/v1/ai-intake/{id}`，进入已有人工校对链。当前 W3 单任务接受一张图，六张图按既有页序各建一个任务，不复用建批键、不重新上传、不重新 FILE_CHECK。归档模式只适用于已有回放样本，对新图不保证可识别。live 模式仍需要服务开关、有效预算及单任务授权，不能仅凭 AI 配置页或 FILE_CHECK READY 就宣称实时识别可用。本变更不打开开关、不发供应商请求。

## 3. 范围
本次不扩大 B05 PDF 内容：纯图片笔记在个人资产中可见；复习单渲染笔记图片另需明确纳入范围。本次 Android 页面、实际 Staging 数据、付费 AI 未操作。
