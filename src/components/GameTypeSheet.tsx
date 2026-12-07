// A game type up close (courseTypes.ts CourseChapter): a small board with its typical position, and
// beside it how to spot it, the plan, the rules and what it turns into, each drawn on that board when
// picked. Shared by the repertoire map (CourseMap) and the trainer's card (CoursePanel), where the
// trainer's own board is a different position: the cues speak about the typical one.
import { useMemo, useState } from "react";
import { Chess } from "chess.js";
import type { DrawShape } from "chessground/draw";
import type { Key } from "chessground/types";
import type { Course, CourseChapter, CourseRule } from "../openings/courseTypes";
import { chapterById, isDanger } from "../openings/course";
import { masteryOf, stageText, type NodeProgress } from "../openings/progress";
import { startCourse } from "../openings/courseSession";
import { chapterColor } from "../openings/seen";
import { Board } from "./Board";
import { SquareText } from "./SquareText";

type Pick = { kind: "spot" | "plan" | "rule"; i: number };

const BRUSH: Record<string, string> = { g: "green", b: "blue", r: "red", y: "yellow" };
/** A cue's or idea's drawings ("g:e7e5 r:d4") as Chessground shapes. */
const shapesOf = (draw: string): DrawShape[] =>
  draw
    .split(" ")
    .filter(Boolean)
    .map((token) => {
      const [b, sq] = token.split(":");
      return sq.length === 4 ? { orig: sq.slice(0, 2) as Key, dest: sq.slice(2, 4) as Key, brush: BRUSH[b] } : { orig: sq as Key, brush: BRUSH[b] };
    });

function play(moves: string): { fen: string; last?: [Key, Key] } {
  const chess = new Chess();
  let last: [Key, Key] | undefined;
  for (const m of moves.split(" ")) {
    const mv = chess.move(m);
    last = [mv.from as Key, mv.to as Key];
  }
  return { fen: chess.fen(), last };
}

/**
 * An open game type: a small board with its typical position, and beside it how to spot it, the plan
 * and the rules, one at a time on the board. A cue or an idea draws on the typical position; a rule
 * shows one of its own decisions, the opponent's move that triggers it and the answer's arrow, with
 * all the decisions that practise it below. Every text names squares, so hovering or tapping one
 * shows it on this board too.
 */
export function GameTypeSheet({
  chapter,
  study,
  onGo,
}: {
  chapter: CourseChapter;
  /** On the map: the rules too, each with its decisions to open. The trainer's card leaves them out (it shows the rule itself). */
  study?: { course: Course; progress: Record<string, NodeProgress>; rating: number };
  /** "Turns into" jumps to that game type (the map); without it the targets are only named. */
  onGo?: (id: string) => void;
}) {
  const [pick, setPick] = useState<Pick>({ kind: "spot", i: 0 });
  const typical = useMemo(() => play(chapter.at), [chapter.at]);
  const rule = pick.kind === "rule" ? chapter.rules[pick.i] : null;
  const example = rule ? chapter.nodes.find((n) => n.id === rule.nodes[0]) : undefined;
  const board = useMemo(() => {
    if (!example) {
      const idea = (pick.kind === "plan" ? chapter.plan : chapter.spot)[pick.i];
      return { ...typical, shapes: idea ? shapesOf(idea.draw) : [] };
    }
    const at = play(example.path);
    const m = new Chess(at.fen).move(example.answer);
    return { ...at, shapes: [{ orig: m.from as Key, dest: m.to as Key, brush: "green" }] as DrawShape[] };
  }, [example, pick, chapter, typical]);
  const is = (kind: Pick["kind"], i: number) => pick.kind === kind && pick.i === i;
  const item = (kind: Pick["kind"], i: number, title: string, text: string, at: string) => (
    <div
      key={`${kind}${i}`}
      role="button"
      tabIndex={0}
      className={`course-idea ${is(kind, i) ? "on" : ""}`}
      onClick={() => setPick({ kind, i })}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setPick({ kind, i })}
    >
      <strong>{/[.?!:]$/.test(title) ? title : `${title}.`}</strong> <SquareText text={text} at={at} />
    </div>
  );
  return (
    <div className="course-type-sheet">
      <div className="course-type-board">
        <Board fen={board.fen} lastMove={board.last} orientation={chapterColor(chapter)} viewOnly shapes={board.shapes} coordinates={false} />
        <p className="muted small">{example ? `Example: ${example.title}. The arrow is your answer.` : "Tap a line to see it on the board."}</p>
      </div>
      <div className="course-type-text">
        <h4>Spot it</h4>
        {chapter.spot.map((c, i) => item("spot", i, c.title, c.text, typical.fen))}
        <h4>The plan</h4>
        {chapter.plan.map((c, i) => item("plan", i, c.title, c.text, typical.fen))}
        {study && <h4>Rules</h4>}
        {study && chapter.rules.map((r, i) => {
          const at = play(chapter.nodes.find((n) => n.id === r.nodes[0])!.path).fen;
          return (
            <div key={r.id}>
              {item("rule", i, "When", `${r.when.charAt(0).toLowerCase()}${r.when.slice(1)}: ${r.then}`, at)}
              {is("rule", i) && <RuleNodes chapter={chapter} rule={r} {...study} />}
            </div>
          );
        })}
        {chapter.leadsTo?.length ? (
          <>
            <h4>Turns into</h4>
            <div className="course-leads">
              {chapter.leadsTo.map((t) =>
                onGo ? (
                  <button key={t.to} className="course-lead" onClick={() => onGo(t.to)}>
                    <SquareText text={t.when} at={typical.fen} /> → {chapterById(t.to)?.name ?? t.to}
                  </button>
                ) : (
                  <span key={t.to} className="course-lead">
                    <SquareText text={t.when} at={typical.fen} /> → {chapterById(t.to)?.name ?? t.to}
                  </span>
                ),
              )}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** The decisions that practise a rule: each opens on its own. */
function RuleNodes({ course, chapter, rule, progress, rating }: { course: Course; chapter: CourseChapter; rule: CourseRule; progress: Record<string, NodeProgress>; rating: number }) {
  const nodes = rule.nodes.map((id) => chapter.nodes.find((n) => n.id === id)).filter((n) => !!n);
  return (
    <ol className="course-nodes">
      {nodes.map((n) => (
        <li key={n.id}>
          <button className="course-node" onClick={() => startCourse(course.id, [{ id: n.id, learn: !progress[n.id] }])}>
            <span className={`course-dot ${masteryOf(progress[n.id])}`} />
            <span className="course-node-title">
              {n.title}
              <span className="muted small course-node-stage">{stageText(progress[n.id])}</span>
            </span>
            {n.kind === "punish" ? <span className="course-kind punish">Punish</span> : isDanger(n, rating) ? <span className="course-kind danger">Trap here</span> : null}
          </button>
        </li>
      ))}
    </ol>
  );
}

