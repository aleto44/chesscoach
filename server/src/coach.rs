//! The LLM side of the coach. `ClaudeCli` drives `claude -p` in stream-json mode, billed to the
//! user's Claude login. Another backend (e.g. the API with a key) only needs to implement
//! `CoachBackend` and emit the same `coach-event` lines.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};

use serde_json::json;
use crate::ctx::AppHandle;

use crate::relay;

pub trait CoachBackend: Send {
    fn send(&mut self, text: &str) -> Result<(), String>;
}

pub struct ClaudeCli {
    child: Child,
    stdin: ChildStdin,
}

impl ClaudeCli {
    /// `client` is the frontend that gets this process's output (see `relay`).
    pub fn spawn(
        app: &AppHandle,
        client: &str,
        mcp_url: &str,
        resume: Option<&str>,
        model: Option<&str>,
    ) -> Result<Self, String> {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

        let mcp_config = dir.join("chess-tools.json");
        let config = json!({ "mcpServers": { "chess": { "type": "http", "url": mcp_url } } });
        std::fs::write(&mcp_config, config.to_string()).map_err(|e| e.to_string())?;

        let prompt_file = dir.join("coach.md");
        std::fs::write(&prompt_file, system_prompt()).map_err(|e| e.to_string())?;

        let mut cmd = claude_command();
        // Run outside the project so no project CLAUDE.md or settings leak into the coach.
        cmd.current_dir(&dir)
            .args(["-p", "--verbose", "--include-partial-messages"])
            .args(["--input-format", "stream-json", "--output-format", "stream-json"])
            .arg("--mcp-config")
            .arg(&mcp_config)
            .arg("--strict-mcp-config")
            .args(["--tools", ""])
            .args(["--allowedTools", "mcp__chess__*"])
            .arg("--system-prompt-file")
            .arg(&prompt_file)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(id) = resume {
            cmd.args(["--resume", id]);
        }
        if let Some(model) = model {
            cmd.args(["--model", model]);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start {}: {e}", claude_exe().display()))?;
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();

        let (out_app, out_client) = (app.clone(), client.to_string());
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                relay::emit_to(&out_app, &out_client, "coach-event", line);
            }
            relay::emit_to(&out_app, &out_client, "coach-exit", ());
        });
        let (err_app, err_client) = (app.clone(), client.to_string());
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                relay::emit_to(&err_app, &err_client, "coach-stderr", line);
            }
        });

        Ok(Self { child, stdin })
    }
}

impl CoachBackend for ClaudeCli {
    fn send(&mut self, text: &str) -> Result<(), String> {
        let msg = json!({ "type": "user", "message": { "role": "user", "content": text } });
        writeln!(self.stdin, "{msg}")
            .and_then(|_| self.stdin.flush())
            .map_err(|e| e.to_string())
    }
}

impl Drop for ClaudeCli {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

/// A `claude` invocation that doesn't flash a console window on Windows.
pub fn claude_command() -> Command {
    let mut cmd = Command::new(claude_exe());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// `CHESSCOACH_CLAUDE` overrides; otherwise the native installer location, then PATH.
fn claude_exe() -> PathBuf {
    if let Some(p) = std::env::var_os("CHESSCOACH_CLAUDE") {
        return p.into();
    }
    let name = if cfg!(windows) { "claude.exe" } else { "claude" };
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    if let Some(home) = home {
        let p = PathBuf::from(home).join(".local").join("bin").join(name);
        if p.exists() {
            return p;
        }
    }
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
        .map(|dir| dir.join(name))
        .find(|p| p.exists())
        .unwrap_or_else(|| name.into())
}

/// In debug builds coach.md is read from the repo on every new session, so the prompt can be
/// iterated on without rebuilding. Release builds embed it.
fn system_prompt() -> String {
    #[cfg(debug_assertions)]
    if let Ok(s) = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../coach.md")) {
        return s;
    }
    include_str!("../../coach.md").to_string()
}

/// What `read_board` asks about a picture: the position only, as JSON the frontend checks.
const READ_BOARD_PROMPT: &str = "Read the chess position in this image (a screenshot, a diagram or a photo of a real board). \
Reply with only JSON, no other text: {\"placement\": the FEN piece placement from rank 8 to rank 1 as seen from White's side, \
whichever way the board is shown, \"bottom\": \"white\" or \"black\" (whose pieces start at the bottom of the picture), \
\"toMove\": \"w\" or \"b\" if the image shows whose turn it is (a highlighted last move, a clock, text), else null, \
\"moves\": the game's moves in SAN as an array if the image shows a move list from the start, else null}. \
Use the board's coordinates when they are shown. If there is no chessboard, reply {\"error\": \"what the image shows instead\"}.";

/// How long reading a picture may take. Angled photos of a real board take the model 2 to 6 minutes
/// of reasoning (measured: 47k thinking tokens on one, whatever the effort setting); screenshots seconds.
pub const READ_BOARD_LIMIT: std::time::Duration = std::time::Duration::from_secs(8 * 60);

/// Reads a chessboard from an image (base64) with the coach's model: one call, no tools. The answer
/// is the model's JSON as text; the frontend validates it, since a misread square is always possible.
pub async fn read_board(app: &AppHandle, image: String, media_type: String) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let model = app.state::<crate::db::Db>().setting("coachModel");
    let model = model.as_ref().and_then(|m| m.as_str()).filter(|m| !m.is_empty()).map(str::to_string);
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut cmd = claude_command();
        // An image needs a content block, so the message goes in as stream-json (which needs stream-json out).
        cmd.current_dir(&dir)
            .args(["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"])
            .args(["--tools", "", "--strict-mcp-config"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(model) = &model {
            cmd.args(["--model", model]);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start {}: {e}", claude_exe().display()))?;
        let msg = json!({ "type": "user", "message": { "role": "user", "content": [
            { "type": "image", "source": { "type": "base64", "media_type": media_type, "data": image } },
            { "type": "text", "text": READ_BOARD_PROMPT },
        ] } });
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{msg}").map_err(|e| e.to_string())?;
        drop(stdin);
        // A photo of a real board can take the model minutes (it reasons about the perspective), but
        // never forever: past READ_BOARD_LIMIT the call is stopped, so the student isn't left waiting.
        // The output is read on its own threads meanwhile, so a full pipe can't stall the child.
        let drain = |pipe: Option<Box<dyn std::io::Read + Send>>| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                if let Some(mut p) = pipe {
                    let _ = p.read_to_end(&mut buf);
                }
                buf
            })
        };
        let stdout_reader = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>));
        let stderr_reader = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>));
        let until = std::time::Instant::now() + READ_BOARD_LIMIT;
        loop {
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                break;
            }
            if std::time::Instant::now() >= until {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "Reading the picture took more than {} minutes, so it was stopped. A straight-on photo, a screenshot or a diagram reads much faster.",
                    READ_BOARD_LIMIT.as_secs() / 60
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        let out = std::process::Output {
            status: child.wait().map_err(|e| e.to_string())?,
            stdout: stdout_reader.join().unwrap_or_default(),
            stderr: stderr_reader.join().unwrap_or_default(),
        };
        let stdout = String::from_utf8_lossy(&out.stdout);
        // The last line of the stream is the result.
        let result = stdout
            .lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .find(|v| v["type"] == "result");
        match result {
            Some(r) if r["is_error"] != true => Ok(r["result"].as_str().unwrap_or_default().trim().to_string()),
            Some(r) => Err(format!("the coach couldn't read the image: {}", r["result"].as_str().unwrap_or("error"))),
            None => Err(format!("the coach couldn't read the image: {}", String::from_utf8_lossy(&out.stderr).trim())),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The instructions for one-off explanations (`coach_explain`): no tools, no conversation.
const EXPLAIN_PROMPT: &str = "You are a chess coach explaining opening theory to a club player. \
Answer in plain prose with short Markdown headings when asked for sections. Use the engine numbers \
you are given as the truth about how good a move is; never invent tactics or evaluations. \
Name squares and pieces in words alongside the moves. Write Black's moves with \"...\" \
(...Nf6, 7...Nf6) and White's without (Nf3, 8.Nf3). Be concise and concrete.";

/// One question, one answer, outside the game's coach conversation: for screens that aren't a game
/// (the opening trainer) and so work even while a rated game keeps the coach quiet. The prompt goes
/// in on stdin; the answer is the plain text `claude -p` prints.
pub async fn explain(app: &AppHandle, prompt: String) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let model = app.state::<crate::db::Db>().setting("coachModel");
    let model = model.as_ref().and_then(|m| m.as_str()).filter(|m| !m.is_empty()).map(str::to_string);
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut cmd = claude_command();
        // Outside the project, with no tools or MCP servers: a pure question and answer.
        cmd.current_dir(&dir)
            .args(["-p", "--output-format", "text", "--tools", "", "--strict-mcp-config"])
            .args(["--system-prompt", EXPLAIN_PROMPT])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(model) = &model {
            cmd.args(["--model", model]);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start {}: {e}", claude_exe().display()))?;
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(prompt.as_bytes()).map_err(|e| e.to_string())?;
        drop(stdin);
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let msg = if err.trim().is_empty() { String::from_utf8_lossy(&out.stdout).to_string() } else { err.to_string() };
            return Err(format!("the coach couldn't answer: {}", msg.trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
