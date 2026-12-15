/**
 * bimodal-demo: cache-aside demo (Hyperdrive → Postgres, Upstash Redis).
 * v17, hardened. bimodal.html and the keepalive workflow only use /product,
 * so everything else was removed:
 *   - /setup, /redis-test (anonymous writes), /tables (schema listing),
 *     /ping, /count, /batch (up to 200 Redis commands per request)
 *   - /health no longer shows the Hyperdrive connection string
 *   - optional per-IP rate limit (Workers Rate Limiting binding RL)
 *
 * Bindings and secrets: HYPERDRIVE (binding), UPSTASH_REDIS_REST_URL,
 * UPSTASH_REDIS_REST_TOKEN (secrets), RL (optional rate-limit binding).
 * To re-seed the products table, run the SQL by hand in the Neon console
 * instead of exposing a /setup route.
 */
import postgres from "postgres";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function makeSql(env) {
  return postgres(env.HYPERDRIVE.connectionString, { max: 1, fetch_types: false, prepare: false, ssl: false });
}
async function redisGet(env, key) {
  const r = await fetch(`${env.UPSTASH_REDIS_REST_URL}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}` },
  });
  return r.json();
}
async function redisSet(env, key, value, exSeconds = 60) {
  const r = await fetch(`${env.UPSTASH_REDIS_REST_URL}/set/${encodeURIComponent(key)}/${encodeURIComponent(JSON.stringify(value))}?ex=${exSeconds}`, {
    headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}` },
  });
  return r.json();
}
function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json", ...extra } });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET") return jsonResponse({ error: "not found" }, 404);

    const url = new URL(request.url);
    const path = url.pathname;
    const t0 = Date.now();

    if (path === "/health") return jsonResponse({ status: "ok", worker: "bimodal-demo", version: 17 });
    if (path !== "/product") return jsonResponse({ error: "not found" }, 404);

    if (env.RL) {
      try {
        const { success } = await env.RL.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
        if (!success) return jsonResponse({ error: "rate limited, try again in a minute" }, 429, { "Retry-After": "60" });
      } catch {}
    }

    const id = parseInt(url.searchParams.get("id") || "1", 10);
    if (!Number.isInteger(id) || id < 1 || id > 10000) return jsonResponse({ error: "id must be 1-10000" }, 400);

    try {
      const cacheKey = `product:${id}`;
      let cached;
      try {
        const raw = await redisGet(env, cacheKey);
        if (raw.result !== null && raw.result !== undefined) cached = JSON.parse(decodeURIComponent(raw.result));
      } catch {}
      if (cached) return jsonResponse({ ...cached, source: "cache", ms: Date.now() - t0 });

      const sql = makeSql(env);
      let product;
      try {
        const rows = await sql`SELECT * FROM products WHERE id = ${id}`;
        if (!rows.length) return jsonResponse({ error: "not found" }, 404);
        product = rows[0];
      } finally {
        await sql.end({ timeout: 2 });
      }
      try { await redisSet(env, cacheKey, product, 60); } catch {}
      return jsonResponse({ ...product, source: "database", ms: Date.now() - t0 });
    } catch (err) {
      console.error("product lookup failed", err);
      return jsonResponse({ error: "backend error" }, 502);
    }
  },
};
