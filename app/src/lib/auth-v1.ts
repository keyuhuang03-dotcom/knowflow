import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { ACCOUNT_SESSION_COOKIE as cookieName, SESSION_COOKIE } from "./auth";
import { prisma } from "./prisma";
import { BodyReadTimedOut, BodyTooLarge, readBounded } from "./request-guard";

const asciiLogin = /^[A-Za-z0-9_.-]{3,32}$(?![\s\S])/;
const resourceId = /^[A-Za-z0-9_-]{1,128}$/;
const responseHeaders = { "Cache-Control": "private, no-store" };
const v2Prefix = "scrypt-v2:131072:8:1:";
const v2Hash = /^scrypt-v2:131072:8:1:([a-f0-9]{32}):([a-f0-9]{128})$/;
const v1Hash = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/;
let activeKdf = 0;

class AuthFailure extends Error {
  constructor(readonly status: number, readonly code: string, readonly retry?: number) {
    super(code);
  }
}

function fail(status: number, code: string, retry?: number): never {
  throw new AuthFailure(status, code, retry);
}

async function respond(operation: () => Promise<Response>) {
  try { return await operation(); }
  catch (error) {
    const failure = error instanceof AuthFailure ? error :
      error instanceof BodyTooLarge ? new AuthFailure(413, "REQUEST_TOO_LARGE") :
      error instanceof BodyReadTimedOut ? new AuthFailure(408, "BODY_READ_TIMEOUT") :
      new AuthFailure(500, "INTERNAL_ERROR");
    const headers = new Headers(responseHeaders);
    if (failure.retry) headers.set("Retry-After", String(failure.retry));
    if (failure.code === "SESSION_INVALID") headers.set("WWW-Authenticate", "Bearer");
    return Response.json({ error: { code: failure.code, message: "请求未完成，请按错误码处理。", requestId: randomUUID() } },
      { status: failure.status, headers });
  }
}

function cookieValues(req: Request, name: string) {
  return (req.headers.get("cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(name + "=")).map(part => part.slice(name.length + 1));
}

function issuanceChannel(req: Request, web: boolean) {
  const auth = req.headers.has("authorization");
  const cookie = cookieValues(req, cookieName).length + cookieValues(req, SESSION_COOKIE).length;
  if (auth && cookie) fail(401, "SESSION_INVALID");
  const origin = req.headers.get("origin");
  const configured = process.env.APP_ORIGIN;
  const secure = new URL(req.url).protocol === "https:";
  if (!secure || auth || (web ? !configured?.startsWith("https://") || origin !== configured :
    req.headers.has("origin") || req.headers.has("cookie"))) fail(403, "ORIGIN_NOT_ALLOWED");
}

function normalized(name: string) {
  return /^[\x00-\x7f]+$/.test(name) ? name.toLowerCase() : name;
}

async function input(req: Request, registration: boolean) {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    fail(415, "UNSUPPORTED_MEDIA_TYPE");
  }
  const bytes = await readBounded(req, 8192);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { fail(400, "INVALID_REQUEST"); }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 2 || !("username" in body) || !("password" in body)) fail(400, "INVALID_REQUEST");
  const { username, password } = body;
  if (typeof username !== "string" || typeof password !== "string" || !username || !password ||
      /[\uD800-\uDFFF]/u.test(username) || /[\uD800-\uDFFF]/u.test(password) ||
      [...username].length > 100 || [...password].length > 256 ||
      Buffer.byteLength(password) > (registration ? 512 : 768) ||
      (registration && (!asciiLogin.test(username) || [...password].length < 15))) fail(400, "INVALID_REQUEST");
  return { username, password };
}

async function limit(req: Request, username: string, register: boolean) {
  const ip = req.headers.get("x-knowflow-client-ip") ?? "";
  const client = process.env.AUTH_TRUST_PROXY_IP === "true" && isIP(ip) ? ip : "unattributed";
  const width = (register ? 3600 : 900) * 1000;
  const now = Date.now();
  const end = Math.floor(now / width) * width + width;
  const prefix = register ? "register" : "login";
  const bucket = (kind: string, value: string) => prefix + ":" + kind + ":" + createHash("sha256").update(value).digest("hex");
  let counts: number[];
  try {
    counts = await prisma.$transaction(async tx => {
      const increment = async (key: string, max: number) => {
        const rows = await tx.$queryRaw<{ count: number }[]>`
          INSERT INTO AuthAttemptWindow (key, expiresMs, count) VALUES (${key}, ${BigInt(end)}, 1)
          ON CONFLICT(key) DO UPDATE SET
            count = CASE WHEN expiresMs <= ${BigInt(now)} THEN 1
                         ELSE min(count + 1, ${max + 1}) END,
            expiresMs = max(expiresMs, excluded.expiresMs)
          RETURNING count`;
        return rows[0].count;
      };
      const ipCount = await increment(bucket("ip", client), register ? 10 : 30);
      const nameCount = await increment(bucket("name", normalized(username)), register ? 5 : 10);
      await tx.$executeRaw`DELETE FROM AuthAttemptWindow WHERE expiresMs <= ${BigInt(now)}`;
      return [ipCount, nameCount];
    });
  } catch { fail(503, "SERVICE_UNAVAILABLE"); }
  if (counts[0] > (register ? 10 : 30) || counts[1] > (register ? 5 : 10)) {
    fail(429, "RATE_LIMITED", Math.max(1, Math.ceil((end - now) / 1000)));
  }
}

function derive(password: string, salt: Buffer | string, legacy = false) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, {
      N: legacy ? 16384 : 131072, r: 8, p: 1, maxmem: legacy ? 33554432 : 167772160,
    }, (error, key) => error ? reject(error) : resolve(key));
  });
}

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return v2Prefix + salt.toString("hex") + ":" + (await derive(password, salt)).toString("hex");
}

async function kdf<T>(operation: () => Promise<T>) {
  if (activeKdf >= 2) fail(503, "SERVICE_UNAVAILABLE");
  activeKdf++;
  try { return await operation(); }
  finally { activeKdf--; }
}

type Channel = "bearer" | "cookie";
type UserView = { id: string; name: string };
type AccountRow = { id: string; loginName: string; passwordHash: string; disabled: number; userId: string; name: string };

function tokenHash(channel: Channel, token: string) {
  return createHash("sha256").update(channel + "\0" + token).digest("hex");
}

function makeSession(channel: Channel) {
  const token = randomBytes(32).toString("base64url");
  const ttl = process.env.W2_AUTH_PROFILE === "integration" ? 28800 : 604800;
  return { id: randomUUID(), token, hash: tokenHash(channel, token),
    expiresAt: new Date((Math.floor(Date.now() / 1000) + ttl) * 1000).toISOString(), ttl };
}

function issued(user: UserView, session: ReturnType<typeof makeSession>, channel: Channel, status: number) {
  const common = { user, expiresAt: session.expiresAt };
  const headers = new Headers(responseHeaders);
  if (channel === "cookie") {
    headers.set("Set-Cookie", cookieName + "=" + session.token +
      "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + session.ttl);
  }
  return Response.json({ data: channel === "bearer" ?
    { ...common, accessToken: session.token, tokenType: "Bearer" } : common }, { status, headers });
}

export function register(req: Request) {
  return respond(async () => {
    issuanceChannel(req, false);
    const { username, password } = await input(req, true);
    await limit(req, username, true);
    const loginName = normalized(username);
    const legacyName = process.env.AUTH_USERNAME?.trim();
    if (legacyName && normalized(legacyName) === loginName) fail(409, "USERNAME_UNAVAILABLE");
    const passwordHash = await kdf(() => hashPassword(password));
    const session = makeSession("bearer");
    const user = { id: randomUUID(), name: "知序用户" };
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`INSERT INTO User (id, name, examDate) VALUES (${user.id}, ${user.name}, CURRENT_TIMESTAMP)`;
      const accountId = randomUUID();
      const inserted = await tx.$executeRaw`
        INSERT INTO Account (id,userId,loginName,passwordHash)
        SELECT ${accountId},${user.id},${loginName},${passwordHash}
        WHERE NOT EXISTS (SELECT 1 FROM Account WHERE lower(loginName)=${loginName})`;
      if (!inserted) fail(409, "USERNAME_UNAVAILABLE");
      await tx.$executeRaw`INSERT INTO AccountSession (id, accountId, tokenHash, expiresAt)
        VALUES (${session.id}, ${accountId}, ${session.hash}, ${session.expiresAt})`;
    });
    return issued(user, session, "bearer", 201);
  });
}

async function lookup(username: string) {
  const name = normalized(username);
  const matches = await prisma.$queryRaw<AccountRow[]>`
    SELECT a.id,a.loginName,a.passwordHash,a.disabledAt IS NOT NULL AS disabled,a.userId,u.name
    FROM Account a JOIN User u ON u.id=a.userId
    WHERE a.loginName=${username} OR lower(a.loginName)=${name}
    ORDER BY (a.loginName=${username}) DESC LIMIT 2`;
  if (matches[0]?.loginName === username) return matches[0];
  if (/^[\x00-\x7f]+$/.test(username) && matches.length === 1) return matches[0];
}

function authenticate(req: Request, channel: Channel) {
  return respond(async () => {
    issuanceChannel(req, channel === "cookie");
    const { username, password } = await input(req, false);
    await limit(req, username, false);
    const account = await lookup(username);
    const upgraded = await kdf(async () => {
      const old = account?.passwordHash.match(v1Hash);
      const current = account?.passwordHash.match(v2Hash);
      const salt = old ? old[1] : Buffer.from(current?.[1] ?? "0".repeat(32), "hex");
      const actual = await derive(password, salt, Boolean(old));
      if (!account || account.disabled || (old && password.length > 256) || !(old || current) ||
          !timingSafeEqual(actual, Buffer.from((old ?? current)![2], "hex"))) fail(401, "INVALID_CREDENTIALS");
      return old ? hashPassword(password) : undefined;
    });
    if (!account) fail(401, "INVALID_CREDENTIALS");
    const session = makeSession(channel);
    await prisma.$transaction(async tx => {
      if (upgraded) {
        const updated = await tx.$executeRaw`UPDATE Account SET passwordHash=${upgraded}
          WHERE id=${account.id} AND passwordHash=${account.passwordHash} AND disabledAt IS NULL`;
        if (!updated) fail(401, "INVALID_CREDENTIALS");
      }
      const inserted = await tx.$executeRaw`
        INSERT INTO AccountSession (id,accountId,tokenHash,expiresAt)
        SELECT ${session.id},id,${session.hash},${session.expiresAt} FROM Account
        WHERE id=${account.id} AND disabledAt IS NULL AND passwordHash=${upgraded ?? account.passwordHash}`;
      if (!inserted) fail(401, "INVALID_CREDENTIALS");
    });
    return issued({ id: account.userId, name: account.name }, session, channel, 200);
  });
}

export const login = (req: Request) => authenticate(req, "bearer");
export const loginWeb = (req: Request) => authenticate(req, "cookie");

export function hasV1Credential(req: Request) {
  return req.headers.has("authorization") || cookieValues(req, cookieName).length > 0;
}

export function withAccountAccess<T extends unknown[]>(
  legacy: (req: Request, ...args: T) => Promise<Response>,
  owned: (req: Request, userId: string, ...args: T) => Promise<Response>,
) {
  return (req: Request, ...args: T) => {
    if (!hasV1Credential(req)) return legacy(req, ...args);
    return respond(async () => {
      const { channel, row } = await current(req);
      if (!["GET", "HEAD"].includes(req.method)) {
        if (req.headers.get("x-expected-user-id") !== row.id) fail(401, "SESSION_INVALID");
        if (channel === "cookie" &&
            (!process.env.APP_ORIGIN?.startsWith("https://") ||
             req.headers.get("origin") !== process.env.APP_ORIGIN)) fail(403, "ORIGIN_NOT_ALLOWED");
      }
      const response = await owned(req, row.id, ...args);
      response.headers.set("Cache-Control", "private, no-store");
      return response;
    });
  };
}

function credential(req: Request) {
  const authorization = req.headers.get("authorization");
  const cookie = cookieValues(req, cookieName);
  const legacyCookie = cookieValues(req, SESSION_COOKIE);
  if (cookie.length > 1 || (legacyCookie.length && (authorization !== null || cookie.length)) ||
      (authorization !== null && cookie.length)) fail(401, "SESSION_INVALID");
  const channel = authorization !== null ? "bearer" : "cookie";
  const token = authorization !== null ? /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1] : cookie[0];
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) fail(401, "SESSION_INVALID");
  return { channel, hash: tokenHash(channel, token) } as const;
}

async function current(req: Request) {
  const { channel, hash } = credential(req);
  const rows = await prisma.$queryRaw<{ sid: string; id: string; name: string; expiresAt: string }[]>`
    SELECT s.id AS sid,u.id,u.name,
      strftime('%Y-%m-%dT%H:%M:%SZ', CASE WHEN typeof(s.expiresAt)='integer'
        THEN datetime(s.expiresAt/1000.0,'unixepoch') ELSE s.expiresAt END) AS expiresAt
    FROM AccountSession s JOIN Account a ON s.accountId=a.id JOIN User u ON a.userId=u.id
    WHERE s.tokenHash=${hash} AND s.revokedAt IS NULL AND a.disabledAt IS NULL`;
  const row = rows[0];
  if (!row?.expiresAt || Date.parse(row.expiresAt) <= Date.now()) fail(401, "SESSION_INVALID");
  return { channel, hash, row };
}

export function getSession(req: Request) {
  return respond(async () => {
    const { row } = await current(req);
    return Response.json({ data: { user: { id: row.id, name: row.name }, expiresAt: row.expiresAt } },
      { headers: responseHeaders });
  });
}

export function logout(req: Request) {
  return respond(async () => {
    const { channel, hash, row } = await current(req);
    const expected = req.headers.get("x-expected-user-id");
    if (!expected || !resourceId.test(expected) || expected !== row.id) fail(401, "SESSION_INVALID");
    if (channel === "cookie" && (!process.env.APP_ORIGIN?.startsWith("https://") ||
        req.headers.get("origin") !== process.env.APP_ORIGIN)) fail(403, "ORIGIN_NOT_ALLOWED");
    const count = await prisma.$executeRaw`
      UPDATE AccountSession SET revokedAt=${new Date().toISOString()}
      WHERE id=${row.sid} AND tokenHash=${hash} AND revokedAt IS NULL
        AND (CASE WHEN typeof(expiresAt)='integer' THEN expiresAt > ${Date.now()}
                  ELSE julianday(expiresAt) > julianday('now') END)
        AND EXISTS (SELECT 1 FROM Account WHERE id=AccountSession.accountId AND userId=${expected} AND disabledAt IS NULL)`;
    if (!count) fail(401, "SESSION_INVALID");
    const headers = new Headers(responseHeaders);
    if (channel === "cookie") headers.set("Set-Cookie", cookieName + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
    return new Response(null, { status: 204, headers });
  });
}
