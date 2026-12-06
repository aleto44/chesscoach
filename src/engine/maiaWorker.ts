// Maia's model, off the main thread. Creating the session (45 MB of weights) blocks for seconds on a
// phone and each move for a few hundred milliseconds; on the page that froze the board right after
// the student's first move, premoves included. Here the page never waits on it.
import { Chess } from "chess.js";
import { policyFrom, tokens } from "./maiaInput";
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";

ort.env.wasm.wasmPaths = { wasm: wasmUrl };
// Threads need cross-origin isolation, which the app doesn't have.
ort.env.wasm.numThreads = 1;

export type MaiaRequest = { id: number; kind: "load" } | { id: number; kind: "policy"; fen: string; elo: number };
export type MaiaReply = { id: number; ok: true; policy?: { uci: string; p: number }[]; ms: number } | { id: number; ok: false; error: string };

let session: Promise<ort.InferenceSession> | null = null;
const getSession = () =>
  (session ??= ort.InferenceSession.create("/maia3/maia3.onnx").catch((e) => {
    session = null;
    throw e;
  }));

async function policy(fen: string, elo: number) {
  const chess = new Chess(fen);
  const legal = chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ""));
  if (!legal.length) return [];
  const e = new Float32Array([elo]);
  const out = await (await getSession()).run({
    tokens: new ort.Tensor("float32", tokens(chess), [1, 64, 12]),
    elo_self: new ort.Tensor("float32", e, [1]),
    elo_oppo: new ort.Tensor("float32", e, [1]),
  });
  return policyFrom(out.logits_move.data as Float32Array, legal, chess.turn() === "b");
}

self.onmessage = async (ev: MessageEvent<MaiaRequest>) => {
  const req = ev.data;
  const t = performance.now();
  try {
    const result = req.kind === "load" ? (await getSession(), undefined) : await policy(req.fen, req.elo);
    postMessage({ id: req.id, ok: true, policy: result, ms: Math.round(performance.now() - t) } satisfies MaiaReply);
  } catch (e) {
    postMessage({ id: req.id, ok: false, error: String(e) } satisfies MaiaReply);
  }
};
