//! Claude Code integration: the hook script Claude runs inside app tabs, the events it drops,
//! and the session name read back from the transcript.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::thread;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::AppHandle;

use crate::profiles::{self, Profile};
use crate::{applog, persist, platform};

/// Hook script source, written to the app data dir so the settings entry keeps a fixed path.
const HOOK_SCRIPT: &str = include_str!("claude-hook.mjs");
const HOOK_FILE: &str = "claude-hook.mjs";
/// The Claude Code events the hook script handles.
const HOOK_EVENTS: [&str; 7] =
    ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "Interrupt", "SessionEnd", "Notification"];
const EVENTS_DIR: &str = "claude-events";
/// Transcript tail scanned for the session name; title records are re-appended often.
const TITLE_TAIL_BYTES: u64 = 256 * 1024;
const MAX_TITLE_CHARS: usize = 120;
/// An event file older than this is from a tab long gone; it is dropped unread.
const MAX_EVENT_AGE_MS: u64 = 10 * 60 * 1000;
const KINDS: [&str; 7] = ["start", "prompt", "stop", "failure", "interrupt", "end", "notify"];
/// Most sessions the history index returns.
const MAX_SESSIONS: usize = 200;
/// Transcript head scanned for the session's working folder.
const MAX_HEAD_BYTES: u64 = 1024 * 1024;
/// Most threads that read transcripts at once.
const MAX_READERS: usize = 8;
/// A Session history step (folder scan, one transcript read) this slow gets its own log line.
const SLOW_HISTORY_STEP: std::time::Duration = std::time::Duration::from_secs(1);

/// What the history index read from one transcript, valid while the file keeps its `modified` and `size`.
struct Meta {
    modified: u64,
    size: u64,
    cwd: Option<String>,
    title: Option<String>,
}

/// Transcript metadata by path, so reopening the history reads only the transcripts that changed.
static TRANSCRIPTS: OnceLock<Mutex<HashMap<PathBuf, Meta>>> = OnceLock::new();

/// One past Claude Code session, as listed by the session history index.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSession {
    id: String,
    title: Option<String>,
    cwd: Option<String>,
    missing: bool,
    modified: u64,
    /// Name of its Claude Code profile; `None` for the one that `claude` alone uses.
    profile: Option<String>,
}

/// One Claude Code hook event, as the hook script writes it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeEvent {
    tab: String,
    kind: String,
    session: Option<String>,
    source: Option<String>,
    notification: Option<String>,
    background: u32,
    /// How many of the `background` tasks are Claude's own work; `None` from a script older than version 7.
    #[serde(default)]
    agents: Option<u32>,
    transcript: Option<String>,
    ts: u64,
}

/// The folder this app instance reads hook events from; tabs pass it to the hook as `TM_EVENTS`.
pub(crate) fn events_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(persist::root(app)?.join(EVENTS_DIR))
}

/// The `tm-hook-version: N` number on a script's first line; 0 when absent (the unversioned first release).
fn hook_version(script: &str) -> u32 {
    script
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("// tm-hook-version:"))
        .and_then(|number| number.trim().parse().ok())
        .unwrap_or(0)
}

/// Writes the hook script into `root` when it is missing or older than this build's copy. An older app
/// (the installed one, or a `.dev` test build) never downgrades a newer script.
pub(crate) fn install_hook(root: &Path) {
    let path = root.join(HOOK_FILE);
    let installed = fs::read_to_string(&path).ok();
    if installed.as_deref().is_some_and(|current| hook_version(current) >= hook_version(HOOK_SCRIPT)) {
        return;
    }
    if let Err(e) = persist::atomic_write(&path, HOOK_SCRIPT) {
        applog::report("ERROR", "claude", &format!("installing the hook script failed: {e}"));
    }
}

/// Adds the hook script in `root` to the user settings of every Claude Code profile in the home folder, for the events
/// where it is missing. A settings file that is not understood is reported and left as it is.
pub(crate) fn register_hook(root: &Path) {
    let script = root.join(HOOK_FILE);
    if !script.is_file() {
        return;
    }
    for profile in profiles::all() {
        let path = profile.dir().join("settings.json");
        match register_hook_in(&path, &script) {
            Ok(true) => applog::write("INFO", "claude", &format!("hook registered in {}", path.display())),
            Ok(false) => {}
            Err(e) => applog::report("WARN", "claude", &format!("hook not registered in {}: {e}", path.display())),
        }
    }
}

/// Registers `script` in the settings file `path`; whether that changed it.
fn register_hook_in(path: &Path, script: &Path) -> Result<bool, String> {
    let current = match fs::read_to_string(path) {
        Ok(text) => Some(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let Some(text) = with_hook(current.as_deref().unwrap_or("{}"), script)? else {
        return Ok(false);
    };
    // Where a link leads, so that it stays one.
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    // `atomic_write` would replace it all the same.
    if fs::metadata(&real).is_ok_and(|meta| meta.permissions().readonly()) {
        return Err("the file is read-only".to_string());
    }
    persist::atomic_write(&real, &text)?;
    Ok(true)
}

/// The Claude Code `settings` with the hook `script` added to the `HOOK_EVENTS` that do not run one yet; `None` when all
/// do. An entry that runs another copy of the script counts, as the script writes where the tab tells it to, and one
/// whose copy is gone, as in settings brought from another computer, runs this one from now on.
fn with_hook(settings: &str, script: &Path) -> Result<Option<String>, String> {
    let mut doc: Value = serde_json::from_str(settings).map_err(|e| e.to_string())?;
    let hooks = doc
        .as_object_mut()
        .ok_or("not a JSON object")?
        .entry("hooks")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or("`hooks` is not an object")?;
    // Claude Code runs hooks in Git Bash on Windows, where a backslash escapes.
    let command = format!("node \"{}\"", script.display().to_string().replace('\\', "/"));
    let mut changed = false;
    for event in HOOK_EVENTS {
        let groups = hooks
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("`hooks.{event}` is not a list"))?;
        let mut registered = false;
        for hook in groups.iter_mut().filter_map(|group| group.get_mut("hooks")?.as_array_mut()).flatten() {
            if hook["command"] != command && runs_lost_script(hook) {
                hook["command"] = json!(command);
                changed = true;
            }
            registered |= hook.to_string().contains(HOOK_FILE);
        }
        if !registered {
            groups.push(json!({ "hooks": [{ "type": "command", "command": command }] }));
            changed = true;
        }
    }
    if !changed {
        return Ok(None);
    }
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    Ok(Some(format!("{text}\n")))
}

/// Whether `hook` was written by `with_hook` for a copy of the script that is gone.
fn runs_lost_script(hook: &Value) -> bool {
    let command = hook.get("command").and_then(Value::as_str);
    let script = command.and_then(|command| command.strip_prefix("node \"")?.strip_suffix('"'));
    script.is_some_and(|script| script.ends_with(HOOK_FILE) && !Path::new(script).exists())
}

/// Parses one event file; `None` for anything malformed, so a bad file can never reach the UI.
fn parse_event(text: &str, now_ms: u64) -> Option<ClaudeEvent> {
    let event: ClaudeEvent = serde_json::from_str(text).ok()?;
    let valid = persist::is_tab_id(&event.tab)
        && KINDS.contains(&event.kind.as_str())
        && event.session.as_deref().is_none_or(persist::is_uuid)
        && now_ms.saturating_sub(event.ts) <= MAX_EVENT_AGE_MS;
    valid.then_some(event)
}

/// The current time in Unix milliseconds.
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
}

/// Reads and deletes every pending event file, oldest first.
#[tauri::command(async)]
pub fn claude_events(app: AppHandle) -> Result<Vec<ClaudeEvent>, String> {
    let dir = events_dir(&app)?;
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let now = now_ms();
    let mut events: Vec<ClaudeEvent> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter_map(|path| {
            let text = fs::read_to_string(&path).ok();
            let _ = fs::remove_file(&path);
            parse_event(&text?, now)
        })
        .collect();
    events.sort_by_key(|event| event.ts);
    Ok(events)
}

/// `transcript` when it is a session file (`<uuid>.jsonl`) under `<projects>`; `None` otherwise.
fn transcript_under(transcript: &str, projects: &Path) -> Option<PathBuf> {
    let path = PathBuf::from(transcript);
    let stem = path.file_stem()?.to_str()?;
    if path.extension()? != "jsonl" || !persist::is_uuid(stem) {
        return None;
    }
    let canonical = fs::canonicalize(&path).ok()?;
    let root = fs::canonicalize(projects).ok()?;
    canonical.starts_with(&root).then_some(canonical)
}

/// The session name in transcript `text`: the latest `/rename` title, else the latest AI title.
fn title_in(text: &str) -> Option<String> {
    let mut custom = None;
    let mut ai = None;
    for line in text.lines() {
        let field = if line.contains("\"custom-title\"") {
            "customTitle"
        } else if line.contains("\"ai-title\"") {
            "aiTitle"
        } else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(title) = record.get(field).and_then(|value| value.as_str()) else {
            continue;
        };
        let clean: String = title.chars().filter(|c| !c.is_control()).take(MAX_TITLE_CHARS).collect();
        let clean = clean.trim().to_string();
        if clean.is_empty() {
            continue;
        }
        if field == "customTitle" {
            custom = Some(clean);
        } else {
            ai = Some(clean);
        }
    }
    custom.or(ai)
}

fn read_tail(path: &Path, bytes: u64) -> Result<String, std::io::Error> {
    let mut file = File::open(path)?;
    let length = file.metadata()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(bytes)))?;
    let mut buffer = Vec::new();
    file.read_to_end(&mut buffer)?;
    Ok(String::from_utf8_lossy(&buffer).into_owned())
}

/// The `projects` folder of every Claude Code profile that has one.
fn projects_dirs() -> Vec<PathBuf> {
    profiles::all().iter().map(Profile::projects).filter(|dir| dir.is_dir()).collect()
}

/// Returns the name of the Claude session whose transcript is `transcript`, or `None` when it has
/// none yet or the path is not a session transcript of a Claude Code profile.
#[tauri::command(async)]
pub fn claude_title(transcript: String) -> Result<Option<String>, String> {
    let Some(path) = projects_dirs().iter().find_map(|projects| transcript_under(&transcript, projects)) else {
        return Ok(None);
    };
    match read_tail(&path, TITLE_TAIL_BYTES) {
        Ok(text) => Ok(title_in(&text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("reading {} failed: {e}", path.display())),
    }
}

/// The first top-level `cwd` string in the transcript head; `None` when the head has none.
fn first_cwd(path: &Path) -> Result<Option<String>, std::io::Error> {
    let mut reader = BufReader::new(File::open(path)?.take(MAX_HEAD_BYTES));
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(None);
        }
        if !line.windows(5).any(|window| window == b"\"cwd\"") {
            continue;
        }
        let Ok(record) = serde_json::from_slice::<serde_json::Value>(&line) else {
            continue;
        };
        if let Some(cwd) = record.get("cwd").and_then(serde_json::Value::as_str) {
            return Ok(Some(cwd.to_string()));
        }
    }
}

fn modified_ms(metadata: &fs::Metadata) -> Option<u64> {
    let modified = metadata.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(u64::try_from(modified.as_millis()).unwrap_or(u64::MAX))
}

fn session_files(project: &Path, found: &mut Vec<(PathBuf, String, u64, u64)>, skipped: &mut usize) {
    let Ok(entries) = fs::read_dir(project) else {
        *skipped += 1;
        return;
    };
    for entry in entries {
        let Ok(entry) = entry else {
            *skipped += 1;
            continue;
        };
        let Ok(kind) = entry.file_type() else {
            *skipped += 1;
            continue;
        };
        let path = entry.path();
        let id = path.file_stem().and_then(|stem| stem.to_str()).filter(|stem| persist::is_uuid(stem)).map(str::to_string);
        let is_session = kind.is_file() && path.extension().is_some_and(|ext| ext == "jsonl");
        let (true, Some(id)) = (is_session, id) else {
            continue;
        };
        let stamp = entry.metadata().ok().and_then(|metadata| Some((modified_ms(&metadata)?, metadata.len())));
        match stamp {
            Some((modified, size)) => found.push((path, id, modified, size)),
            None => *skipped += 1,
        }
    }
}

/// The working folder and session name of the transcript at `path`, and how many of the two reads failed.
fn read_meta(path: &Path) -> (Option<String>, Option<String>, usize) {
    let started = Instant::now();
    let meta = read_meta_untimed(path);
    log_if_slow(started, || {
        let session: String = path.file_stem().map(|stem| stem.to_string_lossy().chars().take(8).collect()).unwrap_or_default();
        let bytes = fs::metadata(path).map_or(0, |metadata| metadata.len());
        format!("transcript read session={session} bytes={bytes}")
    });
    meta
}

/// Logs a WARN `claude` line `<what> ms=<n>` when the step begun at `started` took `SLOW_HISTORY_STEP` or more,
/// so a slow Session history open names the step (folder scan or one transcript) that held it.
fn log_if_slow(started: Instant, what: impl FnOnce() -> String) {
    let elapsed = started.elapsed();
    if elapsed >= SLOW_HISTORY_STEP {
        applog::write("WARN", "claude", &format!("{} ms={}", what(), elapsed.as_millis()));
    }
}

/// `read_meta` without its timing.
fn read_meta_untimed(path: &Path) -> (Option<String>, Option<String>, usize) {
    let mut failed = 0;
    let cwd = first_cwd(path).unwrap_or_else(|_| {
        failed += 1;
        None
    });
    let title = match read_tail(path, TITLE_TAIL_BYTES) {
        Ok(text) => title_in(&text),
        Err(_) => {
            failed += 1;
            None
        }
    };
    (cwd, title, failed)
}

/// `read_meta` of every path, in input order, spread over up to `MAX_READERS` threads.
fn read_all(paths: &[&Path]) -> Vec<(Option<String>, Option<String>, usize)> {
    let workers = thread::available_parallelism().map_or(1, NonZeroUsize::get).min(MAX_READERS);
    let chunk = paths.len().div_ceil(workers).max(1);
    thread::scope(|scope| {
        let readers: Vec<_> = paths
            .chunks(chunk)
            .map(|part| scope.spawn(move || part.iter().map(|path| read_meta(path)).collect::<Vec<_>>()))
            .collect();
        readers
            .into_iter()
            .flat_map(|reader| reader.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)))
            .collect()
    })
}

/// The newest `max` session transcripts under `projects`, newest first, and how many entries or reads failed.
#[cfg(test)]
fn list_sessions(projects: &Path, max: usize) -> (Vec<ClaudeSession>, usize) {
    let (sessions, skipped, _) = list_sessions_cached(projects, max);
    (sessions, skipped)
}

/// `list_sessions` plus how many sessions came from the transcript cache. Unchanged transcripts are
/// served from `TRANSCRIPTS`; the rest are read in parallel, and only reads with no failure are cached.
fn list_sessions_cached(projects: &Path, max: usize) -> (Vec<ClaudeSession>, usize, usize) {
    let mut skipped = 0;
    let scan_started = Instant::now();
    let Ok(entries) = fs::read_dir(projects) else {
        return (Vec::new(), 1, 0);
    };
    let mut found = Vec::new();
    for entry in entries {
        match entry.and_then(|entry| Ok((entry.file_type()?, entry.path()))) {
            Ok((kind, path)) if kind.is_dir() => session_files(&path, &mut found, &mut skipped),
            Ok(_) => {}
            Err(_) => skipped += 1,
        }
    }
    log_if_slow(scan_started, || format!("sessions folder scan files={}", found.len()));
    found.sort_by_key(|file| std::cmp::Reverse(file.2));
    found.truncate(max);
    let cache = TRANSCRIPTS.get_or_init(Mutex::default);
    let mut metas = Vec::with_capacity(found.len());
    let mut misses = Vec::new();
    {
        let entries = cache.lock().unwrap_or_else(PoisonError::into_inner);
        for (index, (path, _, modified, size)) in found.iter().enumerate() {
            match entries.get(path).filter(|meta| meta.modified == *modified && meta.size == *size) {
                Some(meta) => metas.push((meta.cwd.clone(), meta.title.clone())),
                None => {
                    metas.push((None, None));
                    misses.push(index);
                }
            }
        }
    }
    let hits = found.len() - misses.len();
    let mut fresh = Vec::new();
    if !misses.is_empty() {
        let paths: Vec<&Path> = misses.iter().map(|&index| found[index].0.as_path()).collect();
        for (&index, (cwd, title, failed)) in misses.iter().zip(read_all(&paths)) {
            skipped += failed;
            if failed == 0 {
                let (path, _, modified, size) = &found[index];
                fresh.push((path.clone(), Meta { modified: *modified, size: *size, cwd: cwd.clone(), title: title.clone() }));
            }
            metas[index] = (cwd, title);
        }
    }
    {
        let mut entries = cache.lock().unwrap_or_else(PoisonError::into_inner);
        entries.extend(fresh);
        let listed: HashSet<&Path> = found.iter().map(|file| file.0.as_path()).collect();
        entries.retain(|path, _| !path.starts_with(projects) || listed.contains(path.as_path()));
    }
    let sessions = found
        .into_iter()
        .zip(metas)
        .map(|((_, id, modified, _), (cwd, title))| {
            let missing = cwd
                .as_deref()
                .is_some_and(|dir| platform::local_dir(dir).is_none_or(|local| !Path::new(&local).is_dir()));
            ClaudeSession { id, title, cwd, missing, modified, profile: None }
        })
        .collect();
    (sessions, skipped, hits)
}

/// Lists the past Claude Code sessions of every profile, newest first, at most `MAX_SESSIONS`.
#[tauri::command(async)]
pub fn claude_sessions() -> Vec<ClaudeSession> {
    let started = Instant::now();
    let mut sessions = Vec::new();
    let (mut skipped, mut cached, mut profiles) = (0, 0, 0);
    for profile in profiles::all().iter().filter(|profile| profile.projects().is_dir()) {
        let (listed, failed, hits) = list_sessions_cached(&profile.projects(), MAX_SESSIONS);
        sessions.extend(listed.into_iter().map(|session| ClaudeSession { profile: profile.label(), ..session }));
        skipped += failed;
        cached += hits;
        profiles += 1;
    }
    let sessions = newest_of_each(sessions, MAX_SESSIONS);
    applog::write(
        "INFO",
        "claude",
        &format!(
            "sessions listed={} profiles={profiles} skipped={skipped} cached={cached} ms={}",
            sessions.len(),
            started.elapsed().as_millis()
        ),
    );
    sessions
}

/// The newest `max` of `sessions`, newest first; of a session that several profiles have, only its newest copy.
fn newest_of_each(mut sessions: Vec<ClaudeSession>, max: usize) -> Vec<ClaudeSession> {
    sessions.sort_by_key(|session| std::cmp::Reverse(session.modified));
    let mut seen = HashSet::new();
    sessions.retain(|session| seen.insert(session.id.clone()));
    sessions.truncate(max);
    sessions
}

/// The ids of `ids` that have a transcript `<id>.jsonl` in some project folder under `projects`.
/// Fails when `projects` cannot be listed, so an unreadable folder never reads as "no transcripts".
fn with_transcript(projects: &Path, ids: &[String]) -> Result<Vec<String>, std::io::Error> {
    let mut folders = Vec::new();
    for entry in fs::read_dir(projects)? {
        let path = entry?.path();
        if path.is_dir() {
            folders.push(path);
        }
    }
    Ok(ids
        .iter()
        .filter(|id| persist::is_uuid(id) && folders.iter().any(|folder| folder.join(format!("{id}.jsonl")).is_file()))
        .cloned()
        .collect())
}

/// Returns the session ids of `ids` that Claude Code can still resume: those with a transcript in some profile. A session
/// that ended before its first prompt never gets one.
#[tauri::command(async)]
pub fn claude_transcripts(ids: Vec<String>) -> Result<Vec<String>, String> {
    let roots = projects_dirs();
    if roots.is_empty() {
        return Err("no Claude Code profile found".to_string());
    }
    let mut alive = Vec::new();
    for projects in &roots {
        alive.extend(with_transcript(projects, &ids).map_err(|e| format!("listing {} failed: {e}", projects.display()))?);
    }
    applog::write("INFO", "claude", &format!("transcripts checked={} alive={}", ids.len(), alive.len()));
    Ok(alive)
}

/// Whether sessions `a` and `b` are of the same Claude Code profile, so a Claude running one can `/resume` the other; also
/// true when the profile of either is not known.
#[tauri::command(async)]
pub fn claude_same_profile(a: String, b: String) -> bool {
    let profiles = profiles::all();
    match (profiles::owner(&profiles, &a), profiles::owner(&profiles, &b)) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

/// Longest project folder name Claude Code keeps as is; longer names get a hash suffix this app does not compute.
const MAX_PROJECT_NAME: usize = 200;

/// The `~/.claude/projects` folder name Claude Code gives the directory `dir`: every character
/// other than an ASCII letter or digit becomes `-` (`C:\Users\x\.claude` -> `C--Users-x--claude`).
fn project_folder(dir: &str) -> String {
    dir.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// Whether `session` belongs to the project of `cwd`: its transcript is in the project folder of `cwd`, or of a
/// git worktree Claude made under it (`<cwd>\.claude\worktrees\<name>`). `claude -r <id>` finds a session of any
/// project but runs it in the current folder, so a session of another project must not be offered there.
/// A `cwd` this app cannot map to a project folder (not a folder of this system, or a name long enough to be hashed)
/// answers true: unknown.
fn resumable_in(projects: &Path, session: &str, cwd: &str) -> bool {
    let Some(folder) = known_folder(cwd) else {
        return true;
    };
    let file = format!("{session}.jsonl");
    if projects.join(&folder).join(&file).is_file() {
        return true;
    }
    let worktrees = format!("{folder}--claude-worktrees-").to_ascii_lowercase();
    fs::read_dir(projects).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            entry.file_name().to_string_lossy().to_ascii_lowercase().starts_with(&worktrees)
                && entry.path().join(&file).is_file()
        })
    })
}

/// The project folder name of `cwd`; `None` when this app cannot know it (not a folder of this system, or a
/// name long enough for Claude Code to hash).
fn known_folder(cwd: &str) -> Option<String> {
    let dir = platform::local_dir(cwd)?;
    let folder = project_folder(dir.trim_end_matches('\\'));
    (folder.len() <= MAX_PROJECT_NAME).then_some(folder)
}

/// The Claude session a tab's resume bar offers, and its name when this app had to read it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResumeTarget {
    id: String,
    title: Option<String>,
}

/// The session to offer in `cwd` for a tab whose own session is `session`, if it has one: that session when it
/// belongs to `cwd` (see `resumable_in`), else the newest session of the project folder of `cwd` that is not in `exclude` (running
/// in some tab), with its name; `None` when the folder has none. `roots` are the `projects` folders of the profiles.
fn resume_target_in(roots: &[PathBuf], session: Option<&str>, cwd: &str, exclude: &[String]) -> Option<ResumeTarget> {
    if let Some(own) = session.filter(|own| roots.iter().any(|projects| resumable_in(projects, own, cwd))) {
        return Some(ResumeTarget { id: own.to_string(), title: None });
    }
    let folder = known_folder(cwd)?;
    let mut found = Vec::new();
    for projects in roots {
        session_files(&projects.join(&folder), &mut found, &mut 0);
    }
    let (path, id, _, _) = found.into_iter().filter(|file| !exclude.contains(&file.1)).max_by_key(|file| file.2)?;
    let title = read_tail(&path, TITLE_TAIL_BYTES).ok().and_then(|text| title_in(&text));
    Some(ResumeTarget { id, title })
}

/// The session the resume bar of a tab offers in the shell directory `cwd` (see `resume_target_in`): the tab's
/// own `session` while it belongs there, the folder's newest one after the tab moved to another project or when it never had a session.
#[tauri::command(async)]
pub fn claude_resume_target(session: Option<String>, cwd: String, exclude: Vec<String>) -> Result<Option<ResumeTarget>, String> {
    if session.as_deref().is_some_and(|id| !persist::is_uuid(id)) {
        return Err("invalid Claude session id".to_string());
    }
    let roots = projects_dirs();
    if roots.is_empty() {
        return Ok(session.map(|id| ResumeTarget { id, title: None }));
    }
    Ok(resume_target_in(&roots, session.as_deref(), &cwd, &exclude))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SESSION: &str = "a2cf1871-b364-4162-b2fb-fb2b2551ac2f";

    fn event_json(tab: &str, kind: &str, session: &str, ts: u64) -> String {
        format!(
            r#"{{"tab":"{tab}","kind":"{kind}","session":"{session}","source":null,"notification":null,"background":0,"transcript":null,"ts":{ts}}}"#
        )
    }

    #[test]
    fn hook_version_reads_the_first_line_marker_and_defaults_to_zero() {
        assert_eq!(hook_version("// tm-hook-version: 7\nimport x"), 7);
        assert_eq!(hook_version("// Claude Code hook installed by Terminal Manager"), 0);
        assert_eq!(hook_version(""), 0);
        assert!(hook_version(HOOK_SCRIPT) >= 2);
    }

    #[test]
    fn with_hook_adds_every_event_after_what_the_user_has_and_then_changes_nothing() {
        let script = Path::new("/data/my app/claude-hook.mjs");
        let settings = r#"{"zeta":1,"hooks":{"Stop":[{"hooks":[{"type":"command","command":"beep"}]}]},"alfa":2}"#;

        let actual = with_hook(settings, script).expect("valid settings").expect("a change");

        let doc: Value = serde_json::from_str(&actual).expect("valid JSON");
        assert_eq!(doc.as_object().unwrap().keys().collect::<Vec<_>>(), ["zeta", "hooks", "alfa"]);
        assert_eq!(doc["hooks"]["Stop"][0]["hooks"][0]["command"], "beep");
        assert_eq!(doc["hooks"]["Stop"][1]["hooks"][0]["command"], r#"node "/data/my app/claude-hook.mjs""#);
        for event in HOOK_EVENTS {
            let groups = doc["hooks"][event].as_array().unwrap();
            assert_eq!(groups.len(), if event == "Stop" { 2 } else { 1 }, "{event}");
        }
        assert_eq!(with_hook(&actual, script), Ok(None));
    }

    #[test]
    fn with_hook_keeps_another_copy_of_the_script_and_replaces_one_that_is_gone() {
        let dir = std::env::temp_dir().join(format!("tm-hook-copy-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("create a folder");
        let copy = dir.join(HOOK_FILE);
        fs::write(&copy, "").expect("write a copy");
        let script = Path::new("/data/claude-hook.mjs");
        let settings = with_hook("{}", &copy).expect("valid settings").expect("a change");

        let kept = with_hook(&settings, script);
        fs::remove_dir_all(&dir).expect("remove the copy");
        let replaced = with_hook(&settings, script);

        assert_eq!(kept, Ok(None));
        assert_eq!(replaced, with_hook("{}", script));
    }

    #[test]
    fn with_hook_refuses_settings_it_does_not_understand() {
        for settings in ["", "not json", "[]", r#"{"hooks":[]}"#, r#"{"hooks":{"Stop":{}}}"#] {
            assert!(with_hook(settings, Path::new("/data/claude-hook.mjs")).is_err(), "{settings}");
        }
    }

    #[test]
    fn register_hook_in_creates_or_updates_the_settings_of_each_profile() {
        let home = std::env::temp_dir().join(format!("tm-profiles-test-{}", std::process::id()));
        let dirs = [home.join(".claude"), home.join("other")];
        for dir in &dirs {
            fs::create_dir_all(dir).expect("create a folder");
        }
        fs::write(home.join(".claude/settings.json"), r#"{"model":"opus"}"#).expect("write settings");
        let script = home.join(HOOK_FILE);

        for dir in &dirs {
            let path = dir.join("settings.json");
            assert_eq!(register_hook_in(&path, &script), Ok(true));
            assert_eq!(register_hook_in(&path, &script), Ok(false));
        }

        let kept = fs::read_to_string(home.join(".claude/settings.json")).expect("read settings");
        let _ = fs::remove_dir_all(&home);
        assert!(kept.starts_with("{\n  \"model\": \"opus\",\n  \"hooks\""), "{kept}");
    }

    #[test]
    #[cfg(unix)]
    fn register_hook_in_leaves_read_only_settings() {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("tm-locked-settings-{}", std::process::id()));
        fs::write(&path, "{}").expect("write settings");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).expect("lock them");

        let actual = register_hook_in(&path, Path::new("/data/claude-hook.mjs"));

        let text = fs::read_to_string(&path).expect("read settings");
        fs::remove_file(&path).expect("remove them");
        assert!(actual.is_err());
        assert_eq!(text, "{}");
    }

    #[test]
    #[cfg(unix)]
    fn register_hook_in_keeps_the_mode_and_the_link_of_the_settings() {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::temp_dir().join(format!("tm-linked-settings-{}", std::process::id()));
        fs::create_dir_all(&home).expect("create a folder");
        let (real, link) = (home.join("dotfile.json"), home.join("settings.json"));
        fs::write(&real, "{}").expect("write settings");
        fs::set_permissions(&real, PermissionsExt::from_mode(0o600)).expect("set the mode");
        std::os::unix::fs::symlink(&real, &link).expect("link");

        let changed = register_hook_in(&link, &home.join(HOOK_FILE));
        let (is_link, mode) = (link.is_symlink(), fs::metadata(&real).expect("read the mode").permissions().mode() & 0o777);
        let text = fs::read_to_string(&real).expect("read settings");

        let _ = fs::remove_dir_all(&home);
        assert_eq!((changed, is_link, mode), (Ok(true), true, 0o600));
        assert!(text.contains(HOOK_FILE), "{text}");
    }

    #[test]
    fn install_hook_upgrades_older_scripts_and_never_downgrades() {
        let root = std::env::temp_dir().join(format!("tm-hook-test-{}", std::process::id()));
        fs::create_dir_all(&root).expect("create test dir");
        let path = root.join(HOOK_FILE);

        fs::write(&path, "// unversioned first release").expect("write old script");
        install_hook(&root);
        assert_eq!(fs::read_to_string(&path).expect("read"), HOOK_SCRIPT);

        let newer = "// tm-hook-version: 999\n// from a newer build";
        fs::write(&path, newer).expect("write newer script");
        install_hook(&root);
        assert_eq!(fs::read_to_string(&path).expect("read"), newer);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_event_accepts_a_well_formed_recent_event() {
        let event = parse_event(&event_json("12", "stop", SESSION, 1_000), 2_000).expect("valid event");
        assert_eq!(event.tab, "12");
        assert_eq!(event.kind, "stop");
        assert_eq!(event.session.as_deref(), Some(SESSION));
    }

    #[test]
    fn parse_event_accepts_the_two_ways_a_turn_is_cut() {
        for kind in ["failure", "interrupt"] {
            let event = parse_event(&event_json("12", kind, SESSION, 1_000), 2_000).expect(kind);
            assert_eq!(event.kind, kind);
        }
    }

    #[test]
    fn parse_event_rejects_bad_tab_kind_session_or_age() {
        assert!(parse_event(&event_json("../1", "stop", SESSION, 1_000), 2_000).is_none());
        assert!(parse_event(&event_json("1", "explode", SESSION, 1_000), 2_000).is_none());
        assert!(parse_event(&event_json("1", "stop", "not-a-uuid", 1_000), 2_000).is_none());
        assert!(parse_event(&event_json("1", "stop", SESSION, 1_000), 1_000 + MAX_EVENT_AGE_MS + 1).is_none());
        assert!(parse_event("{not json", 0).is_none());
    }

    #[test]
    fn title_in_prefers_the_latest_custom_title_over_ai_titles() {
        let text = [
            r#"{"type":"ai-title","aiTitle":"First guess","sessionId":"x"}"#,
            r#"{"type":"custom-title","customTitle":"Old name","sessionId":"x"}"#,
            r#"{"type":"user","message":{"content":"mentions \"custom-title\" in text"}}"#,
            r#"{"type":"custom-title","customTitle":"  Fix login  ","sessionId":"x"}"#,
            r#"{"type":"ai-title","aiTitle":"Later guess","sessionId":"x"}"#,
        ]
        .join("\n");
        assert_eq!(title_in(&text).as_deref(), Some("Fix login"));
    }

    #[test]
    fn title_in_falls_back_to_the_latest_ai_title_and_skips_partial_lines() {
        let text = "tle\":\"cut\"}\n{\"type\":\"ai-title\",\"aiTitle\":\"One\"}\n{\"type\":\"ai-title\",\"aiTitle\":\"Two\"}";
        assert_eq!(title_in(text).as_deref(), Some("Two"));
        assert_eq!(title_in("{\"type\":\"user\"}"), None);
    }

    #[test]
    fn transcript_under_accepts_only_session_files_inside_the_projects_dir() {
        let projects = std::env::temp_dir().join(format!("tm-claude-test-{}", std::process::id()));
        let project = projects.join("C--work");
        fs::create_dir_all(&project).expect("create test dirs");
        let inside = project.join(format!("{SESSION}.jsonl"));
        fs::write(&inside, "{}").expect("write transcript");
        let outside = std::env::temp_dir().join(format!("{SESSION}.jsonl"));
        fs::write(&outside, "{}").expect("write outside file");
        let other = project.join("notes.jsonl");
        fs::write(&other, "{}").expect("write non-session file");

        assert!(transcript_under(inside.to_str().unwrap(), &projects).is_some());
        assert!(transcript_under(outside.to_str().unwrap(), &projects).is_none());
        assert!(transcript_under(other.to_str().unwrap(), &projects).is_none());

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&projects);
    }

    const SESSION_B: &str = "b3d0e2f4-1a2b-4c3d-8e5f-6a7b8c9d0e1f";

    fn history_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("tm-history-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("create history root");
        root
    }

    fn write_transcript(project: &Path, id: &str, text: &str) -> PathBuf {
        fs::create_dir_all(project).expect("create project dir");
        let path = project.join(format!("{id}.jsonl"));
        fs::write(&path, text).expect("write transcript");
        path
    }

    #[test]
    fn newest_of_each_merges_profiles_by_time_and_drops_older_copies() {
        let session = |id: &str, modified, profile: Option<&str>| ClaudeSession {
            id: id.to_string(),
            title: None,
            cwd: None,
            missing: false,
            modified,
            profile: profile.map(str::to_string),
        };
        let input = vec![session("a", 5, None), session("b", 1, None), session("c", 9, Some("x")), session("a", 7, Some("x"))];

        let actual = newest_of_each(input, 2);

        assert_eq!(actual, [session("c", 9, Some("x")), session("a", 7, Some("x"))]);
    }

    #[test]
    fn list_sessions_on_an_absent_root_is_empty_and_counts_one_skip() {
        let input_root = std::env::temp_dir().join(format!("tm-history-absent-{}", std::process::id()));
        let _ = fs::remove_dir_all(&input_root);

        let (actual_sessions, actual_skipped) = list_sessions(&input_root, 10);

        assert!(actual_sessions.is_empty());
        assert_eq!(actual_skipped, 1);
    }

    #[test]
    fn list_sessions_returns_newest_first_within_the_bound_and_ignores_other_entries() {
        let input_root = history_root("order");
        let project = input_root.join("C--work");
        write_transcript(&project, SESSION, r#"{"cwd":"C:\\older"}"#);
        std::thread::sleep(std::time::Duration::from_millis(30));
        write_transcript(&project, SESSION_B, r#"{"cwd":"C:\\newer"}"#);
        fs::write(project.join("notes.jsonl"), "{}").expect("write non-uuid file");
        fs::create_dir_all(project.join(SESSION)).expect("create sibling dir");
        fs::write(input_root.join(format!("{SESSION}.jsonl")), "{}").expect("write file at the root");

        let (actual_all, actual_skipped) = list_sessions(&input_root, 10);
        let (actual_bounded, _) = list_sessions(&input_root, 1);

        assert_eq!(actual_all.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), [SESSION_B, SESSION]);
        assert_eq!(actual_bounded.len(), 1);
        assert_eq!(actual_bounded[0].id, SESSION_B);
        assert_eq!(actual_skipped, 0);
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn list_sessions_reads_title_and_the_cwd_found_beyond_the_first_lines() {
        let input_root = history_root("title");
        let text = [
            r#"{"type":"last-prompt","sessionId":"x"}"#,
            r#"{"type":"custom-title","customTitle":"Fix login","sessionId":"x"}"#,
            r#"{"type":"attachment","attachment":{"cwd":"C:\\nested"}}"#,
            r#"{"type":"user","cwd":"C:\\Users\\me\\work"}"#,
        ]
        .join("\n");
        write_transcript(&input_root.join("p"), SESSION, &text);

        let (actual_sessions, _) = list_sessions(&input_root, 10);

        assert_eq!(actual_sessions[0].title.as_deref(), Some("Fix login"));
        assert_eq!(actual_sessions[0].cwd.as_deref(), Some(r"C:\Users\me\work"));
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn list_sessions_lists_empty_malformed_and_cwd_less_files_without_failing() {
        let input_root = history_root("odd");
        write_transcript(&input_root.join("p"), SESSION, "");
        write_transcript(&input_root.join("p"), SESSION_B, "{not json \"cwd\" at all\n\u{0}\u{1}");

        let (actual_sessions, actual_skipped) = list_sessions(&input_root, 10);

        assert_eq!(actual_sessions.len(), 2);
        assert!(actual_sessions.iter().all(|s| s.cwd.is_none() && s.title.is_none() && !s.missing));
        assert_eq!(actual_skipped, 0);
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn list_sessions_flags_a_missing_folder_and_accepts_an_existing_one() {
        let input_root = history_root("missing");
        let existing = std::env::temp_dir().to_string_lossy().replace('\\', "\\\\");
        write_transcript(&input_root.join("a"), SESSION, &format!(r#"{{"cwd":"{existing}"}}"#));
        write_transcript(&input_root.join("b"), SESSION_B, r#"{"cwd":"C:\\tm-no-such-folder-9f3a"}"#);
        write_transcript(&input_root.join("c"), "c4e1f3a5-2b3c-4d4e-9f6a-7b8c9d0e1f2a", r#"{"cwd":"/home/x"}"#);

        let (actual_sessions, _) = list_sessions(&input_root, 10);

        let by_id = |id: &str| actual_sessions.iter().find(|s| s.id == id).expect("session listed");
        assert!(!by_id(SESSION).missing);
        assert!(by_id(SESSION_B).missing);
        assert!(by_id("c4e1f3a5-2b3c-4d4e-9f6a-7b8c9d0e1f2a").missing);
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn first_cwd_gives_up_on_a_cwd_that_starts_after_the_head_cap() {
        let input_root = history_root("cap");
        let filler = "x".repeat(usize::try_from(MAX_HEAD_BYTES).expect("cap fits usize"));
        let path = write_transcript(&input_root.join("p"), SESSION, &format!("{filler}\n{{\"cwd\":\"C:\\\\late\"}}\n"));

        let actual_cwd = first_cwd(&path).expect("read head");

        assert_eq!(actual_cwd, None);
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn with_transcript_keeps_only_ids_with_a_session_file_in_a_project_folder() {
        let input_root = history_root("alive");
        write_transcript(&input_root.join("C--work"), SESSION, "{}");
        fs::create_dir_all(input_root.join("C--other").join(SESSION_B)).expect("create session folder without transcript");
        let input_ids = [SESSION, SESSION_B, "not-a-uuid"].map(str::to_string);

        let actual = with_transcript(&input_root, &input_ids).expect("list projects");

        assert_eq!(actual, [SESSION]);
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn project_folder_matches_claude_code_folder_names() {
        assert_eq!(
            project_folder(r"C:\Users\x\Projects\shop\shop-api"),
            "C--Users-x-Projects-shop-shop-api"
        );
        assert_eq!(project_folder(r"C:\Users\x\.claude"), "C--Users-x--claude");
    }

    #[test]
    fn resume_target_in_offers_the_own_session_here_else_the_folder_newest_not_running() {
        let input_root = history_root("target");
        const SESSION_C: &str = "c4e1f3a5-2b3c-4d4e-9f6a-7b8c9d0e1f2a";
        let project = |cwd: &str| input_root.join(known_folder(cwd).expect("a folder of this system"));
        write_transcript(&project("/c/work/app"), SESSION, "{}");
        let older = write_transcript(&project("/c/work/api"), SESSION_B, &titled("Older"));
        let newer = write_transcript(&project("/c/work/api"), SESSION_C, &titled("Newer"));
        let base = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let stamp = |path: &Path, secs: u64| {
            let file = fs::File::options().write(true).open(path).expect("open transcript");
            file.set_modified(base + std::time::Duration::from_secs(secs)).expect("set mtime");
        };
        stamp(&older, 1);
        stamp(&newer, 2);
        let target = |cwd: &str, exclude: &[&str]| {
            let exclude: Vec<String> = exclude.iter().map(|id| id.to_string()).collect();
            resume_target_in(std::slice::from_ref(&input_root), Some(SESSION), cwd, &exclude)
        };
        let unlinked = |cwd: &str| resume_target_in(std::slice::from_ref(&input_root), None, cwd, &[]).map(|found| found.id);

        assert_eq!(target("/c/work/app", &[]), Some(ResumeTarget { id: SESSION.to_string(), title: None }));
        assert_eq!(target("/c/work/api", &[]), Some(ResumeTarget { id: SESSION_C.to_string(), title: Some("Newer".to_string()) }));
        assert_eq!(target("/c/work/api", &[SESSION_C]), Some(ResumeTarget { id: SESSION_B.to_string(), title: Some("Older".to_string()) }));
        assert_eq!(target("/c/work/api", &[SESSION_B, SESSION_C]), None);
        assert_eq!(target("/c/work/docs", &[]), None);
        assert_eq!(unlinked("/c/work/api"), Some(SESSION_C.to_string()));
        assert_eq!(unlinked("/c/work/docs"), None);
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn resumable_in_accepts_only_the_session_project_folder_or_its_worktrees() {
        let input_root = history_root("resumable");
        let (app, api) = if cfg!(windows) { ("C--work-app", "C--work-api") } else { ("-c-work-app", "-c-work-api") };
        write_transcript(&input_root.join(app), SESSION, "{}");
        write_transcript(&input_root.join(format!("{api}--claude-worktrees-fix-1")), SESSION_B, "{}");

        assert!(resumable_in(&input_root, SESSION, "/c/work/app"));
        assert!(!resumable_in(&input_root, SESSION, "/c/work/docs"));
        assert!(resumable_in(&input_root, SESSION_B, "/c/work/api"));
        assert!(!resumable_in(&input_root, SESSION_B, "/c/work/app"));
        assert!(resumable_in(&input_root, SESSION, "work"), "a folder of another system is unknown, not foreign");
        if cfg!(windows) {
            assert!(resumable_in(&input_root, SESSION, r"C:\work\app\"));
            assert!(resumable_in(&input_root, SESSION, "/home/x/work"), "a WSL path is unknown, not foreign");
        }
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn with_transcript_fails_on_an_unreadable_root_instead_of_reporting_every_session_dead() {
        let input_root = std::env::temp_dir().join(format!("tm-history-gone-{}", std::process::id()));
        let _ = fs::remove_dir_all(&input_root);

        let actual = with_transcript(&input_root, &[SESSION.to_string()]);

        assert!(actual.is_err());
    }

    fn titled(title: &str) -> String {
        format!("{{\"cwd\":\"C:\\\\work\"}}\n{{\"type\":\"custom-title\",\"customTitle\":\"{title}\"}}\n")
    }

    #[test]
    fn list_sessions_cached_rereads_only_transcripts_whose_mtime_or_size_changed() {
        let input_root = history_root("cache");
        let path = write_transcript(&input_root.join("p"), SESSION, &titled("Alpha"));
        let stamp = fs::metadata(&path).expect("metadata").modified().expect("mtime");

        let (first, _, first_hits) = list_sessions_cached(&input_root, 10);
        let (second, _, second_hits) = list_sessions_cached(&input_root, 10);
        fs::write(&path, titled("Bravo")).expect("rewrite, same size");
        File::options().write(true).open(&path).expect("open").set_modified(stamp).expect("restore mtime");
        let (same_stamp, _, same_stamp_hits) = list_sessions_cached(&input_root, 10);
        fs::write(&path, titled("Charlie!")).expect("rewrite, new size");
        let (resized, _, resized_hits) = list_sessions_cached(&input_root, 10);

        assert_eq!((first[0].title.as_deref(), first_hits), (Some("Alpha"), 0));
        assert_eq!((second[0].title.as_deref(), second_hits), (Some("Alpha"), 1));
        assert_eq!((same_stamp[0].title.as_deref(), same_stamp_hits), (Some("Alpha"), 1));
        assert_eq!((resized[0].title.as_deref(), resized_hits), (Some("Charlie!"), 0));
        let _ = fs::remove_dir_all(&input_root);
    }

    #[test]
    fn list_sessions_cached_recomputes_missing_for_a_cached_session() {
        let input_root = history_root("cache-missing");
        let folder = std::env::temp_dir().join(format!("tm-history-folder-{}", std::process::id()));
        fs::create_dir_all(&folder).expect("create folder");
        let cwd = folder.to_string_lossy().replace('\\', "\\\\");
        write_transcript(&input_root.join("p"), SESSION, &format!(r#"{{"cwd":"{cwd}"}}"#));

        let (before, _, _) = list_sessions_cached(&input_root, 10);
        fs::remove_dir_all(&folder).expect("remove folder");
        let (after, _, after_hits) = list_sessions_cached(&input_root, 10);

        assert!(!before[0].missing);
        assert_eq!((after[0].missing, after_hits), (true, 1));
        let _ = fs::remove_dir_all(&input_root);
    }
}
