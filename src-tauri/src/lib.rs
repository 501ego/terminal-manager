use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager, State, WindowEvent};

mod agent;
mod applog;
mod claude;
mod git;
mod notify;
mod paths;
mod persist;
#[cfg_attr(windows, path = "platform/windows.rs")]
#[cfg_attr(unix, path = "platform/unix.rs")]
mod platform;
mod profiles;
mod pty;
mod versions;

/// Close interception switch; while unarmed every window close proceeds.
#[derive(Default)]
pub struct CloseGuard {
    armed: AtomicBool,
    /// When the interface was first asked to close and has not answered yet.
    asked: Mutex<Option<Instant>>,
}

/// An interface that takes longer than this to answer hangs, and the next try closes the window without it.
const CLOSE_ANSWER: Duration = Duration::from_secs(3);

impl CloseGuard {
    /// Whether the interface is to be asked before the window closes.
    fn asks(&self) -> bool {
        let mut asked = self.asked.lock().unwrap_or_else(PoisonError::into_inner);
        self.armed.load(Ordering::SeqCst) && asked.get_or_insert_with(Instant::now).elapsed() < CLOSE_ANSWER
    }
}

/// Arms the close guard: the frontend calls it once its `close-requested` listener is live, and for each event it gets.
#[tauri::command]
fn close_guard_arm(guard: State<'_, CloseGuard>) {
    guard.armed.store(true, Ordering::SeqCst);
    *guard.asked.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

/// Puts `text` on the clipboard, for Linux, where the webview may refuse to.
#[tauri::command(async)]
fn copy_text(text: String, app: tauri::AppHandle) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(platform::copy_text(&text));
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

/// Whether the window draws without a GPU (see `platform::choose_rendering`).
struct SoftwareRendering(bool);

/// Whether the window draws without a GPU: there a terminal made of text costs far less than one drawn with WebGL.
#[tauri::command]
fn software_rendering(rendering: State<'_, SoftwareRendering>) -> bool {
    rendering.0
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

/// Threads that run the commands of the interface. One that reads a network folder that does not answer keeps its
/// thread, and with one for each core, as Tauri has by itself, a few tabs in such a folder would stop all the others.
const COMMAND_THREADS: usize = 64;

/// Starts the Tauri application with the PTY session registry and bridge commands.
pub fn run() {
    applog::mark_start();
    let software = platform::choose_rendering();
    let contained = platform::contain_process_tree();
    let commands = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(COMMAND_THREADS)
        .enable_all()
        .build()
        .expect("error while starting the threads of the commands");
    tauri::async_runtime::set(commands.handle().clone());
    tauri::Builder::default()
        // Must be first: a second launch exits here instead of lingering without a window.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            applog::write("INFO", "app", "second instance blocked");
            focus_main(app);
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(pty::Sessions::default())
        .manage(CloseGuard::default())
        .manage(SoftwareRendering(software))
        .setup(move |app| {
            match persist::root(app.handle()) {
                Ok(dir) => match std::fs::create_dir_all(&dir) {
                    Ok(()) => {
                        applog::set_dir(dir.clone());
                        if let Err(e) = platform::make_private(&dir) {
                            applog::report("ERROR", "app", &format!("making the data folder private failed: {e}"));
                        }
                        persist::prune_pastes_in_background(dir.clone());
                        claude::install_hook(&dir);
                        claude::register_hook(&dir);
                        agent::install_tool(&dir);
                    }
                    Err(e) => eprintln!("creating log dir {} failed: {e}", dir.display()),
                },
                Err(e) => eprintln!("{e}"),
            }
            applog::write(
                "INFO",
                "app",
                &format!(
                    "app start version={} commit={} pid={} software_rendering={software}",
                    env!("CARGO_PKG_VERSION"),
                    env!("TM_COMMIT"),
                    std::process::id()
                ),
            );
            match contained {
                Ok(()) => applog::write("INFO", "app", platform::CONTAINED),
                Err(e) => applog::report(
                    "ERROR",
                    "app",
                    &format!("job object setup failed, child processes may outlive the app: {e}"),
                ),
            }
            if let Some(window) = app.get_webview_window("main") {
                // The window starts hidden, and the state plugin saves it as hidden when the app closes without a
                // close request (its last tab ended): it would then never show it again.
                if let Err(e) = window.show() {
                    applog::report("ERROR", "app", &format!("showing the main window failed: {e}"));
                }
                if let Some(is_hung) = platform::hang_probe(&window) {
                    applog::start_hang_monitor(is_hung);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let asks = window.state::<CloseGuard>().asks();
                applog::write("INFO", "app", &format!("window close requested asks={asks}"));
                if !asks {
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
                if platform::SIGNAL_SHELLS_AT_EXIT {
                    pty::end_shells(&window.state());
                }
            }
            _ => {}
        })
        .invoke_handler(timed(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_ack,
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
            claude::claude_same_profile,
            claude::claude_resume_target,
            persist::state_load,
            persist::state_save,
            persist::state_quarantine,
            persist::settings_load, persist::settings_save,
            persist::scrollback_load,
            persist::scrollback_save,
            persist::save_paste_image,
            persist::save_clipboard_image,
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
            close_guard_arm,
            notify::notify,
            git::git_changes,
            git::git_diff,
            git::git_branches,
            versions::python_choices,
            versions::node_choices,
            copy_text,
            software_rendering
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                applog::write("INFO", "app", "app exit");
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_interface_is_asked_to_close_unless_it_is_not_there_or_hangs() {
        let guard = CloseGuard::default();
        assert!(!guard.asks());
        guard.armed.store(true, Ordering::SeqCst);
        assert!(guard.asks() && guard.asks());
        *guard.asked.lock().unwrap() = Instant::now().checked_sub(CLOSE_ANSWER);
        assert!(!guard.asks());
    }
}
