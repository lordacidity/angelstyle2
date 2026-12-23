// Where Ballpark's games are kept: a private `ballpark` bucket in the Vids Supabase
// project (VIDS_SUPABASE_URL and _SECRET_KEY, already set for the Vids library),
// so the game needs no table and does not depend on the Railway database.
//
// Vercel runs many instances with no shared memory, and a file can't be locked, so
// nothing here is ever changed in place. Every move is a new file whose NAME is the
// move; a room is all its moves replayed in order through ./engine.ts. Two people
// tapping at once make two files, and one listing is enough to see the whole game.
//
//   open/CODE          made with the room, so old ones can be found and cleared
//   CODE/<move>        the moves
//   CODE-seen/<player> touched every few seconds by each phone
//
// Server-only.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { randomBytes, randomInt } from 'node:crypto';
import { act, createRoom, GameError, join, newSeed, newWho, viewFor, type Action, type Player, type Room, type Who } from './engine';
import type { View } from './types';

const BUCKET = 'ballpark';
const DAY_MS = 86_400_000;
const g = globalThis as unknown as { __ballparkSb?: SupabaseClient; __ballparkBucket?: Promise<void> };

function files() {
  if (!g.__ballparkSb) {
    const url = process.env.VIDS_SUPABASE_URL;
    const key = process.env.VIDS_SUPABASE_SECRET_KEY;
    if (!url || !key) throw new Error('VIDS_SUPABASE_URL / VIDS_SUPABASE_SECRET_KEY not set');
    g.__ballparkSb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return g.__ballparkSb.storage.from(BUCKET);
}

function ensureBucket(): Promise<void> {
  g.__ballparkBucket ??= (async () => {
    files();
    const { error } = await g.__ballparkSb!.storage.getBucket(BUCKET);
    if (!error) return;
    const made = await g.__ballparkSb!.storage.createBucket(BUCKET, { public: false });
    if (made.error && !/exists/i.test(made.error.message)) throw new Error(`bucket: ${made.error.message}`);
  })().catch((e) => { g.__ballparkBucket = undefined; throw e; });
  return g.__ballparkBucket;
}

async function put(path: string) {
  const { error } = await files().upload(path, '1', { contentType: 'text/plain', upsert: true });
  if (error) throw new Error(`write: ${error.message}`);
}

interface Entry { name: string; created_at: string | null; updated_at: string | null }

async function list(folder: string, max = Infinity): Promise<Entry[]> {
  const all: Entry[] = [];
  for (;;) {
    const limit = Math.min(1000, max - all.length);
    const { data, error } = await files().list(folder, { limit, offset: all.length, sortBy: { column: 'created_at', order: 'asc' } });
    if (error) throw new Error(`list: ${error.message}`);
    all.push(...data);
    if (data.length < limit || all.length >= max) return all;
  }
}

// ── Moves ────────────────────────────────────────────────────────────────────

type Move =
  | { t: 'create'; who: Who; name: unknown; follow: boolean; seed: string }
  | { t: 'join'; who: Who; name: unknown; follow: boolean }
  | { t: 'act'; by: string; a: Action };

/** The random part keeps two identical moves from landing on one name. */
const nameOf = (m: Move) => Buffer.from(JSON.stringify([randomBytes(4).toString('hex'), m])).toString('base64url');
const moveOf = (name: string) => JSON.parse(Buffer.from(name, 'base64url').toString())[1] as Move;
const add = (code: string, m: Move) => put(`${code}/${nameOf(m)}`);

/** Only the fields a move can use, so nobody can send a file name too long to store. */
function trim(a: Action): Action {
  const out: Action = {};
  for (const k of ['type', 'step', 'player', 'rounds', 'text', 'value', 'from']) {
    const v = a[k];
    if (typeof v === 'number') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 200);
  }
  return out;
}

async function load(code: string): Promise<Room> {
  const entries = await list(code);
  entries.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || (a.name < b.name ? -1 : 1));
  let room: Room | null = null;
  for (const e of entries) {
    const m = moveOf(e.name);
    try {
      if (m.t === 'create') room ??= createRoom(code, m.name, m.follow, m.who, m.seed).room;
      else if (!room) continue;
      else if (m.t === 'join') join(room, m.name, m.follow, m.who);
      else {
        const me = room.players.find((p) => p.id === m.by);
        if (me) act(room, me, m.a);
      }
    } catch (err) {
      // Broke a rule by the time its turn came, such as the second of two
      // people who took the same name at once. It simply doesn't count.
      if (!(err instanceof GameError)) throw err;
    }
  }
  if (!room || !room.players.length) throw new GameError(NO_GAME, 404);
  room.version = entries.length;
  return room;
}

// ── Who is around ────────────────────────────────────────────────────────────

/** Phones check in about once a second; the row is only touched this often. */
const SEEN_EVERY_MS = 5_000;
const AWAY_AFTER_MS = 15_000;
/** The host's phone has been gone this long: someone else can run the game. */
const HOST_GONE_MS = 45_000;

type Seen = Record<string, number>;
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


const checkIn = (code: string, id: string) =>
  put(`${code}-seen/${id}`).catch((err) => console.error('[ballpark] check-in:', err.message));

async function seenIn(code: string): Promise<Seen> {
  const now = Date.now();
  return Object.fromEntries((await list(`${code}-seen`)).map((e) => [e.name, Date.parse(e.updated_at ?? '') || now]));
}

// ── What the API calls ───────────────────────────────────────────────────────

/** Clears a few of the oldest games, a day after they were opened. */
async function clearOld(now: number) {
  for (const e of await list('open', 5)) {
    if (now - Date.parse(e.created_at ?? '') < DAY_MS) return;
    const paths = [`open/${e.name}`];
    for (const folder of [e.name, `${e.name}-seen`]) paths.push(...(await list(folder)).map((f) => `${folder}/${f.name}`));
    for (let i = 0; i < paths.length; i += 500) await files().remove(paths.slice(i, i + 500).reverse());
  }
}

export async function create(name: unknown, canFollow: unknown): Promise<{ token: string; view: View }> {
  const who = newWho();
  const seed = newSeed();
  const now = Date.now();
  createRoom('', name, canFollow, who, seed); // throws if the name won't do
  await ensureBucket();
  await clearOld(now).catch((err) => console.error('[ballpark] cleanup:', err.message));
  for (let tries = 0; tries < 8; tries++) {
    const code = Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    if ((await list(code, 1)).length) continue;
    await add(code, { t: 'create', who, name: String(name).slice(0, 200), follow: canFollow === true, seed });
    await Promise.all([put(`open/${code}`), checkIn(code, who.id)]);
    const room = await load(code);
    return { token: who.token, view: show(room, auth(room, who.token), {}, now) };
  }
  throw new Error('could not find a free room code');
}

export async function joinRoom(code: string, name: unknown, canFollow: unknown): Promise<{ token: string; view: View }> {
  const who = newWho();
  join(await load(code), name, canFollow, who); // on a throwaway copy, for its errors
  await add(code, { t: 'join', who, name: String(name).slice(0, 200), follow: canFollow === true });
  await checkIn(code, who.id);
  const [room, seen] = await Promise.all([load(code), seenIn(code)]);
  const me = room.players.find((p) => p.token === who.token);
  if (!me) throw new GameError('Someone just beat you to that name or the last seat. Try again.');
  return { token: who.token, view: show(room, me, seen, Date.now()) };
}

export async function play(code: string, token: string, raw: Action): Promise<{ view: View | null }> {
  const action = trim(raw);
  const before = await load(code);
  const me = auth(before, token);
  if (action.type === 'takeover') throw new GameError('Unknown action.');
  act(before, me, action); // on a throwaway copy, for its errors
  await add(code, { t: 'act', by: me.id, a: action });
  if (!before.players.length) return { view: null };
  const [room, seen] = await Promise.all([load(code), seenIn(code)]);
  const still = room.players.find((p) => p.id === me.id);
  return { view: still ? show(room, still, seen, Date.now()) : null };
}

export async function look(code: string, token: string): Promise<{ view: View }> {
  const [first, seen] = await Promise.all([load(code), seenIn(code)]);
  let room = first;
  const now = Date.now();
  const me = auth(room, token);
  if (gone(seen, me.id, now, SEEN_EVERY_MS)) await checkIn(code, me.id);
  if (room.host !== me.id && gone(seen, room.host, now, HOST_GONE_MS)) {
    await add(code, { t: 'act', by: me.id, a: { type: 'takeover', from: room.host } });
    room = await load(code);
  }
  return { view: show(room, auth(room, token), seen, now) };
}
