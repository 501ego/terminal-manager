//! What the app asks of Linux. `windows.rs` has the same functions for Windows.

use std::env;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::fd::BorrowedFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use portable_pty::MasterPty;

use crate::{applog, paths, persist, pty};

/// What `app.log` says when `contain_process_tree` worked.
pub(crate) const CONTAINED: &str = "no job: the kernel hangs up the terminals when the app ends";
/// Whether the app signals its shells before it ends (see `contain_process_tree`).
pub(crate) const SIGNAL_SHELLS_AT_EXIT: bool = true;
/// Name of the VS Code launcher on PATH.
pub(crate) const EDITOR: &str = "code";
/// The shell of the `bash` profile.
pub(crate) const BASH: &str = "/bin/bash";
/// Directories below the home folder searched for commands besides PATH, which a login bash adds by itself.
const HOME_BIN_DIRS: [&str; 2] = ["bin", ".local/bin"];

/// Nothing to set up: the app holds the master side of every terminal, and when it ends, even killed, the kernel
/// closes them and sends SIGHUP to each shell and its foreground program; an interactive bash passes it to its jobs.
/// About once in 100, bash sees the closed terminal before the signal and leaves its jobs running, so the app sends
/// the signal itself when it can (`pty_kill`, `end_shells`).
/// What the user detached (`nohup`, `setsid`, `disown`) lives on, as in any Linux terminal.
pub(crate) fn contain_process_tree() -> Result<(), String> {
    Ok(())
}

/// Nothing to do for a new shell (see `contain_process_tree`).
pub(crate) fn contain_shell(_pid: u32) -> Result<(), String> {
    Ok(())
}

/// Tells WebKitGTK to draw without its GPU path, which a machine with no GPU runs on the CPU for the whole window at
/// every frame.
const COMPOSITING_OFF: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
/// Whether the app set `COMPOSITING_OFF` itself, so that its shells do not inherit it.
static COMPOSITING_OFF_BY_APP: AtomicBool = AtomicBool::new(false);

/// Whether the window draws without a GPU, and makes the webview do so when the machine has none: software GL was
/// asked for, or there is no render device. A `COMPOSITING_OFF` the user set decides instead (`0` with a GPU, else without).
/// Call it once, before the webview exists and before any thread starts.
pub(crate) fn choose_rendering() -> bool {
    if let Some(choice) = env::var_os(COMPOSITING_OFF) {
        return choice != "0";
    }
    let render_device = fs::read_dir("/dev/dri")
        .is_ok_and(|entries| entries.flatten().any(|entry| entry.file_name().to_string_lossy().starts_with("renderD")));
    let software = env::var_os("LIBGL_ALWAYS_SOFTWARE").is_some_and(|value| value == "1") || !render_device;
    if software {
        env::set_var(COMPOSITING_OFF, "1");
        COMPOSITING_OFF_BY_APP.store(true, Ordering::Relaxed);
    }
    software
}

/// The variables the app set for itself, which its shells must not inherit.
pub(crate) fn app_only_vars() -> &'static [&'static str] {
    if COMPOSITING_OFF_BY_APP.load(Ordering::Relaxed) {
        &[COMPOSITING_OFF]
    } else {
        &[]
    }
}

/// Closes the folder `dir` to the other users of the machine: it holds what the terminals showed and the commands typed.
pub(crate) fn make_private(dir: &Path) -> io::Result<()> {
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

/// The current local time.
pub(crate) fn local_time() -> applog::LocalTime {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let seconds = now.as_secs() as libc::time_t;
    // SAFETY: an all-zero `tm` is valid, and both pointers outlive the call.
    let parts = unsafe {
        let mut parts: libc::tm = std::mem::zeroed();
        libc::localtime_r(&seconds, &mut parts);
        parts
    };
    applog::LocalTime {
        year: (parts.tm_year + 1900) as u16,
        month: (parts.tm_mon + 1) as u16,
        day_of_week: parts.tm_wday as u16,
        day: parts.tm_mday as u16,
        hour: parts.tm_hour as u16,
        minute: parts.tm_min as u16,
        second: parts.tm_sec as u16,
        milliseconds: now.subsec_millis() as u16,
    }
}

/// Resident memory in MiB, CPU seconds (kernel + user) and open file descriptors of this process; 0 for what `/proc`
/// does not tell.
pub(crate) fn resource_use() -> (usize, u64, u32) {
    let resident_kib = fs::read_to_string("/proc/self/status").ok().and_then(|status| {
        let line = status.lines().find_map(|line| line.strip_prefix("VmRSS:"))?;
        line.trim().strip_suffix(" kB")?.parse::<usize>().ok()
    });
    // SAFETY: an all-zero `rusage` is valid, and the pointer outlives the call.
    let usage = unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut usage);
        usage
    };
    let cpu_seconds = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) as u64;
    let descriptors = fs::read_dir("/proc/self/fd").map_or(0, |entries| entries.count() as u32);
    (resident_kib.unwrap_or(0) / 1024, cpu_seconds, descriptors)
}

/// Resident memory in MiB and CPU seconds of the web processes, children of this one that draw the interface.
pub(crate) fn web_use() -> Option<(usize, u64)> {
    // SAFETY: both calls only read a constant of the system.
    let (page, tick) = unsafe { (libc::sysconf(libc::_SC_PAGESIZE) as usize, libc::sysconf(libc::_SC_CLK_TCK) as u64) };
    let own = std::process::id();
    let used = fs::read_dir("/proc").ok()?.flatten().filter_map(|entry| {
        let stat = fs::read_to_string(entry.path().join("stat")).ok()?;
        // The name, in parentheses, may hold spaces; the fields after it start at the state, the third one.
        let (name, rest) = stat.split_once('(')?.1.rsplit_once(") ")?;
        let fields: Vec<&str> = rest.split(' ').collect();
        let field = |number: usize| fields.get(number - 3)?.parse::<u64>().ok();
        (name.starts_with("WebKitWeb") && field(4)? == u64::from(own)).then_some((field(24)? as usize, field(14)? + field(15)?))
    });
    let (pages, ticks) = used.fold((0, 0), |sum, one| (sum.0 + one.0, sum.1 + one.1));
    Some((pages * page / (1024 * 1024), ticks / tick))
}

/// Linux has no "not responding" mark to read, so the monitor that polls this never reports a hang.
pub(crate) fn hang_probe(_window: &tauri::WebviewWindow) -> Option<impl Fn() -> bool + Send + 'static> {
    Some(|| false)
}

/// Ends this process at once, without running exit handlers.
pub(crate) fn end_process() -> ! {
    // SAFETY: ends the process; nothing runs after it.
    unsafe { libc::_exit(0) }
}

/// The input side of the terminal `master`: a plain file, because the writer of portable-pty types a newline and an
/// end-of-file into the terminal when it is dropped, and that can answer a prompt of the program a closed tab ran.
pub(crate) fn pty_writer(master: &(dyn MasterPty + Send)) -> Result<Box<dyn Write + Send>, String> {
    let descriptor = master.as_raw_fd().ok_or("the terminal has no file descriptor")?;
    // SAFETY: `master` owns the descriptor and outlives the borrow, which ends when the copy is made.
    let copy = unsafe { BorrowedFd::borrow_raw(descriptor) }
        .try_clone_to_owned()
        .map_err(|e| format!("copying the terminal descriptor failed: {e}"))?;
    Ok(Box::new(File::from(copy)))
}

/// Puts `text` on the clipboard. Must run on the UI thread, as all of GTK.
pub(crate) fn copy_text(text: &str) -> Result<(), String> {
    let display = gtk::gdk::Display::default().ok_or("no display")?;
    let clipboard = gtk::Clipboard::default(&display).ok_or("no clipboard")?;
    clipboard.set_text(text);
    Ok(())
}

/// Hands the image on the clipboard to `done` as PNG, whatever its format, or `None` when there is none. Must run on the
/// UI thread; it does not wait for the program that holds the clipboard, so `done` may be called later, or never.
pub(crate) fn clipboard_image(done: impl FnOnce(Result<Option<Vec<u8>>, String>) + 'static) {
    let clipboard = gtk::gdk::Display::default().and_then(|display| gtk::Clipboard::default(&display));
    let Some(clipboard) = clipboard else {
        return done(Err("no clipboard".to_string()));
    };
    clipboard.request_image(|_, image| {
        done(image.map(|image| image.save_to_bufferv("png", &[])).transpose().map_err(|e| e.to_string()));
    });
}

/// The command that opens `folder` in the file manager.
pub(crate) fn folder_opener(folder: &Path) -> Command {
    let mut command = Command::new("xdg-open");
    command.arg(folder);
    command
}

/// The command that opens `url` in the default browser.
pub(crate) fn url_opener(url: &str) -> Command {
    let mut command = Command::new("xdg-open");
    command.arg(url);
    command
}

/// Only Windows opens a console for a command line program.
pub(crate) fn hide_console(command: &mut Command) -> &mut Command {
    command
}

/// Spawns `command` in its own process group, so it outlives the app; a thread waits for it, which keeps it from
/// staying as a zombie, and logs when it fails.
pub(crate) fn spawn_detached(command: &mut Command) -> io::Result<()> {
    let mut child = command.stdin(Stdio::null()).process_group(0).spawn()?;
    let program = Path::new(command.get_program()).file_name().unwrap_or_default().to_string_lossy().into_owned();
    thread::spawn(move || match child.wait() {
        Ok(status) if status.success() => {}
        Ok(status) => applog::report("WARN", "paths", &format!("{program} failed: {status}")),
        Err(e) => applog::report("WARN", "paths", &format!("waiting for {program} failed: {e}")),
    });
    Ok(())
}

/// The program and arguments of the shell of `profile`; its start folder comes from `start_dir`. An unknown profile id
/// is an error.
pub(crate) fn shell_command(profile: &str, _cwd: Option<&str>) -> Result<(String, Vec<String>), String> {
    match profile {
        "bash" => Ok((BASH.to_string(), vec!["--login".to_string(), "-i".to_string()])),
        _ => Err(format!("unknown profile {profile}")),
    }
}

/// The variables that make the shell of `profile` report its prompt and folder, use 24-bit color and keep its history in
/// `history`. `prompt` has the options of `pty::bash_marks`.
pub(crate) fn shell_env(profile: &str, history: Option<&str>, prompt: &str) -> Vec<(&'static str, String)> {
    if profile != "bash" {
        return Vec::new();
    }
    let mut env = pty::bash_marks(prompt);
    // Without it programs such as Claude Code round their colors to the 256 of `TERM`.
    env.push(("COLORTERM", "truecolor".to_string()));
    env.extend(history.map(|path| ("HISTFILE", path.to_string())));
    env
}

/// Folder where a new shell starts: the saved `cwd` when it is an existing folder, else the user's home.
pub(crate) fn start_dir(_profile: &str, cwd: Option<&str>) -> Option<OsString> {
    cwd.and_then(local_dir)
        .filter(|dir| Path::new(dir).is_dir())
        .map(OsString::from)
        .or_else(|| env::home_dir().map(PathBuf::into_os_string))
}

/// The shell profiles installed on this machine as `(id, label)` pairs: bash.
pub(crate) fn profiles() -> Vec<(String, String)> {
    if Path::new(BASH).exists() {
        vec![("bash".to_string(), "Bash".to_string())]
    } else {
        Vec::new()
    }
}

/// `cwd` when it is a safe absolute path; `None` otherwise.
pub(crate) fn local_dir(cwd: &str) -> Option<String> {
    (cwd.starts_with('/') && persist::is_safe_cwd(cwd)).then(|| cwd.to_string())
}

/// The folder of a terminal `cwd` as this system opens it (see `local_dir`).
pub(crate) fn host_dir(cwd: &str) -> Option<PathBuf> {
    local_dir(cwd).map(PathBuf::from)
}

/// The relative folder `dir` of the terminal `cwd`; `None` when `cwd` is not a safe absolute path.
pub(crate) fn join_dir(cwd: &str, dir: &str) -> Option<PathBuf> {
    Some(host_dir(cwd)?.join(dir))
}

/// Maps a terminal path candidate to an absolute path: absolute, home (`~/...`) and plain relative paths joined onto
/// `cwd`; a relative path without a `cwd`, and unsafe text, are `None`.
pub(crate) fn normalize(path: &str, cwd: Option<&str>) -> Option<PathBuf> {
    if !persist::is_safe_cwd(path) {
        return None;
    }
    if let Some(rest) = path.strip_prefix("~/") {
        return Some(env::home_dir()?.join(rest));
    }
    let relative = Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir | Component::ParentDir));
    if relative {
        host_dir(cwd?).map(|dir| dir.join(path))
    } else {
        Some(PathBuf::from(path))
    }
}

/// The folders searched for commands, each with whether its extensionless files count as commands (always, here): the
/// `PATH` directories and `HOME_BIN_DIRS`.
pub(crate) fn command_dirs() -> Vec<(PathBuf, bool)> {
    let on_path = env::var_os("PATH").unwrap_or_default();
    let in_home = env::home_dir().into_iter().flat_map(|home| HOME_BIN_DIRS.map(|dir| home.join(dir)));
    env::split_paths(&on_path)
        .filter(|dir| dir.is_absolute())
        .chain(in_home)
        .map(|dir| (dir, true))
        .collect()
}

/// The name that runs the file `path` as a command: its whole name when it is an executable file; `None` otherwise.
pub(crate) fn command_name(path: &Path, _extensionless: bool) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
        return None;
    }
    path.file_name()?.to_str().map(str::to_string)
}

/// Replaces the text of the existing file `abs` with `text` in place, so it keeps its mode, owner, ACL and links.
pub(crate) fn save_text(abs: &Path, text: &str) -> Result<(), String> {
    paths::write_in_place(abs, text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::tests::{arg, leftover_temps, text_dir};
    use crate::paths::{list_files, write_text};
    use portable_pty::{native_pty_system, CommandBuilder, PtyPair, PtySize};
    use std::io::Read;
    use std::time::{Duration, Instant};

    /// Longest a program may take to end after its terminal is gone.
    const HANGUP_WAIT: Duration = Duration::from_secs(5);

    fn within(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + limit;
        while !done() {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(20));
        }
        true
    }

    fn terminal() -> PtyPair {
        native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).expect("open a terminal")
    }

    #[test]
    fn a_shell_and_its_background_job_end_when_its_session_is_ended() {
        let PtyPair { master, slave } = terminal();
        let mut bash = CommandBuilder::new(BASH);
        bash.args(["--norc", "--noprofile", "-i"]);
        // Empty, not unset: else what is typed here ends in the history of the user, or of the tab that runs the tests.
        bash.env("HISTFILE", "");
        let mut child = slave.spawn_command(bash).expect("spawn bash");
        drop(slave);
        let mut reader = master.try_clone_reader().expect("reader");
        let mut writer = pty_writer(master.as_ref()).expect("writer");
        writer.write_all(b"sleep 300 & echo job=$!.\n").expect("type a command");
        let mut seen = String::new();
        let job: i32 = loop {
            let mut chunk = [0u8; 1024];
            let count = reader.read(&mut chunk).expect("read the terminal");
            assert_ne!(count, 0, "bash ended early: {seen:?}");
            seen.push_str(&String::from_utf8_lossy(&chunk[..count]));
            // The echo of the typed line says `job=$!.`, so only the output has digits there.
            let pid = seen.split("job=").filter_map(|rest| rest.split_once('.')?.0.parse().ok()).next();
            if let Some(pid) = pid {
                break pid;
            }
        };
        // SAFETY: signal 0 only asks whether the process exists.
        let job_alive = || unsafe { libc::kill(job, 0) } == 0;
        // Until it runs `sleep`, the job is a copy of bash, whose own handler swallows the signal.
        let runs_sleep = || fs::read_to_string(format!("/proc/{job}/comm")).is_ok_and(|name| name == "sleep\n");
        assert!(within(HANGUP_WAIT, runs_sleep));

        // As `pty_kill` does: the signal first, then the terminal.
        child.clone_killer().kill().expect("send the hangup signal");
        drop((reader, writer, master));

        assert!(within(HANGUP_WAIT, || child.try_wait().is_ok_and(|status| status.is_some())), "bash is still alive");
        assert!(within(HANGUP_WAIT, || !job_alive()), "the background job is still alive");
    }

    #[test]
    fn make_private_closes_an_existing_folder_to_other_users() {
        let dir = text_dir("private");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).expect("open the folder");

        make_private(&dir).expect("make it private");

        let mode = fs::metadata(&dir).expect("read the folder").permissions().mode() & 0o777;
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(mode, 0o700);
    }

    #[test]
    fn dropping_the_writer_types_nothing_into_the_terminal() {
        let PtyPair { master, slave } = terminal();
        let mut child = slave.spawn_command(CommandBuilder::new("cat")).expect("spawn cat");
        drop(slave);

        drop(pty_writer(master.as_ref()).expect("writer"));

        // An end-of-file, which portable-pty's own writer sends, would end `cat`.
        let ended = within(Duration::from_millis(500), || child.try_wait().is_ok_and(|status| status.is_some()));
        let _ = child.kill();
        let _ = child.wait();
        assert!(!ended);
    }

    #[test]
    fn shell_command_is_a_login_bash_and_refuses_the_profiles_of_windows() {
        assert_eq!(shell_command("bash", Some("/tmp")), Ok((BASH.to_string(), ["--login", "-i"].map(str::to_string).to_vec())));
        for profile in ["cmd", "wsl:Ubuntu", "zsh", ""] {
            assert!(shell_command(profile, None).is_err(), "{profile}");
        }
    }

    #[test]
    fn shell_env_marks_the_prompt_and_adds_the_history_file_when_there_is_one() {
        let keys = |history| shell_env("bash", history, "").into_iter().map(|(key, _)| key).collect::<Vec<_>>();

        assert_eq!(keys(None), ["PROMPT_COMMAND", "PS0", "COLORTERM"]);
        assert_eq!(keys(Some("/data/1.history")), ["PROMPT_COMMAND", "PS0", "COLORTERM", "HISTFILE"]);
        assert!(shell_env("cmd", None, "").is_empty());
    }

    #[test]
    fn start_dir_is_the_saved_folder_when_it_exists_else_the_home() {
        let home = env::home_dir().map(PathBuf::into_os_string);
        assert_ne!(home, Some("/usr".into()));

        assert_eq!(start_dir("bash", Some("/usr")), Some("/usr".into()));
        for cwd in [Some("/tm-missing-folder"), Some("usr"), Some("/usr\n"), None] {
            assert_eq!(start_dir("bash", cwd), home, "{cwd:?}");
        }
    }

    #[test]
    fn local_dir_accepts_safe_absolute_paths_only() {
        assert_eq!(local_dir("/home/me/my project").as_deref(), Some("/home/me/my project"));
        for cwd in ["", "work", "~/work", r"C:\work", "/work\u{1b}]0;x"] {
            assert_eq!(local_dir(cwd), None, "{cwd:?}");
        }
    }

    #[test]
    fn normalize_maps_absolute_home_and_relative_paths() {
        let cwd = Some("/home/me");

        assert_eq!(normalize("/tmp/a.md", cwd), Some(PathBuf::from("/tmp/a.md")));
        assert_eq!(normalize("/tmp/a.md", None), Some(PathBuf::from("/tmp/a.md")));
        assert_eq!(normalize("~/a.md", None), env::home_dir().map(|home| home.join("a.md")));
        assert_eq!(normalize("docs/a.md", cwd), Some(PathBuf::from("/home/me/docs/a.md")));
        assert_eq!(normalize("docs/a.md", None), None);
        assert_eq!(normalize("docs/a.md", Some("relative")), None);
        assert_eq!(normalize("/tmp/a\u{7}.md", cwd), None);
    }

    #[test]
    fn list_files_refuses_a_relative_or_unsafe_cwd() {
        assert!(list_files("work".to_string()).is_err());
        assert!(list_files("/tmp\u{7}".to_string()).is_err());
    }

    #[test]
    fn command_name_is_the_whole_name_of_an_executable_file() {
        let dir = text_dir("commands");
        for (name, mode) in [("python3.12", 0o755), ("notes", 0o644)] {
            fs::write(dir.join(name), "").unwrap();
            fs::set_permissions(dir.join(name), fs::Permissions::from_mode(mode)).unwrap();
        }
        fs::create_dir_all(dir.join("folder")).unwrap();

        let actual = ["python3.12", "notes", "folder", "missing"].map(|name| command_name(&dir.join(name), true));

        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual, [Some("python3.12".to_string()), None, None, None]);
    }

    #[test]
    fn write_text_keeps_the_mode_and_writes_through_a_link() {
        let dir = text_dir("mode");
        let (file, link) = (dir.join("notes.txt"), dir.join("link.txt"));
        fs::write(&file, "a longer old text").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&file, &link).unwrap();

        let actual = write_text(arg(&link), "new".to_string());

        let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        let is_link = fs::symlink_metadata(&link).unwrap().is_symlink();
        let (text, temps) = (fs::read_to_string(&file).unwrap(), leftover_temps(&dir));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(actual, Ok(()));
        assert_eq!((mode, is_link, text.as_str(), temps), (0o600, true, "new", 0));
    }

    #[test]
    fn local_time_agrees_with_the_date_command() {
        let date = || String::from_utf8(Command::new("date").arg("+%F %H:%M").output().unwrap().stdout).unwrap();

        let before = date();
        let time = local_time();
        let after = date();

        let actual = format!("{:04}-{:02}-{:02} {:02}:{:02}\n", time.year, time.month, time.day, time.hour, time.minute);
        assert!([before, after].contains(&actual), "{actual}");
    }

    #[test]
    fn resource_use_reads_the_memory_and_the_open_files() {
        let (memory_mib, _, descriptors) = resource_use();

        assert!(memory_mib > 0);
        assert!(descriptors >= 3, "{descriptors}");
    }
}
