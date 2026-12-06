// The Stats screen's numbers: each reviewed real game (db_game_stats) turned into accuracy, results
// and error counts, then rolling averages and "earlier against lately" comparisons over them.
// Pure functions; the screen is components/Stats.tsx.
import { parseTimeControl } from "../game/session";
import { ratingPool } from "../rating";
import type { Color } from "../store";
import { sideAccuracy } from "./report";
import type { Phase } from "./review";

/** One row of db_game_stats, as the server sends it. */
export interface RawGameStat {
  id: number;
  at: string;
  color: Color;
  result: "1-0" | "0-1" | "1/2-1/2";
  termination: string | null;
  source: "chesscom" | "lichess" | null;
  speed: string | null;
  timeControl: string | null;
  opening: string | null;
  myRating: number | null;
  opponentRating: number | null;
  opponentName: string | null;
  startEval: number | null;
  evals: string | null;
  marks: string | null;
  phases: string | null;
  errors: string[];
}

export type Speed = "bullet" | "blitz" | "rapid" | "classical";
export type Outcome = "win" | "draw" | "loss";

export interface GameStat {
  id: number;
  /** When it ended, ms. */
  at: number;
  color: Color;
  outcome: Outcome;
  termination: string;
  source: RawGameStat["source"];
  speed: Speed;
  opening: string | null;
  myRating: number | null;
  opponentRating: number | null;
  opponentName: string | null;
  /** 0–100 as in the game report; null if the evals are incomplete. */
  accuracy: number | null;
  phase: Record<Phase, number | null>;
  /** The student's moves. */
  moves: number;
  inaccuracies: number;
  mistakes: number;
  blunders: number;
  /** Mistakes and blunders that left something hanging. */
  hung: number;
  /** Mistakes and blunders with little time left. */
  timeTrouble: number;
}

const PHASE_OF: Record<string, Phase> = { o: "opening", m: "middlegame", e: "endgame" };
const NO_PHASES = { opening: null, middlegame: null, endgame: null };

function speedOf(g: RawGameStat): Speed {
  const s = g.speed;
  if (s === "bullet" || s === "ultraBullet") return "bullet";
  if (s === "blitz" || s === "rapid") return s;
  if (s) return "classical";
  return ratingPool(parseTimeControl(g.timeControl));
}

export function gameStat(g: RawGameStat): GameStat {
  const marks = g.marks ?? "";
  const evalList = (g.evals ?? "").split(",");
  const complete = g.startEval !== null && evalList.length === marks.length && evalList.every((e) => e !== "");
  const count = (c: string) => [...marks].filter((m) => m === c).length;
  let acc: ReturnType<typeof sideAccuracy> = { accuracy: null, phases: NO_PHASES };
  if (complete && marks.length) {
    const evals = [g.startEval!, ...evalList.map(Number)];
    const moves = [...marks].map((m, i) => (m === "." ? null : { best: m === "B", phase: PHASE_OF[g.phases?.[i] ?? "m"] ?? "middlegame" }));
    acc = sideAccuracy(evals, moves, g.color);
  }
  const won = g.result === "1/2-1/2" ? "draw" : (g.result === "1-0") === (g.color === "white") ? "win" : "loss";
  return {
    id: g.id,
    at: new Date(g.at.replace(" ", "T") + "Z").getTime(),
    color: g.color,
    outcome: won,
    termination: g.termination ?? "unknown",
    source: g.source,
    speed: speedOf(g),
    opening: g.opening,
    myRating: g.myRating,
    opponentRating: g.opponentRating,
    opponentName: g.opponentName,
    accuracy: acc.accuracy,
    phase: acc.phases,
    moves: [...marks].filter((m) => m !== ".").length,
    inaccuracies: count("I"),
    mistakes: count("M"),
    blunders: count("X"),
    hung: g.errors.filter((t) => t === "hung-piece").length,
    timeTrouble: g.errors.filter((t) => t === "time-trouble").length,
  };
}

export const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** The average of `value` over the games that have one. */
export function average(games: GameStat[], value: (g: GameStat) => number | null): number | null {
  return mean(games.map(value).filter((v): v is number => v !== null));
}

/**
 * Each game's value averaged with the `window` games before it that have one: one game swings a
 * lot, ten say how the student plays at the time. Starts once half a window is in. x is the game's
 * place in the list unless `xOf` says otherwise (by game number, not date: games come in bursts,
 * years apart).
 */
export function rolling(
  games: GameStat[],
  value: (g: GameStat) => number | null,
  window: number,
  xOf: (g: GameStat, i: number) => number = (_, i) => i,
): { x: number; y: number }[] {
  const list = games.flatMap((g, i) => {
    const v = value(g);
    return v === null ? [] : [{ at: xOf(g, i), v }];
  });
  const min = Math.min(list.length, Math.ceil(window / 2));
  return list.flatMap((p, i) => {
    if (i + 1 < min) return [];
    const slice = list.slice(Math.max(0, i - window + 1), i + 1);
    return [{ x: p.at, y: slice.reduce((s, q) => s + q.v, 0) / slice.length }];
  });
}

export interface Tally {
  games: number;
  wins: number;
  draws: number;
  losses: number;
}

export function tally(games: GameStat[]): Tally {
  return {
    games: games.length,
    wins: games.filter((g) => g.outcome === "win").length,
    draws: games.filter((g) => g.outcome === "draw").length,
    losses: games.filter((g) => g.outcome === "loss").length,
  };
}

/** A measure the progress cards compare, earlier games against recent ones. */
export interface Metric {
  key: string;
  label: string;
  /** What the number is, in a few words, for the card. */
  unit: string;
  /** Only these games (e.g. White's), all when absent. */
  only?: (g: GameStat) => boolean;
  value: (g: GameStat) => number | null;
  /** Higher is better (accuracy), or lower (blunders). */
  higherIsBetter: boolean;
  /** A change smaller than this is noise, in the metric's own units. */
  noise: number;
  format: (v: number) => string;
}

const pct = (v: number) => `${Math.round(v)}%`;
const one = (v: number) => v.toFixed(1);

export const METRICS: Metric[] = [
  { key: "acc", label: "Accuracy", unit: "average a game", value: (g) => g.accuracy, higherIsBetter: true, noise: 2, format: one },
  { key: "white", label: "Accuracy as White", unit: "average a game", only: (g) => g.color === "white", value: (g) => g.accuracy, higherIsBetter: true, noise: 2.5, format: one },
  { key: "black", label: "Accuracy as Black", unit: "average a game", only: (g) => g.color === "black", value: (g) => g.accuracy, higherIsBetter: true, noise: 2.5, format: one },
  { key: "opening", label: "Opening", unit: "accuracy, first moves", value: (g) => g.phase.opening, higherIsBetter: true, noise: 2.5, format: one },
  { key: "middlegame", label: "Middlegame", unit: "accuracy", value: (g) => g.phase.middlegame, higherIsBetter: true, noise: 2.5, format: one },
  { key: "endgame", label: "Endgame", unit: "accuracy", value: (g) => g.phase.endgame, higherIsBetter: true, noise: 3, format: one },
  { key: "blunders", label: "Blunders", unit: "a game", value: (g) => g.blunders, higherIsBetter: false, noise: 0.25, format: one },
  { key: "mistakes", label: "Mistakes", unit: "a game", value: (g) => g.mistakes, higherIsBetter: false, noise: 0.3, format: one },
  { key: "hung", label: "Pieces left hanging", unit: "a game", value: (g) => g.hung, higherIsBetter: false, noise: 0.2, format: one },
  { key: "won", label: "Games won", unit: "of games", value: (g) => (g.outcome === "win" ? 100 : 0), higherIsBetter: true, noise: 8, format: pct },
];

export interface Progress {
  metric: Metric;
  before: number;
  after: number;
  /** How many games each side of the comparison has. */
  n: number;
  verdict: "better" | "worse" | "same";
  /** Rolling average, for the card's sparkline. */
  spark: { x: number; y: number }[];
}

/** Recent games against the same number just before them; at most `size` each, at least 5. */
export function progress(games: GameStat[], metric: Metric, size = 20): Progress | null {
  const mine = games.filter((g) => (metric.only ? metric.only(g) : true) && metric.value(g) !== null);
  const n = Math.min(size, Math.floor(mine.length / 2));
  if (n < 5) return null;
  const after = average(mine.slice(-n), metric.value)!;
  const before = average(mine.slice(-2 * n, -n), metric.value)!;
  const diff = after - before;
  const verdict = Math.abs(diff) < metric.noise ? "same" : diff > 0 === metric.higherIsBetter ? "better" : "worse";
  return { metric, before, after, n, verdict, spark: rolling(mine, metric.value, Math.max(5, Math.min(10, n))) };
}

/** The game the student played next, when it came soon enough to be the same sitting. */
const SAME_SITTING = 2 * 3600_000;

/** How the student plays in the game right after a win, a loss, or with a break before it. */
export function afterResult(games: GameStat[]): Record<"win" | "loss" | "rested", GameStat[]> {
  const out = { win: [] as GameStat[], loss: [] as GameStat[], rested: [] as GameStat[] };
  games.forEach((g, i) => {
    const prev = games[i - 1];
    if (!prev || g.at - prev.at > SAME_SITTING) out.rested.push(g);
    else if (prev.outcome === "win") out.win.push(g);
    else if (prev.outcome === "loss") out.loss.push(g);
  });
  return out;
}

/** Longest run of wins, and the run the student is on now (positive wins, negative losses). */
export function streaks(games: GameStat[]): { best: number; now: number } {
  let best = 0;
  let run = 0;
  for (const g of games) {
    run = g.outcome === "win" ? run + 1 : 0;
    best = Math.max(best, run);
  }
  let now = 0;
  for (let i = games.length - 1; i >= 0; i--) {
    const o = games[i].outcome;
    if (o === "draw") break;
    const d = o === "win" ? 1 : -1;
    if (now !== 0 && Math.sign(now) !== d) break;
    now += d;
  }
  return { best, now };
}
