import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createServer, request, type RequestListener } from "node:http";
import { test, type TestContext } from "node:test";
import { createAttachmentHandler } from "../scripts/attachment-gateway.mjs";

const attachment = "/api/v1/attachments/example/content";
const bytes = Buffer.from("attachment content");

async function fixture(t: TestContext, listener: RequestListener, timeoutMs = 1000) {
  async function listen(handler: RequestListener) {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return address.port;
  }

  const upstream = await listen(listener);
  const direct: RequestListener = (_, res) => res.end("direct");
  const port = await listen(createAttachmentHandler(direct, upstream, {
    maxBytes: bytes.length, maxConcurrent: 1, timeoutMs,
  }));
  return `http://127.0.0.1:${port}`;
}

test("attachment gateway emits exact length and hash, preserves auth and bypasses other routes", async (t) => {
  const requests: (string | undefined)[] = [];
  const url = await fixture(t, (req, res) => {
    requests.push(req.headers.authorization ?? req.headers.cookie);
    if (req.headers.authorization === "Bearer foreign") {
      res.writeHead(404, { "cache-control": "private, no-store" });
      res.end("not found");
    } else {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "private, no-store" });
      res.write(bytes.subarray(0, 2));
      res.end(bytes.subarray(2));
    }
  });
  for (const headers of [{ authorization: "Bearer owner" }, { cookie: "session=owner" }]) {
    const response = await fetch(url + attachment, { headers: new Headers(Object.entries(headers)) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(createHash("sha256").update(Buffer.from(await response.arrayBuffer())).digest(),
      createHash("sha256").update(bytes).digest());
  }
  const denied = await fetch(url + attachment, { headers: { authorization: "Bearer foreign" } });
  assert.equal(denied.status, 404);
  assert.equal(await denied.text(), "not found");
  const invalid = request(url + attachment, { headers: { "content-length": "1" } });
  invalid.end("x");
  const [invalidReply] = await once(invalid, "response");
  invalidReply.resume();
  assert.equal(invalidReply.statusCode, 400);
  assert.equal(await (await fetch(url + "/api/info")).text(), "direct");
  assert.deepEqual(requests, ["Bearer owner", "session=owner", "Bearer foreign"]);
});

test("attachment gateway rejects oversized and encoded upstream success bodies", async (t) => {
  const url = await fixture(t, (req, res) => {
    if (req.url?.includes("encoded")) res.setHeader("content-encoding", "gzip");
    res.write(bytes);
    res.end("x");
  });
  for (const query of ["", "?encoded"]) {
    const response = await fetch(url + attachment + query);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "ATTACHMENT_UNAVAILABLE");
  }
});

test("attachment gateway enforces concurrency and cancels on timeout and disconnect", async (t) => {
  let entered!: () => void;
  let closed!: () => void;
  let started = new Promise<void>((resolve) => { entered = resolve; });
  let released = new Promise<void>((resolve) => { closed = resolve; });
  const url = await fixture(t, (req, res) => {
    if (req.url?.includes("healthy")) {
      res.end(bytes);
      return;
    }
    res.once("close", closed);
    entered();
  }, 750);
  const first = fetch(url + attachment);
  await started;
  const concurrent = await fetch(url + attachment);
  assert.equal(concurrent.status, 503);
  assert.equal(concurrent.headers.get("retry-after"), "1");
  await concurrent.text();
  const timeout = await first;
  assert.equal(timeout.status, 503);
  await timeout.text();
  await released;

  started = new Promise<void>((resolve) => { entered = resolve; });
  released = new Promise<void>((resolve) => { closed = resolve; });
  const client = request(url + attachment);
  client.on("error", () => {});
  client.end();
  await started;
  client.destroy();
  await released;
  const next = await fetch(url + attachment + "?healthy");
  assert.equal(next.status, 200);
  assert.equal(await next.text(), bytes.toString());
});
