use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtyPair, PtySize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

use crate::{applog, persist};

const BASH: &str = r"C:\Program Files\Git\bin\bash.exe";
/// Process creation flag that starts a child process without a console window.
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const READ_BUF: usize = 16 * 1024;
const FLUSH_MIN: usize = 4096;
const CAP: usize = 65536;
const IDLE: Duration = Duration::from_millis(5);
const MAIN_WINDOW: &str = "main";
/// Prompt hook: reports the exit code, the cwd and the branch. On its first run it defines `__tm_title`
/// and wraps `cd`, `pushd` and `popd` (each unless the user already defined that function) so a
/// directory change mid-line (`cd X && claude`) is reported at once. Only directory changes pay for it,
/// and never in a subshell, whose cwd is not the shell's and whose output may be captured.
/// Control characters are dropped from what it prints: a `.git/HEAD` or a folder name from someone else could
/// carry escape sequences. The branch keeps printable characters only. The folder must stay a real path, so it loses
/// only control characters: in the C locale, or after an invalid byte, bash does not see C1 (U+0080-U+009F) as one.
const BASH_TITLE_HOOK: &str = r#"__tm_x=$?; history -a; [[ -n $__tm_t ]] || { __tm_t=1; __tm_title() { local d=$PWD h=; while [ -n "$d" ]; do [ -f "$d/.git/HEAD" ] && { read -r h < "$d/.git/HEAD"; break; }; d=${d%/*}; done; case $h in 'ref: refs/heads/'*) h=${h#ref: refs/heads/};; *) h=${h:0:7};; esac; printf '\033]0;TM|%s|%s\007' "${PWD//[[:cntrl:]]/}" "${h//[^[:print:]]/}"; }; for __tm_c in cd pushd popd; do declare -F $__tm_c >/dev/null || eval "$__tm_c() { builtin $__tm_c \"\$@\" || return; (( BASH_SUBSHELL )) || __tm_title; }"; done; }; __tm_title; printf '\033]133;D;%s\007\033]133;A\007' "$__tm_x""#;
const PS1_INPUT_MARK: &str = r"[[ $PS1 == *'133;B'* ]] || PS1+='\[\e]133;B\a\]'";
const CMD_PROMPT: &str = "$E]0;TM$B$P$B$E\\$P$G";
const INHERITED_SESSION_MARKERS: [&str; 10] = [
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
];
/// The app's own working directory; a shell that inherits it may report it instead of its start dir.
const INHERITED_DIR_VARS: [&str; 2] = ["PWD", "OLDPWD"];

/// A PTY input write or output send that takes this long is logged: the shell or the webview is not keeping up.
const SLOW_PTY_WAIT: Duration = Duration::from_millis(500);

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Input queue of the session's writer thread, so a shell that stops reading never blocks a command.
    input: Sender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

/// Writes queued input to the PTY in order until the session is removed or a write fails.
fn write_loop(mut writer: Box<dyn Write + Send>, queue: Receiver<Vec<u8>>, id: u32) {
    for data in queue {
        let started = Instant::now();
        let written = writer.write_all(&data).and_then(|()| writer.flush());
        let detail = format!("input write session={id} bytes={} (shell slow to read)", data.len());
        applog::note_wait("pty", &detail, started.elapsed(), SLOW_PTY_WAIT);
        if let Err(e) = written {
            applog::write("WARN", "pty", &format!("pty write failed session={id}: {e}"));
            return;
        }
    }
}

/// Registry of live PTY sessions keyed by the id returned from `pty_spawn`.
#[derive(Default)]
pub struct Sessions {
    map: Mutex<HashMap<u32, Session>>,
    next: AtomicU32,
}

impl Sessions {
    fn lock(&self) -> Result<MutexGuard<'_, HashMap<u32, Session>>, String> {
        self.map.lock().map_err(|e| e.to_string())
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn missing(id: u32) -> String {
    format!("no session {id}")
}

fn take_ready(buf: &mut Vec<u8>, idle: bool) -> Option<Vec<u8>> {
    if buf.len() >= FLUSH_MIN || (idle && !buf.is_empty()) {
        let n = buf.len().min(CAP);
        Some(buf.drain(..n).collect())
    } else {
        None
    }
}

fn read_loop(mut reader: Box<dyn Read + Send>, tx: Sender<Vec<u8>>) {
    let mut chunk = vec![0u8; READ_BUF];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if tx.send(chunk[..n].to_vec()).is_err() {
                    break;
                }
            }
            Err(e) => {
                applog::report("ERROR", "pty", &format!("pty read failed: {e}"));
                break;
            }
        }
    }
}

fn flush_loop(rx: Receiver<Vec<u8>>, on_output: Channel<InvokeResponseBody>) {
    let mut buf = Vec::new();
    loop {
        let received = if buf.is_empty() {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            rx.recv_timeout(IDLE)
        };
        let (idle, open) = match received {
            Ok(data) => {
                buf.extend_from_slice(&data);
                (false, true)
            }
            Err(RecvTimeoutError::Timeout) => (true, true),
            Err(RecvTimeoutError::Disconnected) => (true, false),
        };
        while let Some(chunk) = take_ready(&mut buf, idle) {
            let started = Instant::now();
            let sent = on_output.send(InvokeResponseBody::Raw(chunk));
            applog::note_wait("pty", "output send to the webview (webview slow to take output)", started.elapsed(), SLOW_PTY_WAIT);
            if let Err(e) = sent {
                applog::report("WARN", "pty", &format!("pty output channel send failed: {e}"));
                return;
            }
        }
        if !open {
            return;
        }
    }
}

fn close_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    if let Err(e) = window.destroy() {
        applog::report("ERROR", "pty", &format!("closing main window failed: {e}"));
    }
}

fn wait_loop(mut child: Box<dyn Child + Send + Sync>, id: u32, app: AppHandle, on_exit: Channel<u32>) {
    let status = match child.wait() {
        Ok(status) => status,
        Err(e) => {
            applog::report("ERROR", "pty", &format!("waiting for shell exit failed: {e}"));
            return;
        }
    };
    let removed = app
        .state::<Sessions>()
        .lock()
        .map(|mut map| map.remove(&id).is_some())
        .unwrap_or(false);
    if !removed {
        return;
    }
    applog::write("INFO", "pty", &format!("pty exit session={id} code={}", status.exit_code()));
    if let Err(e) = on_exit.send(status.exit_code()) {
        applog::report("WARN", "pty", &format!("pty exit channel send failed: {e}"));
    }
}

fn system32(exe: &str) -> Result<String, String> {
    std::env::var("SystemRoot")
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
fn output_within(command: &mut Command, timeout: Duration) -> std::io::Result<Output> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let deadline = Instant::now() + timeout;
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "wsl.exe did not answer in time"));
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
pub(crate) fn installed_distros() -> &'static [String] {
    static DISTROS: OnceLock<Vec<String>> = OnceLock::new();
    DISTROS.get_or_init(wsl_distros)
}

/// Returns the Linux home directory of the installed WSL `distro`, or None when the distro is unknown
/// or its reported home is not a safe `/`-rooted path. A found home is cached for the process lifetime.
pub(crate) fn wsl_home(distro: &str) -> Option<String> {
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

fn wslenv_without_markers(inherited: Option<&str>) -> String {
    inherited
        .unwrap_or("")
        .split(':')
        .filter(|segment| !segment.is_empty())
        .filter(|segment| {
            let name = segment.split_once('/').map_or(*segment, |(name, _)| name);
            !INHERITED_SESSION_MARKERS.contains(&name)
        })
        .chain(["PROMPT_COMMAND/u", "PS0/u"])
        .collect::<Vec<_>>()
        .join(":")
}

fn title_env(id: &str, history: Option<&str>) -> Vec<(&'static str, String)> {
    match id {
        "bash" => {
            let mut env = vec![
                ("PROMPT_COMMAND", format!("{BASH_TITLE_HOOK}; {PS1_INPUT_MARK}")),
                ("PS0", r"\e]133;C\a".to_string()),
            ];
            if let Some(path) = history {
                env.push(("HISTFILE", path.replace('\\', "/")));
            }
            env
        }
        "cmd" => vec![("PROMPT", CMD_PROMPT.to_string())],
        _ if id.starts_with("wsl:") => {
            let mut wslenv = wslenv_without_markers(std::env::var("WSLENV").ok().as_deref());
            let mut env = vec![
                ("PROMPT_COMMAND", format!("{BASH_TITLE_HOOK}; {PS1_INPUT_MARK}")),
                ("PS0", r"\e]133;C\a".to_string()),
            ];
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

fn history_file(app: &AppHandle, tab: &str) -> Option<String> {
    let prepared = persist::tab_file(app, tab, "history").and_then(|path| {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("creating {} failed: {e}", parent.display()))?;
        }
        path.to_str()
            .map(str::to_string)
            .ok_or_else(|| "history path is not valid UTF-8".to_string())
    });
    match prepared {
        Ok(path) => Some(path),
        Err(e) => {
            applog::report("WARN", "pty", &format!("preparing shell history failed: {e}"));
            None
        }
    }
}

/// Folder where a new shell starts: the saved `cwd` when it is an existing drive folder, else the user's home.
/// A network path is refused before it is opened: a program can put one in `cwd` through the window title, and
/// opening it would send the user's credentials to that server.
fn start_dir(profile: &str, cwd: Option<&str>) -> Option<OsString> {
    let dir = match profile {
        "bash" | "cmd" => cwd.and_then(persist::windows_dir),
        _ => None,
    };
    dir.filter(|dir| Path::new(dir).is_dir())
        .map(OsString::from)
        .or_else(|| std::env::var_os("USERPROFILE"))
}

fn wsl_cd_args(cwd: Option<&str>) -> Vec<String> {
    match cwd {
        Some(dir) if dir.starts_with('/') => vec!["--cd".to_string(), dir.to_string()],
        _ => Vec::new(),
    }
}

/// Diagnostic log of what reaches each shell, for the first-character-lost bug (WORKLOG 2026-10-01); written only
/// while the Debug log setting is on.
const INPUT_DIAG_FILE: &str = "input-diag.log";
/// Whether `input-diag.log` is written: off until the settings are read, then the `debugLog` setting.
static INPUT_DIAG_ON: AtomicBool = AtomicBool::new(false);

/// Whether the settings `json` has the Debug log on; off when the field is missing, not a boolean or the JSON is invalid.
fn debug_log_on(json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(json)
        .ok()
        .and_then(|doc| doc.get("debugLog")?.as_bool())
        .unwrap_or(false)
}

/// Switches `input-diag.log` on or off to follow the Debug log setting of the settings `json` just read or saved.
pub(crate) fn follow_debug_setting(json: &str) {
    INPUT_DIAG_ON.store(debug_log_on(json), Ordering::Relaxed);
}
const INPUT_DIAG_MAX_BYTES: u64 = 1024 * 1024;
const ESCAPE_SEQUENCE_MAX: usize = 16;

fn control_name(byte: u8) -> String {
    match byte {
        b'\r' => "<CR>".to_string(),
        b'\n' => "<LF>".to_string(),
        b'\t' => "<TAB>".to_string(),
        0x7f => "<DEL>".to_string(),
        _ => format!("<C-{}>", char::from(byte + 0x60)),
    }
}

/// Bytes of the escape sequence that starts right after an ESC at `rest`: its introducer and, for CSI/SS3, up to
/// and including the final byte; a single following byte otherwise (Alt+key, or a lone ESC merged with a key).
fn escape_sequence(rest: &[u8]) -> &[u8] {
    let len = match rest.first() {
        Some(b'[') => rest
            .iter()
            .skip(1)
            .position(|byte| (0x40..=0x7e).contains(byte))
            .map_or(rest.len(), |at| at + 2),
        Some(b'O') => rest.len().min(2),
        Some(byte) if (0x20..0x7f).contains(byte) => 1,
        _ => 0,
    };
    &rest[..len.min(ESCAPE_SEQUENCE_MAX)]
}

/// Describes shell input without its text: control bytes by name, escape sequences literally, and every other
/// printable run as `·<byte count>`.
fn describe_input(data: &[u8]) -> String {
    let mut out = String::new();
    let mut run = 0usize;
    let mut i = 0;
    while i < data.len() {
        let byte = data[i];
        if byte >= 0x20 && byte != 0x7f {
            run += 1;
            i += 1;
            continue;
        }
        if run > 0 {
            out.push_str(&format!("·{run}"));
            run = 0;
        }
        if byte == 0x1b {
            let sequence = escape_sequence(&data[i + 1..]);
            out.push_str("<ESC>");
            out.push_str(&String::from_utf8_lossy(sequence));
            i += 1 + sequence.len();
        } else {
            out.push_str(&control_name(byte));
            i += 1;
        }
    }
    if run > 0 {
        out.push_str(&format!("·{run}"));
    }
    out
}

/// The whole lines in the newer half of `log`, cut on a byte search so a multi-byte character can never be split.
fn newest_half(log: &[u8]) -> &[u8] {
    let middle = log.len() / 2;
    let start = log[middle..].iter().position(|&byte| byte == b'\n').map_or(log.len(), |at| middle + at + 1);
    &log[start..]
}

/// Whether `data` holds only SGR mouse reports of motion with no button pressed (`ESC[<b;x;yM` with the motion bit
/// set and button bits 3) or of the wheel (bit 64). Claude Code asks for every mouse move and scroll; logging them
/// would push keystrokes out of the log.
fn is_mouse_noise(data: &[u8]) -> bool {
    let mut rest = data;
    while !rest.is_empty() {
        let Some(body) = rest.strip_prefix(b"\x1b[<") else {
            return false;
        };
        let Some(end) = body.iter().position(|&byte| byte == b'M' || byte == b'm') else {
            return false;
        };
        let fields: Vec<&[u8]> = body[..end].split(|&byte| byte == b';').collect();
        let button = std::str::from_utf8(fields[0]).ok().and_then(|text| text.parse::<u32>().ok());
        let digits = |field: &[u8]| !field.is_empty() && field.iter().all(u8::is_ascii_digit);
        let well_formed = fields.len() == 3 && fields.iter().all(|field| digits(field)) && body[end] == b'M';
        if !well_formed || !button.is_some_and(|b| b & 64 != 0 || (b & 32 != 0 && b & 3 == 3)) {
            return false;
        }
        rest = &body[end + 1..];
    }
    !data.is_empty()
}

/// Appends one line for a write of `data` to session `id` while the Debug log is on (bare mouse motion and wheel are
/// skipped); best effort, never fails the write.
fn log_input(app: &AppHandle, id: u32, data: &[u8]) {
    if !INPUT_DIAG_ON.load(Ordering::Relaxed) || is_mouse_noise(data) {
        return;
    }
    let Ok(path) = persist::root(app).map(|root| root.join(INPUT_DIAG_FILE)) else {
        return;
    };
    if fs::metadata(&path).is_ok_and(|meta| meta.len() > INPUT_DIAG_MAX_BYTES) {
        if let Ok(bytes) = fs::read(&path) {
            let _ = fs::write(&path, newest_half(&bytes));
        }
    }
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis());
    let line = format!("{millis} s{id} n{} {}\n", data.len(), describe_input(data));
    let _ = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut file| file.write_all(line.as_bytes()));
}

fn write_session(sessions: &Sessions, id: u32, data: &[u8]) -> Result<(), String> {
    let map = sessions.lock()?;
    let session = map.get(&id).ok_or_else(|| missing(id))?;
    session.input.send(data.to_vec()).map_err(|_| format!("session {id} no longer accepts input"))
}

/// Lists the shell profiles installed on this machine as `(id, label)` pairs:
/// Git Bash, then cmd, then one `wsl:<distro>` entry per WSL distribution. Async so the `wsl.exe` query
/// (up to `WSL_QUERY_TIMEOUT`) never holds the UI thread.
#[tauri::command(async)]
pub fn profiles() -> Vec<(String, String)> {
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

/// Closes the main window without raising a close request; the frontend calls it once its last tab
/// is gone and when the user confirms the close dialog, after saving the workspace.
#[tauri::command]
pub fn close_window(app: AppHandle) {
    close_main_window(&app);
}

/// Spawns the shell of `profile` for `tab` in a new PTY, streams its output over `on_output`, and returns the session id.
/// The shell starts in `cwd` when it is a safe existing directory and keeps its history in the tab's history file.
/// When the shell exits its code (0 included) is sent over `on_exit`; an unknown profile id is an error.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn pty_spawn(
    profile: String,
    tab: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_output: Channel<InvokeResponseBody>,
    on_exit: Channel<u32>,
    app: AppHandle,
    sessions: State<'_, Sessions>,
) -> Result<u32, String> {
    let started = Instant::now();
    let PtyPair { master, slave } = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;
    let reader = master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = master.take_writer().map_err(|e| e.to_string())?;

    let (program, mut args) = command_for(&profile)?;
    let cwd = cwd.filter(|dir| persist::is_safe_cwd(dir));
    if profile.starts_with("wsl:") {
        args.extend(wsl_cd_args(cwd.as_deref()));
    }
    let history = history_file(&app, &tab);
    let mut cmd = CommandBuilder::new(program);
    for name in INHERITED_SESSION_MARKERS.iter().chain(&INHERITED_DIR_VARS) {
        cmd.env_remove(name);
    }
    for arg in args {
        cmd.arg(arg);
    }
    cmd.env("TERM", "xterm-256color");
    // Lets the Claude Code hook script (claude.rs) tell which tab an event comes from, and which app
    // instance (installed or the `.dev` test build, each with its own data dir) must receive it.
    cmd.env("TM_TAB", &tab);
    match crate::claude::events_dir(&app) {
        Ok(dir) => {
            cmd.env("TM_EVENTS", dir);
        }
        Err(e) => applog::write("WARN", "pty", &format!("no Claude events dir for the hook: {e}")),
    }
    for (key, value) in title_env(&profile, history.as_deref()) {
        cmd.env(key, value);
    }
    if let Some(dir) = start_dir(&profile, cwd.as_deref()) {
        cmd.cwd(dir);
    }
    let child = slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(slave);
    if let Some(pid) = child.process_id() {
        if let Err(e) = crate::job::contain_shell(pid) {
            applog::write("ERROR", "pty", &format!("shell job assign failed profile={profile}: {e}"));
        }
    }

    let (tx, rx) = mpsc::channel();
    thread::spawn(move || read_loop(reader, tx));
    thread::spawn(move || flush_loop(rx, on_output));

    let id = sessions.next.fetch_add(1, Ordering::Relaxed);
    let (input, queue) = mpsc::channel();
    thread::spawn(move || write_loop(writer, queue, id));
    let killer = child.clone_killer();
    sessions.lock()?.insert(
        id,
        Session {
            master,
            input,
            killer,
        },
    );
    applog::write(
        "INFO",
        "pty",
        &format!("pty spawn session={id} profile={profile} ms={}", started.elapsed().as_millis()),
    );
    thread::spawn(move || wait_loop(child, id, app, on_exit));
    Ok(id)
}

/// Writes keyboard input to the PTY of session `id`, noting it (without its text) in the diagnostic log.
#[tauri::command(async)]
pub fn pty_write(app: AppHandle, id: u32, data: String, sessions: State<'_, Sessions>) -> Result<(), String> {
    log_input(&app, id, data.as_bytes());
    write_session(&sessions, id, data.as_bytes())
}

/// Types ` claude -r <session>` into the shell of session `id`; `session` must be a Claude session uuid.
/// The leading space absorbs the intermittent lost first character (open bug), and bash ignores it otherwise.
#[tauri::command]
pub fn claude_resume(app: AppHandle, id: u32, session: String, sessions: State<'_, Sessions>) -> Result<(), String> {
    if !persist::is_uuid(&session) {
        return Err("invalid Claude session id".to_string());
    }
    let command = format!(" claude -r {session}\r");
    log_input(&app, id, command.as_bytes());
    write_session(&sessions, id, command.as_bytes())
}

/// Whether `name` can be passed to `claude -w`: a worktree name (letters, digits, `.`, `_`, `-`,
/// starting with a letter or digit, at most 64 characters) or a pull request reference `#<digits>`.
fn is_worktree_name(name: &str) -> bool {
    if let Some(number) = name.strip_prefix('#') {
        return !number.is_empty() && number.len() <= 10 && number.chars().all(|c| c.is_ascii_digit());
    }
    let mut chars = name.chars();
    name.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Types ` claude -w "<name>"` into the shell of session `id`, starting Claude Code in a new git worktree
/// (or the worktree of pull request `#<n>`). The quotes keep a `#` from starting a bash comment.
#[tauri::command]
pub fn claude_worktree(app: AppHandle, id: u32, name: String, sessions: State<'_, Sessions>) -> Result<(), String> {
    if !is_worktree_name(&name) {
        return Err("invalid worktree name".to_string());
    }
    let command = format!(" claude -w \"{name}\"\r");
    log_input(&app, id, command.as_bytes());
    write_session(&sessions, id, command.as_bytes())
}

/// Whether `c` is a digit or a Latin letter, accented ones included. Other scripts are left out: Windows can turn some
/// of their letters into a quote or a backtick (U+02BA, U+02CB) when it converts text to the console code page.
fn is_latin_alphanumeric(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, 'À'..='Ö' | 'Ø'..='ö' | 'ø'..='ÿ')
}

/// Whether `name` can be passed to `claude -n` between double quotes: Latin letters, digits, spaces, `.`, `_` and `-`,
/// starting with a letter or digit, at most 64 characters. None of them is special inside quotes in a shell.
pub(crate) fn is_session_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.chars().count() <= 64
        && chars.next().is_some_and(is_latin_alphanumeric)
        && chars.all(|c| is_latin_alphanumeric(c) || matches!(c, ' ' | '.' | '_' | '-'))
}

/// Types ` claude -n "<name>"` into the shell of session `id`, starting a Claude Code session with that name.
#[tauri::command]
pub fn claude_named(app: AppHandle, id: u32, name: String, sessions: State<'_, Sessions>) -> Result<(), String> {
    if !is_session_name(&name) {
        return Err("invalid Claude session name".to_string());
    }
    let command = format!(" claude -n \"{name}\"\r");
    log_input(&app, id, command.as_bytes());
    write_session(&sessions, id, command.as_bytes())
}

/// Resizes the PTY of session `id` to `cols` x `rows`.
#[tauri::command]
pub fn pty_resize(id: u32, cols: u16, rows: u16, sessions: State<'_, Sessions>) -> Result<(), String> {
    let map = sessions.lock()?;
    let session = map.get(&id).ok_or_else(|| missing(id))?;
    session
        .master
        .resize(size(cols, rows))
        .map_err(|e| e.to_string())
}

/// Removes session `id` from the registry and kills its shell process.
#[tauri::command]
pub fn pty_kill(id: u32, sessions: State<'_, Sessions>) -> Result<(), String> {
    let mut session = sessions.lock()?.remove(&id).ok_or_else(|| missing(id))?;
    // portable-pty 0.9.0's Windows killer inverts TerminateProcess's result (Err on success),
    // so the result carries no signal; the app's kill-on-close job still reaps a survivor.
    let _ = session.killer.kill();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        debug_log_on, describe_input, follow_debug_setting, is_mouse_noise, newest_half, take_ready, CAP, FLUSH_MIN,
        INPUT_DIAG_ON,
    };
    use std::sync::atomic::Ordering;

    #[test]
    fn debug_log_on_only_for_a_true_debug_log_field() {
        assert!(debug_log_on(r#"{"debugLog":true,"scrollback":5000}"#));
        for json in [r#"{"debugLog":false}"#, r#"{"scrollback":5000}"#, r#"{"debugLog":"yes"}"#, r#"{"debugLog":1}"#, "not json", ""] {
            assert!(!debug_log_on(json), "{json}");
        }
    }

    #[test]
    fn follow_debug_setting_switches_the_input_log_on_and_off() {
        follow_debug_setting(r#"{"debugLog":true}"#);
        assert!(INPUT_DIAG_ON.load(Ordering::Relaxed));
        follow_debug_setting("not json");
        assert!(!INPUT_DIAG_ON.load(Ordering::Relaxed));
    }

    #[test]
    fn newest_half_keeps_whole_lines_and_never_splits_a_character() {
        let line = |n: usize| format!("{n} n{} \u{b7}{}\n", n * 7, n * 13);

        for count in 1..=12 {
            let input: String = (1..=count).map(line).collect();
            let actual = std::str::from_utf8(newest_half(input.as_bytes())).expect("never splits a character");
            assert!(actual.is_empty() || input.ends_with(actual), "{count} lines");
            assert!(actual.is_empty() || input[..input.len() - actual.len()].ends_with('\n'), "{count} lines");
        }
        let four: String = (1..=4).map(line).collect();
        assert!(newest_half(four.as_bytes()).len() <= four.len() / 2);
    }

    #[test]
    fn describe_input_names_controls_and_escapes_but_never_shows_typed_text() {
        let cases: [(&[u8], &str); 8] = [
            (b"echo hi\r", "\u{b7}7<CR>"),
            (b"\x1b[I", "<ESC>[I"),
            (b"\x1b", "<ESC>"),
            (b"\x1bhello", "<ESC>h\u{b7}4"),
            (b"\x03", "<C-c>"),
            (b"\x1b[200~paste\x1b[201~", "<ESC>[200~\u{b7}5<ESC>[201~"),
            (b"\x1bOA", "<ESC>OA"),
            ("señal\x7f".as_bytes(), "\u{b7}6<DEL>"),
        ];

        for (input, expected) in cases {
            assert_eq!(describe_input(input), expected, "{input:?}");
        }
    }

    #[test]
    fn is_mouse_noise_skips_bare_motion_and_wheel_and_keeps_clicks_keys_and_mixed_input() {
        let skipped: [&[u8]; 5] = [
            b"\x1b[<35;110;16M",
            b"\x1b[<43;1;1M",
            b"\x1b[<35;2;9M\x1b[<35;4;10M",
            b"\x1b[<64;109;39M",
            b"\x1b[<65;94;39M\x1b[<65;94;39M",
        ];
        let kept: [&[u8]; 7] = [
            b"\x1b[<0;10;5M",
            b"\x1b[<32;10;5M",
            b"\x1b[<35;10;5m",
            b"\x1b[<35;10;5Me",
            b"e\x1b[<35;10;5M",
            b"\x1b[<35;10M",
            b"",
        ];

        for input in skipped {
            assert!(is_mouse_noise(input), "{input:?} must be skipped");
        }
        for input in kept {
            assert!(!is_mouse_noise(input), "{input:?} must be logged");
        }
    }

    #[test]
    fn holds_small_buffer_while_not_idle() {
        let mut input_buf = vec![b'a'; FLUSH_MIN - 1];

        let actual = take_ready(&mut input_buf, false);

        assert!(actual.is_none());
        assert_eq!(input_buf.len(), FLUSH_MIN - 1);
    }

    #[test]
    fn flushes_at_threshold_without_idle() {
        let mut input_buf = vec![b'a'; FLUSH_MIN];

        let actual = take_ready(&mut input_buf, false);

        assert_eq!(actual.map(|chunk| chunk.len()), Some(FLUSH_MIN));
        assert!(input_buf.is_empty());
    }

    #[test]
    fn flushes_small_buffer_when_idle() {
        let mut input_buf = b"prompt$ ".to_vec();

        let actual = take_ready(&mut input_buf, true);

        assert_eq!(actual, Some(b"prompt$ ".to_vec()));
        assert!(input_buf.is_empty());
    }

    #[test]
    fn returns_none_for_empty_buffer_when_idle() {
        let mut input_buf = Vec::new();

        let actual = take_ready(&mut input_buf, true);

        assert!(actual.is_none());
    }

    #[test]
    fn splits_backlog_at_cap_and_keeps_order() {
        let mut input_buf: Vec<u8> = (0..(CAP + 10)).map(|i| (i % 251) as u8).collect();
        let expected_tail: Vec<u8> = input_buf[CAP..].to_vec();

        let actual_first = take_ready(&mut input_buf, false);
        let actual_rest = take_ready(&mut input_buf, true);

        assert_eq!(actual_first.map(|chunk| chunk.len()), Some(CAP));
        assert_eq!(actual_rest, Some(expected_tail));
        assert!(input_buf.is_empty());
    }
}

#[cfg(test)]
mod profile_tests {
    use super::{
        command_for, is_distro_name, is_session_name, is_worktree_name, output_within, parse_wsl_list, start_dir,
        title_env, wsl_cd_args, wslenv_without_markers, BASH,
        BASH_TITLE_HOOK, CREATE_NO_WINDOW, PS1_INPUT_MARK,
    };
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::time::{Duration, Instant};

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
    fn title_env_sets_hook_per_profile() {
        let input_history = Some("C:\\data\\tabs\\1.history");

        let actual_bash = title_env("bash", input_history);
        let actual_bash_keys: Vec<&str> = actual_bash.iter().map(|(key, _)| *key).collect();
        let actual_cmd: Vec<&str> = title_env("cmd", input_history).iter().map(|(key, _)| *key).collect();
        let actual_wsl = title_env("wsl:Ubuntu", input_history);
        let actual_other = title_env("unknown", input_history);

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

        let actual_bash = title_env("bash", None);
        let actual_wsl = title_env("wsl:Ubuntu", None);

        assert_eq!(actual_bash[0].1, expected);
        assert!(PS1_INPUT_MARK.starts_with("[[ $PS1 == *'133;B'* ]] ||"));
        assert!(actual_wsl.iter().any(|(key, value)| *key == "PROMPT_COMMAND" && *value == expected));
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

        assert_eq!(actual.map(|_| ()).unwrap_err().kind(), std::io::ErrorKind::TimedOut);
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
    fn is_worktree_name_accepts_names_and_pr_numbers_only() {
        for name in ["feature-x", "fix_1.2", "a", "#1234"] {
            assert!(is_worktree_name(name), "{name}");
        }
        for name in ["", "-x", "#", "#12a", "a b", "x;rm", "x\"y", "../x", "$(id)", &"a".repeat(65)] {
            assert!(!is_worktree_name(name), "{name}");
        }
    }

    #[test]
    fn is_session_name_accepts_plain_names_and_nothing_a_shell_could_read_inside_quotes() {
        for name in ["API demo", "Migración ñandú", "v1.2_final-3", "7", &"é".repeat(64)] {
            assert!(is_session_name(name), "{name}");
        }
        for name in ["", " a", "-a", ".a", "a\"b", "a$b", "a`b", "a\\b", "a!b", "a%b", "a\nb", "a\u{7f}", &"a".repeat(65)] {
            assert!(!is_session_name(name), "{name}");
        }
        // Letters that Windows turns into a quote and a backtick in code page 1252, and the signs between the accents.
        for name in ["a\u{2ba}", "a\u{2cb}", "a×b", "a÷b"] {
            assert!(!is_session_name(name), "{name}");
        }
    }

    #[test]
    fn title_env_without_history_skips_histfile() {
        let actual: Vec<&str> = title_env("bash", None).iter().map(|(key, _)| *key).collect();

        assert_eq!(actual, vec!["PROMPT_COMMAND", "PS0"]);
    }

    #[test]
    fn bash_title_hook_reports_exit_before_title() {
        assert!(BASH_TITLE_HOOK.starts_with("__tm_x=$?; history -a;"));
        assert!(BASH_TITLE_HOOK.contains("133;D;"));
        assert!(BASH_TITLE_HOOK.contains("TM|%s|%s"));
    }

    #[test]
    fn bash_title_hook_reports_a_cd_on_the_command_line_and_keeps_the_exit_status() {
        let script = r#"cd /c; false; eval "$TM_HOOK"; cd /c/Windows && echo RUN; x=$(cd /c && pwd); cd /nope 2>/dev/null; echo "status=$? x=$x"; echo SAME"#;
        let mut bash = Command::new(BASH);
        bash.args(["-c", script]).env("TM_HOOK", BASH_TITLE_HOOK).creation_flags(CREATE_NO_WINDOW);

        let output = output_within(&mut bash, Duration::from_secs(10)).unwrap();
        let actual = String::from_utf8_lossy(&output.stdout);

        assert!(actual.contains("\x1b]133;D;1\x07"), "exit code reported: {actual:?}");
        assert!(actual.contains("TM|/c/Windows|\x07RUN"), "cwd reported before the command: {actual:?}");
        assert!(actual.contains("RUN\nstatus=1 x=/c\nSAME"), "cd status kept, subshell silent: {actual:?}");
        // `shell-prompt.ts` tells a prompt from a `cd` by this: only the prompt adds the mark after the title.
        let prompt_title = actual.find("TM|/c|\x07").expect("prompt title");
        assert!(actual[prompt_title..].starts_with("TM|/c|\x07\x1b]133;D;1\x07\x1b]133;A\x07"), "{actual:?}");
        assert_eq!(actual.matches("\x1b]133;A\x07").count(), 1, "a cd prints no prompt mark: {actual:?}");
    }

    #[test]
    fn bash_title_hook_strips_control_characters_from_the_branch_and_the_folder() {
        let dir = std::env::temp_dir().join(format!("tm-prompt-hook-{}-a\u{9b}ñ", std::process::id()));
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".git").join("HEAD"), "ref: refs/heads/ma\u{f1}ana\x1b]0;x\x07\u{9b}2J\n").unwrap();
        let mut bash = Command::new(BASH);
        bash.args(["-c", r#"cd "$TM_DIR" && eval "$TM_HOOK""#])
            .env("TM_DIR", &dir)
            .env("TM_HOOK", BASH_TITLE_HOOK)
            .env("LC_ALL", "C.UTF-8")
            .creation_flags(CREATE_NO_WINDOW);

        let output = output_within(&mut bash, Duration::from_secs(10)).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let actual = String::from_utf8_lossy(&output.stdout);

        assert!(actual.contains("-a\u{f1}|ma\u{f1}ana]0;x2J\x07\x1b]133;D;0\x07"), "{actual:?}");
        assert!(!actual.contains('\u{9b}'), "{actual:?}");
    }

    #[test]
    fn start_dir_opens_an_existing_drive_folder_and_never_a_network_path() {
        let home = std::env::var_os("USERPROFILE");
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
}
