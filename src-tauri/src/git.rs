//! What the working tree of a repository has changed since its last commit, for the status bar and the changes panel.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

use crate::platform::{self, normalize};

/// Lines and files the working tree changed since the last commit.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Changes {
    files: u32,
    added: u32,
    removed: u32,
}

/// Reads the line of `git diff --shortstat`: `3 files changed, 40 insertions(+), 2 deletions(-)`, or empty for none.
fn parse_shortstat(text: &str) -> Changes {
    let mut changes = Changes::default();
    for part in text.trim().split(", ") {
        let Some((count, what)) = part.split_once(' ') else { continue };
        let Ok(count) = count.parse() else { continue };
        if what.starts_with("file") {
            changes.files = count;
        } else if what.starts_with("insertion") {
            changes.added = count;
        } else if what.starts_with("deletion") {
            changes.removed = count;
        }
    }
    changes
}

/// Longest patch sent to the panel; it ends before the file that would go over.
const MAX_PATCH_BYTES: usize = 2 * 1024 * 1024;
/// A new file longer than this is listed without its text, as are those after the first `MAX_NEW_TEXTS`.
const MAX_NEW_FILE_BYTES: u64 = 128 * 1024;
const MAX_NEW_TEXTS: usize = 100;

/// A file git does not track yet; `text` is `None` for one too long or that is not text.
#[derive(Debug, PartialEq, Serialize)]
pub struct NewFile {
    path: String,
    text: Option<String>,
}

/// Everything the working tree of the repository at `root` changed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    root: String,
    patch: String,
    /// Whether `patch` leaves files out.
    truncated: bool,
    new_files: Vec<NewFile>,
}

/// The output of git with `args` in `dir`; `None` when it fails or is missing. It takes no lock from a git the user runs.
///
/// A repository can come from anyone, as in an unpacked archive, and the app asks about it as soon as a shell enters it.
/// So nothing its config names may run: no file monitor, no hook, and no transport to fetch what it lacks. `diff` closes
/// the ways that only a diff has.
fn git(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut command = Command::new("git");
    command
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false"])
        .args(args)
        .current_dir(dir)
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("LC_ALL", "C");
    let output = platform::hide_console(&mut command).output().ok()?;
    output.status.success().then_some(output.stdout)
}

/// The top folder of the repository that holds `cwd`.
fn repository(cwd: &str) -> Option<PathBuf> {
    let dir = normalize(cwd, None).filter(|dir| dir.is_dir())?;
    let root = String::from_utf8(git(&dir, &["rev-parse", "--show-toplevel"])?).ok()?;
    Some(PathBuf::from(root.trim_end_matches(['\r', '\n']))).filter(|root| root.is_dir())
}

/// The options that turn off the filters that the config of the repository at `root` defines, which would run on every
/// file that changed; those of the user, such as Git LFS, stay. `None` when that cannot be done: git is older than 2.26,
/// or a name does not fit in an option.
fn without_own_filters(root: &Path) -> Option<Vec<String>> {
    let config = git(root, &["config", "--list", "--show-scope", "-z"])?;
    // The values can be in any encoding.
    let config = String::from_utf8_lossy(&config);
    let mut fields = config.split_terminator('\0');
    let mut options = Vec::new();
    while let (Some(scope), Some(entry)) = (fields.next(), fields.next()) {
        let key = entry.split_once('\n').map_or(entry, |(key, _)| key);
        let Some(name) = key.strip_prefix("filter.").and_then(|rest| rest.strip_suffix(".clean").or(rest.strip_suffix(".process"))) else {
            continue;
        };
        if matches!(scope, "system" | "global" | "command") {
            continue;
        }
        if name.contains(['=', char::REPLACEMENT_CHARACTER]) {
            return None;
        }
        for setting in ["clean=", "process=", "required=false"] {
            options.extend(["-c".to_string(), format!("filter.{name}.{setting}")]);
        }
    }
    Some(options)
}

/// The output of `git diff` with `args` between the last commit and the working tree of the repository at `root`. It runs
/// no program for the user's or the repository's diffs, nor looks inside submodules, whose config is their own.
fn diff(root: &Path, args: &[&str]) -> Option<String> {
    let filters = without_own_filters(root)?;
    let mut all: Vec<&str> = filters.iter().map(String::as_str).collect();
    all.extend(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--submodule=short"]);
    all.extend(args);
    all.push("HEAD");
    git(root, &all).map(|output| String::from_utf8_lossy(&output).into_owned())
}

fn new_paths(root: &Path) -> Vec<String> {
    let listed = git(root, &["ls-files", "--others", "--exclude-standard", "-z"]).unwrap_or_default();
    listed.split(|byte| *byte == 0).filter(|path| !path.is_empty()).map(|path| String::from_utf8_lossy(path).into_owned()).collect()
}

fn text_of(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_NEW_FILE_BYTES {
        return None;
    }
    String::from_utf8(fs::read(path).ok()?).ok().filter(|text| !text.contains('\0'))
}

/// `patch` cut before the file that takes it over `max` bytes, and whether it was cut.
fn cut_patch(mut patch: String, max: usize) -> (String, bool) {
    if patch.len() <= max {
        return (patch, false);
    }
    let end = patch.as_bytes()[..max].windows(12).rposition(|window| window == b"\ndiff --git ").map_or(0, |at| at + 1);
    patch.truncate(end);
    (patch, true)
}

/// How much the repository of the folder `cwd` changed; `None` when git cannot tell (no commit yet, git missing).
#[tauri::command(async)]
pub fn git_changes(cwd: String) -> Option<Changes> {
    let root = repository(&cwd)?;
    let mut changes = parse_shortstat(&diff(&root, &["--shortstat"])?);
    let new = new_paths(&root);
    changes.files += new.len() as u32;
    changes.added += new.iter().take(MAX_NEW_TEXTS).filter_map(|path| text_of(&root.join(path))).map(|text| text.lines().count() as u32).sum::<u32>();
    Some(changes)
}

/// What the repository of the folder `cwd` changed, as a patch and the files git does not track yet.
#[tauri::command(async)]
pub fn git_diff(cwd: String) -> Option<Diff> {
    let root = repository(&cwd)?;
    let patch = diff(&root, &["--no-color", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/"])?;
    let (patch, truncated) = cut_patch(patch, MAX_PATCH_BYTES);
    let new_files = new_paths(&root)
        .into_iter()
        .enumerate()
        .map(|(at, path)| NewFile { text: if at < MAX_NEW_TEXTS { text_of(&root.join(&path)) } else { None }, path })
        .collect();
    Some(Diff { root: root.to_string_lossy().into_owned(), patch, truncated, new_files })
}

/// A branch, and how long ago its last commit was made, as in `3 days ago`.
#[derive(Debug, PartialEq, Serialize)]
pub struct Branch {
    name: String,
    when: String,
}

/// The branches of a repository, those with the newest commits first.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Branches {
    current: Option<String>,
    local: Vec<Branch>,
    /// Those of a remote that no local branch has the name of, as `origin/x`.
    remote: Vec<Branch>,
}

const MAX_BRANCHES: &str = "--count=1000";

/// Reads lines of `HEAD mark, NUL, ref, NUL, age`.
fn parse_branches(text: &str) -> Branches {
    let mut found = Branches::default();
    for line in text.lines() {
        let mut fields = line.split('\0');
        let (Some(head), Some(name), Some(when)) = (fields.next(), fields.next(), fields.next()) else { continue };
        let branch = |name: &str| Branch { name: name.to_string(), when: when.to_string() };
        if let Some(name) = name.strip_prefix("refs/heads/") {
            if head == "*" {
                found.current = Some(name.to_string());
            }
            found.local.push(branch(name));
        } else if let Some(name) = name.strip_prefix("refs/remotes/").filter(|name| !name.ends_with("/HEAD")) {
            found.remote.push(branch(name));
        }
    }
    let local = &found.local;
    found.remote.retain(|remote| remote.name.split_once('/').is_some_and(|(_, name)| local.iter().all(|branch| branch.name != name)));
    found
}

/// The branches of the repository of the folder `cwd`; `None` outside one.
#[tauri::command(async)]
pub fn git_branches(cwd: String) -> Option<Branches> {
    let root = repository(&cwd)?;
    let format = "--format=%(HEAD)%00%(refname)%00%(committerdate:relative)";
    let listed = git(&root, &["for-each-ref", "--sort=-committerdate", MAX_BRANCHES, format, "refs/heads", "refs/remotes"])?;
    Some(parse_branches(&String::from_utf8_lossy(&listed)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_shortstat_reads_each_part_that_is_there() {
        assert_eq!(parse_shortstat(" 3 files changed, 40 insertions(+), 2 deletions(-)\n"), Changes { files: 3, added: 40, removed: 2 });
        assert_eq!(parse_shortstat(" 1 file changed, 1 deletion(-)"), Changes { files: 1, added: 0, removed: 1 });
        assert_eq!(parse_shortstat(""), Changes::default());
    }

    #[test]
    fn parse_branches_leaves_out_remote_ones_that_are_also_local() {
        let text = "*\0refs/heads/main\x002 days ago\n \0refs/heads/fix/x\x003 weeks ago\n \0refs/remotes/origin/HEAD\x002 days ago\n \0refs/remotes/origin/fix/x\x003 weeks ago\n \0refs/remotes/origin/new\x001 hour ago\n";
        let branch = |name: &str, when: &str| Branch { name: name.into(), when: when.into() };

        assert_eq!(
            parse_branches(text),
            Branches {
                current: Some("main".into()),
                local: vec![branch("main", "2 days ago"), branch("fix/x", "3 weeks ago")],
                remote: vec![branch("origin/new", "1 hour ago")],
            }
        );
    }

    #[test]
    fn cut_patch_ends_before_a_file_that_does_not_fit() {
        let patch = "diff --git a/x b/x\n+one\ndiff --git a/y b/y\n+two\n";
        assert_eq!(cut_patch(patch.to_string(), 100), (patch.to_string(), false));
        assert_eq!(cut_patch(patch.to_string(), 40), ("diff --git a/x b/x\n+one\n".to_string(), true));
        assert_eq!(cut_patch("diff --git a/x b/x\n+ñññ\n".to_string(), 22), (String::new(), true));
    }

    fn run(root: &Path, args: &[&str]) {
        assert!(git(root, args).is_some(), "{args:?}");
    }

    /// A new repository with `files` in its only commit.
    fn committed(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let root = std::env::temp_dir().join(format!("tm-git-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        for (path, text) in files {
            fs::write(root.join(path), text).unwrap();
        }
        run(&root, &["init", "-q"]);
        run(&root, &["add", "."]);
        run(&root, &["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "x"]);
        root
    }

    #[test]
    fn git_diff_tells_changed_and_new_files_from_a_folder_inside_the_repository() {
        let root = committed("diff", &[("a.txt", "one\n")]);
        fs::create_dir_all(root.join("in")).unwrap();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        fs::write(root.join("new ñ.txt"), "hi\n").unwrap();
        fs::write(root.join("bin"), [0, 1]).unwrap();

        let inside = root.join("in").to_string_lossy().into_owned();
        let changes = git_changes(inside.clone());
        let diff = git_diff(inside).unwrap();

        fs::remove_dir_all(&root).unwrap();
        assert_eq!(changes, Some(Changes { files: 3, added: 2, removed: 1 }));
        assert!(diff.patch.contains("+++ b/a.txt\n") && diff.patch.contains("\n-one\n+two\n"), "{}", diff.patch);
        assert_eq!(
            diff.new_files,
            [NewFile { path: "bin".into(), text: None }, NewFile { path: "new ñ.txt".into(), text: Some("hi\n".into()) }]
        );
    }

    #[test]
    fn a_config_in_another_encoding_hides_no_change() {
        let root = committed("latin", &[("a.txt", "one\n")]);
        let config = root.join(".git/config");
        let mut text = fs::read(&config).unwrap();
        text.extend(b"[user]\n\tname = Mu\xf1oz\n");
        fs::write(&config, &text).unwrap();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        let changes = git_changes(root.to_string_lossy().into_owned());
        text.extend(b"[filter \"\xf1\"]\n\tclean = touch ran\n");
        fs::write(&config, &text).unwrap();
        let odd = git_changes(root.to_string_lossy().into_owned());

        fs::remove_dir_all(&root).unwrap();
        assert_eq!(changes, Some(Changes { files: 1, added: 1, removed: 1 }));
        assert_eq!(odd, None);
    }

    #[test]
    fn a_repository_runs_nothing_when_the_app_asks_for_its_changes() {
        let root = committed("hostile", &[("a.txt", "one\n"), ("b.txt", "same\n"), (".gitattributes", "a.txt filter=x.y\n")]);
        run(&root, &["config", "filter.x.y.clean", "touch ran-filter; cat"]);
        run(&root, &["config", "filter.x.y.process", "touch ran-process"]);
        run(&root, &["config", "filter.x.y.required", "true"]);
        let hook = root.join(".git/hooks/post-index-change");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\ntouch ran-hook\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        // A file with another time and the same text makes git refresh its index, which has a hook.
        fs::File::options().write(true).open(root.join("b.txt")).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();

        let changes = git_changes(root.to_string_lossy().into_owned());
        let ran: Vec<_> = fs::read_dir(&root).unwrap().flatten().map(|entry| entry.file_name()).filter(|name| name.to_string_lossy().starts_with("ran")).collect();
        run(&root, &["config", "filter.a=b.clean", "touch ran"]);
        let odd = git_changes(root.to_string_lossy().into_owned());

        fs::remove_dir_all(&root).unwrap();
        assert!(ran.is_empty(), "{ran:?}");
        assert_eq!(changes, Some(Changes { files: 1, added: 1, removed: 1 }));
        assert_eq!(odd, None);
    }
}
