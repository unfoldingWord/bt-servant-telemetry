-- One-off PostHog history backfill (issue #51). Schema only.
--
-- Marks a row as HISTORY: queued by the hand-run stamp
-- (apps/web/sql/posthog-backfill-stamp.sql), not by tail ingest or reconcile.
-- The flush sends live turns first and fills what is left of each tick with
-- history, newest first; history events carry `backfilled: true` and write
-- person properties with $set_once, so they never overwrite current values.
--
-- NULL means "live". No rows are touched here: the stamp is run by hand after
-- the code that understands this column has deployed. See docs/posthog-backfill.md.

ALTER TABLE events ADD COLUMN posthog_backfill INTEGER;  -- 1 = history row; NULL = live
