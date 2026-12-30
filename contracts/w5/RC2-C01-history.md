# C01 Android 接线候选

GET /api/v1/practice/attempts 使用现有 Bearer 或 Cookie 认证。limit 为 1–50，默认 20。首屏省略 cursor，下一页传上一页返回的 nextCursor；null 表示已到末页。排序为练习 UUID 字典序升序，翻页期间新建练习后可刷新首屏。

响应 data 包含 items 和 nextCursor。每项包含 id、setId、setRevision、revision、status、createdAt、submittedAt。历史数据无可靠时间时返回 null。不包含题面、作答、参考答案或成绩。使用原详情与历史接口打开条目，仍受原账号和活动练习保护。无其他账号查询参数；错误游标、limit 或重复参数返回 400 INVALID_REQUEST。

## Android 验收示例

首屏 GET /api/v1/practice/attempts?limit=1。示例 data 为 {"items":[{"id":"10000000-0000-4000-8000-000000000001","setId":"20000000-0000-4000-8000-000000000001","setRevision":1,"revision":2,"status":"SUBMITTED","createdAt":null,"submittedAt":null}],"nextCursor":null}。

状态为 IN_PROGRESS、SUBMITTED 或 ABANDONED。活动项进入原练习恢复页，已提交项进入原历史页。切换账号时丢弃列表及游标；两个同账号会话应看到相同条目。测试 limit=1、最后一页、非法 cursor 返回 400、其他账号无法通过详情读取同一 ID。客户端可按时间展示，但保持服务端游标顺序请求，每次获取新数据时重新从首屏刷新。
