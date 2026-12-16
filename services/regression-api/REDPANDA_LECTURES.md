# Redpanda: run it only around lectures

The Redpanda Serverless cluster bills about $0.12 per hour of uptime
(about $87 a month), even with zero traffic. So it exists only around live
lectures. Between lectures the backend runs without it:

- `KAFKA_BOOTSTRAP` is blank on Render, so `KAFKA_ENABLED` is false.
- `/spikes/trigger` writes its events straight to the Redis buffer. The feed
  on spikes.html still works; the trigger note says Kafka is offline.
- `/spikes/health` returns `kafka.enabled: false`, and the page shows a grey
  "Redpanda: on during lectures" badge instead of a red error.
- The capstone live generator (`/admin/obs-tool/start`) writes to Redis only.

Never put any of the values below in this repo. They go into Render only.

## Automated setup (Claude Code, about 5 minutes)

Tested 2026-12-16. Needs the Redpanda Cloud MCP (`rpk cloud login` done,
server registered in the local, git-excluded `.mcp.json`, delete disabled)
and the Render connector. Ask Claude: "set up Redpanda for a lecture".

1. Create a Serverless cluster `obs-lecture` in `eu-central-1`, public
   networking, resource group `default`. Ready within a minute.
2. Create topics `spike-events` and `obs-tool-events`: 1 partition,
   `retention.ms = 86400000` (1 day).
3. Create user `spikes-worker`, SCRAM-SHA-256, with a freshly generated
   random password.
4. ACLs for `User:spikes-worker`, host `*`, ALLOW, operation ALL on:
   topic `spike-events` (literal), topic `obs-tool-events` (literal),
   consumer groups `*`. No cluster ACL is needed.
5. Render `regression-api`: set `KAFKA_BOOTSTRAP` (cluster seed broker,
   `...mpx.prd.cloud.redpanda.com:9092`), `KAFKA_USERNAME`,
   `KAFKA_PASSWORD`. The connector redeploys (about 2 minutes).
6. Check: `/spikes/health` shows `kafka.ok: true`, and a trigger on
   spikes.html says "Published to spike-events".

## Manual setup (Redpanda console + Render dashboard)

Same steps by hand: Create cluster → Serverless; Topics; Security → Users;
Security → ACLs; then Render → regression-api → Environment. About
15 to 25 minutes.

## After the lecture (same day)

1. **Render:** set `KAFKA_BOOTSTRAP` to blank (Claude can do this with the
   Render connector; it redeploys).
2. **Redpanda Cloud → cluster → Settings → Delete cluster.** Done by hand:
   the MCP is installed without delete rights on purpose. Cost stops.
3. **Check:** spikes.html shows the grey Redpanda badge, and a trigger still
   fills the feed.

Order matters: blank `KAFKA_BOOTSTRAP` before deleting the cluster, or
each trigger waits up to 10 seconds for a broker that is gone.
