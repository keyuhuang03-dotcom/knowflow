# W5 素材图片实时 AI 工程接线（RC2-B03）

范围：W5 图片资料提题增加一条**默认关闭、显式开启、运维票据驱动**的 `LIVE_AI` 路径，复用 W3 已验证的 DeepSeek 单次调用/预留计费/诊断机制。本文档只描述工程接线与运维步骤；**没有执行过真实付费调用**，验证全部为离线假传输测试。归档回放（`ARCHIVE_REPLAY`）仍是默认且未改变。

## 1. 默认行为（不设任何新环境变量）

- `POST /api/v1/practice/material-jobs` 传 `mode: "LIVE_AI"` 仍返回 `400 LIVE_AI_NOT_ENABLED`，且不产生任务/幂等记录。
- 只有 `W5_MATERIAL_AI_MODE=live-deepseek` 的**服务进程**才接受创建 `LIVE_AI` 任务；创建只写一条 `QUEUED` 任务，不发网络请求。
- 500ms 自动轮询的 `material-runtime` / `processNextJob` / `drain` 只认领 `ARCHIVE_REPLAY`；`LIVE_AI` 任务永远不会被归档 Worker 或路由创建/重试时的触发逻辑处理。
- 不启动独立 Worker，就没有任何实时调用。
- 相关 W3 开关（`W3_AI_MODE`、`W3_AI_LIVE_*`）与本路径相互独立；本路径不读取、不修改它们。

## 2. 文件与数据

| 位置 | 作用 |
|---|---|
| `app/src/lib/w3-ai/deepseek-candidate.mjs` | 抽出共享 `callDeepSeekStructured`：单次 POST、`redirect:"error"`、超时中止、响应上限、usage/诊断校验；W3 题目识别行为不变 |
| `app/src/lib/w5/material-deepseek.mjs` | W5 素材专用工具 `submit_material_result`、提示词、严格校验/规范化、`materialFailureFields` |
| `app/src/lib/w5/material-live.mjs` | 预算初始化/视图、单任务运行器 `runMaterialLiveOne`、租约恢复、预留→结算/未对账 |
| `app/src/lib/w5/003-live-ai.sql`、`app/src/lib/w5/sqlite-candidate.mjs` | 追加式 schema v3：重建 `w5_material_job` 允许 `LIVE_AI` 并保护 provenance，新增 `w5_live_budget`、`w5_live_spend`；打开 v2 库自动迁移 |
| `app/src/lib/w5/material-domain.mjs`、`material-service.mjs` | 模式开关、`recognition.liveAiUsed` 真实来源、归档列与实时来源隔离、实时失败不可重试 |
| `app/src/lib/w5/material-runtime.ts`、`material-route.ts` | 本批未改动；继续只运行归档回放提取器 |
| `app/scripts/w5-material-live-worker.mjs` | 独立运维 Worker（`--once` 或常驻），新环境变量全部以 `W5_` 开头 |
| `app/tests/w5-material-live.test.ts` | 11 个离线测试（假 transport、假 key） |
| `contracts/w5/*` | 同步的契约快照：`dto.ts`、`openapi.json`、`003-live-ai.sql`、`material-*.mjs`、`sqlite-candidate.mjs` |

数据库版本：`PRAGMA user_version` 2 → 3。首次用新代码打开旧库时自动在一个 `BEGIN IMMEDIATE` 中重建任务表并校验外键；`PRAGMA foreign_keys=OFF` 只在迁移窗口内使用。旧归档任务、尝试、题目版本原样保留。**上线前请备份 W5 SQLite 文件**；v3 不做自动降级，回退应用版本前需自行评估/恢复备份。

## 3. 环境变量

服务（Web）进程：

| 变量 | 取值 | 说明 |
|---|---|---|
| `W5_MATERIAL_AI_MODE` | 仅 `live-deepseek` 开启；未设/其它值 | 只影响是否接受创建 `LIVE_AI` 任务；**不**触发调用 |
| `W5_MATERIAL_DB_PATH` | 绝对路径，`.w5.sqlite` 结尾 | 已有变量；默认 `<cwd>/data/w5-material.w5.sqlite`。Worker 必须显式提供绝对路径 |
| `DEEPSEEK_API_KEY` | 运营密钥 | 仅服务端/Worker 环境读取，不入库、不进日志、不入模板；与 W3 live worker 共享同一环境变量名 |

独立 Worker 进程（全部必填，除 `TIMEOUT_MS`）：

| 变量 | 取值 | 说明 |
|---|---|---|
| `W5_MATERIAL_LIVE_ENABLED` | `true` | 缺失或其它值 → `LIVE_AI_DISABLED`，退出码 2，无网络 |
| `W5_MATERIAL_LIVE_AUTHORIZATION_ID` | `/^[a-zA-Z0-9_-]{1,128}$/` | 本次人工审批的票据编号，仅作审计与预留记录，不持久化到环境模板 |
| `W5_MATERIAL_LIVE_AUTHORIZED_JOB_ID` | 同正则 | 本票只授权**这一条** `LIVE_AI` 任务；其它排队任务不会被处理 |
| `W5_MATERIAL_LIVE_AUTHORIZATION_EXPIRES_AT` | epoch 毫秒整数 | 过期后不调用；已入队任务保持 QUEUED |
| `W5_MATERIAL_LIVE_CALL_CAP_MICROS` | 正安全整数 | 单次调用的最大成本（微元），必须先占用预算 |
| `W5_MATERIAL_LIVE_BUDGET_MICROS` | 安全整数且 ≥ cap | 仅首次初始化写入数据库；之后必须与库中 `limit_micros` 完全一致，否则 `LIVE_AI_BUDGET_POLICY_MISMATCH` |
| `W5_MATERIAL_LIVE_TIMEOUT_MS` | 1..20000，默认 15000 | 请求超时；租约 = 超时 + 5000ms |
| `DEEPSEEK_API_KEY` | 非空 | 仅内存使用；Bearer 头发往 `https://api.deepseek.com/chat/completions` |
| `W5_MATERIAL_DB_PATH` | 绝对 `.w5.sqlite` | 与 Web 进程同一个 W5 库 |

启动期错误只输出允许列表错误码（`LIVE_AI_*`、`W5_*`）到 stderr 并以退出码 2 结束；运行期错误只输出 `AI_*`/`LIVE_AI_*` 或 `LIVE_AI_RUN_FAILED`，不打印密钥、图片或上游正文。诊断走 stdout 的 `LIVE_AI_DIAGNOSTIC {json}`（封闭字段：`failure`、`jobId`、`stage`、`httpStatus`、`model`、`finishReason`、usage 计数、`failedFields` 等白名单），另有 `LIVE_AI_JOB_FINALIZED` / `LIVE_AI_AUTHORIZATION_EXPIRED` 标记。

## 4. 受控启用步骤（需明确审批后才可执行真实付费）

1. **不要改仓库或部署模板里的真实密钥**；在目标主机环境/密钥管理里设置。
2. 备份 W5 数据库文件，然后让 Web 进程以 `W5_MATERIAL_AI_MODE=live-deepseek` 重启（首次打开会把库升到 v3）。确认归档回归仍正常。
3. 用户通过正式接口创建一次 `LIVE_AI` 任务（`POST /api/v1/practice/material-jobs`，`Idempotency-Key`），响应 `QUEUED`、`recognition: { mode: "LIVE_AI", liveAiUsed: false, archive: null }`。等待期间不会有任何调用。
4. 运维确认预算、单次上限、超时和目标 job id 后，为**这一条任务**设置上表 Worker 变量（票据只放进程环境，不写文件/工单正文）。
5. 在 `app` 目录执行一次：

   ```powershell
   node --import tsx scripts/w5-material-live-worker.mjs --once
   ```

   - 未设置 `W5_MATERIAL_LIVE_ENABLED=true` → stderr `LIVE_AI_DISABLED`，退出码 2，零网络。
   - 首次运行创建 `w5_live_budget`（`spent_micros=0`）；之后同一数据库换预算额度会被拒绝。
   - 无匹配任务/票据过期返回成功且不调用；`--once` 过期会输出 `LIVE_AI_AUTHORIZATION_EXPIRED`。
   - 不带 `--once` 会每 500ms 轮询，直到票据过期/收到 SIGTERM/SIGINT；仍只处理票据匹配的那一条任务。
6. 完成后从进程环境移除票据和 `W5_MATERIAL_LIVE_ENABLED`；若不再接受新实时任务，去掉 Web 的 `W5_MATERIAL_AI_MODE`。
7. 查看结果：`GET /api/v1/practice/material-jobs/{jobId}`。真实 DeepSeek 结果才有 `recognition.liveAiUsed: true`、`origin: "LIVE_DEEPSEEK"`、`provider: "deepseek"`、`model: "deepseek-flash"`、`uncertainty`，且 `archive` 恒为 `null`、数据库 `archive_id/archive_version` 恒为 NULL。预览仍需人工校对；模型只给图 id/角色/说明，不产出 `attachmentId`，必需插图缺失时任务为 `PARTIAL`（`notices:["POSSIBLE_OMISSIONS"]`）且题目标记 `INCOMPLETE`，可用补图接口补上同账号上传的真实素材。

## 5. 成本门

- 预算以微元整数存于 W5 库 `w5_live_budget`（单行 id=1，`CHECK spent_micros <= limit_micros`）；额度首次写入后不可改，行不可删。`w5_live_spend` 每一次尝试一行，不可删；`attempt` 唯一。
- `runMaterialLiveOne` 只处理 `authorize(candidate)` 返回票据的那一条 `QUEUED` `LIVE_AI` 任务；票据必须匹配 job id、未过期，且携带合法 `callCapMicros`。
- 调用前在事务内校验：预算存在、`spent_micros + callCapMicros <= limit_micros`、租约仍有效；然后把 `reserved_micros=callCapMicros` 写入 `w5_live_spend(state=RESERVED)` 并**先**累加 `spent_micros`，再发起唯一一次 HTTP 请求。失败/超时/响应无效**不退款**，`spent_micros` 永不回减。
- 额度不足 → `AI_BUDGET_DENIED`，不写入 spend、不发请求、不扣费。鉴权失败/输入摘要不符同样在预留前失败。
- 预留后：成功 → `SETTLED`（写 usage 与回复 SHA-256）；任何异常 → `UNRECONCILED`（记录失败码、结算时间），预算仍按 `reserved_micros` 计入已花。未核对的上游费用由运营人工对账，系统不自动冲销。
- 当前没有内置价目表：`callCapMicros` 是运营给出的保守上限，需自行确保它能覆盖 `prompt_tokens/completion_tokens` 的最坏成本。也没有按账号计费/额度；`DEEPSEEK_API_KEY` 是运营级密钥，W3 候选的按账号密钥配置（`W3_AI_CONFIG_MODE=isolated-candidate`）**未**接入本路径。

## 6. 失败状态

| 失败码 | 时机 | spend/预算 |
|---|---|---|
| `LIVE_AI_DISABLED` / `LIVE_AI_CONFIG_INVALID` | Worker 启动（stderr，退出码 2） | 无 |
| `LIVE_AI_BUDGET_POLICY_MISMATCH` / `LIVE_AI_BUDGET_MICROS_INVALID` | 预算初始化 | 无 |
| `AI_NOT_AUTHORIZED` | 票据缺失/格式错误/过期 | 无预留、无扣费 |
| `AI_INPUT_INVALID` | 图片字节长度或 SHA-256 与已存元数据不符、请求参数非法 | 无预留、无扣费 |
| `AI_BUDGET_DENIED` | `spent + cap > limit` 或租约/状态失效 | 无预留、无扣费 |
| `AI_TIMEOUT` / `AI_NETWORK` | 请求超时/中止或网络异常 | `UNRECONCILED`，已计入预算 |
| `AI_RATE_LIMIT` / `AI_UPSTREAM` / `AI_REJECTED` | HTTP 429 / ≥500 / 其它非 2xx | 同上 |
| `AI_INVALID_RESPONSE` | tool call 缺失、JSON/schema 校验失败、usage 不合法、响应超 256 KiB | 同上 |
| `NO_VALID_QUESTIONS` / `EXTRACTION_FAILED` | 模型输出经规范化后无可用题目/结果结构非法 | `UNRECONCILED` |
| `AI_TRANSPORT_FAILED` 或其它未列 `AI_*` | 预留后未知异常 | `UNRECONCILED` |
| `WORKER_INTERRUPTED` | 租约过期后由下一次运行/`recoverExpiredMaterialLive` 收尾：尝试 `LEASE_EXPIRED`，任务 `FAILED` | 预留 spend → `UNRECONCILED`，不退款 |

所有 `LIVE_AI` 失败任务 `failure.retryable=false`，失败提示为“实时AI识别失败，已保留原图和失败记录；付费调用不会自动重试”。`POST material-jobs/{id}/retry` 对 `LIVE_AI` 固定返回 `409 INVALID_STATE`；`abandon` 仍可放弃失败任务。要再次识别必须**新建任务**并重新走一次人工审批与预算预留（从剩余额度扣除）。一次 Worker 运行只对授权任务发一次请求，不自动重发。

## 7. 验证（已实际执行）

在 `app` 目录（Node v22.23.5）：

- `node --import tsx --test tests/w5-material-live.test.ts` → 11/11 通过：默认关闭与归档回放不变；定时归档 Worker 不认领 `LIVE_AI`；授权单次调用、预留先于 I/O、`LIVE_DEEPSEEK` provenance、`archive` 为 null；预算不足/票据过期/摘要不符零调用零扣费；超时、429、无效响应各只调用一次且 `UNRECONCILED`、不可重试；租约丢失/迟到响应 `WORKER_INTERRUPTED`；模型只给必需插图 → `PARTIAL` 且附件不伪造；跨账号隔离；v2→v3 迁移保留旧归档行并校验约束/触发器；Worker 缺开关拒绝启动、`--once` 空库初始化预算且不联网。
- `node --import tsx --test tests/w3-ai-live.test.ts tests/w3-ai-live-diagnostics.test.ts tests/w3-deepseek-candidate.test.ts tests/w3-ai-config.test.ts tests/w5-next-material.test.ts` → 20/20 通过（共享 `callDeepSeekStructured` 抽取后 W3 行为不变）。
- 仓库根目录：`node --test contracts/w5/material-intake.test.mjs` → 13/13 通过；`node contracts/w5/material-http-acceptance.mjs` → 退出码 0（真实回环 HTTP 的归档回放验收，实时模式仍默认 `LIVE_AI_NOT_ENABLED`）。

未验证：任何真实 DeepSeek 请求/扣费、真实密钥、生产部署编排（本批未修改 `compose.yaml`、`container-entrypoint.sh`、`validate-runtime.ts`）、按账号计费或额度、Android 接线、生产环境真实图片。
