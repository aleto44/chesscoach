import { useMemo, useState } from "react";
import type { Course, CourseChapter } from "../openings/courseTypes";
import { chapterRun, counts, dangerRun, isDanger, LEARN_BATCH, learnRun, reviewRun, testOutRun } from "../openings/course";
import { dueText, isDue, KNOWN_BOX, masteryOf, stageText } from "../openings/progress";
import { startCourse } from "../openings/courseSession";
import { settingRating, useSettings } from "../settings";
import { START_RATING } from "../rating";
import { useFromGames } from "../training/games";
import { courseSeen, SEEN_PLIES, type CourseSeen } from "../openings/seen";

/**
 * An opening course as a map: White's setups one card each, every decision a dot coloured by how
 * well the student knows it, and the ways to study: what's due, the next new ones, or only the
 * decisions with a pitfall to get caught by. Once the student's real games are loaded, the setups
 * they meet most come first, each with how often (openings/seen.ts).
 */
export function CourseMap({ course }: { course: Course }) {
  const progress = useSettings((s) => s.openingCourse);
  const rating = useSettings((s) => settingRating(s, "rapid") ?? START_RATING);
  const c = counts(course, progress);
  const due = reviewRun(course, progress);
  const fresh = learnRun(course, progress);
  const danger = course.chapters.flatMap((ch) => ch.nodes).filter((n) => isDanger(n, rating)).length;
  const [open, setOpen] = useState<string | null>(null);
  // The games load once; the numbers follow whichever course is shown (switching keeps this component).
  const { data: games } = useFromGames({ realOnly: true, maxPly: SEEN_PLIES, limit: 300 }, (g) => g);
  const seen = useMemo(() => (games ? courseSeen(course, games) : null), [games, course]);
  const count = (id: string) => seen?.chapters[id]?.games ?? 0;
  // Most seen first; the written order breaks ties (sort is stable).
  const chapters = seen?.total ? [...course.chapters].sort((a, b) => count(b.id) - count(a.id)) : course.chapters;

  return (
    <div className="course-map">
      <p className="opening-mode-help muted">{course.intro}</p>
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
          onClick={() => startCourse(course.id, testOutRun(course, progress))}
          title="Already play some of this? Every move you get right first time is marked known; only the misses get taught"
        >
          Test what I know
        </button>
        <button disabled={!danger} onClick={() => startCourse(course.id, dangerRun(course, progress, rating))} title="The moments where the natural move loses: find the safe one">
          ⚠ Don't get caught ({danger})
        </button>
      </div>
      {seen?.total ? (
        <p className="muted small course-seen-note">
          Sorted by how often each setup came up in your last {seen.total} real games as {course.color === "white" ? "White" : "Black"}. The count on each chapter opens
          the details.
        </p>
      ) : null}
      <div className="course-chapters">
        {chapters.map((ch) => (
          <ChapterCard key={ch.id} course={course} chapter={ch} open={open === ch.id} onToggle={() => setOpen(open === ch.id ? null : ch.id)} rating={rating} seen={seen} />
        ))}
      </div>
      {seen?.uncovered.games ? (
        <p className="muted small course-seen-note">
          {seen.uncovered.games} of those games never reached one of the course's decisions:{" "}
          {seen.uncovered.openings.map(([name, n]) => `${name} (${n})`).join(", ")}.
        </p>
      ) : null}
    </div>
  );
}

function ChapterCard({
  course,
  chapter,
  open,
  onToggle,
  rating,
  seen,
}: {
  course: Course;
  chapter: CourseChapter;
  open: boolean;
  onToggle: () => void;
  rating: number;
  seen: CourseSeen | null;
}) {
  const progress = useSettings((s) => s.openingCourse);
  const [stats, setStats] = useState(false);
  const games = seen?.chapters[chapter.id]?.games ?? 0;
  const known = chapter.nodes.filter((n) => masteryOf(progress[n.id]) === "known").length;
  const fresh = chapter.nodes.filter((n) => !progress[n.id]).length;
  const learning = chapter.nodes.filter((n) => masteryOf(progress[n.id]) === "learning");
  // The soonest a learning move comes up again: "next review in 8 minutes".
  const soonest = learning.map((n) => progress[n.id]).sort((a, b) => a.due - b.due)[0];
  return (
    <section className={`course-chapter ${open ? "open" : ""}`}>
      <button className="course-chapter-head" onClick={onToggle} aria-expanded={open}>
        <span className="course-chapter-name">{chapter.name}</span>
        <span className="muted small">
          {known}/{chapter.nodes.length} known
        </span>
      </button>
      {seen?.total ? (
        <button
          className={`course-seen ${games ? "" : "none"} ${stats ? "on" : ""}`}
          onClick={() => setStats(!stats)}
          aria-expanded={stats}
          title="How often this came up in your real games"
        >
          {games ? `seen in ${games}/${seen.total}` : "not seen"}
        </button>
      ) : null}
      {stats && seen && <SeenStats chapter={chapter} seen={seen} color={course.color} />}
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
      <p className="muted small course-blurb">{chapter.blurb}</p>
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
      </div>
      {open && (
        <ol className="course-nodes">
          {chapter.nodes.map((n) => (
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
      )}
    </section>
  );
}

/** A chapter's numbers from the student's real games: how often, how it went, and each decision reached. */
function SeenStats({ chapter, seen, color }: { chapter: CourseChapter; seen: CourseSeen; color: "white" | "black" }) {
  const c = seen.chapters[chapter.id];
  const reached = chapter.nodes.filter((n) => seen.nodes[n.id]?.reached);
  const pct = c ? Math.round((100 * c.games) / seen.total) : 0;
  return (
    <div className="course-seen-stats small">
      {c ? (
        <p>
          Seen in {c.games} of your last {seen.total} real games as {color === "white" ? "White" : "Black"} ({pct}%): won {c.won}, drew {c.drawn}, lost {c.lost}. Last on{" "}
          {new Date(c.last + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })}.
        </p>
      ) : (
        <p>None of your last {seen.total} real games as {color === "white" ? "White" : "Black"} ended up here.</p>
      )}
      {reached.length > 0 && (
        <>
          <p className="muted">Its decisions in your games (a game that went on to another chapter counts here too):</p>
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
