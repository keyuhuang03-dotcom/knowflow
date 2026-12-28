# RC2 R2 Android 练习接口

以下接口沿用 `Authorization: Bearer <token>` 与 `X-Expected-User-Id: <User.id>`。JSON 写请求带 `Content-Type: application/json`。练习写操作使用 `Idempotency-Key`，同键仅用于重试相同请求。响应成功体为 `{"data": ...}`，失败体读取 `error.code`。

| 方法及路径（前缀 `/api/v1/practice`） | 请求及处理 |
| --- | --- |
| `GET /question-reviews` | 读取本人题面确认记录。进行中练习引用的来源暂不列出。 |
| `POST /question-reviews` | 提交 `subjectId,catalogVersion,mistakeId,sourceRevision,action`。批准用 `APPROVE`，追加按序排列的 `blocks`（`text` 或 `latex`）及可选私有 `referenceText`。撤回用 `REVOKE`。成功返回确认记录和版本，状态分别为 201、200。当前确认接口每次调用都会记录决定。 |
| `POST /sets/from-mistakes` | 提交 `subjectId,catalogVersion,title,mistakeIds`，接受 1–50 个不重复 ID，按请求顺序返回 201。任一项不合格则整批失败。 |
| `POST /attempts` | 提交 `setId,setRevision`，返回 201 和 `IN_PROGRESS`。 |
| `GET /attempts/{id}` | 恢复保存的题面、作答和状态。 |
| `PUT /attempts/{id}/answers` | 提交 `expectedRevision,answers`。每项包含 `itemId,text,attachmentIds`。 |
| `POST /attempts/{id}/submission` | 提交 `expectedRevision`，成功返回 200 和 `SUBMITTED`。之后从 `GET /attempts/{id}/history` 读取服务端授权的判分和参考。 |
| `POST /attempts/{id}/abandon` | 提交 `expectedRevision`，成功返回 200 和 `ABANDONED`，无提交、判分或回流。 |
| `POST /export-preview`、`POST /exports` | 使用 `setId,setRevision` 绑定题面版本。答案导出须绑定对应的已提交 `attemptId`。 |
| `GET /exports/{id}`、`POST /exports/{id}/retry`、`GET /exports/{id}/content` | 每次重新验证来源及同源练习状态。旧授权格式返回 404，来源不足或同源保护生效返回 409。重试体包含 `expectedRevision`，只接受授权的失败任务。 |

`409 QUESTION_REVIEW_REQUIRED` 引导题面校对或使用重新生成的题集。来源修订或撤回后，已有练习的快照保持原样。`409 PRACTICE_RESOURCE_PROTECTED` 提示用户恢复关联练习，或由用户主动提交、放弃。只有同源练习全部正式结束后才释放保护。应用关闭、网络断开和退出登录均保留练习状态。

`409 REVISION_CONFLICT` 先回读最新版本再决定是否保存。`409 IDEMPOTENCY_CONFLICT` 检查原请求，变更内容须用新操作键。`409 INVALID_STATE` 先回读终态。`404 RESOURCE_NOT_FOUND` 统一提示资源不可用。`401 SESSION_INVALID` 恢复会话后再读。

示例请求体 `{"setId":"set-123","setRevision":1}`，成功后持久化返回的 `data.id`。放弃时发送 `{"expectedRevision":1}`，以响应中的 `data.status` 和 `data.revision` 更新本地状态。参考仓库实际服务端 OpenAPI 位于 `app/src/lib/w5/practice-openapi.json`。

服务端权限控制无法撤回终端此前已下载、截图或缓存的内容。

`POST /attempts` 当前共享契约只有题集标识和版本。现有后端回归分别覆盖普通筛选、材料题集和按错题 ID 批量组卷来源。Android 即时练习、整卷考试、错题重练仍需按各自入口进行联合验收。

题面确认暂时只接受 `text` 和 `latex`。客户端不应把旧图片标记、附件 UUID 或完整 AI JSON 当作已确认公开素材。缺少可审核来源的图片继续受限。现有题面确认接口每次成功写入一条决策记录，客户端不能依赖同键重放旧确认回执。
