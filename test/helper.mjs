import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const KEY = "test-key-with-enough-characters";

/** Runs the built Worker (dist/index.js) with an empty in-memory database. */
export async function startWorker() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "index.js", contents: readFileSync(`${root}dist/index.js`, "utf8") }],
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    d1Databases: ["DB"],
    kvNamespaces: ["OAUTH_KV"],
    bindings: { TIMEZONE: "Asia/Taipei", INGEST_TOKEN: KEY, OWNER_PASSWORD: KEY, MCP_API_KEY: KEY },
  }));
  const db = await mf.getD1Database("DB");
  const schema = readFileSync(`${root}schema.sql`, "utf8").replace(/--.*$/gm, "");
  for (const sql of schema.split(";")) if (sql.trim()) await db.prepare(sql).run();

  const post = async (path, body) => {
    const response = await mf.dispatchFetch(`http://localhost${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    });
    return response.text();
  };
  return {
    stop: () => mf.dispose(),
    db,
    /** Runs the nightly job. */
    nightly: async () => (await mf.getWorker()).scheduled({ cron: "17 20 * * *" }),
    ingest: async (samples) => JSON.parse(await post("/ingest", { samples })),
    /** Calls a tool and returns its raw text. */
    callText: async (name, args = {}) => {
      const text = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5);
      const message = JSON.parse(json);
      if (message.error || message.result.isError) throw new Error(JSON.stringify(message));
      return message.result.content[0].text;
    },
  };
}
