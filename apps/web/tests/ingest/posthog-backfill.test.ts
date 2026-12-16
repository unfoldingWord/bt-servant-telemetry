/**
 * PostHog history backfill (issue #51).
 *
 * Runs the REAL hand-run stamp (sql/posthog-backfill-stamp.sql) against seeded
 * rows, then the real flush against a stubbed PostHog. What must hold:
 *   1. The stamp queues exactly the history rows: never-queued chat turns that
 *      have a turn_id, and requests from before the first chat_turn. Nothing
 *      live, nothing already sent, and a rerun changes nothing.
 *   2. Live turns go first; history only fills what they leave of a tick.
 *   3. History goes newest first, flagged `backfilled`, and writes person
 *      properties with $set_once (plus first_seen), never $set.
 *   4. A pre-chat_turn request becomes one `chat_request` with a uuid derived
 *      from the row, so a resend is idempotent.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import stampSql from '../../sql/posthog-backfill-stamp.sql?raw';
import {
  FLUSH_LIMIT,
  HISTORY_REQUEST_EVENT,
  flushQueuedTurns,
  requestUuid,
} from '../../src/ingest/posthog.js';

declare module 'cloudflare:test' {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

type R = Record<string, unknown>;

const PH_HOST = 'https://ph.test';
const withPostHog = {
  POSTHOG_API_KEY: 'phc_test_key',
  POSTHOG_HOST: PH_HOST,
  POSTHOG_SETTLE_SECONDS: '0',
  ENVIRONMENT: 'test',
};

const DAY = 24 * 60 * 60 * 1000;
const FIRST_TURN = Date.UTC(2026, 8, 11, 3, 12, 31); // prod's first chat_turn
/**
 * Later than the real clock on purpose: the stamp writes posthog_queued_at
 * from SQLite's 'now', and the live query must see history rows as settled
 * for the test to prove it still leaves them alone.
 */
const NOW = Date.now() + DAY;
const USER = 'a'.repeat(64);

/** A readable name as a UUID (posthog-node replaces non-UUID ids with its own). */
function U(name: string): string {
  const hex = [...name].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return `00000000-0000-4000-8000-${hex.padStart(12, '0')}`;
}

type Row = {
  request_id: string;
  event: string;
  ts: number;
  user_hash?: string | null;
  turn_id?: string | null;
  posthog_queued_at?: number | null;
  posthog_emitted_at?: number | null;
  posthog_backfill?: number | null;
  text_status?: string | null;
  tool_calls?: string | null;
};

async function insert(rows: Row[]): Promise<void> {
  const sql = `INSERT INTO events (request_id, event, ts, org, client_id, user_hash, turn_id,
      posthog_queued_at, posthog_emitted_at, posthog_backfill, text_status, tool_calls, model)
    VALUES (?1, ?2, ?3, 'uw', 'whatsapp', ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'claude-test')`;
  await env.DB.batch(
    rows.map((r) =>
      env.DB.prepare(sql).bind(
        r.request_id,
        r.event,
        r.ts,
        r.user_hash === undefined ? USER : r.user_hash,
        r.turn_id ?? null,
        r.posthog_queued_at ?? null,
        r.posthog_emitted_at ?? null,
        r.posthog_backfill ?? null,
        r.text_status ?? null,
        r.tool_calls ?? null
      )
    )
  );
}

async function seedUser(firstSeenTs: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO users (user_hash, org, client_id, first_seen_ts, last_seen_ts, last_active_day)
     VALUES (?1, 'uw', 'whatsapp', ?2, ?2, 20260507)`
  )
    .bind(USER, firstSeenTs)
    .run();
}

/** Run the stamp file exactly as the runbook does: its statements, in order. */
async function runStamp(): Promise<void> {
  const statements = stampSql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
}

async function backfillFlags(): Promise<Record<string, number | null>> {
  const { results } = await env.DB.prepare(
    'SELECT request_id, posthog_backfill FROM events ORDER BY request_id'
  ).all<{ request_id: string; posthog_backfill: number | null }>();
  return Object.fromEntries(results.map((r) => [r.request_id, r.posthog_backfill]));
}

/** Every event PostHog received, in send order. */
function stubPostHog(status = 200): R[] {
  const seen: R[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(PH_HOST)) throw new Error(`unexpected fetch ${url}`);
    if (status >= 500) throw new Error('posthog unreachable');
    const headers = new Headers(init?.headers);
    let stream = new Response(init?.body as BodyInit).body as ReadableStream<Uint8Array>;
    if (headers.get('content-encoding') === 'gzip') {
      stream = stream.pipeThrough(new DecompressionStream('gzip'));
    }
    const body = JSON.parse(await new Response(stream).text()) as R;
    seen.push(...((body.batch as R[] | undefined) ?? [body]));
    return new Response('{"status":1}', {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  return seen;
}

const props = (e: R): R => e.properties as R;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.DB.exec('DELETE FROM events');
  await env.DB.exec('DELETE FROM users');
  await env.DB.exec('DELETE FROM turn_text');
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('the stamp', () => {
  it('queues exactly the history rows, and a rerun changes nothing', async () => {
    await insert([
      // the first chat_turn of the environment: already sent live
      { request_id: 'r0-live-sent', event: 'chat_turn', ts: FIRST_TURN, turn_id: U('t0'), posthog_queued_at: FIRST_TURN, posthog_emitted_at: FIRST_TURN + 60_000 }, // prettier-ignore
      // a live turn still waiting for its tick
      { request_id: 'r1-live-pending', event: 'chat_turn', ts: NOW - 1000, turn_id: U('t1'), posthog_queued_at: NOW - 1000 }, // prettier-ignore
      // never queued: reconcile before #56, or before 0005
      { request_id: 'r2-old-turn', event: 'chat_turn', ts: FIRST_TURN + DAY, turn_id: U('t2') },
      // never queued, but from before 0003: no turn_id to send it with
      { request_id: 'r3-no-turn-id', event: 'chat_turn', ts: FIRST_TURN + DAY },
      // requests before the first chat_turn, with and without a person
      { request_id: 'r4-old-request', event: 'request_received', ts: FIRST_TURN - DAY },
      { request_id: 'r5-anon-request', event: 'request_received', ts: FIRST_TURN - DAY, user_hash: null }, // prettier-ignore
      // a request after chat turns began: its chat_turn already covers it
      { request_id: 'r6-new-request', event: 'request_received', ts: FIRST_TURN + DAY },
      // another event type from before chat turns: out of scope
      { request_id: 'r7-tool-call', event: 'tool_execution_complete', ts: FIRST_TURN - DAY },
    ]);

    await runStamp();
    const expected = {
      'r0-live-sent': null,
      'r1-live-pending': null,
      'r2-old-turn': 1,
      'r3-no-turn-id': null,
      'r4-old-request': 1,
      'r5-anon-request': null,
      'r6-new-request': null,
      'r7-tool-call': null,
    };
    expect(await backfillFlags()).toEqual(expected);
    const pending = await env.DB.prepare(
      "SELECT posthog_queued_at AS q FROM events WHERE request_id = 'r1-live-pending'"
    ).first<{ q: number }>();
    expect(pending?.q).toBe(NOW - 1000); // the live stamp is untouched

    await runStamp();
    expect(await backfillFlags()).toEqual(expected);
  });
});

describe('sending history', () => {
  it('sends a history turn as a backfilled generation that only fills blanks on the person', async () => {
    const firstSeen = FIRST_TURN - 30 * DAY;
    await seedUser(firstSeen);
    const calls = JSON.stringify([
      { name: 'fetch_scripture', server_id: 'th', via: null, started_at: FIRST_TURN, duration_ms: 5, ok: true }, // prettier-ignore
    ]);
    await insert([{ request_id: 'r-old', event: 'chat_turn', ts: FIRST_TURN + DAY, turn_id: U('old'), tool_calls: calls, text_status: 'scrubbed' }]); // prettier-ignore
    await runStamp();

    const seen = stubPostHog();
    const summary = await flushQueuedTurns(env.DB, withPostHog, NOW);
    expect(summary).toMatchObject({ eligible: 1, sent: 1, history: 1 });

    const gen = seen.find((e) => e.event === '$ai_generation') as R;
    expect(gen.uuid).toBe(U('old'));
    expect(props(gen).backfilled).toBe(true);
    // PostHog ignores person updates on $ai_ events (#53): they ride a plain $set event.
    expect(props(gen).$set).toBeUndefined();
    expect(props(gen).$set_once).toBeUndefined();
    const person = seen.find((e) => e.event === '$set') as R;
    expect(person.distinct_id).toBe(USER);
    expect(props(person).backfilled).toBe(true);
    expect(props(person).$set).toBeUndefined();
    expect(props(person).$set_once).toEqual({
      org: 'uw',
      client_id: 'whatsapp',
      first_seen: new Date(firstSeen).toISOString(),
    });
    // it said scrubbed, but the text went with the one-day spool long ago
    expect(props(gen).text_status).toBe('backfill_no_text');
    expect(props(gen).$ai_input).toBeUndefined();
    const span = seen.find((e) => e.event === '$ai_span') as R;
    expect(props(span).backfilled).toBe(true);
  });

  it('sends a pre-chat_turn request as one chat_request with a uuid derived from the row', async () => {
    await seedUser(FIRST_TURN - 30 * DAY);
    await insert([
      { request_id: 'first-turn', event: 'chat_turn', ts: FIRST_TURN, turn_id: U('t0'), posthog_emitted_at: FIRST_TURN }, // prettier-ignore
      { request_id: 'r-req', event: 'request_received', ts: FIRST_TURN - DAY },
    ]);
    await runStamp();

    const seen = stubPostHog();
    await flushQueuedTurns(env.DB, withPostHog, NOW);
    expect(seen.map((e) => e.event)).toEqual([HISTORY_REQUEST_EVENT]);
    const [req] = seen as [R];
    const uuid = await requestUuid('r-req', FIRST_TURN - DAY);
    expect(req.uuid).toBe(uuid);
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await requestUuid('r-req', FIRST_TURN - DAY)).toBe(uuid); // stable across resends
    expect(req.distinct_id).toBe(USER);
    expect(props(req)).toMatchObject({
      request_id: 'r-req',
      org: 'uw',
      backfilled: true,
      environment: 'test',
    });
    expect(props(req).$set).toBeUndefined();
    expect((props(req).$set_once as R).first_seen).toBe(new Date(FIRST_TURN - 30 * DAY).toISOString()); // prettier-ignore

    const left = await env.DB.prepare(
      'SELECT count(*) AS n FROM events WHERE posthog_backfill = 1 AND posthog_emitted_at IS NULL'
    ).first<{ n: number }>();
    expect(left?.n).toBe(0); // marked emitted: never sent again
  });

  it('sends history newest first', async () => {
    await insert([
      { request_id: 'first-turn', event: 'chat_turn', ts: FIRST_TURN, turn_id: U('t0'), posthog_emitted_at: FIRST_TURN }, // prettier-ignore
      { request_id: 'r-oldest', event: 'request_received', ts: FIRST_TURN - 3 * DAY },
      { request_id: 'r-newest', event: 'request_received', ts: FIRST_TURN - 1 * DAY },
      { request_id: 'r-middle', event: 'request_received', ts: FIRST_TURN - 2 * DAY },
    ]);
    await runStamp();
    const seen = stubPostHog();
    await flushQueuedTurns(env.DB, withPostHog, NOW);
    expect(seen.map((e) => props(e).request_id)).toEqual(['r-newest', 'r-middle', 'r-oldest']);
  });

  it('gives a full tick of live turns priority, and sends history on the next', async () => {
    const live: Row[] = Array.from({ length: FLUSH_LIMIT }, (_, i) => ({
      request_id: `live-${i}`,
      event: 'chat_turn',
      ts: NOW - 5000 + i,
      turn_id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
      posthog_queued_at: NOW - 5000,
    }));
    await insert(live);
    await insert([{ request_id: 'r-old', event: 'chat_turn', ts: FIRST_TURN + DAY, turn_id: U('old') }]); // prettier-ignore
    await runStamp();

    const seen = stubPostHog();
    const first = await flushQueuedTurns(env.DB, withPostHog, NOW);
    expect(first).toMatchObject({ eligible: FLUSH_LIMIT, history: 0 });
    expect(seen.some((e) => e.uuid === U('old'))).toBe(false);

    const second = await flushQueuedTurns(env.DB, withPostHog, NOW + 60_000);
    expect(second).toMatchObject({ eligible: 1, sent: 1, history: 1 });
    expect(seen.filter((e) => e.uuid === U('old'))).toHaveLength(1);
  });

  it('keeps history queued when PostHog rejects the batch', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await insert([{ request_id: 'r-old', event: 'chat_turn', ts: FIRST_TURN + DAY, turn_id: U('old') }]); // prettier-ignore
    await runStamp();
    stubPostHog(503);
    expect(await flushQueuedTurns(env.DB, withPostHog, NOW)).toMatchObject({ sent: 0, history: 1 });
    const row = await env.DB.prepare(
      "SELECT posthog_emitted_at AS e FROM events WHERE request_id = 'r-old'"
    ).first<{ e: number | null }>();
    expect(row?.e).toBeNull();
  });
});
