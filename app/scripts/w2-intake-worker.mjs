import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { open, runOne } from "../src/lib/w2/intake-store.mjs";

const url = process.env.DATABASE_URL;
const root = process.env.W2_PRIVATE_ATTACHMENT_ROOT;
if (!url?.startsWith("file:") || !path.isAbsolute(url.slice(5)) || !root || !path.isAbsolute(root)) {
  throw Error("Configure an absolute SQLite database and private attachment directory");
}
const db = open(url.slice(5));
let active = true;
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { active = false; });
console.log("W2 FILE_CHECK worker started");
try {
  while (active) {
    if (!await runOne(db, root)) await delay(250);
  }
} finally {
  db.close();
}
