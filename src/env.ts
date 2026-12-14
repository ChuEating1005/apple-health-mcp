import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  /** IANA time zone used to group samples by day, e.g. "Asia/Taipei". */
  TIMEZONE: string;
  /** Secret: bearer token the iPhone Shortcut sends to POST /ingest. */
  INGEST_TOKEN: string;
  /** Secret: passphrase typed on the sign-in page when Claude connects (OAuth). */
  OWNER_PASSWORD: string;
  /** Optional secret: static bearer key, for clients set to "API key" instead of OAuth. */
  MCP_API_KEY?: string;
}

/** What the OAuth provider adds to env for the non-API (default) handler. */
export type EnvWithOAuth = Env & { OAUTH_PROVIDER: OAuthHelpers };
