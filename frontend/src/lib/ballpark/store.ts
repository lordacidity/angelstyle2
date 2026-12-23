// Ballpark rooms in Postgres, one row each. BALLPARK_DATABASE_URL is the game's
// own database (Supabase's transaction pooler, so a Railway outage doesn't stop
// it); without it, the Railway one the rest of the site shares. Vercel
// runs many instances with no shared memory, so the row is the game: every
// change locks it, applies the rules (./engine.ts) and writes it back.
//
// Server-only. The table makes itself on first use, like the others.

import pg from 'pg';
import { randomInt } from 'node:crypto';
import { railwayPool, readWithRetry } from '@/lib/railway-pool';
import { act, createRoom, GameError, join, viewFor, type Action, type Player, type Room } from './engine';
import type { View } from './types';

const g = globalThis as unknown as { __ballparkPool?: pg.Pool };

function getPool(): pg.Pool {
  if (g.__ballparkPool) return g.__ballparkPool;
  const connectionString = (process.env.BALLPARK_DATABASE_URL ?? process.env.DATABASE_PUBLIC_URL ?? process.env.DATABASE_URL ?? '').trim();
  if (!connectionString) throw new Error('BALLPARK_DATABASE_URL not set');
  g.__ballparkPool = railwayPool(connectionString, { name: 'ballpark' });
  return g.__ballparkPool;
}

let schemaReady: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  schemaReady ??= getPool().query(`
    CREATE TABLE IF NOT EXISTS ballpark_rooms (
      code       TEXT        PRIMARY KEY,
      state      JSONB       NOT NULL,
      seen       JSONB       NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Supabase can serve public tables to anyone holding the anon key. Row level
    -- security with no policies shuts that; this connection owns the table, so
    -- it is not affected.
    DO $$ BEGIN
      IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'ballpark_rooms'::regclass) THEN
        ALTER TABLE ballpark_rooms ENABLE ROW LEVEL SECURITY;
      END IF;
    END $$;
  `).then(() => {}, (e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/** Phones check in about once a second; the row is only touched this often. */
const SEEN_EVERY_MS = 5_000;
const AWAY_AFTER_MS = 15_000;
/** The host's phone has been gone this long: someone else can run the game. */
const HOST_GONE_MS = 45_000;

type Seen = Record<string, number>;
interface Row { state: Room; seen: Seen; now: string }
const COLS = `state, seen, (extract(epoch from clock_timestamp()) * 1000)::bigint AS now`;

const gone = (seen: Seen, id: string, now: number, ms: number) => now - (seen[id] ?? 0) > ms;

function show(room: Room, me: Player, seen: Seen, now: number): View {
  return viewFor(room, me, new Set(room.players.filter((p) => p.id !== me.id && gone(seen, p.id, now, AWAY_AFTER_MS)).map((p) => p.id)));
}

function auth(room: Room, token: string): Player {
  const me = token ? room.players.find((p) => p.token === token) : undefined;
  if (!me) throw new GameError('You are not in this game.', 401);
  return me;
}

const NO_GAME = 'No game with that code.';
// No vowels and nothing that reads as something else, so a code is easy to call
// out across a room and never spells a word.
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
export const isCode = (v: string) => /^[B-DF-HJ-NP-TV-XZ]{4}$/.test(v);

export async function create(name: unknown, canFollow: unknown): Promise<{ token: string; view: View }> {
  await ensureSchema();
  const pool = getPool();
  await pool.query(`DELETE FROM ballpark_rooms WHERE updated_at < now() - interval '1 day'`);
  for (let tries = 0; tries < 8; tries++) {
    const code = Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    const { room, player } = createRoom(code, name, canFollow);
    const r = await pool.query<{ now: string }>(
      `INSERT INTO ballpark_rooms (code, state, seen)
       VALUES ($1, $2, jsonb_build_object($3::text, (extract(epoch from clock_timestamp()) * 1000)::bigint))
       ON CONFLICT (code) DO NOTHING
       RETURNING (extract(epoch from clock_timestamp()) * 1000)::bigint AS now`,
      [code, JSON.stringify(room), player.id],
    );
    if (r.rows[0]) return { token: player.token, view: show(room, player, {}, Number(r.rows[0].now)) };
  }
  throw new Error('could not find a free room code');
}

/** Loads the room under a lock, lets `change` alter it, saves it. A throw saves nothing. */
async function change<T>(code: string, fn: (room: Room, seen: Seen, now: number) => T): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const r = await client.query<Row>(`SELECT ${COLS} FROM ballpark_rooms WHERE code = $1 FOR UPDATE`, [code]);
    if (!r.rows[0]) throw new GameError(NO_GAME, 404);
    const { state: room, seen, now } = r.rows[0];
    room.version += 1;
    const out = fn(room, seen, Number(now));
    if (room.players.length) {
      await client.query(`UPDATE ballpark_rooms SET state = $2, seen = $3, updated_at = now() WHERE code = $1`,
        [code, JSON.stringify(room), JSON.stringify(seen)]);
    } else {
      await client.query(`DELETE FROM ballpark_rooms WHERE code = $1`, [code]);
    }
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

export function joinRoom(code: string, name: unknown, canFollow: unknown): Promise<{ token: string; view: View }> {
  return change(code, (room, seen, now) => {
    const me = join(room, name, canFollow);
    seen[me.id] = now;
    return { token: me.token, view: show(room, me, seen, now) };
  });
}

export function play(code: string, token: string, action: Action): Promise<{ view: View | null }> {
  return change(code, (room, seen, now) => {
    const me = auth(room, token);
    act(room, me, action);
    seen[me.id] = now;
    for (const id of Object.keys(seen)) if (!room.players.some((p) => p.id === id)) delete seen[id];
    return { view: room.players.includes(me) ? show(room, me, seen, now) : null };
  });
}

export async function look(code: string, token: string): Promise<{ view: View }> {
  await ensureSchema();
  const r = await readWithRetry(() => getPool().query<Row>(`SELECT ${COLS} FROM ballpark_rooms WHERE code = $1`, [code]));
  if (!r.rows[0]) throw new GameError(NO_GAME, 404);
  const { state: room, seen } = r.rows[0];
  const now = Number(r.rows[0].now);
  const me = auth(room, token);

  if (room.host !== me.id && gone(seen, room.host, now, HOST_GONE_MS)) {
    return change(code, (fresh, freshSeen, at) => {
      const who = auth(fresh, token);
      if (gone(freshSeen, fresh.host, at, HOST_GONE_MS)) fresh.host = who.id;
      freshSeen[who.id] = at;
      return { view: show(fresh, who, freshSeen, at) };
    });
  }
  if (gone(seen, me.id, now, SEEN_EVERY_MS)) {
    await getPool().query(
      `UPDATE ballpark_rooms SET seen = seen || jsonb_build_object($2::text, $3::bigint) WHERE code = $1`,
      [code, me.id, now],
    );
  }
  return { view: show(room, me, seen, now) };
}
