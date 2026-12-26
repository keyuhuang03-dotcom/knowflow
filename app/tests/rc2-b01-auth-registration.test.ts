import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Keep this regression independent of auth-v1.test.ts's rate-limit buckets.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
};

test("RC2-B01 registration contract boundaries and two-account session isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-rc2-b01-"));
  const databasePath = join(dir, "isolated.sqlite");
  process.env.DATABASE_URL = "file:" + databasePath.replaceAll("\\", "/");
  process.env.W2_AUTH_PROFILE = "integration";
  process.env.AUTH_TRUST_PROXY_IP = "true";
  process.env.APP_ORIGIN = "https://web.example.test";
  process.env.AUTH_USERNAME = "rc2-reserved";
  process.env.AUTH_SECRET = "synthetic-cookie-secret-for-rc2-test-only";
  const salt = "1".repeat(32);
  process.env.AUTH_PASSWORD_HASH =
    "scrypt:" + salt + ":" + scryptSync("synthetic legacy fixture", salt, 64).toString("hex");
  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const { POST: login } = await import("../src/app/api/v1/auth/token/route");
  const session = await import("../src/app/api/v1/auth/session/route");
  try {
    const migrations = (await readdir(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    const fixture = new DatabaseSync(databasePath);
    try {
      for (const name of migrations) {
        fixture.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"));
      }
    } finally {
      fixture.close();
    }

    const make = (method: string, path: string, headers: HeadersInit = {}, body?: unknown) =>
      new Request("https://web.example.test" + path, {
        method,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
    const signup = (username: string, password: string) =>
      register(make("POST", "/api/v1/auth/register", {}, { username, password }));
    const bearer = (token: string) => ({ Authorization: "Bearer " + token });
    const get = (token: string) => session.GET(make("GET", "/api/v1/auth/session", bearer(token)));
    const revoke = (token: string, userId: string) => session.DELETE(make("DELETE", "/api/v1/auth/session", {
      ...bearer(token), "X-Expected-User-Id": userId,
    }));
    async function error(response: Response, status: number, code: string) {
      assert.equal(response.status, status);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("Set-Cookie"), null);
      const payload = await response.json();
      assert.equal(payload.error.code, code);
      assert.match(payload.error.requestId, /^[a-f0-9-]{36}$/);
    }
    async function created(response: Response) {
      assert.equal(response.status, 201);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("Set-Cookie"), null);
      const data = (await response.json()).data;
      assert.deepEqual(Object.keys(data).sort(), ["accessToken", "expiresAt", "tokenType", "user"]);
      assert.deepEqual(Object.keys(data.user).sort(), ["id", "name"]);
      assert.equal(data.user.name, "知序用户");
      assert.equal(data.tokenType, "Bearer");
      assert.match(data.user.id, /^[a-f0-9-]{36}$/);
      assert.match(data.accessToken, /^[A-Za-z0-9_-]{43}$/);
      assert.ok(Math.abs(Date.parse(data.expiresAt) - Date.now() - 28800_000) < 3000);
      return data as { accessToken: string; expiresAt: string; tokenType: string; user: { id: string; name: string } };
    }

    // Shape, media type and code-point/byte boundaries are rejected before a rate-limit slot is used.
    await error(await register(make("POST", "/api/v1/auth/register", { "Content-Type": "text/plain" }, "x")), 415, "UNSUPPORTED_MEDIA_TYPE");
    await error(await register(make("POST", "/api/v1/auth/register", {}, "{")), 400, "INVALID_REQUEST");
    await error(await register(make("POST", "/api/v1/auth/register", {}, { username: "only-name" })), 400, "INVALID_REQUEST");
    await error(await register(make("POST", "/api/v1/auth/register", {}, { username: "extra-field", password: "x".repeat(15), role: "admin" })), 400, "INVALID_REQUEST");
    for (const [username, password] of [
      ["ab", "a".repeat(15)],
      ["a".repeat(33), "a".repeat(15)],
      ["short-password", "a".repeat(14)],
      ["long-password", "a".repeat(257)],
      ["byte-limit", "😀".repeat(129)],
    ]) await error(await signup(username, password), 400, "INVALID_REQUEST");
    await error(await signup("RC2-RESERVED", "a".repeat(15)), 409, "USERNAME_UNAVAILABLE");

    const min = await created(await signup("r2a", "a".repeat(15)));
    const maxCodePoints = await created(await signup("rc2-max-password", "a".repeat(256)));
    const maxBytes = await created(await signup("u".repeat(32), "é".repeat(256)));
    const minName = await created(await register(make("POST", "/api/v1/auth/register",
      { "Content-Type": "application/json; charset=utf-8" }, { username: "u2c", password: "c".repeat(200) })));
    const accounts = [min, maxCodePoints, maxBytes, minName];
    assert.equal(new Set(accounts.map(account => account.user.id)).size, accounts.length);
    assert.equal(new Set(accounts.map(account => account.accessToken)).size, accounts.length);

    const before = await prisma.$queryRaw<{ users: bigint; accounts: bigint; sessions: bigint }[]>`
      SELECT (SELECT count(*) FROM User) AS users, (SELECT count(*) FROM Account) AS accounts,
        (SELECT count(*) FROM AccountSession) AS sessions`;
    await error(await signup("R2A", "different valid password"), 409, "USERNAME_UNAVAILABLE");
    const after = await prisma.$queryRaw<{ users: bigint; accounts: bigint; sessions: bigint }[]>`
      SELECT (SELECT count(*) FROM User) AS users, (SELECT count(*) FROM Account) AS accounts,
        (SELECT count(*) FROM AccountSession) AS sessions`;
    assert.deepEqual(after, before, "a duplicate registration must not leave a user, account or session");

    for (const account of accounts) {
      const read = await get(account.accessToken);
      assert.equal(read.status, 200);
      assert.deepEqual((await read.json()).data.user, account.user);
    }
    const relogin = await login(make("POST", "/api/v1/auth/token", {}, { username: "RC2-MAX-PASSWORD", password: "a".repeat(256) }));
    assert.equal(relogin.status, 200, "registration and login must use the same ASCII case folding");
    const second = (await relogin.json()).data;
    assert.equal(second.user.id, maxCodePoints.user.id);
    assert.notEqual(second.accessToken, maxCodePoints.accessToken);
    await error(await revoke(min.accessToken, maxCodePoints.user.id), 401, "SESSION_INVALID");
    assert.equal((await get(min.accessToken)).status, 200);
    assert.equal((await get(maxCodePoints.accessToken)).status, 200);
    const out = await revoke(min.accessToken, min.user.id);
    assert.equal(out.status, 204);
    assert.equal(await out.text(), "");
    await error(await get(min.accessToken), 401, "SESSION_INVALID");
    await error(await revoke(min.accessToken, min.user.id), 401, "SESSION_INVALID");
    assert.equal((await get(maxCodePoints.accessToken)).status, 200, "logout only revokes its own session");
    assert.equal((await get(second.accessToken)).status, 200, "other sessions of the same account remain independent");
    assert.equal((await get(maxBytes.accessToken)).status, 200, "another account is unaffected");
  } finally {
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
