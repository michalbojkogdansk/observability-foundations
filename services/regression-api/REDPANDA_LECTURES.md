# Redpanda: run it only around lectures

The Redpanda Serverless cluster bills about $0.12 per hour of uptime
(about $87 a month), even with zero traffic. So it exists only around live
lectures. Between lectures the backend runs without it:

- `KAFKA_BOOTSTRAP` is unset on Render, so `KAFKA_ENABLED` is false.
- `/spikes/trigger` writes its events straight to the Redis buffer. The feed
  on spikes.html still works; the trigger note says Kafka is offline.
- `/spikes/health` returns `kafka.enabled: false`, and the page shows a grey
  "Redpanda: on during lectures" badge instead of a red error.
- The capstone live generator (`/admin/obs-tool/start`) writes to Redis only.

Never put any of the values below in this repo. They go into Render only.

## Before a lecture (start the day before)

1. **Redpanda Cloud → Create cluster → Serverless.** Pick the region closest to
   your Render service. Cost starts now.
2. **Topics:** create both, each with **1 partition** and **retention 1 day**:
   - `spike-events` (Spikes scenario 2)
   - `obs-tool-events` (capstone live generator)
3. **Security → Users:** create a user, mechanism **SCRAM-SHA-256**.
   Copy the password once, straight into Render (step 5).
4. **Security → ACLs** for that user: allow **Describe, Read, Write** on topic
   name prefix `spike-events` and `obs-tool-events`, and **Describe** on the
   cluster (the health check lists the cluster).
5. **Render → regression-api → Environment:** set
   - `KAFKA_BOOTSTRAP` = the cluster's bootstrap URL (Overview → Kafka API)
   - `KAFKA_USERNAME` = the user from step 3
   - `KAFKA_PASSWORD` = its password
   
   Saving restarts the service.
6. **Check:** open spikes.html. The badges should read Render ✓, Redpanda ✓,
   Redis ✓, and a trigger should say "Published to spike-events".

## After the lecture (same day)

1. **Render → Environment:** delete `KAFKA_BOOTSTRAP` (username and password
   can stay; they are useless without the cluster). Saving restarts the
   service.
2. **Redpanda Cloud → cluster → Settings → Delete cluster.** Cost stops.
3. **Check:** spikes.html shows the grey Redpanda badge, and a trigger still
   fills the feed.
4. **Billing page next day:** uptime hours should stop growing.

Order matters: remove `KAFKA_BOOTSTRAP` before deleting the cluster, or
each trigger waits up to 10 seconds for a broker that is gone.
