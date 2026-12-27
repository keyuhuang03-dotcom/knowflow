import { randomUUID } from "node:crypto";
import { AppError, MAX_IMAGE_BYTES } from "./material-domain.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID = "([A-Za-z0-9_-]{1,64})";
const BASE = "/api/v1/practice";
const routes = [
  { method: "POST", name: "uploadImage", pattern: new RegExp(`^${BASE}/material-images$`) },
  { method: "GET", name: "getImage", pattern: new RegExp(`^${BASE}/material-images/${ID}$`) },
  { method: "GET", name: "getImageContent", pattern: new RegExp(`^${BASE}/material-images/${ID}/content$`) },
  { method: "POST", name: "createJob", pattern: new RegExp(`^${BASE}/material-jobs$`) },
  { method: "GET", name: "getJob", pattern: new RegExp(`^${BASE}/material-jobs/${ID}$`) },
  { method: "POST", name: "retryJob", pattern: new RegExp(`^${BASE}/material-jobs/${ID}/retry$`) },
  { method: "POST", name: "abandonJob", pattern: new RegExp(`^${BASE}/material-jobs/${ID}/abandon$`) },
  { method: "PUT", name: "correctQuestion", pattern: new RegExp(`^${BASE}/material-jobs/${ID}/questions/${ID}$`) },
  { method: "POST", name: "supplementFigure", pattern: new RegExp(`^${BASE}/material-jobs/${ID}/questions/${ID}/figures/${ID}/supplement$`) },
  { method: "POST", name: "createSet", pattern: new RegExp(`^${BASE}/question-sets$`) },
  { method: "GET", name: "getSet", pattern: new RegExp(`^${BASE}/question-sets/${ID}$`) },
  { method: "PUT", name: "updateSet", pattern: new RegExp(`^${BASE}/question-sets/${ID}$`) },
];

export function createMaterialHandler({ service, authenticate, maxImageBytes = MAX_IMAGE_BYTES } = {}) {
  if (typeof service?.uploadImage !== "function" || typeof authenticate !== "function") throw new Error("Material handler requires service and authentication");
  const send = (res, status, body) => {
    if (res.writableEnded) return;
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(body));
  };
  const error = (status, code, message = code) => ({ error: { code, message, requestId: randomUUID() } });
  async function readJson(req, limit) {
    const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "写请求必须使用 application/json");
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new AppError(413, "FILE_TOO_LARGE", "请求体超过当前接口限制");
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new AppError(400, "INVALID_REQUEST", "请求体不是有效 JSON"); }
  }
  return async (req, res) => {
    try {
      let owner;
      try { owner = await authenticate(req); }
      catch { return send(res, 401, error(401, "SESSION_INVALID", "会话无效或已过期")); }
      if (typeof owner !== "string" || !owner) return send(res, 401, error(401, "SESSION_INVALID", "会话无效或已过期"));
      const url = new URL(req.url, "http://localhost");
      const route = routes.find(item => item.method === req.method && item.pattern.test(url.pathname));
      if (!route) return send(res, 404, error(404, "RESOURCE_NOT_FOUND", "接口不存在"));
      const params = route.pattern.exec(url.pathname).slice(1);
      const write = route.method !== "GET";
      const key = req.headers["idempotency-key"];
      if (write && (typeof key !== "string" || !UUID.test(key))) return send(res, 400, error(400, "INVALID_REQUEST", "写请求必须带 UUID Idempotency-Key"));
      const bodyLimit = route.name === "uploadImage" ? Math.ceil(maxImageBytes / 3) * 4 + 131072 : 65536;
      const input = write ? await readJson(req, bodyLimit) : undefined;
      let reply;
      switch (route.name) {
        case "uploadImage": reply = await service.uploadImage(owner, key, input); break;
        case "getImage": reply = await service.getImage(owner, params[0]); break;
        case "getImageContent": {
          const content = await service.getImageContent(owner, params[0]);
          if (!content) return send(res, 404, error(404, "RESOURCE_NOT_FOUND", "图片资料不存在"));
          res.writeHead(200, { "Content-Type": content.mimeType, "Content-Length": content.bytes.length, "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff", "ETag": `"sha256-${content.sha256}"` });
          return res.end(content.bytes);
        }
        case "createJob": reply = await service.createJob(owner, key, input); break;
        case "getJob": reply = await service.getJob(owner, params[0]); break;
        case "retryJob": reply = await service.retryJob(owner, key, params[0], input); break;
        case "abandonJob": reply = await service.abandonJob(owner, key, params[0], input); break;
        case "correctQuestion": reply = await service.correctQuestion(owner, key, params[0], params[1], input); break;
        case "supplementFigure": reply = await service.supplementFigure(owner, key, params[0], params[1], params[2], input); break;
        case "createSet": reply = await service.createSet(owner, key, input); break;
        case "getSet": {
          const raw = url.searchParams.get("revision");
          if (raw !== null && !/^[1-9][0-9]{0,8}$/.test(raw)) throw new AppError(400, "INVALID_REQUEST", "revision 查询参数不合法");
          reply = await service.getSet(owner, params[0], raw === null ? null : Number(raw)); break;
        }
        case "updateSet": reply = await service.updateSet(owner, key, params[0], input); break;
        default: throw new AppError(404, "RESOURCE_NOT_FOUND");
      }
      if (reply[1]?.error) reply[1].error = { ...reply[1].error, requestId: randomUUID() };
      return send(res, reply[0], reply[1]);
    } catch (cause) {
      if (cause instanceof AppError) return send(res, cause.status, error(cause.status, cause.code, cause.message));
      return send(res, 503, error(503, "SERVICE_UNAVAILABLE", "素材提题服务暂不可用"));
    }
  };
}
