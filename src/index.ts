import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize, SCOPE } from "./auth";
import type { Env, EnvWithOAuth } from "./env";
import { compactOldSamples } from "./compact";
import { handleIngest } from "./ingest";
import { createServer } from "./mcp";
import { isUsableSecret, safeEqual } from "./security";

/**
 * Routes
 *   POST /ingest                      iPhone Shortcut uploads samples (INGEST_TOKEN)
 *   /mcp                              MCP server (Streamable HTTP), needs an OAuth token
 *   /authorize                        OAuth sign-in page (OWNER_PASSWORD)
 *   /token, /register, /.well-known/* OAuth endpoints served by the library
 */

const mcpApi = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return createMcpHandler(() => createServer(env), { route: "/mcp" })(request, env, ctx);
  },
};

const defaultHandler: ExportedHandler<Env> = {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    // The OAuth provider injects its helpers as env.OAUTH_PROVIDER for this handler.
    if (pathname === "/authorize") return handleAuthorize(request, env as EnvWithOAuth);
    if (pathname === "/") {
      return new Response("Apple Health MCP server is running. Connect clients to /mcp.\n", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

// The canonical resource URL must match the host clients use, so build one provider per origin
// (your workers.dev URL, and a custom domain if you add one). No URL needs to be configured.
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    const resource = `${origin}/mcp`;
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApi,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE, "offline_access"],
      requiredScopes: [SCOPE],
      accessTokenTTL: 3600,
      refreshTokenTTL: 90 * 24 * 3600,
      refreshTokenIdleTTL: 30 * 24 * 3600,
      resourceMetadata: {
        resource,
        authorization_servers: [origin],
        resource_name: "Apple Health (personal)",
      },
      // Optional: a static key for clients configured as "API key / Authorization: Bearer".
      resolveExternalToken: async ({ token, env }) => {
        if (!isUsableSecret(env.MCP_API_KEY)) return null;
        if (!(await safeEqual(token, env.MCP_API_KEY))) return null;
        return { props: { userId: "owner", via: "api_key" }, audience: resource };
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ingest") return handleIngest(request, env);
    return providerFor(url.origin).fetch(request, env, ctx);
  },
  /** Nightly (see "triggers" in wrangler.jsonc): compact old high-volume samples. */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const days = await compactOldSamples(env);
    console.log(JSON.stringify({ event: "compact", days: days.length, samples: days.reduce((a, d) => a + d.samples, 0) }));
  },
} satisfies ExportedHandler<Env>;
