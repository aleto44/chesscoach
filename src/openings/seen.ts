// How often each game type (course chapter) comes up in the student's real games, so the map can put
// the ones they actually meet first. A game counts for the chapter of the deepest decision it reached
// (transpositions count: positions are matched, not move orders), and every decision it reached
// records whether the student played the course's move there.
// Only chess.js at runtime, so scripts can load it as well as the app.
import { Chess } from "chess.js";
import type { Course, CourseNode } from "./courseTypes";
import type { TrainingGame } from "../training/games";

/** positionKey in blunders.ts: the position without the move counters, so transpositions match. */
const positionKey = (fen: string) => fen.split(" ").slice(0, 4).join(" ");

function fenOf(node: CourseNode): string {
  const chess = new Chess();
  for (const m of node.path.split(" ")) chess.move(m);
  return chess.fen();
}

/** Only the latest games of each color count: what the student meets now. */
export const RECENT = 100;
/** Course decisions are all in the first moves; deeper positions can't match. */
export const SEEN_PLIES = 40;

export interface NodeSeen {
  /** Games where the student had this decision to make. */
  reached: number;
  /** …and played the course's move (or one it accepts). */
  played: number;
}

export interface ChapterSeen {
  games: number;
  won: number;
  drawn: number;
  lost: number;
  /** The newest game's date (YYYY-MM-DD). */
  last: string | null;
}

type Color = "white" | "black";

export interface CourseSeen {
  /** Games looked at, per color. */
  totals: Record<Color, number>;
  chapters: Record<string, ChapterSeen>;
  nodes: Record<string, NodeSeen>;
  /** Games that never reached one of the course's decisions, by opening name, per color. */
  uncovered: Record<Color, { games: number; openings: [string, number][] }>;
}

/** The side a game type is played from: whoever is to move at its decisions. */
export const chapterColor = (ch: { nodes: CourseNode[] }): Color => (ch.nodes[0]?.path.split(" ").length % 2 === 0 ? "white" : "black");

const bare = (san: string) => san.replace(/[+#?!]/g, "");

export function courseSeen(course: Course, all: TrainingGame[]): CourseSeen {
  // Every decision by its position; the depth (plies in the path) picks the most specific one.
  const at = new Map<string, { id: string; chapter: string; depth: number; moves: string[] }[]>();
  for (const ch of course.chapters)
    for (const n of ch.nodes) {
      const key = positionKey(fenOf(n));
      const list = at.get(key) ?? [];
      list.push({ id: n.id, chapter: ch.id, depth: n.path.split(" ").length, moves: [n.answer, ...(n.also ?? [])].map(bare) });
      at.set(key, list);
    }

  // Positions carry the side to move, so a game only ever matches decisions of its own color.
  const colors: Color[] = ["white", "black"];
  const byColor = Object.fromEntries(colors.map((c) => [c, all.filter((g) => g.color === c).slice(0, RECENT)])) as Record<Color, TrainingGame[]>;
  const games = [...byColor.white, ...byColor.black];
  const chapters: Record<string, ChapterSeen> = {};
  const nodes: Record<string, NodeSeen> = {};
  const uncovered = { white: new Map<string, number>(), black: new Map<string, number>() };
  const uncoveredGames = { white: 0, black: 0 };
  for (const g of games) {
    let deepest: { chapter: string; depth: number } | null = null;
    const counted = new Set<string>();
    for (const m of g.moves) {
      if (!m.byStudent) continue;
      for (const hit of at.get(positionKey(m.fenBefore)) ?? []) {
        if (!deepest || hit.depth > deepest.depth) deepest = hit;
        if (counted.has(hit.id)) continue;
        counted.add(hit.id);
        const s = (nodes[hit.id] ??= { reached: 0, played: 0 });
        s.reached++;
        if (hit.moves.includes(bare(m.san))) s.played++;
      }
    }
    if (!deepest) {
      uncoveredGames[g.color]++;
      const name = g.openingName ?? "Unnamed opening";
      uncovered[g.color].set(name, (uncovered[g.color].get(name) ?? 0) + 1);
      continue;
    }
    const c = (chapters[deepest.chapter] ??= { games: 0, won: 0, drawn: 0, lost: 0, last: null });
    c.games++;
    // outcome() in training/games, inlined to keep this module free of the app's runtime imports.
    if (g.result === "1/2-1/2") c.drawn++;
    else if ((g.result === "1-0") === (g.color === "white")) c.won++;
    else c.lost++;
    if (!c.last || g.date > c.last) c.last = g.date;
  }
  const list = (c: Color) => ({ games: uncoveredGames[c], openings: [...uncovered[c]].sort((a, b) => b[1] - a[1]) });
  return {
    totals: { white: byColor.white.length, black: byColor.black.length },
    chapters,
    nodes,
    uncovered: { white: list("white"), black: list("black") },
  };
}
