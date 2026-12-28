import { test } from "node:test";
import assert from "node:assert/strict";
import { authConfig, hashPassword, checkPassword, createSession, validSession, safeNext } from "../src/lib/auth";
import { withAccess, readBounded, BodyTooLarge } from "../src/lib/request-guard";
import { POST as login } from "../src/app/api/auth/login/route";
import { POST as logout } from "../src/app/api/auth/logout/route";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
test("password, signed session, expiry, password rotation and redirect safety", async () => {
  process.env.APP_ORIGIN = "http://localhost"; process.env.AUTH_USERNAME = "fixture"; process.env.AUTH_SECRET = "fixture-secret-with-at-least-32-characters";
  process.env.AUTH_PASSWORD_HASH = await hashPassword("fixture-password-long");
  assert.ok(authConfig()); assert.equal(await checkPassword("fixture", "wrong"), false); assert.equal(await checkPassword("wrong", "fixture-password-long"), false);
  assert.equal(await checkPassword("fixture", "fixture-password-long"), true);
  const cookie = createSession(); assert.equal(validSession(cookie), true); assert.equal(validSession(cookie + "x"), false);
  assert.equal(validSession(createSession(Date.now() - 8 * 86400_000)), false);
  process.env.AUTH_SECRET += "rotated"; assert.equal(validSession(cookie), false);
  const token = createSession(); process.env.AUTH_PASSWORD_HASH = await hashPassword("another-password-long"); assert.equal(validSession(token), false);
  for (const input of ["https://evil.test", "//evil.test", "/\\evil.test", "/login"]) assert.equal(safeNext(input), "/knowledge");
  assert.equal(safeNext("/wrong-questions?filter=queued"), "/wrong-questions?filter=queued");
});
test("login issues HttpOnly cookie, guards bypass and forged origin, logout clears cookie", async () => {
  process.env.APP_ORIGIN = "http://localhost"; process.env.AUTH_USERNAME = "fixture"; process.env.AUTH_SECRET = "fixture-secret-with-at-least-32-characters"; process.env.AUTH_PASSWORD_HASH = await hashPassword("fixture-password-long");
  const make = (origin = "http://localhost", password = "fixture-password-long") => new Request("http://localhost/api/auth/login", { method: "POST", headers: { origin }, body: JSON.stringify({ username: "fixture", password, next: "//evil.test" }) });
  assert.equal((await login(make("https://evil.test"))).status, 403); assert.equal((await login(make("http://localhost", "bad"))).status, 401);
  const response = await login(make()); assert.equal(response.status, 200); assert.equal((await response.json()).next, "/knowledge");
  const cookie = response.headers.get("set-cookie")!; assert.match(cookie, /HttpOnly/i); assert.match(cookie, /SameSite=strict/i); assert.match(cookie, /Max-Age=604800/);
  let invoked = false;
  const handler = withAccess(async (req: Request) => { invoked = true; return Response.json(await req.json()); });
  assert.equal((await handler(new Request("http://localhost/api/notes", { method: "POST", body: "{}" }))).status, 401); assert.equal(invoked, false);
  const headers = { cookie, origin: "https://evil.test" }; assert.equal((await handler(new Request("http://localhost/api/notes", { method: "POST", headers, body: "{}" }))).status, 403); assert.equal(invoked, false);
  headers.origin = "http://localhost"; assert.equal((await handler(new Request("http://localhost/api/notes", { method: "POST", headers, body: "{}" }))).status, 200); assert.equal(invoked, true);
  const cleared = await logout(new Request("http://localhost/api/auth/logout", { method: "POST", headers })); assert.match(cleared.headers.get("set-cookie")!, /Max-Age=0/);
  const expiredHash = process.env.AUTH_PASSWORD_HASH; delete process.env.AUTH_PASSWORD_HASH; assert.equal((await handler(new Request("http://localhost/api/notes", { headers }))).status, 401); process.env.AUTH_PASSWORD_HASH = expiredHash;
});
test("body reader rejects declared and chunked excess before invoking handlers", async () => {
  await assert.rejects(readBounded(new Request("http://localhost", { method: "POST", headers: { "content-length": "100" }, body: "{}" }), 10), BodyTooLarge);
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8)); controller.enqueue(new Uint8Array(8)); }, cancel() { cancelled = true; } });
  const req = new Request("http://localhost", { method: "POST", body: stream, duplex: "half" } as RequestInit);
  await assert.rejects(readBounded(req, 10), BodyTooLarge); assert.equal(cancelled, true);
  assert.equal((await readBounded(new Request("http://localhost", { method: "POST", body: "{}" }), 10)).toString(), "{}");
});
test("all business API and uploaded-file exports carry independent access guards", () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name === "route.ts" ? [path.join(dir, e.name)] : []);
  const routes = [...walk("src/app/api"), "src/app/uploads/[filename]/route.ts"].filter(p => {
    const route = p.replaceAll("\\", "/");
    return !route.includes("/api/auth/") && !route.includes("/api/health/live/") &&
      !/^src\/app\/api\/v1\/auth\/(register|token|session)\/route\.ts$/.test(route);
  });
  for (const p of routes) {
    const source = readFileSync(p, "utf8"); assert.doesNotMatch(source, /export async function (GET|POST|PUT|PATCH|DELETE)/, p);
    const route = p.replaceAll("\\", "/");
    if (route === "src/app/api/v1/attachments/[attachmentId]/content/route.ts") {
      assert.match(source, /export const GET = withAccountAccess<\[Context\]>\(invalidSession, readContent\)/, p);
      continue;
    }
    if (route === "src/app/api/v1/[...intake]/route.ts") {
      assert.match(source, /export \{ dispatch as GET, dispatch as POST, dispatch as PATCH \}/, p);
      assert.match(source, /const db = open\(url\.slice\(5\)\)/, p);
      assert.match(source, /routes\(db, root, withAccountAccess\)\(request\)/, p);
      assert.match(source, /finally \{ db\.close\(\); \}/, p);
      assert.match(source, /pdfRoutes\(pdfStore\(privateRoot\), privateRoot, withAccountAccess, readBounded\)/, p);
      assert.match(readFileSync("src/lib/w3/pdf-product.mjs", "utf8"), /return withAccountAccess\(/, p);
      assert.match(readFileSync("src/lib/w2/intake-service.mjs", "utf8"), /const business = withAccountAccess\(/, p);
      continue;
    }
    if (route === "src/app/api/v1/ai-intake/[[...action]]/route.ts") {
      assert.match(source, /export \{ dispatch as GET, dispatch as POST \}/, p);
      assert.match(source, /const owned = withAccountAccess<\[Context\]>\(unauthorized, /, p);
      assert.match(source, /if \(!request\.headers\.get\("authorization"\)\) return unauthorized\(\)/, p);
      continue;
    }
    if (route === "src/app/api/v1/ai-config/route.ts") {
      assert.match(source, /export \{ dispatch as GET, dispatch as PUT \}/, p);
      assert.match(source, /const owned = withAccountAccess<\[\]>\(unauthorized, /, p);
      assert.match(source, /getAiConfigView\(db, userId\)/, p);
      assert.doesNotMatch(source, /if \(!request\.headers\.get\("authorization"\)\)/, p);
      continue;
    }
    if (route === "src/app/api/v1/practice/[[...path]]/route.ts") {
      // W5 exports must all use the same W2 account guard, never bypass it.
      assert.match(source, /import \{ withAccountAccess \} from ['"]@\/lib\/auth-v1['"]/, p);
      assert.match(source, /const handler = withAccountAccess<\[RouteContext\]>\(invalidSession, owned\)/, p);
      const exportBlock = source.match(/export\s*\{([^}]+)\}/);
      assert.ok(exportBlock, p);
      const aliases = [...exportBlock[1].matchAll(/\b(\w+)\s+as\s+(GET|POST|PUT|PATCH|DELETE)\b/g)];
      assert.deepEqual(aliases.map(m => m[2]).sort(), ["DELETE", "GET", "POST", "PUT"], p);
      for (const alias of aliases) assert.equal(alias[1], "handler", p);
      assert.doesNotMatch(source, /export\s+(?:async\s+function|function|const)\s+(?:GET|POST|PUT|PATCH|DELETE)\b/, p);
      continue;
    }
    if (route === "src/app/api/v1/review-sheets/[[...action]]/route.ts") {
      // B05 只开放 POST；preview 与 pdf 共用同一个账号会话守卫，不接受 ownerUserId。
      assert.match(source, /import \{ withAccountAccess \} from ["']@\/lib\/auth-v1["']/, p);
      assert.match(source, /const handler = withAccountAccess<\[RouteContext\]>\(invalidSession, owned\)/, p);
      const exportBlock = source.match(/export\s*\{([^}]+)\}\s*;/);
      assert.ok(exportBlock, p);
      const aliases = [...exportBlock[1].matchAll(/\b(\w+)\s+as\s+(GET|POST|PUT|PATCH|DELETE)\b/g)];
      assert.deepEqual(aliases.map(m => m[2]).sort(), ["POST"], p);
      for (const alias of aliases) assert.equal(alias[1], "handler", p);
      assert.doesNotMatch(source, /export\s+(?:async\s+function|function|const)\s+(?:GET|POST|PUT|PATCH|DELETE)\b/, p);
      continue;
    }
    if (route === "src/app/api/v1/knowledge/[[...path]]/route.ts") {
      // W4 共享账号守卫：所有导出方法必须指向同一个 withAccountAccess 包装的 handler。
      assert.match(source, /import \{ withAccountAccess \} from "@\/lib\/auth-v1";/, p);
      assert.match(source, /const handler = withAccountAccess<\[RouteContext\]>\(invalidSession, owned\);/, p);
      const exportBlock = source.match(/export\s*\{([^}]+)\}\s*;/);
      assert.ok(exportBlock, p);
      const aliases = [...exportBlock[1].matchAll(/\b(\w+)\s+as\s+(GET|POST|PUT|PATCH|DELETE)\b/g)];
      assert.deepEqual(aliases.map(m => m[2]).sort(), ["DELETE", "GET", "PATCH", "POST", "PUT"], p);
      for (const alias of aliases) assert.equal(alias[1], "handler", p);
      continue;
    }
    if (route === "src/app/api/v1/assets/[[...path]]/route.ts") {
      // V1.1 个人学习资产的每个导出方法都必须由同一个共享账号守卫包装。
      assert.match(source, /import \{ withAccountAccess \} from "@\/lib\/auth-v1";/, p);
      assert.match(source, /const handler = withAccountAccess<\[RouteContext\]>\(invalidSession, owned\);/, p);
      const exportBlock = source.match(/export\s*\{([^}]+)\}\s*;/);
      assert.ok(exportBlock, p);
      const aliases = [...exportBlock[1].matchAll(/\b(\w+)\s+as\s+(GET|POST|PUT|PATCH|DELETE)\b/g)];
      assert.deepEqual(aliases.map(m => m[2]).sort(), ["DELETE", "GET", "PATCH", "POST", "PUT"], p);
      for (const alias of aliases) assert.equal(alias[1], "handler", p);
      continue;
    }
    if (route === "src/app/api/mistakes/[id]/history/route.ts") {
      // W3/W4 历史证据也是账号私有数据：旧 withAccess 只允许 legacy 调用，
      // 外层必须由独立会话守卫确认账号归属，不能仅因路由位于 mistakes 下就放行。
      assert.match(source, /export const GET = withAccountAccess\(\s*withAccess\(/, p);
      assert.match(source, /listHistoryOwned,?\s*\);/, p);
      assert.doesNotMatch(source, /export const (POST|PUT|PATCH|DELETE) =/, p);
      continue;
    }
    const isDual = /^src\/app\/api\/mistakes\/(?:\[id\]\/)?route\.ts$/.test(p.replaceAll("\\", "/"));
    assert.match(source, isDual
      ? /export const (GET|POST|PUT|PATCH|DELETE) = withAccountAccess\(withAccess\(/
      : /export const (GET|POST|PUT|PATCH|DELETE) = withAccess\(/, p);
  }
  assert.ok(routes.length > 20);
});
test("every exported W4 knowledge HTTP method is rejected by the shared session guard without credentials", async () => {
  const route = await import("../src/app/api/v1/knowledge/[[...path]]/route");
  const methods = ["DELETE", "GET", "PATCH", "POST", "PUT"] as const;
  assert.deepEqual(
    Object.keys(route).filter(key => (methods as readonly string[]).includes(key)).sort(),
    [...methods].sort(),
  );
  const context = { params: Promise.resolve({ path: [] as string[] }) };
  for (const method of methods) {
    const request = new Request("http://localhost/api/v1/knowledge", {
      method,
      headers: { "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    const response = await route[method](request, context);
    assert.equal(response.status, 401, method);
    assert.equal(response.headers.get("www-authenticate"), "Bearer", method);
    assert.equal(response.headers.get("cache-control"), "private, no-store", method);
    const body = await response.json() as { error: { code: string; requestId: string } };
    assert.equal(body.error.code, "SESSION_INVALID", method);
    assert.match(body.error.requestId, /^[a-f0-9-]{36}$/, method);
  }
});
test("every exported V1.1 personal-asset HTTP method is rejected by the shared session guard without credentials", async () => {
  const route = await import("../src/app/api/v1/assets/[[...path]]/route");
  const methods = ["DELETE", "GET", "PATCH", "POST", "PUT"] as const;
  assert.deepEqual(
    Object.keys(route).filter(key => (methods as readonly string[]).includes(key)).sort(),
    [...methods].sort(),
  );
  for (const method of methods) {
    const request = new Request("http://localhost/api/v1/assets/notes", {
      method,
      headers: { "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    const response = await route[method](request, { params: Promise.resolve({ path: ["notes"] }) });
    assert.equal(response.status, 401, method);
    assert.equal(response.headers.get("www-authenticate"), "Bearer", method);
    assert.equal(response.headers.get("cache-control"), "private, no-store", method);
    const body = await response.json() as { error: { code: string; requestId: string } };
    assert.equal(body.error.code, "SESSION_INVALID", method);
    assert.match(body.error.requestId, /^[a-f0-9-]{36}$/, method);
  }
});
test("HTTPS login uses Secure cookies and brute-force retries are bounded", async () => {
  process.env.APP_ORIGIN = "https://study.example.com"; process.env.AUTH_USERNAME = "fixture"; process.env.AUTH_SECRET = "fixture-secret-with-at-least-32-characters"; process.env.AUTH_PASSWORD_HASH = await hashPassword("fixture-password-long");
  const make = (password: string) => new Request("https://study.example.com/api/auth/login", { method: "POST", headers: { origin: "https://study.example.com" }, body: JSON.stringify({ username: "fixture", password }) });
  const response = await login(make("fixture-password-long")); assert.equal(response.status, 200); assert.match(response.headers.get("set-cookie")!, /; Secure/i);
  for (let i = 0; i < 5; i++) assert.equal((await login(make("wrong"))).status, 401);
  assert.equal((await login(make("fixture-password-long"))).status, 429);
});
