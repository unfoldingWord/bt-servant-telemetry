import { PostHog, type PostHogOptions } from 'posthog-node';
import type { CleanEvent } from '@bt-servant-telemetry/shared';
import { EVENT_COLUMN_LIST, rowToCleanEvent, type EventRow } from './event-row.js';
import {
  DELETE_TEXT,
  TEXT_STATUS,
  loadSpooledText,
  sweepExpiredText,
  type SpooledText,
} from './text.js';
import {
  MAX_TOOL_CALLS,
  personUpdateUuid,
  toolCallUuid,
  toolNames,
  toolUseBlocks,
} from './tool-calls.js';

/**
 * PostHog AI-observability emitter.
 *
 * Runs in the TAIL worker, not the engine, on purpose. The engine's Durable
 * Object processes the most common WhatsApp pattern (two messages sent in
 * quick succession) on its alarm path, where Cloudflare blocks outbound fetch
 * (error 1003). A PostHog client living in the engine would silently lose
 * exactly those turns. A tail worker is a separate invocation with no such
 * restriction — and it keeps the engine free of any vendor dependency.
 *
 * One `$ai_generation` per `chat_turn`. That single event serves BOTH PostHog
 * surfaces: AI observability reads the `$ai_*` fields for traces and cost, and
 * product analytics (trends, retention, lifecycle, cohorts) can filter on any
 * property.
 *
 * Person properties are the exception (issue #53). PostHog processes every
 * `$ai_` event as AI observability only: it never creates or updates a person
 * from one, and ignores `$set` / `$set_once` on it
 * (https://posthog.com/docs/ai-observability/basics). So each turn also sends
 * one small plain `$set` event carrying only the person update. That is the
 * only event per turn that creates a person, so People can be filtered by
 * org, client, country and target language.
 *
 * Tool calls ride the same turn, two ways (ingest/tool-calls.ts). The
 * generation's assistant message carries them as Anthropic-style `tool_use`
 * blocks — names only, empty inputs — which is what PostHog's Tools tab and
 * its "tool calls recorded" check read. And each call is also its own
 * `$ai_span` under the turn's trace, which is what draws the trace tree and
 * waterfall: "looked up Luke 2:3, then answered". Spans are extra events, so a
 * turn with two lookups bills as three events, not one.
 *
 * Message text travels separately from the turn facts. Tail ingest scrubs
 * personal names and contact details out of the user's message and the
 * assistant's reply (ingest/scrub.ts) and spools ONLY the scrubbed text
 * (ingest/text.ts). The sender attaches it as `$ai_input` and as the text
 * block of `$ai_output_choices`, and deletes the spooled row once PostHog
 * accepts the turn. `CleanEvent` never carries text, so the events table
 * cannot; `text_status` records why a turn has or lacks it.
 *
 * Delivery is QUEUED, not inline. A turn's session_id / session_turn_index
 * can still change for a moment after it lands - a late or concurrent sibling
 * re-stitches it in D1 (sessions.ts) - and PostHog is append-only, so an
 * event sent from the ingesting invocation's own view could carry a session
 * D1 no longer agrees with. Instead tail ingest stamps `posthog_queued_at`,
 * and a once-a-minute cron (the ONLY sender) emits rows older than a settle
 * window with whatever session D1 holds by then. The settle window bounds
 * delivery disorder, not the session gap: a sibling arriving later than that
 * can still move an already-emitted turn in D1, and PostHog keeps the
 * earlier value.
 *
 * One sender means no claim or lease is needed: ticks do not overlap, and a
 * tick that dies mid-send simply leaves its rows unmarked for the next one.
 * `turn_id` as the event uuid — and a uuid derived from it for every span —
 * makes the resulting resend idempotent.
 *
 * HISTORY (issue #51). Rows a hand-run stamp queued with `posthog_backfill = 1`
 * (sql/posthog-backfill-stamp.sql) ride the same queue, but only in what a
 * tick's live turns leave of FLUSH_LIMIT, newest first. They come in two
 * kinds: old chat turns, sent like any turn, and `request_received` rows from
 * before the first chat_turn, sent as one plain `chat_request` event each,
 * because those requests have no turn facts to make a generation from. Every
 * history event carries `backfilled: true` and writes person properties with
 * `$set_once` (on the `chat_request` itself, or on the turn's `$set` event), so an old value can fill a blank but never overwrite a current
 * one; newest first means the newest old value is the one that sticks.
 *
 * LATE TURNS. PostHog applies person properties in the order it receives
 * them, not by event timestamp (https://posthog.com/docs/product-analytics/person-properties).
 * Tail ingest queues a turn moments after it happens, but the nightly
 * reconcile queues a turn it recovered at the time it runs, up to a day
 * later, after newer turns from the same person may already have been sent.
 * A turn queued more than LATE_TURN_MS after it happened therefore updates
 * the person with `$set_once`: it can fill a blank but never overwrite a
 * value a newer turn has set.
 */

export type PostHogEnv = {
  POSTHOG_API_KEY?: string;
  POSTHOG_HOST?: string;
  /** dev | production. One PostHog project receives both, so every event carries this. */
  ENVIRONMENT?: string;
  /** How long a queued turn waits before emission. Default 60. */
  POSTHOG_SETTLE_SECONDS?: string;
};

export const DEFAULT_POSTHOG_SETTLE_SECONDS = 60;

/** Parse the env var; fall back to the default on missing, NaN or negative. */
export function posthogSettleMs(raw: string | undefined): number {
  const seconds = Number(raw);
  const valid = Number.isFinite(seconds) && seconds >= 0;
  return (valid ? seconds : DEFAULT_POSTHOG_SETTLE_SECONDS) * 1000;
}

/** Turns sent per tick. Bounds one invocation's work; the rest wait for the next. */
export const FLUSH_LIMIT = 200;

/**
 * Events one turn can enqueue: its `$ai_generation`, its `$set` person update,
 * and one `$ai_span` per tool call.
 */
export const MAX_EVENTS_PER_TURN = MAX_TOOL_CALLS + 2;

/**
 * How long after it happened a turn may be queued and still update the
 * person with `$set`. Tail ingest queues within seconds; the nightly
 * reconcile queues hours later. Anything past this is a late turn.
 */
export const LATE_TURN_MS = 15 * 60 * 1000;

/**
 * Ceiling for the SDK's in-memory queue, sized to the largest fan-out a tick
 * can legally produce.
 *
 * This is a correctness setting, not a tuning knob. posthog-node defaults it
 * to 10,000 and, once the queue is full, SHIFTS THE OLDEST EVENT OUT with only
 * a log warning — no `error` on the emitter, no rejected `shutdown()`. The
 * drop is therefore invisible to `sendGenerations`, which would return
 * successfully and let `flushQueuedTurns` mark every turn emitted and delete
 * its spooled text: permanent, silent loss. FLUSH_LIMIT turns each carrying
 * MAX_TOOL_CALLS calls reach 10,400 events, past that default, so the ceiling
 * is derived from the same two caps and cannot drift away from them.
 */
export const POSTHOG_MAX_QUEUE_SIZE = FLUSH_LIMIT * MAX_EVENTS_PER_TURN;

/**
 * Turns enqueued before the client is drained. Peak memory, not correctness:
 * POSTHOG_MAX_QUEUE_SIZE is what makes a drop impossible, and a chunk that
 * drains only partially is simply picked up by the next chunk's flush or by
 * the final `shutdown()`. Chunking keeps the SDK's copy of a tick down to one
 * chunk's fan-out instead of all 10,400 events at once.
 */
export const SEND_CHUNK_TURNS = 25;

/** Anthropic reports these as `number | null`; PostHog wants numbers or nothing. */
function num(value: number | null): number | undefined {
  return value === null ? undefined : value;
}

/** A turn that failed for good never answered: no tokens, no steps, an error flag instead. */
function failed(evt: CleanEvent): boolean {
  return evt.exit_reason === 'error';
}

/**
 * PostHog wants token counts on every generation; a failed turn has none, so
 * it reports zero rather than nothing and stays a valid, countable generation.
 */
function tokens(evt: CleanEvent, value: number | null): number | undefined {
  return failed(evt) ? (value ?? 0) : num(value);
}

/**
 * What a HISTORY row carries beyond its stored facts: the person's first-seen
 * time (earliest `users.first_seen_ts` across orgs, since one PostHog person
 * spans them) and, for a `chat_request`, its derived event uuid.
 */
export type HistoryFacts = { firstSeenTs: number | null; uuid: string | null };

/** The plain event a pre-chat_turn `request_received` becomes. */
export const HISTORY_REQUEST_EVENT = 'chat_request';

/** Drop `undefined` and `null` so the event payload stays compact and typed. */
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/**
 * PostHog's conversation shape for the turn. The assistant message carries the
 * orchestrator's tool calls as `tool_use` blocks and, when text was spooled,
 * the scrubbed reply as its text block; the user message appears only when
 * text was spooled. A turn with neither has no conversation to show.
 */
function conversationProperties(
  evt: CleanEvent,
  text: SpooledText | undefined
): Record<string, unknown> {
  const content: unknown[] = toolUseBlocks(evt);
  if (text) content.push({ type: 'text', text: text.assistant_reply });
  return compact({
    $ai_input: text ? [{ role: 'user', content: text.user_message }] : undefined,
    $ai_output_choices: content.length > 0 ? [{ role: 'assistant', content }] : undefined,
  });
}

/**
 * Map one turn to PostHog's `$ai_generation` shape.
 *
 * Required by PostHog for a valid generation: `$ai_trace_id`, `$ai_model`,
 * `$ai_provider`, `$ai_input_tokens`, `$ai_output_tokens`. `$ai_latency` is in
 * SECONDS (fractional), not milliseconds — the one unit trap in this mapping.
 *
 * `mode` is the mode that governed the turn and is the attribution key.
 * `mode_switched_to` is a NEXT-turn selection and must never be used for
 * attribution — it is included so the switch itself is observable.
 *
 * `text`, when spooled for this turn, is the SCRUBBED conversation; it is the
 * only free text that ever appears on the event.
 */
export function toGenerationProperties(
  evt: CleanEvent,
  text?: SpooledText,
  history?: HistoryFacts
): Record<string, unknown> {
  const tools = toolNames(evt);
  return compact({
    // ── PostHog AI observability contract ──
    $ai_trace_id: evt.turn_id,
    // Groups consecutive turns into one conversation in the trace view.
    $ai_session_id: evt.session_id,
    session_turn_index: num(evt.session_turn_index),
    $ai_model: evt.model,
    $ai_provider: 'anthropic',
    $ai_input_tokens: tokens(evt, evt.input_tokens),
    $ai_output_tokens: tokens(evt, evt.output_tokens),
    $ai_cache_read_input_tokens: num(evt.cache_read_input_tokens),
    $ai_cache_creation_input_tokens: num(evt.cache_creation_input_tokens),
    $ai_latency: evt.duration_ms === null ? undefined : evt.duration_ms / 1000,
    // ── turn facts (bounded enums, ids, numbers — never text) ──
    turn_id: evt.turn_id,
    request_id: evt.request_id,
    org: evt.org,
    client_id: evt.client_id,
    transport: evt.transport,
    chat_type: evt.chat_type,
    mode: evt.mode,
    mode_switched_to: evt.mode_switched_to,
    language: evt.language,
    language_source: evt.language_source,
    response_language: evt.response_language,
    // Language the user wrote in (engine-detected ISO 639-1; 'und' when unsure).
    input_language: evt.input_language,
    // Language the user is translating INTO, inferred by the scrubber; absent when not explicit.
    target_language: evt.target_language,
    user_country: evt.user_country,
    edge_country: evt.edge_country,
    iterations: num(evt.iterations),
    exit_reason: evt.exit_reason,
    // Failed turns: PostHog's own error flag, so Errors and error-rate filters see them.
    $ai_is_error: failed(evt) ? true : undefined,
    $ai_error: failed(evt) ? (evt.error_type ?? 'error') : undefined,
    error_type: evt.error_type,
    stop_reason: evt.stop_reason,
    mcp_calls_made: num(evt.mcp_calls_made),
    billable_input_tokens: num(evt.billable_input_tokens),
    had_inbound_voice: evt.had_inbound_voice,
    had_outbound_voice: evt.had_outbound_voice,
    // Which engine build answered, so any chart can be split by deploy.
    engine_version: evt.engine_version,
    // Tool names in call order, for plain breakdowns; the Tools tab reads the blocks below.
    tools_called: tools.length > 0 ? tools : undefined,
    tool_call_count: evt.tool_calls === null ? undefined : evt.tool_calls.length,
    // Why this turn does or does not carry conversation text (ingest/text.ts).
    text_status: history ? historyTextStatus(evt, text) : evt.text_status,
    // ── conversation: tool_use blocks + scrubbed text, when present ──
    ...conversationProperties(evt, text),
    backfilled: history ? true : undefined,
  });
}

/**
 * A history turn's text is long gone. A status that would claim otherwise
 * (none recorded, or `scrubbed` with nothing spooled) says so instead; an
 * honest reason already stored (`off`, `scrub_failed`, ...) is kept.
 */
function historyTextStatus(evt: CleanEvent, text: SpooledText | undefined): string | null {
  if (text) return evt.text_status;
  const claimsText = evt.text_status === null || evt.text_status === TEXT_STATUS.scrubbed;
  return claimsText ? TEXT_STATUS.backfillNoText : evt.text_status;
}

/**
 * Live events keep person properties current with `$set`. A late live turn
 * (see LATE_TURN_MS) uses `$set_once`, so it cannot overwrite a value a newer
 * turn already set. History events use `$set_once` and add `first_seen`, and
 * are flagged `backfilled` so they can be filtered out or audited.
 *
 * Only ever placed on a plain event (`$set` or `chat_request`): PostHog
 * ignores person updates on `$ai_` events.
 */
function personUpdate(
  evt: CleanEvent,
  history?: HistoryFacts,
  late = false
): Record<string, unknown> {
  if (!history) {
    return late ? { $set_once: personProperties(evt) } : { $set: personProperties(evt) };
  }
  const firstSeen =
    history.firstSeenTs === null ? undefined : new Date(history.firstSeenTs).toISOString();
  return {
    backfilled: true,
    $set_once: { ...personProperties(evt), ...compact({ first_seen: firstSeen }) },
  };
}

/**
 * The properties of a turn's plain `$set` event: the person update, plus the
 * turn it came from so the event can be traced back. `null` when the turn
 * knows nothing about the person, so no empty update is sent.
 */
export function toPersonUpdateProperties(
  evt: CleanEvent,
  history?: HistoryFacts,
  late = false
): Record<string, unknown> | null {
  if (Object.keys(personProperties(evt)).length === 0 && !history) return null;
  return compact({ turn_id: evt.turn_id, ...personUpdate(evt, history, late) });
}

/**
 * A pre-chat_turn request as PostHog's plain `chat_request` event. These rows
 * predate turn facts, so there is no model, token count or language to send:
 * only who asked, through which client, and when.
 */
export function toRequestProperties(
  evt: CleanEvent,
  history: HistoryFacts
): Record<string, unknown> {
  return compact({
    request_id: evt.request_id,
    org: evt.org,
    client_id: evt.client_id,
    transport: evt.transport,
    chat_type: evt.chat_type,
    ...personUpdate(evt, history),
  });
}

/**
 * Deterministic uuid for a history `chat_request`: the first 16 bytes of
 * SHA-256 over its stored key, stamped as an RFC 9562 version 8 uuid. Same
 * row, same id, so a resent batch is idempotent in PostHog like everything
 * else this module sends. `request_received` has no engine-minted uuid of its
 * own, and the `chat_request:` prefix keeps the id off any other event's.
 */
export async function requestUuid(requestId: string, ts: number): Promise<string> {
  const data = new TextEncoder().encode(`chat_request:${requestId}:${ts}`);
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data)).slice(0, 16);
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x80; // version 8
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80; // RFC variant
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Person properties kept current on every turn; drives cohorts (Q9) and People filters (Q3). */
function personProperties(evt: CleanEvent): Record<string, unknown> {
  return compact({
    org: evt.org,
    client_id: evt.client_id,
    user_country: evt.user_country,
    // Latest known target language, so People can be filtered by it.
    target_language: evt.target_language,
  });
}

/** One `$ai_span` per tool call, parented to the turn's trace. */
export function toToolCallSpans(
  evt: CleanEvent,
  history?: HistoryFacts
): Array<{ uuid: string; timestamp: Date; properties: Record<string, unknown> }> {
  return (evt.tool_calls ?? []).map((call, i) => {
    const uuid = toolCallUuid(evt.turn_id as string, i);
    return {
      uuid,
      timestamp: new Date(call.started_at),
      properties: compact({
        $ai_trace_id: evt.turn_id,
        $ai_span_id: uuid,
        $ai_parent_id: evt.turn_id,
        $ai_span_name: call.name,
        $ai_session_id: evt.session_id,
        $ai_latency: call.duration_ms / 1000,
        $ai_is_error: !call.ok,
        tool_name: call.name,
        server_id: call.server_id,
        // Which host tool ran this call, if any — the direct-vs-sandbox split.
        via: call.via,
        turn_id: evt.turn_id,
        org: evt.org,
        client_id: evt.client_id,
        engine_version: evt.engine_version,
        backfilled: history ? true : undefined,
      }),
    };
  });
}

/**
 * The client's options, exported so a test can drive the REAL client with the
 * REAL settings — the queue ceiling below is only worth anything if what ships
 * and what is tested are the same object.
 *
 * PostHog's default batching is `setTimeout`-driven and does not fire reliably
 * in workerd, so we flush on every capture and drain explicitly instead. The
 * `fetch` wrapper must be an arrow — posthog-node calls it as a method on its
 * options object, and the bare native function throws "Illegal invocation".
 */
export function posthogClientOptions(env: PostHogEnv): PostHogOptions {
  return {
    host: env.POSTHOG_HOST ?? 'https://us.i.posthog.com',
    flushAt: 1,
    flushInterval: 0,
    // Above the worst legal fan-out: the default silently drops. See the constant.
    maxQueueSize: POSTHOG_MAX_QUEUE_SIZE,
    disableGeoip: true, // would geolocate the Cloudflare colo, not the user
    fetch: (url, options) => fetch(url, options),
  };
}

/** Build a client for ONE invocation. Never a module singleton. */
function createClient(env: PostHogEnv): PostHog | null {
  if (!env.POSTHOG_API_KEY) return null;
  return new PostHog(env.POSTHOG_API_KEY, posthogClientOptions(env));
}

/**
 * The oldest FLUSH_LIMIT settled, unsent turns, with the session D1 holds NOW
 * - which is the whole point. Binds: ?1 settle cutoff (queued at or before).
 */
const SELECT_SETTLED = `
  SELECT ${EVENT_COLUMN_LIST}, posthog_queued_at FROM events
   WHERE posthog_queued_at IS NOT NULL AND posthog_emitted_at IS NULL
     AND posthog_queued_at <= ?1 AND posthog_backfill IS NULL
     AND event = 'chat_turn' AND user_hash IS NOT NULL AND turn_id IS NOT NULL
   ORDER BY posthog_queued_at, ts
   LIMIT ${FLUSH_LIMIT}`;

/**
 * The newest unsent HISTORY rows, up to ?1 - what this tick's live turns left
 * of FLUSH_LIMIT. No settle cutoff: their sessions settled long ago. The
 * subquery reads the person's first-seen time; one PostHog person spans orgs,
 * so it takes the earliest.
 */
const SELECT_HISTORY = `
  SELECT ${EVENT_COLUMN_LIST},
         (SELECT MIN(u.first_seen_ts) FROM users u WHERE u.user_hash = events.user_hash)
           AS first_seen_ts
    FROM events
   WHERE posthog_queued_at IS NOT NULL AND posthog_emitted_at IS NULL
     AND posthog_backfill = 1 AND user_hash IS NOT NULL
     AND ((event = 'chat_turn' AND turn_id IS NOT NULL) OR event = 'request_received')
   ORDER BY ts DESC
   LIMIT ?1`;

type HistoryRow = EventRow & { first_seen_ts: number | null };

type SettledRow = EventRow & { posthog_queued_at: number };

/** Final marker, written only once PostHog has accepted the batch. */
const MARK_EMITTED = `UPDATE events SET posthog_emitted_at = ?1
  WHERE request_id = ?2 AND event = ?3 AND ts = ?4`;

/**
 * One queued row on its way out: a live turn, or a history row with its extra
 * facts. `late` marks a live turn queued long after it happened (LATE_TURN_MS).
 */
type Outgoing = { evt: CleanEvent; history?: HistoryFacts; late?: boolean };

function warn(event: string, turns: number, error: unknown): void {
  console.warn(
    JSON.stringify({
      event,
      level: 'warn',
      turns,
      error: error instanceof Error ? error.message : String(error),
    })
  );
}

/** Event-level, never $set: the same person can appear in both environments. */
function environmentOf(env: PostHogEnv): Record<string, string> {
  return env.ENVIRONMENT ? { environment: env.ENVIRONMENT } : {};
}

/** Capture one queued row: a history request as one `chat_request`, anything else as a turn. */
function captureOutgoing(
  client: PostHog,
  out: Outgoing,
  text: SpooledText | undefined,
  env: PostHogEnv
): void {
  const { evt, history } = out;
  if (history && evt.event === 'request_received') {
    client.capture({
      distinctId: evt.user_hash as string,
      event: HISTORY_REQUEST_EVENT,
      properties: { ...toRequestProperties(evt, history), ...environmentOf(env) },
      timestamp: new Date(evt.ts),
      // Always set for a request row: selectOutgoing derives it.
      uuid: history.uuid as string,
    });
    return;
  }
  captureTurn(client, out, text, env);
}

/**
 * Capture one turn: its tool-call spans first, then the generation they belong
 * to, then the plain `$set` event that updates the person.
 */
function captureTurn(
  client: PostHog,
  { evt, history, late }: Outgoing,
  text: SpooledText | undefined,
  env: PostHogEnv
): void {
  const distinctId = evt.user_hash as string;
  const environment = environmentOf(env);
  for (const span of toToolCallSpans(evt, history)) {
    client.capture({
      distinctId,
      event: '$ai_span',
      properties: { ...span.properties, ...environment },
      timestamp: span.timestamp,
      uuid: span.uuid,
    });
  }
  client.capture({
    distinctId,
    event: '$ai_generation',
    properties: { ...toGenerationProperties(evt, text, history), ...environment },
    timestamp: new Date(evt.ts),
    // turn_id is a UUID minted per turn by the engine. Using it as the
    // event uuid makes a retried or replayed send idempotent in PostHog.
    uuid: evt.turn_id as string,
  });
  const person = toPersonUpdateProperties(evt, history, late);
  if (person) {
    client.capture({
      distinctId,
      event: '$set',
      properties: { ...person, ...environment },
      timestamp: new Date(evt.ts),
      uuid: personUpdateUuid(evt.turn_id as string),
    });
  }
}

/** Capture every turn and drain the client; throws if PostHog rejected the batch. */
async function sendGenerations(
  client: PostHog,
  turns: Outgoing[],
  texts: Map<string, SpooledText>,
  env: PostHogEnv
): Promise<void> {
  // posthog-node reports transport failures on its emitter and then swallows
  // them inside shutdown(), so this is the only way to learn a send failed.
  let failure: unknown = null;
  client.on('error', (error: unknown) => {
    failure = error;
  });
  // Enqueue a chunk, drain, repeat, so the queue holds one chunk's fan-out
  // rather than the whole tick's. A flush that rejects propagates instead of
  // shutting down: the tick has already failed, nothing will be marked, and a
  // second drain would only replay the same retries against a dead endpoint.
  for (let i = 0; i < turns.length; i += SEND_CHUNK_TURNS) {
    for (const out of turns.slice(i, i + SEND_CHUNK_TURNS)) {
      const text = out.evt.turn_id === null ? undefined : texts.get(out.evt.turn_id);
      captureOutgoing(client, out, text, env);
    }
    await client.flush();
  }
  await client.shutdown();
  if (failure !== null) throw failure;
}

/**
 * What one flush tick did. `hasKey` false means the queue-and-wait state (no
 * `POSTHOG_API_KEY`), which is supported behaviour, not an error; `eligible`
 * greater than `sent` means the send failed and the turns stayed queued.
 */
export type FlushSummary = {
  hasKey: boolean;
  eligible: number;
  sent: number;
  /** How many of `eligible` were history rows (issue #51 backfill). */
  history: number;
  sweptText: number;
};

/** The settled live turns, then history rows in whatever room they leave. */
async function selectOutgoing(db: D1Database, env: PostHogEnv, nowMs: number): Promise<Outgoing[]> {
  const live = await db
    .prepare(SELECT_SETTLED)
    .bind(nowMs - posthogSettleMs(env.POSTHOG_SETTLE_SECONDS))
    .all<SettledRow>();
  const out: Outgoing[] = live.results.map((row) => {
    const evt = rowToCleanEvent(row);
    return { evt, late: row.posthog_queued_at - evt.ts > LATE_TURN_MS };
  });
  const room = FLUSH_LIMIT - out.length;
  if (room <= 0) return out;
  const old = await db.prepare(SELECT_HISTORY).bind(room).all<HistoryRow>();
  for (const row of old.results) {
    const evt = rowToCleanEvent(row);
    const uuid =
      evt.event === 'request_received' ? await requestUuid(evt.request_id, evt.ts) : null;
    out.push({ evt, history: { firstSeenTs: row.first_seen_ts, uuid } });
  }
  return out;
}

/**
 * Emit every settled, unsent turn as an `$ai_generation` (plus one `$ai_span`
 * per tool call and one `$set` person update). Runs from the once-a-minute cron and nowhere else.
 *
 * Fails OPEN with respect to ingest: D1 is the durable record and was written
 * by the tail handler long before this runs. Delivery itself is at-least-once:
 * a turn is marked emitted only after PostHog accepts it, so a tick that
 * fails or dies leaves its rows for the next tick, and `turn_id` as the event
 * uuid — with span uuids derived from it — makes the resend idempotent in
 * PostHog.
 *
 * Spooled conversation text rides along with its turn and is deleted in the
 * same batch that marks the turn emitted. Text that never gets sent is swept
 * after a day on every tick — before the key check, on purpose, so spooled
 * text cannot outlive a day even on a worker that is not sending to PostHog.
 * The sweep re-labels the turns it strips (`spool_expired`) in the same
 * transaction, so a turn sent after a long outage never claims text it lost.
 *
 * Returns a summary of the run rather than a bare count, because three of its
 * exits are silent by design — no API key, nothing settled, send failed — and
 * the cron heartbeat has to be able to tell them apart. See `FlushSummary`.
 */
export async function flushQueuedTurns(
  db: D1Database,
  env: PostHogEnv,
  nowMs: number
): Promise<FlushSummary> {
  const sweptText = await sweepExpiredText(db, nowMs);
  const client = createClient(env);
  if (!client) return { hasKey: false, eligible: 0, sent: 0, history: 0, sweptText };

  const outgoing = await selectOutgoing(db, env, nowMs);
  const history = outgoing.filter((out) => out.history).length;
  if (outgoing.length === 0) return { hasKey: true, eligible: 0, sent: 0, history, sweptText };
  const turnIds = outgoing.flatMap(({ evt }) => (evt.turn_id === null ? [] : [evt.turn_id]));
  const texts = await loadSpooledText(db, turnIds);

  const eligible = outgoing.length;
  try {
    await sendGenerations(client, outgoing, texts, env);
    await db.batch([
      ...outgoing.map(({ evt }) =>
        db.prepare(MARK_EMITTED).bind(nowMs, evt.request_id, evt.event, evt.ts)
      ),
      ...turnIds.map((turnId) => db.prepare(DELETE_TEXT).bind(turnId)),
    ]);
    return { hasKey: true, eligible, sent: eligible, history, sweptText };
  } catch (error) {
    warn('posthog_emit_failed', eligible, error);
    // nothing marked, nothing deleted: the next tick sends these again
    return { hasKey: true, eligible, sent: 0, history, sweptText };
  }
}
