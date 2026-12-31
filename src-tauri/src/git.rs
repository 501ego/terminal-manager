//! What the working tree of a repository has changed, for the status bar.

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

/// The changes in the repository of the folder `cwd`; `None` when git cannot tell (no commit yet, git missing). Runs
/// no program the repository names (external diffs, file monitors) and takes no lock from a git the user runs.
#[tauri::command(async)]
pub fn git_changes(cwd: String) -> Option<Changes> {
    let dir = normalize(&cwd, None).filter(|dir| dir.is_dir())?;
    let mut command = Command::new("git");
    command
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "--shortstat", "HEAD"])
        .current_dir(dir)
        .env("LC_ALL", "C");
    let output = platform::hide_console(&mut command).output().ok()?;
    output.status.success().then(|| parse_shortstat(&String::from_utf8_lossy(&output.stdout)))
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
}
