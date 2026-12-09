// Checks zone view's attack maps (src/chess/zones.ts): node scripts/check-zones.mjs
// Each king's free squares must be exactly where chess.js lets that king step (castling aside),
// and the mating patterns must show a king with nowhere to go.
import { Chess } from "chess.js";
import { movedFen, pieceZone, zones } from "../src/chess/zones.ts";

let bad = 0;
const fail = (msg) => {
  console.error(msg);
  bad++;
};

/** With `color` to move, the free squares of its king's box are its legal king steps. */
function kingMatches(fen, label) {
  const z = zones(fen);
  const turn = fen.split(" ")[1];
  const box = z.kings.find((k) => k.color === turn);
  let legal;
  try {
    legal = new Chess(fen).moves({ verbose: true }).filter((m) => m.piece === "k" && !m.flags.includes("k") && !m.flags.includes("q"));
  } catch (e) {
    return fail(`${label}: chess.js rejects ${fen}: ${e.message}`);
  }
  const want = legal.map((m) => m.to).sort().join(",");
  const got = box.squares.filter((s) => s.status === "free").map((s) => s.sq).sort().join(",");
  if (got !== want) fail(`${label}: free squares ${got || "none"}, legal king moves ${want || "none"} (${fen})`);
  return { z, box };
}

const MATES = {
  "back rank": "3R2k1/5ppp/8/8/8/8/5PPP/6K1 b - - 0 1",
  smothered: "6rk/5Npp/8/8/8/8/8/6K1 b - - 0 1",
  anastasia: "8/4N1pk/8/7R/8/8/8/6K1 b - - 0 1",
  arabian: "7k/7R/5N2/8/8/8/8/6K1 b - - 0 1",
  "box mate": "R7/8/8/8/8/8/8/k1K5 b - - 0 1",
  "scholar's": "r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4",
};
for (const [label, fen] of Object.entries(MATES)) {
  const r = kingMatches(fen, label);
  if (!r) continue;
  if (!r.box.inCheck) fail(`${label}: king not in check`);
  if (r.box.squares.some((s) => s.status === "free")) fail(`${label}: king has a free square`);
  if (!new Chess(fen).isCheckmate()) fail(`${label}: not really mate (fix the test)`);
}

// Ordinary positions, both sides to move.
const POSITIONS = [
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  "r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/3P1N2/PPP2PPP/RNBQK2R w KQkq - 1 5",
  "8/8/4k3/8/2K5/8/3P4/8 w - - 0 1",
  "8/8/8/3k4/8/3K4/8/7R b - - 0 1",
  "4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1",
  "8/5pk1/6p1/7p/7P/6P1/5PK1/8 w - - 0 1",
  "6k1/5ppp/8/8/8/2b5/8/4K3 w - - 0 1",
  "4r1k1/5ppp/8/8/8/8/4Q3/4K3 w - - 0 1",
];
for (const fen of POSITIONS) {
  kingMatches(fen, "position");
  const flipped = fen.replace(/ [wb] /, (s) => (s === " w " ? " b " : " w "));
  try {
    new Chess(flipped);
    kingMatches(flipped, "position (other side)");
  } catch {
    /* not legal with the other side to move */
  }
}

// The king is see-through: a rook checking along the rank covers the square behind the king.
{
  const z = zones("8/8/8/8/R3k3/8/8/4K3 b - - 0 1");
  if (!z.w.has("f4")) fail("x-ray: f4 behind the king should be covered by the rook");
  if (z.w.has("g4") === false) fail("x-ray: g4 should be covered too");
}
// Pawns cover their captures, not the square ahead.
{
  const z = zones("4k3/8/8/8/4P3/8/8/4K3 w - - 0 1");
  if (!z.w.has("d5") || !z.w.has("f5") || z.w.has("e5")) fail("pawn: should cover d5 and f5, not e5");
}
// Defended pieces count; doubled coverage is counted.
{
  const z = zones("4k3/8/8/8/8/8/3PP3/3QK3 w - - 0 1");
  if (z.w.get("e2") !== 2) fail(`count: e2 is guarded by Q and K, got ${z.w.get("e2")}`);
}
{
  const pz = pieceZone("4k3/8/8/8/8/8/8/N3K3 w - - 0 1", "a1");
  if (pz?.squares.sort().join(",") !== "b3,c2") fail(`piece zone: knight a1 should hit b3,c2, got ${pz?.squares}`);
  if (pieceZone("4k3/8/8/8/8/8/8/4K3 w - - 0 1", "a1") !== null) fail("piece zone: empty square should be null");
}

// A dragged piece: the position after setting it down, checked against chess.js's own move.
for (const [fen, from, to] of [
  ["r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 2 3", "h5", "f7"],
  ["4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1", "e1", "g1"],
  ["4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1", "e1", "c1"],
  ["4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1", "e5", "d6"],
  ["4k3/1P6/8/8/8/8/8/4K3 w - - 0 1", "b7", "b8"],
]) {
  const c = new Chess(fen);
  c.move({ from, to, promotion: "q" });
  const want = c.fen().split(" ")[0];
  const got = movedFen(fen, from, to).split(" ")[0];
  if (got !== want) fail(`movedFen ${from}-${to}: got ${got}, want ${want}`);
}

console.log(bad ? `${bad} problem(s)` : "zones: all good");
process.exit(bad ? 1 : 0);
