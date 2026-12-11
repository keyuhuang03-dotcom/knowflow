import assert from "node:assert/strict";
import { randomUUID, scryptSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("V1.1 authentication with isolated SQLite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "knowflow-v1-test-"));
  process.env.DATABASE_URL = "file:" + join(dir, "isolated.sqlite").replaceAll("\\", "/");
  process.env.W2_AUTH_PROFILE = "integration";
  process.env.APP_ORIGIN = "https://web.example.test";
  process.env.AUTH_USERNAME = "w1-owner";
  process.env.AUTH_SECRET = "synthetic-cookie-secret-for-test-only";
  const salt = "0".repeat(32);
  const legacyPassword = "legacy fixture";
  const legacyHash = "scrypt:" + salt + ":" + scryptSync(legacyPassword, salt, 64).toString("hex");
  process.env.AUTH_PASSWORD_HASH = legacyHash;
  const { prisma } = await import("../src/lib/prisma");
  const { POST: register } = await import("../src/app/api/v1/auth/register/route");
  const tokenRoute = await import("../src/app/api/v1/auth/token/route");
  const session = await import("../src/app/api/v1/auth/session/route");
  const w1 = await import("../src/app/api/auth/login/route");
  const { requestSession } = await import("../src/lib/auth");
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE User (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        examDate DATETIME NOT NULL, createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const sql = await readFile(new URL("../prisma/migrations/20261211090000_w2_auth/migration.sql", import.meta.url), "utf8");
    for (const statement of sql.split(";").map(sql => sql.trim()).filter(Boolean)) {
      await prisma.$executeRawUnsafe(statement);
    }

    const make = (method: string, path: string, headers: HeadersInit = {}, body?: unknown) =>
      new Request("https://web.example.test" + path, { method,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
    const pass = " fixture Long  e\u0301 Password ";
    const signup = (username: string, password = pass, headers: HeadersInit = {}) =>
      register(make("POST", "/api/v1/auth/register", headers, { username, password }));
    const login = (username: string, password = pass, headers: HeadersInit = {}) =>
      tokenRoute.POST(make("POST", "/api/v1/auth/token", headers, { username, password }));
    const bearer = (token: string) => ({ Authorization: "Bearer " + token });
    const get = (token: string, extra: HeadersInit = {}) =>
      session.GET(make("GET", "/api/v1/auth/session", { ...bearer(token), ...extra }));
    const revoke = (token: string, id: string) =>
      session.DELETE(make("DELETE", "/api/v1/auth/session", { ...bearer(token), "X-Expected-User-Id": id }));
    async function expectError(response: Response, status: number, code: string) {
      assert.equal(response.status, status);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal(response.headers.get("Set-Cookie"), null);
      const body = await response.json();
      assert.equal(body.error.code, code);
      assert.match(body.error.requestId, /^[a-f0-9-]{36}$/);
    }

    await expectError(await signup("foo\n"), 400, "INVALID_REQUEST");
    await expectError(await signup("small", "too short"), 400, "INVALID_REQUEST");
    await expectError(await signup("surrogate", "sufficiently long \uD800"), 400, "INVALID_REQUEST");
    await expectError(await signup("byte-capped", "😀".repeat(129)), 400, "INVALID_REQUEST");
    await expectError(await signup("browser", pass, { Origin: "https://web.example.test" }), 403, "ORIGIN_NOT_ALLOWED");
    await expectError(await signup("dual", pass, { Authorization: "Bearer x", Cookie: "knowflow_v1_session=x" }), 401, "SESSION_INVALID");
    await expectError(await signup("W1-Owner"), 409, "USERNAME_UNAVAILABLE");
    const created = await signup("User-A");
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("Set-Cookie"), null);
    const a = (await created.json()).data;
    assert.equal(a.user.name, "知序用户");
    assert.equal(a.tokenType, "Bearer");
    assert.ok(Math.abs(Date.parse(a.expiresAt) - Date.now() - 28800_000) < 3000);
    const bResponse = await signup("user-b");
    assert.equal(bResponse.status, 201);
    const b = (await bResponse.json()).data;
    assert.notEqual(a.user.id, b.user.id);
    await expectError(await signup("USER-A"), 409, "USERNAME_UNAVAILABLE");
    assert.equal((await prisma.$queryRaw<{ count: bigint }[]>`SELECT count(*) AS count FROM User`)[0].count, BigInt(2));
    const secondResponse = await login("USER-A");
    assert.equal(secondResponse.status, 200);
    const second = (await secondResponse.json()).data;
    assert.notEqual(second.accessToken, a.accessToken);
    await expectError(await login("user-a", pass.normalize("NFC")), 401, "INVALID_CREDENTIALS");
    await expectError(await revoke(a.accessToken, b.user.id), 401, "SESSION_INVALID");
    await expectError(await get(a.accessToken, { Cookie: "knowflow_v1_session=invalid" }), 401, "SESSION_INVALID");
    assert.deepEqual((await (await get(a.accessToken, { "X-Expected-User-Id": b.user.id })).json()).data.user, a.user);
    const revocations = await Promise.all([revoke(a.accessToken, a.user.id), revoke(a.accessToken, a.user.id)]);
    assert.deepEqual(revocations.map(value => value.status).sort(), [204, 401]);
    assert.equal(await revocations.find(value => value.status === 204)!.text(), "");
    await expectError(await get(a.accessToken), 401, "SESSION_INVALID");
    assert.equal((await get(second.accessToken)).status, 200);
    assert.equal((await get(b.accessToken)).status, 200);
    await prisma.$executeRaw`UPDATE AccountSession SET expiresAt=0
      WHERE accountId IN (SELECT id FROM Account WHERE userId=${b.user.id})`;
    await expectError(await get(b.accessToken), 401, "SESSION_INVALID");
    await prisma.$executeRaw`UPDATE Account SET disabledAt=CURRENT_TIMESTAMP WHERE userId=${a.user.id}`;
    await expectError(await get(second.accessToken), 401, "SESSION_INVALID");

    const ownerIds = [randomUUID(), randomUUID()];
    for (const [index, name] of ["OldOwner", "OLDOWNER"].entries()) {
      await prisma.$executeRaw`INSERT INTO User (id,name,examDate) VALUES (${ownerIds[index]}, ${name},CURRENT_TIMESTAMP)`;
      await prisma.$executeRaw`INSERT INTO Account (id,userId,loginName,passwordHash)
        VALUES (${randomUUID()},${ownerIds[index]},${name},${legacyHash})`;
    }
    await expectError(await login("oldowner", legacyPassword), 401, "INVALID_CREDENTIALS");
    await expectError(await signup("oldowner"), 409, "USERNAME_UNAVAILABLE");
    const legacyLogin = await login("OldOwner", legacyPassword);
    assert.equal(legacyLogin.status, 200);
    assert.equal((await legacyLogin.json()).data.user.id, ownerIds[0]);
    const upgraded = await prisma.$queryRaw<{ passwordHash: string }[]>`SELECT passwordHash FROM Account WHERE userId=${ownerIds[0]}`;
    assert.match(upgraded[0].passwordHash, /^scrypt-v2:131072:8:1:/);

    const web = await session.POST(make("POST", "/api/v1/auth/session", { Origin: process.env.APP_ORIGIN! },
      { username: "OLDOWNER", password: legacyPassword }));
    assert.equal(web.status, 200);
    const cookie = web.headers.get("Set-Cookie")!.split(";")[0];
    assert.match(cookie, /^knowflow_v1_session=/);
    assert.equal((await session.GET(make("GET", "/api/v1/auth/session", { Cookie: cookie }))).status, 200);
    await expectError(await session.DELETE(make("DELETE", "/api/v1/auth/session", {
      Cookie: cookie, "X-Expected-User-Id": ownerIds[1],
    })), 403, "ORIGIN_NOT_ALLOWED");
    const webLogout = await session.DELETE(make("DELETE", "/api/v1/auth/session", {
      Cookie: cookie, Origin: process.env.APP_ORIGIN!, "X-Expected-User-Id": ownerIds[1],
    }));
    assert.equal(webLogout.status, 204);
    assert.match(webLogout.headers.get("Set-Cookie")!, /Max-Age=0/);

    const w1Login = await w1.POST(make("POST", "/api/auth/login", { Origin: process.env.APP_ORIGIN! },
      { username: "w1-owner", password: legacyPassword }));
    assert.equal(w1Login.status, 200);
    const oldCookie = w1Login.headers.get("Set-Cookie")!.split(";")[0];
    assert.match(oldCookie, /^knowflow_session=/);
    assert.ok(requestSession(make("GET", "/api/subjects", { Cookie: oldCookie })));

    const time = Date.now();
    const end = (Math.floor(time / 900000) + 1) * 900000;
    process.env.AUTH_TRUST_PROXY_IP = "true";
    const { createHash } = await import("node:crypto");
    const limitKey = "login:ip:" + createHash("sha256").update("192.0.2.11").digest("hex");
    await prisma.$executeRaw`INSERT INTO AuthAttemptWindow (key,expiresMs,count) VALUES (${limitKey},${BigInt(end)},29)`;
    const rate = await Promise.all([
      login("unknown-1", pass, { "x-knowflow-client-ip": "192.0.2.11" }),
      login("unknown-2", pass, { "x-knowflow-client-ip": "192.0.2.11" }),
    ]);
    assert.deepEqual(rate.map(value => value.status).sort(), [401, 429]);
    const throttled = rate.find(value => value.status === 429)!;
    assert.ok(Number(throttled.headers.get("Retry-After")) > 0);
    await expectError(throttled, 429, "RATE_LIMITED");
    const registerEnd = (Math.floor(Date.now() / 3600000) + 1) * 3600000;
    const registerKey = "register:name:" + createHash("sha256").update("capped-name").digest("hex");
    await prisma.$executeRaw`INSERT INTO AuthAttemptWindow (key,expiresMs,count)
      VALUES (${registerKey},${BigInt(registerEnd)},4)`;
    const registerRate = await Promise.all([signup("Capped-Name"), signup("capped-name")]);
    assert.deepEqual(registerRate.map(value => value.status).sort(), [201, 429]);
    await expectError(registerRate.find(value => value.status === 429)!, 429, "RATE_LIMITED");
    await expectError(await register(new Request("https://web.example.test/api/v1/auth/register", {
      method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}",
    })), 415, "UNSUPPORTED_MEDIA_TYPE");
    await expectError(await register(new Request("https://web.example.test/api/v1/auth/register", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: " ".repeat(8193),
    })), 413, "REQUEST_TOO_LARGE");
    await prisma.$executeRaw`DROP TABLE AuthAttemptWindow`;
    await expectError(await login("unavailable"), 503, "SERVICE_UNAVAILABLE");
  } finally {
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
});
