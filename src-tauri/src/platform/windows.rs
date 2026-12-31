//! What the app asks of Windows. `unix.rs` has the same functions for Linux.

use std::collections::HashMap;
use std::env;
use std::ffi::{c_void, OsString};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::MasterPty;

pub(crate) use job::{contain_process_tree, contain_shell};

use crate::paths::{logged, write_in_place};
use crate::{applog, persist, pty};

/// What `app.log` says when `contain_process_tree` worked.
pub(crate) const CONTAINED: &str = "job ok";
/// Whether the app signals its shells before it ends: no, its job ends them (see `job`).
pub(crate) const SIGNAL_SHELLS_AT_EXIT: bool = false;
/// Name of the VS Code launcher on PATH.
pub(crate) const EDITOR: &str = "code.cmd";
/// Git Bash, the shell of the `bash` profile.
pub(crate) const BASH: &str = r"C:\Program Files\Git\bin\bash.exe";
const CMD_PROMPT: &str = "$E]0;TM$B$P$B$E\\$P$G";
/// Process creation flag that starts a child process without a console window.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Process creation flag that starts a child outside the app's job (see `job`).
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const WSL_PREFIX: &str = r"\\wsl.localhost\";
/// Git for Windows directories whose extensionless files count as commands.
const GIT_BIN_DIRS: [&str; 2] = [r"C:\Program Files\Git\usr\bin", r"C:\Program Files\Git\mingw64\bin"];
/// Directories below `%USERPROFILE%` whose extensionless files count as commands.
const HOME_BIN_DIRS: [&str; 2] = ["bin", r".local\bin"];
/// File extensions that make a file a command in any directory.
const COMMAND_EXTS: [&str; 4] = ["exe", "cmd", "bat", "com"];

type Handle = *mut c_void;

/// Kill-on-close Job Objects holding the app and everything it starts, so consoles, shells and
/// their programs die with the app even when it is killed or crashes.
///
/// The app's job allows breakaway so VS Code and opened URLs outlive it. Git Bash (msys) uses that
/// allowance to start native programs (claude, node, python...) outside the job, which orphaned them
/// on close; PTY shells therefore also join a nested job without breakaway (`contain_shell`).
mod job {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::null;
    use std::sync::OnceLock;

    use super::Handle;

    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SET_QUOTA: u32 = 0x0100;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        counts: [u64; 6],
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimitInformation {
        basic: BasicLimitInformation,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, length: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
    }

    /// Shared job of the PTY shells, stored as an address because raw handles are not `Sync`;
    /// `None` when creating it failed.
    static SHELL_JOB: OnceLock<Option<usize>> = OnceLock::new();

    /// Puts the current process in a new kill-on-close job. The handle is never closed: the kernel
    /// closes it when the process ends, however it ends, and that terminates every member.
    pub(crate) fn contain_process_tree() -> Result<(), String> {
        try_contain().map_err(|e| e.to_string())
    }

    /// Puts process `pid` (a freshly spawned PTY shell) in the shared kill-on-close job that forbids
    /// breakaway, nested inside the app's job; the job handle is never closed, like the app's.
    pub(crate) fn contain_shell(pid: u32) -> Result<(), String> {
        let job = SHELL_JOB
            .get_or_init(|| new_job(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).ok().map(|job| job as usize))
            .ok_or("creating the shell job failed")?;
        // SAFETY: plain Win32 calls; the process handle is closed on every path after use.
        unsafe {
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let assigned = AssignProcessToJobObject(job as Handle, process);
            let error = std::io::Error::last_os_error();
            CloseHandle(process);
            if assigned == 0 {
                return Err(error.to_string());
            }
        }
        Ok(())
    }

    fn try_contain() -> Result<(), std::io::Error> {
        let job = new_job(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK)?;
        // SAFETY: plain Win32 call with a valid job handle and the current-process pseudo handle.
        if unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    /// Creates an unnamed job with `limit_flags`.
    fn new_job(limit_flags: u32) -> Result<Handle, std::io::Error> {
        // SAFETY: plain Win32 calls with valid arguments; `info` outlives the call that reads it.
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let mut info = ExtendedLimitInformation::default();
            info.basic.limit_flags = limit_flags;
            let info_ptr = (&info as *const ExtendedLimitInformation).cast();
            let length = size_of::<ExtendedLimitInformation>() as u32;
            if SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info_ptr, length) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(job)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn extended_limit_information_matches_win32_size() {
            assert_eq!(size_of::<ExtendedLimitInformation>(), if cfg!(target_pointer_width = "64") { 144 } else { 112 });
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
        }

        #[test]
        fn contain_shell_puts_the_process_in_the_shell_job() {
            use std::os::windows::io::AsRawHandle;
            let mut input_child = std::process::Command::new("cmd.exe")
                .args(["/c", "ping", "-n", "3", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .spawn()
                .expect("spawn cmd");

            let actual = contain_shell(input_child.id());

            let job = SHELL_JOB.get().copied().flatten().expect("shell job created");
            let mut inside = 0;
            // SAFETY: valid process and job handles, `inside` outlives the call.
            let queried = unsafe { IsProcessInJob(input_child.as_raw_handle(), job as Handle, &mut inside) };
            let _ = input_child.kill();
            let _ = input_child.wait();
            assert_eq!(actual, Ok(()));
            assert_ne!(queried, 0);
            assert_ne!(inside, 0);
        }

        #[test]
        fn contain_shell_rejects_an_unknown_pid() {
            assert!(contain_shell(u32::MAX - 2).is_err());
        }
    }
}

#[link(name = "kernel32")]
extern "system" {
    fn GetLocalTime(time: *mut applog::LocalTime);
    fn GetCurrentProcess() -> Handle;
    fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
    fn GetProcessTimes(process: Handle, creation: *mut u64, exit: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
    fn GetProcessHandleCount(process: Handle, count: *mut u32) -> i32;
    fn ReplaceFileW(
        replaced: *const u16,
        replacement: *const u16,
        backup: *const u16,
        flags: u32,
        exclude: *mut c_void,
        reserved: *mut c_void,
    ) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn IsHungAppWindow(window: Handle) -> i32;
}

#[repr(C)]
#[derive(Default)]
struct ProcessMemoryCounters {
    size: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
}

#[link(name = "psapi")]
extern "system" {
    fn GetProcessMemoryInfo(process: Handle, counters: *mut ProcessMemoryCounters, size: u32) -> i32;
}

/// WebView2 chooses by itself how it draws.
pub(crate) fn choose_rendering() -> bool {
    false
}

/// The variables the app set for itself, which its shells must not inherit: none.
pub(crate) fn app_only_vars() -> &'static [&'static str] {
    &[]
}

/// Nothing to do: the data folder is in the user's profile, whose ACL already closes it to other users.
pub(crate) fn make_private(_dir: &Path) -> io::Result<()> {
    Ok(())
}

/// The current local time.
pub(crate) fn local_time() -> applog::LocalTime {
    let mut time = applog::LocalTime::default();
    // SAFETY: `time` has the layout of SYSTEMTIME and outlives the call.
    unsafe { GetLocalTime(&mut time) };
    time
}

/// Working set in MiB, CPU seconds (kernel + user) and open handles of this process.
pub(crate) fn resource_use() -> (usize, u64, u32) {
    let mut counters = ProcessMemoryCounters { size: std::mem::size_of::<ProcessMemoryCounters>() as u32, ..Default::default() };
    let (mut created, mut exited, mut kernel, mut user, mut handles) = (0u64, 0u64, 0u64, 0u64, 0u32);
    // SAFETY: plain Win32 calls on the current process; every out pointer outlives its call.
    unsafe {
        let process = GetCurrentProcess();
        GetProcessMemoryInfo(process, &mut counters, counters.size);
        GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        GetProcessHandleCount(process, &mut handles);
    }
    (counters.working_set_size / (1024 * 1024), (kernel + user) / 10_000_000, handles)
}

/// WebView2 is not a child of this process, so its use is not told.
pub(crate) fn web_use() -> Option<(usize, u64)> {
    None
}

/// Tells whether Windows marks `window` "not responding"; `None` when the window has no handle.
pub(crate) fn hang_probe(window: &tauri::WebviewWindow) -> Option<impl Fn() -> bool + Send + 'static> {
    let handle = window.hwnd().ok()?.0 as isize;
    // SAFETY: plain Win32 call; it accepts the handle of a window that is gone.
    Some(move || unsafe { IsHungAppWindow(handle as Handle) } != 0)
}

/// Ends this process at once, without running exit handlers.
pub(crate) fn end_process() -> ! {
    // SAFETY: plain Win32 call on the current process.
    unsafe { TerminateProcess(GetCurrentProcess(), 0) };
    std::process::exit(0)
}

/// The input side of the terminal `master`.
pub(crate) fn pty_writer(master: &(dyn MasterPty + Send)) -> Result<Box<dyn Write + Send>, String> {
    master.take_writer().map_err(|e| e.to_string())
}

/// The command that opens `folder` in File Explorer.
pub(crate) fn folder_opener(folder: &Path) -> Command {
    // Always quoted: Explorer splits an unquoted argument at commas. A Windows path cannot hold `"`.
    let mut command = Command::new("explorer.exe");
    command.raw_arg(format!("\"{}\"", folder.display()));
    command
}

/// The command that opens `url` in the default browser.
pub(crate) fn url_opener(url: &str) -> Command {
    let mut command = Command::new("rundll32.exe");
    command.arg("url.dll,FileProtocolHandler").arg(url);
    command
}

/// Not used: the paste event of the webview has the image on Windows.
pub(crate) fn clipboard_image(done: impl FnOnce(Result<Option<Vec<u8>>, String>) + 'static) {
    done(Ok(None));
}

/// Not used: the webview copies by itself on Windows.
pub(crate) fn copy_text(_text: &str) -> Result<(), String> {
    Err("copying from the backend is only for Linux".to_string())
}

/// Keeps `command` from opening a console window.
pub(crate) fn hide_console(command: &mut Command) -> &mut Command {
    command.creation_flags(CREATE_NO_WINDOW)
}

/// Spawns `command` without a console window, breaking away from the app's kill-on-close job, so it outlives the app;
/// falls back to a plain spawn when an enclosing job forbids breakaway.
pub(crate) fn spawn_detached(command: &mut Command) -> io::Result<()> {
    command
        .creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| command.creation_flags(CREATE_NO_WINDOW).spawn())
        .map(drop)
}

fn system32(exe: &str) -> Result<String, String> {
    env::var("SystemRoot")
        .map(|root| format!(r"{root}\System32\{exe}"))
        .map_err(|e| format!("reading SystemRoot failed: {e}"))
}

fn existing_system32(exe: &str) -> Option<String> {
    match system32(exe) {
        Ok(path) => Path::new(&path).exists().then_some(path),
        Err(e) => {
            applog::report("ERROR", "pty", &e);
            None
        }
    }
}

fn is_distro_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn parse_wsl_list(raw: &[u8]) -> Vec<String> {
    let bytes: Vec<u8> = raw.iter().copied().filter(|&b| b != 0).collect();
    String::from_utf8_lossy(&bytes)
        .lines()
        .map(|line| line.trim_start_matches(['\u{FEFF}', '\u{FFFD}']).trim())
        .filter(|name| is_distro_name(name))
        .map(str::to_string)
        .collect()
}

/// Longest a `wsl.exe` query may run; a cold WSL VM boots in a few seconds, a hung one never answers.
const WSL_QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const WSL_QUERY_POLL: Duration = Duration::from_millis(20);

/// Runs `command` like `Command::output` (stdout captured, stdin and stderr closed), killing it and failing with
/// `TimedOut` once `timeout` passes. Meant for short outputs: stdout is read after the child exits.
fn output_within(command: &mut Command, timeout: Duration) -> io::Result<Output> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let deadline = Instant::now() + timeout;
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::new(io::ErrorKind::TimedOut, "wsl.exe did not answer in time"));
        }
        thread::sleep(WSL_QUERY_POLL);
    }
    child.wait_with_output()
}

fn wsl_distros() -> Vec<String> {
    let Some(wsl) = existing_system32("wsl.exe") else {
        return Vec::new();
    };
    match output_within(
        Command::new(wsl).args(["-l", "-q"]).env("WSL_UTF8", "1").creation_flags(CREATE_NO_WINDOW),
        WSL_QUERY_TIMEOUT,
    ) {
        Ok(output) if output.status.success() => parse_wsl_list(&output.stdout),
        Ok(output) => {
            applog::report("WARN", "pty", &format!("listing WSL distros failed: {}", output.status));
            Vec::new()
        }
        Err(e) => {
            applog::report("WARN", "pty", &format!("listing WSL distros failed: {e}"));
            Vec::new()
        }
    }
}

/// Returns the WSL distributions installed on this machine, listed once per process; empty when listing fails.
fn installed_distros() -> &'static [String] {
    static DISTROS: OnceLock<Vec<String>> = OnceLock::new();
    DISTROS.get_or_init(wsl_distros)
}

/// Returns the Linux home directory of the installed WSL `distro`, or None when the distro is unknown
/// or its reported home is not a safe `/`-rooted path. A found home is cached for the process lifetime.
fn wsl_home(distro: &str) -> Option<String> {
    static HOMES: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    let homes = HOMES.get_or_init(Mutex::default);
    let key = distro.to_ascii_lowercase();
    if let Some(home) = homes.lock().ok().and_then(|cache| cache.get(&key).cloned()) {
        return Some(home);
    }
    let home = query_wsl_home(distro)?;
    if let Ok(mut cache) = homes.lock() {
        cache.insert(key, home.clone());
    }
    Some(home)
}

fn query_wsl_home(distro: &str) -> Option<String> {
    if !is_distro_name(distro) || !installed_distros().iter().any(|name| name.eq_ignore_ascii_case(distro)) {
        return None;
    }
    let wsl = existing_system32("wsl.exe")?;
    let output = match output_within(
        Command::new(wsl)
            .args(["-d", distro, "--cd", "~", "-e", "pwd"])
            .env("WSL_UTF8", "1")
            .creation_flags(CREATE_NO_WINDOW),
        WSL_QUERY_TIMEOUT,
    ) {
        Ok(output) if output.status.success() => output,
        Ok(output) => {
            applog::report("WARN", "pty", &format!("reading WSL home of {distro} failed: {}", output.status));
            return None;
        }
        Err(e) => {
            applog::report("WARN", "pty", &format!("reading WSL home of {distro} failed: {e}"));
            return None;
        }
    };
    let Ok(stdout) = String::from_utf8(output.stdout) else {
        applog::report("WARN", "pty", &format!("WSL home of {distro} is not valid UTF-8"));
        return None;
    };
    let home = stdout.trim();
    if !home.starts_with('/') || !persist::is_safe_cwd(home) {
        applog::report("WARN", "pty", &format!("WSL home of {distro} is not a safe Linux path"));
        return None;
    }
    Some(home.to_string())
}

fn command_for(id: &str) -> Result<(String, Vec<String>), String> {
    match id {
        "bash" => Ok((BASH.to_string(), vec!["--login".to_string(), "-i".to_string()])),
        "cmd" => Ok((system32("cmd.exe")?, Vec::new())),
        _ => match id.strip_prefix("wsl:") {
            Some(distro) if is_distro_name(distro) => {
                Ok((system32("wsl.exe")?, vec!["-d".to_string(), distro.to_string()]))
            }
            _ => Err(format!("unknown profile {id}")),
        },
    }
}

fn wsl_cd_args(cwd: Option<&str>) -> Vec<String> {
    match cwd {
        Some(dir) if dir.starts_with('/') => vec!["--cd".to_string(), dir.to_string()],
        _ => Vec::new(),
    }
}

/// The program and arguments of the shell of `profile`; a WSL shell also gets its start folder `cwd` this way, the
/// others through `start_dir`. An unknown profile id is an error.
pub(crate) fn shell_command(profile: &str, cwd: Option<&str>) -> Result<(String, Vec<String>), String> {
    let (program, mut args) = command_for(profile)?;
    if profile.starts_with("wsl:") {
        args.extend(wsl_cd_args(cwd));
    }
    Ok((program, args))
}

fn wslenv_without_markers(inherited: Option<&str>) -> String {
    inherited
        .unwrap_or("")
        .split(':')
        .filter(|segment| !segment.is_empty())
        .filter(|segment| {
            let name = segment.split_once('/').map_or(*segment, |(name, _)| name);
            !pty::INHERITED_SESSION_MARKERS.contains(&name)
        })
        .chain(["PROMPT_COMMAND/u", "PS0/u"])
        .collect::<Vec<_>>()
        .join(":")
}

/// The variables that make the shell of `profile` report its prompt and folder and keep its history in `history`.
/// `prompt` has the options of `pty::bash_marks`, for Git Bash only.
pub(crate) fn shell_env(profile: &str, history: Option<&str>, prompt: &str) -> Vec<(&'static str, String)> {
    match profile {
        "bash" => {
            let mut env = pty::bash_marks(prompt);
            if let Some(path) = history {
                env.push(("HISTFILE", path.replace('\\', "/")));
            }
            env
        }
        "cmd" => vec![("PROMPT", CMD_PROMPT.to_string())],
        _ if profile.starts_with("wsl:") => {
            let mut wslenv = wslenv_without_markers(env::var("WSLENV").ok().as_deref());
            let mut env = pty::bash_marks("");
            if let Some(path) = history {
                wslenv.push_str(":HISTFILE/p");
                env.push(("HISTFILE", path.to_string()));
            }
            env.push(("WSLENV", wslenv));
            env
        }
        _ => Vec::new(),
    }
}

/// Folder where a new shell starts: the saved `cwd` when it is an existing drive folder, else the user's home.
/// A network path is refused before it is opened: a program can put one in `cwd` through the window title, and
/// opening it would send the user's credentials to that server.
pub(crate) fn start_dir(profile: &str, cwd: Option<&str>) -> Option<OsString> {
    let dir = match profile {
        "bash" | "cmd" => cwd.and_then(local_dir),
        _ => None,
    };
    dir.filter(|dir| Path::new(dir).is_dir())
        .map(OsString::from)
        .or_else(|| env::home_dir().map(PathBuf::into_os_string))
}

/// The shell profiles installed on this machine as `(id, label)` pairs: Git Bash, then cmd, then one
/// `wsl:<distro>` entry per WSL distribution.
pub(crate) fn profiles() -> Vec<(String, String)> {
    let mut list = Vec::new();
    if Path::new(BASH).exists() {
        list.push(("bash".to_string(), "Git Bash".to_string()));
    }
    if existing_system32("cmd.exe").is_some() {
        list.push(("cmd".to_string(), "cmd".to_string()));
    }
    list.extend(
        wsl_distros()
            .into_iter()
            .map(|name| (format!("wsl:{name}"), name)),
    );
    list
}

fn git_bash_to_windows(path: &str) -> Option<String> {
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

/// True when `path` starts with a drive letter, a colon and a backslash (`X:\`).
fn is_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
}

/// Maps a safe Git Bash (`/x/...`) or drive (`X:\...`, `X:/...`) `cwd` to a Windows directory; `None` otherwise.
pub(crate) fn local_dir(cwd: &str) -> Option<String> {
    if !persist::is_safe_cwd(cwd) {
        return None;
    }
    if cwd.starts_with('/') {
        return git_bash_to_windows(cwd);
    }
    let backslashed = cwd.replace('/', "\\");
    is_drive_path(&backslashed).then_some(backslashed)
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
    wsl_unc(path, installed_distros())
}

fn is_wsl_path(path: &str) -> bool {
    installed_wsl_unc(path).is_some()
}

/// The folder of a terminal `cwd` as this system opens it: a drive folder or one of an installed WSL distro.
pub(crate) fn host_dir(cwd: &str) -> Option<PathBuf> {
    local_dir(cwd)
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

/// The relative folder `dir` of the terminal `cwd`; `None` when `cwd` has no folder here (see `host_dir`) or `dir`
/// climbs above the root of a WSL distro.
pub(crate) fn join_dir(cwd: &str, dir: &str) -> Option<PathBuf> {
    if is_wsl_path(cwd) {
        return wsl_join(cwd, dir);
    }
    Some(host_dir(cwd)?.join(dir))
}

/// Maps a terminal path candidate to an absolute backslash drive path (`X:\...`) or a path under an
/// installed WSL distro (`\\wsl.localhost\<distro>\...`).
/// Accepts WSL UNC paths, Git Bash (`/x/...`), drive (`X:\` or `X:/`), home (`~/...` under `%USERPROFILE%`)
/// and plain relative paths joined onto `cwd`; with a WSL `cwd`, home, `/`-rooted and relative paths map
/// into that distro;
/// anything else (other UNC, `\\?\`, drive-relative, unsafe text) is `None`.
pub(crate) fn normalize(path: &str, cwd: Option<&str>) -> Option<PathBuf> {
    if !persist::is_safe_cwd(path) {
        return None;
    }
    let wsl_distro = cwd.and_then(installed_wsl_unc).map(|(distro, _)| distro);
    let candidate = if has_wsl_prefix(path) {
        path.to_string()
    } else if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        match &wsl_distro {
            Some(distro) => {
                let home = wsl_home(distro)?;
                wsl_join(&format!("{WSL_PREFIX}{distro}"), &format!("{home}/{rest}"))?.to_str()?.to_string()
            }
            None => env::home_dir()?.join(rest).to_str()?.to_string(),
        }
    } else if path.starts_with('/') {
        match &wsl_distro {
            Some(distro) => wsl_join(&format!("{WSL_PREFIX}{distro}"), path)?.to_str()?.to_string(),
            None => git_bash_to_windows(path)?,
        }
    } else if is_drive_path(&path.replace('/', "\\")) {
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
    (is_drive_path(&backslashed) || is_wsl_path(&backslashed)).then(|| PathBuf::from(backslashed))
}

/// The folders searched for commands, each with whether its extensionless files count as commands: the `PATH`
/// directories, the Git for Windows directories and `HOME_BIN_DIRS`.
pub(crate) fn command_dirs() -> Vec<(PathBuf, bool)> {
    let mut dirs: Vec<(PathBuf, bool)> = env::var_os("PATH")
        .map(|path_var| {
            env::split_paths(&path_var)
                .filter(|dir| dir.is_absolute())
                .map(|dir| (dir, false))
                .collect()
        })
        .unwrap_or_default();
    dirs.extend(GIT_BIN_DIRS.iter().map(|dir| (PathBuf::from(dir), true)));
    if let Some(home) = env::home_dir() {
        dirs.extend(HOME_BIN_DIRS.iter().map(|dir| (home.join(dir), true)));
    }
    dirs
}

/// The name that runs the file `path` as a command: files with a `COMMAND_EXTS` extension always count, with the
/// extension stripped, and those without one when `extensionless`; `None` for any other file.
pub(crate) fn command_name(path: &Path, extensionless: bool) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let is_command = match path.extension() {
        Some(ext) => COMMAND_EXTS.iter().any(|known| ext.eq_ignore_ascii_case(known)),
        None => extensionless,
    };
    (is_command && path.is_file()).then(|| stem.to_string())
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

/// Replaces the text of the existing file `abs` with `text` through a sibling `<name>.tm-save.tmp` file that must not
/// exist yet, keeping the file's ACL, attributes and creation time. A WSL file is written in place: the
/// `\\wsl.localhost` share supports no `ReplaceFileW`, and a rename there resets the Linux mode bits and owner.
pub(crate) fn save_text(abs: &Path, text: &str) -> Result<(), String> {
    if is_wsl_path(&abs.to_string_lossy()) {
        return write_in_place(abs, text);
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
    let Err(e) = written.and_then(|()| replace_file(abs, &tmp)) else {
        return Ok(());
    };
    match replace_failure(&e) {
        ReplaceFailure::OriginalGone => fs::rename(&tmp, abs).map_err(|moved| {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::tests::{arg, leftover_temps, text_dir};
    use crate::paths::{list_files, read_text, write_text};
    use crate::pty::{BASH_TITLE_HOOK, PS1_INPUT_MARK};
    use std::ffi::OsStr;

    #[test]
    fn accepts_plain_distro_names() {
        let input_names = ["Ubuntu", "Ubuntu-24.04", "kali_linux", "Debian.12"];

        let actual: Vec<bool> = input_names.iter().map(|name| is_distro_name(name)).collect();

        assert_eq!(actual, vec![true; 4]);
    }

    #[test]
    fn rejects_unsafe_distro_names() {
        let input_names = ["", "-d", "--exec", "Ubuntu;calc", "a b", "Ubuntu&x", "../x"];

        let actual: Vec<bool> = input_names.iter().map(|name| is_distro_name(name)).collect();

        assert_eq!(actual, vec![false; 7]);
    }

    #[test]
    fn parses_utf16le_wsl_list_with_bom() {
        let input_raw: Vec<u8> = "\u{FEFF}Ubuntu\r\n-bad\r\n\r\nDebian\r\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();

        let actual = parse_wsl_list(&input_raw);

        assert_eq!(actual, vec!["Ubuntu".to_string(), "Debian".to_string()]);
    }

    #[test]
    fn parses_utf8_wsl_list() {
        let input_raw = b"Ubuntu\nkali-linux\n";

        let actual = parse_wsl_list(input_raw);

        assert_eq!(actual, vec!["Ubuntu".to_string(), "kali-linux".to_string()]);
    }

    #[test]
    fn maps_bash_profile_to_git_bash_login_shell() {
        let actual = command_for("bash");

        assert_eq!(actual, Ok((BASH.to_string(), vec!["--login".to_string(), "-i".to_string()])));
    }

    #[test]
    fn maps_wsl_profile_to_distro_argument() {
        let actual = command_for("wsl:Ubuntu").map(|(program, args)| (program.ends_with(r"\System32\wsl.exe"), args));

        assert_eq!(actual, Ok((true, vec!["-d".to_string(), "Ubuntu".to_string()])));
    }

    #[test]
    fn rejects_unknown_and_unsafe_profiles() {
        let input_ids = ["powershell", "pwsh", "wsl:", "wsl:-e", "wsl:Ubuntu;calc", ""];

        let actual: Vec<bool> = input_ids.iter().map(|id| command_for(id).is_err()).collect();

        assert_eq!(actual, vec![true; 6]);
    }

    #[test]
    fn shell_command_passes_the_start_folder_to_a_wsl_shell_only() {
        let wsl = shell_command("wsl:Ubuntu", Some("/home/me")).map(|(_, args)| args);
        let bash = shell_command("bash", Some("/c/work")).map(|(_, args)| args);

        assert_eq!(wsl, Ok(["-d", "Ubuntu", "--cd", "/home/me"].map(str::to_string).to_vec()));
        assert_eq!(bash, Ok(["--login", "-i"].map(str::to_string).to_vec()));
    }

    #[test]
    fn title_env_sets_hook_per_profile() {
        let input_history = Some("C:\\data\\tabs\\1.history");

        let actual_bash = shell_env("bash", input_history, "");
        let actual_bash_keys: Vec<&str> = actual_bash.iter().map(|(key, _)| *key).collect();
        let actual_cmd: Vec<&str> = shell_env("cmd", input_history, "").iter().map(|(key, _)| *key).collect();
        let actual_wsl = shell_env("wsl:Ubuntu", input_history, "");
        let actual_other = shell_env("unknown", input_history, "");

        assert_eq!(actual_bash_keys, vec!["PROMPT_COMMAND", "PS0", "HISTFILE"]);
        assert!(actual_bash[1].1.contains("133;C"));
        assert_eq!(actual_bash[2].1, "C:/data/tabs/1.history");
        assert_eq!(actual_cmd, vec!["PROMPT"]);
        assert!(actual_wsl.iter().any(|(key, value)| *key == "WSLENV"
            && value.contains("PROMPT_COMMAND/u:PS0/u")
            && value.ends_with("HISTFILE/p")));
        assert!(actual_wsl.iter().any(|(key, value)| *key == "PS0" && value.contains("133;C")));
        assert!(actual_other.is_empty());
    }

    #[test]
    fn prompt_command_appends_input_mark_for_bash_and_wsl() {
        let expected = format!("{BASH_TITLE_HOOK}; {PS1_INPUT_MARK}");

        let actual_bash = shell_env("bash", None, "");
        let actual_wsl = shell_env("wsl:Ubuntu", None, "");

        assert_eq!(actual_bash[0].1, expected);
        assert!(PS1_INPUT_MARK.starts_with("[[ $PS1 == *'133;B'* ]] ||"));
        assert!(actual_wsl.iter().any(|(key, value)| *key == "PROMPT_COMMAND" && *value == expected));
    }

    #[test]
    fn title_env_without_history_skips_histfile() {
        let actual: Vec<&str> = shell_env("bash", None, "").iter().map(|(key, _)| *key).collect();

        assert_eq!(actual, vec!["PROMPT_COMMAND", "PS0"]);
    }

    #[test]
    fn wsl_cd_args_pass_only_linux_dirs_as_one_argument() {
        assert_eq!(wsl_cd_args(Some("/mnt/c/Program Files")), vec!["--cd", "/mnt/c/Program Files"]);
        assert!(wsl_cd_args(Some("C:\\Users\\me")).is_empty());
        assert!(wsl_cd_args(None).is_empty());
    }

    #[test]
    fn output_within_kills_a_command_that_outlives_the_timeout() {
        let mut slow = Command::new(r"C:\Windows\System32\ping.exe");
        slow.args(["-n", "30", "127.0.0.1"]).creation_flags(CREATE_NO_WINDOW);
        let started = Instant::now();

        let actual = output_within(&mut slow, Duration::from_millis(300));

        assert_eq!(actual.map(|_| ()).unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn output_within_returns_the_output_of_a_quick_command() {
        let mut quick = Command::new(r"C:\Windows\System32\cmd.exe");
        quick.args(["/C", "echo hi"]).creation_flags(CREATE_NO_WINDOW);

        let actual = output_within(&mut quick, Duration::from_secs(10)).unwrap();

        assert!(actual.status.success());
        assert_eq!(String::from_utf8_lossy(&actual.stdout).trim(), "hi");
    }

    #[test]
    fn start_dir_opens_an_existing_drive_folder_and_never_a_network_path() {
        let home = env::var_os("USERPROFILE");
        assert_ne!(home, Some(r"C:\Windows".into()));

        for profile in ["bash", "cmd"] {
            assert_eq!(start_dir(profile, Some(r"C:\Windows")), Some(r"C:\Windows".into()), "{profile}");
            // It exists, so only the check of the path can refuse it, as it must for `\\server\share`.
            assert_eq!(start_dir(profile, Some(r"\\?\C:\Windows")), home, "{profile}");
            assert_eq!(start_dir(profile, Some(r"C:\tm-missing-folder")), home, "{profile}");
            assert_eq!(start_dir(profile, None), home, "{profile}");
        }
        assert_eq!(start_dir("wsl:Ubuntu", Some(r"C:\Windows")), home);
    }

    #[test]
    fn wslenv_without_markers_drops_session_markers() {
        let input = Some("FOO/u:CLAUDECODE:CLAUDE_CODE_SESSION_ID/u::BAR");

        let actual = wslenv_without_markers(input);

        assert_eq!(actual, "FOO/u:BAR:PROMPT_COMMAND/u:PS0/u");
        assert_eq!(wslenv_without_markers(None), "PROMPT_COMMAND/u:PS0/u");
    }

    #[test]
    fn git_bash_to_windows_maps_drive_paths() {
        assert_eq!(git_bash_to_windows("/c/Users/me").as_deref(), Some(r"C:\Users\me"));
        assert_eq!(git_bash_to_windows("/d").as_deref(), Some(r"D:\"));
        assert_eq!(git_bash_to_windows("/usr/bin"), None);
        assert_eq!(git_bash_to_windows("c/Users"), None);
    }

    #[test]
    fn local_dir_accepts_drive_and_git_bash_paths_only() {
        assert_eq!(local_dir("/c/work").as_deref(), Some(r"C:\work"));
        assert_eq!(local_dir(r"C:\work").as_deref(), Some(r"C:\work"));
        assert_eq!(local_dir("C:/Users/me/work").as_deref(), Some(r"C:\Users\me\work"));
        assert_eq!(local_dir(r"relative\dir"), None);
        assert_eq!(local_dir("/c/work\n"), None);
    }

    #[test]
    fn normalize_rejects_network_rooted_and_drive_relative_paths() {
        for input in [r"\srv\s\a.md", "//srv/s/a.md", r"\?\UNC\srv\s\a.md", r"\a.md", "C:a.md"] {
            assert_eq!(normalize(input, Some("/c/Users/me")), None, "{input} must be rejected");
        }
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
    fn list_files_rejects_wsl_and_control_char_cwds() {
        assert!(list_files("/home/x".to_string()).is_err());
        assert!(list_files("/c/x\u{7}".to_string()).is_err());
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
        installed_distros().iter().any(|name| name == "Ubuntu")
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
