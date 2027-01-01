use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtyPair, PtySize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

use crate::{applog, persist, platform, profiles};

const READ_BUF: usize = 16 * 1024;
const FLUSH_MIN: usize = 4096;
const IDLE: Duration = Duration::from_millis(5);
const MAIN_WINDOW: &str = "main";
/// Deletes the line, whatever was typed and wherever its cursor is; the `i` is for the command mode of vi, to type again.
const CLEAR_LINE: &str = "\x0b\x15\x1b0Di\x15";
/// Chunks read from a terminal that may wait for the window; past them the terminal is not read, and its program waits.
const READ_AHEAD: usize = 16;
/// Most output the window may hold without having drawn it (see `Backlog`).
const BACKLOG_MAX: usize = 1024 * 1024;
/// How long what a shell printed before it failed may take to be shown. The interface closes the tab of one that ended
/// with 0, and keeps the others open to show the error.
const LAST_OUTPUT: Duration = Duration::from_millis(100);

#[derive(Default)]
struct Held {
    bytes: usize,
    ended: bool,
}

/// The output sent to the window that it has not drawn yet. A program that prints faster than the window draws would
/// otherwise fill the memory, and go on scrolling long after it ended.
#[derive(Default)]
struct Backlog {
    held: Mutex<Held>,
    changed: Condvar,
}

impl Backlog {
    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Counts `sent` more bytes, once the window holds no more than `BACKLOG_MAX` or the session ended.
    fn add(&self, sent: usize) {
        let mut held = self.held();
        while held.bytes > BACKLOG_MAX && !held.ended {
            held = self.changed.wait(held).unwrap_or_else(PoisonError::into_inner);
        }
        held.bytes += sent;
    }

    fn drawn(&self, bytes: usize) {
        let mut held = self.held();
        held.bytes = held.bytes.saturating_sub(bytes);
        self.changed.notify_one();
    }

    /// The shell ended or its tab was closed: the little that is left to send waits for nothing.
    fn end(&self) {
        self.held().ended = true;
        self.changed.notify_one();
    }
}

/// Prompt hook: reports the exit code, the cwd and the branch. On its first run it defines `__tm_title`
/// and wraps `cd`, `pushd` and `popd` (each unless the user already defined that function) so a
/// directory change mid-line (`cd X && claude`) is reported at once. Only directory changes pay for it,
/// and never in a subshell, whose cwd is not the shell's and whose output may be captured.
/// Control characters are dropped from what it prints: a `.git/HEAD` or a folder name from someone else could
/// carry escape sequences. The branch keeps printable characters only. The folder must stay a real path, so it loses
/// only control characters: in the C locale, or after an invalid byte, bash does not see C1 (U+0080-U+009F) as one.
/// The branch loses its `|` too, so that the last one of the title is always the one before it.
/// In a git worktree or a submodule `.git` is a file that says where the real one is. One that says another computer is
/// not followed: on Windows that alone would send it the credentials of the user.
pub(crate) const BASH_TITLE_HOOK: &str = r#"__tm_x=$?; history -a; [[ -n $__tm_t ]] || { __tm_t=1; __tm_title() { local d=$PWD g= h=; while [ -n "$d" ]; do g=$d/.git; [ -f "$g" ] && { read -r g < "$g"; g=${g#gitdir: }; [[ $g != [/\\][/\\]* ]] || break; [[ $g == /* || $g == ?:/* ]] || g=$d/$g; }; [ -f "$g/HEAD" ] && { read -r h < "$g/HEAD"; break; }; d=${d%/*}; done; case $h in 'ref: refs/heads/'*) h=${h#ref: refs/heads/};; *) h=${h:0:7};; esac; __tm_b=${h//[^[:print:]]/}; printf '\033]0;TM|%s|%s\007' "${PWD//[[:cntrl:]]/}" "${__tm_b//|/}"; }; for __tm_c in cd pushd popd; do declare -F $__tm_c >/dev/null || eval "$__tm_c() { builtin $__tm_c \"\$@\" || return; (( BASH_SUBSHELL )) || __tm_title; }"; done; }; __tm_title; printf '\033]133;D;%s\007\033]133;A\007' "$__tm_x""#;
pub(crate) const PS1_INPUT_MARK: &str = r"[[ $PS1 == *'133;B'* ]] || PS1+='\[\e]133;B\a\]'";
/// Variables of the Claude session that started the app, which its shells must not inherit.
pub(crate) const INHERITED_SESSION_MARKERS: [&str; 10] = [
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
/// The terminal the app was started from, which is not the one its shells run in.
const INHERITED_TERMINAL_VARS: [&str; 2] = ["TERM_PROGRAM", "TERM_PROGRAM_VERSION"];

/// A PTY input write or output send that takes this long is logged: the shell or the webview is not keeping up.
const SLOW_PTY_WAIT: Duration = Duration::from_millis(500);

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Input queue of the session's writer thread, so a shell that stops reading never blocks a command.
    input: Sender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// Set when nothing more is to be shown: the user closed the tab, or its shell ended (see `read_loop`).
    closed: Arc<AtomicBool>,
    backlog: Arc<Backlog>,
    /// The shell profile it runs.
    profile: String,
}

/// Writes queued input to the PTY in order until the session is removed or a write fails, noting it (without its text) in
/// the diagnostic log.
fn write_loop(mut writer: Box<dyn Write + Send>, queue: Receiver<Vec<u8>>, id: u32, app: &AppHandle) {
    for data in queue {
        log_input(app, id, &data);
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
        Some(std::mem::take(buf))
    } else {
        None
    }
}

/// Sends what the terminal prints to `tx` until the terminal ends. Once it is `closed`, it only drains it: on Linux a
/// program that the shell left behind lives on, and its output has nowhere to be shown.
fn read_loop(mut reader: impl Read, tx: SyncSender<Vec<u8>>, closed: &AtomicBool) {
    let mut chunk = vec![0u8; READ_BUF];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(_) if closed.load(Ordering::Relaxed) => {}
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

fn flush_loop(rx: Receiver<Vec<u8>>, on_output: Channel<InvokeResponseBody>, backlog: &Backlog) {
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
        if let Some(chunk) = take_ready(&mut buf, idle) {
            backlog.add(chunk.len());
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
    let Some(session) = app.state::<Sessions>().lock().ok().and_then(|mut map| map.remove(&id)) else {
        return;
    };
    let closed = Arc::clone(&session.closed);
    session.backlog.end();
    drop(session);
    // So that the error comes after it, and what a job left behind prints later does not hide it.
    if status.exit_code() != 0 {
        thread::sleep(LAST_OUTPUT);
    }
    closed.store(true, Ordering::Relaxed);
    applog::write("INFO", "pty", &format!("pty exit session={id} code={}", status.exit_code()));
    if let Err(e) = on_exit.send(status.exit_code()) {
        applog::report("WARN", "pty", &format!("pty exit channel send failed: {e}"));
    }
}

const BASH_PROMPT: &str = include_str!("prompt.bash");

/// The variables that make a bash report its prompt, folder, branch and commands (see `BASH_TITLE_HOOK`). `options` asks
/// for more: `c` for the prompt of the app, `v` to start the Python environments the user knows (see `prompt.bash`).
pub(crate) fn bash_marks(options: &str) -> Vec<(&'static str, String)> {
    const COMMAND_MARK: &str = r"\e]133;C\a";
    let options: String = options.chars().filter(|option| "cv".contains(*option)).collect();
    if options.is_empty() {
        return vec![("PROMPT_COMMAND", format!("{BASH_TITLE_HOOK}; {PS1_INPUT_MARK}")), ("PS0", COMMAND_MARK.to_string())];
    }
    // Without its comments, which a shell can have off.
    let prompt: Vec<&str> = BASH_PROMPT.lines().filter(|line| !line.trim_start().starts_with('#')).collect();
    vec![
        ("PROMPT_COMMAND", format!("{BASH_TITLE_HOOK}\n{}\n{PS1_INPUT_MARK}", prompt.join("\n"))),
        // Ends the bold of the typed command.
        ("PS0", format!(r"\e[0m{COMMAND_MARK}")),
        ("__tm_opt", options),
    ]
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

/// Lists the shell profiles installed on this machine as `(id, label)` pairs, the default first. Async so the
/// `wsl.exe` query of Windows (up to 15 s) never holds the UI thread.
#[tauri::command(async)]
pub fn profiles() -> Vec<(String, String)> {
    platform::profiles()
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
    prompt: String,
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
    let writer = platform::pty_writer(master.as_ref())?;

    let cwd = cwd.filter(|dir| persist::is_safe_cwd(dir));
    let (program, args) = platform::shell_command(&profile, cwd.as_deref())?;
    let history = history_file(&app, &tab);
    let mut cmd = CommandBuilder::new(program);
    let inherited = INHERITED_SESSION_MARKERS.iter().chain(&INHERITED_DIR_VARS).chain(&INHERITED_TERMINAL_VARS);
    for name in inherited.chain(platform::app_only_vars()) {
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
    for (key, value) in platform::shell_env(&profile, history.as_deref(), &prompt) {
        cmd.env(key, value);
    }
    if let Some(dir) = platform::start_dir(&profile, cwd.as_deref()) {
        cmd.cwd(dir);
    }
    let child = slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(slave);
    if let Some(pid) = child.process_id() {
        if let Err(e) = platform::contain_shell(pid) {
            applog::write("ERROR", "pty", &format!("shell job assign failed profile={profile}: {e}"));
        }
    }

    let (tx, rx) = mpsc::sync_channel(READ_AHEAD);
    let closed = Arc::new(AtomicBool::new(false));
    let backlog = Arc::new(Backlog::default());
    let tab_closed = Arc::clone(&closed);
    thread::spawn(move || read_loop(reader, tx, &tab_closed));
    let held = Arc::clone(&backlog);
    thread::spawn(move || flush_loop(rx, on_output, &held));

    let id = sessions.next.fetch_add(1, Ordering::Relaxed);
    let (input, queue) = mpsc::channel();
    let logging = app.clone();
    thread::spawn(move || write_loop(writer, queue, id, &logging));
    let killer = child.clone_killer();
    sessions.lock()?.insert(
        id,
        Session {
            master,
            input,
            killer,
            closed,
            backlog,
            profile: profile.clone(),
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

/// Queues keyboard input for the PTY of session `id` (see `write_loop`). Not `async`: with every worker waiting for a slow
/// disk no tab would take a key.
#[tauri::command]
pub fn pty_write(id: u32, data: String, sessions: State<'_, Sessions>) -> Result<(), String> {
    write_session(&sessions, id, data.as_bytes())
}

/// Types `claude <args>` into the shell of session `id`, in place of what was being typed, for the Claude Code profile of
/// the Claude session `like` (see `profiles::command_line`).
fn type_claude(sessions: &Sessions, id: u32, like: Option<&str>, args: &str) -> Result<(), String> {
    let shell = sessions.lock()?.get(&id).ok_or_else(|| missing(id))?.profile.clone();
    let mut command = profiles::command_line(&shell, like.filter(|session| persist::is_uuid(session)), args)?;
    // Those keys mean nothing to cmd.
    if shell != "cmd" {
        command.insert_str(0, CLEAR_LINE);
    }
    write_session(sessions, id, command.as_bytes())
}

/// Types `claude -r <session>` into the shell of session `id`; `session` must be a Claude session uuid.
#[tauri::command(async)]
pub fn claude_resume(id: u32, session: String, sessions: State<'_, Sessions>) -> Result<(), String> {
    if !persist::is_uuid(&session) {
        return Err("invalid Claude session id".to_string());
    }
    type_claude(&sessions, id, Some(&session), &format!("-r {session}"))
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

/// Types `claude -w "<name>"` into the shell of session `id`, starting Claude Code in a new git worktree
/// (or the worktree of pull request `#<n>`), with the profile of the Claude session `like`. The quotes keep a `#` from
/// starting a bash comment.
#[tauri::command(async)]
pub fn claude_worktree(
    id: u32,
    name: String,
    like: Option<String>,
    sessions: State<'_, Sessions>,
) -> Result<(), String> {
    if !is_worktree_name(&name) {
        return Err("invalid worktree name".to_string());
    }
    type_claude(&sessions, id, like.as_deref(), &format!("-w \"{name}\""))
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

/// Types `claude -n "<name>"` into the shell of session `id`, starting a Claude Code session with that name and the profile
/// of the Claude session `like`.
#[tauri::command(async)]
pub fn claude_named(
    id: u32,
    name: String,
    like: Option<String>,
    sessions: State<'_, Sessions>,
) -> Result<(), String> {
    if !is_session_name(&name) {
        return Err("invalid Claude session name".to_string());
    }
    type_claude(&sessions, id, like.as_deref(), &format!("-n \"{name}\""))
}

/// The window drew `bytes` of the output of session `id` (see `Backlog`). A session that ended waits for nothing.
#[tauri::command]
pub fn pty_ack(id: u32, bytes: usize, sessions: State<'_, Sessions>) -> Result<(), String> {
    if let Some(session) = sessions.lock()?.get(&id) {
        session.backlog.drawn(bytes);
    }
    Ok(())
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
#[tauri::command(async)]
pub fn pty_kill(id: u32, sessions: State<'_, Sessions>) -> Result<(), String> {
    let mut session = sessions.lock()?.remove(&id).ok_or_else(|| missing(id))?;
    session.closed.store(true, Ordering::Relaxed);
    session.backlog.end();
    // portable-pty 0.9.0's Windows killer inverts TerminateProcess's result (Err on success),
    // so the result carries no signal; the app's kill-on-close job still reaps a survivor.
    // On Linux it is a SIGHUP, which bash passes to its jobs.
    let _ = session.killer.kill();
    Ok(())
}

/// Ends the shell of every session as `pty_kill` does, before the app ends. For Linux: a bash that finds its terminal
/// closed before the hangup signal reaches it leaves its background jobs running. On Windows the app's job ends them.
pub(crate) fn end_shells(sessions: &Sessions) {
    match sessions.lock() {
        Ok(mut map) => {
            for (_, mut session) in map.drain() {
                let _ = session.killer.kill();
            }
        }
        Err(e) => applog::report("WARN", "pty", &format!("ending the shells failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        debug_log_on, describe_input, follow_debug_setting, is_mouse_noise, newest_half, read_loop, take_ready, Backlog,
        BACKLOG_MAX, FLUSH_MIN, INPUT_DIAG_ON,
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn read_loop_sends_the_output_only_while_the_tab_is_open() {
        for (closed, expected) in [(false, vec![b"text".to_vec()]), (true, Vec::new())] {
            let (tx, rx) = mpsc::sync_channel(1);

            read_loop(&b"text"[..], tx, &AtomicBool::new(closed));

            assert_eq!(rx.iter().collect::<Vec<_>>(), expected, "closed={closed}");
        }
    }

    #[test]
    fn output_waits_while_the_window_holds_too_much_of_it() {
        for release in [|backlog: &Backlog| backlog.drawn(1), Backlog::end] {
            let backlog = Arc::new(Backlog::default());
            backlog.add(BACKLOG_MAX + 1);
            let (tx, rx) = mpsc::channel();
            let sender = Arc::clone(&backlog);
            thread::spawn(move || {
                sender.add(1);
                tx.send(()).unwrap();
            });

            assert!(rx.recv_timeout(Duration::from_millis(50)).is_err(), "sent more than the window can hold");
            release(&backlog);
            assert!(rx.recv_timeout(Duration::from_secs(10)).is_ok(), "never went on");
        }
    }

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
}

#[cfg(test)]
mod profile_tests {
    use super::{is_session_name, is_worktree_name, BASH_TITLE_HOOK};
    use crate::platform::BASH;
    use std::process::Command;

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
    fn bash_title_hook_reports_exit_before_title() {
        assert!(BASH_TITLE_HOOK.starts_with("__tm_x=$?; history -a;"));
        assert!(BASH_TITLE_HOOK.contains("133;D;"));
        assert!(BASH_TITLE_HOOK.contains("TM|%s|%s"));
    }

    #[test]
    fn bash_title_hook_reports_a_cd_on_the_command_line_and_keeps_the_exit_status() {
        let (first, second) = if cfg!(windows) { ("/c", "/c/Windows") } else { ("/usr", "/usr/bin") };
        let script = r#"cd "$TM_FIRST"; false; eval "$TM_HOOK"; cd "$TM_SECOND" && echo RUN; x=$(cd "$TM_FIRST" && pwd); cd /nope 2>/dev/null; echo "status=$? x=$x"; echo SAME"#;
        let mut bash = Command::new(BASH);
        bash.args(["-c", script]).env("TM_HOOK", BASH_TITLE_HOOK).env("TM_FIRST", first).env("TM_SECOND", second);

        let output = bash.output().unwrap();
        let actual = String::from_utf8_lossy(&output.stdout);

        assert!(actual.contains("\x1b]133;D;1\x07"), "exit code reported: {actual:?}");
        assert!(actual.contains(&format!("TM|{second}|\x07RUN")), "cwd reported before the command: {actual:?}");
        assert!(actual.contains(&format!("RUN\nstatus=1 x={first}\nSAME")), "cd status kept, subshell silent: {actual:?}");
        // `shell-prompt.ts` tells a prompt from a `cd` by this: only the prompt adds the mark after the title.
        let title = format!("TM|{first}|\x07");
        let prompt_title = actual.find(&title).expect("prompt title");
        assert!(actual[prompt_title..].starts_with(&format!("{title}\x1b]133;D;1\x07\x1b]133;A\x07")), "{actual:?}");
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
            .env("LC_ALL", "C.UTF-8");

        let output = bash.output().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let actual = String::from_utf8_lossy(&output.stdout);

        assert!(actual.contains("-a\u{f1}|ma\u{f1}ana]0;x2J\x07\x1b]133;D;0\x07"), "{actual:?}");
        assert!(!actual.contains('\u{9b}'), "{actual:?}");
    }

    #[test]
    fn bash_title_hook_reports_the_branch_of_a_worktree() {
        let root = std::env::temp_dir().join(format!("tm-worktree-{}", std::process::id()));
        for (name, link) in [("near", "../main/.git/worktrees/near".to_string()), ("far", root.join("main/.git/worktrees/far").to_string_lossy().replace('\\', "/"))] {
            let real = root.join("main/.git/worktrees").join(name);
            std::fs::create_dir_all(&real).unwrap();
            std::fs::write(real.join("HEAD"), format!("ref: refs/heads/{name}|x\n")).unwrap();
            std::fs::create_dir_all(root.join(name).join("src")).unwrap();
            std::fs::write(root.join(name).join(".git"), format!("gitdir: {link}\n")).unwrap();
        }
        let script = r#"cd "$TM_DIR/near/src"; eval "$TM_HOOK"; cd "$TM_DIR/far""#;
        let output = Command::new(BASH).args(["-c", script]).env("TM_DIR", &root).env("TM_HOOK", BASH_TITLE_HOOK).output().unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        let actual = String::from_utf8_lossy(&output.stdout);

        assert!(actual.contains("/near/src|nearx\x07") && actual.contains("/far|farx\x07"), "{actual:?}");
    }

    #[test]
    #[cfg(unix)]
    fn bash_title_hook_does_not_follow_a_repository_to_another_computer() {
        let root = std::env::temp_dir().join(format!("tm-far-git-{}", std::process::id()));
        std::fs::create_dir_all(root.join("real")).unwrap();
        std::fs::write(root.join("real").join("HEAD"), "ref: refs/heads/followed\n").unwrap();
        // On Linux `//x` is `/x`, so a branch here means that the path was read.
        std::fs::write(root.join(".git"), format!("gitdir: /{}\n", root.join("real").display())).unwrap();
        let script = r#"cd "$TM_DIR"; eval "$TM_HOOK""#;
        let output = Command::new(BASH).args(["-c", script]).env("TM_DIR", &root).env("TM_HOOK", BASH_TITLE_HOOK).output().unwrap();
        std::fs::remove_dir_all(&root).unwrap();

        assert!(!String::from_utf8_lossy(&output.stdout).contains("followed"));
    }

    /// What a bash prints that runs `script` with the prompt of `options` in `$TM_PROMPT`.
    fn prompt_output(options: &str, dir: &std::path::Path, script: &str) -> String {
        let command = super::bash_marks(options).remove(0).1;
        let output = Command::new(BASH)
            .args(["--norc", "-c", script])
            .env("TM_PROMPT", command)
            .env("__tm_opt", options)
            .env("TM_DIR", dir)
            .env("HOME", dir)
            .env("LC_ALL", "C.UTF-8")
            .env_remove("VIRTUAL_ENV")
            .env_remove("CONDA_DEFAULT_ENV")
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr)
    }

    #[cfg(unix)]
    #[test]
    fn prompt_starts_the_environment_of_the_folder_and_ends_it_on_leaving() {
        let home = std::env::temp_dir().join(format!("tm-prompt-venv-{}", std::process::id()));
        let venv = home.join("app/.venv");
        std::fs::create_dir_all(venv.join("bin")).unwrap();
        std::fs::create_dir_all(home.join("app/src")).unwrap();
        std::fs::write(venv.join("pyvenv.cfg"), "version = 3.10.1\n").unwrap();
        let script = r#"
            TM_EVENTS=$TM_DIR/claude-events
            show() { eval "$TM_PROMPT"; [[ $PATH == *"$TM_DIR/app/.venv/bin"* ]] && p=on || p=off; echo "$1 ${VIRTUAL_ENV#"$TM_DIR/"} $p" >&3; }
            exec 3>&1 >/dev/null
            before=$PATH
            cd "$TM_DIR/app/src"; show unknown
            VIRTUAL_ENV=$TM_DIR/other; show other
            unset VIRTUAL_ENV; show still-unknown
            VIRTUAL_ENV=$TM_DIR/app/.venv; show by-hand; show again-by-hand
            unset VIRTUAL_ENV; show ended-by-hand
            cd "$TM_DIR"; show home
            cd app/src; show inside
            cd "$TM_DIR"; show left
            [[ $PATH == "$before" ]] && echo same-path >&3
            cd app; show again
            deactivate; show ended
            show still-ended
            cd ..; show out
            cd app; show back
            cat "$TM_DIR/python-envs" >&3
        "#;

        let actual = prompt_output("cv", &home, script);

        std::fs::remove_dir_all(&home).unwrap();
        let expected = "unknown  off\nother other off\nstill-unknown  off\nby-hand app/.venv off\nagain-by-hand app/.venv off\nended-by-hand  off\nhome  off\ninside app/.venv on\nleft  off\nsame-path\nagain app/.venv on\nended  off\nstill-ended  off\nout  off\nback app/.venv on\n";
        assert_eq!(actual, format!("{expected}{}\n", venv.display()));
    }

    #[cfg(unix)]
    #[test]
    fn prompt_shows_the_folder_and_the_branch_as_text_only() {
        let home = std::env::temp_dir().join(format!("tm-prompt-text-{}", std::process::id()));
        let dir = home.join("$(echo no)`echo no`");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".git/HEAD"), "ref: refs/heads/$(echo${IFS}no)\n").unwrap();
        let script = r#"cd "$TM_DIR"/*/; (exit 3); eval "$TM_PROMPT"; printf '%s' "${PS1@P}""#;

        let actual = prompt_output("c", &home, script);

        std::fs::remove_dir_all(&home).unwrap();
        let shown = "\x1b]7771;P\x07\x1b[2m~/$(echo no)`echo no` git:($(echo${IFS}no))\n\x1b[0;1;31m❯";
        assert!(actual.contains(shown), "{actual:?}");
        assert!(actual.contains("\x1b]7771;E|||||"), "{actual:?}");
        assert!(actual.ends_with("\x1b]133;B\x07"), "{actual:?}");
    }
}
