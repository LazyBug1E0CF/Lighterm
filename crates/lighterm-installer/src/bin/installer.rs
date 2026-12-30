#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("lighterm-installer GUI only runs on Windows.");
    std::process::exit(1);
}

#[cfg(target_os = "windows")]
mod app {
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    use lighterm_installer::bundle::{
        extract_sfx_to_dir, inspect_sfx, verify_sfx_bundle, SfxTrailer,
    };
    use lighterm_installer::config::{
        normalize_browse_folder, InstallOptions, APP_EXE_NAME, APP_VERSION,
    };
    use lighterm_installer::i18n::{tr, ui_html};
    use lighterm_installer::win_ops::{
        append_silent_update_log, apply_install_integrations, get_free_disk_bytes,
        launch_installed_app, load_existing_install_options, resolve_uninstall_dir, run_uninstall,
        schedule_self_delete_if_inside, wait_for_target_release,
    };
    use serde::{Deserialize, Serialize};
    use tao::dpi::{LogicalSize, PhysicalPosition};
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::windows::WindowBuilderExtWindows;
    use tao::window::WindowBuilder;
    use wry::{WebContext, WebViewBuilder};

    #[derive(Debug, Deserialize)]
    #[serde(tag = "cmd", rename_all = "snake_case")]
    enum IpcCommand {
        UiReady,
        Minimize,
        Close,
        DragWindow,
        BrowseDir {
            #[serde(rename = "currentDir")]
            current_dir: String,
        },
        StartInstall {
            options: InstallOptions,
        },
        LaunchApp {
            #[serde(rename = "installDir")]
            install_dir: String,
        },
        StartUninstall {
            #[serde(rename = "installDir")]
            install_dir: String,
            #[serde(rename = "purgeUserData")]
            purge_user_data: bool,
        },
        FinishUninstall {
            #[serde(rename = "installDir")]
            install_dir: String,
        },
    }

    #[derive(Debug)]
    enum AppEvent {
        Ipc(IpcCommand),
        BrowsePicked(PathBuf),
        Progress { progress: f64, status_text: String },
        OperationDone { install_dir: PathBuf },
        OperationError(String),
        SelfTestTimeout,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct InitPayload {
        mode: &'static str,
        version: &'static str,
        install_dir: String,
        desktop_shortcut: bool,
        start_menu_shortcut: bool,
        add_to_path: bool,
        context_menu: bool,
        required_mb: f64,
        free_gb: f64,
    }

    #[derive(Default)]
    pub(super) struct CliFlags {
        verify_bundle: bool,
        self_test_ui: bool,
        pub(super) silent: bool,
        uninstall: bool,
        no_system_integration: bool,
        pub(super) relaunch: bool,
        pub(super) wait_pid: Option<u32>,
        pub(super) dir: Option<String>,
    }

    impl CliFlags {
        fn parse() -> Result<Self, String> {
            Self::parse_from(std::env::args().skip(1))
        }

        pub(super) fn parse_from<I, S>(iter: I) -> Result<Self, String>
        where
            I: IntoIterator<Item = S>,
            S: Into<String>,
        {
            let mut args = iter.into_iter().map(Into::into);
            let mut flags = Self::default();
            while let Some(arg) = args.next() {
                match arg.as_str() {
                    "--verify-bundle" => flags.verify_bundle = true,
                    "--self-test-ui" => flags.self_test_ui = true,
                    "--silent" => flags.silent = true,
                    "--uninstall" => flags.uninstall = true,
                    "--no-system-integration" => flags.no_system_integration = true,
                    "--relaunch" => flags.relaunch = true,
                    key if key == "--wait-pid" || key.starts_with("--wait-pid=") => {
                        if flags.wait_pid.is_some() {
                            return Err("Duplicate --wait-pid".into());
                        }
                        let value = key
                            .strip_prefix("--wait-pid=")
                            .map(str::to_owned)
                            .or_else(|| args.next())
                            .ok_or("Missing --wait-pid value")?;
                        let pid = value
                            .trim()
                            .parse::<u32>()
                            .ok()
                            .filter(|pid| *pid != 0)
                            .ok_or("Expected a positive process ID for --wait-pid")?;
                        flags.wait_pid = Some(pid);
                    }
                    key if key == "--dir" || key.starts_with("--dir=") => {
                        let dir = key
                            .strip_prefix("--dir=")
                            .map(str::to_owned)
                            .or_else(|| args.next())
                            .filter(|dir| !dir.trim().is_empty() && !dir.starts_with("--"))
                            .ok_or("Missing --dir value")?;
                        flags.dir = Some(dir);
                    }
                    _ => {}
                }
            }
            Ok(flags)
        }
    }

    pub(super) fn execute_install_pipeline(
        exe_path: &Path,
        trailer: &SfxTrailer,
        options: &InstallOptions,
        touch_system_integration: bool,
        wait_pid: Option<u32>,
        mut emit_progress: impl FnMut(f64, &str),
    ) -> Result<(), String> {
        let install_dir = PathBuf::from(&options.install_dir);
        let target_exe = install_dir.join(APP_EXE_NAME);

        emit_progress(0.02, tr("Checking for running instances…"));
        wait_for_target_release(&target_exe, wait_pid)?;

        extract_sfx_to_dir(exe_path, trailer, &install_dir, |p, msg| {
            emit_progress(p, msg);
        })?;

        apply_install_integrations(
            options,
            trailer.uncompressed_bytes,
            touch_system_integration,
            &mut emit_progress,
        )?;
        Ok(())
    }

    fn pace_progress(started: Instant, target_min_secs: f64, frac: f64) {
        let desired_elapsed = Duration::from_secs_f64(target_min_secs * frac.clamp(0.0, 1.0));
        let actual_elapsed = started.elapsed();
        if desired_elapsed > actual_elapsed {
            std::thread::sleep(desired_elapsed - actual_elapsed);
        }
    }

    pub fn run() -> i32 {
        let flags = match CliFlags::parse() {
            Ok(flags) => flags,
            Err(err) => {
                append_silent_update_log(&err);
                eprintln!("{err}");
                return 2;
            }
        };
        let current_exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("Failed resolving current_exe: {e}");
                return 1;
            }
        };

        if flags.verify_bundle {
            match verify_sfx_bundle(&current_exe) {
                Ok(summary) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&summary).unwrap_or_default()
                    );
                    return 0;
                }
                Err(e) => {
                    eprintln!("Bundle verification failed: {e}");
                    return 1;
                }
            }
        }

        let trailer_opt = match inspect_sfx(&current_exe) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("Failed inspecting SFX trailer: {e}");
                return 1;
            }
        };

        if flags.wait_pid.is_some() && trailer_opt.is_none() && !flags.uninstall {
            let msg = "Cannot update without an embedded installation package";
            append_silent_update_log(msg);
            eprintln!("{msg}");
            return 1;
        }
        let is_uninstall_mode = flags.uninstall || trailer_opt.is_none();

        if flags.silent {
            let touch_integration = !flags.no_system_integration;
            if is_uninstall_mode {
                let target_dir = resolve_uninstall_dir(flags.dir.as_deref(), &current_exe);
                if let Err(e) = run_uninstall(
                    &target_dir,
                    false,
                    touch_integration,
                    flags.wait_pid,
                    &mut |_, _| {},
                ) {
                    eprintln!("Silent uninstall failed: {e}");
                    return 1;
                }
                if touch_integration {
                    schedule_self_delete_if_inside(&target_dir);
                }
                return 0;
            }

            let trailer = trailer_opt.expect("setup mode requires SFX trailer");
            let options = load_existing_install_options(flags.dir.as_deref());
            if let Err(e) = execute_install_pipeline(
                &current_exe,
                &trailer,
                &options,
                touch_integration,
                flags.wait_pid,
                |_, _| {},
            ) {
                let msg = format!("Silent install failed: {e}");
                append_silent_update_log(&msg);
                eprintln!("{msg}");
                return 1;
            }
            if flags.relaunch {
                if let Err(e) = launch_installed_app(Path::new(&options.install_dir)) {
                    let msg = format!("Silent relaunch failed: {e}");
                    append_silent_update_log(&msg);
                    eprintln!("{msg}");
                    return 1;
                }
            }
            return 0;
        }

        let initial_options = load_existing_install_options(flags.dir.as_deref());
        run_gui(
            flags.self_test_ui,
            current_exe,
            trailer_opt,
            is_uninstall_mode,
            initial_options,
            flags.wait_pid,
        )
    }

    fn run_gui(
        self_test_ui: bool,
        current_exe: PathBuf,
        trailer_opt: Option<SfxTrailer>,
        is_uninstall_mode: bool,
        initial_options: InstallOptions,
        wait_pid: Option<u32>,
    ) -> i32 {
        let event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
        let window = WindowBuilder::new()
            .with_title(if is_uninstall_mode {
                tr("Uninstall Lighterm")
            } else {
                tr("Lighterm Setup")
            })
            .with_inner_size(LogicalSize::new(668.0, 392.0))
            .with_resizable(false)
            .with_decorations(false)
            .with_transparent(true)
            .with_undecorated_shadow(false)
            .with_visible(true)
            .build(&event_loop)
            .expect("Failed creating installer window");

        if let Some(monitor) = window
            .current_monitor()
            .or_else(|| window.primary_monitor())
        {
            let mon_pos = monitor.position();
            let mon_size = monitor.size();
            let win_size = window.outer_size();
            let x = mon_pos.x + (mon_size.width as i32 - win_size.width as i32) / 2;
            let y = mon_pos.y + (mon_size.height as i32 - win_size.height as i32) / 2;
            window.set_outer_position(PhysicalPosition::new(x, y));
        }

        let wv2_data_dir =
            std::env::temp_dir().join(format!("lighterm-installer-wv2-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&wv2_data_dir);
        let mut web_context = WebContext::new(Some(wv2_data_dir.clone()));

        let proxy = event_loop.create_proxy();
        let webview = WebViewBuilder::new_with_web_context(&mut web_context)
            .with_transparent(true)
            .with_html(ui_html())
            .with_ipc_handler(move |req| {
                if let Ok(cmd) = serde_json::from_str::<IpcCommand>(req.body()) {
                    let _ = proxy.send_event(AppEvent::Ipc(cmd));
                }
            })
            .build(&window)
            .expect("Failed building WebView2 installer UI");

        if self_test_ui {
            let timeout_proxy = event_loop.create_proxy();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(10));
                let _ = timeout_proxy.send_event(AppEvent::SelfTestTimeout);
            });
        }

        let initial_dir = if is_uninstall_mode {
            resolve_uninstall_dir(None, &current_exe)
        } else {
            PathBuf::from(&initial_options.install_dir)
        };
        let free_gb = get_free_disk_bytes(&initial_dir)
            .map(|b| b as f64 / (1024.0 * 1024.0 * 1024.0))
            .unwrap_or(0.0);
        let required_mb = trailer_opt
            .map(|t| t.uncompressed_bytes as f64 / (1024.0 * 1024.0))
            .unwrap_or(0.0);

        let init_payload = InitPayload {
            mode: if is_uninstall_mode {
                "uninstall"
            } else {
                "setup"
            },
            version: APP_VERSION,
            install_dir: initial_dir.to_string_lossy().into_owned(),
            desktop_shortcut: initial_options.desktop_shortcut,
            start_menu_shortcut: initial_options.start_menu_shortcut,
            add_to_path: initial_options.add_to_path,
            context_menu: initial_options.context_menu,
            required_mb,
            free_gb,
        };

        let mut webview_opt = Some(webview);
        let mut active_busy = false;
        let mut pending_self_delete_dir: Option<PathBuf> = None;
        let loop_proxy = event_loop.create_proxy();

        event_loop.run(move |event, _, control_flow| {
            *control_flow = ControlFlow::Wait;

            match event {
                Event::WindowEvent {
                    event: WindowEvent::CloseRequested,
                    ..
                } => {
                    if !active_busy {
                        let _ = webview_opt.take();
                        let _ = std::fs::remove_dir_all(&wv2_data_dir);
                        *control_flow = ControlFlow::Exit;
                    }
                }
                Event::UserEvent(app_event) => match app_event {
                    AppEvent::SelfTestTimeout => {
                        eprintln!("UI self-test timed out waiting for ui_ready");
                        let _ = webview_opt.take();
                        let _ = std::fs::remove_dir_all(&wv2_data_dir);
                        std::process::exit(1);
                    }
                    AppEvent::BrowsePicked(picked) => {
                        let normalized = normalize_browse_folder(&picked);
                        let free_gb = get_free_disk_bytes(&normalized)
                            .map(|b| b as f64 / (1024.0 * 1024.0 * 1024.0))
                            .unwrap_or(0.0);
                        let js_payload = serde_json::json!({
                            "installDir": normalized.to_string_lossy(),
                            "freeGb": free_gb
                        });
                        if let Some(wv) = &webview_opt {
                            let _ = wv.evaluate_script(&format!(
                                "window.__INSTALLER__.setPathInfo({js_payload});"
                            ));
                        }
                    }
                    AppEvent::Progress {
                        progress,
                        status_text,
                    } => {
                        let js_payload = serde_json::json!({
                            "progress": progress,
                            "statusText": status_text
                        });
                        if let Some(wv) = &webview_opt {
                            let _ = wv.evaluate_script(&format!(
                                "window.__INSTALLER__.setProgress({js_payload});"
                            ));
                        }
                    }
                    AppEvent::OperationDone { install_dir } => {
                        active_busy = false;
                        if is_uninstall_mode {
                            pending_self_delete_dir = Some(install_dir.clone());
                        }
                        let js_payload = serde_json::json!({
                            "installDir": install_dir.to_string_lossy()
                        });
                        if let Some(wv) = &webview_opt {
                            let _ = wv.evaluate_script(&format!(
                                "window.__INSTALLER__.setComplete({js_payload});"
                            ));
                        }
                    }
                    AppEvent::OperationError(msg) => {
                        active_busy = false;
                        let js_payload = serde_json::json!({ "message": msg });
                        if let Some(wv) = &webview_opt {
                            let _ = wv.evaluate_script(&format!(
                                "window.__INSTALLER__.setError({js_payload});"
                            ));
                        }
                    }
                    AppEvent::Ipc(cmd) => match cmd {
                        IpcCommand::UiReady => {
                            if let Some(wv) = &webview_opt {
                                if let Ok(json) = serde_json::to_string(&init_payload) {
                                    let _ = wv.evaluate_script(&format!(
                                        "window.__INSTALLER__.init({json});"
                                    ));
                                }
                            }
                            if self_test_ui {
                                println!("UI_SELF_TEST_OK");
                                let _ = webview_opt.take();
                                let _ = std::fs::remove_dir_all(&wv2_data_dir);
                                std::process::exit(0);
                            }
                        }
                        IpcCommand::Minimize => window.set_minimized(true),
                        IpcCommand::Close => {
                            if !active_busy {
                                if let Some(dir) = pending_self_delete_dir.take() {
                                    schedule_self_delete_if_inside(&dir);
                                }
                                let _ = webview_opt.take();
                                let _ = std::fs::remove_dir_all(&wv2_data_dir);
                                *control_flow = ControlFlow::Exit;
                            }
                        }
                        IpcCommand::DragWindow => {
                            let _ = window.drag_window();
                        }
                        IpcCommand::BrowseDir { current_dir } => {
                            let proxy = loop_proxy.clone();
                            std::thread::spawn(move || {
                                let mut dialog = rfd::FileDialog::new();
                                let cur = PathBuf::from(&current_dir);
                                if cur.exists() {
                                    dialog = dialog.set_directory(&cur);
                                } else if let Some(parent) = cur.parent() {
                                    if parent.exists() {
                                        dialog = dialog.set_directory(parent);
                                    }
                                }
                                if let Some(folder) = dialog.pick_folder() {
                                    let _ = proxy.send_event(AppEvent::BrowsePicked(folder));
                                }
                            });
                        }
                        IpcCommand::StartInstall { options } => {
                            let Some(trailer) = trailer_opt else {
                                let _ = loop_proxy.send_event(AppEvent::OperationError(
                                    tr("The installer has no embedded payload.").to_string(),
                                ));
                                return;
                            };
                            active_busy = true;
                            let exe_clone = current_exe.clone();
                            let proxy = loop_proxy.clone();
                            std::thread::spawn(move || {
                                let started = Instant::now();
                                let mut last_emit = Instant::now() - Duration::from_millis(100);
                                let res = execute_install_pipeline(
                                    &exe_clone,
                                    &trailer,
                                    &options,
                                    true,
                                    wait_pid,
                                    |frac, msg| {
                                        pace_progress(started, 1.8, frac);
                                        if frac >= 1.0
                                            || last_emit.elapsed() >= Duration::from_millis(32)
                                        {
                                            last_emit = Instant::now();
                                            let _ = proxy.send_event(AppEvent::Progress {
                                                progress: frac * 100.0,
                                                status_text: msg.to_string(),
                                            });
                                        }
                                    },
                                );
                                match res {
                                    Ok(()) => {
                                        let _ = proxy.send_event(AppEvent::OperationDone {
                                            install_dir: PathBuf::from(&options.install_dir),
                                        });
                                    }
                                    Err(err) => {
                                        let _ = proxy.send_event(AppEvent::OperationError(err));
                                    }
                                }
                            });
                        }
                        IpcCommand::LaunchApp { install_dir } => {
                            match launch_installed_app(Path::new(&install_dir)) {
                                Ok(()) => {
                                    let _ = webview_opt.take();
                                    let _ = std::fs::remove_dir_all(&wv2_data_dir);
                                    *control_flow = ControlFlow::Exit;
                                }
                                Err(err) => {
                                    let _ = loop_proxy.send_event(AppEvent::OperationError(err));
                                }
                            }
                        }
                        IpcCommand::StartUninstall {
                            install_dir,
                            purge_user_data,
                        } => {
                            active_busy = true;
                            let proxy = loop_proxy.clone();
                            let dir = PathBuf::from(&install_dir);
                            std::thread::spawn(move || {
                                let started = Instant::now();
                                let res = run_uninstall(
                                    &dir,
                                    purge_user_data,
                                    true,
                                    wait_pid,
                                    &mut |frac, msg| {
                                        pace_progress(started, 1.4, frac);
                                        let _ = proxy.send_event(AppEvent::Progress {
                                            progress: frac * 100.0,
                                            status_text: msg.to_string(),
                                        });
                                    },
                                );
                                match res {
                                    Ok(()) => {
                                        let _ = proxy.send_event(AppEvent::OperationDone {
                                            install_dir: dir,
                                        });
                                    }
                                    Err(err) => {
                                        let _ = proxy.send_event(AppEvent::OperationError(err));
                                    }
                                }
                            });
                        }
                        IpcCommand::FinishUninstall { install_dir } => {
                            schedule_self_delete_if_inside(Path::new(&install_dir));
                            let _ = webview_opt.take();
                            let _ = std::fs::remove_dir_all(&wv2_data_dir);
                            *control_flow = ControlFlow::Exit;
                        }
                    },
                },
                _ => {}
            }
        });
    }
}

#[cfg(target_os = "windows")]
fn main() {
    std::process::exit(app::run());
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::app::{execute_install_pipeline, CliFlags};
    use lighterm_installer::bundle::pack_sfx_executable;
    use lighterm_installer::config::{InstallOptions, APP_EXE_NAME};
    use std::fs;

    #[test]
    fn invalid_wait_target_stops_install_before_extraction() {
        let dir = std::env::temp_dir().join(format!("lighterm-wait-test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("payload");
        let package = dir.join("package");
        fs::write(&source, b"test payload").unwrap();
        let trailer = pack_sfx_executable(&source, &[(APP_EXE_NAME, &source)], &package).unwrap();
        let target = dir.join("installed");
        let options = InstallOptions {
            install_dir: target.to_string_lossy().into_owned(),
            ..InstallOptions::default()
        };
        let result = execute_install_pipeline(
            &package,
            &trailer,
            &options,
            false,
            Some(std::process::id()),
            |_, _| {},
        );
        let extracted = target.exists();
        fs::remove_dir_all(&dir).unwrap();
        assert!(result.is_err(), "an installer cannot wait for itself");
        assert!(
            !extracted,
            "must stop before writing any installation files"
        );
    }

    #[test]
    fn parses_silent_relaunch_wait_pid_and_dir_flags() {
        let flags = CliFlags::parse_from([
            "--silent",
            "--relaunch",
            "--wait-pid",
            "4242",
            "--dir",
            r"D:\Apps\Lighterm",
        ])
        .unwrap();
        assert!(flags.silent);
        assert!(flags.relaunch);
        assert_eq!(flags.wait_pid, Some(4242));
        assert_eq!(flags.dir.as_deref(), Some(r"D:\Apps\Lighterm"));

        let eq_flags = CliFlags::parse_from([
            "--silent",
            "--relaunch",
            "--wait-pid=9001",
            "--dir=C:\\Custom\\Lighterm",
        ])
        .unwrap();
        assert!(eq_flags.silent);
        assert!(eq_flags.relaunch);
        assert_eq!(eq_flags.wait_pid, Some(9001));
        assert_eq!(eq_flags.dir.as_deref(), Some(r"C:\Custom\Lighterm"));
    }

    #[test]
    fn rejects_missing_invalid_and_duplicate_wait_pids() {
        for args in [
            vec!["--wait-pid"],
            vec!["--wait-pid", "--dir", "other"],
            vec!["--wait-pid="],
            vec!["--wait-pid", "0"],
            vec!["--wait-pid=-1"],
            vec!["--wait-pid=abc"],
            vec!["--wait-pid=4294967296"],
            vec!["--wait-pid=1", "--wait-pid", "2"],
        ] {
            assert!(
                CliFlags::parse_from(args.iter().copied()).is_err(),
                "{args:?}"
            );
        }
        assert!(CliFlags::parse_from(["--silent"])
            .unwrap()
            .wait_pid
            .is_none());
    }
}
