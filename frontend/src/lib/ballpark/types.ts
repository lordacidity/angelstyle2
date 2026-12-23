// What the server sends one player's phone.
export interface ViewPlayer {
  id: string; name: string;
  /** Zero while clues are being played: a score that moves gives away whose clue it was. */
  guessPoints: number; cluePoints: number;
  /** Has written their clue. Not reported for guesses, for the same reason. */
  done: boolean;
  /** Their phone has not been heard from for a while. */
  away: boolean;
}

export interface View {
  code: string;
  phase: 'lobby' | 'clue' | 'guess' | 'reveal' | 'scores' | 'final';
  step: number;
  version: number;
  me: string;
  host: string;
  rounds: number;
  /** The most clues each that this many players can have with no scale repeating. */
  maxRounds: number;
  round: number;
  players: ViewPlayer[];
  writing: { ends: [string, string]; target: number; text: string | null; rerollsLeft: number } | null;
  clue: {
    number: number; of: number; mine: boolean; ends: [string, string]; text: string;
    /** May go with the group on this clue, and has. */
    canFollow: boolean; followed: boolean;
    myGuess: number | null;
    target: number | null;
    guessesIn: number; guessers: number;
    guesses: { mine: boolean; value: number; points: number }[] | null;
    clueScore: number | null;
  } | null;
}
