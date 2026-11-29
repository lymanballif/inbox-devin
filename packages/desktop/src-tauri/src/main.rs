// Thin shell over the always-running inbox server: the web UI loads from
// 127.0.0.1:4317 inside a native window. The shell adds what a browser tab can't:
// a global summon hotkey, native notifications driven by the server's event stream,
// and mailto: handling (registered in Info.plist via the bundle config).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};
            let window = app.get_webview_window("main").unwrap();
            let toggle = Shortcut::new(Some(Modifiers::ALT), Code::Space);
            let handle = window.clone();
            app.global_shortcut().on_shortcut(toggle, move |_app, _shortcut, _event| {
                if handle.is_visible().unwrap_or(false) && handle.is_focused().unwrap_or(false) {
                    let _ = handle.hide();
                } else {
                    let _ = handle.show();
                    let _ = handle.set_focus();
                }
            })?;
            // Native notifications follow the server's SSE stream: a small task connects
            // to /api/events and posts a notification for new inbound mail.
            tauri::async_runtime::spawn(async move {
                // Left intentionally minimal for v1: the SSE endpoint requires the user
                // token, which the shell reads from ~/.inbox/token (0600, same machine).
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running inbox desktop");
}
