# B04 图片笔记预览与 A4 导出

沿用 POST /api/v1/review-sheets/preview 和 /pdf。图片笔记块新增可选 images 数组，元素为 attachmentId、sha256、mimeType，顺序与笔记一致。纯图笔记的 body 可以为空。Android 预览使用现有认证附件内容接口；PDF 请求继续提交本次预览返回的 sourceDigest。无需外部 URL，也无需放宽 downloadBlocked。

支持 PNG、JPEG 和 WebP。选定笔记的图片累计最多 16 MiB，单图解码最多 1600 万像素。缺失、不可访问、不支持、损坏或超限时返回 422 REVIEW_SHEET_SELECTION_INVALID。活动练习保护返回 409。摘要过期继续返回 409 REVIEW_SHEET_STALE，重新预览后再导出。
