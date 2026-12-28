use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager, State, WindowEvent};

mod agent;
mod applog;
mod claude;
mod paths;
mod persist;
mod pty;

/// Close interception switch; while unarmed every window close proceeds.
#[derive(Default)]
pub struct CloseGuard(AtomicBool);

/// Arms the close guard; the frontend calls it once its `close-requested` listener is live.
#[tauri::command]
fn close_guard_arm(guard: State<'_, CloseGuard>) {
    guard.0.store(true, Ordering::SeqCst);
}

/// Process creation flag that starts a child outside the app's job (see `job`).
pub(crate) const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// Kill-on-close Job Objects holding the app and everything it starts, so consoles, shells and
/// their programs die with the app even when it is killed or crashes.
///
/// The app's job allows breakaway so VS Code and opened URLs outlive it. Git Bash (msys) uses that
/// allowance to start native programs (claude, node, python...) outside the job, which orphaned them
/// on close; PTY shells therefore also join a nested job without breakaway (`contain_shell`).
pub(crate) mod job {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::null;
    use std::sync::OnceLock;

    type Handle = *mut c_void;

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
    pub fn contain_process_tree() -> Result<(), String> {
        try_contain().map_err(|e| e.to_string())
    }

    /// Puts process `pid` (a freshly spawned PTY shell) in the shared kill-on-close job that forbids
    /// breakaway, nested inside the app's job; the job handle is never closed, like the app's.
    pub fn contain_shell(pid: u32) -> Result<(), String> {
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

/// Brings the main window to the front, restoring it if minimized.
fn focus_main(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let shown = window.unminimize().and_then(|()| window.show()).and_then(|()| window.set_focus());
    if let Err(e) = shown {
        applog::report("WARN", "app", &format!("focusing the main window failed: {e}"));
    }
}

/// Wraps the command handler to time each call: a sync command runs on the UI thread, so a slow one freezes the window.
fn timed<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let command = invoke.message.command().to_string();
        applog::begin_command(&command);
        let started = std::time::Instant::now();
        let handled = handler(invoke);
        applog::end_command(&command, started.elapsed());
        handled
    }
}

/// Starts the Tauri application with the PTY session registry and bridge commands.
pub fn run() {
    applog::mark_start();
    let contained = job::contain_process_tree();
    tauri::Builder::default()
        // Must be first: a second launch exits here instead of lingering without a window.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            applog::write("INFO", "app", "second instance blocked");
            focus_main(app);
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(pty::Sessions::default())
        .manage(CloseGuard::default())
        .setup(move |app| {
            match persist::root(app.handle()) {
                Ok(dir) => match std::fs::create_dir_all(&dir) {
                    Ok(()) => {
                        persist::prune_pastes_in_background(dir.clone());
                        applog::set_dir(dir.clone());
                        claude::install_hook(&dir);
                        agent::install_tool(&dir);
                    }
                    Err(e) => eprintln!("creating log dir {} failed: {e}", dir.display()),
                },
                Err(e) => eprintln!("{e}"),
            }
            applog::write(
                "INFO",
                "app",
                &format!("app start version={} pid={}", env!("CARGO_PKG_VERSION"), std::process::id()),
            );
            match contained {
                Ok(()) => applog::write("INFO", "app", "job ok"),
                Err(e) => applog::report(
                    "ERROR",
                    "app",
                    &format!("job object setup failed, child processes may outlive the app: {e}"),
                ),
            }
            if let Some(window) = app.get_webview_window("main").and_then(|window| window.hwnd().ok()) {
                applog::start_hang_monitor(window.0 as isize);
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let armed = window.state::<CloseGuard>().0.load(Ordering::SeqCst);
                let guard = if armed { "armed" } else { "unarmed" };
                applog::write("INFO", "app", &format!("window close requested guard={guard}"));
                if !armed {
                    return;
                }
                match window.emit("close-requested", ()) {
                    Ok(()) => api.prevent_close(),
                    Err(e) => applog::report("ERROR", "app", &format!("forwarding close request failed: {e}")),
                }
            }
            WindowEvent::Destroyed if window.label() == "main" => {
                applog::write("INFO", "app", "window destroyed");
                applog::start_watchdog();
            }
            _ => {}
        })
        .invoke_handler(timed(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::profiles,
            pty::close_window,
            pty::claude_resume,
            pty::claude_worktree,
            pty::claude_named,
            agent::agent_request,
            agent::agent_reply,
            claude::claude_events,
            claude::claude_title,
            claude::claude_sessions,
            claude::claude_transcripts,
            claude::claude_resume_target,
            persist::state_load,
            persist::state_save,
            persist::state_quarantine,
            persist::settings_load, persist::settings_save,
            persist::scrollback_load,
            persist::scrollback_save,
            persist::save_paste_image,
            persist::record_command,
            persist::load_history,
            paths::resolve_path,
            paths::read_markdown,
            paths::read_text,
            paths::write_text,
            paths::open_in_editor,
            paths::open_url,
            paths::open_folder,
            paths::open_folder_in_editor,
            paths::file_stamp,
            paths::list_files,
            paths::path_commands,
            paths::project_context,
            paths::list_dir,
            applog::app_log,
            applog::debug_log,
            applog::app_ready,
            close_guard_arm
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                applog::write("INFO", "app", "app exit");
            }
        });
}
