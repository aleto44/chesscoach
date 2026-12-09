// Zone view: which squares each side's pieces control, for seeing mating nets. Worked out from
// the FEN alone (no chess.js), since a set-up position may not be one chess.js accepts.
//
// A side's zone counts every square its pieces attack, own pieces included (they're defended),
// pinned pieces included (a pinned piece still guards squares from the king), and pawns by their
// captures, not their pushes. The other side's king is see-through: a square behind it on a
// rook's or bishop's line is covered, because the king can't step back along the line it's checked on.

export type Side = "w" | "b";
export type Sq = string; // "e4"

const FILES = "abcdefgh";

interface Piece {
  color: Side;
  type: string; // p n b r q k
}

/** The board from a FEN's placement field, a1 = 0 ... h8 = 63. */
function parse(fen: string): (Piece | null)[] {
  const board: (Piece | null)[] = new Array(64).fill(null);
  const rows = fen.split(" ")[0].split("/");
  rows.forEach((row, i) => {
    const rank = 7 - i;
    let file = 0;
    for (const c of row) {
      if (/\d/.test(c)) file += Number(c);
      else {
        if (file < 8 && rank >= 0) board[rank * 8 + file] = { color: c === c.toUpperCase() ? "w" : "b", type: c.toLowerCase() };
        file++;
      }
    }
  });
  return board;
}

const name = (i: number): Sq => FILES[i % 8] + String(Math.floor(i / 8) + 1);
const index = (sq: Sq) => FILES.indexOf(sq[0]) + (Number(sq[1]) - 1) * 8;
const at = (f: number, r: number) => (f >= 0 && f < 8 && r >= 0 && r < 8 ? r * 8 + f : -1);

const KNIGHT = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
const KING = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const ROOK = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const BISHOP = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

/** The squares one piece on `from` attacks; `empty(i)` says what its lines pass through. */
function attacksFrom(board: (Piece | null)[], from: number, empty: (i: number) => boolean): number[] {
  const p = board[from];
  if (!p) return [];
  const f = from % 8;
  const r = Math.floor(from / 8);
  const steps = (dirs: number[][]) => dirs.map(([df, dr]) => at(f + df, r + dr)).filter((i) => i >= 0);
  const rays = (dirs: number[][]) => {
    const out: number[] = [];
    for (const [df, dr] of dirs) {
      for (let k = 1; ; k++) {
        const i = at(f + df * k, r + dr * k);
        if (i < 0) break;
        out.push(i);
        if (!empty(i)) break;
      }
    }
    return out;
  };
  switch (p.type) {
    case "p":
      return steps(p.color === "w" ? [[-1, 1], [1, 1]] : [[-1, -1], [1, -1]]);
    case "n":
      return steps(KNIGHT);
    case "k":
      return steps(KING);
    case "r":
      return rays(ROOK);
    case "b":
      return rays(BISHOP);
    case "q":
      return rays([...ROOK, ...BISHOP]);
  }
  return [];
}

/** The `side`'s pieces lines see through the other side's king. */
function seeThrough(board: (Piece | null)[], side: Side) {
  return (i: number) => {
    const q = board[i];
    return !q || (q.type === "k" && q.color !== side);
  };
}

export interface Zones {
  /** How many of each side's pieces attack each square (only squares with at least one). */
  w: Map<Sq, number>;
  b: Map<Sq, number>;
  /** Who stands on each occupied square. */
  pieces: Map<Sq, Side>;
  /** Each king's eight neighbours, from that king's point of view (see KingBox). */
  kings: KingBox[];
}

export interface KingBox {
  color: Side;
  king: Sq;
  /** Whether the other side attacks the king now. */
  inCheck: boolean;
  /** free: the king could go there; covered: the other side guards it; blocked: the king's own piece stands there. */
  squares: { sq: Sq; status: "free" | "covered" | "blocked" }[];
}

export function zones(fen: string): Zones {
  const board = parse(fen);
  const count: Record<Side, Map<Sq, number>> = { w: new Map(), b: new Map() };
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (!p) continue;
    for (const t of attacksFrom(board, i, seeThrough(board, p.color))) {
      const m = count[p.color];
      m.set(name(t), (m.get(name(t)) ?? 0) + 1);
    }
  }
  const kings: KingBox[] = [];
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (p?.type !== "k") continue;
    const enemy = count[p.color === "w" ? "b" : "w"];
    const squares = attacksFrom(board, i, () => true).map((t) => {
      const sq = name(t);
      const status: KingBox["squares"][number]["status"] =
        board[t]?.color === p.color ? "blocked" : enemy.has(sq) ? "covered" : "free";
      return { sq, status };
    });
    kings.push({ color: p.color, king: name(i), inCheck: enemy.has(name(i)), squares });
  }
  const pieces = new Map<Sq, Side>();
  board.forEach((p, i) => p && pieces.set(name(i), p.color));
  return { w: count.w, b: count.b, pieces, kings };
}

/** The squares the piece on `sq` attacks (its own zone), or null if the square is empty. */
export function pieceZone(fen: string, sq: Sq): { color: Side; squares: Sq[] } | null {
  const board = parse(fen);
  const i = index(sq);
  const p = board[i];
  if (!p) return null;
  return { color: p.color, squares: attacksFrom(board, i, seeThrough(board, p.color)).map(name) };
}

/**
 * The position with the piece on `from` set down on `to` (whatever stood there taken), for showing
 * the zones while a piece is dragged over a square. Only the placement matters to zones, so the
 * rest of the FEN is kept; a pawn reaching the last rank becomes a queen, and castling moves the rook.
 */
export function movedFen(fen: string, from: Sq, to: Sq): string {
  const board = parse(fen);
  const f = index(from);
  const t = index(to);
  const p = board[f];
  if (!p || f === t) return fen;
  board[f] = null;
  board[t] = p.type === "p" && (to[1] === "8" || to[1] === "1") ? { ...p, type: "q" } : p;
  // En passant: a pawn moving diagonally onto an empty square takes the pawn beside it.
  if (p.type === "p" && from[0] !== to[0] && !parse(fen)[t]) board[index(to[0] + from[1])] = null;
  if (p.type === "k" && Math.abs(f - t) === 2) {
    const rank = from[1];
    const [rf, rt] = t > f ? ["h", "f"] : ["a", "d"];
    board[index(rt + rank)] = board[index(rf + rank)];
    board[index(rf + rank)] = null;
  }
  const rows: string[] = [];
  for (let r = 7; r >= 0; r--) {
    let row = "";
    let gap = 0;
    for (let c = 0; c < 8; c++) {
      const q = board[r * 8 + c];
      if (!q) gap++;
      else {
        if (gap) row += gap;
        gap = 0;
        row += q.color === "w" ? q.type.toUpperCase() : q.type;
      }
    }
    rows.push(row + (gap ? gap : ""));
  }
  return [rows.join("/"), ...fen.split(" ").slice(1)].join(" ");
}
