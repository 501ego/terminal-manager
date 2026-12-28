use std::collections::VecDeque;
use std::env;
use std::ffi::{c_void, OsStr};
use std::fs::{self, DirEntry, File};
use std::io::{self, ErrorKind, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use serde::Serialize;

use crate::{applog, persist};
use crate::pty::{self, CREATE_NO_WINDOW};
use crate::CREATE_BREAKAWAY_FROM_JOB;

/// Largest markdown file, in bytes, that `read_markdown` returns.
const MAX_MARKDOWN_BYTES: u64 = 1_048_576;
/// Largest text file, in bytes, that `read_text` returns and `write_text` writes.
const MAX_TEXT_BYTES: u64 = 2_097_152;
/// Largest package.json file, in bytes, that `project_context` parses.
const MAX_PACKAGE_JSON_BYTES: u64 = 1_048_576;
/// Directory names `walk_files` never descends into.
const IGNORED_DIRS: [&str; 4] = ["node_modules", ".git", "target", "dist"];
/// Deepest directory level below the terminal cwd that `list_files` descends into.
const MAX_DEPTH: usize = 6;
/// Most directory entries `list_files` visits.
const MAX_ENTRIES: usize = 2000;
/// Most entries `list_dir` returns.
const MAX_DIR_ENTRIES: usize = 500;
const INVALID_PATH: &str = "invalid path";
const WSL_PREFIX: &str = r"\\wsl.localhost\";
/// Git for Windows directories whose extensionless files count as commands.
const GIT_BIN_DIRS: [&str; 2] = [r"C:\Program Files\Git\usr\bin", r"C:\Program Files\Git\mingw64\bin"];
/// Directories below `%USERPROFILE%` whose extensionless files count as commands.
const HOME_BIN_DIRS: [&str; 2] = ["bin", r".local\bin"];
/// File extensions that make a file a command in any directory.
const COMMAND_EXTS: [&str; 4] = ["exe", "cmd", "bat", "com"];
/// Bash builtins always offered as commands.
const SHELL_BUILTINS: [&str; 14] = [
    "cd", "echo", "export", "source", "alias", "unset", "exit", "pwd", "type", "history", "set", "read", "printf",
    "test",
];
/// Command names computed by the first `path_commands` call of the app run.
static PATH_COMMANDS: OnceLock<Vec<String>> = OnceLock::new();

fn logged(message: String) -> String {
    applog::report("ERROR", "paths", &message);
    message
}

fn has_wsl_prefix(path: &str) -> bool {
    path.replace('/', "\\")
        .get(..WSL_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(WSL_PREFIX))
}

fn wsl_unc(path: &str, distros: &[String]) -> Option<(String, String)> {
    let backslashed = path.replace('/', "\\");
    if !has_wsl_prefix(&backslashed) {
        return None;
    }
    let rest = backslashed.get(WSL_PREFIX.len()..)?;
    let rest = rest.strip_suffix('\\').unwrap_or(rest);
    if rest.split('\\').any(|segment| segment.trim_end_matches([' ', '.']).is_empty()) {
        return None;
    }
    let (name, inner) = rest.split_once('\\').unwrap_or((rest, ""));
    let distro = distros.iter().find(|distro| distro.eq_ignore_ascii_case(name))?;
    Some((distro.clone(), inner.to_string()))
}

fn installed_wsl_unc(path: &str) -> Option<(String, String)> {
    if !persist::is_safe_cwd(path) || !has_wsl_prefix(path) {
        return None;
    }
    wsl_unc(path, pty::installed_distros())
}

fn is_wsl_path(path: &str) -> bool {
    installed_wsl_unc(path).is_some()
}

fn host_dir(cwd: &str) -> Option<PathBuf> {
    persist::windows_dir(cwd)
        .or_else(|| is_wsl_path(cwd).then(|| cwd.replace('/', "\\")))
        .map(PathBuf::from)
}

fn wsl_join(base: &str, rel: &str) -> Option<PathBuf> {
    let (distro, inner) = installed_wsl_unc(base)?;
    let mut segments: Vec<&str> = inner.split('\\').filter(|segment| !segment.is_empty()).collect();
    for segment in rel.split(['/', '\\']) {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            _ => segments.push(segment),
        }
    }
    let joined = format!("{WSL_PREFIX}{distro}\\{}", segments.join("\\"));
    is_wsl_path(&joined).then(|| PathBuf::from(joined))
}

/// Maps a terminal path candidate to an absolute backslash drive path (`X:\...`) or a path under an
/// installed WSL distro (`\\wsl.localhost\<distro>\...`).
/// Accepts WSL UNC paths, Git Bash (`/x/...`), drive (`X:\` or `X:/`), home (`~/...` under `%USERPROFILE%`)
/// and plain relative paths joined onto `cwd`; with a WSL `cwd`, home, `/`-rooted and relative paths map
/// into that distro;
/// anything else (other UNC, `\\?\`, drive-relative, unsafe text) is `None`.
fn normalize(path: &str, cwd: Option<&str>) -> Option<PathBuf> {
    if !persist::is_safe_cwd(path) {
        return None;
    }
    let wsl_distro = cwd.and_then(installed_wsl_unc).map(|(distro, _)| distro);
    let candidate = if has_wsl_prefix(path) {
        path.to_string()
    } else if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        match &wsl_distro {
            Some(distro) => {
                let home = pty::wsl_home(distro)?;
                wsl_join(&format!("{WSL_PREFIX}{distro}"), &format!("{home}/{rest}"))?.to_str()?.to_string()
            }
            None => Path::new(&env::var_os("USERPROFILE")?).join(rest).to_str()?.to_string(),
        }
    } else if path.starts_with('/') {
        match &wsl_distro {
            Some(distro) => wsl_join(&format!("{WSL_PREFIX}{distro}"), path)?.to_str()?.to_string(),
            None => persist::git_bash_to_windows(path)?,
        }
    } else if persist::is_drive_path(&path.replace('/', "\\")) {
        path.to_string()
    } else if Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir | Component::ParentDir))
    {
        match &wsl_distro {
            Some(_) => wsl_join(cwd?, path)?.to_str()?.to_string(),
            None => host_dir(cwd?)?.join(path).to_str()?.to_string(),
        }
    } else {
        return None;
    };
    let backslashed = candidate.replace('/', "\\");
    (persist::is_drive_path(&backslashed) || is_wsl_path(&backslashed)).then(|| PathBuf::from(backslashed))
}

/// Returns the first `exe` found as a file in an absolute directory of the `path_var` PATH value.
fn find_on_path(exe: &str, path_var: Option<&OsStr>) -> Option<PathBuf> {
    env::split_paths(path_var?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

/// Resolves a path seen in terminal output, relative to the terminal `cwd`, to an existing file's
/// absolute path; `None` when the path is invalid or no such file exists.
#[tauri::command(async)]
pub fn resolve_path(path: String, cwd: Option<String>) -> Result<Option<String>, String> {
    let Some(abs) = normalize(&path, cwd.as_deref()) else {
        return Ok(None);
    };
    match fs::metadata(&abs) {
        Ok(meta) if meta.is_file() => Ok(Some(abs.to_string_lossy().into_owned())),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => {
            applog::report("ERROR", "paths", &format!("reading {} failed: {e}", abs.display()));
            Ok(None)
        }
    }
}

/// A stamp of the file at the absolute `path` (modified time and size) that changes when the file is rewritten;
/// `None` when the path is invalid or the file is missing. Polled by open viewers, so it never logs.
#[tauri::command(async)]
pub fn file_stamp(path: String) -> Option<String> {
    let meta = fs::metadata(normalize(&path, None)?).ok()?;
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    meta.is_file().then(|| format!("{}:{}", modified.as_nanos(), meta.len()))
}

/// Reads the `.md` file at the absolute `path`; files larger than `MAX_MARKDOWN_BYTES` are an error.
#[tauri::command(async)]
pub fn read_markdown(path: String) -> Result<String, String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid markdown path {path:?}")))?;
    let is_markdown = abs
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
    if !is_markdown {
        return Err(logged(format!("{} is not a markdown file", abs.display())));
    }
    if !abs.is_file() {
        return Err(logged(format!("{} is not a file", abs.display())));
    }
    let mut text = String::new();
    File::open(&abs)
        .and_then(|file| file.take(MAX_MARKDOWN_BYTES + 1).read_to_string(&mut text))
        .map_err(|e| logged(format!("reading {} failed: {e}", abs.display())))?;
    if text.len() as u64 > MAX_MARKDOWN_BYTES {
        return Err(logged(format!("{} exceeds {MAX_MARKDOWN_BYTES} bytes", abs.display())));
    }
    Ok(text)
}

fn text_path(path: &str) -> Result<PathBuf, String> {
    let abs = normalize(path, None).ok_or_else(|| logged(format!("invalid text path {path:?}")))?;
    let is_text = abs
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("log"));
    if !is_text {
        return Err(logged(format!("{} is not a text file", abs.display())));
    }
    if !abs.is_file() {
        return Err(logged(format!("{} is not a file", abs.display())));
    }
    Ok(abs)
}

/// Reads the existing `.txt`/`.log` file at the absolute `path` as UTF-8; files larger than
/// `MAX_TEXT_BYTES` or not valid UTF-8 are an error.
#[tauri::command(async)]
pub fn read_text(path: String) -> Result<String, String> {
    let abs = text_path(&path)?;
    let len = fs::metadata(&abs)
        .map_err(|e| logged(format!("reading {} failed: {e}", abs.display())))?
        .len();
    if len > MAX_TEXT_BYTES {
        return Err(logged(format!("{} exceeds {MAX_TEXT_BYTES} bytes", abs.display())));
    }
    let mut bytes = Vec::new();
    File::open(&abs)
        .and_then(|file| file.take(MAX_TEXT_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|e| logged(format!("reading {} failed: {e}", abs.display())))?;
    if bytes.len() as u64 > MAX_TEXT_BYTES {
        return Err(logged(format!("{} exceeds {MAX_TEXT_BYTES} bytes", abs.display())));
    }
    String::from_utf8(bytes).map_err(|e| logged(format!("{} is not valid UTF-8: {}", abs.display(), e.utf8_error())))
}

#[link(name = "kernel32")]
extern "system" {
    fn ReplaceFileW(
        replaced: *const u16,
        replacement: *const u16,
        backup: *const u16,
        flags: u32,
        exclude: *mut c_void,
        reserved: *mut c_void,
    ) -> i32;
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// Moves `replacement` onto `replaced`, which keeps its own ACL, attributes and creation time (Win32 `ReplaceFileW`).
fn replace_file(replaced: &Path, replacement: &Path) -> io::Result<()> {
    let (replaced, replacement) = (wide(replaced), wide(replacement));
    let null = std::ptr::null_mut();
    // SAFETY: both buffers are NUL-terminated UTF-16 that outlive the call; the optional arguments are null.
    if unsafe { ReplaceFileW(replaced.as_ptr(), replacement.as_ptr(), std::ptr::null(), 0, null, null) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Replaces the existing `.txt`/`.log` file at the absolute `path` with `text` through a sibling
/// `<name>.tm-save.tmp` file that must not exist yet, keeping the file's ACL, attributes and creation time;
/// text larger than `MAX_TEXT_BYTES` is an error.
#[tauri::command(async)]
pub fn write_text(path: String, text: String) -> Result<(), String> {
    let abs = text_path(&path)?;
    if text.len() as u64 > MAX_TEXT_BYTES {
        return Err(logged(format!("text for {} exceeds {MAX_TEXT_BYTES} bytes", abs.display())));
    }
    if is_wsl_path(&abs.to_string_lossy()) {
        return write_in_place(&abs, &text);
    }
    let mut tmp_name = abs
        .file_name()
        .ok_or_else(|| logged(format!("{} has no file name", abs.display())))?
        .to_os_string();
    tmp_name.push(".tm-save.tmp");
    let tmp = abs.with_file_name(tmp_name);
    let mut file =
        File::create_new(&tmp).map_err(|e| logged(format!("creating {} failed: {e}", tmp.display())))?;
    let written = file.write_all(text.as_bytes()).and_then(|()| file.sync_all());
    drop(file);
    let Err(e) = written.and_then(|()| replace_file(&abs, &tmp)) else {
        return Ok(());
    };
    match replace_failure(&e) {
        ReplaceFailure::OriginalGone => fs::rename(&tmp, &abs).map_err(|moved| {
            logged(format!("saving {} failed: {e}; the new text is kept in {}: {moved}", abs.display(), tmp.display()))
        }),
        ReplaceFailure::OriginalRenamed => Err(logged(format!(
            "saving {} failed: {e}; the new text is kept in {}",
            abs.display(),
            tmp.display()
        ))),
        ReplaceFailure::NothingMoved => {
            let _ = fs::remove_file(&tmp);
            Err(logged(format!("saving {} failed: {e}", abs.display())))
        }
    }
}

/// Overwrites the existing WSL file `abs` with `text` in place. The `\\wsl.localhost` share supports no
/// `ReplaceFileW`, and a rename there resets the Linux mode bits and owner, so the file's own inode is reused;
/// the cost is that a crash mid-write can leave the file truncated.
fn write_in_place(abs: &Path, text: &str) -> Result<(), String> {
    fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(abs)
        .and_then(|mut file| {
            file.write_all(text.as_bytes())?;
            file.sync_all()
        })
        .map_err(|e| logged(format!("saving {} failed: {e}", abs.display())))
}

/// Where a failed `ReplaceFileW` without a backup name leaves the two files (Win32 ReplaceFileW return values).
#[derive(Debug, PartialEq)]
enum ReplaceFailure {
    /// ERROR_UNABLE_TO_MOVE_REPLACEMENT: the original no longer exists; the temp holds the only copy of the text.
    OriginalGone,
    /// ERROR_UNABLE_TO_MOVE_REPLACEMENT_2: the original survives under another name; the temp must be kept.
    OriginalRenamed,
    /// Any other error: both files keep their names, so the temp can be removed.
    NothingMoved,
}

fn replace_failure(error: &io::Error) -> ReplaceFailure {
    const ERROR_UNABLE_TO_MOVE_REPLACEMENT: i32 = 1176;
    const ERROR_UNABLE_TO_MOVE_REPLACEMENT_2: i32 = 1177;
    match error.raw_os_error() {
        Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT) => ReplaceFailure::OriginalGone,
        Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) => ReplaceFailure::OriginalRenamed,
        _ => ReplaceFailure::NothingMoved,
    }
}

/// Opens the file at the absolute `path` in VS Code at `line`:`col` via `code.cmd` found on PATH.
#[tauri::command(async)]
pub fn open_in_editor(path: String, line: u32, col: u32) -> Result<(), String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid editor path {path:?}")))?;
    if !abs.is_file() {
        return Err(logged(format!("{} is not a file", abs.display())));
    }
    let code = find_on_path("code.cmd", env::var_os("PATH").as_deref())
        .ok_or_else(|| logged("VS Code (code.cmd) not found on PATH".to_string()))?;
    let mut command = Command::new(code);
    command.arg("-g").arg(format!("{}:{line}:{col}", abs.display()));
    spawn_outside_job(&mut command).map_err(|e| logged(format!("starting VS Code failed: {e}")))
}

/// Opens the existing folder at the absolute `path` as a VS Code workspace, like `code .` run there, outside the
/// app's job.
#[tauri::command(async)]
pub fn open_folder_in_editor(path: String) -> Result<(), String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid folder path {path:?}")))?;
    if !abs.is_dir() {
        return Err(logged(format!("{} is not a folder", abs.display())));
    }
    let code = find_on_path("code.cmd", env::var_os("PATH").as_deref())
        .ok_or_else(|| logged("VS Code (code.cmd) not found on PATH".to_string()))?;
    let mut command = Command::new(code);
    command.arg(&abs);
    spawn_outside_job(&mut command).map_err(|e| logged(format!("starting VS Code failed: {e}")))
}

/// Opens the existing folder at the absolute `path` in File Explorer, outside the app's job.
#[tauri::command(async)]
pub fn open_folder(path: String) -> Result<(), String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid folder path {path:?}")))?;
    if !abs.is_dir() {
        return Err(logged(format!("{} is not a folder", abs.display())));
    }
    // Always quoted: Explorer splits an unquoted argument at commas. A Windows path cannot hold `"`.
    let mut command = Command::new("explorer.exe");
    command.raw_arg(format!("\"{}\"", abs.display()));
    spawn_outside_job(&mut command).map_err(|e| logged(format!("opening the folder failed: {e}")))
}

/// Opens an `http`/`https` `url` in the default browser, outside the app's job so the browser
/// outlives the app.
#[tauri::command(async)]
pub fn open_url(url: String) -> Result<(), String> {
    if !is_safe_web_url(&url) {
        return Err(logged("refusing to open a non-web url".to_string()));
    }
    let mut command = Command::new("rundll32.exe");
    command.arg("url.dll,FileProtocolHandler").arg(&url);
    spawn_outside_job(&mut command).map_err(|e| logged(format!("opening the url failed: {e}")))
}

/// Whether `url` is an `http`/`https` URL that holds no `"`, whitespace or control character, so rundll32 and the
/// browser's command line cannot split it into extra arguments.
fn is_safe_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://"))
        && !url.chars().any(|c| c == '"' || c.is_whitespace() || c.is_control())
}

/// Spawns `command` without a console window, breaking away from the app's kill-on-close job;
/// falls back to a plain spawn when an enclosing job forbids breakaway.
fn spawn_outside_job(command: &mut Command) -> std::io::Result<()> {
    command
        .creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| command.creation_flags(CREATE_NO_WINDOW).spawn())
        .map(drop)
}

/// Lists files under `root` breadth-first as `/`-separated paths relative to `root`, skipping
/// `IGNORED_DIRS`, never following links, not descending below `max_depth` and visiting at most
/// `max_entries` entries; unreadable directories and entries and non-UTF-8 names are skipped.
fn walk_files(root: &Path, max_depth: usize, max_entries: usize) -> Vec<String> {
    let mut files = Vec::new();
    let mut queue = VecDeque::from([(root.to_path_buf(), 0)]);
    let mut visited = 0;
    while let Some((dir, depth)) = queue.pop_front() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= max_entries {
                return files;
            }
            visited += 1;
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                let ignored = entry.file_name().to_str().is_none_or(|name| IGNORED_DIRS.contains(&name));
                if !ignored && depth < max_depth {
                    queue.push_back((path, depth + 1));
                }
            } else if kind.is_file() {
                if let Some(rel) = path.strip_prefix(root).ok().and_then(Path::to_str) {
                    files.push(rel.replace('\\', "/"));
                }
            }
        }
    }
    files
}

/// Lists the files under the terminal `cwd` as `/`-separated relative paths (see `walk_files`);
/// a `cwd` that does not map to a safe Windows directory is an error.
#[tauri::command(async)]
pub fn list_files(cwd: String) -> Result<Vec<String>, String> {
    let dir = host_dir(&cwd).ok_or_else(|| logged(format!("invalid cwd {cwd:?}")))?;
    Ok(walk_files(&dir, MAX_DEPTH, MAX_ENTRIES))
}

/// Git root and nearest package.json scripts of a terminal cwd.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContext {
    git_root: Option<String>,
    scripts: Vec<String>,
}

fn nearest_package_json(dir: &Path, stop: Option<&Path>) -> Option<PathBuf> {
    for ancestor in dir.ancestors() {
        let candidate = ancestor.join("package.json");
        if candidate.is_file() {
            return Some(candidate);
        }
        if Some(ancestor) == stop {
            return None;
        }
    }
    None
}

fn package_scripts(path: &Path) -> Result<Vec<String>, String> {
    let mut text = String::new();
    File::open(path)
        .and_then(|file| file.take(MAX_PACKAGE_JSON_BYTES + 1).read_to_string(&mut text))
        .map_err(|e| format!("reading {} failed: {e}", path.display()))?;
    if text.len() as u64 > MAX_PACKAGE_JSON_BYTES {
        return Err(format!("{} exceeds {MAX_PACKAGE_JSON_BYTES} bytes", path.display()));
    }
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("parsing {} failed: {e}", path.display()))?;
    Ok(json
        .get("scripts")
        .and_then(serde_json::Value::as_object)
        .map(|scripts| scripts.keys().cloned().collect())
        .unwrap_or_default())
}

/// Returns the git root of the terminal `cwd` and the script names of the nearest `package.json` at or
/// above it, never above the git root; unreadable, oversized or invalid package.json files give no scripts.
#[tauri::command(async)]
pub fn project_context(cwd: String) -> Result<ProjectContext, String> {
    let dir = host_dir(&cwd).ok_or_else(|| "invalid cwd".to_string())?;
    let dir = dir.as_path();
    let git_root = persist::git_root(dir);
    let scripts = nearest_package_json(dir, git_root.as_deref())
        .map(|path| {
            package_scripts(&path).unwrap_or_else(|message| {
                applog::report("ERROR", "paths", &message);
                Vec::new()
            })
        })
        .unwrap_or_default();
    Ok(ProjectContext {
        git_root: git_root.map(|root| root.to_string_lossy().into_owned()),
        scripts,
    })
}

fn is_relative_dir(dir: &str) -> bool {
    let mut leading = true;
    Path::new(dir).components().all(|component| match component {
        Component::CurDir => true,
        Component::ParentDir => leading,
        Component::Normal(_) => {
            leading = false;
            true
        }
        Component::RootDir | Component::Prefix(_) => false,
    })
}

fn dir_entry_name(entry: &DirEntry, folders_only: bool) -> Option<String> {
    let kind = entry.file_type().ok()?;
    let name = entry.file_name().into_string().ok()?;
    if kind.is_dir() {
        Some(format!("{name}/"))
    } else if kind.is_file() && !folders_only {
        Some(name)
    } else {
        None
    }
}

/// Lists one level of `dir`, relative to the terminal `cwd` (only leading `..` allowed), as sorted
/// names with directories suffixed `/`; files are dropped when `folders_only`, symlinks and non-UTF-8
/// names are skipped and at most `MAX_DIR_ENTRIES` names are returned. A `dir` that is missing, not a
/// valid file name (`https://`) or not allowed (absolute, escaping the cwd) lists nothing: it is typed
/// input, not an app failure. Only an invalid `cwd` is an error.
#[tauri::command(async)]
pub fn list_dir(cwd: String, dir: String, folders_only: bool) -> Result<Vec<String>, String> {
    let base = host_dir(&cwd).ok_or_else(|| INVALID_PATH.to_string())?;
    if !persist::is_safe_cwd(&dir) || !is_relative_dir(&dir) {
        return Ok(Vec::new());
    }
    let target = if is_wsl_path(&cwd) {
        let Some(joined) = wsl_join(&cwd, &dir) else {
            return Ok(Vec::new());
        };
        joined
    } else {
        base.join(&dir)
    };
    let entries = match fs::read_dir(&target) {
        Ok(entries) => entries,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::InvalidFilename) => return Ok(Vec::new()),
        // The target holds typed text: log the error only, never the path.
        Err(e) => return Err(logged(format!("listing a typed dir failed: {e}"))),
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| dir_entry_name(&entry, folders_only))
        .collect();
    names.sort();
    names.truncate(MAX_DIR_ENTRIES);
    Ok(names)
}

fn command_name(path: &Path, extensionless: bool) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let is_command = match path.extension() {
        Some(ext) => COMMAND_EXTS.iter().any(|known| ext.eq_ignore_ascii_case(known)),
        None => extensionless,
    };
    (is_command && path.is_file()).then(|| stem.to_string())
}

/// Lists the command names found in `dirs` plus `SHELL_BUILTINS`, sorted and deduplicated.
/// Each directory is paired with whether its extensionless files count as commands; files with a
/// `COMMAND_EXTS` extension always count, with the extension stripped. Unreadable directories are skipped.
pub(crate) fn command_names(dirs: &[(PathBuf, bool)]) -> Vec<String> {
    let mut names: Vec<String> = SHELL_BUILTINS.iter().map(|name| name.to_string()).collect();
    for (dir, extensionless) in dirs {
        match fs::read_dir(dir) {
            Ok(entries) => names.extend(
                entries
                    .flatten()
                    .filter_map(|entry| command_name(&entry.path(), *extensionless)),
            ),
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => applog::report("ERROR", "paths", &format!("listing {} failed: {e}", dir.display())),
        }
    }
    names.sort();
    names.dedup();
    names
}

fn command_dirs() -> Vec<(PathBuf, bool)> {
    let mut dirs: Vec<(PathBuf, bool)> = env::var_os("PATH")
        .map(|path_var| {
            env::split_paths(&path_var)
                .filter(|dir| dir.is_absolute())
                .map(|dir| (dir, false))
                .collect()
        })
        .unwrap_or_default();
    dirs.extend(GIT_BIN_DIRS.iter().map(|dir| (PathBuf::from(dir), true)));
    if let Some(home) = env::var_os("USERPROFILE") {
        let home = PathBuf::from(home);
        dirs.extend(HOME_BIN_DIRS.iter().map(|dir| (home.join(dir), true)));
    }
    dirs
}

/// Returns the command names offered as suggestions (see `command_names`) for the `PATH`
/// directories, the Git for Windows directories and `HOME_BIN_DIRS`; computed once per app run.
#[tauri::command(async)]
pub fn path_commands() -> Result<Vec<String>, String> {
    Ok(PATH_COMMANDS.get_or_init(|| command_names(&command_dirs())).clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn normalize_rejects_network_rooted_and_drive_relative_paths() {
        for input in [r"\srv\s\a.md", "//srv/s/a.md", r"\?\UNC\srv\s\a.md", r"\a.md", "C:a.md"] {
            assert_eq!(normalize(input, Some("/c/Users/me")), None, "{input} must be rejected");
        }
    }

    #[test]
    fn open_url_rejects_non_web_schemes() {
        for input in ["file:///C:/Windows/System32/calc.exe", "C:\\x\\a.exe", "javascript:alert(1)", " https://x.test", "httpx://x"] {
            assert!(open_url(input.to_string()).is_err(), "{input} must be rejected");
        }
    }

    #[test]
    fn file_stamp_changes_when_the_file_is_rewritten_and_is_none_when_missing() {
        let file = std::env::temp_dir().join(format!("tm-file-stamp-{}.md", std::process::id()));
        let path = file.to_str().unwrap().to_string();
        fs::write(&file, "one").expect("write test file");
        let first = file_stamp(path.clone());

        fs::write(&file, "one two").expect("rewrite test file");
        let second = file_stamp(path.clone());
        fs::remove_file(&file).expect("remove test file");

        assert!(first.is_some());
        assert_ne!(first, second);
        assert_eq!(file_stamp(path), None);
        assert_eq!(file_stamp("relative.md".to_string()), None);
    }

    #[test]
    fn open_folder_rejects_files_missing_folders_and_unsafe_paths() {
        let file = std::env::temp_dir().join(format!("tm-open-folder-{}.txt", std::process::id()));
        fs::write(&file, "x").expect("write test file");
        let missing = std::env::temp_dir().join("tm-open-folder-missing-dir");

        for input in [file.to_str().unwrap(), missing.to_str().unwrap(), "\\\\server\\share", "relative\\dir", "C:\\x\ny"] {
            assert!(open_folder(input.to_string()).is_err(), "{input:?} must be rejected");
        }
        let _ = fs::remove_file(&file);
    }

    #[test]
    fn is_safe_web_url_rejects_quotes_whitespace_and_control_chars() {
        let unsafe_urls = [
            "https://x.test/\" --new-window file:///C:/Windows/win.ini",
            "https://x.test/a b",
            "https://x.test/a\tb",
            "https://x.test/a\nb",
            "https://x.test/a\u{7}b",
            "https://x.test/a\u{a0}b",
        ];

        let actual_unsafe: Vec<bool> = unsafe_urls.iter().map(|url| is_safe_web_url(url)).collect();

        assert_eq!(actual_unsafe, vec![false; unsafe_urls.len()]);
        assert!(is_safe_web_url("https://example.com/a?b=1&c=%20d#frag"));
        assert!(is_safe_web_url("HTTP://Example.com"));
    }

    #[test]
    fn normalize_accepts_drive_and_git_bash_paths() {
        let expected = Some(PathBuf::from(r"C:\x\a.md"));
        assert_eq!(normalize(r"C:\x\a.md", None), expected);
        assert_eq!(normalize("C:/x/a.md", None), expected);
        assert_eq!(normalize("/c/x/a.md", None), expected);
    }

    #[test]
    fn normalize_expands_home_paths_under_userprofile() {
        let home = PathBuf::from(env::var_os("USERPROFILE").unwrap());

        assert_eq!(normalize("~/x/a.md", None), Some(home.join(r"x\a.md")));
        assert_eq!(normalize(r"~\x\a.md", None), Some(home.join(r"x\a.md")));
        assert_eq!(normalize("~user/a.md", None), None);
    }

    #[test]
    fn normalize_joins_relative_paths_onto_the_git_bash_cwd() {
        let actual = normalize("docs/a.md", Some("/c/Users/me"));
        assert_eq!(actual, Some(PathBuf::from(r"C:\Users\me\docs\a.md")));
    }

    #[test]
    fn normalize_rejects_relative_paths_without_cwd_and_control_chars() {
        assert_eq!(normalize("docs/a.md", None), None);
        assert_eq!(normalize("a\u{7}.md", Some("/c/Users/me")), None);
    }

    #[test]
    fn find_on_path_skips_relative_entries() {
        let dir = env::temp_dir().join(format!("tm-find-on-path-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("tool.cmd"), "").unwrap();
        let relative = OsString::from(".");
        assert_eq!(find_on_path("tool.cmd", Some(&relative)), None);
        let absolute = env::join_paths([dir.clone()]).unwrap();
        assert_eq!(find_on_path("tool.cmd", Some(&absolute)), Some(dir.join("tool.cmd")));
        fs::remove_dir_all(&dir).unwrap();
    }

    fn temp_tree(name: &str, files: &[&str]) -> PathBuf {
        let root = env::temp_dir().join(format!("tm-list-{name}-{}", std::process::id()));
        for file in files {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
        }
        root
    }

    #[test]
    fn walk_files_skips_ignored_dirs() {
        let root = temp_tree("ignored", &["node_modules/x.md", ".git/y", "target/z", "dist/w", "a/b/c.md"]);
        let actual = walk_files(&root, MAX_DEPTH, MAX_ENTRIES);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(actual, vec!["a/b/c.md".to_string()]);
    }

    #[test]
    fn walk_files_stops_at_max_depth() {
        let root = temp_tree("depth", &["a/one.txt", "a/b/two.txt"]);
        let actual = walk_files(&root, 1, MAX_ENTRIES);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(actual, vec!["a/one.txt".to_string()]);
    }

    #[test]
    fn walk_files_stops_at_max_entries() {
        let root = temp_tree("cap", &["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]);
        let actual = walk_files(&root, MAX_DEPTH, 3);
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(actual.len(), 3);
    }

    #[test]
    fn walk_files_on_missing_root_is_empty() {
        let root = env::temp_dir().join(format!("tm-list-missing-{}", std::process::id()));
        assert!(walk_files(&root, MAX_DEPTH, MAX_ENTRIES).is_empty());
    }

    #[test]
    fn list_files_rejects_wsl_and_control_char_cwds() {
        assert!(list_files("/home/x".to_string()).is_err());
        assert!(list_files("/c/x\u{7}".to_string()).is_err());
    }

    #[test]
    fn is_relative_dir_allows_only_leading_parent_components() {
        for input in ["", "src", "src/app", "../", "../../docs", "./src"] {
            assert!(is_relative_dir(input), "{input} must be accepted");
        }
        for input in ["src/../..", "/c/x", r"C:\x", r"\x"] {
            assert!(!is_relative_dir(input), "{input} must be rejected");
        }
    }

    #[test]
    fn list_dir_lists_one_level_with_folders_only_mode() {
        let root = temp_tree("dir", &["a.txt", "sub/deep.txt"]);
        let cwd = root.to_string_lossy().into_owned();

        let actual_all = list_dir(cwd.clone(), String::new(), false).unwrap();
        let actual_folders = list_dir(cwd.clone(), String::new(), true).unwrap();
        let actual_missing = list_dir(cwd.clone(), "nope".to_string(), false).unwrap();
        let actual_escape = list_dir(cwd.clone(), "sub/../..".to_string(), false).unwrap();
        let actual_url = list_dir(cwd, "https://".to_string(), false).unwrap();
        let actual_bad_cwd = list_dir("relative".to_string(), String::new(), false);

        fs::remove_dir_all(&root).unwrap();
        assert_eq!(actual_all, vec!["a.txt".to_string(), "sub/".to_string()]);
        assert_eq!(actual_folders, vec!["sub/".to_string()]);
        assert!(actual_missing.is_empty());
        assert!(actual_escape.is_empty());
        assert!(actual_url.is_empty());
        assert!(actual_bad_cwd.is_err());
    }

    #[test]
    fn project_context_reads_nearest_package_scripts_within_git_root() {
        let root = temp_tree("project", &["repo/app/src/x.ts"]);
        fs::create_dir_all(root.join("repo").join(".git")).unwrap();
        fs::write(root.join("package.json"), r#"{"scripts":{"outside":"x"}}"#).unwrap();
        fs::write(root.join("repo").join("app").join("package.json"), r#"{"scripts":{"start:dev":"x","dev:web":"y"}}"#).unwrap();
        let in_app = root.join("repo").join("app").join("src").to_string_lossy().into_owned();
        let in_repo = root.join("repo").to_string_lossy().into_owned();

        let actual_app = project_context(in_app).unwrap();
        let actual_repo = project_context(in_repo).unwrap();

        fs::remove_dir_all(&root).unwrap();
        let mut scripts = actual_app.scripts.clone();
        scripts.sort();
        assert_eq!(scripts, vec!["dev:web".to_string(), "start:dev".to_string()]);
        assert!(actual_app.git_root.is_some_and(|git| git.ends_with("repo")));
        assert!(actual_repo.scripts.is_empty());
    }

    fn text_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("tm-text-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn arg(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn leftover_temps(dir: &Path) -> usize {
        fs::read_dir(dir)
            .unwrap()
            .filter(|entry| entry.as_ref().unwrap().file_name().to_string_lossy().ends_with(".tm-save.tmp"))
            .count()
    }

    #[test]
    fn read_text_accepts_txt_and_log_in_any_case_and_rejects_other_extensions() {
        let dir = text_dir("ext");
        for name in ["a.txt", "b.LOG", "c.md", "d.json"] {
            fs::write(dir.join(name), "hi").unwrap();
        }

        let actual: Vec<bool> = ["a.txt", "b.LOG", "c.md", "d.json"].iter().map(|name| read_text(arg(&dir.join(name))).is_ok()).collect();

        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual, vec![true, true, false, false]);
    }

    #[test]
    fn read_text_caps_size_at_two_mebibytes_and_rejects_invalid_utf8() {
        let dir = text_dir("cap");
        fs::write(dir.join("max.log"), vec![b'x'; MAX_TEXT_BYTES as usize]).unwrap();
        fs::write(dir.join("over.log"), vec![b'x'; MAX_TEXT_BYTES as usize + 1]).unwrap();
        fs::write(dir.join("bad.txt"), [0xff, 0xfe, 0x00]).unwrap();

        let actual_max = read_text(arg(&dir.join("max.log")));
        let actual_over = read_text(arg(&dir.join("over.log")));
        let actual_bad = read_text(arg(&dir.join("bad.txt")));

        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual_max.map(|text| text.len()), Ok(MAX_TEXT_BYTES as usize));
        assert!(actual_over.is_err());
        assert!(actual_bad.is_err());
    }

    #[test]
    fn write_text_replaces_an_existing_file_byte_exact_and_leaves_no_temp() {
        let dir = text_dir("write");
        let file = dir.join("notes.txt");
        fs::write(&file, "old\r\n").unwrap();

        let actual = write_text(arg(&file), "one\r\ntwo\r\n".to_string());

        let bytes = fs::read(&file).unwrap();
        let temps = leftover_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual, Ok(()));
        assert_eq!(bytes, b"one\r\ntwo\r\n");
        assert_eq!(temps, 0);
    }

    #[test]
    fn write_text_never_creates_files_and_rejects_relative_and_oversized_input() {
        let dir = text_dir("create");
        let missing = dir.join("missing.txt");
        fs::write(dir.join("small.txt"), "x").unwrap();

        let actual_missing = write_text(arg(&missing), "x".to_string());
        let actual_relative = write_text("small.txt".to_string(), "x".to_string());
        let actual_oversized = write_text(arg(&dir.join("small.txt")), "x".repeat(MAX_TEXT_BYTES as usize + 1));

        let created = missing.exists();
        let small = fs::read(dir.join("small.txt")).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(actual_missing.is_err());
        assert!(!created);
        assert!(actual_relative.is_err());
        assert!(actual_oversized.is_err());
        assert_eq!(small, b"x");
    }

    #[test]
    // Windows-only crate: clearing read-only here does not make the file world writable as it would on Unix.
    #[allow(clippy::permissions_set_readonly_false)]
    fn write_text_on_a_read_only_file_fails_keeps_the_bytes_and_leaves_no_temp() {
        let dir = text_dir("readonly");
        let file = dir.join("locked.txt");
        fs::write(&file, "keep").unwrap();
        let mut permissions = fs::metadata(&file).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&file, permissions.clone()).unwrap();

        let actual = write_text(arg(&file), "changed".to_string());

        let bytes = fs::read(&file).unwrap();
        let temps = leftover_temps(&dir);
        permissions.set_readonly(false);
        fs::set_permissions(&file, permissions).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(actual.is_err());
        assert_eq!(bytes, b"keep");
        assert_eq!(temps, 0);
    }

    #[test]
    fn replace_failure_keeps_the_temp_only_when_replacefile_moved_a_file() {
        let codes = [1176, 1177, 50, 5, 32];

        let actual: Vec<ReplaceFailure> = codes.iter().map(|&code| replace_failure(&io::Error::from_raw_os_error(code))).collect();

        assert_eq!(
            actual,
            vec![
                ReplaceFailure::OriginalGone,
                ReplaceFailure::OriginalRenamed,
                ReplaceFailure::NothingMoved,
                ReplaceFailure::NothingMoved,
                ReplaceFailure::NothingMoved
            ]
        );
    }

    #[test]
    fn write_text_keeps_the_hidden_attribute() {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        let dir = text_dir("hidden");
        let file = dir.join("secret.txt");
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .attributes(FILE_ATTRIBUTE_HIDDEN)
            .open(&file)
            .and_then(|mut handle| handle.write_all(b"old"))
            .unwrap();

        let actual = write_text(arg(&file), "new".to_string());

        let hidden = fs::metadata(&file).unwrap().file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0;
        let bytes = fs::read(&file).unwrap();
        let temps = leftover_temps(&dir);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual, Ok(()));
        assert!(hidden, "the saved file must stay hidden");
        assert_eq!(bytes, b"new");
        assert_eq!(temps, 0);
    }

    fn icacls(args: &[&OsStr]) -> String {
        let output = Command::new("icacls").args(args).output().unwrap();
        assert!(output.status.success(), "icacls failed: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    #[test]
    fn write_text_keeps_an_explicit_acl() {
        let dir = text_dir("acl");
        let file = dir.join("acl.log");
        fs::write(&file, "old").unwrap();
        let user = format!("{}:(F)", env::var("USERNAME").unwrap());
        let explicit = [file.as_os_str(), OsStr::new("/inheritance:r"), OsStr::new("/grant:r"), OsStr::new(&user)];
        icacls(&explicit);
        let before = icacls(&[file.as_os_str()]);

        let actual = write_text(arg(&file), "new".to_string());

        let after = icacls(&[file.as_os_str()]);
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual, Ok(()));
        assert!(!before.contains("(I)"), "setup must leave only explicit entries: {before}");
        assert_eq!(after, before);
    }

    #[test]
    fn write_text_refuses_to_reuse_a_pre_existing_temp_file() {
        let dir = text_dir("pretemp");
        let file = dir.join("a.log");
        let temp = dir.join("a.log.tm-save.tmp");
        fs::write(&file, "original").unwrap();
        fs::write(&temp, "someone else's").unwrap();

        let actual = write_text(arg(&file), "new".to_string());

        let kept_temp = fs::read(&temp).unwrap();
        let kept_file = fs::read(&file).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(actual.is_err());
        assert_eq!(kept_temp, b"someone else's");
        assert_eq!(kept_file, b"original");
    }

    fn distros() -> Vec<String> {
        vec!["Ubuntu".to_string()]
    }

    #[test]
    fn wsl_unc_accepts_only_the_wsl_localhost_share_of_a_known_distro() {
        let accepted = [
            (r"\\wsl.localhost\Ubuntu\home\me\a.md", ("Ubuntu", r"home\me\a.md")),
            ("//WSL.LOCALHOST/ubuntu/tmp/x.txt", ("Ubuntu", r"tmp\x.txt")),
            (r"\\wsl.localhost\Ubuntu\", ("Ubuntu", "")),
            (r"\\wsl.localhost\Ubuntu", ("Ubuntu", "")),
        ];

        for (input, (distro, inner)) in accepted {
            assert_eq!(wsl_unc(input, &distros()), Some((distro.to_string(), inner.to_string())), "{input}");
        }
    }

    #[test]
    fn wsl_unc_rejects_other_hosts_unknown_distros_and_dot_segments() {
        let rejected = [
            r"\\wsl$\Ubuntu\home",
            r"\\?\UNC\wsl.localhost\Ubuntu\home",
            r"\\.\wsl.localhost\Ubuntu\home",
            r"\\wsl.localhost@SSL\Ubuntu\home",
            r"\\wsl.localhost.\Ubuntu\home",
            r"\\server\share\x",
            r"\\wsl.localhost\Debian\home",
            r"\\wsl.localhost\\home",
            r"\\wsl.localhost\Ubuntu\\x",
            r"\\wsl.localhost\Ubuntu\..\Other",
            r"\\wsl.localhost\Ubuntu\home\..\..\x",
            r"\\wsl.localhost\Ubuntu\home\.. \x",
            r"\\wsl.localhost\Ubuntu\home\. \x",
            r"\\wsl.localhost\Ubuntu\home\...\x",
            r"\\wsl.localhost\Ubuntu.\home",
            r"C:\Users\me",
            "/home/me",
        ];

        for input in rejected {
            assert_eq!(wsl_unc(input, &distros()), None, "{input} must be rejected");
        }
    }

    #[test]
    fn git_bash_and_drive_paths_never_reach_the_wsl_gate() {
        for input in ["/c/Users/me", r"C:\Users\me", "relative/dir", "~/notes"] {
            assert!(!has_wsl_prefix(input), "{input}");
            assert_eq!(installed_wsl_unc(input), None, "{input}");
        }
    }

    fn installed_ubuntu() -> bool {
        pty::installed_distros().iter().any(|name| name == "Ubuntu")
    }

    #[test]
    fn normalize_maps_linux_paths_into_the_cwd_distro_and_never_above_its_root() {
        if !installed_ubuntu() {
            eprintln!("skipped: no Ubuntu WSL distro on this machine");
            return;
        }
        let cwd = Some(r"\\wsl.localhost\Ubuntu\home\me");

        assert_eq!(normalize("/tmp/a.md", cwd), Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\tmp\a.md")));
        assert_eq!(normalize("src/a.ts", cwd), Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\me\src\a.ts")));
        assert_eq!(normalize("../../etc/hosts", cwd), Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\etc\hosts")));
        assert_eq!(normalize("../../../x", cwd), None);
        assert_eq!(normalize(r"\\wsl.localhost\Debian\x", cwd), None);
        assert_eq!(normalize("/c/Users/me/a.md", None), Some(PathBuf::from(r"C:\Users\me\a.md")));
    }

    #[test]
    fn write_text_round_trips_a_temp_file_inside_wsl_tmp() {
        if !installed_ubuntu() {
            eprintln!("skipped: no Ubuntu WSL distro on this machine");
            return;
        }
        // Authorised by the user (2026-10-01): one temp file in Ubuntu /tmp, created and deleted here.
        let name = format!("tm-test-{}.txt", std::process::id());
        let linux = format!("/tmp/{name}");
        let file = PathBuf::from(format!(r"\\wsl.localhost\Ubuntu\tmp\{name}"));
        // Created inside the distro, so it is owned by the Linux user like a real file of theirs.
        wsl_in_ubuntu(&["sh", "-c", &format!("printf 'old\\n' > {linux} && chmod 600 {linux}")]);

        let actual_write = write_text(arg(&file), "new\n".to_string());
        let actual_read = read_text(arg(&file));

        let actual_mode = wsl_in_ubuntu(&["stat", "-c", "%a", &linux]);
        let temps = fs::read_dir(r"\\wsl.localhost\Ubuntu\tmp")
            .unwrap()
            .filter(|entry| entry.as_ref().unwrap().file_name().to_string_lossy().starts_with(&format!("tm-test-{}", std::process::id())))
            .count();
        fs::remove_file(&file).unwrap();
        assert_eq!(actual_write, Ok(()));
        assert_eq!(actual_read, Ok("new\n".to_string()));
        assert_eq!(actual_mode, "600", "saving must keep the Linux mode bits");
        assert_eq!(temps, 1, "only the test file itself, no .tm-save.tmp left");
    }

    fn wsl_in_ubuntu(args: &[&str]) -> String {
        let output = Command::new(r"C:\Windows\System32\wsl.exe")
            .args(["-d", "Ubuntu", "-e"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "wsl {args:?} failed: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }
}
