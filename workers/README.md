# Cloudflare Workers

Source for the two Workers that front this site's live exercises. Nothing here
holds a credential: every secret is a Worker secret (`wrangler secret put`), and
the code only reads `env.*`. Never paste a token or URL with a password into
these files: this repo is public.

| Worker | Used by | Talks to |
|---|---|---|
| `regression-api` | regression.html, spikes.html | Render backend, Upstash Redis (cache) |
| `bimodal-demo` | bimodal.html, keepalive workflow | Hyperdrive → Postgres, Upstash Redis |

## Deploying the hardened versions

Order matters: update the Worker first, then lock Render. If Render is locked
first, every page that uses the backend breaks until the Worker sends the secret.

### 1. regression-api

1. Generate two random values, e.g. `openssl rand -hex 32` twice:
   one for `ORIGIN_SECRET`, one for `ADMIN_SEED_KEY` (or reuse the current
   `ADMIN_SEED_KEY` from Render).
2. Set the Worker secrets:
   ```
   wrangler secret put ORIGIN_SECRET
   wrangler secret put ADMIN_SEED_KEY
   wrangler secret put ADMIN_PASSWORD      # already set today, keep it
   wrangler secret put ADMIN_HMAC_SECRET   # already set today, keep it
   wrangler secret put REDIS_URL           # current Upstash REST URL (optional)
   wrangler secret put REDIS_TOKEN         # current Upstash REST token (optional)
   ```
   Without `REDIS_URL`/`REDIS_TOKEN` the Worker simply skips the cache. The token
   in the old deployed code points at a deleted Upstash instance, so the cache has
   not worked for months anyway.
3. Add rate limits to `wrangler.toml` (namespace ids are any unique integers in your account):
   ```toml
   [[ratelimits]]
   name = "RL"
   namespace_id = "1101"
   simple = { limit = 120, period = 60 }

   [[ratelimits]]
   name = "RL_ADMIN"
   namespace_id = "1102"
   simple = { limit = 5, period = 60 }
   ```
4. Deploy `regression-api/worker.js` (`wrangler deploy`).
5. On Render (`regression-api` → Environment), set `ORIGIN_SECRET` and
   `ADMIN_SEED_KEY` to the same values, then **Deploy latest commit**.
   From then on Render refuses any request without the secret, except `/health`.

### 2. bimodal-demo

1. Add a rate limit to its `wrangler.toml`. A single run of the exercise sends up
   to 500 requests, so keep the per-IP limit generous:
   ```toml
   [[ratelimits]]
   name = "RL"
   namespace_id = "1201"
   simple = { limit = 600, period = 60 }
   ```
2. Deploy `bimodal-demo/worker.js` (`wrangler deploy`). Its `postgres` dependency
   and Hyperdrive binding stay as they are.

## Admin calls after the change

The admin key now travels in a header, never in the URL (URLs land in access logs):

```
curl -X POST -H "X-Admin-Key: $ADMIN_SEED_KEY" -H "X-Origin-Secret: $ORIGIN_SECRET" \
  "https://regression-api-msuf.onrender.com/admin/obs-tool/start?hours=2"
```
