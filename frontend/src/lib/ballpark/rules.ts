// Numbers both the server and the phone need.
export const MAX_PLAYERS = 12;
export const MAX_NAME = 14;
export const MAX_CLUE = 60;
export const MAX_ROUNDS = 5;
export const REROLLS = 2;

/** How far off (on the 0 to 100 scale) still earns how much, closest first. */
export const BANDS = [
  { within: 3, points: 10 },
  { within: 8, points: 7 },
  { within: 14, points: 4 },
  { within: 21, points: 2 },
] as const;

export function pointsFor(guess: number, target: number): number {
  const off = Math.abs(guess - target);
  return BANDS.find((b) => off <= b.within)?.points ?? 0;
}
