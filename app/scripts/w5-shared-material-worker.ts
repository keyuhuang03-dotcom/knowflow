import { createSharedMaterialRuntime } from "../../contracts/w5/shared-material-runtime.mjs";

function databaseFile() {
  const url = process.env.DATABASE_URL ?? "";
  if (!url.startsWith("file:")) throw new Error("DATABASE_URL must point to the isolated shared SQLite authority file");
  let file = decodeURIComponent(url.slice("file:".length));
  if (/^\/[A-Za-z]:[\\/]/.test(file)) file = file.slice(1);
  return file;
}

const pollMs = Number(process.env.W5_MATERIAL_WORKER_POLL_MS ?? "200");
const runtime = createSharedMaterialRuntime({ file: databaseFile(), authenticate: async () => null });
const worker = runtime.startWorker({
  pollMs,
  maxPerTick: 10,
  onError: error => process.stderr.write(`[w5-shared-worker] ${error instanceof Error ? error.name : "ERROR"}\n`),
});
const stop = () => { worker.stop(); runtime.close().then(() => process.exit(0), () => process.exit(1)); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdout.write("[w5-shared-worker] isolated archive-replay scheduler started\n");
