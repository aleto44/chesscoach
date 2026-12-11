import { Chess } from "chess.js";
import type { Key } from "chessground/types";

/**
 * A move typed on the keyboard, read against the position: `ok` is a whole legal move, `partial`
 * could still become one, `bad` can't. Coordinates (e2e4, e7e8q, e2-e4) and SAN (Nf3, exd5, O-O,
 * nf3 in lower case) both work; x, +, # and = are optional.
 */
export interface Typed {
  status: "partial" | "ok" | "bad";
  from?: Key;
  to?: Key;
  /** Set when the text names the promotion piece; a promotion without one asks for it. */
  promotion?: string;
  needsPromotion?: boolean;
  /** When the text names more than one move (Rf1 with both rooks able to go), their SAN, to show which to type. */
  options?: string[];
}

/** Characters a typed move can start with: a file, a piece letter, or castling. */
export const MOVE_START = /^[a-hA-HnNbBrRqQkKoO0]$/;
/** Characters a typed move can contain. */
export const MOVE_CHAR = /^[a-hA-H1-8nNbBrRqQkKoO0xX+#=-]$/;

const clean = (s: string) => s.replace(/[x+#=\-\s]/g, "").replace(/X/g, "").replace(/0/g, "O");

/** A move waiting in the typed premove queue. */
export interface Queued {
  from: Key;
  to: Key;
  promotion?: string;
}

/**
 * The board with the queued premoves made, by placement only, with `color` to move (the opponent
 * passes in between, since their replies aren't known yet). Placement, not legality: a premove may
 * be a recapture onto a square that's still empty, or one that only becomes legal after the
 * opponent's reply; each is checked for real when its turn comes (`legalNow`).
 */
export function plannedFen(fen: string, color: "white" | "black", queue: Queued[]): string {
  const [placement, , castling = "-", , half = "0", full = "1"] = fen.split(" ");
  const board = new Map<string, string>();
  placement.split("/").forEach((row, i) => {
    let file = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) file += Number(ch);
      else board.set("abcdefgh"[file++] + (8 - i), ch);
    }
  });
  let rights = castling;
  const drop = (chars: string) => {
    rights = rights.replace(new RegExp(`[${chars}]`, "g"), "") || "-";
  };
  for (const m of queue) {
    const piece = board.get(m.from);
    if (!piece) continue;
    board.delete(m.from);
    const white = piece === piece.toUpperCase();
    board.set(m.to, m.promotion ? (white ? m.promotion.toUpperCase() : m.promotion.toLowerCase()) : piece);
    // Castling: the king goes two files, the rook jumps over it.
    if (piece.toLowerCase() === "k" && Math.abs(m.from.charCodeAt(0) - m.to.charCodeAt(0)) === 2) {
      const rank = m.from[1];
      const [rookFrom, rookTo] = m.to[0] === "g" ? ["h" + rank, "f" + rank] : ["a" + rank, "d" + rank];
      const rook = board.get(rookFrom);
      if (rook) {
        board.delete(rookFrom);
        board.set(rookTo, rook);
      }
    }
    if (piece === "K") drop("KQ");
    if (piece === "k") drop("kq");
    for (const [sq, r] of [["h1", "K"], ["a1", "Q"], ["h8", "k"], ["a8", "q"]])
      if (m.from === sq || m.to === sq) drop(r);
  }
  const rows: string[] = [];
  for (let rank = 8; rank >= 1; rank--) {
    let row = "";
    let empty = 0;
    for (const file of "abcdefgh") {
      const p = board.get(file + rank);
      if (!p) empty++;
      else {
        row += (empty || "") + p;
        empty = 0;
      }
    }
    rows.push(row + (empty || ""));
  }
  return [rows.join("/"), color === "white" ? "w" : "b", rights, "-", half, full].join(" ");
}

/**
 * Where the student's next typed premove is read from: the board with the queued moves made (see
 * `plannedFen`). Null when chess.js can't read that position (a premove "took" the king).
 */
export function queuedPosition(fen: string, color: "white" | "black", queue: Queued[]): string | null {
  const at = plannedFen(fen, color, queue);
  try {
    new Chess(at);
    return at;
  } catch {
    return null;
  }
}

/**
 * A premove made on the board as Chessground offers it, in the form chess.js plays: castling can
 * be dropped on the rook's square, which is the king going two files that way.
 */
export function premoveOf(fen: string, color: "white" | "black", queue: Queued[], from: Key, to: Key): Queued {
  const placed = plannedFen(fen, color, queue);
  const at = (sq: string) => {
    const file = sq.charCodeAt(0) - 97;
    const row = placed.split(" ")[0].split("/")[8 - Number(sq[1])];
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += Number(ch);
      else if (f++ === file) return ch;
      if (f > file) return undefined;
    }
    return undefined;
  };
  const king = color === "white" ? "K" : "k";
  const rook = color === "white" ? "R" : "r";
  if (at(from) === king && from[0] === "e" && from[1] === to[1] && at(to) === rook)
    return { from, to: ((to < from ? "c" : "g") + to[1]) as Key };
  return { from, to };
}
/** Whether a queued move is legal in the real position, now that it's the student's turn. */
export function legalNow(fen: string, m: Queued): boolean {
  try {
    new Chess(fen).move({ from: m.from, to: m.to, promotion: m.promotion });
    return true;
  } catch {
    return false;
  }
}

/**
 * `selected` is the square of a piece the student picked on the board: when two pieces can make the
 * typed move (Nd7 with knights on b8 and f6), the picked one plays it.
 */
export function readTyped(fen: string, text: string, selected?: Key): Typed {
  const input = clean(text);
  if (!input) return { status: "partial" };
  const lower = input.toLowerCase();
  const exact: { spelling: string; san: string; from: Key; to: Key; promotion?: string; needsPromotion?: boolean }[] = [];
  let prefix = false;
  for (const m of new Chess(fen).moves({ verbose: true })) {
    const from = m.from as Key;
    const to = m.to as Key;
    const san = clean(m.san);
    const spellings: [string, boolean][] = [
      [m.from + m.to + (m.promotion ?? ""), false],
      [san, false],
    ];
    // Leaving the piece off a promotion is fine: the picker asks for it.
    if (m.promotion) spellings.push([m.from + m.to, true], [san.slice(0, -1), true]);
    // Nd7 for Nbd7: leaving the disambiguation off still names the move, just not always one piece.
    const bare = m.piece.toUpperCase() + m.to;
    if (m.piece !== "p" && bare !== san && !san.startsWith("O")) spellings.push([bare, false]);
    // aRf1 for Raf1: the file of the piece said first, the way people say "the a-rook to f1".
    if (m.piece !== "p" && m.piece !== "k") spellings.push([m.from[0] + bare, false]);
    for (const [spelling, needsPromotion] of spellings) {
      const sl = spelling.toLowerCase();
      if (sl === lower) exact.push({ spelling, san: m.san.replace(/[+#]/g, ""), from, to, promotion: needsPromotion ? undefined : m.promotion, needsPromotion });
      else if (sl.startsWith(lower)) prefix = true;
    }
  }
  // "bc3" is a pawn and "Bc3" a bishop: when lower case leaves two moves, the case decides.
  let hits = exact;
  const distinct = (list: typeof exact) => new Set(list.map((h) => h.from + h.to + (h.promotion ?? ""))).size;
  if (distinct(hits) > 1) {
    const byCase = hits.filter((h) => h.spelling[0] === input[0]);
    if (byCase.length) hits = byCase;
  }
  if (distinct(hits) > 1 && selected) {
    const picked = hits.filter((h) => h.from === selected);
    if (picked.length) hits = picked;
  }
  if (hits.length && distinct(hits) === 1) {
    const { from, to, promotion, needsPromotion } = hits[0];
    return { status: "ok", from, to, promotion, needsPromotion };
  }
  if (hits.length) return { status: "partial", options: [...new Set(hits.map((h) => h.san))] };
  if (!prefix) return { status: "bad" };
  // Two characters that are one of the mover's pieces: that's where the move starts.
  const sq = /^[a-h][1-8]/.test(lower) ? (lower.slice(0, 2) as Key) : undefined;
  return { status: "partial", from: sq };
}
