import { createW2BearerAuthenticate } from "../src/lib/w5/shared-material-auth";
import { createSharedMaterialRuntime } from "../../contracts/w5/shared-material-runtime.mjs";

function databaseFile() {
  const url = process.env.DATABASE_URL ?? "";
  if (!url.startsWith("file:")) throw new Error("DATABASE_URL must point to the isolated shared SQLite authority file");
  let file = decodeURIComponent(url.slice("file:".length));
  if (/^\/[A-Za-z]:[\\/]/.test(file)) file = file.slice(1);
  return file;
}

const port = Number(process.env.W5_MATERIAL_PORT ?? "8876");
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid W5_MATERIAL_PORT");
const runtime = createSharedMaterialRuntime({ file: databaseFile(), authenticate: createW2BearerAuthenticate() });
const worker = runtime.startWorker({
  pollMs: Number(process.env.W5_MATERIAL_WORKER_POLL_MS ?? "200"),
  onError: error => process.stderr.write(`[w5-shared-http] ${error instanceof Error ? error.name : "ERROR"}\n`),
});
runtime.server.listen(port, "127.0.0.1", () => process.stdout.write(`[w5-shared-http] isolated material runtime listening on 127.0.0.1:${port}\n`));
const stop = () => {
  worker.stop();
  runtime.server.close(() => runtime.close().then(() => process.exit(0), () => process.exit(1)));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
