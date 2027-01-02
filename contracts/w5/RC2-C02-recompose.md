# C02 Android 候选

GET /api/v1/practice/sets/{id}/status 可传 revision。返回 id、revision、expired、reason、sources。reason 为 null、SET_DELETED 或 QUESTION_REVIEW_REQUIRED。sources 只返回受影响来源的标识和修订。

POST /api/v1/practice/sets/{id}/recompose 需要 Idempotency-Key UUID，正文含 expectedRevision、subjectId 和 catalogVersion。成功 201 返回新题集，原题集不改写。首版只支持全部来源都为错题且可按原序解析的题集。非本人或缺失来源返回 404；版本不符、未审批及其他不可用状态返回相应 409。重放同键同载荷返回同一新卷，异载荷冲突；新卷审批失效后按现有保护重新授权。
