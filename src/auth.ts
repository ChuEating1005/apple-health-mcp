import { AuthorizationError, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { EnvWithOAuth } from "./env";
import { isUsableSecret, safeEqual } from "./security";

export const SCOPE = "health:read";
const MAX_FAILURES_PER_HOUR = 10;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(body: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Apple Health MCP</title>
<style>
  body{font-family:-apple-system,system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#222}
  h1{font-size:1.3rem} .muted{color:#666;font-size:.9rem} code{background:#f2f2f2;padding:1px 4px;border-radius:4px}
  input,button{width:100%;box-sizing:border-box;font-size:1rem;padding:10px;margin-top:10px;border-radius:8px}
  input{border:1px solid #bbb} button{border:0;background:#111;color:#fff} .err{color:#b00020}
</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function loginForm(clientName: string, redirectHost: string, error?: string): Response {
  return page(`
  <h1>允許連接 Apple Health 資料？</h1>
  <p><b>${escapeHtml(clientName)}</b> 想要讀取你同步到這個伺服器的健康資料（唯讀）。</p>
  <p class="muted">授權完成後會回到：<code>${escapeHtml(redirectHost)}</code>。如果這不是你正在連接的 app，請直接關掉這頁。</p>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
  <form method="post">
    <input type="password" name="password" placeholder="OWNER_PASSWORD" autocomplete="current-password" required autofocus>
    <button type="submit">允許</button>
  </form>`, error ? 401 : 200);
}

async function tooManyFailures(env: EnvWithOAuth, ip: string): Promise<boolean> {
  const count = Number((await env.OAUTH_KV.get(`login-fail:${ip}`)) ?? "0");
  return count >= MAX_FAILURES_PER_HOUR;
}

async function recordFailure(env: EnvWithOAuth, ip: string): Promise<void> {
  const key = `login-fail:${ip}`;
  const count = Number((await env.OAUTH_KV.get(key)) ?? "0");
  await env.OAUTH_KV.put(key, String(count + 1), { expirationTtl: 3600 });
}

/** GET shows the sign-in page; POST checks OWNER_PASSWORD and completes the OAuth grant. */
export async function handleAuthorize(request: Request, env: EnvWithOAuth): Promise<Response> {
  if (!isUsableSecret(env.OWNER_PASSWORD)) {
    return page(`<h1>尚未設定</h1><p>請先執行 <code>npx wrangler secret put OWNER_PASSWORD</code>（至少 16 個字元）。</p>`, 503);
  }

  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error;
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return page(`<h1>授權請求無效</h1><p>${escapeHtml(error.description ?? "")}</p>`, 400);
  }

  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  const clientName = client?.clientName || authRequest.clientId;
  let redirectHost = authRequest.redirectUri;
  try {
    redirectHost = new URL(authRequest.redirectUri).host;
  } catch {
    /* keep raw */
  }

  if (request.method === "GET") return loginForm(clientName, redirectHost);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await tooManyFailures(env, ip)) {
    return loginForm(clientName, redirectHost, "錯誤次數太多，請一小時後再試。");
  }

  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  if (!(await safeEqual(password, env.OWNER_PASSWORD))) {
    await recordFailure(env, ip);
    return loginForm(clientName, redirectHost, "密碼不對。");
  }

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: "owner",
    metadata: { client: clientName },
    // Single-owner server: every grant is read-only access to the owner's data.
    scope: [SCOPE, ...(authRequest.scope.includes("offline_access") ? ["offline_access"] : [])],
    props: { userId: "owner" },
  });
  return Response.redirect(redirectTo, 302);
}
