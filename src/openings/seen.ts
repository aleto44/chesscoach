// How often each course chapter comes up in the student's real games, so the map can put the setups
// they actually meet first. A game counts for the chapter of the deepest course decision it reached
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

/** Only the latest games of the course's color count: what the student meets now. */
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

export interface CourseSeen {
  /** Games of the course's color looked at. */
  total: number;
  chapters: Record<string, ChapterSeen>;
  nodes: Record<string, NodeSeen>;
  /** Games that never reached a decision of the course, by opening name. */
  uncovered: { games: number; openings: [string, number][] };
}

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

  const games = all.filter((g) => g.color === course.color).slice(0, RECENT);
  const chapters: Record<string, ChapterSeen> = {};
  const nodes: Record<string, NodeSeen> = {};
  const uncovered = new Map<string, number>();
  let uncoveredGames = 0;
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
      uncoveredGames++;
      const name = g.openingName ?? "Unnamed opening";
      uncovered.set(name, (uncovered.get(name) ?? 0) + 1);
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
  return {
    total: games.length,
    chapters,
    nodes,
    uncovered: { games: uncoveredGames, openings: [...uncovered].sort((a, b) => b[1] - a[1]) },
  };
}
