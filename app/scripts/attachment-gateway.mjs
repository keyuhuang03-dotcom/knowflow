import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { pipeline } from "node:stream/promises";

const hopHeaders = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

function endWithError(res, status, code) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify({ error: { code, message: "请求未完成，请按错误码处理。", requestId: randomUUID() } }));
}

function withoutHopHeaders(headers) {
  const clean = { ...headers };
  for (const key of [...hopHeaders, ...String(headers.connection ?? "").toLowerCase().split(",")]) {
    delete clean[key.trim()];
  }
  return clean;
}

export function createAttachmentHandler(handle, upstreamPort, {
  maxBytes = 10 * 1024 * 1024, maxConcurrent = 4, timeoutMs = 15_000,
} = {}) {
  let active = 0;
  return (req, res) => {
    const pathname = (req.url ?? "").split("?", 1)[0];
    if (req.method !== "GET" || !/^\/api\/v1\/attachments\/[^/]+\/content\/?$/.test(pathname)) {
      return handle(req, res);
    }
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) {
      res.setHeader("connection", "close");
      return endWithError(res, 400, "INVALID_REQUEST");
    }
    if (active >= maxConcurrent) {
      res.setHeader("retry-after", "1");
      return endWithError(res, 503, "SERVICE_UNAVAILABLE");
    }

    active++;
    const headers = withoutHopHeaders(req.headers);
    delete headers["content-length"];
    headers["accept-encoding"] = "identity";
    headers["x-forwarded-proto"] ??= req.socket.encrypted ? "https" : "http";
    if (req.socket.remoteAddress) headers["x-forwarded-for"] ??= req.socket.remoteAddress;
    const upstream = request({
      hostname: "127.0.0.1", port: upstreamPort, path: req.url, headers, agent: false,
    });
    let failed = false;
    const fail = () => {
      if (res.destroyed || failed) return;
      failed = true;
      if (res.headersSent) res.destroy();
      else endWithError(res, 503, "ATTACHMENT_UNAVAILABLE");
    };
    const timer = setTimeout(() => {
      fail();
      upstream.destroy();
    }, timeoutMs);
    res.once("close", () => {
      clearTimeout(timer);
      upstream.destroy();
      active--;
    });
    upstream.on("error", () => fail());
    upstream.on("response", async (reply) => {
      try {
        const responseHeaders = withoutHopHeaders(reply.headers);
        if (reply.statusCode !== 200) {
          res.writeHead(reply.statusCode, responseHeaders);
          await pipeline(reply, res);
          return;
        }

        if (reply.headers["content-encoding"]) throw new Error("Encoded attachment");
        const declared = reply.headers["content-length"];
        const size = declared === undefined ? maxBytes : Number(declared);
        if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) throw new Error("Invalid attachment size");

        // One capped buffer per slot. Hold the slot until the client finishes or disconnects.
        const body = Buffer.allocUnsafe(size);
        let count = 0;
        for await (const chunk of reply) {
          if (chunk.length > size - count) throw new Error("Attachment exceeds limit");
          chunk.copy(body, count);
          count += chunk.length;
        }
        if (!count || (declared !== undefined && count !== size)) throw new Error("Truncated attachment");
        if (res.destroyed || res.writableEnded) return;
        responseHeaders["content-length"] = String(count);
        res.writeHead(200, responseHeaders);
        res.end(body.subarray(0, count));
      } catch {
        reply.destroy();
        fail();
      }
    });
    upstream.end();
  };
}
