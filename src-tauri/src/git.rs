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

/// The output of git with `args` in `dir`; `None` when it fails or is missing. Runs no program the repository names
/// (external diffs, file monitors) and takes no lock from a git the user runs.
fn git(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut command = Command::new("git");
    command
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false"])
        .args(args)
        .current_dir(dir)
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
    let stat = git(&root, &["diff", "--no-ext-diff", "--no-textconv", "--shortstat", "HEAD"])?;
    let mut changes = parse_shortstat(&String::from_utf8_lossy(&stat));
    let new = new_paths(&root);
    changes.files += new.len() as u32;
    changes.added += new.iter().take(MAX_NEW_TEXTS).filter_map(|path| text_of(&root.join(path))).map(|text| text.lines().count() as u32).sum::<u32>();
    Some(changes)
}

/// What the repository of the folder `cwd` changed, as a patch and the files git does not track yet.
#[tauri::command(async)]
pub fn git_diff(cwd: String) -> Option<Diff> {
    let root = repository(&cwd)?;
    let args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", "HEAD"];
    let (patch, truncated) = cut_patch(String::from_utf8_lossy(&git(&root, &args)?).into_owned(), MAX_PATCH_BYTES);
    let new_files = new_paths(&root)
        .into_iter()
        .enumerate()
        .map(|(at, path)| NewFile { text: if at < MAX_NEW_TEXTS { text_of(&root.join(&path)) } else { None }, path })
        .collect();
    Some(Diff { root: root.to_string_lossy().into_owned(), patch, truncated, new_files })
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
    fn cut_patch_ends_before_a_file_that_does_not_fit() {
        let patch = "diff --git a/x b/x\n+one\ndiff --git a/y b/y\n+two\n";
        assert_eq!(cut_patch(patch.to_string(), 100), (patch.to_string(), false));
        assert_eq!(cut_patch(patch.to_string(), 40), ("diff --git a/x b/x\n+one\n".to_string(), true));
        assert_eq!(cut_patch("diff --git a/x b/x\n+ñññ\n".to_string(), 22), (String::new(), true));
    }

    #[test]
    fn git_diff_tells_changed_and_new_files_from_a_folder_inside_the_repository() {
        let root = std::env::temp_dir().join(format!("tm-git-test-{}", std::process::id()));
        fs::create_dir_all(root.join("in")).unwrap();
        fs::write(root.join("a.txt"), "one\n").unwrap();
        let run = |args: &[&str]| assert!(git(&root, args).is_some(), "{args:?}");
        run(&["init", "-q"]);
        run(&["add", "."]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "x"]);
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
}
