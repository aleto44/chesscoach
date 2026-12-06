// Maia-3 (github.com/CSSLab/maia3): a network trained on Lichess games to predict the move a player
// of a given rating would make. No search, so it plays like a person: sound habits, human blunders.
// The model runs in a worker (maiaWorker.ts) so loading it and thinking never freeze the board.
import { toLichess } from "../rating";
import { touchNote } from "../touchLog";
import type { MaiaReply, MaiaRequest } from "./maiaWorker";

/** Sampling leaves out the unlikeliest moves that make up the last 5% of the probability. */
const TOP_P = 0.95;

/** To the console, and to the touch log (`?touchlog`) so a phone shows it. */
const note = (s: string) => {
  console.info(`[maia] ${s}`);
  touchNote(`MAIA ${s}`);
};

let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<number, { resolve: (r: MaiaReply & { ok: true }) => void; reject: (e: Error) => void }>();

/** A request without its id (Omit spread over each kind). */
type Request = MaiaRequest extends infer R ? (R extends MaiaRequest ? Omit<R, "id"> : never) : never;

function call(req: Request): Promise<MaiaReply & { ok: true }> {
  if (!worker) {
    worker = new Worker(new URL("./maiaWorker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<MaiaReply>) => {
      const w = waiting.get(e.data.id);
      waiting.delete(e.data.id);
      if (!w) return;
      if (e.data.ok) w.resolve(e.data);
      else w.reject(new Error(e.data.error));
    };
    // A worker that failed to start (or crashed) answers nothing: fail what waits, start fresh next time.
    worker.onerror = (e) => {
      note(`worker error: ${e.message}`);
      worker?.terminate();
      worker = null;
      for (const w of waiting.values()) w.reject(new Error(`Maia worker: ${e.message}`));
      waiting.clear();
    };
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker!.postMessage({ ...req, id } as MaiaRequest);
  });
}

let loaded: Promise<boolean> | null = null;
/** Starts loading the model so the first move isn't slow. */
export const preloadMaia = () =>
  (loaded ??= call({ kind: "load" }).then(
    (r) => (note(`model loaded in worker (${r.ms} ms)`), true),
    (e) => (note(`load failed: ${e}`), (loaded = null), false),
  ));

/**
 * How likely a player of this chess.com-scale rating is to play each legal move, likeliest first
 * (UCI, probabilities summing to 1).
 */
export async function maiaPolicy(fen: string, rating: number): Promise<{ uci: string; p: number }[]> {
  const elo = toLichess(Math.max(400, Math.min(2500, rating)));
  const r = await call({ kind: "policy", fen, elo });
  note(`move in ${r.ms} ms (worker, includes loading if first)`);
  return r.policy ?? [];
}

/** A move a player of this chess.com-scale rating might play, in UCI. Samples, so it varies. */
export async function maiaMove(fen: string, rating: number): Promise<string | null> {
  const weights = await maiaPolicy(fen, rating);
  if (!weights.length) return null;
  const pool: typeof weights = [];
  let kept = 0;
  for (const m of weights) {
    if (kept >= TOP_P) break;
    pool.push(m);
    kept += m.p;
  }
  let r = Math.random() * kept;
  return pool.find((m) => (r -= m.p) <= 0)?.uci ?? pool[0].uci;
}
