// The rules of Ballpark, with no database and no network in them. A room is one
// plain object; every function here takes it and changes it. The store
// (./store.ts) keeps the list of moves and replays them through here, so the
// same moves must always give the same room: chance comes from roll(), never
// from Math.random or the clock.
//
// A round: everyone gets their own scale and hidden target and writes a clue at
// the same time. Then the clues are played one by one: everybody but its author
// guesses, all at once, and the target is shown. Clues are anonymous: nothing a
// phone is sent says, or lets you work out, who wrote one.

import { createHash, randomBytes } from 'node:crypto';
import { SPECTRUMS } from './spectrums';
import type { View } from './types';
import { MAX_CLUE, MAX_NAME, MAX_PLAYERS, MAX_ROUNDS, REROLLS, pointsFor } from './rules';

export interface Player {
  id: string;
  /** Secret, known only to that player's phone. Never leaves the server otherwise. */
  token: string;
  name: string;
  /** Grammy or Mergirl: may answer with the group's average when a scale is news to them. */
  canFollow: boolean;
  guessPoints: number;
  cluePoints: number;
}

export interface Clue {
  author: string;
  spectrum: number;
  target: number;
  text: string | null;
  rerolls: number;
  /** null is "go with the group", turned into a number at the reveal. */
  guesses: Record<string, number | null>;
  /** Who went with the group. */
  followed: string[];
}

export interface Room {
  code: string;
  phase: 'lobby' | 'clue' | 'guess' | 'reveal' | 'scores' | 'final';
  /** Goes up on every phase change. A tap sent for an earlier step is ignored,
   *  so a double tap on Next can't skip a clue. */
  step: number;
  /** What chance is worked out from, and how much of it has been used. */
  seed: string;
  rolls: number;
  /** How many moves have been made, so a phone can drop an answer that arrives late. */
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

export interface Who { id: string; token: string }
export const newWho = (): Who => ({ id: randomBytes(6).toString('hex'), token: randomBytes(16).toString('hex') });
export const newSeed = () => randomBytes(16).toString('hex');

/** A whole number from min up to but not including max. */
function roll(room: Room, max: number, min = 0): number {
  const n = createHash('sha256').update(`${room.seed}:${room.rolls++}`).digest().readUInt32BE(0);
  return min + (n % (max - min));
}

export function cleanText(v: unknown, max: number): string {
  return [...String(v ?? '').replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\u200d' ? c : ' ')).replace(/\s+/g, ' ').trim()]
    .slice(0, max).join('').trim();
}

export function createRoom(code: string, name: unknown, canFollow: unknown = false, who = newWho(), seed = newSeed()): { room: Room; player: Player } {
  const room: Room = {
    code, phase: 'lobby', step: 0, seed, rolls: 0, version: 0, host: '', rounds: 3, round: 0,
    players: [], clues: [], current: 0, dealt: [], used: [],
  };
  const player = join(room, name, canFollow, who);
  room.host = player.id;
  return { room, player };
}

export function join(room: Room, rawName: unknown, canFollow: unknown = false, who = newWho()): Player {
  const name = cleanText(rawName, MAX_NAME);
  if (!name) throw new GameError('Put in a name first.');
  if (room.players.length >= MAX_PLAYERS) throw new GameError(`This game is full (${MAX_PLAYERS} players).`);
  if (room.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new GameError('Someone in this game already has that name.');
  }
  const player: Player = { id: who.id, token: who.token, name, canFollow: canFollow === true, guessPoints: 0, cluePoints: 0 };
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
  const pick = free[roll(room, free.length)];
  room.used.push(pick);
  room.dealt.push(pick);
  return pick;
}

/** A swap uses up a scale, so only when the rounds still to come can spare one. */
const canSwap = (room: Room, clue: Clue) =>
  clue.rerolls < REROLLS && left(room) > room.players.length * (room.rounds - room.round);

function deal(room: Room, author: string): Clue {
  return { author, spectrum: draw(room), target: roll(room, 98, 3), text: null, rerolls: 0, guesses: {}, followed: [] };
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

const mean = (n: number[]) => n.reduce((a, b) => a + b, 0) / n.length;

/** What each guess came to. Only complete once reveal() has filled in the group's. */
const scoresOf = (clue: Clue) => Object.entries(clue.guesses)
  .filter((e): e is [string, number] => e[1] !== null)
  .map(([player, value]) => ({ player, value, points: pointsFor(value, clue.target) }));

/** The clue's own score: half the average of what the people who really
 *  guessed it got, so at most 5. Going with the group is not a guess. */
function clueScore(clue: Clue): number {
  const got = scoresOf(clue).filter((s) => !clue.followed.includes(s.player)).map((s) => s.points);
  return got.length ? Math.round(mean(got) / 2) : 0;
}

function reveal(room: Room) {
  const clue = room.clues[room.current];
  const real = Object.values(clue.guesses).filter((v) => v !== null);
  for (const [player, value] of Object.entries(clue.guesses)) {
    if (value !== null) continue;
    // With nobody to follow there is no answer, so it counts as no guess.
    if (real.length) { clue.guesses[player] = Math.round(mean(real)); clue.followed.push(player); }
    else delete clue.guesses[player];
  }
  const scores = scoresOf(clue);
  for (const p of room.players) {
    p.guessPoints += scores.find((s) => s.player === p.id)?.points ?? 0;
    if (p.id === clue.author) p.cluePoints += clueScore(clue);
  }
  go(room, 'reveal');
}

function beginGuessing(room: Room) {
  room.clues = room.clues.filter((c) => c.text !== null);
  // Dealt in player order, so played in that order they would name themselves.
  for (let i = room.clues.length - 1; i > 0; i--) {
    const j = roll(room, i + 1);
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

  // The host's phone went quiet (the store decides when) and this player steps in.
  if (a.type === 'takeover') { if (room.host === a.from) room.host = me.id; return; }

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
      if (a.value === 'group') {
        if (!me.canFollow) throw new GameError('Only Grammy and Mergirl can do that.', 403);
        clue.guesses[me.id] = null;
        settle(room);
        return;
      }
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
      canFollow: me.canFollow,
      followed: clue.guesses[me.id] === null || clue.followed.includes(me.id),
      myGuess: clue.guesses[me.id] ?? null,
      target: shown || clue.author === me.id ? clue.target : null,
      guesses: shown
        ? scoresOf(clue)
          .map(({ player, value, points }) => ({ mine: player === me.id, value, points }))
          .sort((a, b) => a.value - b.value)
        : null,
      clueScore: shown ? clueScore(clue) : null,
    } : null,
  };
}
