use tauri::{AppHandle, Emitter, Manager};

use crate::applog;

/// Shows a desktop notification about tab `tab`. Clicking it, where the system reports clicks (Linux), brings the
/// window to the front and sends `notification-open` with the tab id.
#[tauri::command(async)]
pub fn notify(app: AppHandle, tab: String, title: String, body: String) -> Result<(), String> {
    let mut notification = notify_rust::Notification::new();
    notification.appname("Terminal Manager").summary(&title).body(&body);
    #[cfg(unix)]
    {
        notification.icon("utilities-terminal").action("default", "Open");
        let handle = notification.show().map_err(|e| e.to_string())?;
        // Lives until the notification is clicked or goes away.
        std::thread::spawn(move || {
            handle.wait_for_action(|action| {
                if action != "default" {
                    return;
                }
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                if let Err(e) = app.emit("notification-open", tab.clone()) {
                    applog::report("WARN", "app", &format!("opening the notified tab failed: {e}"));
                }
            });
        });
    }
    #[cfg(not(unix))]
    {
        let _ = (app, tab);
        notification.show().map_err(|e| e.to_string())?;
    }
    Ok(())
}
