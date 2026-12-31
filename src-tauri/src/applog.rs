use std::fs::{self, OpenOptions};
use std::io::Write;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError, TryLockError};
use std::time::{Duration, Instant};

use crate::platform;

const LOG_FILE: &str = "app.log";
/// Verbose trace the user switches on in the settings dialog; never written while that setting is off.
const DEBUG_FILE: &str = "debug.log";
const DEBUG_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// Log file size, in bytes, above which the next append first drops its older half.
const MAX_BYTES: u64 = 1024 * 1024;
/// Time the process gets to exit on its own after the main window is destroyed.
const WATCHDOG_DELAY: Duration = Duration::from_secs(3);
const MAX_AREA_CHARS: usize = 32;
const MAX_MESSAGE_CHARS: usize = 2000;
/// A command that blocks the UI thread longer than this is logged: a sync Tauri command runs on that thread.
const SLOW_COMMAND: Duration = Duration::from_millis(150);
const HANG_POLL: Duration = Duration::from_millis(500);
/// Polls between two resource samples (500 ms each): five minutes.
const STATS_EVERY_POLLS: u32 = 600;
/// Recent UI-thread commands kept in memory for the hang report (the flight recorder).
const RECENT_COMMANDS: usize = 64;
/// Commands listed in a hang report.
const HANG_REPORT_COMMANDS: usize = 20;
/// While hung, the monitor repeats its report this often (in polls).
const HANG_REPEAT_POLLS: u32 = 20;
/// A hang-monitor poll this late means the whole process was frozen (system sleep or Modern Standby): a stalled
/// webview or UI thread never delays this thread.
const SUSPEND_GAP: Duration = Duration::from_secs(2);
/// How long after a detected resume a webview `lag` line is still attributed to that suspension (the webview's
/// lag timer and the monitor wake up in either order).
const SUSPEND_GRACE: Duration = Duration::from_secs(10);

static DIR: OnceLock<PathBuf> = OnceLock::new();
static WRITER: Mutex<()> = Mutex::new(());
static START: OnceLock<Instant> = OnceLock::new();
/// The slowest recent sync command (name, milliseconds), reported when the window turns out to have hung.
static LAST_SLOW: Mutex<Option<(String, u128)>> = Mutex::new(None);
/// The command the UI thread is inside right now, with its start; the hang monitor names it while the window is hung.
static CURRENT: Mutex<Option<(String, Instant)>> = Mutex::new(None);
/// Flight recorder: the last commands that ran, newest last, as `name ms @time`.
static RECENT: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
/// When the hang monitor last polled and when it last saw the process resume from a suspension.
static MONITOR: Mutex<MonitorClock> = Mutex::new(MonitorClock { last_poll: None, last_resume: None });

struct MonitorClock {
    last_poll: Option<Instant>,
    last_resume: Option<Instant>,
}

/// Whether the process is, or just was, suspended at `now`: the monitor is overdue (it has not run since the
/// process woke up) or it saw a resume within `SUSPEND_GRACE`.
fn during_suspend(now: Instant, clock: &MonitorClock) -> bool {
    let overdue = clock.last_poll.is_some_and(|poll| now.saturating_duration_since(poll) >= SUSPEND_GAP);
    let just_resumed = clock.last_resume.is_some_and(|resume| now.saturating_duration_since(resume) <= SUSPEND_GRACE);
    overdue || just_resumed
}

/// Records one monitor poll that slept `slept` (asked for `HANG_POLL`) and logs a suspension when it overslept.
fn note_poll(now: Instant, slept: Duration) {
    let suspended = slept >= SUSPEND_GAP;
    {
        let mut clock = MONITOR.lock().unwrap_or_else(PoisonError::into_inner);
        clock.last_poll = Some(now);
        if suspended {
            clock.last_resume = Some(now);
        }
    }
    if suspended {
        write("INFO", "suspend", &format!("process suspended ~{} ms (system sleep or standby)", slept.as_millis()));
    }
}

/// A local date and time, laid out as the SYSTEMTIME that Windows fills.
#[repr(C)]
#[derive(Default)]
pub(crate) struct LocalTime {
    pub(crate) year: u16,
    pub(crate) month: u16,
    pub(crate) day_of_week: u16,
    pub(crate) day: u16,
    pub(crate) hour: u16,
    pub(crate) minute: u16,
    pub(crate) second: u16,
    pub(crate) milliseconds: u16,
}

/// Records the process start instant that `app_ready` measures startup against.
pub(crate) fn mark_start() {
    let _ = START.set(Instant::now());
}

/// Sets the directory holding `app.log`; until it is set every write is a no-op.
pub(crate) fn set_dir(dir: PathBuf) {
    let _ = DIR.set(dir);
}

fn iso_local(time: &LocalTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}",
        time.year, time.month, time.day, time.hour, time.minute, time.second, time.milliseconds
    )
}

fn format_line(ts: &str, level: &str, area: &str, message: &str) -> String {
    format!("{ts} {level} {area} {message}").replace(['\r', '\n'], " ")
}

fn rotated(bytes: &[u8]) -> &[u8] {
    let half = bytes.len() / 2;
    match bytes[half..].iter().position(|&b| b == b'\n') {
        Some(i) => &bytes[half + i + 1..],
        None => &[],
    }
}

fn append_line(path: &Path, line: &str, max_bytes: u64) {
    if fs::metadata(path).is_ok_and(|m| m.len() > max_bytes) {
        if let Ok(bytes) = fs::read(path) {
            let _ = fs::write(path, rotated(&bytes));
        }
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

fn line_now(level: &str, area: &str, message: &str) -> String {
    format_line(&iso_local(&platform::local_time()), level, area, message)
}

/// Appends one line to `app.log`, waiting for any concurrent writer.
pub(crate) fn write(level: &str, area: &str, message: &str) {
    let Some(dir) = DIR.get() else {
        return;
    };
    let _guard = WRITER.lock().unwrap_or_else(PoisonError::into_inner);
    append_line(&dir.join(LOG_FILE), &line_now(level, area, message), MAX_BYTES);
}

fn try_write(level: &str, area: &str, message: &str) {
    let Some(dir) = DIR.get() else {
        return;
    };
    let _guard = match WRITER.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(TryLockError::WouldBlock) => return,
    };
    append_line(&dir.join(LOG_FILE), &line_now(level, area, message), MAX_BYTES);
}

/// Prints a message to stderr and appends it to `app.log`.
pub(crate) fn report(level: &str, area: &str, message: &str) {
    eprintln!("{message}");
    write(level, area, message);
}

/// Logs one line from the webview; level, area and message are bounded and flattened to one line. A WARN `lag`
/// that falls in a process suspension is the suspension, not a stall: it is logged as INFO with a note.
#[tauri::command(async)]
pub fn app_log(level: String, area: String, message: String) {
    let mut level = match level.as_str() {
        "ERROR" | "WARN" | "INFO" => level.as_str(),
        _ => "INFO",
    };
    let area: String = area.chars().take(MAX_AREA_CHARS).collect();
    let mut message: String = message.chars().take(MAX_MESSAGE_CHARS).collect();
    if level == "WARN" && area == "lag" && during_suspend(Instant::now(), &MONITOR.lock().unwrap_or_else(PoisonError::into_inner)) {
        level = "INFO";
        message.push_str(" (system suspended)");
    }
    write(level, &area, &message);
}

/// Whether a command that held the UI thread for `elapsed` is worth a log line.
fn is_slow(elapsed: Duration) -> bool {
    elapsed >= SLOW_COMMAND
}

/// Marks that command `command` starts on the calling thread (see `end_command`).
pub(crate) fn begin_command(command: &str) {
    *CURRENT.lock().unwrap_or_else(PoisonError::into_inner) = Some((command.to_string(), Instant::now()));
}

/// Marks the end of the command begun by `begin_command`: records it in the flight recorder and logs slow ones.
pub(crate) fn end_command(command: &str, elapsed: Duration) {
    *CURRENT.lock().unwrap_or_else(PoisonError::into_inner) = None;
    let millis = elapsed.as_millis();
    let time = iso_local(&platform::local_time());
    {
        let mut recent = RECENT.lock().unwrap_or_else(PoisonError::into_inner);
        if recent.len() >= RECENT_COMMANDS {
            recent.pop_front();
        }
        recent.push_back(format!("{command} {millis}ms @{}", &time[11..]));
    }
    if !is_slow(elapsed) {
        return;
    }
    try_write("WARN", "slow", &format!("command={command} ms={millis} (ran on the UI thread)"));
    let mut last = LAST_SLOW.lock().unwrap_or_else(PoisonError::into_inner);
    if last.as_ref().is_none_or(|(_, slowest)| millis >= *slowest) {
        *last = Some((command.to_string(), millis));
    }
}

/// Logs a WARN line when `elapsed` reached `threshold`: used by background threads for waits that should be short.
pub(crate) fn note_wait(area: &str, detail: &str, elapsed: Duration, threshold: Duration) {
    if elapsed >= threshold {
        try_write("WARN", area, &format!("{detail} took {} ms", elapsed.as_millis()));
    }
}

/// The hang report: the command the UI thread is inside, how long it has been there, and the recent commands.
fn hang_report() -> String {
    let current = CURRENT
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .map_or("none (the UI thread is blocked outside a command)".to_string(), |(name, since)| {
            format!("{name} for {} ms", since.elapsed().as_millis())
        });
    let recent = RECENT.lock().unwrap_or_else(PoisonError::into_inner);
    let tail: Vec<&str> = recent.iter().rev().take(HANG_REPORT_COMMANDS).map(String::as_str).collect();
    format!("inside: {current}; recent (newest first): {}", tail.join(" | "))
}

/// Watches the main window from a helper thread: logs when `is_hung` says it is not responding (with the slowest
/// recent UI-thread command) and when it recovers, and every few minutes the process memory and CPU use.
pub(crate) fn start_hang_monitor(is_hung: impl Fn() -> bool + Send + 'static) {
    let _ = std::thread::Builder::new().name("hang-monitor".into()).spawn(move || {
        let mut hung_since: Option<Instant> = None;
        let mut polls = 0u32;
        loop {
            let before = Instant::now();
            std::thread::sleep(HANG_POLL);
            let now = Instant::now();
            note_poll(now, now.saturating_duration_since(before));
            polls = polls.wrapping_add(1);
            match (is_hung(), hung_since) {
                (true, None) => {
                    hung_since = Some(Instant::now());
                    write("WARN", "hang", &format!("window not responding; {}", hang_report()));
                }
                (true, Some(start)) if polls.is_multiple_of(HANG_REPEAT_POLLS) => {
                    write("WARN", "hang", &format!("still not responding after ~{} ms; {}", start.elapsed().as_millis(), hang_report()));
                }
                (false, Some(start)) => {
                    write("WARN", "hang", &format!("window responding again after ~{} ms", start.elapsed().as_millis()));
                    LAST_SLOW.lock().unwrap_or_else(PoisonError::into_inner).take();
                    hung_since = None;
                }
                _ => {}
            }
            if polls.is_multiple_of(STATS_EVERY_POLLS) {
                let (memory_mib, cpu_seconds, handles) = platform::resource_use();
                let web = platform::web_use().map_or_else(String::new, |(mib, cpu)| format!(" web_mib={mib} web_cpu_s={cpu}"));
                write("INFO", "stats", &format!("working_set_mib={memory_mib} cpu_s={cpu_seconds} handles={handles}{web}"));
            }
        }
    });
}

/// Appends one line to `debug.log`; the webview calls it only while the debug log setting is on.
#[tauri::command(async)]
pub fn debug_log(area: String, message: String) {
    let Some(dir) = DIR.get() else {
        return;
    };
    let area: String = area.chars().take(MAX_AREA_CHARS).collect();
    let message: String = message.chars().take(MAX_MESSAGE_CHARS).collect();
    let _guard = WRITER.lock().unwrap_or_else(PoisonError::into_inner);
    append_line(&dir.join(DEBUG_FILE), &line_now("DEBUG", &area, &message), DEBUG_MAX_BYTES);
}

/// Logs that the frontend finished restoring, with time since process start and restore time.
#[tauri::command(async)]
pub fn app_ready(restore_ms: u64) {
    let startup = START.get().map(|start| start.elapsed().as_millis().to_string()).unwrap_or_default();
    write("INFO", "app", &format!("app ready startup_ms={startup} restore_ms={restore_ms}"));
}

/// Ends the process if it is still alive `WATCHDOG_DELAY` after the call.
pub(crate) fn start_watchdog() {
    let _ = std::thread::Builder::new().spawn(|| {
        std::thread::sleep(WATCHDOG_DELAY);
        try_write("WARN", "app", "watchdog fired");
        platform::end_process();
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Points the process-global log at a temp folder, once for all tests. No test is the last one, so none can delete it:
    /// it is the same in every run, and each starts it empty.
    fn log_path() -> PathBuf {
        let dir = DIR.get_or_init(|| {
            let dir = std::env::temp_dir().join("tm-applog-test");
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            dir
        });
        dir.join(LOG_FILE)
    }

    fn log_text() -> String {
        fs::read_to_string(log_path()).unwrap_or_default()
    }

    #[test]
    fn format_line_joins_fields_and_flattens_line_breaks() {
        let actual = format_line("2026-10-01T10:00:00.000", "INFO", "ui", "a\r\nb\nc");

        assert_eq!(actual, "2026-10-01T10:00:00.000 INFO ui a  b c");
    }

    #[test]
    fn is_slow_flags_only_commands_at_or_above_the_threshold() {
        assert!(!is_slow(Duration::from_millis(149)));
        assert!(is_slow(Duration::from_millis(150)));
    }

    #[test]
    fn iso_local_zero_pads_every_field() {
        let input = LocalTime { year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5, milliseconds: 6, ..Default::default() };

        assert_eq!(iso_local(&input), "2026-01-02T03:04:05.006");
    }

    #[test]
    fn rotated_keeps_whole_lines_from_the_newer_half() {
        let input = "aaaa\nbbbb\ncccc\ndddd\n".as_bytes();

        assert_eq!(rotated(input), "dddd\n".as_bytes());
    }

    #[test]
    fn rotated_never_splits_a_multibyte_char() {
        let input = "··········\n···\n".as_bytes();

        let actual = std::str::from_utf8(rotated(input));

        assert_eq!(actual, Ok("···\n"));
    }

    #[test]
    fn rotated_without_a_newline_after_the_middle_is_empty() {
        assert!(rotated(b"no newline here").is_empty());
    }

    #[test]
    fn append_line_rotates_an_oversized_file_then_appends() {
        let dir = std::env::temp_dir().join(format!("tm-applog-rotate-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(LOG_FILE);
        let line = "x".repeat(99);
        fs::write(&path, format!("{line}\n").repeat(11_000)).unwrap();

        append_line(&path, "newest", MAX_BYTES);

        let actual = fs::read_to_string(&path).unwrap();
        assert!((actual.len() as u64) < MAX_BYTES);
        assert!(actual.ends_with("newest\n"));
        assert!(actual.lines().all(|l| l == line || l == "newest"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn try_write_skips_while_another_writer_holds_the_lock() {
        log_path();
        {
            let _held = WRITER.lock().unwrap_or_else(PoisonError::into_inner);
            try_write("WARN", "test", "try-write-marker-held");
        }

        // Another test may hold the lock for a moment.
        let written = (0..200).any(|_| {
            try_write("WARN", "test", "try-write-marker-free");
            std::thread::sleep(Duration::from_millis(5));
            log_text().contains("try-write-marker-free")
        });

        assert!(written);
        assert!(!log_text().contains("try-write-marker-held"));
    }

    #[test]
    fn app_log_maps_unknown_levels_to_info_and_caps_area_and_message() {
        log_path();
        let area = format!("capmarker{}", "a".repeat(40));
        let message = format!("{}{}", "m".repeat(MAX_MESSAGE_CHARS), "OVERFLOW");

        app_log("DEBUG".into(), area.clone(), message);

        let text = log_text();
        let line = text.lines().find(|l| l.contains("capmarker")).unwrap();
        let expected_area: String = area.chars().take(MAX_AREA_CHARS).collect();
        assert!(line.contains(&format!(" INFO {expected_area} ")));
        assert!(line.ends_with(&"m".repeat(MAX_MESSAGE_CHARS)));
        assert!(!line.contains("OVERFLOW"));
    }

    #[test]
    fn during_suspend_holds_while_the_monitor_is_overdue_or_just_resumed() {
        let now = Instant::now() + Duration::from_secs(60);
        let clock = |poll_ago: Option<u64>, resume_ago: Option<u64>| MonitorClock {
            last_poll: poll_ago.map(|ms| now - Duration::from_millis(ms)),
            last_resume: resume_ago.map(|ms| now - Duration::from_millis(ms)),
        };

        assert!(!during_suspend(now, &clock(None, None)));
        assert!(!during_suspend(now, &clock(Some(1999), None)));
        assert!(during_suspend(now, &clock(Some(2000), None)));
        assert!(during_suspend(now, &clock(Some(100), Some(10_000))));
        assert!(!during_suspend(now, &clock(Some(100), Some(10_001))));
    }

    #[test]
    fn a_lag_inside_a_suspension_is_logged_as_info_and_other_lines_keep_their_level() {
        log_path();
        let now = Instant::now();

        note_poll(now, Duration::from_millis(1999));
        app_log("WARN".into(), "lag".into(), "stallmarker-awake".into());
        note_poll(now, Duration::from_millis(3000));
        app_log("WARN".into(), "lag".into(), "stallmarker-asleep".into());
        app_log("WARN".into(), "pty".into(), "warnmarker-asleep".into());

        let text = log_text();
        let line = |marker: &str| text.lines().find(|l| l.contains(marker)).unwrap().to_string();
        assert!(line("stallmarker-awake").contains(" WARN lag stallmarker-awake"));
        assert!(text.contains(" INFO suspend process suspended ~3000 ms"));
        assert!(line("stallmarker-asleep").ends_with(" INFO lag stallmarker-asleep (system suspended)"));
        assert!(line("warnmarker-asleep").contains(" WARN pty warnmarker-asleep"));
    }
}
