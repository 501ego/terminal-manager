use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{applog, pty};

const STATE_FILE: &str = "state.json";
const STATE_BACKUP: &str = "state.json.bak";
const SETTINGS_FILE: &str = "settings.json";
const TABS_DIR: &str = "tabs";
const TABS_BACKUP: &str = "tabs.bak";
const TAB_FILE_EXTS: [&str; 2] = ["scrollback", "history"];
const MAX_CWD_LEN: usize = 4096;
const INVALID_TAB_ID: &str = "invalid tab id";
const HISTORY_FILE: &str = "command-history.jsonl";
const PASTE_DIR: &str = "paste-images";
/// Age after which a saved paste image is deleted.
const PASTE_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// Most recorded commands `load_history` returns and compaction keeps.
const MAX_HISTORY_RECORDS: usize = 5000;
/// History file size, in bytes, above which `record_command` compacts it.
const MAX_HISTORY_BYTES: u64 = 2 * 1024 * 1024;
/// Longest command text, in characters, that `record_command` stores.
const MAX_COMMAND_LEN: usize = 4096;
/// Serializes appends to and compactions of the history file.
static HISTORY_LOCK: Mutex<()> = Mutex::new(());
/// Serializes `atomic_write`: async commands run on parallel threads, and two saves of one file share its `.tmp`.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// One command run in a terminal, as stored in the history file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRecord {
    cmd: String,
    cwd: String,
    git_root: Option<String>,
    exit: i32,
    ts: u64,
}

fn failed(action: &str, path: &Path, e: &io::Error) -> String {
    format!("{action} {} failed: {e}", path.display())
}

fn logged(message: String) -> String {
    applog::report("ERROR", "persist", &message);
    message
}

fn ignore_not_found(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Returns the app data directory (`%LOCALAPPDATA%\local.terminal-manager`).
pub(crate) fn root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|e| format!("resolving app data dir failed: {e}"))
}

pub(crate) fn atomic_write(path: &Path, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| failed("creating", parent, &e))?;
    }
    let mut tmp_name = path.as_os_str().to_owned();
    tmp_name.push(".tmp");
    let tmp = PathBuf::from(tmp_name);
    let _guard = WRITE_LOCK.lock().map_err(|_| logged("write lock poisoned".to_string()))?;
    let mut file = File::create(&tmp).map_err(|e| failed("creating", &tmp, &e))?;
    file.write_all(text.as_bytes()).map_err(|e| failed("writing", &tmp, &e))?;
    file.sync_all().map_err(|e| failed("syncing", &tmp, &e))?;
    drop(file);
    fs::rename(&tmp, path).map_err(|e| failed("renaming", &tmp, &e))
}

pub(crate) fn is_tab_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_digit())
}

pub(crate) fn is_uuid(id: &str) -> bool {
    id.len() == 36
        && id.chars().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_digit() || ('a'..='f').contains(&c),
        })
}

pub(crate) fn is_safe_cwd(cwd: &str) -> bool {
    cwd.chars().count() <= MAX_CWD_LEN && !cwd.chars().any(|c| c < '\u{20}' || c == '\u{7f}')
}

pub(crate) fn git_bash_to_windows(path: &str) -> Option<String> {
    let mut chars = path.strip_prefix('/')?.chars();
    let drive = chars.next().filter(char::is_ascii_alphabetic)?;
    let tail = chars.as_str();
    if !tail.is_empty() && !tail.starts_with('/') {
        return None;
    }
    Some(format!(
        "{}:\\{}",
        drive.to_ascii_uppercase(),
        tail.trim_start_matches('/').replace('/', "\\")
    ))
}

pub(crate) fn stale_tab_files(names: &[String], tab_ids: &[String], next_id: u64) -> Vec<String> {
    names
        .iter()
        .filter(|name| {
            let Some((stem, ext)) = name.rsplit_once('.') else {
                return false;
            };
            TAB_FILE_EXTS.contains(&ext)
                && is_tab_id(stem)
                && !tab_ids.iter().any(|id| id == stem)
                && stem.parse::<u64>().is_ok_and(|n| n < next_id)
        })
        .cloned()
        .collect()
}

pub(crate) fn tab_file(app: &AppHandle, tab: &str, ext: &str) -> Result<PathBuf, String> {
    if !is_tab_id(tab) {
        return Err(INVALID_TAB_ID.to_string());
    }
    Ok(root(app)?.join(TABS_DIR).join(format!("{tab}.{ext}")))
}

fn move_aside(from: &Path, to: &Path) -> Result<(), String> {
    if let Err(e) = fs::symlink_metadata(from) {
        return if e.kind() == ErrorKind::NotFound {
            Ok(())
        } else {
            Err(logged(failed("reading", from, &e)))
        };
    }
    let removed = if to.is_dir() {
        fs::remove_dir_all(to)
    } else {
        fs::remove_file(to)
    };
    ignore_not_found(removed).map_err(|e| logged(failed("replacing", to, &e)))?;
    fs::rename(from, to).map_err(|e| logged(failed("renaming", from, &e)))
}

fn prune_tab_files(dir: &Path, tab_ids: &[String], next_id: u64) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return,
        Err(e) => {
            applog::report("ERROR", "persist", &failed("listing", dir, &e));
            return;
        }
    };
    let names: Vec<String> = entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .collect();
    for name in stale_tab_files(&names, tab_ids, next_id) {
        let path = dir.join(name);
        if let Err(e) = ignore_not_found(fs::remove_file(&path)) {
            applog::report("ERROR", "persist", &failed("removing", &path, &e));
        }
    }
}

/// True when `path` starts with a drive letter, a colon and a backslash (`X:\`).
pub(crate) fn is_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
}

/// Maps a safe Git Bash (`/x/...`) or drive (`X:\...`, `X:/...`) `cwd` to a Windows directory; `None` otherwise.
pub(crate) fn windows_dir(cwd: &str) -> Option<String> {
    if !is_safe_cwd(cwd) {
        return None;
    }
    if cwd.starts_with('/') {
        return git_bash_to_windows(cwd);
    }
    let backslashed = cwd.replace('/', "\\");
    is_drive_path(&backslashed).then_some(backslashed)
}

/// Returns the first ancestor of `dir`, itself included, that contains a `.git` file or directory.
pub(crate) fn git_root(dir: &Path) -> Option<PathBuf> {
    dir.ancestors()
        .find(|ancestor| ancestor.join(".git").exists())
        .map(Path::to_path_buf)
}

fn is_valid_command(cmd: &str) -> bool {
    !cmd.is_empty() && cmd.chars().count() <= MAX_COMMAND_LEN && !cmd.chars().any(char::is_control)
}

fn parse_record(line: &str) -> Option<HistoryRecord> {
    serde_json::from_str(line).ok()
}

fn compact_history(text: &str, cap: usize) -> String {
    let budget = MAX_HISTORY_BYTES / 2;
    let mut used = 0;
    let mut kept = Vec::new();
    for line in text.lines().rev().filter(|line| parse_record(line).is_some()) {
        let size = line.len() as u64 + 1;
        if kept.len() >= cap || used + size > budget {
            break;
        }
        used += size;
        kept.push(line);
    }
    kept.iter().rev().map(|line| format!("{line}
")).collect()
}

fn compact_history_file(path: &Path) -> Result<(), String> {
    let text = fs::read_to_string(path).map_err(|e| failed("reading", path, &e))?;
    atomic_write(path, &compact_history(&text, MAX_HISTORY_RECORDS))
}

/// Appends a run of `cmd` in the terminal `cwd` that exited with `exit` to the history file and
/// returns the stored record; the file is compacted once it exceeds `MAX_HISTORY_BYTES`.
#[tauri::command(async)]
pub fn record_command(app: AppHandle, cmd: String, cwd: String, exit: i32) -> Result<HistoryRecord, String> {
    let cmd = cmd.trim();
    if !is_valid_command(cmd) {
        return Err(logged("invalid command".to_string()));
    }
    if !is_safe_cwd(&cwd) {
        return Err(logged("invalid cwd".to_string()));
    }
    let git_root = windows_dir(&cwd)
        .and_then(|dir| git_root(Path::new(&dir)))
        .map(|root| root.to_string_lossy().into_owned());
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| logged(format!("reading the clock failed: {e}")))?
        .as_millis() as u64;
    let record = HistoryRecord {
        cmd: cmd.to_string(),
        cwd,
        git_root,
        exit,
        ts,
    };
    let line = serde_json::to_string(&record).map_err(|e| logged(format!("serializing history failed: {e}")))? + "
";
    let root = root(&app)?;
    let path = root.join(HISTORY_FILE);
    let _guard = HISTORY_LOCK
        .lock()
        .map_err(|_| logged("history lock poisoned".to_string()))?;
    fs::create_dir_all(&root).map_err(|e| logged(failed("creating", &root, &e)))?;
    let size = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut file| {
            file.write_all(line.as_bytes())?;
            file.metadata()
        })
        .map_err(|e| logged(failed("appending", &path, &e)))?
        .len();
    if size > MAX_HISTORY_BYTES {
        if let Err(message) = compact_history_file(&path) {
            applog::report("ERROR", "persist", &message);
        }
    }
    Ok(record)
}

/// Returns the newest `MAX_HISTORY_RECORDS` recorded commands, oldest first; unparsable lines are skipped.
#[tauri::command(async)]
pub fn load_history(app: AppHandle) -> Result<Vec<HistoryRecord>, String> {
    let path = root(&app)?.join(HISTORY_FILE);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(logged(failed("reading", &path, &e))),
    };
    let lines: Vec<&str> = text.lines().collect();
    let mut records: Vec<HistoryRecord> = lines.iter().filter_map(|line| parse_record(line)).collect();
    let skipped = lines.len() - records.len();
    if skipped > 0 {
        applog::report("WARN", "persist", &format!("skipped {skipped} unreadable lines of {}", path.display()));
    }
    let excess = records.len().saturating_sub(MAX_HISTORY_RECORDS);
    records.drain(..excess);
    Ok(records)
}

/// Reads the saved workspace text; `None` when absent, or when unreadable (the file is then quarantined).
#[tauri::command(async)]
pub fn state_load(app: AppHandle) -> Result<Option<String>, String> {
    let path = root(&app)?.join(STATE_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => {
            applog::report("ERROR", "persist", &failed("reading", &path, &e));
            state_quarantine(app)?;
            Ok(None)
        }
    }
}

/// Moves `state.json` to `state.json.bak` and `tabs` to `tabs.bak`, replacing previous backups.
#[tauri::command]
pub fn state_quarantine(app: AppHandle) -> Result<(), String> {
    let root = root(&app)?;
    move_aside(&root.join(STATE_FILE), &root.join(STATE_BACKUP))?;
    move_aside(&root.join(TABS_DIR), &root.join(TABS_BACKUP))
}

/// Atomically writes the workspace `json`, then removes per-tab files of closed tabs below `next_id`.
#[tauri::command(async)]
pub fn state_save(json: String, tab_ids: Vec<String>, next_id: u64, app: AppHandle) -> Result<(), String> {
    if !tab_ids.iter().all(|id| is_tab_id(id)) {
        return Err(INVALID_TAB_ID.to_string());
    }
    let root = root(&app)?;
    atomic_write(&root.join(STATE_FILE), &json)?;
    prune_tab_files(&root.join(TABS_DIR), &tab_ids, next_id);
    Ok(())
}

/// Reads the saved settings text; `None` when absent or unreadable.
#[tauri::command(async)]
pub fn settings_load(app: AppHandle) -> Result<Option<String>, String> {
    let path = root(&app)?.join(SETTINGS_FILE);
    match fs::read_to_string(&path) {
        Ok(text) => {
            pty::follow_debug_setting(&text);
            Ok(Some(text))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => {
            applog::report("ERROR", "persist", &failed("reading", &path, &e));
            Ok(None)
        }
    }
}

/// Makes `input-diag.log` follow the Debug log setting of `json` (even when the write then fails, so switching it off
/// always takes effect), then atomically writes the settings.
#[tauri::command(async)]
pub fn settings_save(json: String, app: AppHandle) -> Result<(), String> {
    pty::follow_debug_setting(&json);
    atomic_write(&root(&app)?.join(SETTINGS_FILE), &json)
}

/// A tab's saved scrollback and when it was written (ms since the epoch, from the file; `None` if unreadable).
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedScrollback {
    text: String,
    saved_at: Option<u64>,
}

/// Reads the saved scrollback of `tab` with its own write time, which a tab not opened in the last session keeps
/// from an older one; `None` when none was saved.
#[tauri::command(async)]
pub fn scrollback_load(tab: String, app: AppHandle) -> Result<Option<SavedScrollback>, String> {
    read_scrollback(&tab_file(&app, &tab, "scrollback")?)
}

fn read_scrollback(path: &Path) -> Result<Option<SavedScrollback>, String> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(failed("reading", path, &e)),
    };
    let saved_at = fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|age| u64::try_from(age.as_millis()).ok());
    Ok(Some(SavedScrollback { text, saved_at }))
}

/// Atomically writes the serialized scrollback `text` of `tab`.
#[tauri::command(async)]
pub fn scrollback_save(tab: String, text: String, app: AppHandle) -> Result<(), String> {
    atomic_write(&tab_file(&app, &tab, "scrollback")?, &text)
}

/// Saves a pasted clipboard image (the raw request body, PNG) under `paste-images/` and returns its
/// path, so a terminal app such as Claude Code can attach it from disk. Images older than a day are
/// removed on each save and at startup (see `prune_pastes_in_background`).
#[tauri::command(async)]
pub fn save_paste_image(request: tauri::ipc::Request<'_>, app: AppHandle) -> Result<String, String> {
    let bytes = image_bytes(request.body())?;
    let dir = root(&app)?.join(PASTE_DIR);
    fs::create_dir_all(&dir).map_err(|e| logged(failed("creating", &dir, &e)))?;
    remove_stale_pastes(&dir);
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let path = dir.join(format!("paste-{millis}.png"));
    fs::write(&path, bytes).map_err(|e| logged(failed("writing", &path, &e)))?;
    Ok(path.display().to_string())
}

/// The image bytes of a `save_paste_image` body: raw, or a JSON number array once Tauri has fallen back to
/// postMessage IPC for the rest of the page's life (after any failed custom-protocol call).
fn image_bytes(body: &tauri::ipc::InvokeBody) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(bytes.as_slice().into()),
        tauri::ipc::InvokeBody::Json(value) => Vec::<u8>::deserialize(value)
            .map(Into::into)
            .map_err(|_| "expected image bytes".to_string()),
    }
}

/// Removes pasted images older than a day under the app data `root`, on a background thread so startup does not wait.
pub(crate) fn prune_pastes_in_background(root: PathBuf) {
    std::thread::spawn(move || remove_stale_pastes(&root.join(PASTE_DIR)));
}

fn remove_stale_pastes(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > PASTE_MAX_AGE));
        if old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn is_tab_id_accepts_only_digits() {
        assert!(is_tab_id("12"));
        assert!(!is_tab_id(""));
        assert!(!is_tab_id("1a"));
        assert!(!is_tab_id("../1"));
    }

    #[test]
    fn is_uuid_accepts_lowercase_hyphenated_uuid() {
        assert!(is_uuid("a64a1fa3-6349-4250-a4a1-eef5a3ef1dfa"));
        assert!(!is_uuid("A64A1FA3-6349-4250-A4A1-EEF5A3EF1DFA"));
        assert!(!is_uuid("a64a1fa3-6349-4250-a4a1-eef5a3ef1dfa; rm"));
        assert!(!is_uuid("a64a1fa3x6349-4250-a4a1-eef5a3ef1dfa"));
    }

    #[test]
    fn is_safe_cwd_rejects_control_chars_and_overlong_paths() {
        assert!(is_safe_cwd("/c/Users/me/my project"));
        assert!(!is_safe_cwd("/c/Users\n/me"));
        assert!(!is_safe_cwd("/c/\u{1b}]0;x"));
        assert!(!is_safe_cwd(&"a".repeat(MAX_CWD_LEN + 1)));
    }

    #[test]
    fn git_bash_to_windows_maps_drive_paths() {
        assert_eq!(git_bash_to_windows("/c/Users/me").as_deref(), Some(r"C:\Users\me"));
        assert_eq!(git_bash_to_windows("/d").as_deref(), Some(r"D:\"));
        assert_eq!(git_bash_to_windows("/usr/bin"), None);
        assert_eq!(git_bash_to_windows("c/Users"), None);
    }

    #[test]
    fn windows_dir_accepts_drive_and_git_bash_paths_only() {
        assert_eq!(windows_dir("/c/work").as_deref(), Some(r"C:\work"));
        assert_eq!(windows_dir(r"C:\work").as_deref(), Some(r"C:\work"));
        assert_eq!(windows_dir("C:/Users/me/work").as_deref(), Some(r"C:\Users\me\work"));
        assert_eq!(windows_dir(r"relative\dir"), None);
        assert_eq!(windows_dir("/c/work\n"), None);
    }

    #[test]
    fn stale_tab_files_keeps_open_future_and_foreign_files() {
        let input_names = strings(&[
            "1.scrollback",
            "2.history",
            "3.scrollback",
            "9.scrollback",
            "4.tmp",
            "notes.scrollback",
            "state.json",
        ]);

        let actual = stale_tab_files(&input_names, &strings(&["1"]), 5);

        assert_eq!(actual, strings(&["2.history", "3.scrollback"]));
    }

    #[test]
    fn atomic_write_replaces_content_and_leaves_no_tmp() {
        let dir = std::env::temp_dir().join(format!("tm-persist-test-{}", std::process::id()));
        let path = dir.join("state.json");

        atomic_write(&path, "first").unwrap();
        atomic_write(&path, "second").unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        assert!(!dir.join("state.json.tmp").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn atomic_write_from_parallel_threads_never_fails_or_mixes_content() {
        let dir = std::env::temp_dir().join(format!("tm-persist-race-{}", std::process::id()));
        let path = dir.join("state.json");
        let inputs: Vec<String> = (0..8).map(|n| n.to_string().repeat(4096 * (n + 1))).collect();

        let results: Vec<Result<(), String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = inputs.iter().map(|text| scope.spawn(|| atomic_write(&path, text))).collect();
            handles.into_iter().map(|handle| handle.join().unwrap()).collect()
        });

        assert!(results.iter().all(Result::is_ok), "{results:?}");
        assert!(inputs.contains(&fs::read_to_string(&path).unwrap()));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn image_bytes_accepts_raw_bodies_and_json_byte_arrays_only() {
        let raw = tauri::ipc::InvokeBody::Raw(vec![137, 80, 78, 71]);
        let json = tauri::ipc::InvokeBody::Json(serde_json::json!([137, 80, 78, 71]));
        let object = tauri::ipc::InvokeBody::Json(serde_json::json!({ "bytes": [1] }));

        assert_eq!(image_bytes(&raw).unwrap().as_ref(), [137, 80, 78, 71]);
        assert_eq!(image_bytes(&json).unwrap().as_ref(), [137, 80, 78, 71]);
        assert!(image_bytes(&object).is_err());
    }

    #[test]
    fn read_scrollback_returns_the_text_with_the_file_write_time_and_none_when_missing() {
        let dir = std::env::temp_dir().join(format!("tm-scrollback-test-{}", std::process::id()));
        let path = dir.join("7.scrollback");
        let before = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;

        let actual_missing = read_scrollback(&path).unwrap();
        atomic_write(&path, "saved lines").unwrap();
        let actual = read_scrollback(&path).unwrap().unwrap();

        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual_missing, None);
        assert_eq!(actual.text, "saved lines");
        let saved_at = actual.saved_at.unwrap();
        assert!(saved_at + 2_000 >= before, "mtime {saved_at} is not around now {before}");
    }

    fn record_line(cmd: &str, ts: u64) -> String {
        format!(r#"{{"cmd":"{cmd}","cwd":"/c/x","gitRoot":null,"exit":0,"ts":{ts}}}"#)
    }

    #[test]
    fn compact_history_keeps_newest_valid_records_up_to_cap() {
        let input = [record_line("a", 1), "not json".to_string(), record_line("b", 2), record_line("c", 3)].join("\n");

        let actual = compact_history(&input, 2);

        assert_eq!(actual, format!("{}\n{}\n", record_line("b", 2), record_line("c", 3)));
    }

    #[test]
    fn parse_record_reads_camel_case_and_rejects_bad_lines() {
        let actual = parse_record(&record_line("npm run dev", 7)).unwrap();

        assert_eq!(actual.cmd, "npm run dev");
        assert_eq!(actual.ts, 7);
        assert_eq!(parse_record("{\"cmd\":\"x\"}"), None);
        assert_eq!(parse_record(""), None);
    }

    #[test]
    fn is_valid_command_rejects_empty_control_chars_and_overlong() {
        assert!(is_valid_command("npm run start:dev"));
        assert!(!is_valid_command(""));
        assert!(!is_valid_command("ls\u{1b}[2J"));
        assert!(!is_valid_command(&"x".repeat(MAX_COMMAND_LEN + 1)));
    }

    #[test]
    fn git_root_finds_nearest_ancestor_with_dot_git() {
        let root = std::env::temp_dir().join(format!("tm-git-root-{}", std::process::id()));
        let nested = root.join("a").join("b");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(&nested).unwrap();

        let actual = git_root(&nested);

        fs::remove_dir_all(&root).unwrap();
        assert_eq!(actual, Some(root));
    }
}
