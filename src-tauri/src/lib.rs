//! InstitutionalCharts desktop shell: wires the market service, the local store and the alert
//! service into a Tauri window, a tray icon and the IPC commands.

mod ai;
mod alerts;
mod commands;
mod legacy;
mod quotes;
mod util;

use commands::AppState;
use std::path::Path;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

const MAIN: &str = "main";
/// Logs past this size are rotated at startup (one previous file is kept).
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

fn init_logging(dir: &Path) -> std::path::PathBuf {
    use tracing_subscriber::fmt::writer::MakeWriterExt;
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("institutionalcharts.log");
    if std::fs::metadata(&path)
        .map(|m| m.len() > LOG_MAX_BYTES)
        .unwrap_or(false)
    {
        let _ = std::fs::rename(&path, dir.join("institutionalcharts.log.1"));
    }
    let filter = tracing_subscriber::EnvFilter::try_from_env("INSTITUTIONALCHARTS_LOG")
        .unwrap_or_else(|_| {
            tracing_subscriber::EnvFilter::new(
                "info,tao=warn,wry=warn,reqwest=warn,tungstenite=warn",
            )
        });
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path);
    let builder = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false);
    match file {
        Ok(f) => {
            let _ = builder
                .with_writer(std::io::stderr.and(Mutex::new(f)))
                .try_init();
        }
        Err(_) => {
            let _ = builder.try_init();
        }
    }
    path
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Closing the window keeps the app (and its alerts) running in the tray unless the user
/// turned that off in the settings.
fn close_to_tray(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    let setting = state.store.kv_get("settings.closeToTray").ok().flatten();
    setting.as_deref() != Some("false")
}

/// The main window. Built here rather than from the config so that navigation is guarded:
/// the window only ever shows the app itself; an external http(s) link (the Vela
/// attribution, documentation) opens in the system browser instead.
fn build_main_window(app: &tauri::App) -> tauri::Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let handle = app.handle().clone();
    tauri::WebviewWindowBuilder::new(app, MAIN, tauri::WebviewUrl::App("index.html".into()))
        .title("InstitutionalCharts")
        .inner_size(1440.0, 900.0)
        .min_inner_size(900.0, 560.0)
        .on_navigation(move |url| {
            let internal = matches!(url.scheme(), "tauri" | "asset")
                || url.host_str().is_some_and(|h| {
                    h == "tauri.localhost" || h == "localhost" || h == "127.0.0.1"
                });
            if internal {
                return true;
            }
            // Vela's screenshot button downloads the chart as a `data:image/png` link
            // (`<a download>`): the webview turns it into a download, never a page.
            if url.scheme() == "data" && url.path().starts_with("image/png") {
                return true;
            }
            if matches!(url.scheme(), "http" | "https") {
                let _ = handle.opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        // Downloads (the chart screenshot) go to the webview's default place, the user's
        // Downloads folder under the suggested name. Without a handler, macOS's webview
        // cancels them.
        .on_download(|_, event| {
            if let tauri::webview::DownloadEvent::Finished { path, success, .. } = event {
                tracing::info!(?path, success, "download finished");
            }
            true
        })
        .build()?;
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show InstitutionalCharts", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit (stops alerts)", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("InstitutionalCharts — alerts are running")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// `institutionalcharts --mcp`: the stdio MCP server an AI client starts. It never opens a
/// window and never touches the single-instance lock; it talks to the running app.
pub fn run_mcp() -> i32 {
    ai::mcp::run()
}

/// `institutionalcharts --mcp-http …`: the proof-of-concept HTTP MCP server (`ai/http.rs`).
pub fn run_mcp_http(args: &[String]) -> i32 {
    #[cfg(unix)]
    {
        ai::http::run(args)
    }
    #[cfg(not(unix))]
    {
        let _ = args;
        eprintln!("--mcp-http is not available on this operating system yet");
        1
    }
}

pub fn run() {
    let mut builder = tauri::Builder::default();
    // A second launch focuses the running instance (one alert engine, one store writer).
    // A debug self-test run uses its own data directory and must coexist with an
    // installed InstitutionalCharts the user is running, so it skips this.
    if util::selftest_dir().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app)
        }));
    }
    let app = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = match util::data_dir_override() {
                Some(d) => d,
                None => app.path().app_data_dir()?,
            };
            let log_dir = match util::data_dir_override() {
                Some(d) => d.join("logs"),
                None => app.path().app_log_dir()?,
            };
            let log_path = init_logging(&log_dir);
            tracing::info!(version = env!("CARGO_PKG_VERSION"), data = %data_dir.display(), "InstitutionalCharts starting");
            let database = data_dir.join("institutionalcharts.sqlite");
            // Upgrading from CandleDesk (the former name): carry its data over on the first
            // start. A debug run with its own data directory never reads the user's data.
            let legacy_failed = if util::data_dir_override().is_some() {
                None
            } else {
                match legacy::adopt(&data_dir, &database) {
                    legacy::Adoption::None => None,
                    legacy::Adoption::Copied(from) => {
                        tracing::info!(from = %from.display(), "carried over the data of CandleDesk (left in place)");
                        None
                    }
                    legacy::Adoption::Failed(from, e) => {
                        tracing::error!(from = %from.display(), %e, "could not carry over the data of CandleDesk; it was left untouched");
                        Some(from.display().to_string())
                    }
                }
            };
            let store = Arc::new(institutionalcharts_store::Store::open(&database).map_err(|e| {
                tracing::error!(%e, "cannot open the database");
                Box::new(e) as Box<dyn std::error::Error>
            })?);
            if let Some(aside) = &store.recovered_from {
                tracing::error!(path = %aside.display(), "the database was damaged; it was moved aside and a new one created");
            }
            let market = institutionalcharts_market::MarketService::new().map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?;
            let alerts = tauri::async_runtime::block_on(async {
                // Spawned inside the runtime: the service starts its feeds right away.
                alerts::AlertService::start(app.handle().clone(), store.clone(), market.clone())
            });
            let quotes = quotes::QuoteBoard::new(market.clone());
            let ai = Arc::new(ai::service::AiService::new(app.handle().clone(), &data_dir));
            let ai_on = store.kv_get(ai::service::SETTING_KEY).ok().flatten().as_deref() == Some("true");
            ai.init_relay(store.kv_get(ai::service::RELAY_SETTING_KEY).ok().flatten().as_deref() == Some("true"));
            ai.init_desktop_off(store.kv_get(ai::service::DESKTOP_OFF_SETTING_KEY).ok().flatten().as_deref() == Some("true"));
            app.manage(AppState {
                ai,
                quotes,
                market,
                store,
                alerts,
                data_dir: data_dir.display().to_string(),
                legacy_failed,
                log_path: log_path.display().to_string(),
                subs: Mutex::new(Default::default()),
                next_sub: AtomicU64::new(0),
            });
            // Only now that the state an AI request needs is in place.
            if ai_on {
                let ai = app.state::<AppState>().ai.clone();
                if let Err(e) = tauri::async_runtime::block_on(async move { ai.start() }) {
                    tracing::warn!(%e, "AI access could not be switched on");
                }
            }
            build_main_window(app)?;
            if let Err(e) = build_tray(app) {
                // No tray (some Linux desktops): closing the window then quits.
                tracing::warn!(%e, "no system tray available");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if window.label() == MAIN && app.tray_by_id("main").is_some() && close_to_tray(app) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::boot,
            commands::kv_set,
            commands::drawings_get,
            commands::drawings_all,
            commands::drawings_set,
            commands::instruments,
            commands::history,
            commands::cancel_stale,
            commands::subscribe,
            commands::unsubscribe,
            commands::alerts_list,
            commands::alert_save,
            commands::alert_delete,
            commands::alert_events,
            commands::alert_events_clear,
            commands::alert_feeds,
            commands::net_stats,
            commands::quotes_listen,
            commands::quotes_set,
            commands::ai_status,
            commands::ai_set_enabled,
            commands::ai_reply,
            commands::ai_assistants,
            commands::ai_connect,
            commands::ai_disconnect,
            commands::ai_relay_renew,
            commands::selftest_write,
            commands::selftest_snapshot,
        ])
        .build(tauri::generate_context!())
        .expect("error while building InstitutionalCharts");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app.try_state::<AppState>() {
                state.alerts.save_prices();
                state.ai.stop();
                tracing::info!("InstitutionalCharts exiting");
            }
        }
    });
}
