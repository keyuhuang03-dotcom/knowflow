# W5 共享后端隔离候选

> **当前增量（2026-12-23）：W5-B.T01/T02 图片资料提题与正式题集保存候选。** 独立分支 `codex/w5-bt01-t02-20261223` 以 W3 最新固定候选 `3cccc6172aa734bc1f0c782f2e7036c63152844a` 为基线，将远端 PR #14（`6c6f95a013157c92ccd1785befef187a20e5a457`）的三项 W5 既有变更等价重放，随后追加本批变更。以下 0.1/0.2.0、既有 Android 接线、A4 导出与存储章节是继承的工程基线，不代表本批重新验收或正式关闭；本批证据与剩余签核事项另见交付目录。

后端从 `6b6ef96bf7d4eccd08d43dc9f1f6992e544bcd76` 建立独立分支 `codex/w5-shared-backend`。本批从首批提交 `710e03d0ef33ae80cc1d69bc1f0e043c8ae6061f` 继续。Android 对照版本为 `75800e92181f992065b718b67ef2d2b64743a2b5`。任务与 AC 以 PRD V2.0 修订18、W1–W7 双人任务总表和联合验收检查清单为准。资产接入受 W4 V1.1 产品签核与后端技术确认约束。

## 本批隔离实施

- `server.mjs` 暴露可绑定回环地址的 HTTP 候选和单次 `processExport()`。启动调用方必须显式注入认证和渲染器。正常共享部署仍需把认证接入 W2 会话和账号一致性校验。Mock 独立提供合成令牌。
- `001-isolated.sql` 只由隔离 SQLite 入口执行。使用专用绝对 `*.w5.sqlite` 路径，现有数据库须具有 W5 应用标识和对应版本。W3 和 W4 数据库通过独立只读连接访问。候选可筛选 W3 已确认且链接到 W4 当前发布版本节点的错题。没有签核依据的图外、待关联和其他资产不进入组卷。在联合签核 W3 正式题集存储前，W5 保存自身组卷不可变版本及独立答卷。
- PUT 保存题集新版本，只允许从上一版本重排或移除题目。开始练习、导出时传具体题集版本。GET 题集仍返回最新版本。草稿恢复和历史查询读已固化版本，源错题逻辑删除不改变旧答卷。参考依据从提交后本次练习修订开始记录，修订与人工判分分别保留历史。
- PDF 任务异步领取、失败可重试，带超时接管和提交租约校验。产物与 READY 状态同事务写入 SQLite。浏览器运行文件用独立临时目录，成功和失败均清理。样张采用 Chrome 无界面渲染，生产容器的 Chrome、字体和阅读器验收仍待联调。原始图片和 PDF 历史保留规则未签核，W5 不删除源文件。
- PDF 预览及导出共享题集快照。既有 W3 权威错题表在本候选投影中读取标题与题干正文。数学块、图片和分页测试使用合成夹具。图片下载权限通过同一账号 READY 附件和摘要验证。复杂 W3 结构化图片、原始参考答案及其他复习单板块仍需权威投影映射。

### 0.2.0 候选接口增量

| 路径 | 变化 |
|---|---|
| `PUT /sets/{id}` | 使用 expectedRevision、title 和有序 itemIds 发布新版本 |
| `GET /attempts/{id}/history` | 返回独立答卷、判分历史及当前练习的参考依据修订 |
| `POST /attempts/{id}/references` | 提交后追加参考依据修订 |
| `POST /export-preview` | 使用导出请求结构返回题目、布局和适用参考依据 |
| `POST /exports` | 可选的 setId 和 setRevision 必须成对使用。可选 attemptId 指向同题集版本的已提交答卷 |
| `POST /exports/{id}/retry` | FAILED 任务可用 expectedRevision 重试，初始版本为 1，重试后返回递增版本 |

路径均位于 `/api/v1/practice`。0.1 原有字段仍可用，新增 SERVICE_UNAVAILABLE 属于 HTTP 503。客户端应保留通用 503 处理。正式入库、错题回流和清理契约未冻结，本批没有新增对外写入接口。

回归运行 `node --test contracts/w5/mock.test.mjs contracts/w5/candidate.test.mjs`。设置 W5_BROWSER 为 Chrome 可执行文件路径、W5_KATEX_MODULE 为 KaTeX ESM 文件 URL 可启用真实 PDF 回归。设置 W5_EVIDENCE 为证据目录可保存样张。

### 0.3.0 图片资料提题与正式题集候选

- 所有路径仍位于 `/api/v1/practice`，会话账号是唯一所有者来源。`material-http-handler.mjs` 是候选 HTTP 适配层；`material-server.mjs` 只绑定回环地址并显式注入认证。它尚未挂入正式 Next 路由，也不替代生产 W2 认证、附件存储或权威题集库。
- `POST material-images` 接收 `UploadMaterialImage { fileName, mimeType, contentBase64 }`，仅允许 PNG/JPEG/WebP、20 MiB 内；保留原始字节、SHA-256 与同账号私有读取。`GET material-images/{imageId}` 返回元数据，`GET .../content` 返回原始内容并校验同一账号。
- `POST material-jobs { attachmentId, mode }` 创建稳定任务。默认验收模式仍是 `ARCHIVE_REPLAY`，响应明确 `liveAiUsed:false` 和归档版本。`LIVE_AI` 是显式运营落项：仅当服务进程以 `W5_MATERIAL_AI_MODE=live-deepseek` 启动时才接受创建 `LIVE_AI` 任务（否则 400 `LIVE_AI_NOT_ENABLED` 且不产生任务）；创建只入队，不触发任何付费调用，且自动轮询的归档 Worker 永不认领 `LIVE_AI` 任务。实时调用必须由运维另起独立 Worker 并携带单任务授权票据，见仓库 `docs/w5-material-live-ai.md`。归档回放路径与该开关无关，不会静默改用实时模型。
- `GET material-jobs/{jobId}` 返回 `QUEUED/PROCESSING/PARTIAL/READY/FAILED/ABANDONED`、失败原因、尝试历史、结构化题目及统计。`POST .../retry` 只接受 `FAILED` 且保留历史；`POST .../abandon` 只接受 `FAILED` 并保留原失败原因。Worker 用租约及 CAS 防止过期结果回写。`LIVE_AI` 任务任何失败都不自动重试，`retry` 固定返回 409 `INVALID_STATE`；只有真实 DeepSeek 版本才报告 `recognition.liveAiUsed:true` 及 `origin/provider/model/uncertainty`，且 `archive` 恒为 `null`。
- 题目按稳定 `id + revision` 保存。`PUT .../questions/{questionId}` 提交完整题干、选项、答案、解析、插图角色及 `expectedRevision`；历史版本只追加。`POST .../figures/{figureId}/supplement` 只补同一账号上传的缺失必需图片，不改写旧版本。
- 当前缺图规则：`PRESENT` 只能由服务端验证的真实附件推导；`REQUIRED` 缺失时任务为 `PARTIAL`、题目标记 `INCOMPLETE` 并带 `REQUIRED_FIGURE_MISSING`，阻断正式题集保存。`OPTIONAL` 缺失有独立标记但不阻断。缺少答案可标 `MISSING` 并提示复核，当前不阻断 `COMPLETE` 或正式保存；不得自行添加“必须收严/放松”的产品规则。
- `POST question-sets { title, jobId, expectedJobRevision, questionIds }` 只允许保存同账号当前任务中已人工确认且完整的最新题目快照；`GET question-sets/{id}` 默认读最新版本并可按 `?revision=` 读取旧版本；`PUT` 以 `expectedRevision` 发布新不可变版本。已发布版本保留其题目、来源和修订引用。
- 所有写接口要求 UUID `Idempotency-Key`，同账号、同操作、同规范化输入重放原成功响应，同键不同输入返回 `409 IDEMPOTENCY_CONFLICT`。修订冲突为 `409 REVISION_CONFLICT`，非法状态为 `409 INVALID_STATE`，其他账号资源表现为 `404 RESOURCE_NOT_FOUND`。保存、修订、幂等记录和引用同事务提交，失败不留下半完成版本或关系。
- 真实 HTTP 合成入口：`node contracts/w5/material-http-acceptance.mjs`；单独起回环候选：`node contracts/w5/material-server.mjs`，需显式设置 `W5_MATERIAL_DB_PATH`、`W5_MATERIAL_PORT`、`W5_MATERIAL_SYNTHETIC_TOKENS`。后者仅为隔离测试认证，不得用于正式环境。OpenAPI 与 DTO 同源生成，二者与候选实现一起审阅。
- Android 接线的固定输入是 DTO/OpenAPI 和候选 HTTP；本批未修改 Android 业务页面，也未完成真实设备或生产环境接入。实现时应复用现有私有附件上传、账号世代取消/拒绝旧响应与幂等键工具；用服务端 `id` 作节点/题目稳定标识，以 `revision`/`expectedRevision` 约束编辑和保存，分别处理 `INCOMPLETE_REQUIRED_FIGURES`、`REVISION_CONFLICT`、`IDEMPOTENCY_CONFLICT` 与 `SESSION_INVALID`，不把预览或归档回放显示为实时 AI 结果。

## Android 接入

1. 从仓库根目录运行 `node contracts/w5/mock.mjs`。默认仅监听主机 `127.0.0.1:8875`，可通过 `W5_MOCK_PORT` 更改端口。合成令牌 `mock-alice` 与 `mock-bob` 仅供本机开发测试。设备可由 ADB reverse 接入本机调试代理。共享环境继续使用既有 HTTPS 和证书校验。
2. 以 [OpenAPI](openapi.json) 和 [TypeScript DTO](dto.ts) 为准。用生成器更新 OpenAPI。Android 使用同一账号世代控制响应回写，账号切换后取消或拒绝旧请求结果。正式接入复用 W2 认证和账号一致性校验，所属人始终从会话映射到 User.id。
3. 每个写操作生成 UUID 幂等键。同操作重试沿用 UUID，跨操作更换 UUID。保存答案发送当前练习的完整答案列表，提交和保存携带服务端最后返回的 revision。冲突时回读并提示用户选择，保留本地草稿。首次人工判分使用 expectedRevision 0，后续使用最后返回的判分 revision。
4. 编排从 sets 开始，随后创建独立 attempts。导出按 exports 创建任务、回读状态，再在 READY 时以同账号读取 content。Mock 演示 QUEUED、同键重放、越权和不可用，SQLite 候选有真实渲染任务。错误分支使用 error.code，保留 requestId 供排错。

| HTTP | 候选错误 |
|---|---|
| 400 | INVALID_REQUEST |
| 401 | SESSION_INVALID |
| 404 | RESOURCE_NOT_FOUND，包含其他账号持有的资源 |
| 409 | REVISION_CONFLICT、IDEMPOTENCY_CONFLICT、INVALID_STATE、NO_ELIGIBLE_QUESTIONS |
| 503 | ASSET_RULES_UNAVAILABLE、EXPORT_UNAVAILABLE、SERVICE_UNAVAILABLE |

## 存储与事务候选

| 对象 | 主键、不可变数据及约束 |
|---|---|
| 权威个人资产适配 | 由现有 W3/W4 权威服务解析 `User.id + kind + stableId + revision`。选择按 Subject、目录版本和稳定知识节点 ID 读取当前已确认资产，先隔离后筛选。未确认规则返回 ASSET_RULES_UNAVAILABLE。 |
| 题集与版本 | 复用 W3 题集权威模型，逻辑集合以 owner、setId 定位，版本以 setId、revision 定位。组卷保存确定的题目顺序和来源版本。新编辑发布新版本。 |
| 题目快照 | 保存题干块、公式、选项、图片引用、来源版本和参考答案修订引用。修改来源后既有练习继续读取原快照。 |
| 私有图片引用 | 使用稳定附件 ID 与内容摘要，创建快照时验证同一 User.id、READY 和允许的媒体类型。快照、提交、导出任务保留引用，读取复用私有附件授权，文件清理待签核。 |
| 独立作答与提交 | 每次开始创建独立 attemptId，绑定具体题集版本。作答草稿以 attemptId、itemId 定位并由 revision 做 CAS。提交在同一事务固化原始作答、附件引用、提交版本，状态由 IN_PROGRESS 变为 SUBMITTED。 |
| 参考答案和人工判分 | 参考依据追加不可变修订，本次练习修订默认仅作用于当前练习。判分按 submissionId、itemId 追加修订，记录参考依据版本、原始作答、判定方式、操作者、原因和时间。重批保留既有历史并拒绝失效的基准版本。题目接口仅返回参考版本标识，参考内容的展示时机及历史读取接口留待联合签核。 |
| 错题回流 | 使用 `User.id + submissionId + itemId` 做回流幂等唯一约束，经 W3 权威错题入口按已签核的来源映射关联已有资产。保留个人字段。题目跨练习归并规则及人工覆盖优先级待签核。 |
| 写入幂等 | 同 User.id、同 UUID、同路由目标及规范化输入重放原成功结果。输入不同返回冲突。隔离数据库实现须把幂等记录、版本校验和业务写入纳入同一事务。 |

W3 前置为已确认题目、题集与独立作答关联、私有源文件和权威错题入口。W4 前置为稳定节点、Subject、目录版本和按 User.id 隔离的正式资产读取。已发布版本有保留引用，合成资产仅由 Mock 注入。

## A4 正式导出候选

导出从当前正式学习资产生成不可变版面输入。以资产种类和 ID 去重，合并关联节点标记并省略空白板块。题目保留稳定题号和答案对应关系。FOLLOW_QUESTION 将答案排在题后，AT_END 将答案按题号聚合至末尾。A4 纵向，黑白友好，公式使用受限 LaTeX 渲染，图片使用可权限校验的私有文件。版面要满足长题、长公式和长笔记换页，不截断图片或孤立标题。预览与最终输出须共用冻结的内容和排版输入，手写空间选项、分页规则及预览接口需结合样张签核。导出任务绑定 User.id，产物就绪后使用私有下载，返回 application/pdf。

渲染器联调验证公式、图片、重复资产、空板块、两种答案布局、长内容换页、A4 页面尺寸、下载字节及跨账号拒绝。正式端到端验收需要冻结资产投影及双端预览验收。

## 工时与剩余依赖

任务矩阵保存手册的 19 项工作与 AC。工程排期建议以隔离候选为单位。

| 阶段 | 估时 | 验收 |
|---|---:|---|
| 契约与 Mock | 1 人日 | 两端可并行接线，HTTP 合成回归 |
| 权威来源接入与持久化 | 2 人日 | 隔离 SQLite 验证来源、事务和不可变快照 |
| 作答、判分、回流 | 2 人日 | 并发修订、判分回溯、回流与重试去重 |
| 复习单与 A4 | 2 人日 | 两布局样张、私有下载与分页验证 |
| 双端联调 | 1 人日 | 联合清单的 P0 AC、W3/W4 定向回归 |

估时不计审核等待。Word、整卷考试、手写拍照答案、来源同步、进阶配置、系统打印、AI 总结、离线浏览与自动同步按手册的适用性安排。剩余依赖为 W3/W4 权威存储适配与测试账号、W4 尚未签核的正式资产筛选与回流映射、参考答案可见性和历史访问契约、A4 预览与实际样张。真值 AI 验收需要独立额度授权。
