-- One-off PostHog history backfill (issue #51): queue the history rows.
--
-- Run by hand, once per environment, AFTER migration 0009 is applied and the
-- code that reads `posthog_backfill` is deployed there. See docs/posthog-backfill.md.
-- Rerunning is safe: both statements only touch rows that were never queued.
--
-- The once-a-minute flush then sends them, live turns first, history newest first.

-- 1. Chat turns that never reached PostHog: written before the queue existed
--    (0005), or recovered by reconcile before it queued what it recovered.
--    Rows without a turn_id (before 0003) are skipped: the sender needs it as
--    the event uuid. The runbook records how many there are.
UPDATE events
   SET posthog_queued_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
       posthog_backfill = 1
 WHERE event = 'chat_turn'
   AND posthog_queued_at IS NULL
   AND posthog_emitted_at IS NULL
   AND user_hash IS NOT NULL
   AND turn_id IS NOT NULL;

-- 2. Requests from before this environment's first chat_turn. Each becomes one
--    plain `chat_request` event. Later requests are already covered by their
--    chat_turn, so the cutoff keeps them from being counted twice.
UPDATE events
   SET posthog_queued_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
       posthog_backfill = 1
 WHERE event = 'request_received'
   AND posthog_queued_at IS NULL
   AND posthog_emitted_at IS NULL
   AND user_hash IS NOT NULL
   AND ts < (SELECT MIN(ts) FROM events WHERE event = 'chat_turn');
