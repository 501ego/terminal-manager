//! Claude Code profiles: the config folders a user keeps sessions in, and how to start Claude with each. A user can have
//! several, such as `~/.claude-work`, by starting Claude with `CLAUDE_CONFIG_DIR` set (often in a shell alias).

use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::persist;

const CONFIG_VAR: &str = "CLAUDE_CONFIG_DIR";
/// Characters that `cmd` could take as its own in a folder typed outside quotes.
const CMD_SPECIAL: [char; 9] = ['"', '%', '^', '&', '|', '<', '>', '!', '\''];

/// How a shell starts Claude with a profile.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Launch {
    /// `claude` alone uses it.
    Plain,
    /// `CLAUDE_CONFIG_DIR` must be unset: `~/.claude`, when the app runs with that variable.
    Unset,
    /// `CLAUDE_CONFIG_DIR` must name it.
    Set,
}

/// A Claude Code config folder.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Profile {
    dir: PathBuf,
    launch: Launch,
}

/// The profiles of the user, the one that `claude` alone uses first.
pub(crate) fn all() -> Vec<Profile> {
    let configured = env::var_os(CONFIG_VAR).map(PathBuf::from).filter(|dir| dir.is_absolute());
    env::home_dir().map(|home| find(&home, configured.as_deref())).unwrap_or_default()
}

/// The folder `configured` in `CLAUDE_CONFIG_DIR`, `~/.claude`, and every other hidden folder in `home` that Claude Code has
/// used as config folder: it keeps there its `projects` and, except for `~/.claude`, its `.claude.json`. One that is not
/// hidden may be a cloned repository or an unpacked archive that only looks like it, whose settings could run any command.
fn find(home: &Path, configured: Option<&Path>) -> Vec<Profile> {
    let standard = home.join(".claude");
    let mut candidates = Vec::new();
    if let Some(dir) = configured {
        candidates.push(Profile { dir: dir.to_path_buf(), launch: Launch::Plain });
    }
    let launch = if configured.is_some() { Launch::Unset } else { Launch::Plain };
    candidates.push(Profile { dir: standard, launch });
    let mut others: Vec<PathBuf> = fs::read_dir(home)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_name().as_encoded_bytes().starts_with(b"."))
        .map(|entry| entry.path())
        .filter(|dir| dir.join(".claude.json").is_file() && dir.join("projects").is_dir())
        .collect();
    others.sort();
    candidates.extend(others.into_iter().map(|dir| Profile { dir, launch: Launch::Set }));

    let mut seen = Vec::new();
    candidates.retain(|profile| match fs::canonicalize(&profile.dir) {
        Ok(real) if real.is_dir() && !seen.contains(&real) => {
            seen.push(real);
            true
        }
        _ => false,
    });
    candidates
}

/// The one of `profiles` that has the transcript of `session`, the latest one when several do.
pub(crate) fn owner<'a>(profiles: &'a [Profile], session: &str) -> Option<&'a Profile> {
    let file = format!("{session}.jsonl");
    profiles
        .iter()
        .filter_map(|profile| Some((profile.transcript_time(&file)?, profile)))
        .max_by_key(|found| found.0)
        .map(|found| found.1)
}

/// The line that runs `claude <args>` in a shell of the app profile `shell`, with the Claude profile that has `session`;
/// with that of `claude` alone when there is none. The leading space absorbs the intermittent lost first character
/// (open bug), and bash ignores it otherwise.
pub(crate) fn command_line(shell: &str, session: Option<&str>, args: &str) -> Result<String, String> {
    // The profiles found are those of this system, not of a WSL distribution.
    let profiles = if shell.starts_with("wsl:") { Vec::new() } else { all() };
    match session.and_then(|id| owner(&profiles, id)) {
        Some(profile) => profile.command_line(shell, args),
        None => Ok(format!(" claude {args}\r")),
    }
}

impl Profile {
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    /// Where Claude Code keeps the transcripts of this profile.
    pub(crate) fn projects(&self) -> PathBuf {
        self.dir.join("projects")
    }

    /// The name that tells this profile from the one of `claude` alone, which has none.
    pub(crate) fn label(&self) -> Option<String> {
        (self.launch != Launch::Plain).then(|| self.dir.file_name().unwrap_or(OsStr::new("?")).to_string_lossy().into_owned())
    }

    fn transcript_time(&self, file: &str) -> Option<SystemTime> {
        fs::read_dir(self.projects())
            .ok()?
            .flatten()
            .filter_map(|entry| fs::metadata(entry.path().join(file)).ok()?.modified().ok())
            .max()
    }

    fn command_line(&self, shell: &str, args: &str) -> Result<String, String> {
        if self.launch == Launch::Plain {
            return Ok(format!(" claude {args}\r"));
        }
        let dir = self.dir.to_str().filter(|dir| persist::is_safe_cwd(dir)).ok_or("the folder of the Claude profile has odd characters")?;
        let value = if self.launch == Launch::Set { dir } else { "" };
        if shell == "cmd" {
            if value.contains(CMD_SPECIAL) {
                return Err(format!("cmd cannot take the Claude profile folder {value}"));
            }
            // In a cmd of its own, so the variable does not stay in the shell of the tab.
            return Ok(format!(" cmd /c \"set \"{CONFIG_VAR}={value}\"&& claude {args}\"\r"));
        }
        Ok(match self.launch {
            Launch::Set => format!(" {CONFIG_VAR}='{}' claude {args}\r", value.replace('\'', r"'\''")),
            _ => format!(" env -u {CONFIG_VAR} claude {args}\r"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    const SESSION: &str = "a2cf1871-b364-4162-b2fb-fb2b2551ac2f";

    fn home(name: &str) -> PathBuf {
        let home = env::temp_dir().join(format!("tm-profiles-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(home.join(".claude")).expect("create the home");
        home
    }

    fn add_profile(dir: &Path) {
        fs::create_dir_all(dir.join("projects/-work")).expect("create a profile");
        fs::write(dir.join(".claude.json"), "{}").expect("write its config");
    }

    #[test]
    fn find_tells_profiles_by_what_they_hold_and_leaves_out_folders_in_sight() {
        let home = home("find");
        for name in [".claude-work", ".clientes", ".perfil de ana", "cloned-repo"] {
            add_profile(&home.join(name));
        }
        fs::create_dir_all(home.join(".claude-tool")).expect("create the folder of another tool");
        fs::create_dir_all(home.join("code/projects")).expect("create a folder with projects");

        let found = |configured: Option<&Path>| {
            find(&home, configured).into_iter().map(|p| (p.dir.file_name().unwrap().to_str().unwrap().to_string(), p.launch)).collect::<Vec<_>>()
        };
        let plain = found(None);
        let configured = found(Some(&home.join("cloned-repo")));

        let _ = fs::remove_dir_all(&home);
        let named = |list: &[(&str, Launch)]| list.iter().map(|(name, launch)| (name.to_string(), *launch)).collect::<Vec<_>>();
        assert_eq!(
            plain,
            named(&[(".claude", Launch::Plain), (".claude-work", Launch::Set), (".clientes", Launch::Set), (".perfil de ana", Launch::Set)])
        );
        assert_eq!(
            configured,
            named(&[
                ("cloned-repo", Launch::Plain),
                (".claude", Launch::Unset),
                (".claude-work", Launch::Set),
                (".clientes", Launch::Set),
                (".perfil de ana", Launch::Set)
            ])
        );
    }

    #[test]
    fn owner_is_the_profile_with_the_transcript() {
        let home = home("owner");
        add_profile(&home.join(".otro"));
        fs::write(home.join(".otro/projects/-work").join(format!("{SESSION}.jsonl")), "{}").expect("write a transcript");
        let profiles = find(&home, None);

        let actual = owner(&profiles, SESSION).and_then(Profile::label);
        let missing = owner(&profiles, "00000000-0000-0000-0000-000000000000").cloned();

        let _ = fs::remove_dir_all(&home);
        assert_eq!(actual.as_deref(), Some(".otro"));
        assert_eq!(missing, None);
    }

    /// Runs `line` in the shell with a `claude` that prints its config folder and arguments.
    fn run(shell: &str, home: &Path, line: &str) -> String {
        let bin = home.join("bin");
        fs::create_dir_all(&bin).expect("create the bin folder");
        let path = env::join_paths(std::iter::once(bin.clone()).chain(env::split_paths(&env::var_os("PATH").unwrap()))).unwrap();
        let line = line.trim_end_matches('\r');
        let mut command = if shell == "cmd" {
            fs::write(bin.join("claude.cmd"), "@echo [%CLAUDE_CONFIG_DIR%] %*\r\n").expect("write claude.cmd");
            cmd_running(&bin, line)
        } else {
            let claude = bin.join("claude");
            fs::write(&claude, "#!/bin/sh\nprintf '[%s] %s\\n' \"${CLAUDE_CONFIG_DIR-unset}\" \"$*\"\n").expect("write claude");
            let mut bash = Command::new(crate::platform::BASH);
            bash.args(["--norc", "--noprofile", "-c", line]);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).expect("make it executable");
            }
            bash
        };
        let output = command.env("PATH", path).env(CONFIG_VAR, "inherited").output().expect("run the shell");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// A cmd that reads `line` from a file, as it reads a typed line.
    fn cmd_running(bin: &Path, line: &str) -> Command {
        let script = bin.join("typed.cmd");
        fs::write(&script, format!("@echo off\r\n{line}\r\n")).expect("write the line");
        let mut cmd = Command::new("cmd");
        cmd.arg("/c").arg(script);
        cmd
    }

    #[test]
    fn command_line_gives_claude_the_folder_of_its_profile() {
        let home = home("run");
        let shells: &[&str] = if cfg!(windows) { &["cmd", "bash"] } else { &["bash"] };
        for &shell in shells {
            let dir = if shell == "cmd" { home.join("perfil de ana") } else { home.join("perfil d'ana $HOME") };
            let set = Profile { dir: dir.clone(), launch: Launch::Set };
            let unset = Profile { dir: home.join(".claude"), launch: Launch::Unset };

            let line = set.command_line(shell, &format!("-r {SESSION}")).expect("a line");
            assert_eq!(run(shell, &home, &line), format!("[{}] -r {SESSION}", dir.display()), "{shell}: {line}");
            let line = unset.command_line(shell, "-w \"a\"").expect("a line");
            let expected = if shell == "cmd" { "[] -w \"a\"" } else { "[unset] -w a" };
            assert_eq!(run(shell, &home, &line), expected, "{shell}: {line}");
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn command_line_is_claude_alone_for_its_own_profile_and_refuses_what_cmd_would_misread() {
        let profile = |launch| Profile { dir: PathBuf::from("/home/a&b"), launch };
        assert_eq!(profile(Launch::Plain).command_line("bash", "-r x"), Ok(" claude -r x\r".to_string()));
        assert!(profile(Launch::Set).command_line("cmd", "-r x").is_err());
    }
}
