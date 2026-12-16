# PostHog history backfill (issue #51)

A one-time catch-up that sends to PostHog the D1 data it never received. Run it once per environment, dev first.

## What gets sent

| D1 rows                                                            | PostHog event                                       | Why they were never sent                                                                                                             |
| ------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `chat_turn` with a `turn_id`, never queued                         | `$ai_generation`, plus one `$ai_span` per tool call | Written before the PostHog queue existed (`0005`), or recovered by the nightly reconcile before #56 started queuing what it recovers |
| `request_received` from before the environment's first `chat_turn` | `chat_request` (one per request)                    | Chat turns didn't exist yet, so there was nothing to send                                                                            |

Every history event carries `backfilled: true` and `environment`. History writes person properties with `$set_once` (on the `chat_request`, or on a turn's plain `$set` event), so it only fills blanks and never overwrites a current value. That covers `org`, `client_id`, `user_country`, `target_language` and `first_seen`, where `first_seen` is the earliest `users.first_seen_ts`.

Sending order: each once-a-minute flush sends up to 200 rows. Live turns go first, and history fills whatever room is left, newest first. Every event's uuid is fixed (`turn_id` for turns, derived from `request_id` and `ts` for requests), so resending can't create duplicates.

## What is not sent, and why

- **`chat_turn` rows with no `turn_id`** (from before `0003`): the sender needs the `turn_id` as the event uuid. There are 41 on dev and 0 on prod (counted 2026-12-14).
- **Other event types** (tool calls, errors, `process_chat_complete`, etc.): none of them record a user, so PostHog couldn't attach them to a person. Recovering the person by matching on `request_id` was left out on purpose (decided 2026-12-15).
- **Requests after the first `chat_turn`**: their `chat_turn` already covers them.
- **Message text**: it is kept for one day only, so history turns go with `text_status = backfill_no_text` unless the row already has a more specific reason.
- **Turn facts on old rows**: rows from before `0004` have no session, and rows from before `0007` have no tool calls. That is expected.

## Expected volume

Counted 2026-12-14 and 2026-12-15, before this change:

|      | History turns | Spans (estimate) | Requests before first `chat_turn` | People      |
| ---- | ------------- | ---------------- | --------------------------------- | ----------- |
| Prod | 866           | ~8,300           | 18,490 (2026-05-07 to 2026-09-11) | 1,240       |
| Dev  | 89            | ~1,300           | not counted                       | not counted |

Prod's data starts on 2026-05-07, not on `TELEMETRY_EPOCH` (2026-04-24). The first prod `chat_turn` is 2026-09-11 03:12 UTC.

## Steps

Run every command from `apps/web`. If your Cloudflare login can see more than one account, set `CLOUDFLARE_ACCOUNT_ID` to the unfoldingWord account first.

### Dev

1. Before merging the PR, apply the migration to dev. It only adds a column:
   ```bash
   pnpm exec wrangler d1 migrations apply bt-servant-telemetry-dev --env dev --remote
   ```
2. Merge the PR. Dev deploys after CI.
3. Count what the stamp will queue (read-only):
   ```bash
   pnpm exec wrangler d1 execute bt-servant-telemetry-dev --env dev --remote --command "SELECT event, COUNT(*) AS n FROM events WHERE posthog_queued_at IS NULL AND posthog_emitted_at IS NULL AND user_hash IS NOT NULL AND ((event = 'chat_turn' AND turn_id IS NOT NULL) OR (event = 'request_received' AND ts < (SELECT MIN(ts) FROM events WHERE event = 'chat_turn'))) GROUP BY event"
   ```
4. Run the stamp:
   ```bash
   pnpm exec wrangler d1 execute bt-servant-telemetry-dev --env dev --remote --file sql/posthog-backfill-stamp.sql
   ```
5. Watch it drain. Each `cron_tick` with `job = "posthog_flush"` reports `history`, the number of history rows in that tick. When this query returns 0, it's done:
   ```bash
   pnpm exec wrangler d1 execute bt-servant-telemetry-dev --env dev --remote --command "SELECT COUNT(*) AS left FROM events WHERE posthog_backfill = 1 AND posthog_emitted_at IS NULL"
   ```
6. Wait at least 30 minutes after the queue reaches 0, then check PostHog (see below).

### Prod

Ship this in a release that also contains #56 (reconcile queues what it recovers). Otherwise prod keeps creating unsent turns after the stamp has run.

1. Before dispatching the production deploy, apply the migration to prod. `deploy-prod.yml` refuses to deploy until it is applied:
   ```bash
   pnpm exec wrangler d1 migrations apply bt-servant-telemetry-production --env production --remote
   ```
2. Release and deploy as usual (see `CLAUDE.md`).
3. Run steps 3 to 6 from the dev section, using `bt-servant-telemetry-production --env production`.

Keep prod queries narrow (filtered by event type or by the `posthog_backfill` column). A full-table `GROUP BY` on prod `events` hit D1's "overloaded" limit (code 7429) on 2026-12-15.

## Checking PostHog

**Wait at least 30 minutes after the queue drains before counting.** PostHog accepts a burst of old events right away but can take a while to make them queryable, and it logs no ingestion warning while it does. On dev (2026-12-15), a count a few minutes after the drain showed 533 of 1,493 `chat_request` and 63 of 89 `$ai_generation`. Twenty minutes later, all of them were there, with no duplicates. A short count soon after the drain is not a loss, so don't resend on it.

In PostHog, for each environment:

- Count of `chat_request` with `backfilled = true` should equal the stamp's `request_received` count.
- Count of `$ai_generation` with `backfilled = true` should equal the stamp's `chat_turn` count.
- Running the stamp again should queue nothing, and PostHog counts shouldn't change.

For example, in HogQL:

```sql
SELECT event, count() AS events, uniq(uuid) AS distinct_uuids
FROM events
WHERE timestamp >= toDateTime('2026-05-01') AND timestamp < now()
  AND properties.environment = 'production'
  AND properties.backfilled = true
GROUP BY event
```

PostHog never creates or updates a person from an `$ai_` event and ignores `$set_once` on one (#53). So the history turns sent on 2026-12-15 (dev and prod, before v0.10.0) set no person properties. Only `chat_request` set `first_seen`. From v0.10.0 on, each turn sends its person update on a separate plain `$set` event, so a rerun would set them.

Dev result (2026-12-15): 1,493 `chat_request`, 89 `$ai_generation` and 1,321 `$ai_span`, matching D1, with no duplicates.

## Undo

Before the stamp drains, history can be paused by removing the history mark:

```sql
UPDATE events SET posthog_queued_at = NULL, posthog_backfill = NULL
 WHERE posthog_backfill = 1 AND posthog_emitted_at IS NULL;
```

Events PostHog has already accepted can't be taken back from here. Filter them out with `backfilled = true`, or delete them in PostHog.
