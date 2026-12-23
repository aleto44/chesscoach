//! Lichess puzzles (database.lichess.org, CC0). Downloaded once into their own SQLite file. Lookups
//! read it through `Db::read`, attached there as `pz`: never on the main connection, where a slow
//! one would keep the whole app waiting. The student's attempts live in the main database
//! (`puzzle_attempts`), so downloading a newer puzzle set never loses them.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::ctx::{AppHandle, State};

use crate::db::Db;
use crate::relay;

const URL: &str = "https://database.lichess.org/lichess_db_puzzle.csv.zst";
pub const FILE: &str = "puzzles.db";

// Of the ~6M puzzles, keep the ones with a settled rating that players liked: roughly 1.45M (a 400 MB file).
const MAX_RD: i64 = 80;
const MIN_POPULARITY: i64 = 85;
const MIN_PLAYS: i64 = 1000;

/// Tags that say how long or how winning a puzzle is, not what it's about. Kept in `themes` but
/// not indexed, which keeps the tag table a third smaller.
const UNINDEXED: &[&str] = &["short", "long", "veryLong", "oneMove", "crushing", "advantage", "equality"];

const SCHEMA: &str = r#"
CREATE TABLE puzzles (
    id         INTEGER PRIMARY KEY,
    lichess_id TEXT NOT NULL,
    fen        TEXT NOT NULL,              -- before the opponent's move
    moves      TEXT NOT NULL,              -- UCI, space-separated; the first is the opponent's
    rating     INTEGER NOT NULL,
    plays      INTEGER NOT NULL,
    themes     TEXT NOT NULL,              -- space-separated Lichess themes
    openings   TEXT NOT NULL,              -- space-separated Lichess opening tags (family first)
    game       TEXT NOT NULL               -- the source game's path on lichess.org, e.g. 'game/787zsVup/black#48'
);
-- Themes and opening tags (only set for puzzles before move 20), for filtering by tag and rating.
CREATE TABLE puzzle_tags (
    tag    TEXT NOT NULL,
    rating INTEGER NOT NULL,
    puzzle INTEGER NOT NULL,
    PRIMARY KEY (tag, rating, puzzle)
) WITHOUT ROWID;
-- kind: 'theme' | 'family' (an opening, e.g. Caro-Kann_Defense) | 'variation'.
CREATE TABLE tag_counts (tag TEXT PRIMARY KEY, kind TEXT NOT NULL, count INTEGER NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"#;

/// Attaches the puzzle file, next to the connection's own file, as `pz`. False if it isn't downloaded.
pub fn attach(conn: &Connection) -> Result<bool, String> {
    let Some(path) = conn.path().map(|main| Path::new(main).with_file_name(FILE)).filter(|p| p.exists()) else {
        return Ok(false);
    };
    conn.execute("ATTACH DATABASE ?1 AS pz", [path.to_string_lossy()]).map_err(err)?;
    Ok(true)
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ---- Download ----

#[derive(Default)]
pub struct Import {
    running: AtomicBool,
    cancel: Arc<AtomicBool>,
    /// The latest progress, for a phone that opens the puzzle screen mid-download.
    last: Mutex<Option<Progress>>,
    /// Held while a new puzzle file takes the old one's place, so a download and `tidy` can't cross.
    swap: Mutex<()>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    /// 'download' | 'index' | 'done' | 'error' | 'cancelled'
    phase: &'static str,
    /// Compressed bytes read so far, of `total`.
    done: u64,
    total: u64,
    kept: u64,
    error: Option<String>,
}

/// Counts the compressed bytes as they come off the network, for the progress bar.
struct Counting<R> {
    inner: R,
    count: Arc<AtomicU64>,
}

impl<R: Read> Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.count.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// An empty puzzle file at `dest`, to be filled in one transaction.
fn create(dest: &Path) -> Result<Connection, String> {
    let _ = std::fs::remove_file(dest);
    let conn = Connection::open(dest).map_err(err)?;
    conn.execute_batch("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;").map_err(err)?;
    conn.execute_batch(SCHEMA).map_err(err)?;
    Ok(conn)
}

/// Fills the tag table and the indexes from the finished `puzzles` table. The tags go in sorted, all at
/// once: added puzzle by puzzle, neighbours in the table end up all over the file, and reading one
/// theme's tags takes thousands of separate disk reads. `meta.sorted` says the file was made this way.
fn index(tx: &Connection) -> Result<(), String> {
    tx.execute(
        "INSERT INTO puzzle_tags (tag, rating, puzzle)
             SELECT DISTINCT j.value, p.rating, p.id
             FROM puzzles p, json_each('[' || replace(json_quote(p.themes || ' ' || p.openings), ' ', '\",\"') || ']') j
             WHERE j.value != '' AND j.value NOT IN (SELECT value FROM json_each(?1))
             ORDER BY 1, 2, 3",
        [json!(UNINDEXED).to_string()],
    )
    .map_err(err)?;
    tx.execute_batch(
        "CREATE INDEX puzzles_rating ON puzzles(rating);
         CREATE INDEX puzzles_lichess ON puzzles(lichess_id);
         INSERT INTO tag_counts (tag, kind, count)
             SELECT tag, CASE WHEN tag GLOB '[a-z]*' THEN 'theme' ELSE 'variation' END, count(*)
             FROM puzzle_tags GROUP BY tag;
         UPDATE tag_counts SET kind = 'family' WHERE tag IN
             (SELECT DISTINCT substr(openings, 1, instr(openings || ' ', ' ') - 1) FROM puzzles WHERE openings != '');
         INSERT INTO meta (key, value) VALUES ('sorted', '1');",
    )
    .map_err(err)
}

/// Streams the Lichess file into `dest` (a fresh SQLite file): decompress, filter, insert, index.
/// `progress(phase, kept)` is called every few thousand rows; returning false cancels.
pub fn build(compressed: impl Read, dest: &Path, mut progress: impl FnMut(&'static str, u64) -> bool) -> Result<u64, String> {
    let mut conn = create(dest)?;
    let decoder = zstd::stream::read::Decoder::new(compressed).map_err(err)?;
    let mut csv = csv::Reader::from_reader(decoder);
    let mut kept = 0u64;
    let tx = conn.transaction().map_err(err)?;
    {
        let mut puzzle = tx
            .prepare(
                "INSERT INTO puzzles (lichess_id, fen, moves, rating, plays, themes, openings, game)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(err)?;
        let mut record = csv::StringRecord::new();
        // PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags
        while csv.read_record(&mut record).map_err(err)? {
            let num = |i: usize| record.get(i).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
            let (rating, rd, popularity, plays) = (num(3), num(4), num(5), num(6));
            if rd > MAX_RD || popularity < MIN_POPULARITY || plays < MIN_PLAYS {
                continue;
            }
            let themes = record.get(7).unwrap_or("");
            let openings = record.get(9).unwrap_or("");
            let game = record.get(8).unwrap_or("").trim_start_matches("https://lichess.org/");
            puzzle
                .execute(params![&record[0], &record[1], &record[2], rating, plays, themes, openings, game])
                .map_err(err)?;
            kept += 1;
            if kept % 5000 == 0 && !progress("download", kept) {
                return Err("cancelled".into());
            }
        }
    }
    progress("index", kept);
    index(&tx)?;
    tx.execute("INSERT INTO meta (key, value) VALUES ('imported_at', datetime('now')), ('count', ?1)", [kept as i64])
        .map_err(err)?;
    tx.commit().map_err(err)?;
    conn.execute_batch("PRAGMA journal_mode = DELETE; ANALYZE;").map_err(err)?;
    Ok(kept)
}

/// Puts a finished puzzle file in place. Lookups that have the old one open finish on it.
fn put_in_place(new: &Path, dir: &Path) -> Result<(), String> {
    // It was written without waiting for the disk (synchronous = OFF): wait once, before it counts.
    std::fs::File::open(new).and_then(|f| f.sync_all()).map_err(err)?;
    std::fs::rename(new, dir.join(FILE)).map_err(err)
}

/// Rewrites a puzzle file downloaded before the tags were stored in order (see `index`), once, in the
/// background after the server starts. Same puzzles, same ids, same tables, so an older server reads it
/// too. Lookups use the old file until the new one is ready; cut off, it starts over next time.
pub fn tidy(app: &AppHandle) {
    let started = std::time::Instant::now();
    let part = app.data_dir().join(format!("{FILE}.tidy"));
    match tidy_file(app.data_dir(), &part, &app.state::<Import>().swap) {
        Ok(true) => eprintln!("puzzle file put in order in {:.0?}", started.elapsed()),
        Ok(false) => {}
        Err(e) => eprintln!("the puzzle file couldn't be put in order (it still works, only slower): {e}"),
    }
    let _ = std::fs::remove_file(&part);
}

fn tidy_file(dir: &Path, part: &Path, swap: &Mutex<()>) -> Result<bool, String> {
    let file = dir.join(FILE);
    // Which download a file came from, and whether it's in order.
    let meta = |key: &str| -> Result<Option<String>, String> {
        let conn = Connection::open_with_flags(&file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)?;
        conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(err)
    };
    if !file.exists() || meta("sorted")?.is_some() {
        return Ok(false);
    }
    let imported = meta("imported_at")?;
    let mut conn = create(part)?;
    conn.execute("ATTACH DATABASE ?1 AS old", [file.to_string_lossy()]).map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    tx.execute_batch(
        "INSERT INTO puzzles (id, lichess_id, fen, moves, rating, plays, themes, openings, game)
             SELECT id, lichess_id, fen, moves, rating, plays, themes, openings, game FROM old.puzzles ORDER BY id;
         INSERT INTO meta (key, value) SELECT key, value FROM old.meta;",
    )
    .map_err(err)?;
    index(&tx)?;
    // Nothing lost on the way: as many puzzles as were downloaded, and every tag as often as before.
    let same: bool = tx
        .query_row(
            "SELECT (SELECT count(*) FROM main.puzzles) = (SELECT CAST(value AS INTEGER) FROM old.meta WHERE key = 'count')
                AND NOT EXISTS (SELECT * FROM old.tag_counts EXCEPT SELECT * FROM main.tag_counts)
                AND NOT EXISTS (SELECT * FROM main.tag_counts EXCEPT SELECT * FROM old.tag_counts)",
            [],
            |r| r.get(0),
        )
        .map_err(err)?;
    if !same {
        return Err("the new file doesn't have the same puzzles".into());
    }
    tx.commit().map_err(err)?;
    conn.execute_batch("DETACH DATABASE old; PRAGMA journal_mode = DELETE; ANALYZE;").map_err(err)?;
    drop(conn);
    let _swap = swap.lock().unwrap();
    if meta("imported_at")? != imported {
        return Ok(false); // a newer set was downloaded meanwhile, already in order
    }
    put_in_place(part, dir)?;
    Ok(true)
}

/// Starts downloading the puzzle set in the background. Progress arrives as `puzzle-import` events.
pub fn puzzle_import_start(app: AppHandle, import: State<Import>) -> Result<(), String> {
    if import.running.swap(true, Ordering::SeqCst) {
        return Err("already downloading".into());
    }
    import.cancel.store(false, Ordering::SeqCst);
    let cancel = import.cancel.clone();
    std::thread::spawn(move || {
        // Through the relay, so a phone that started the download sees its progress too.
        let emit = |p: Progress| {
            *app.state::<Import>().last.lock().unwrap() = Some(p.clone());
            relay::emit_all(&app, "puzzle-import", p);
        };
        let result = download(&app, &cancel, &emit);
        let state = app.state::<Import>();
        state.running.store(false, Ordering::SeqCst);
        match result {
            Ok(kept) => emit(Progress { phase: "done", done: 0, total: 0, kept, error: None }),
            Err(_) if cancel.load(Ordering::SeqCst) => {
                emit(Progress { phase: "cancelled", done: 0, total: 0, kept: 0, error: None })
            }
            Err(e) => emit(Progress { phase: "error", done: 0, total: 0, kept: 0, error: Some(e) }),
        }
    });
    Ok(())
}

fn download(app: &AppHandle, cancel: &AtomicBool, emit: &dyn Fn(Progress)) -> Result<u64, String> {
    let dir = app.path().app_data_dir().map_err(err)?;
    let part: PathBuf = dir.join(format!("{FILE}.part"));
    let response = ureq::get(URL).call().map_err(err)?;
    let total = response
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let count = Arc::new(AtomicU64::new(0));
    let body = Counting { inner: response.into_body().into_reader(), count: count.clone() };
    let built = build(body, &part, |phase, kept| {
        emit(Progress { phase, done: count.load(Ordering::Relaxed), total, kept, error: None });
        !cancel.load(Ordering::SeqCst)
    });
    let kept = match built {
        Ok(kept) => kept,
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
    };
    let import = app.state::<Import>();
    let _swap = import.swap.lock().unwrap();
    put_in_place(&part, &dir)?;
    Ok(kept)
}

/// The download's latest progress (or its last outcome), if one has run since the app started.
pub fn puzzle_import_progress(import: State<Import>) -> Option<Value> {
    import.last.lock().unwrap().as_ref().and_then(|p| serde_json::to_value(p).ok())
}

pub fn puzzle_import_cancel(import: State<Import>) {
    import.cancel.store(true, Ordering::SeqCst);
}

// ---- Puzzles ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Puzzle {
    id: String,
    fen: String,
    moves: Vec<String>,
    rating: i64,
    plays: i64,
    themes: Vec<String>,
    openings: Vec<String>,
    game: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filter {
    /// Any of these themes (and/or opening tags).
    #[serde(default)]
    themes: Vec<String>,
    /// An opening tag, e.g. 'Caro-Kann_Defense' or 'Caro-Kann_Defense_Advance_Variation'.
    opening: Option<String>,
    min_rating: i64,
    max_rating: i64,
    limit: i64,
    /// Lichess ids to leave out (already queued).
    #[serde(default)]
    exclude: Vec<String>,
}

/// What's downloaded, the student's puzzle rating and the tags to filter by.
pub async fn puzzle_status(db: State<'_, Db>) -> Result<Value, String> {
    db.read(status).await
}

fn status(conn: &Connection) -> Result<Value, String> {
    let (rating, attempts) = student_rating(conn)?;
    if !attach(conn)? {
        return Ok(json!({ "installed": false, "rating": rating, "attempts": attempts }));
    }
    let count: i64 = conn
        .query_row("SELECT CAST(value AS INTEGER) FROM pz.meta WHERE key = 'count'", [], |r| r.get(0))
        .map_err(err)?;
    let imported: String = conn
        .query_row("SELECT value FROM pz.meta WHERE key = 'imported_at'", [], |r| r.get(0))
        .map_err(err)?;
    let mut stmt = conn.prepare("SELECT tag, kind, count FROM pz.tag_counts ORDER BY count DESC").map_err(err)?;
    let tags = stmt
        .query_map([], |r| Ok(json!({ "tag": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "count": r.get::<_, i64>(2)? })))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(json!({ "installed": true, "count": count, "importedAt": imported, "rating": rating, "attempts": attempts, "tags": tags }))
}

/// Random unseen puzzles in the rating window matching the filter.
pub async fn puzzle_find(db: State<'_, Db>, filter: Filter) -> Result<Vec<Puzzle>, String> {
    db.read(move |conn| find(conn, &filter)).await
}

fn find(conn: &Connection, filter: &Filter) -> Result<Vec<Puzzle>, String> {
    if !attach(conn)? {
        return Err("The puzzle set isn't downloaded yet.".into());
    }
    let limit = filter.limit.clamp(1, 50);
    let exclude = serde_json::to_string(&filter.exclude).map_err(err)?;
    // Shuffle ids straight from an index (the opening's or themes' tag rows, else the rating index)
    // and only then read the rows: sorting whole rows by random() takes seconds. The pick is
    // oversampled since the rest of the filter drops some.
    let tags: Vec<String> = match (&filter.opening, filter.themes.is_empty()) {
        (Some(o), _) => vec![o.clone()],
        (None, false) => filter.themes.clone(),
        (None, true) => vec![],
    };
    // Unused clauses still mention their parameter: rusqlite wants every bound value used.
    let pick = if tags.is_empty() {
        "SELECT id FROM pz.puzzles WHERE rating BETWEEN ?1 AND ?2 AND ?5 IS NOT NULL"
    } else {
        "SELECT puzzle AS id FROM pz.puzzle_tags WHERE tag IN (SELECT value FROM json_each(?5)) AND rating BETWEEN ?1 AND ?2"
    };
    // With an opening, the themes still have to match: one of them must be in the puzzle's themes.
    let theme_clause = if filter.opening.is_some() && !filter.themes.is_empty() {
        "EXISTS (SELECT 1 FROM json_each(?6) j WHERE instr(' ' || p.themes || ' ', ' ' || j.value || ' '))"
    } else {
        "?6 IS NOT NULL"
    };
    let sql = format!(
        "WITH pick AS ({pick} ORDER BY random() LIMIT ?3 * 20)
         SELECT DISTINCT p.lichess_id, p.fen, p.moves, p.rating, p.plays, p.themes, p.openings, p.game
         FROM pick JOIN pz.puzzles p ON p.id = pick.id
         WHERE {theme_clause}
           AND p.lichess_id NOT IN (SELECT value FROM json_each(?4))
           AND NOT EXISTS (SELECT 1 FROM puzzle_attempts a WHERE a.puzzle_id = p.lichess_id)
         LIMIT ?3"
    );
    let split = |s: String| s.split(' ').filter(|t| !t.is_empty()).map(String::from).collect::<Vec<_>>();
    let mut stmt = conn.prepare(&sql).map_err(err)?;
    let themes = serde_json::to_string(&filter.themes).map_err(err)?;
    let puzzles = stmt
        .query_map(
            params![filter.min_rating, filter.max_rating, limit, exclude, serde_json::to_string(&tags).map_err(err)?, themes],
            |r| {
                Ok(Puzzle {
                    id: r.get(0)?,
                    fen: r.get(1)?,
                    moves: split(r.get(2)?),
                    rating: r.get(3)?,
                    plays: r.get(4)?,
                    themes: split(r.get(5)?),
                    openings: split(r.get(6)?),
                    game: r.get(7)?,
                })
            },
        )
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(puzzles)
}

/// One puzzle by its Lichess id (a missed-puzzle drill replays the opponent's move that set it up).
pub async fn puzzle_get(db: State<'_, Db>, id: String) -> Result<Option<Puzzle>, String> {
    db.read(move |conn| get(conn, &id)).await
}

fn get(conn: &Connection, id: &str) -> Result<Option<Puzzle>, String> {
    if !attach(conn)? {
        return Ok(None);
    }
    let split = |s: String| s.split(' ').filter(|t| !t.is_empty()).map(String::from).collect::<Vec<_>>();
    conn.query_row(
        "SELECT lichess_id, fen, moves, rating, plays, themes, openings, game FROM pz.puzzles WHERE lichess_id = ?1",
        [id],
        |r| {
            Ok(Puzzle {
                id: r.get(0)?,
                fen: r.get(1)?,
                moves: split(r.get(2)?),
                rating: r.get(3)?,
                plays: r.get(4)?,
                themes: split(r.get(5)?),
                openings: split(r.get(6)?),
                game: r.get(7)?,
            })
        },
    )
    .optional()
    .map_err(err)
}

/// The student's puzzle rating (Lichess scale; 1500 before any attempt) and rated attempts so far.
fn student_rating(conn: &Connection) -> Result<(i64, i64), String> {
    conn.query_row(
        "SELECT coalesce((SELECT rating_after FROM puzzle_attempts WHERE rated = 1 ORDER BY id DESC LIMIT 1), 1500),
                (SELECT count(*) FROM puzzle_attempts WHERE rated = 1)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .map_err(err)
}

/// Records an attempt. Only the first try at a puzzle moves the rating (Elo, K 40 for the first
/// 30 rated puzzles, then 20). Returns the rating before and after.
pub fn puzzle_record(
    app: crate::ctx::AppHandle,
    db: State<Db>,
    id: String,
    rating: i64,
    themes: Vec<String>,
    correct: bool,
    ms: Option<i64>,
) -> Result<Value, String> {
    let r = record(&db, id, rating, themes, correct, ms);
    crate::notify_data_changed(&app, "puzzles");
    r
}

/// Takes back the latest try at a puzzle (a misclick the student voids): the rating and theme XP
/// are replayed from the tries, so dropping the row undoes both, and the puzzle counts as unseen
/// again. The drill the miss made goes too, unless it was already practised.
pub fn puzzle_void(app: crate::ctx::AppHandle, db: State<Db>, id: String, fen: String) -> Result<(), String> {
    let r = void(&db, &id, &fen);
    crate::notify_data_changed(&app, "puzzles");
    crate::notify_data_changed(&app, "drills");
    r
}

fn void(db: &Db, id: &str, fen: &str) -> Result<(), String> {
    let conn = db.conn();
    conn.execute(
        "DELETE FROM puzzle_attempts WHERE id = (SELECT max(id) FROM puzzle_attempts WHERE puzzle_id = ?1)",
        [id],
    )
    .map_err(err)?;
    conn.execute("DELETE FROM drills WHERE kind = 'puzzle' AND fen = ?1 AND reps = 0", [fen]).map_err(err)?;
    Ok(())
}

fn record(db: &Db, id: String, rating: i64, themes: Vec<String>, correct: bool, ms: Option<i64>) -> Result<Value, String> {
    let conn = db.conn();
    let (before, attempts) = student_rating(&conn)?;
    let seen: bool = conn
        .query_row("SELECT EXISTS (SELECT 1 FROM puzzle_attempts WHERE puzzle_id = ?1)", [&id], |r| r.get(0))
        .map_err(err)?;
    let mastery_before = if seen { Vec::new() } else { mastery(&conn, Some(&themes))? };
    let after = if seen {
        before
    } else {
        let expected = 1.0 / (1.0 + 10f64.powf((rating - before) as f64 / 400.0));
        let k = if attempts < 30 { 40.0 } else { 20.0 };
        (before as f64 + k * (if correct { 1.0 } else { 0.0 } - expected)).round() as i64
    };
    conn.execute(
        "INSERT INTO puzzle_attempts (puzzle_id, correct, ms, puzzle_rating, rated, rating_after, themes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, correct, ms, rating, !seen, after, themes.join(" ")],
    )
    .map_err(err)?;
    // How this try moved each theme's XP, for the bars on the solve screen.
    let mut gains = Vec::new();
    if !seen {
        for now in mastery(&conn, Some(&themes))? {
            let was = mastery_before.iter().find(|m| m.theme == now.theme);
            gains.push(json!({
                "theme": now.theme,
                "before": was.map_or_else(|| Level::of(0), |m| m.level),
                "after": now.level,
            }));
        }
    }
    Ok(json!({ "before": before, "after": after, "rated": !seen, "mastery": gains }))
}

/// Tags that don't earn theme XP: how long or how winning a puzzle is, whose game it came from,
/// and "mate" (every mate puzzle also has mateIn1, mateIn2, ...). The game phases (opening,
/// middlegame, endgame) do earn XP: they're skills of their own, and every puzzle has one.
const NOT_IDEAS: &[&str] = &[
    "short", "long", "veryLong", "oneMove", "crushing", "advantage", "equality",
    "master", "masterVsMaster", "superGM", "mate",
];

/// XP a try earns or costs, weighted by how hard the puzzle was for the student then (Elo's
/// expected score): a solve at their level is +10, 200 points harder about +15, 200 easier +5; a
/// miss costs up to 10, most for an easy puzzle. Experience mostly grows; easy misses still sting.
fn xp_for(correct: bool, puzzle: i64, student: i64) -> i64 {
    let expected = 1.0 / (1.0 + 10f64.powf((puzzle - student) as f64 / 400.0));
    if correct {
        ((20.0 * (1.0 - expected)).round() as i64).max(1)
    } else {
        -((10.0 * expected).round() as i64)
    }
}

/// XP for the first star; each star after it costs this much more (so stars come at a
/// logarithmic pace in XP). Five stars make a tier (Bronze, Silver, ... in the UI).
const FIRST_STAR_XP: f64 = 100.0;
const STAR_GROWTH: f64 = 1.15;

/// A theme's XP and the stars it's worth, with the XP where the current star began and the next one lands.
#[derive(Serialize, Clone, Copy)]
pub struct Level {
    xp: i64,
    stars: i64,
    start: i64,
    end: i64,
}

impl Level {
    fn of(xp: i64) -> Level {
        let (mut stars, mut start) = (0, 0);
        loop {
            let end = start + (FIRST_STAR_XP * STAR_GROWTH.powi(stars as i32)).round() as i64;
            if xp < end {
                return Level { xp, stars, start, end };
            }
            stars += 1;
            start = end;
        }
    }
}

#[derive(Serialize)]
pub struct Mastery {
    theme: String,
    /// Rated tries and solves, all time.
    n: i64,
    solved: i64,
    #[serde(flatten)]
    level: Level,
}

/// XP per theme (the puzzle's own themes, or every theme tried), most XP first. Replayed from the
/// rated tries, with the student's puzzle rating as it was at each one.
pub fn mastery(conn: &Connection, only: Option<&[String]>) -> Result<Vec<Mastery>, String> {
    let mut stmt = conn
        .prepare("SELECT themes, correct, puzzle_rating, rating_after FROM puzzle_attempts WHERE rated = 1 ORDER BY id")
        .map_err(err)?;
    let tries = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut by_theme: Vec<(String, i64, i64, i64)> = Vec::new(); // theme, tries, solves, xp
    let mut student = 1500;
    for (themes, correct, puzzle, rating_after) in tries {
        let xp = xp_for(correct, puzzle, student);
        student = rating_after;
        for theme in themes.split(' ').filter(|t| !t.is_empty()) {
            if NOT_IDEAS.contains(&theme) || only.is_some_and(|o| !o.iter().any(|t| t == theme)) {
                continue;
            }
            let i = match by_theme.iter().position(|(t, ..)| t == theme) {
                Some(i) => i,
                None => {
                    by_theme.push((theme.to_string(), 0, 0, 0));
                    by_theme.len() - 1
                }
            };
            let row = &mut by_theme[i];
            row.1 += 1;
            row.2 += correct as i64;
            // A miss drains the bar but never below the current star: stars are kept.
            row.3 = (row.3 + xp).max(Level::of(row.3).start);
        }
    }
    let mut out: Vec<Mastery> = by_theme
        .into_iter()
        .map(|(theme, n, solved, xp)| Mastery { theme, n, solved, level: Level::of(xp) })
        .collect();
    out.sort_by(|a, b| b.level.xp.cmp(&a.level.xp).then_with(|| a.theme.cmp(&b.theme)));
    Ok(out)
}

/// For the coach's profile: rating, recent form and accuracy by theme (worst first).
pub fn profile(conn: &Connection) -> Result<Value, String> {
    let (rating, attempts) = student_rating(conn)?;
    if attempts == 0 {
        return Ok(Value::Null);
    }
    let recent: (i64, f64) = conn
        .query_row(
            "SELECT count(*), coalesce(avg(correct), 0) FROM
                (SELECT correct FROM puzzle_attempts WHERE rated = 1 ORDER BY id DESC LIMIT 50)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    let mut stmt = conn
        .prepare(
            "WITH t AS (
                SELECT j.value AS theme, a.correct FROM puzzle_attempts a,
                    json_each('[\"' || replace(a.themes, ' ', '\",\"') || '\"]') j
                WHERE a.rated = 1 AND a.themes != '')
             SELECT theme, count(*) AS n, round(100.0 * avg(correct)) AS pct FROM t
             WHERE theme NOT IN ('short', 'long', 'veryLong', 'oneMove', 'crushing', 'advantage', 'equality',
                                 'middlegame', 'endgame', 'opening', 'master', 'masterVsMaster', 'superGM', 'mate')
             GROUP BY theme HAVING n >= 3 ORDER BY pct, n DESC LIMIT 12",
        )
        .map_err(err)?;
    let themes = stmt
        .query_map([], |r| Ok(json!({ "theme": r.get::<_, String>(0)?, "n": r.get::<_, i64>(1)?, "pct": r.get::<_, f64>(2)? })))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(json!({ "rating": rating, "attempts": attempts, "recent": recent.0, "recentPct": (recent.1 * 100.0).round(), "themes": themes }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mastery_xp() {
        use super::{xp_for, Level};
        // Harder puzzles pay more; easy misses cost more.
        assert_eq!(xp_for(true, 1500, 1500), 10);
        assert!(xp_for(true, 1700, 1500) > 10 && xp_for(true, 1300, 1500) < 10);
        assert_eq!(xp_for(false, 1500, 1500), -5);
        assert!(xp_for(false, 1300, 1500) < xp_for(false, 1700, 1500));
        // Stars: 100, then 115 more, then 132 more...
        assert_eq!((Level::of(99).stars, Level::of(100).stars, Level::of(214).stars, Level::of(215).stars), (0, 1, 1, 2));

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE puzzle_attempts (id INTEGER PRIMARY KEY, correct INT, rated INT, themes TEXT, puzzle_rating INT, rating_after INT)",
        )
        .unwrap();
        let add = |correct: bool, rated: bool, themes: &str| {
            conn.execute(
                "INSERT INTO puzzle_attempts (correct, rated, themes, puzzle_rating, rating_after) VALUES (?1, ?2, ?3, 1500, 1500)",
                rusqlite::params![correct, rated, themes],
            )
            .unwrap();
        };
        for _ in 0..10 {
            add(true, true, "fork short"); // +10 each: 100 XP, the first star
        }
        add(false, true, "fork"); // would be -5, but the star's floor holds it at 100
        add(true, false, "pin"); // a retry: no XP
        add(true, true, "pin short");
        let m = super::mastery(&conn, None).unwrap();
        assert_eq!(m.len(), 2, "short isn't a theme");
        assert_eq!((m[0].theme.as_str(), m[0].n, m[0].solved, m[0].level.xp, m[0].level.stars), ("fork", 11, 10, 100, 1));
        assert_eq!((m[1].theme.as_str(), m[1].level.xp), ("pin", 10));
        assert_eq!(super::mastery(&conn, Some(&["pin".to_string()])).unwrap().len(), 1);
    }

    /// A folder of its own for one test's files.
    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-puzzles-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const THEMES: [&str; 6] = ["fork short", "pin long middlegame", "mate mateIn1 oneMove", "endgame crushing", "fork pin", "middlegame"];
    const OPENINGS: [&str; 4] = ["", "Pirc_Defense Pirc_Defense_Classical_Variation", "Caro-Kann_Defense", "Queens_Pawn_Game"];

    /// Made-up puzzle `i`: its rating, themes and openings.
    fn made_up(i: usize) -> (i64, &'static str, &'static str) {
        (600 + (i as i64 * 7919) % 2000, THEMES[i % 6], OPENINGS[i / 6 % 4])
    }

    /// `n` made-up puzzles as Lichess's compressed file has them, with some the import leaves out.
    fn lichess_file(n: usize) -> Vec<u8> {
        let mut csv = String::from("PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags\n");
        for i in 0..n {
            let (rating, themes, openings) = made_up(i);
            csv += &format!("p{i},fen{i},e2e4 e7e5,{rating},75,95,5000,{themes},https://lichess.org/g{i}#1,{openings}\n");
            csv += &format!("unliked{i},fen,e2e4 e7e5,{rating},75,10,5000,{themes},https://lichess.org/u{i}#1,{openings}\n");
        }
        zstd::encode_all(csv.as_bytes(), 1).unwrap()
    }

    /// A file as the app made it before: each puzzle's tags added along with the puzzle.
    fn old_file(dest: &Path, n: usize) {
        let conn = create(dest).unwrap();
        for i in 0..n {
            let (rating, themes, openings) = made_up(i);
            conn.execute(
                "INSERT INTO puzzles (lichess_id, fen, moves, rating, plays, themes, openings, game) VALUES (?1, ?2, 'e2e4 e7e5', ?3, 5000, ?4, ?5, ?6)",
                params![format!("p{i}"), format!("fen{i}"), rating, themes, openings, format!("g{i}#1")],
            )
            .unwrap();
            let id = conn.last_insert_rowid();
            for t in themes.split(' ').chain(openings.split(' ')) {
                if !t.is_empty() && !UNINDEXED.contains(&t) {
                    conn.execute("INSERT OR IGNORE INTO puzzle_tags (tag, rating, puzzle) VALUES (?1, ?2, ?3)", params![t, rating, id]).unwrap();
                }
            }
        }
        conn.execute_batch(
            "CREATE INDEX puzzles_rating ON puzzles(rating);
             CREATE INDEX puzzles_lichess ON puzzles(lichess_id);
             INSERT INTO tag_counts (tag, kind, count)
                 SELECT tag, CASE WHEN tag GLOB '[a-z]*' THEN 'theme' ELSE 'variation' END, count(*) FROM puzzle_tags GROUP BY tag;
             UPDATE tag_counts SET kind = 'family' WHERE tag IN
                 (SELECT DISTINCT substr(openings, 1, instr(openings || ' ', ' ') - 1) FROM puzzles WHERE openings != '');",
        )
        .unwrap();
        conn.execute("INSERT INTO meta (key, value) VALUES ('imported_at', '2026-01-02 03:04:05'), ('count', ?1)", [n as i64]).unwrap();
    }

    /// Every row of the tables a lookup reads.
    fn contents(file: &Path) -> Vec<String> {
        let conn = Connection::open(file).unwrap();
        let mut out = Vec::new();
        for sql in [
            "SELECT concat_ws('|', id, lichess_id, fen, moves, rating, plays, themes, openings, game) FROM puzzles ORDER BY id",
            "SELECT concat_ws('|', tag, rating, puzzle) FROM puzzle_tags ORDER BY tag, rating, puzzle",
            "SELECT concat_ws('|', tag, kind, count) FROM tag_counts ORDER BY tag",
        ] {
            let mut stmt = conn.prepare(sql).unwrap();
            out.extend(stmt.query_map([], |r| r.get::<_, String>(0)).unwrap().map(Result::unwrap));
        }
        out
    }

    /// How often reading the tags in order has to jump to another place in the file, of how many pages.
    fn jumps(file: &Path) -> (usize, usize) {
        let conn = Connection::open(file).unwrap();
        let mut stmt = conn.prepare("SELECT pageno FROM dbstat WHERE name = 'puzzle_tags' AND pagetype = 'leaf' ORDER BY path").unwrap();
        let pages: Vec<i64> = stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        (pages.windows(2).filter(|w| w[1] != w[0] + 1).count(), pages.len())
    }

    #[test]
    fn an_old_file_is_put_in_order_once() {
        let dir = folder("tidy");
        let (file, part, swap) = (dir.join(FILE), dir.join("part"), Mutex::new(()));
        assert_eq!(tidy_file(&dir, &part, &swap), Ok(false), "nothing downloaded");
        old_file(&file, 20_000);
        let before = contents(&file);
        let (old_jumps, old_pages) = jumps(&file);
        assert!(old_jumps > old_pages / 2, "the old way scatters the tags: {old_jumps} of {old_pages}");

        assert_eq!(tidy_file(&dir, &part, &swap), Ok(true));
        assert!(contents(&file) == before, "the same puzzles, ids, tags and counts");
        let (new_jumps, new_pages) = jumps(&file);
        assert!(new_jumps * 20 < new_pages, "tags next to each other: {new_jumps} jumps in {new_pages} pages");
        let conn = Connection::open(&file).unwrap();
        let imported: String = conn.query_row("SELECT value FROM meta WHERE key = 'imported_at'", [], |r| r.get(0)).unwrap();
        assert_eq!(imported, "2026-01-02 03:04:05");
        assert!(!part.exists());
        assert_eq!(tidy_file(&dir, &part, &swap), Ok(false), "only once");

        // A fresh download is the same, and already in order.
        let fresh = dir.join("fresh.db");
        assert_eq!(build(&lichess_file(20_000)[..], &fresh, |_, _| true), Ok(20_000));
        assert!(contents(&fresh) == before);
        assert!(jumps(&fresh).0 * 20 < new_pages);
        std::fs::rename(&fresh, &file).unwrap();
        assert_eq!(tidy_file(&dir, &part, &swap), Ok(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_file_is_left_alone() {
        let dir = folder("damaged");
        let (file, part) = (dir.join(FILE), dir.join("part"));
        old_file(&file, 500);
        Connection::open(&file).unwrap().execute("DELETE FROM puzzles WHERE id = 7", []).unwrap();
        let before = contents(&file);
        assert!(tidy_file(&dir, &part, &Mutex::new(())).is_err());
        assert!(contents(&file) == before);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn filter(themes: &[&str], opening: Option<&str>, min_rating: i64, max_rating: i64, exclude: &[&str]) -> Filter {
        let own = |s: &[&str]| s.iter().map(|t| t.to_string()).collect();
        Filter { themes: own(themes), opening: opening.map(String::from), min_rating, max_rating, limit: 50, exclude: own(exclude) }
    }

    #[test]
    fn picks_follow_the_filter() {
        let dir = folder("find");
        let n = 3000;
        build(&lichess_file(n)[..], &dir.join(FILE), |_, _| true).unwrap();
        let db = Db::open(&dir.join("chesscoach.db")).unwrap();
        for id in ["p0", "p24"] {
            record(&db, id.into(), 1500, vec!["fork".into()], true, None).unwrap();
        }
        let conn = db.conn();
        attach(&conn).unwrap();
        // The windows are narrow enough that everything that fits is returned, so the whole answer can be checked.
        for (themes, opening, lo, hi, exclude) in [
            (&[][..], None, 600, 625, &[][..]),
            (&["fork"][..], None, 600, 680, &["p4"][..]),
            (&["fork", "mateIn1"][..], None, 900, 960, &[][..]),
            (&[][..], Some("Pirc_Defense"), 1000, 1100, &[][..]),
            (&["pin", "endgame"][..], Some("Caro-Kann_Defense"), 600, 800, &[][..]),
            (&["noSuchTheme"][..], None, 600, 2600, &[][..]),
        ] {
            let f = filter(themes, opening, lo, hi, exclude);
            conn.execute_batch("DETACH DATABASE pz").unwrap();
            let found = find(&conn, &f).unwrap();
            let mut got: Vec<String> = found.iter().map(|p| p.id.clone()).collect();
            let mut want: Vec<String> = (0..n)
                .filter(|&i| {
                    let (rating, own, openings) = made_up(i);
                    (lo..=hi).contains(&rating)
                        && (themes.is_empty() || own.split(' ').any(|t| themes.contains(&t)))
                        && opening.is_none_or(|o| openings.split(' ').any(|t| t == o))
                })
                .map(|i| format!("p{i}"))
                .filter(|id| !exclude.contains(&id.as_str()) && id != "p0" && id != "p24")
                .collect();
            got.sort();
            want.sort();
            assert!(want.len() < 50 && (want.is_empty() == (themes == ["noSuchTheme"])), "{} fit", want.len());
            assert_eq!(got, want, "{themes:?} {opening:?}");
        }
        // More than asked for fits: a full set, another one each time.
        let ids = || {
            conn.execute_batch("DETACH DATABASE pz").unwrap();
            find(&conn, &filter(&["fork"], None, 600, 2600, &[])).unwrap().into_iter().map(|p| p.id).collect::<Vec<_>>()
        };
        let (a, b) = (ids(), ids());
        assert_eq!((a.len(), b.len()), (50, 50));
        assert_ne!(a, b);
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Saves and other reads go on while a lookup waits for the disk. The wait is made here by locking
    /// the puzzle file until the save is done.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_slow_lookup_blocks_nothing() {
        use crate::remote::dispatch;
        use std::time::Duration;
        let dir = folder("slow");
        build(&lichess_file(100)[..], &dir.join(FILE), |_, _| true).unwrap();
        let app = crate::start(dir.clone(), None).await.unwrap();
        let call = |cmd: &'static str, args: Value| {
            let app = app.clone();
            tokio::spawn(async move { dispatch(&app, "test", cmd, &args).await })
        };
        let any = json!({ "filter": { "themes": ["fork"], "opening": null, "minRating": 600, "maxRating": 2600, "limit": 10 } });
        // What counts is the order, not the clock: the save is done while the lookup still waits. A lookup gives up
        // after five seconds, and on a busy machine the save alone can take that long, so there are a few tries. If
        // the lookup held the save up, it would be the first to finish every time.
        let mut save_went_first = false;
        for n in 0..6 {
            let disk = Connection::open(dir.join(FILE)).unwrap();
            disk.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE").unwrap();
            let lookup = call("puzzle_find", any.clone());
            tokio::time::sleep(Duration::from_millis(200)).await;
            call("db_set_setting", json!({ "key": "k", "value": n })).await.unwrap().unwrap();
            save_went_first = !lookup.is_finished();
            drop(disk);
            let found = lookup.await.unwrap();
            if save_went_first {
                assert_eq!(found.unwrap().as_array().unwrap().len(), 10);
                break;
            }
        }
        assert!(save_went_first, "the save waited for the lookup");

        // The other way round: the slow reads answer while something else has the main connection.
        for (cmd, args) in [
            ("puzzle_find", any),
            ("puzzle_get", json!({ "id": "p1" })),
            ("puzzle_status", json!({})),
            ("db_training_games", json!({ "realOnly": true, "limit": 10 })),
            ("db_coach_query", json!({ "sql": "SELECT count(*) FROM pz.puzzles" })),
        ] {
            let db = app.state::<Db>();
            let busy = db.conn();
            let answer = tokio::time::timeout(Duration::from_secs(60), call(cmd, args)).await;
            drop(busy);
            answer.unwrap_or_else(|_| panic!("{cmd} waited for the main connection")).unwrap().unwrap();
        }

        // What was just saved counts at once: a puzzle tried isn't picked again.
        let all = || call("puzzle_find", json!({ "filter": { "themes": ["mate"], "minRating": 600, "maxRating": 2600, "limit": 50 } }));
        let before = all().await.unwrap().unwrap();
        let tried = before[0]["id"].clone();
        call("puzzle_record", json!({ "id": tried, "rating": 1500, "themes": ["mate"], "correct": true })).await.unwrap().unwrap();
        let after = all().await.unwrap().unwrap();
        assert_eq!(after.as_array().unwrap().len(), before.as_array().unwrap().len() - 1);
        assert!(after.as_array().unwrap().iter().all(|p| p["id"] != tried));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Builds the real puzzle file from a local download:
    /// PUZZLE_ZST=path/to/lichess_db_puzzle.csv.zst cargo test --release build_from_file -- --ignored --nocapture
    #[test]
    #[ignore]
    fn build_from_file() {
        let src = std::env::var("PUZZLE_ZST").expect("set PUZZLE_ZST");
        let dest = std::path::Path::new(&src).with_file_name(super::FILE);
        let start = std::time::Instant::now();
        let kept = super::build(std::fs::File::open(&src).unwrap(), &dest, |_, _| true).unwrap();
        let size = std::fs::metadata(&dest).unwrap().len();
        println!("kept {kept} in {:?}, {} MB", start.elapsed(), size / 1_000_000);
    }
}
