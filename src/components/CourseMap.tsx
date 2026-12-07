import { useMemo, useState } from "react";
import { Chess } from "chess.js";
import type { DrawShape } from "chessground/draw";
import type { Key } from "chessground/types";
import { Board } from "./Board";
import { SquareText } from "./SquareText";
import type { Course, CourseChapter, CourseRule } from "../openings/courseTypes";
import { chapterById, chapterRun, counts, dangerRun, isDanger, LEARN_BATCH, learnRun, reviewRun, testOutRun } from "../openings/course";
import { dueText, isDue, KNOWN_BOX, masteryOf, stageText, type NodeProgress } from "../openings/progress";
import { startCourse } from "../openings/courseSession";
import { settingRating, useSettings } from "../settings";
import { START_RATING } from "../rating";
import { useFromGames } from "../training/games";
import { chapterColor, courseSeen, SEEN_PLIES, type CourseSeen } from "../openings/seen";

/**
 * The repertoire as a map of game types (openings/course.ts REPERTOIRE): grouped by side and first
 * move, each a card with how to spot it, and once opened, its plan, its rules with the decisions that
 * practise them, and what it turns into. Every decision is a dot coloured by how well the student
 * knows it. The study buttons work across everything or within one game type. Once the student's real
 * games are loaded, the game types they meet most come first, each with how often (openings/seen.ts),
 * and "Learn new" starts with those.
 */
export function CourseMap({ course: all }: { course: Course }) {
  const progress = useSettings((s) => s.openingCourse);
  const rating = useSettings((s) => settingRating(s, "rapid") ?? START_RATING);
  const [open, setOpen] = useState<string | null>(null);
  const [side, setSideState] = useState<Side>(savedSide);
  const setSide = (next: Side) => {
    setSideState(next);
    try {
      localStorage.setItem(SIDE_KEY, next);
    } catch {
      // Private mode: not kept.
    }
  };
  // The side filter narrows everything below it, the study buttons too: "Review due" on Black reviews Black.
  const course = useMemo(() => (side === "all" ? all : { ...all, chapters: all.chapters.filter((ch) => chapterColor(ch) === side) }), [all, side]);
  const { data: games } = useFromGames({ realOnly: true, maxPly: SEEN_PLIES, limit: 300 }, (g) => g);
  const seen = useMemo(() => (games ? courseSeen(all, games) : null), [games, all]);
  // Most seen first, sections and game types alike; the written order breaks ties (sort is stable).
  const groups = useMemo(() => {
    const count = (id: string) => seen?.chapters[id]?.games ?? 0;
    const names = [...new Set(course.chapters.map((ch) => ch.group))];
    const list = names.map((name) => {
      const chapters = course.chapters.filter((ch) => ch.group === name);
      return { name, chapters: seen ? [...chapters].sort((a, b) => count(b.id) - count(a.id)) : chapters };
    });
    const total = (g: { chapters: CourseChapter[] }) => g.chapters.reduce((n, ch) => n + count(ch.id), 0);
    return seen ? [...list].sort((a, b) => total(b) - total(a)) : list;
  }, [course, seen]);
  const ordered: Course = useMemo(() => ({ ...course, chapters: groups.flatMap((g) => g.chapters) }), [course, groups]);

  const c = counts(course, progress);
  const due = reviewRun(course, progress);
  const fresh = learnRun(ordered, progress);
  const danger = course.chapters.flatMap((ch) => ch.nodes).filter((n) => isDanger(n, rating)).length;
  // "Turns into" opens the game type it names and scrolls to it.
  const go = (id: string) => {
    setOpen(id);
    window.setTimeout(() => document.getElementById(`game-type-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  };

  return (
    <div className="course-map">
      <p className="opening-mode-help muted">{course.intro}</p>
      <div className="segmented opening-side">
        {SIDES.map(([value, label]) => (
          <button key={value} className={side === value ? "on" : ""} onClick={() => setSide(value)}>
            {label}
          </button>
        ))}
      </div>
      <div className="course-summary">
        <div className="course-bar" aria-label={`${c.known} of ${c.total} known`}>
          <span className="known" style={{ flexGrow: c.known }} />
          <span className="learning" style={{ flexGrow: c.learning }} />
          <span className="fresh" style={{ flexGrow: c.fresh }} />
        </div>
        <span className="muted small">
          {c.known} known · {c.learning} learning · {c.fresh} new
        </span>
      </div>
      <p className="course-legend muted small">
        <span className="course-dot new" /> new <span className="course-dot learning" /> learning <span className="course-dot known" /> known. A move
        turns green after {KNOWN_BOX} right answers on separate reviews, spread out (10 minutes, a day, 3 days): that's
        what shows it's stuck. Answering it again before it's due counts, but doesn't move it on.
      </p>
      <div className="opening-start">
        <button className={due.length ? "primary" : ""} disabled={!due.length} onClick={() => startCourse(course.id, due)}>
          {due.length ? `▶ Review due (${due.length})` : "Nothing due"}
        </button>
        <button className={due.length ? "" : "primary"} disabled={!fresh.length} onClick={() => startCourse(course.id, fresh)}>
          {fresh.length ? `Learn ${Math.min(LEARN_BATCH, c.fresh)} new` : "All learned"}
        </button>
        <button
          disabled={c.known === c.total}
          onClick={() => startCourse(course.id, testOutRun(ordered, progress))}
          title="Already play some of this? Every move you get right first time is marked known; only the misses get taught"
        >
          Test what I know
        </button>
        <button disabled={!danger} onClick={() => startCourse(course.id, dangerRun(course, progress, rating))} title="The moments where the natural move loses: find the safe one">
          ⚠ Don't get caught ({danger})
        </button>
      </div>
      {seen && (
        <p className="muted small course-seen-note">
          Most-played first: sorted by how often each game type came up in your last{" "}
          {side === "all" ? `${seen.totals.white} real games as White and ${seen.totals.black} as Black` : `${seen.totals[side]} real games as ${side === "white" ? "White" : "Black"}`}.
          The count on each card opens the details.
        </p>
      )}
      {groups.map((g) => {
        const color = chapterColor(g.chapters[0]);
        // The games that reached none of a side's game types are listed once, under that side's last section.
        const lastOfSide = g === groups.filter((x) => chapterColor(x.chapters[0]) === color).slice(-1)[0];
        return (
          <section key={g.name} className="course-group">
            <h3 className="course-group-title">{g.name}</h3>
            <div className="course-chapters">
              {g.chapters.map((ch) => (
                <ChapterCard
                  key={ch.id}
                  course={course}
                  chapter={ch}
                  open={open === ch.id}
                  onToggle={() => setOpen(open === ch.id ? null : ch.id)}
                  onGo={go}
                  rating={rating}
                  seen={seen}
                />
              ))}
            </div>
            {seen && lastOfSide && seen.uncovered[color].games > 0 && (
              <p className="muted small course-seen-note">
                {seen.uncovered[color].games} of your games as {color === "white" ? "White" : "Black"} never reached one of these:{" "}
                {seen.uncovered[color].openings.map(([name, n]) => `${name} (${n})`).join(", ")}.
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

type Side = "all" | "white" | "black";
const SIDES: [Side, string][] = [
  ["all", "Both"],
  ["white", "As White"],
  ["black", "As Black"],
];
/** The side picked last time (a UI choice, so per device). */
const SIDE_KEY = "cc-repertoire-side";
function savedSide(): Side {
  try {
    const v = localStorage.getItem(SIDE_KEY);
    if (v === "white" || v === "black" || v === "all") return v;
  } catch {
    // Private mode: both sides.
  }
  return "all";
}

function ChapterCard({
  course,
  chapter,
  open,
  onToggle,
  onGo,
  rating,
  seen,
}: {
  course: Course;
  chapter: CourseChapter;
  open: boolean;
  onToggle: () => void;
  onGo: (id: string) => void;
  rating: number;
  seen: CourseSeen | null;
}) {
  const progress = useSettings((s) => s.openingCourse);
  const [stats, setStats] = useState(false);
  const games = seen?.chapters[chapter.id]?.games ?? 0;
  const total = seen ? seen.totals[chapterColor(chapter)] : 0;
  const known = chapter.nodes.filter((n) => masteryOf(progress[n.id]) === "known").length;
  const fresh = chapter.nodes.filter((n) => !progress[n.id]).length;
  const learning = chapter.nodes.filter((n) => masteryOf(progress[n.id]) === "learning");
  // The soonest a learning move comes up again: "next review in 8 minutes".
  const soonest = learning.map((n) => progress[n.id]).sort((a, b) => a.due - b.due)[0];
  return (
    <section id={`game-type-${chapter.id}`} className={`course-chapter ${open ? "open" : ""}`}>
      <button className="course-chapter-head" onClick={onToggle} aria-expanded={open}>
        <span className="course-chapter-name">{chapter.name}</span>
        <span className="muted small">
          {known}/{chapter.nodes.length} known
        </span>
      </button>
      {seen && total > 0 ? (
        <button
          className={`course-seen ${games ? "" : "none"} ${stats ? "on" : ""}`}
          onClick={() => setStats(!stats)}
          aria-expanded={stats}
          title="How often this came up in your real games"
        >
          {games ? `seen in ${games}/${total}` : "not seen"}
        </button>
      ) : null}
      {stats && seen && <SeenStats chapter={chapter} seen={seen} />}
      {soonest && (
        <span className="muted small">
          {learning.length} learning · next review {dueText(soonest)}
        </span>
      )}
      <div className="course-dots" aria-hidden>
        {chapter.nodes.map((n) => (
          <span key={n.id} className={`course-dot ${masteryOf(progress[n.id])} ${isDue(progress[n.id]) ? "due" : ""}`} title={`${n.title}: ${stageText(progress[n.id])}`}>
            {n.kind === "punish" ? "⚔" : isDanger(n, rating) ? "!" : ""}
          </span>
        ))}
      </div>
      <p className="muted small course-blurb">
        <strong>Spot it: </strong>
        {chapter.spot.map((c) => c.title).join(" · ")}
      </p>
      <div className="course-chapter-actions">
        {fresh > 0 && (
          <button className="primary" onClick={() => startCourse(course.id, learnRun(course, progress, chapter.id))}>
            Learn {Math.min(LEARN_BATCH, fresh)} new
          </button>
        )}
        {known < chapter.nodes.length && (
          <button
            onClick={() => startCourse(course.id, testOutRun(course, progress, chapter.id))}
            title="Already play this? Right first time marks a move known; only the misses get taught"
          >
            Test out
          </button>
        )}
        <button onClick={() => startCourse(course.id, chapterRun(chapter, progress))}>Whole chapter</button>
        <button onClick={onToggle} aria-expanded={open}>
          {open ? "Close" : "How it works"}
        </button>
      </div>
      {open && <GameTypeSheet course={course} chapter={chapter} progress={progress} rating={rating} onGo={onGo} />}
    </section>
  );
}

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
function GameTypeSheet({
  course,
  chapter,
  progress,
  rating,
  onGo,
}: {
  course: Course;
  chapter: CourseChapter;
  progress: Record<string, NodeProgress>;
  rating: number;
  onGo: (id: string) => void;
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
      <strong>{title}</strong> <SquareText text={text} at={at} />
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
        {chapter.spot.map((c, i) => item("spot", i, c.title + ".", c.text, typical.fen))}
        <h4>The plan</h4>
        {chapter.plan.map((c, i) => item("plan", i, c.title + ".", c.text, typical.fen))}
        <h4>Rules</h4>
        {chapter.rules.map((r, i) => {
          const at = play(chapter.nodes.find((n) => n.id === r.nodes[0])!.path).fen;
          return (
            <div key={r.id}>
              {item("rule", i, "When", `${r.when.charAt(0).toLowerCase()}${r.when.slice(1)}: ${r.then}`, at)}
              {is("rule", i) && <RuleNodes course={course} chapter={chapter} rule={r} progress={progress} rating={rating} />}
            </div>
          );
        })}
        {chapter.leadsTo?.length ? (
          <>
            <h4>Turns into</h4>
            <div className="course-leads">
              {chapter.leadsTo.map((t) => (
                <button key={t.to} className="course-lead" onClick={() => onGo(t.to)}>
                  {t.when} → {chapterById(t.to)?.name ?? t.to}
                </button>
              ))}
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

/** A game type's numbers from the student's real games: how often, how it went, and each decision reached. */
function SeenStats({ chapter, seen }: { chapter: CourseChapter; seen: CourseSeen }) {
  const color = chapterColor(chapter);
  const total = seen.totals[color];
  const c = seen.chapters[chapter.id];
  const reached = chapter.nodes.filter((n) => seen.nodes[n.id]?.reached);
  const pct = c ? Math.round((100 * c.games) / total) : 0;
  const side = color === "white" ? "White" : "Black";
  return (
    <div className="course-seen-stats small">
      {c ? (
        <p>
          Seen in {c.games} of your last {total} real games as {side} ({pct}%): won {c.won}, drew {c.drawn}, lost {c.lost}. Last on{" "}
          {new Date(c.last + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })}.
        </p>
      ) : (
        <p>None of your last {total} real games as {side} ended up here.</p>
      )}
      {reached.length > 0 && (
        <>
          <p className="muted">Its decisions in your games (a game that went on to another game type counts here too):</p>
          <ul>
            {reached.map((n) => {
              const s = seen.nodes[n.id];
              return (
                <li key={n.id}>
                  <span>{n.title}</span>
                  <span className={s.played === s.reached ? "muted" : "course-seen-miss"}>
                    course move {s.played}/{s.reached}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
