# C01 Android 接线候选

GET /api/v1/practice/attempts 使用现有 Bearer 或 Cookie 认证。limit 为 1–50，默认 20。首屏省略 cursor，下一页传上一页返回的 nextCursor；null 表示已到末页。排序为练习 UUID 字典序升序，翻页期间新建练习后可刷新首屏。

响应 data 包含 items 和 nextCursor。每项包含 id、setId、setRevision、revision、status、createdAt、submittedAt。历史数据无可靠时间时返回 null。不包含题面、作答、参考答案或成绩。使用原详情与历史接口打开条目，仍受原账号和活动练习保护。无其他账号查询参数；错误游标、limit 或重复参数返回 400 INVALID_REQUEST。
