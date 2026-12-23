// The rules of Ballpark, with no database and no network in them. A room is one
// plain object; every function here takes it and changes it. The store
// (./store.ts) loads it, calls in here, and writes it back under a row lock.
//
// A round: everyone gets their own scale and hidden target and writes a clue at
// the same time. Then the clues are played one by one: everybody but its author
// guesses, all at once, and the target is shown. Clues are anonymous: nothing a
// phone is sent says, or lets you work out, who wrote one.

import { randomBytes, randomInt } from 'node:crypto';
import { SPECTRUMS } from './spectrums';
import type { View } from './types';
import { MAX_CLUE, MAX_NAME, MAX_PLAYERS, MAX_ROUNDS, REROLLS, pointsFor } from './rules';

export interface Player {
  id: string;
  /** Secret, known only to that player's phone. Never leaves the server otherwise. */
  token: string;
  name: string;
  guessPoints: number;
  cluePoints: number;
}

export interface Clue {
  author: string;
  spectrum: number;
  target: number;
  text: string | null;
  rerolls: number;
  guesses: Record<string, number>;
}

export interface Room {
  code: string;
  phase: 'lobby' | 'clue' | 'guess' | 'reveal' | 'scores' | 'final';
  /** Goes up on every phase change. A tap sent for an earlier step is ignored,
   *  so a double tap on Next can't skip a clue. */
  step: number;
  /** Goes up on every write, so a phone can drop an answer that arrives late. */
  version: number;
  host: string;
  rounds: number;
  round: number;
  players: Player[];
  clues: Clue[];
  current: number;
  /** Scales dealt in this game; none of them comes up again in it. */
  dealt: number[];
  /** Scales dealt since the room last ran through the deck, across games. */
  used: number[];
}

/** A rule was broken; the message is shown to the player as is. */
export class GameError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const id = (bytes: number) => randomBytes(bytes).toString('hex');

export function cleanText(v: unknown, max: number): string {
  return [...String(v ?? '').replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\u200d' ? c : ' ')).replace(/\s+/g, ' ').trim()]
    .slice(0, max).join('').trim();
}

export function createRoom(code: string, name: unknown): { room: Room; player: Player } {
  const room: Room = {
    code, phase: 'lobby', step: 0, version: 0, host: '', rounds: 3, round: 0,
    players: [], clues: [], current: 0, dealt: [], used: [],
  };
  const player = join(room, name);
  room.host = player.id;
  return { room, player };
}

export function join(room: Room, rawName: unknown): Player {
  const name = cleanText(rawName, MAX_NAME);
  if (!name) throw new GameError('Put in a name first.');
  if (room.players.length >= MAX_PLAYERS) throw new GameError(`This game is full (${MAX_PLAYERS} players).`);
  if (room.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new GameError('Someone in this game already has that name.');
  }
  const player: Player = { id: id(6), token: id(16), name, guessPoints: 0, cluePoints: 0 };
  room.players.push(player);
  // Joining while clues are being written gets you one to write too.
  if (room.phase === 'clue' && left(room)) room.clues.push(deal(room, player.id));
  // One more player needs more scales; play fewer rounds rather than repeat any.
  room.rounds = Math.min(room.rounds, maxRounds(room));
  return player;
}

/** Scales not dealt yet in this game. */
const left = (room: Room) => SPECTRUMS.length - room.dealt.length;

/** The most rounds this many players can have without a scale coming up twice. */
const maxRounds = (room: Room) =>
  Math.min(MAX_ROUNDS, Math.max(room.round, room.round + Math.floor(left(room) / room.players.length)));

/** Never repeats within a game, and prefers scales the room hasn't seen in
 *  earlier games either. Callers check left() first. */
function draw(room: Room): number {
  const all = SPECTRUMS.map((_, i) => i);
  let free = all.filter((i) => !room.used.includes(i));
  if (!free.length) {
    room.used = [...room.dealt];
    free = all.filter((i) => !room.used.includes(i));
  }
  const pick = free[randomInt(free.length)];
  room.used.push(pick);
  room.dealt.push(pick);
  return pick;
}

/** A swap uses up a scale, so only when the rounds still to come can spare one. */
const canSwap = (room: Room, clue: Clue) =>
  clue.rerolls < REROLLS && left(room) > room.players.length * (room.rounds - room.round);

function deal(room: Room, author: string): Clue {
  return { author, spectrum: draw(room), target: randomInt(3, 98), text: null, rerolls: 0, guesses: {} };
}

function go(room: Room, phase: Room['phase']) {
  room.phase = phase;
  room.step += 1;
}

function startRound(room: Room) {
  room.round += 1;
  room.current = 0;
  room.clues = [];
  for (const p of room.players) room.clues.push(deal(room, p.id));
  go(room, 'clue');
}

const guessersOf = (room: Room, clue: Clue) => room.players.filter((p) => p.id !== clue.author);

/** The clue's own score: the average of what everyone who guessed it got. */
function clueScore(clue: Clue): number {
  const got = Object.values(clue.guesses).map((g) => pointsFor(g, clue.target));
  return got.length ? Math.round(got.reduce((a, b) => a + b, 0) / got.length) : 0;
}

function reveal(room: Room) {
  const clue = room.clues[room.current];
  for (const p of room.players) {
    if (p.id in clue.guesses) p.guessPoints += pointsFor(clue.guesses[p.id], clue.target);
    if (p.id === clue.author) p.cluePoints += clueScore(clue);
  }
  go(room, 'reveal');
}

function beginGuessing(room: Room) {
  room.clues = room.clues.filter((c) => c.text !== null);
  // Dealt in player order, so played in that order they would name themselves.
  for (let i = room.clues.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [room.clues[i], room.clues[j]] = [room.clues[j], room.clues[i]];
  }
  room.current = 0;
  go(room, 'guess');
}

function nextClue(room: Room) {
  if (room.current + 1 < room.clues.length) {
    room.current += 1;
    go(room, 'guess');
  } else if (room.round < room.rounds) go(room, 'scores');
  else go(room, 'final');
}

/** Moves on by itself once nobody is left to wait for. */
function settle(room: Room) {
  if (room.phase === 'clue' && room.clues.length && room.clues.every((c) => c.text !== null)) beginGuessing(room);
  else if (room.phase === 'guess') {
    const clue = room.clues[room.current];
    const guessers = guessersOf(room, clue);
    if (guessers.length && guessers.every((p) => p.id in clue.guesses)) reveal(room);
  }
}

function toLobby(room: Room) {
  for (const p of room.players) { p.guessPoints = 0; p.cluePoints = 0; }
  room.round = 0;
  room.clues = [];
  room.dealt = [];
  room.current = 0;
  // Whoever joined during the last game counts from here on.
  room.rounds = Math.min(room.rounds, maxRounds(room));
  go(room, 'lobby');
}

function remove(room: Room, playerId: string) {
  room.players = room.players.filter((p) => p.id !== playerId);
  if (!room.players.length) return;
  if (room.host === playerId) room.host = room.players[0].id;
  if (room.phase === 'lobby' || room.phase === 'final') return;
  if (room.players.length < 2) { toLobby(room); return; }

  if (room.phase === 'clue') {
    room.clues = room.clues.filter((c) => c.author !== playerId);
  } else {
    // Clues already played stay put; the ones they had waiting are dropped.
    const at = room.clues[room.current];
    room.clues = room.clues.filter((c, i) => c.author !== playerId || i <= room.current);
    if (room.phase === 'guess' && at.author === playerId) { nextClue(room); return; }
    if (room.phase === 'guess') delete at.guesses[playerId];
  }
  settle(room);
}

export interface Action { type?: unknown; step?: unknown; [k: string]: unknown }

export function act(room: Room, me: Player, a: Action): void {
  const hostOnly = () => { if (room.host !== me.id) throw new GameError('Only the host can do that.', 403); };

  if (a.type === 'leave') { remove(room, me.id); return; }
  if (a.type === 'kick') {
    hostOnly();
    if (a.player !== me.id) remove(room, String(a.player));
    return;
  }

  // Everything below belongs to one moment of the game. If the room has moved
  // on since the tap, let it go: the phone gets the current state back anyway.
  if (a.step !== room.step) return;

  switch (a.type) {
    case 'rounds': {
      hostOnly();
      const n = Number(a.rounds);
      if (room.phase === 'lobby' && Number.isInteger(n) && n >= 1 && n <= maxRounds(room)) room.rounds = n;
      return;
    }
    case 'start':
      hostOnly();
      if (room.phase !== 'lobby') return;
      if (room.players.length < 2) throw new GameError('You need at least 2 players.');
      startRound(room);
      return;
    case 'reroll': {
      const mine = room.clues.find((c) => c.author === me.id);
      if (room.phase !== 'clue' || !mine || mine.text !== null || !canSwap(room, mine)) return;
      // The words change, the target stays: otherwise you could fish for an easy one.
      mine.spectrum = draw(room);
      mine.rerolls += 1;
      return;
    }
    case 'clue': {
      const mine = room.clues.find((c) => c.author === me.id);
      if (room.phase !== 'clue' || !mine || mine.text !== null) return;
      const text = cleanText(a.text, MAX_CLUE);
      if (!text) throw new GameError('Write a clue first.');
      mine.text = text;
      settle(room);
      return;
    }
    case 'guess': {
      const clue = room.clues[room.current];
      const value = Number(a.value);
      if (room.phase !== 'guess' || clue.author === me.id || me.id in clue.guesses) return;
      if (typeof a.value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new GameError('That guess is off the scale.');
      clue.guesses[me.id] = Math.round(value);
      settle(room);
      return;
    }
    // Stop waiting for whoever put their phone down.
    case 'skip':
      hostOnly();
      if (room.phase === 'clue') {
        if (!room.clues.some((c) => c.text !== null)) throw new GameError('Nobody has written a clue yet.');
        beginGuessing(room);
      } else if (room.phase === 'guess') reveal(room);
      return;
    case 'next':
      hostOnly();
      if (room.phase === 'reveal') nextClue(room);
      else if (room.phase === 'scores') startRound(room);
      return;
    case 'again':
      hostOnly();
      if (room.phase === 'final') toLobby(room);
      return;
    default:
      throw new GameError('Unknown action.');
  }
}

/** What one player is allowed to see. The target and other people's guesses are
 *  left out until the reveal, so they can't be read off the network either. */
export function viewFor(room: Room, me: Player, away: Set<string>): View {
  const clue = room.phase === 'guess' || room.phase === 'reveal' ? room.clues[room.current] : null;
  const mine = room.phase === 'clue' ? room.clues.find((c) => c.author === me.id) : null;
  const shown = room.phase === 'reveal';

  const scored = room.phase === 'scores' || room.phase === 'final';
  const guessers = clue ? guessersOf(room, clue) : [];

  return {
    code: room.code, phase: room.phase, step: room.step, version: room.version,
    me: me.id, host: room.host, rounds: room.rounds, maxRounds: maxRounds(room), round: room.round,
    players: room.players.map((p) => ({
      id: p.id, name: p.name,
      guessPoints: scored ? p.guessPoints : 0, cluePoints: scored ? p.cluePoints : 0,
      done: room.phase === 'clue' && room.clues.find((c) => c.author === p.id)?.text != null, away: away.has(p.id),
    })),
    writing: mine ? {
      ends: SPECTRUMS[mine.spectrum], target: mine.target, text: mine.text, rerollsLeft: canSwap(room, mine) ? REROLLS - mine.rerolls : 0,
    } : null,
    clue: clue ? {
      number: room.current + 1, of: room.clues.length,
      mine: clue.author === me.id, ends: SPECTRUMS[clue.spectrum], text: clue.text ?? '',
      guessesIn: guessers.filter((p) => p.id in clue.guesses).length, guessers: guessers.length,
      myGuess: clue.guesses[me.id] ?? null,
      target: shown || clue.author === me.id ? clue.target : null,
      guesses: shown
        ? Object.entries(clue.guesses)
          .map(([player, value]) => ({ mine: player === me.id, value, points: pointsFor(value, clue.target) }))
          .sort((a, b) => a.value - b.value)
        : null,
      clueScore: shown ? clueScore(clue) : null,
    } : null,
  };
}
