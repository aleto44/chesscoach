// Profile → Stats: how the student's real games go over time. Accuracy (the game report's number,
// game by game) as a rolling average, overall, by color and by phase; what's getting better or
// worse lately; and results split by side, clock, opponent strength, opening, how games end, the
// game after a loss, and the time of day. Numbers come from analysis/stats.ts.
import { useMemo, useState } from "react";
import {
  afterResult,
  average,
  gameStat,
  METRICS,
  progress,
  rolling,
  streaks,
  tally,
  type GameStat,
  type Progress,
  type RawGameStat,
  type Speed,
} from "../analysis/stats";
import { loadGame } from "../game/session";
import { go } from "../nav";
import { BarRows, ResultLegend, resultRow, StackBar } from "./Bars";
import { Legend, LineChart, type ChartSeries } from "./Chart";
import { useRead } from "./Home";
import { ImportDialog } from "./ImportDialog";

const OFFLINE = "Your games are on the server, which can't be reached right now.";

const SCOPES = [
  { id: "all", label: "All real games" },
  { id: "app", label: "Rated here" },
  { id: "imported", label: "chess.com & Lichess" },
] as const;
const SPEED_LABEL: Record<Speed, string> = { bullet: "Bullet", blitz: "Blitz", rapid: "Rapid", classical: "Classical" };
const SPEEDS: Speed[] = ["bullet", "blitz", "rapid", "classical"];
/** Games in each point of the rolling averages. */
const WINDOW = 10;

const fmtAcc = (v: number | null) => (v === null ? "–" : v.toFixed(1));
const fmtDay = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

export function Stats() {
  const [source, setSource] = useState<(typeof SCOPES)[number]["id"]>("all");
  const [speed, setSpeed] = useState<Speed | "all">("all");
  const [importing, setImporting] = useState(false);
  const { data, error } = useRead<RawGameStat[]>("db_game_stats", { source, last: 2000 }, OFFLINE);
  const all = useMemo(() => (data ?? []).map(gameStat), [data]);
  const speeds = SPEEDS.filter((s) => all.some((g) => g.speed === s));
  const games = speed === "all" ? all : all.filter((g) => g.speed === speed);

  return (
    <>
      <h2 className="section-title">Stats</h2>
      <p className="section-lede muted">
        Your real games: rated games here and the ones you import. <strong>Accuracy</strong> is the number from each game's review,
        as on chess.com: how much of the position your moves kept, 0 to 100. 100 is every move as good as the engine's; most
        club players average 60 to 80, and one bad blunder can cost a game 10 points.
      </p>
      <div className="filter-row">
        <div className="segmented">
          {SCOPES.map((o) => (
            <button key={o.id} className={o.id === source ? "on" : ""} onClick={() => setSource(o.id)}>
              {o.label}
            </button>
          ))}
        </div>
        {speeds.length > 1 && (
          <div className="segmented">
            <button className={speed === "all" ? "on" : ""} onClick={() => setSpeed("all")}>
              Every clock
            </button>
            {speeds.map((s) => (
              <button key={s} className={s === speed ? "on" : ""} onClick={() => setSpeed(s)}>
                {SPEED_LABEL[s]}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && !data && <p className="muted">{error}</p>}
      {data && games.length === 0 && (
        <div className="empty-state">
          <p>No reviewed real games here yet. Stats come from rated games here and the games you import.</p>
          <div className="segmented">
            <button className="primary" onClick={() => setImporting(true)}>
              Import from chess.com or Lichess
            </button>
            <button onClick={() => go("games")}>Play a rated game</button>
          </div>
        </div>
      )}
      {games.length > 0 && <StatsBody games={games} bySpeed={speed === "all" && speeds.length > 1} />}
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
    </>
  );
}

function StatsBody({ games, bySpeed }: { games: GameStat[]; bySpeed: boolean }) {
  const t = tally(games);
  const streak = streaks(games);
  const recent = average(games.slice(-20), (g) => g.accuracy);
  const length = average(games, (g) => g.moves);
  return (
    <>
      <div className="stat-row">
        <div>
          <span className="stat-big">{games.length}</span>
          <span className="muted small">games reviewed</span>
        </div>
        <div>
          <span className="stat-big">{fmtAcc(recent)}</span>
          <span className="muted small">accuracy, last {Math.min(20, games.length)} games</span>
        </div>
        <div>
          <span className="stat-big">{Math.round((100 * t.wins) / t.games)}%</span>
          <span className="muted small">
            won ({t.wins}–{t.draws}–{t.losses})
          </span>
        </div>
        <div>
          <span className={`stat-big ${streak.now > 1 ? "up" : streak.now < -1 ? "down" : ""}`}>
            {streak.now > 0 ? `${streak.now} W` : streak.now < 0 ? `${-streak.now} L` : "–"}
          </span>
          <span className="muted small">streak now (best: {streak.best} wins)</span>
        </div>
        {length !== null && (
          <div>
            <span className="stat-big">{Math.round(length)}</span>
            <span className="muted small">moves a game</span>
          </div>
        )}
      </div>

      <ProgressCards games={games} />
      <AccuracyOverTime games={games} />
      <PhasesOverTime games={games} />
      <Breakdowns games={games} bySpeed={bySpeed} />
      <Endings games={games} />
      <Habits games={games} />
      <BestGames games={games} />
    </>
  );
}

// ---- What's getting better ----

function ProgressCards({ games }: { games: GameStat[] }) {
  const list = METRICS.map((m) => progress(games, m)).filter((p): p is Progress => p !== null);
  if (!list.length)
    return <p className="muted">Progress shows once you have at least 10 reviewed games: your recent games against the ones before.</p>;
  const size = list[0].n;
  const better = list.filter((p) => p.verdict === "better").map((p) => p.metric.label.toLowerCase());
  const worse = list.filter((p) => p.verdict === "worse").map((p) => p.metric.label.toLowerCase());
  return (
    <>
      <h3 className="sub-title">
        What's changing <span className="muted small">· your last {size} games against the {size} before them</span>
      </h3>
      {(better.length > 0 || worse.length > 0) && (
        <p className="trend-verdict">
          {better.length > 0 && (
            <span className="good">
              <strong>▲ Better at:</strong> {better.join(", ")}.{" "}
            </span>
          )}
          {worse.length > 0 && (
            <span className="bad">
              <strong>▼ Slipping:</strong> {worse.join(", ")}.
            </span>
          )}
        </p>
      )}
      <div className="progress-cards">
        {list.map((p) => (
          <div key={p.metric.key} className={`progress-card ${p.verdict}`}>
            <div className="progress-head">
              <span>{p.metric.label}</span>
              <span className="muted small">{p.metric.unit}</span>
            </div>
            <div className="progress-value">
              <strong>{p.metric.format(p.after)}</strong>
              <span className="progress-change">
                {p.verdict === "better" ? "▲ better" : p.verdict === "worse" ? "▼ worse" : "≈ same"}
                <span className="muted"> · was {p.metric.format(p.before)}</span>
              </span>
            </div>
            <Spark points={p.spark} label={`${p.metric.label}, rolling average`} format={p.metric.format} />
          </div>
        ))}
      </div>
    </>
  );
}

/** A small line with no axes: the shape of a rolling average, first and last value as text. */
function Spark({ points, label, format }: { points: { x: number; y: number }[]; label: string; format: (v: number) => string }) {
  if (points.length < 2) return null;
  const [w, h] = [160, 30];
  const ys = points.map((p) => p.y);
  const [lo, hi] = [Math.min(...ys), Math.max(...ys)];
  const span = hi - lo || 1;
  const d = points.map((p, i) => `${i ? "L" : "M"}${((i / (points.length - 1)) * w).toFixed(1)},${(h - 3 - ((p.y - lo) / span) * (h - 6)).toFixed(1)}`).join(" ");
  return (
    <svg className="progress-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label={`${label}: ${format(ys[0])} to ${format(ys[ys.length - 1])}`}>
      <path d={d} />
    </svg>
  );
}

// ---- Over time ----

function useToggles() {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return { hidden, toggle };
}

/** Game number (0 = the oldest shown) for the over-time charts, and its date for the axis and tooltip. */
function useGameAxis(games: GameStat[]) {
  return useMemo(() => {
    const index = new Map(games.map((g, i) => [g.id, i]));
    return {
      xOf: (g: GameStat) => index.get(g.id) ?? 0,
      xFormat: (x: number) => {
        const g = games[Math.round(x)];
        return g ? `game ${Math.round(x) + 1}, ${fmtDay(g.at)}` : "";
      },
    };
  }, [games]);
}

function AccuracyOverTime({ games }: { games: GameStat[] }) {
  const { hidden, toggle } = useToggles();
  const { xOf, xFormat } = useGameAxis(games);
  const series: ChartSeries[] = [
    { key: "all", label: "All games", slot: 1, points: rolling(games, (g) => g.accuracy, WINDOW, xOf) },
    { key: "white", label: "As White", slot: 2, points: rolling(games.filter((g) => g.color === "white"), (g) => g.accuracy, WINDOW, xOf) },
    { key: "black", label: "As Black", slot: 3, points: rolling(games.filter((g) => g.color === "black"), (g) => g.accuracy, WINDOW, xOf) },
  ].filter((s) => s.points.length > 1);
  if (!series.length) return null;
  const last = (s: ChartSeries) => s.points[s.points.length - 1].y.toFixed(1);
  return (
    <>
      <h3 className="sub-title">
        Accuracy over time <span className="muted small">· oldest game on the left; each point averages your last {WINDOW} games with that color</span>
      </h3>
      <Legend series={series} hidden={hidden} onToggle={toggle} value={last} />
      <LineChart series={series.filter((s) => !hidden.has(s.key))} yLabel="Accuracy" xKind="index" xFormat={xFormat} format={(y) => y.toFixed(0)} minPad={2} />
    </>
  );
}

function PhasesOverTime({ games }: { games: GameStat[] }) {
  const { hidden, toggle } = useToggles();
  const { xOf, xFormat } = useGameAxis(games);
  const series: ChartSeries[] = (["opening", "middlegame", "endgame"] as const)
    .map((ph, i) => ({
      key: ph,
      label: ph[0].toUpperCase() + ph.slice(1),
      slot: i + 4,
      points: rolling(games, (g) => g.phase[ph], WINDOW, xOf),
    }))
    .filter((s) => s.points.length > 1);
  if (!series.length) return null;
  const last = (s: ChartSeries) => s.points[s.points.length - 1].y.toFixed(1);
  return (
    <>
      <h3 className="sub-title">
        Accuracy by phase <span className="muted small">· opening, middlegame and endgame, last {WINDOW} games that reached each</span>
      </h3>
      <Legend series={series} hidden={hidden} onToggle={toggle} value={last} />
      <LineChart series={series.filter((s) => !hidden.has(s.key))} yLabel="Accuracy by phase" xKind="index" xFormat={xFormat} format={(y) => y.toFixed(0)} minPad={2} />
    </>
  );
}

// ---- Splits ----

/** A result row for a group of games, with its accuracy under the label. */
function groupRow(key: string, label: string, list: GameStat[], before = "") {
  const acc = average(list, (g) => g.accuracy);
  return {
    key,
    label,
    sub: `${before}${list.length} game${list.length === 1 ? "" : "s"}${acc !== null ? ` · accuracy ${acc.toFixed(1)}` : ""}`,
    ...resultRow(tally(list)),
  };
}

/** Opponent rating minus the student's, in bands. */
const BANDS: { key: string; label: string; range: string; test: (d: number) => boolean }[] = [
  { key: "much-weaker", label: "Much weaker", range: "150+ below you", test: (d) => d <= -150 },
  { key: "weaker", label: "Weaker", range: "50–150 below", test: (d) => d > -150 && d <= -50 },
  { key: "even", label: "Your level", range: "within 50", test: (d) => d > -50 && d < 50 },
  { key: "stronger", label: "Stronger", range: "50–150 above", test: (d) => d >= 50 && d < 150 },
  { key: "much-stronger", label: "Much stronger", range: "150+ above you", test: (d) => d >= 150 },
];

function Breakdowns({ games, bySpeed }: { games: GameStat[]; bySpeed: boolean }) {
  const sides = (["white", "black"] as const)
    .map((c) => ({ c, list: games.filter((g) => g.color === c) }))
    .filter((s) => s.list.length)
    .map(({ c, list }) => groupRow(c, c === "white" ? "♔ White" : "♚ Black", list));
  const clocks = SPEEDS.map((s) => ({ s, list: games.filter((g) => g.speed === s) }))
    .filter((x) => x.list.length)
    .map(({ s, list }) => groupRow(s, SPEED_LABEL[s], list));
  const rated = games.filter((g) => g.myRating !== null && g.opponentRating !== null);
  const bands = BANDS.map((b) => ({ b, list: rated.filter((g) => b.test(g.opponentRating! - g.myRating!)) }))
    .filter((x) => x.list.length)
    .map(({ b, list }) => groupRow(b.key, b.label, list, `${b.range} · `));
  const openings = useMemo(() => {
    const groups = new Map<string, GameStat[]>();
    for (const g of games) {
      if (!g.opening) continue;
      const key = `${g.color}|${g.opening}`;
      groups.set(key, [...(groups.get(key) ?? []), g]);
    }
    return [...groups.entries()]
      .filter(([, list]) => list.length >= 3)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 12)
      .map(([key, list]) => {
        const [color, name] = key.split("|");
        const acc = average(list, (g) => g.phase.opening);
        return {
          key,
          label: name,
          sub: `as ${color} · ${list.length} games${acc !== null ? ` · opening accuracy ${acc.toFixed(1)}` : ""}`,
          ...resultRow(tally(list)),
        };
      });
  }, [games]);

  return (
    <>
      <h3 className="sub-title">
        Results <span className="muted small">· how many games you won, drew and lost in each</span>
      </h3>
      <ResultLegend />
      <h4 className="stats-group">By color</h4>
      <BarRows max={100} rows={sides} />
      {bySpeed && clocks.length > 1 && (
        <>
          <h4 className="stats-group">By clock</h4>
          <BarRows max={100} rows={clocks} />
        </>
      )}
      {bands.length > 1 && (
        <>
          <h4 className="stats-group">
            Against stronger and weaker players <span className="muted small">· their rating against yours at the time</span>
          </h4>
          <BarRows max={100} rows={bands} />
        </>
      )}
      {openings.length > 0 && (
        <>
          <h4 className="stats-group">
            Openings <span className="muted small">· played 3 times or more, most played first</span>
          </h4>
          <BarRows max={100} rows={openings} />
        </>
      )}
    </>
  );
}

/** How games ended, from the student's side: mated, resigned, flagged, the rest. */
const END_KIND = (t: string) =>
  t === "checkmate" ? "Checkmate" : t === "resignation" ? "Resignation" : t === "timeout" ? "On time" : t === "abandoned" ? "Abandoned" : "Other";
const END_COLORS: Record<string, string> = {
  Checkmate: "var(--series-1)",
  Resignation: "var(--series-2)",
  "On time": "var(--series-4)",
  Abandoned: "var(--series-7)",
  Other: "var(--draw)",
};

function Endings({ games }: { games: GameStat[] }) {
  const parts = (list: GameStat[]) =>
    Object.keys(END_COLORS).map((k) => ({ key: k, label: k, value: list.filter((g) => END_KIND(g.termination) === k).length, color: END_COLORS[k] }));
  const wins = games.filter((g) => g.outcome === "win");
  const losses = games.filter((g) => g.outcome === "loss");
  if (!wins.length && !losses.length) return null;
  return (
    <>
      <h3 className="sub-title">How your games end</h3>
      <div className="viz-cards">
        {wins.length > 0 && (
          <div className="viz-card">
            <h4>
              Your {wins.length} wins <span className="muted small">· how the opponent went down</span>
            </h4>
            <StackBar parts={parts(wins)} />
          </div>
        )}
        {losses.length > 0 && (
          <div className="viz-card">
            <h4>
              Your {losses.length} losses <span className="muted small">· how you went down</span>
            </h4>
            <StackBar parts={parts(losses)} />
          </div>
        )}
      </div>
    </>
  );
}

// ---- Habits: after a loss, time of day ----

const DAY_PARTS: { key: string; label: string; test: (h: number) => boolean }[] = [
  { key: "morning", label: "Morning (5–12)", test: (h) => h >= 5 && h < 12 },
  { key: "afternoon", label: "Afternoon (12–17)", test: (h) => h >= 12 && h < 17 },
  { key: "evening", label: "Evening (17–22)", test: (h) => h >= 17 && h < 22 },
  { key: "night", label: "Late night (22–5)", test: (h) => h >= 22 || h < 5 },
];
/** Fewer games than this in a group say nothing. */
const MIN_GROUP = 5;

function Habits({ games }: { games: GameStat[] }) {
  const overall = average(games, (g) => g.accuracy);
  if (overall === null) return null;
  const accRow = (key: string, label: string, list: GameStat[]) => {
    const acc = average(list, (g) => g.accuracy) ?? 0;
    const t = tally(list);
    return {
      key,
      label,
      sub: `${list.length} games · won ${Math.round((100 * t.wins) / Math.max(1, t.games))}%`,
      parts: [{ value: acc, color: acc >= overall + 2 ? "var(--accent)" : acc <= overall - 2 ? "var(--sev-3)" : "var(--draw)", label: "Accuracy" }],
      value: acc.toFixed(1),
    };
  };
  const after = afterResult(games);
  const tilt = [
    { key: "rested", label: "First game of a sitting", list: after.rested },
    { key: "win", label: "Right after a win", list: after.win },
    { key: "loss", label: "Right after a loss", list: after.loss },
  ].filter((x) => x.list.length >= MIN_GROUP);
  const lossAcc = average(after.loss, (g) => g.accuracy);
  const winAcc = average(after.win, (g) => g.accuracy);
  const tilted = after.loss.length >= MIN_GROUP && after.win.length >= MIN_GROUP && lossAcc !== null && winAcc !== null && lossAcc <= winAcc - 3;
  const hours = DAY_PARTS.map((p) => ({ p, list: games.filter((g) => p.test(new Date(g.at).getHours())) })).filter((x) => x.list.length >= MIN_GROUP);
  // Accuracy bars start at 40 so a few points' difference shows; the number is printed anyway.
  const scale = (rows: ReturnType<typeof accRow>[]) => rows.map((r) => ({ ...r, parts: r.parts.map((p) => ({ ...p, value: Math.max(0.5, p.value - 40) })) }));
  return (
    <>
      {tilt.length > 1 && (
        <>
          <h3 className="sub-title">
            After a loss <span className="muted small">· your accuracy in the next game of the same sitting (within 2 hours)</span>
          </h3>
          {tilted && (
            <p className="trend-verdict bad">
              <strong>▼ You play worse right after a loss</strong>{" "}
              <span className="muted small">
                {lossAcc!.toFixed(1)} against {winAcc!.toFixed(1)} after a win. A short break before the next game may help.
              </span>
            </p>
          )}
          <BarRows max={60} reference={overall - 40} referenceLabel={`Your average: ${overall.toFixed(1)} (bars start at 40)`} rows={scale(tilt.map((x) => accRow(x.key, x.label, x.list)))} />
        </>
      )}
      {hours.length > 1 && (
        <>
          <h3 className="sub-title">
            Time of day <span className="muted small">· your accuracy by when the game ended</span>
          </h3>
          <BarRows max={60} reference={overall - 40} referenceLabel={`Your average: ${overall.toFixed(1)} (bars start at 40)`} rows={scale(hours.map((x) => accRow(x.p.key, x.p.label, x.list)))} />
        </>
      )}
    </>
  );
}

// ---- Highlights ----

function BestGames({ games }: { games: GameStat[] }) {
  const best = [...games].filter((g) => g.accuracy !== null && g.moves >= 15).sort((a, b) => b.accuracy! - a.accuracy!).slice(0, 3);
  const scalps = games
    .filter((g) => g.outcome === "win" && g.opponentRating !== null)
    .sort((a, b) => b.opponentRating! - a.opponentRating!)
    .slice(0, 3);
  if (!best.length && !scalps.length) return null;
  const open = async (id: number) => {
    await loadGame(id);
    go("board", "stats");
  };
  const row = (g: GameStat, headline: string) => (
    <button key={g.id} className="best-game" onClick={() => open(g.id)}>
      <strong>{headline}</strong>
      <span>
        {g.color === "white" ? "♔" : "♚"} vs {g.opponentName ?? "the engine"}
        {g.opponentRating !== null ? ` (${g.opponentRating})` : ""} · {g.outcome === "win" ? "won" : g.outcome === "draw" ? "drew" : "lost"}
      </span>
      <span className="muted small">
        {fmtDay(g.at)}
        {g.opening ? ` · ${g.opening}` : ""}
      </span>
    </button>
  );
  return (
    <div className="viz-cards">
      {best.length > 0 && (
        <div className="viz-card">
          <h4>
            Your most accurate games <span className="muted small">· tap to open</span>
          </h4>
          {best.map((g) => row(g, `${g.accuracy!.toFixed(1)} accuracy`))}
        </div>
      )}
      {scalps.length > 0 && (
        <div className="viz-card">
          <h4>
            Your best wins <span className="muted small">· the strongest players you've beaten</span>
          </h4>
          {scalps.map((g) => row(g, `Beat a ${g.opponentRating}`))}
        </div>
      )}
    </div>
  );
}
