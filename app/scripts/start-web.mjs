import { once } from "node:events";
import { createServer } from "node:http";
import next from "next";
import { createAttachmentHandler } from "./attachment-gateway.mjs";

const hostname = process.env.HOSTNAME || "0.0.0.0";
const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
process.env.NODE_ENV = "production";
const app = next({ dev: false, hostname, port });
await app.prepare();
const nextHandler = app.getRequestHandler();
const handle = (req, res) => {
  void nextHandler(req, res).catch(() => {
    if (res.headersSent) res.destroy();
    else {
      res.writeHead(500);
      res.end();
    }
  });
};

const upstream = createServer(handle);
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const web = createServer(createAttachmentHandler(handle, upstream.address().port));
web.listen(port, hostname);
await once(web, "listening");
console.log(`KnowFlow listening on ${hostname}:${port}`);

async function stop() {
  await new Promise((resolve) => web.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  await app.close();
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
