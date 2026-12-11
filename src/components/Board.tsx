import { useEffect, useRef, useState } from "react";
import { Chessground } from "chessground";
import type { Api } from "chessground/api";
import type { Config } from "chessground/config";
import type { Key } from "chessground/types";
import type { DrawShape } from "chessground/draw";
import { Chess } from "chess.js";
import { legalDests, sideToMove } from "../chess/line";
import { afterUci, resolveRef, samePosition, useHoverSquare } from "../chess/squareRefs";
import { play } from "../sound";
import { MOVE_CHAR, MOVE_START, legalNow, plannedFen, premoveOf, queuedPosition, readTyped, type Queued } from "../chess/typed";
import { addHearer, type Utterance } from "../voice/listen";
import { hearMove, pickMove, promotionPiece, sayMove, type VoiceMove } from "../voice/parse";
import { needsConfirm } from "../voice/confirm";
import { useSettings } from "../settings";
import { useStore } from "../store";
import { touchNote } from "../touchLog";
import { useDrawMode } from "./DrawMode";
import { useZones, useZonesActive } from "./Zones";
import { movedFen, pieceZone, zones } from "../chess/zones";

interface Props {
  fen: string;
  orientation?: "white" | "black";
  lastMove?: [Key, Key];
  /** `promotion` is set ("q", "r", "b", "n") when a pawn reaches the last rank. */
  onMove?: (from: Key, to: Key, promotion?: string) => void;
  /** No moves on this board. The student can still draw on it: every board on screen takes drawings. */
  viewOnly?: boolean;
  /** A thumbnail inside a button (chat cards): no moves and no drawing, clicks go to the button. */
  preview?: boolean;
  /** False locks the pieces without making the board view-only (e.g. opponent's turn). */
  canMove?: boolean;
  /** The student's side: on the other side's turn its pieces still pick up and queue a premove (played when its turn comes). */
  premoveColor?: "white" | "black";
  coordinates?: boolean;
  className?: string;
  /** Arrows and circles drawn by the app (best moves, the coach's draw_arrows). */
  shapes?: DrawShape[];
  /** A click or tap on a square (left button / one finger), for boards that ask the student to pick squares. */
  onSquare?: (key: Key) => void;
}

/**
 * A spoken move on the board: waiting for a yes, waiting to hear which of several, or not a move
 * here (shown briefly). `fen` is where it was read, so it lapses when the position moves on.
 */
interface VoiceAsk {
  fen: string;
  status: "confirm" | "pick" | "missed";
  moves: VoiceMove[];
  said: string;
  note?: string;
}

const PROMO_NAMES = { q: "Queen", r: "Rook", b: "Bishop", n: "Knight" };
const WHITE_GLYPHS = { q: "♕", r: "♖", b: "♗", n: "♘" };
const BLACK_GLYPHS = { q: "♛", r: "♜", b: "♝", n: "♞" };

/**
 * Boards that take typed moves (desktop keyboard), latest mounted last: the analysis layer's board
 * wins over the screen under it. Keys go to the last one that is on screen, unless the student is
 * typing in a field (the coach's chat) or a dialog is open.
 */
const typers: { el: () => HTMLElement | null; key: (e: KeyboardEvent) => boolean }[] = [];
let listening = false;
function listenForTyping() {
  if (listening) return;
  listening = true;
  // Capture, so Escape and Enter for a typed move don't also reach the app's own shortcuts.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if ((e.target as HTMLElement | null)?.closest?.("textarea, input, select, [contenteditable]")) return;
      if (document.querySelector(".modal-backdrop, .promo-backdrop, .puzzle-settings-pop")) return;
      for (let i = typers.length - 1; i >= 0; i--) {
        const el = typers[i].el();
        if (!el?.isConnected || !el.getClientRects().length) continue;
        if (typers[i].key(e)) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        return;
      }
    },
    true,
  );
}

/** Full-size boards that are mounted, for telling the coach what's drawn on the screen (boardsOnScreen). */
const mounted = new Set<{ el: () => HTMLElement | null; api: () => Api | null; fen: () => string }>();

/**
 * What the boards on screen show besides the pieces: the app's arrows (hints, the coach's, plans)
 * and the student's own drawings. Boards inside the chat column and hidden ones are left out.
 */
export function boardsOnScreen(): { fen: string; app: DrawShape[]; student: DrawShape[] }[] {
  const out: { fen: string; app: DrawShape[]; student: DrawShape[] }[] = [];
  for (const b of mounted) {
    const el = b.el();
    const cg = b.api();
    if (!cg || !el?.isConnected || !el.getClientRects().length || el.closest("aside.chat")) continue;
    out.push({ fen: b.fen(), app: cg.state.drawable.autoShapes.slice(), student: cg.state.drawable.shapes.slice() });
  }
  return out;
}

/** A position being set up (Utility › Load game) can be one chess.js rejects, e.g. with no king yet. */
function inCheck(fen: string): boolean {
  try {
    return new Chess(fen).inCheck();
  } catch {
    return false;
  }
}

/**
 * Zone view's shading for a position (classes in styles.css): how many of each side's pieces hit
 * each square, the kings' escape squares, or with `focus` one piece's zone alone. A side's zone
 * isn't drawn on its own pieces: defending them is real (the kings' boxes still count it), but
 * tiles on them read as attacks.
 */
function zoneClasses(fen: string, show: "both" | "w" | "b", king: boolean, focus: Key | null): Map<Key, string> {
  const out = new Map<Key, string>();
  const add = (k: string, c: string) => out.set(k as Key, out.has(k as Key) ? `${out.get(k as Key)} ${c}` : c);
  let z;
  try {
    z = zones(fen);
  } catch {
    return out;
  }
  const piece = focus ? pieceZone(fen, focus) : null;
  if (piece) {
    for (const sq of piece.squares) if (z.pieces.get(sq) !== piece.color) add(sq, piece.color === "w" ? "zw1b0" : "zw0b1");
    add(focus!, "zone-piece");
  } else {
    const level = (n: number | undefined) => Math.min(n ?? 0, 2);
    for (const file of "abcdefgh")
      for (let rank = 1; rank <= 8; rank++) {
        const sq = file + rank;
        const on = z.pieces.get(sq);
        const w = show === "b" || on === "w" ? 0 : level(z.w.get(sq));
        const b = show === "w" || on === "b" ? 0 : level(z.b.get(sq));
        if (w || b) add(sq, `zw${w}b${b}`);
      }
  }
  if (king)
    // A side's zone is drawn against the other king: that's the net it's building.
    for (const k of z.kings)
      if (show === "both" || k.color !== show) for (const s of k.squares) add(s.sq, `zk-${s.status}`);
  return out;
}

/** How many premoves can wait at once. */
const MAX_PREMOVES = 10;

/**
 * Whether `to` is one or two moves on from `from`: the opponent's reply, or the student's queued
 * move and the reply together. Anything else (a takeback, the next puzzle) ends the premove plan.
 */
function movedOn(from: string, to: string): boolean {
  const board = to.split(" ")[0];
  try {
    for (const m of new Chess(from).moves({ verbose: true })) {
      if (m.after.split(" ")[0] === board) return true;
      for (const r of new Chess(m.after).moves({ verbose: true })) if (r.after.split(" ")[0] === board) return true;
    }
    return false;
  } catch {
    return true;
  }
}

const uciOf = (m: Queued) => m.from + m.to + (m.promotion ?? "");

/** Thin React wrapper around Chessground; chess.js supplies legal destinations. */
export function Board({
  fen,
  orientation = "white",
  lastMove,
  onMove,
  viewOnly,
  preview,
  canMove = true,
  premoveColor,
  coordinates = true,
  className,
  shapes,
  onSquare,
}: Props) {
  const el = useRef<HTMLDivElement>(null);
  // A pawn just reached the last rank: the move waits for the student's choice of piece.
  // `queued`: the pawn was typed as a premove, so the choice joins the queue instead of being played.
  const [promo, setPromo] = useState<{ from: Key; to: Key; color: "white" | "black"; queued?: boolean } | null>(null);
  const api = useRef<Api | null>(null);
  // The position Chessground has, so re-syncing the same position keeps the student's drawings.
  // With premoves waiting it's the board with them made; `drawnFor` is the real position the
  // drawings belong to, so adding a premove keeps them.
  const shown = useRef<string | null>(null);
  const drawnFor = useRef<string | null>(null);
  /** The position the last sync saw, to tell the next move from a jump (a takeback). */
  const lastFen = useRef<string | null>(null);
  /**
   * A hovered move from another position is on the board instead of `fen` (see below): which one,
   * and the student's drawings from before it, to put back on `drawnOn` when it ends.
   */
  const peek = useRef<{ fen: string | null; drawings: DrawShape[]; drawnOn: string } | null>(null);
  const [peeking, setPeeking] = useState(false);
  const drawing = useDrawMode((s) => s.on);
  const zonesActive = useZonesActive() && !preview;
  const zoneShow = useZones((z) => z.show);
  const zoneKing = useZones((z) => z.king);
  const zonesOn = useRef(zonesActive);
  zonesOn.current = zonesActive;
  /** Zone view: the piece clicked to see its zone alone, until the position changes. */
  const [focus, setFocus] = useState<Key | null>(null);
  /**
   * Zone view while a piece is dragged (or picked up and the mouse is over a square it can go to):
   * the zones as they'd be with it set down there, so the student sees what a move covers before playing it.
   */
  const [ghost, setGhost] = useState<{ from: Key; to: Key } | null>(null);
  const ghostRef = useRef(ghost);
  ghostRef.current = ghost;
  useEffect(() => {
    setFocus(null);
    setGhost(null);
  }, [fen, zonesActive]);
  useEffect(() => {
    if (!zonesActive) return;
    const place = (next: { from: Key; to: Key } | null) => {
      const g = ghostRef.current;
      if (g?.from !== next?.from || g?.to !== next?.to) setGhost(next);
    };
    // Chessground follows the pointer in its own document listeners, registered first, so its
    // drag position is already up to date here.
    const move = (e: MouseEvent | TouchEvent) => {
      const cg = api.current;
      if (!cg || peek.current) return place(null);
      const cur = cg.state.draggable.current;
      let from: Key | undefined;
      let pos: [number, number] | undefined;
      if (cur?.started) {
        from = cur.orig;
        pos = cur.pos;
      } else if (cg.state.selected && "clientX" in e) {
        from = cg.state.selected;
        pos = [e.clientX, e.clientY];
      }
      const to = from && pos ? cg.getKeyAtDomPos(pos) : undefined;
      const dests = from ? [...(cg.state.movable.dests?.get(from) ?? []), ...(cg.state.premovable.dests ?? [])] : [];
      place(from && to && to !== from && dests.includes(to) ? { from, to } : null);
    };
    const up = () => place(null);
    document.addEventListener("mousemove", move, { passive: true });
    document.addEventListener("touchmove", move, { passive: true });
    document.addEventListener("mouseup", up);
    document.addEventListener("touchend", up);
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("touchmove", move);
      document.removeEventListener("mouseup", up);
      document.removeEventListener("touchend", up);
    };
  }, [zonesActive]);
  // A move being typed on the keyboard; `shake` counts rejected Enters so the box shakes each time.
  const [typed, setTypedState] = useState("");
  const typedRef = useRef("");
  const setTyped = (t: string) => {
    typedRef.current = t;
    setTypedState(t);
  };
  const [shake, setShake] = useState(0);
  const [voice, setVoiceState] = useState<VoiceAsk | null>(null);
  const voiceRef = useRef<VoiceAsk | null>(null);
  const setVoice = (v: VoiceAsk | null) => {
    voiceRef.current = v;
    setVoiceState(v);
  };
  /**
   * Premoves: moves made on the opponent's turn (dragged, tapped, typed or said), played one per
   * turn as each of the student's turns comes. The board shows them made, so the next one starts
   * from where the pieces will be. If the next one isn't legal when its turn comes, the whole
   * queue goes: the rest were planned around it. `playedAt` is the position the last one was
   * played from, so a re-sync before the new position arrives doesn't play the next one there too.
   */
  const [queue, setQueueState] = useState<Queued[]>([]);
  const queueRef = useRef<Queued[]>([]);
  const setQueue = (q: Queued[]) => {
    queueRef.current = q;
    setQueueState(q);
  };
  const playedAt = useRef<string | null>(null);
  const typedShapes = useRef<DrawShape[]>([]);
  /** The coach's drawings for this board's position (set below), for the redraws that don't depend on them. */
  const coachRef = useRef<DrawShape[]>([]);
  const props = useRef({ fen, orientation, lastMove, onMove, viewOnly, canMove, premoveColor, shapes, onSquare });
  props.current = { fen, orientation, lastMove, onMove, viewOnly, canMove, premoveColor, shapes, onSquare };

  // Re-applies props; also used after a move so a rejected move snaps back.
  // A queued premove is played as soon as the student is allowed to move again.
  const sync = () => {
    const p = props.current;
    const cg = api.current;
    // While a hovered move's position is shown, the board's own comes back when the hover ends.
    if (!cg || peek.current) return;
    const turn = sideToMove(p.fen);
    // On the other side's turn the student's pieces still pick up, as a premove: they often know
    // the next moves and reach for the piece before the reply lands. That holds whether or not
    // the screen calls the board movable then (drills and puzzles leave it on through the reply).
    const premove = !p.viewOnly && p.premoveColor && p.premoveColor !== turn ? p.premoveColor : undefined;
    const live = !p.viewOnly && p.canMove && !premove;
    if (lastFen.current !== p.fen) {
      if (queueRef.current.length && lastFen.current && !movedOn(lastFen.current, p.fen)) setQueue([]);
      lastFen.current = p.fen;
    }
    if (queueRef.current.length && !live && !premove) setQueue([]);
    // The student's turn with premoves waiting: the first goes straight onto the board, so the
    // piece doesn't slide back to where it was and out again.
    let played: Queued | null = null;
    const next = queueRef.current[0];
    if (live && next && playedAt.current !== p.fen) {
      if (legalNow(p.fen, next)) {
        played = next;
        setQueue(queueRef.current.slice(1));
        playedAt.current = p.fen;
      } else setQueue([]);
    }
    const q = queueRef.current;
    const board = played
      ? (afterUci(p.fen, uciOf(played)) ?? p.fen)
      : premove && q.length
        ? plannedFen(p.fen, premove, q)
        : p.fen;
    // Passing the fen clears the drawings: put them back when only the premoves changed.
    const keep = !played && shown.current !== board && drawnFor.current === p.fen ? cg.state.drawable.shapes.slice() : null;
    const config: Config = {
      ...(shown.current === board ? {} : { fen: board }),
      orientation: p.orientation,
      lastMove: played ? [played.from, played.to] : p.lastMove,
      turnColor: turn,
      check: inCheck(p.fen),
      movable: { color: live ? turn : premove, dests: live && !played ? legalDests(p.fen) : new Map() },
    };
    cg.set(config);
    if (keep) cg.setShapes(keep);
    shown.current = board;
    drawnFor.current = p.fen;
    cg.setAutoShapes([...(p.shapes ?? []), ...coachRef.current, ...typedShapes.current]);
    // Every premove lives in the queue, never in Chessground (which holds only one).
    cg.cancelPremove();
    if (played) p.onMove?.(played.from, played.to, played.promotion);
  };

  /** Adds a premove to the end of the queue. */
  const queuePremove = (m: Queued) => {
    if (queueRef.current.length >= MAX_PREMOVES) {
      play("illegal");
      return;
    }
    setQueue([...queueRef.current, m]);
    play("premove");
  };
  const queuePremoveRef = useRef(queuePremove);
  queuePremoveRef.current = queuePremove;

  useEffect(() => {
    api.current = Chessground(el.current!, {
      coordinates,
      // Only thumbnails are view-only in Chessground's sense, which also turns drawing off.
      viewOnly: !!preview,
      // Every touch on the board is the board's, not only ones near a piece: a touch the page
      // doesn't claim lets the phone start its long press, which cancels the touch mid-drag.
      blockTouchScroll: true,
      animation: { enabled: true, duration: 180 },
      highlight: { lastMove: true, check: true },
      premovable: { enabled: true, showDests: true, castle: true, events: {
          // A dragged or tapped premove joins the queue (typed and spoken ones go there too).
          set: (orig, dest) => {
            const cg = api.current;
            const p = props.current;
            cg?.cancelPremove();
            if (!cg || !premoving(p)) return;
            const m = premoveOf(p.fen, p.premoveColor!, queueRef.current, orig, dest);
            const piece = cg.state.pieces.get(orig);
            if (piece?.role === "pawn" && (m.to[1] === "8" || m.to[1] === "1"))
              setPromo({ from: m.from, to: m.to, color: p.premoveColor!, queued: true });
            else queuePremoveRef.current(m);
          },
        },
      },
      // Arrows go between any two squares, not just ones a piece could reach.
      drawable: { defaultSnapToValidMove: false },
      // Chessground calls select on every left click / one-finger touch on a square, not on drawing.
      events: {
        select: (key) => {
          // A tap on an empty square or the opponent's piece (one that isn't a premove's target)
          // drops the premoves, as on chess.com. Chessground calls this after handling the tap.
          const cg = api.current;
          if (cg && queueRef.current.length && premoving(props.current) && !cg.state.premovable.current) {
            if (cg.state.pieces.get(key)?.color !== props.current.premoveColor) setQueue([]);
          }
          // Zone view: a click on a piece shows its zone alone; again, or anywhere else, shows them all.
          if (zonesOn.current && !preview) setFocus((f) => (f !== key && pieceZone(props.current.fen, key) ? key : null));
          props.current.onSquare?.(key);
        },
      },
      movable: {
        free: false,
        showDests: true,
        events: {
          after: (from, to) => {
            touchNote(`MOVE ${from}${to}`);
            // Chessground already moved the piece: the next sync must set the position again.
            shown.current = null;
            setTyped("");
            const piece = new Chess(props.current.fen).get(from as never);
            if (piece?.type === "p" && (to[1] === "8" || to[1] === "1")) {
              setPromo({ from, to, color: piece.color === "w" ? "white" : "black" });
              return;
            }
            props.current.onMove?.(from, to);
            queueMicrotask(sync);
          },
        },
      },
    });
    // A new Chessground starts from the initial position, whatever an earlier one showed.
    shown.current = null;
    sync();
    // A right-click drops the premoves (instead of drawing), as on chess.com.
    const rightClear = (e: MouseEvent) => {
      if (e.button !== 2 || !queueRef.current.length) return;
      e.preventDefault();
      e.stopPropagation();
      setQueue([]);
    };
    const holder = el.current!;
    holder.addEventListener("mousedown", rightClear, true);
    const entry = { el: () => el.current, api: () => api.current, fen: () => props.current.fen };
    if (!preview) mounted.add(entry);
    // Draw mode (the top bar's pencil): a plain press draws (patched into Chessground's events.js).
    const drawMode = (on: boolean) => {
      if (api.current) (api.current.state.drawable as { drawMode?: boolean }).drawMode = !preview && on;
    };
    drawMode(useDrawMode.getState().on);
    const unsubDraw = useDrawMode.subscribe((s, prev) => {
      drawMode(s.on);
      // The trash in draw mode: the student's drawings go (the app's own arrows stay), here and in
      // the copy kept while a hovered move shows another position.
      if (s.cleared !== prev.cleared && !preview) {
        api.current?.setShapes([]);
        if (peek.current) peek.current.drawings = [];
      }
    });
    return () => {
      holder.removeEventListener("mousedown", rightClear, true);
      unsubDraw();
      mounted.delete(entry);
      api.current?.destroy();
    };
  }, []);

  useEffect(sync, [fen, orientation, lastMove, viewOnly, canMove, premoveColor, shapes, queue]);

  // Only the side to move is typed, so a board that plays both sides (analysis, what-ifs) takes both.
  const typeable = !preview && !viewOnly && !!onMove;
  const canTypeNow = () => {
    const p = props.current;
    return !p.viewOnly && p.canMove && !!p.onMove && !(p.premoveColor && p.premoveColor !== sideToMove(p.fen));
  };
  /** On the opponent's turn typed moves are premoves, read from where the queue leaves the student. */
  const premoving = (p: typeof props.current) =>
    !p.viewOnly && !!p.onMove && !!p.premoveColor && p.premoveColor !== sideToMove(p.fen);
  const typingFen = (p: typeof props.current, q: Queued[]) =>
    premoving(p) ? queuedPosition(p.fen, p.premoveColor!, q) : canTypeNow() ? p.fen : null;
  const readFen = typed ? typingFen(props.current, queue) : null;
  const reading = typed && readFen ? readTyped(readFen, typed, api.current?.state.selected) : null;

  const submit = () => {
    const p = props.current;
    const at = typingFen(p, queueRef.current);
    const r = at ? readTyped(at, typedRef.current, api.current?.state.selected) : null;
    if (r?.status !== "ok" || !r.from || !r.to) {
      play("illegal");
      setShake((n) => n + 1);
      return;
    }
    setTyped("");
    playFound({ ...r, from: r.from, to: r.to });
  };

  /** Plays (or queues, on the opponent's turn) a move typed or said, the way a dragged piece would be. */
  const playFound = (r: { from: Key; to: Key; promotion?: string; needsPromotion?: boolean }) => {
    const p = props.current;
    const { from, to } = r;
    if (premoving(p)) {
      // Typed premoves are kept here, not in Chessground, which holds only one.
      api.current?.cancelPremove();
      if (r.needsPromotion) setPromo({ from, to, color: p.premoveColor!, queued: true });
      else queuePremove({ from, to, promotion: r.promotion });
      return;
    }
    // Played on the board the way a dragged piece is, so it animates; the next sync sets the real position.
    if (!peek.current) {
      api.current?.move(from, to);
      shown.current = null;
    }
    if (r.needsPromotion) {
      setPromo({ from, to, color: sideToMove(p.fen) });
      return;
    }
    p.onMove?.(from, to, r.promotion);
    queueMicrotask(sync);
  };

  // Spoken moves (voice/listen.ts sends them to the last board on screen that takes moves).
  const promoRef = useRef(promo);
  promoRef.current = promo;
  const playVoice = (m: VoiceMove) => {
    setVoice(null);
    playFound({ from: m.from as Key, to: m.to as Key, promotion: m.promotion, needsPromotion: !m.promotion && m.san.includes("=?") });
  };
  const missed = (at: string, said: string, note?: string) => {
    play("illegal");
    setVoice({ fen: at, status: "missed", moves: [], said, note });
  };
  const hearRef = useRef<(u: Utterance) => void>(() => {});
  hearRef.current = (u) => {
    const p = props.current;
    const s = useSettings.getState();
    const words = { confirm: s.voiceConfirmWords, cancel: s.voiceCancelWords };
    // The promotion picker is up: the piece's name picks it.
    if (promoRef.current) {
      const piece = promotionPiece(u.text);
      if (piece) chooseRef.current(piece);
      else if (hearMove(p.fen, u.text, words).kind === "cancel") chooseRef.current(null);
      return;
    }
    const at = typingFen(p, queueRef.current);
    const asked = voiceRef.current;
    const pending = at && asked?.fen === at && asked.status !== "missed" ? asked : null;
    const h = hearMove(at ?? p.fen, u.text, words);
    if (h.kind === "cancel") {
      // "No" with nothing waiting drops the queued premoves, like Escape.
      if (!pending && queueRef.current.length) setQueue([]);
      setVoice(null);
      return;
    }
    if (h.kind === "confirm") {
      if (pending?.status === "confirm") playVoice(pending.moves[0]);
      return;
    }
    if (!at) return h.kind === "move" ? missed(p.fen, u.text, "Not your move") : undefined;
    const decide = (m: VoiceMove, sure: boolean) =>
      needsConfirm(sure, u.conf) ? setVoice({ fen: at, status: "confirm", moves: [m], said: u.text }) : playVoice(m);
    if (pending?.status === "pick") {
      const i = pickMove(at, pending.moves, u.text);
      if (i !== null) return decide(pending.moves[i], true);
    }
    if (h.kind === "nothing") return missed(at, u.text);
    if (h.moves.length > 1) return setVoice({ fen: at, status: "pick", moves: h.moves, said: u.text });
    decide(h.moves[0], h.sure);
  };
  useEffect(() => {
    if (!typeable) return;
    const off = addHearer({ el: () => el.current, hear: (u) => hearRef.current(u) });
    return () => {
      off();
      setVoice(null);
    };
  }, [typeable]);
  // A spoken move belongs to the position it was said in (a premove, to where the queue leaves the student).
  useEffect(() => {
    const asked = voiceRef.current;
    if (asked && asked.status !== "missed" && asked.fen !== typingFen(props.current, queueRef.current)) setVoice(null);
  }, [fen]);
  // One that wasn't a move fades.
  useEffect(() => {
    if (voice?.status !== "missed") return;
    const t = setTimeout(() => voiceRef.current === voice && setVoice(null), 2500);
    return () => clearTimeout(t);
  }, [voice]);

  const keyRef = useRef<(e: KeyboardEvent) => boolean>(() => false);
  keyRef.current = (e) => {
    const text = typedRef.current;
    const asked = voiceRef.current;
    // A spoken move waiting for a yes: Enter plays it, Escape drops it.
    if (!text && asked && asked.status !== "missed" && (e.key === "Enter" || e.key === "Escape")) {
      if (e.key === "Enter" && asked.status === "confirm") playVoice(asked.moves[0]);
      else if (e.key === "Escape") setVoice(null);
      return true;
    }
    if (!text) {
      // With nothing typed, Escape drops the queued premoves and Backspace the last one.
      if (queueRef.current.length && (e.key === "Escape" || e.key === "Backspace")) {
        setQueue(e.key === "Escape" ? [] : queueRef.current.slice(0, -1));
        return true;
      }
      if (!MOVE_START.test(e.key)) return false;
      setTyped(e.key);
      return true;
    }
    if (e.key === "Escape") setTyped("");
    else if (e.key === "Backspace") setTyped(text.slice(0, -1));
    else if (e.key === "Enter") submit();
    else if (MOVE_CHAR.test(e.key)) setTyped(text.length < 10 ? text + e.key : text);
    else return false;
    return true;
  };
  useEffect(() => {
    if (!typeable) return;
    listenForTyping();
    const typer = { el: () => el.current, key: (e: KeyboardEvent) => keyRef.current(e) };
    typers.push(typer);
    return () => {
      typers.splice(typers.indexOf(typer), 1);
      setTyped("");
      setQueue([]);
    };
  }, [typeable]);

  // The typed move on the board: its piece circled once the square is typed, then the move as an arrow.
  // Queued premoves show as numbered arrows in the order they'll be played.
  useEffect(() => {
    const r = reading;
    const now: DrawShape[] =
      r?.status === "ok" && r.from && r.to
        ? [{ orig: r.from, dest: r.to, brush: "green" }]
        : r?.status === "partial" && r.from
          ? [{ orig: r.from, brush: "green" }]
          : [];
    // A spoken move waiting for a yes is a green arrow; several to pick from are numbered.
    const spoken: DrawShape[] =
      voice?.status === "confirm"
        ? [{ orig: voice.moves[0].from as Key, dest: voice.moves[0].to as Key, brush: "green" }]
        : voice?.status === "pick"
          ? voice.moves.map((m, i): DrawShape => ({ orig: m.from as Key, dest: m.to as Key, brush: "green", label: { text: String(i + 1) } }))
          : [];
    typedShapes.current = [
      ...queue.map((m, i): DrawShape => ({ orig: m.from, dest: m.to, brush: "paleRed", label: { text: String(i + 1) } })),
      ...now,
      ...spoken,
    ];
    if (!peek.current) api.current?.setAutoShapes([...(shapes ?? []), ...coachRef.current, ...typedShapes.current]);
  }, [reading?.status, reading?.from, reading?.to, shapes, queue, voice]);

  // A square or move the mouse is over in text shows here (not on thumbnails): a move as an arrow
  // from its piece, a bare square highlighted. A move from another position (further down a line,
  // or a move the text names from before) shows that position for as long as it's hovered, with
  // the line's moves up to it as numbered arrows; the student's drawings come back afterwards.
  const hoveredRef = useHoverSquare((s) => (preview ? null : s.ref));
  // The coach's draw_arrows, on whichever board shows the position it drew on: a trainer's or a
  // drill's too, not only the game board. A board that already passes them in (BoardPanel) gets them once.
  const coachArrows = useStore((s) => (preview ? null : s.arrows));
  const coachShapes =
    coachArrows && samePosition(coachArrows.fen, fen) && !coachArrows.shapes.some((c) => shapes?.includes(c)) ? coachArrows.shapes : [];
  coachRef.current = coachShapes;
  const hoveredPlace = useHoverSquare((s) => (preview ? null : s.place));
  useEffect(() => {
    const cg = api.current;
    if (!cg) return;
    const place = hoveredRef ? hoveredPlace : null;
    let elsewhere: string | null = null;
    let arrows: DrawShape[] = [];
    let square: Key | null = null;
    let peekLast: [Key, Key] | undefined;
    if (place?.uci) {
      const arrow = (uci: string): DrawShape => ({ orig: uci.slice(0, 2) as Key, dest: uci.slice(2, 4) as Key });
      const after = afterUci(place.fen, place.uci);
      if (samePosition(place.fen, fen) || (after && samePosition(after, fen))) {
        // The position on screen, or the move that led to it: an arrow on the board as it is.
        arrows = [{ ...arrow(place.uci), brush: "blue" }];
      } else {
        const trail = place.trail ?? [];
        elsewhere = place.fen;
        const n = trail.length ? (i: number) => ({ label: { text: String(i + 1) } }) : () => ({});
        arrows = [
          ...trail.map((u, i) => ({ ...arrow(u), brush: "paleBlue", ...n(i) })),
          { ...arrow(place.uci), brush: "blue", ...n(trail.length) },
        ];
        const lastUci = trail[trail.length - 1];
        peekLast = lastUci ? [lastUci.slice(0, 2) as Key, lastUci.slice(2, 4) as Key] : undefined;
      }
    } else if (hoveredRef) {
      const hit = resolveRef(fen, hoveredRef);
      if (hit?.from) arrows = [{ orig: hit.from, dest: hit.to, brush: "blue" }];
      else if (hit) square = hit.to;
    }

    if (elsewhere) {
      // Into a hovered position from the board's own it jumps; from one move of a line to the next it animates.
      const jump = !peek.current;
      if (!peek.current) peek.current = { fen: null, drawings: cg.state.drawable.shapes.slice(), drawnOn: props.current.fen };
      if (peek.current.fen !== elsewhere) {
        cg.set({
          animation: { enabled: !jump },
          fen: elsewhere,
          lastMove: peekLast,
          turnColor: sideToMove(elsewhere),
          check: new Chess(elsewhere).inCheck(),
          movable: { color: undefined, dests: new Map() },
        });
        cg.set({ animation: { enabled: true } });
        cg.cancelPremove();
        peek.current.fen = elsewhere;
        shown.current = elsewhere;
      }
      setPeeking(true);
      cg.set({ highlight: { custom: zonesActive ? zoneClasses(elsewhere, zoneShow, zoneKing, null) : new Map() } });
      cg.setAutoShapes(arrows);
      return;
    }
    if (peek.current) {
      // Back to the board's own position, with the student's drawings if it's still the same one.
      const { drawings, drawnOn } = peek.current;
      peek.current = null;
      setPeeking(false);
      cg.set({ animation: { enabled: false } });
      sync();
      cg.set({ animation: { enabled: true } });
      if (drawnOn === props.current.fen) cg.setShapes(drawings);
    }
    // With premoves waiting, the zones are the board's as shown: the premoves made.
    const planned = queue.length && premoving(props.current) ? plannedFen(fen, props.current.premoveColor!, queue) : fen;
    const custom = !zonesActive
      ? new Map<Key, string>()
      : ghost
        ? zoneClasses(movedFen(planned, ghost.from, ghost.to), zoneShow, zoneKing, null)
        : zoneClasses(planned, zoneShow, zoneKing, focus);
    if (planned !== fen)
      for (const m of queue) for (const sq of [m.from, m.to]) custom.set(sq, `${custom.get(sq) ?? ""} premove-planned`.trim());
    if (square) custom.set(square, `${custom.get(square) ?? ""} chat-hover`.trim());
    cg.set({ highlight: { custom } });
    cg.setAutoShapes([...(shapes ?? []), ...coachShapes, ...typedShapes.current, ...arrows]);
  }, [hoveredRef, hoveredPlace, fen, shapes, coachArrows, zonesActive, zoneShow, zoneKing, focus, ghost, queue]);

  const choose = (piece: string | null) => {
    const move = promo;
    setPromo(null);
    if (move?.queued) {
      if (piece) queuePremove({ from: move.from, to: move.to, promotion: piece });
      return;
    }
    if (move && piece) props.current.onMove?.(move.from, move.to, piece);
    queueMicrotask(sync);
  };
  const chooseRef = useRef(choose);
  chooseRef.current = choose;

  /**
   * When the picker opened. A phone sends emulated mouse events for the touch that dropped the pawn
   * once the finger lifts, after the picker is up; the drop square is on the edge rank, outside the
   * centred picker, so that stale press landed on the backdrop and cancelled the promotion. Presses
   * this soon after opening are that touch, not a choice.
   */
  const promoOpened = useRef(0);
  const settled = () => performance.now() - promoOpened.current > 400;

  // Keyboard: 1–4 (or q, r, b, n) pick the piece in the picker's order, Escape cancels.
  useEffect(() => {
    if (!promo) return;
    promoOpened.current = performance.now();
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const piece = ({ "1": "q", "2": "r", "3": "b", "4": "n", q: "q", r: "r", b: "b", n: "n" } as Record<string, string>)[k];
      if (piece) chooseRef.current(piece);
      else if (e.key === "Escape") chooseRef.current(null);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [promo]);

  // Thumbnails can't promote; keep them a single element for their layouts.
  if (preview) return <div ref={el} className={className ?? "cg-board-wrap"} />;
  return (
    <div className={`board-holder ${peeking ? "peeking" : ""} ${drawing ? "draw-mode" : ""}`}>
      <div ref={el} className={className ?? "cg-board-wrap"} />
      {typed && (
        <div
          key={shake}
          className={`typed-move ${reading?.status ?? "waiting"} ${shake ? "shake" : ""}`}
          role="status"
          aria-label={`Typed move ${typed}`}
        >
          <span className="typed-text">{typed}</span>
          <span className="typed-hint">
            {reading?.status === "ok"
              ? premoving(props.current)
                ? "Enter ↵ to premove"
                : "Enter ↵"
              : reading?.options && reading.options.length > 1
                ? `${reading.options.join(" or ")}?`
                : reading
                  ? "Esc to cancel"
                : "not your move"}
          </span>
        </div>
      )}
      {!typed && voice && <VoiceChip ask={voice} onPlay={() => voice.status === "confirm" && playVoice(voice.moves[0])} />}
      {promo && (
        <div className="promo-backdrop" onMouseDown={() => settled() && choose(null)}>
          <div className="promo-picker" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Promote to">
            {(["q", "r", "b", "n"] as const).map((p, i) => (
              <button
                key={p}
                onClick={() => settled() && choose(p)}
                title={`${PROMO_NAMES[p]} (${i + 1})`}
                aria-label={PROMO_NAMES[p]}
              >
                {(promo.color === "white" ? WHITE_GLYPHS : BLACK_GLYPHS)[p]}
                <span className="promo-key">{i + 1}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** A spoken move over the board, like a typed one: what was heard and what to say next. Tapping it plays a move waiting for a yes. */
function VoiceChip({ ask, onPlay }: { ask: VoiceAsk; onPlay: () => void }) {
  const yes = useSettings((s) => s.voiceConfirmWords[0] ?? "yes");
  const no = useSettings((s) => s.voiceCancelWords[0] ?? "no");
  const [text, hint] =
    ask.status === "confirm"
      ? [sayMove(ask.fen, ask.moves[0]), `Say "${yes}", tap or Enter · "${no}" cancels`]
      : ask.status === "pick"
        ? ["Which one?", `Say 1–${ask.moves.length}, the file or the square`]
        : [`"${ask.said}"`, ask.note ?? "Not a move here"];
  return (
    <div className={`typed-move voice-move ${ask.status === "missed" ? "bad" : "ok"}`} role="status" aria-label={`Heard: ${text}`} onClick={onPlay}>
      <span className="typed-text">{text}</span>
      <span className="typed-hint">{hint}</span>
    </div>
  );
}
