/**
 * regression-api: Cloudflare Worker in front of the Render backend.
 * v5 (v4 hardening + risk-access /rba routes):
 *   - no credentials in code: everything comes from Worker secrets (env.*)
 *   - every call to Render carries X-Origin-Secret, so Render can refuse direct traffic
 *   - the what-if route is reachable only through the admin token flow
 *   - only known routes and methods are forwarded
 *   - per-IP rate limits (Workers Rate Limiting bindings RL and RL_ADMIN, optional)
 *   - backend error text is never passed through to the browser
 *
 * Secrets (wrangler secret put NAME):
 *   ORIGIN_SECRET      shared with Render (same value as Render's ORIGIN_SECRET)
 *   ADMIN_SEED_KEY     shared with Render (same value as Render's ADMIN_SEED_KEY)
 *   ADMIN_PASSWORD     password typed in regression.html
 *   ADMIN_HMAC_SECRET  random string used to sign 30-minute admin tokens
 *   REDIS_URL          current Upstash REST URL (optional: no cache when missing)
 *   REDIS_TOKEN        current Upstash REST token (optional)
 */

const RENDER_API = "https://regression-api-msuf.onrender.com";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

// Public routes and the methods allowed on each. Anything else is a 404.
const PUBLIC_ROUTES = {
  "/health": ["GET"],
  "/branch-info": ["GET"],
  "/data/latency": ["GET"],
  "/data/errors": ["GET"],
  "/data/capacity": ["GET"],
  "/analyze/latency": ["GET"],
  "/analyze/errors": ["GET"],
  "/analyze/capacity": ["GET"],
  "/spikes/health": ["GET"],
  "/spikes/timescale": ["GET"],
  "/spikes/benchmark": ["GET"],
  "/spikes/trigger": ["POST"],
  "/spikes/events": ["GET"],
  "/spikes/trace-demo": ["GET"],
  "/rba/check": ["GET"],   // risk-access Scenario 2: saved-query id only, never SQL
  "/rba/run": ["GET"],
};
const CACHED_PREFIXES = ["/analyze/", "/data/"];

function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json", ...extra },
  });
}

// ─── constant-time comparison ──────────────────────────────────────────────
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

// ─── rate limiting (bindings are optional; without them nothing is limited here) ─
async function limited(binding, key) {
  if (!binding) return false;
  try {
    const { success } = await binding.limit({ key });
    return !success;
  } catch { return false; }
}

// ─── Redis cache (skipped entirely when REDIS_URL / REDIS_TOKEN are not set) ──
async function redisGet(env, key) {
  if (!env.REDIS_URL || !env.REDIS_TOKEN) return null;
  try {
    const res = await fetch(`${env.REDIS_URL}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${env.REDIS_TOKEN}` },
    });
    const data = await res.json();
    return data.result;
  } catch { return null; }
}
async function redisSet(env, key, value, ttlSeconds) {
  if (!env.REDIS_URL || !env.REDIS_TOKEN) return;
  try {
    await fetch(`${env.REDIS_URL}/set/${encodeURIComponent(key)}/${encodeURIComponent(value)}/ex/${ttlSeconds}`, {
      headers: { Authorization: `Bearer ${env.REDIS_TOKEN}` },
    });
  } catch {}
}

// ─── HMAC admin tokens ─────────────────────────────────────────────────────
async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}
async function generateToken(secret) {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => b.toString(16).padStart(2, "0")).join("");
  const payload = `${Date.now()}:${nonce}`;
  return `${payload}:${await hmacHex(secret, payload)}`;
}
async function verifyToken(token, secret, maxAgeMs = 30 * 60 * 1000) {
  if (!token || !secret) return false;
  const parts = token.split(":");
  if (parts.length !== 3) return false;
  const ts = parseInt(parts[0], 10);
  if (isNaN(ts) || Date.now() - ts > maxAgeMs || ts > Date.now() + 60000) return false;
  return safeEqual(await hmacHex(secret, `${parts[0]}:${parts[1]}`), parts[2]);
}

// ─── call Render with the origin secret ────────────────────────────────────
function renderFetch(env, request, pathAndQuery, extraHeaders = {}) {
  return fetch(`${RENDER_API}${pathAndQuery}`, {
    method: request.method,
    headers: {
      "Content-Type": "application/json",
      "X-Origin-Secret": env.ORIGIN_SECRET || "",
      "X-Client-IP": request.headers.get("CF-Connecting-IP") || "",
      ...extraHeaders,
    },
  });
}
async function relay(res, extra = {}) {
  if (!res.ok) {
    // Never forward backend error bodies: they can carry stack traces or hostnames.
    const status = res.status === 429 || res.status === 422 ? res.status : 502;
    const msg = status === 429 ? "rate limited, try again in a minute" : status === 422 ? "invalid parameters" : "backend error";
    return jsonResponse({ error: msg }, status);
  }
  const data = await res.json();
  return jsonResponse({ ...data, ...extra });
}

// ─── main handler ──────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

    const url = new URL(request.url);
    const path = url.pathname;
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";

    // Admin: password → 30-minute token. Tight per-IP limit against guessing.
    if (path === "/admin/verify" && request.method === "POST") {
      if (await limited(env.RL_ADMIN, `verify:${ip}`)) return jsonResponse({ error: "too many attempts, wait a minute" }, 429, { "Retry-After": "60" });
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400); }
      if (!env.ADMIN_PASSWORD || !env.ADMIN_HMAC_SECRET || !safeEqual(String(body.password || ""), env.ADMIN_PASSWORD)) {
        return jsonResponse({ error: "Invalid password" }, 401);
      }
      return jsonResponse({ ok: true, token: await generateToken(env.ADMIN_HMAC_SECRET), expires_in_minutes: 30 });
    }

    // Admin: token-protected routes.
    if (path.startsWith("/admin/")) {
      if (await limited(env.RL_ADMIN, `admin:${ip}`)) return jsonResponse({ error: "rate limited" }, 429, { "Retry-After": "60" });
      const token = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      if (!(await verifyToken(token, env.ADMIN_HMAC_SECRET))) return jsonResponse({ error: "Unauthorized: token missing or expired" }, 401);
      if (path === "/admin/analyze/whatif" && request.method === "GET") {
        try {
          const res = await renderFetch(env, request, `/analyze/latency/whatif${url.search}`, { "X-Admin-Key": env.ADMIN_SEED_KEY || "" });
          return relay(res, { _source: "render_whatif" });
        } catch { return jsonResponse({ error: "backend unreachable" }, 502); }
      }
      return jsonResponse({ error: "Unknown admin route" }, 404);
    }

    // Public routes: allowlist only.
    const methods = PUBLIC_ROUTES[path];
    if (!methods || !methods.includes(request.method)) return jsonResponse({ error: "not found" }, 404);
    if (await limited(env.RL, `pub:${ip}`)) return jsonResponse({ error: "rate limited, try again in a minute" }, 429, { "Retry-After": "60" });

    const cacheable = request.method === "GET" && CACHED_PREFIXES.some(p => path.startsWith(p));
    if (cacheable) {
      const cacheKey = `regression:${path}${url.search}`;
      const cached = await redisGet(env, cacheKey);
      if (cached) {
        try { return jsonResponse({ ...JSON.parse(cached), _cache: "hit", _source: "redis" }); } catch {}
      }
      const t0 = Date.now();
      try {
        const res = await renderFetch(env, request, `${path}${url.search}`);
        if (!res.ok) return relay(res);
        const data = await res.json();
        const enriched = { ...data, _cache: "miss", _source: "render", _render_ms: Date.now() - t0 };
        await redisSet(env, cacheKey, JSON.stringify(enriched), path.startsWith("/analyze/") ? 600 : 300);
        return jsonResponse(enriched);
      } catch { return jsonResponse({ error: "backend unreachable" }, 502); }
    }

    try {
      const res = await renderFetch(env, request, `${path}${url.search}`);
      return relay(res, path === "/health" ? { worker: "regression-proxy-v5" } : { _source: "render_live" });
    } catch { return jsonResponse({ error: "backend unreachable" }, 502); }
  },
};
