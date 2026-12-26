# W5-B.T07 错题回流首版（2026-12-25）

产品确认：主动加入，仅最新人工 INCORRECT，同账号同源去重、不覆盖个人编辑，保留来源版本，不修改已提交作答或判分历史。W3 AccountMistake 为唯一权威正文，W4 读取最新数据。本候选继承 PR #22 `2999f3c8408601e6d0adc8ba4ab87c872dd7cda3`，独立分支，未部署/合并。

## Android 接线合同

`POST /api/v1/practice/attempts/{id}/mistakes`

- `Authorization: Bearer <session>`、`X-Expected-User-Id: <W3 User.id>`、`Idempotency-Key: <UUID>`、`Content-Type: application/json`。
- `id` 为已提交 attempt ID；仅显示在最新 `gradingStates` 为 `MANUAL_GRADED` 且 `outcome=INCORRECT` 的题目。实际归属和最新判分由服务端独立验证，不能在请求中传 outcome/owner/正文。
- `judgmentRevision` 从 `/attempts/{id}/history` 的该题最后一条 `grades` 读取；`attemptRevision` 从已提交 attempt 读取。
- `subjectId` 为 W3 canonical Subject.id（W4 graph 有 `w3SubjectId` 时使用它，否则 `subjectId`），`catalogVersion` 为 W4 当前 graph `versionId`（不是版本号）；选择 1–3 个真实稳定 `nodeIds`。W5 Material 原题快照没有目录字段，必须显式选择，不能猜测版本。服务端校验目录当前版本、W3/W4 节点、所属学科及未归档状态；对已有错题不修改其原关系。

```json
{
  "itemId": "source-question-id",
  "attemptRevision": 3,
  "judgmentRevision": 2,
  "subjectId": "math",
  "catalogVersion": "current-version-id",
  "nodeIds": ["limits.continuity"]
}
```

成功：201 首次新建；200 已有记录（新 key 或不同练习中同源题），同 key 同请求按原响应重放（包括原 201）。响应示例（ID/版本均为示例）：

```json
{"data":{"mistakeId":"canonical-w3-id","created":true,"provenance":{"source":{"kind":"question-set","id":"material-set-id","revision":1},"itemId":"source-question-id","setId":"practice-set-id","setRevision":2,"attemptId":"attempt-id","attemptRevision":3,"judgmentId":"manual-grade-id","judgmentRevision":2,"referenceRevision":1,"subjectId":"math","catalogVersion":"current-version-id","nodeIds":["limits.continuity"]}}}
```

`created=false`：展示已加入，不修改已有错题资料；保存后刷新已有 W3 错题列表、W4 图谱及首页，不需要新资产表。网络超时保留相同幂等键，不能每次重试自动换 key。切换题目或新操作使用新 key。

| HTTP | code | 客户端处理 |
|--|--|--|
| 400 | INVALID_REQUEST | 修正字段/节点选择 |
| 401 | SESSION_INVALID | 重新认证或取消 |
| 404 | RESOURCE_NOT_FOUND | 资源不存在或不属于当前账号 |
| 409 | MISTAKE_NOT_ELIGIBLE | 最新人工判分不是 INCORRECT（自动错误也不允许） |
| 409 | REVISION_CONFLICT | 重读最新作答、判分再确认 |
| 409 | IDEMPOTENCY_CONFLICT | 同 key 改了内容，确认新操作后换 key |
| 409 | CATALOG_SCOPE_INVALID | 刷新目录并重新选择 |
| 409 | INVALID_STATE | 尚未提交，不能回流 |
| 409 | MISTAKE_HISTORY_RETAINED | 原错题逻辑删除，不自动复活（继承 W3 历史保护） |
| 503 | SERVICE_UNAVAILABLE | 保留原 key，稍后重试 |

## 存储规则与兼容性

- Material 稳定 question.id 为同源标识（同一问题跨 Material 题集及 revision/练习去重）；来自 W3 的练习直接返回原 AccountMistake.id。不同识别任务重新生成的问题 id 不做模糊语义合并。
- W3 事务中写入 AccountMistake、节点关联、既有 AccountMistakeConfirmation（内部独立 source/request key）及初建 AccountMistakeHistory。重复仅记录请求确认，不覆盖错题/错因/笔记/作答/原历史。W5 idempotency receipt 保留每次返回的 provenance，W3 初建历史含完整原题 blocks、原作答、判分说明及来源；原题图 ID 保留在快照，W3 文本正文仅显示图片引用占位，未扩展 W3 图文渲染。
- W5 先持有自己的事务锁，再进行短 W3 `BEGIN IMMEDIATE`；W3 source+request receipt 同事务持久化，防止 W3 提交后 W5 操作记录保存失败造成重复。未引入跨库分布式事务；W5 记录尚未提交的异常窗口中若人工判断/目录已变，可能需要重新确认，仍不会重复写入。W4 只读，保持现有 canonical source 配置。无新增 schema/migration。
- W3 未新增/修改普通接口；W3 正常编辑/删除规则不变。不得通过此入口恢复已逻辑删除的错题。已成功的原请求重放只返回原收据，不会重新写入。

## 验证

```sh
cd app
npm run build -- --webpack
W5_T07_ONLY=1 node scripts/w5-next-practice-http-check.mjs
node --import tsx --test tests/w5-t07.test.ts tests/w5-practice-final.test.ts tests/w4-w3-canonical-chain.test.ts
```

隔离 HTTP 使用真实 Next 生产构建、真实账号守卫、临时合成 W3/W4/W5 DB，测试 201/200、同键冲突、并发去重、笔记与历史不变、非法/不合格判分、跨账号 404、作答历史不变、W3 资产重投影。W4 实际 graph 路由级回归另验证 canonical 列表、节点/首页计数、映射与另一账号不受影响。`W5_T07_ONLY=1` 只跳过 A4 渲染这一非本次专项；默认脚本仍完整执行原 A4 检查。

## Staging 验收（未执行）

仅授权维护者操作：核对当前 PR #22 或继承候选和 W3/W4 实际 DB 路径，检查 W5 服务账号对 W3 canonical SQLite 的必要写权限（含 SQLite journal/目录），不得扩大到其他数据库或以 root 运行。保留 W4 只读，W4 现有 `W4_KNOWLEDGE_ASSET_SOURCE=w3`。在线一致性备份 W3/W5 DB 和配置，不能用覆盖式恢复破坏其他用户的新数据。只切换 W5 release/服务，保持 W3/W4 Worker 和网关路由不变。不要执行 Prisma 迁移。使用两合成账号走真实 HTTPS，检查 201/200/409/404、两账号图谱和首页增量、W3 历史、W5 作答内容不变、正常旧附件和 A4 路由；记录 SHA、时间、状态及脱敏证据。回滚仅切回原 W5 release，保留已成功回流的 canonical 错题正文及历史，不用整库回滚。
