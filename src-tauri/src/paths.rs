use std::collections::VecDeque;
use std::env;
use std::ffi::OsStr;
use std::fs::{self, DirEntry, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use serde::Serialize;

use crate::platform::{self, host_dir, normalize};
use crate::{applog, persist};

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
/// Bash builtins always offered as commands.
const SHELL_BUILTINS: [&str; 14] = [
    "cd", "echo", "export", "source", "alias", "unset", "exit", "pwd", "type", "history", "set", "read", "printf",
    "test",
];
/// Command names computed by the first `path_commands` call of the app run.
static PATH_COMMANDS: OnceLock<Vec<String>> = OnceLock::new();

/// Logs `message` as an error of the area `paths` and gives it back.
pub(crate) fn logged(message: String) -> String {
    applog::report("ERROR", "paths", &message);
    message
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

/// Replaces the existing `.txt`/`.log` file at the absolute `path` with `text`, keeping the permissions of the file (see
/// `platform::save_text`); text larger than `MAX_TEXT_BYTES` is an error.
#[tauri::command(async)]
pub fn write_text(path: String, text: String) -> Result<(), String> {
    let abs = text_path(&path)?;
    if text.len() as u64 > MAX_TEXT_BYTES {
        return Err(logged(format!("text for {} exceeds {MAX_TEXT_BYTES} bytes", abs.display())));
    }
    platform::save_text(&abs, &text)
}

/// Overwrites the existing file `abs` with `text` in place: how a Linux file, opened from Linux or through the WSL
/// share, keeps its mode bits and owner, which a rename resets. The cost is that a crash mid-write can leave the
/// file truncated.
pub(crate) fn write_in_place(abs: &Path, text: &str) -> Result<(), String> {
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

/// VS Code's launcher, found on PATH.
fn editor() -> Result<Command, String> {
    find_on_path(platform::EDITOR, env::var_os("PATH").as_deref())
        .map(Command::new)
        .ok_or_else(|| logged(format!("VS Code ({}) not found on PATH", platform::EDITOR)))
}

/// Opens the file at the absolute `path` in VS Code at `line`:`col`.
#[tauri::command(async)]
pub fn open_in_editor(path: String, line: u32, col: u32) -> Result<(), String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid editor path {path:?}")))?;
    if !abs.is_file() {
        return Err(logged(format!("{} is not a file", abs.display())));
    }
    let mut command = editor()?;
    command.arg("-g").arg(format!("{}:{line}:{col}", abs.display()));
    platform::spawn_detached(&mut command).map_err(|e| logged(format!("starting VS Code failed: {e}")))
}

/// Opens the existing folder at the absolute `path` as a VS Code workspace, like `code .` run there; VS Code outlives
/// the app.
#[tauri::command(async)]
pub fn open_folder_in_editor(path: String) -> Result<(), String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid folder path {path:?}")))?;
    if !abs.is_dir() {
        return Err(logged(format!("{} is not a folder", abs.display())));
    }
    let mut command = editor()?;
    command.arg(&abs);
    platform::spawn_detached(&mut command).map_err(|e| logged(format!("starting VS Code failed: {e}")))
}

/// Opens the existing folder at the absolute `path` in the system's file manager, which outlives the app.
#[tauri::command(async)]
pub fn open_folder(path: String) -> Result<(), String> {
    let abs = normalize(&path, None).ok_or_else(|| logged(format!("invalid folder path {path:?}")))?;
    if !abs.is_dir() {
        return Err(logged(format!("{} is not a folder", abs.display())));
    }
    platform::spawn_detached(&mut platform::folder_opener(&abs)).map_err(|e| logged(format!("opening the folder failed: {e}")))
}

/// Opens an `http`/`https` `url` in the default browser, which outlives the app.
#[tauri::command(async)]
pub fn open_url(url: String) -> Result<(), String> {
    if !is_safe_web_url(&url) {
        return Err(logged("refusing to open a non-web url".to_string()));
    }
    platform::spawn_detached(&mut platform::url_opener(&url)).map_err(|e| logged(format!("opening the url failed: {e}")))
}

/// Whether `url` is an `http`/`https` URL that holds no `"`, whitespace or control character, so the opener and the
/// browser's command line cannot split it into extra arguments.
fn is_safe_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://"))
        && !url.chars().any(|c| c == '"' || c.is_whitespace() || c.is_control())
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
/// a `cwd` that does not map to a safe directory of this system is an error.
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
    if host_dir(&cwd).is_none() {
        return Err(INVALID_PATH.to_string());
    }
    if !persist::is_safe_cwd(&dir) || !is_relative_dir(&dir) {
        return Ok(Vec::new());
    }
    let Some(target) = platform::join_dir(&cwd, &dir) else {
        return Ok(Vec::new());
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

/// Lists the command names found in `dirs` plus `SHELL_BUILTINS`, sorted and deduplicated.
/// Each directory is paired with whether its extensionless files count as commands (see `platform::command_name`).
/// Unreadable directories are skipped.
pub(crate) fn command_names(dirs: &[(PathBuf, bool)]) -> Vec<String> {
    let mut names: Vec<String> = SHELL_BUILTINS.iter().map(|name| name.to_string()).collect();
    for (dir, extensionless) in dirs {
        match fs::read_dir(dir) {
            Ok(entries) => names.extend(
                entries
                    .flatten()
                    .filter_map(|entry| platform::command_name(&entry.path(), *extensionless)),
            ),
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => applog::report("ERROR", "paths", &format!("listing {} failed: {e}", dir.display())),
        }
    }
    names.sort();
    names.dedup();
    names
}

/// Returns the command names offered as suggestions (see `command_names`) for the folders of
/// `platform::command_dirs`; computed once per app run.
#[tauri::command(async)]
pub fn path_commands() -> Result<Vec<String>, String> {
    Ok(PATH_COMMANDS.get_or_init(|| command_names(&platform::command_dirs())).clone())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::ffi::OsString;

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
    fn is_relative_dir_allows_only_leading_parent_components() {
        for input in ["", "src", "src/app", "../", "../../docs", "./src"] {
            assert!(is_relative_dir(input), "{input} must be accepted");
        }
        for input in ["src/../..", "/c/x"] {
            assert!(!is_relative_dir(input), "{input} must be rejected");
        }
        // On Linux a backslash is an ordinary character of a name.
        for input in [r"C:\x", r"\x"] {
            assert_eq!(is_relative_dir(input), !cfg!(windows), "{input}");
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

    /// A new folder for the text files of the test `name`.
    pub(crate) fn text_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("tm-text-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// `path` as the web view passes it to a command.
    pub(crate) fn arg(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    /// How many temporary files of a save are left in `dir`.
    pub(crate) fn leftover_temps(dir: &Path) -> usize {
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
    // On Linux, clearing read-only makes the file writable by everyone, for the moment until it is deleted.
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

}
