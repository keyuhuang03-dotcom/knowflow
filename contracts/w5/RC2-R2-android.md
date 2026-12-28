# RC2 R2 Android 练习接口

以下接口沿用 `Authorization: Bearer <token>` 与 `X-Expected-User-Id: <User.id>`。JSON 写请求带 `Content-Type: application/json`。练习写操作使用 `Idempotency-Key`，同键仅用于重试相同请求。响应成功体为 `{"data": ...}`，失败体读取 `error.code`。

| 方法及路径（前缀 `/api/v1/practice`） | 请求及处理 |
| --- | --- |
| `GET /question-reviews` | 读取本人题面确认记录。进行中练习引用的来源暂不列出。 |
| `POST /question-reviews` | 提交 `subjectId,catalogVersion,mistakeId,sourceRevision,action`。批准用 `APPROVE`，追加按序排列的 `blocks`（`text`、`latex`、`image`）及可选私有 `referenceText`。撤回用 `REVOKE`。成功返回确认记录和版本，状态分别为 201、200。携带操作键时，同一决策重试返回仍有效的原记录。 |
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


## 柯语联调清单

1. 使用已有 Bearer、X-Expected-User-Id 和独立 Idempotency-Key。通过 POST /api/v1/practice/material-images 上传独立绘制或裁剪的安全题图。人工检查整个图片后，将返回的 ID 放入 APPROVE 的 blocks，例如 `{"kind":"image","value":"<material-image-id>"}`。同账号 W2 原附件摘要、提取任务原图及无法核验的 ID 不可用。服务端在确认记录 figures 中保存 id 和 sha256。图片只允许本人读取。
2. 通过 GET /api/v1/attachments/{id}/content 读取，受限时显示校对或恢复练习提示，禁止改试原图 URL。REVOKE 使用新的操作键，重新确认亦需新键。旧确认回执与当前决策不一致时返回 409 QUESTION_REVIEW_REQUIRED。来源修订须重新确认，替换图使用新 ID。校对人员须确认图中没有解答或手写提示。摘要匹配无法判断重新编码或截图中的语义。
3. 后端测试按三种业务场景组织。即时按节点 POST /sets，指定 nodeIds 与 limit。整卷读取选定题集全部 items 并保存全部作答。重练按序 POST /sets/from-mistakes。三者均以 setId、setRevision 调用 POST /attempts。Android 当前实际入口映射待客户端确认，页面、APK、设备联测 NOT RUN。
4. 联调检查审批撤回、同源两版本并存、放弃与提交竞争、退出重登、B 账号拒绝和历史下载失效。历史访问情况 UNKNOWN。后台不能撤回已下载或缓存副本。
