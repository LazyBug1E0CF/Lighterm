use std::borrow::Cow;
use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::core::{Owned, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    ERROR_INVALID_PARAMETER, LPARAM, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM,
};
use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
use windows::Win32::UI::WindowsAndMessaging::{
    SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
};
use winreg::enums::{RegType, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::{RegKey, RegValue};

pub use crate::config::InstallManifest;
use crate::config::{
    append_to_user_path, remove_from_user_path, resolve_existing_install_options, InstallOptions,
    APP_EXE_NAME, APP_NAME, APP_VERSION, MANIFEST_FILE_NAME, UNINSTALL_EXE_NAME,
};
use crate::i18n::tr;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const UNINSTALL_REG_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Lighterm";
const DIR_SHELL_SUBKEY: &str = r"Software\Classes\Directory\shell\Lighterm";
const DIR_BG_SHELL_SUBKEY: &str = r"Software\Classes\Directory\Background\shell\Lighterm";

fn to_wide_null(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

fn encode_utf16_reg_bytes(s: &str) -> Vec<u8> {
    s.encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn decode_utf16_reg_bytes(bytes: &[u8]) -> String {
    let mut u16s: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    while u16s.last() == Some(&0) {
        u16s.pop();
    }
    String::from_utf16_lossy(&u16s)
}

/// Returns free bytes available to the current user on the volume containing `path`.
pub fn get_free_disk_bytes(path: &Path) -> Result<u64, String> {
    let mut probe = path.to_path_buf();
    while !probe.exists() {
        match probe.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => probe = parent.to_path_buf(),
            _ => break,
        }
    }
    if !probe.exists() {
        probe = PathBuf::from(r"C:\");
    }

    let wide = to_wide_null(probe.as_os_str());
    let mut free_bytes: u64 = 0;
    unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR::from_raw(wide.as_ptr()),
            Some(&mut free_bytes),
            None,
            None,
        )
        .map_err(|e| {
            format!(
                "Failed querying disk free space for '{}': {e}",
                probe.display()
            )
        })?;
    }
    Ok(free_bytes)
}

fn wait_for_process_exit(target_exe: &Path, pid: u32, timeout_ms: u32) -> Result<(), String> {
    if pid == 0 || pid == std::process::id() {
        return Err(format!("Invalid --wait-pid: {pid}"));
    }

    // Query and wait on the same handle so a recycled PID cannot change the target.
    let rights = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
    let process = match unsafe { OpenProcess(rights, false, pid) } {
        Ok(handle) => unsafe { Owned::new(handle) },
        // The application may have exited before the installer started.
        Err(err) if err.code() == ERROR_INVALID_PARAMETER.to_hresult() => return Ok(()),
        Err(err) => return Err(format!("Cannot open process {pid}: {err}")),
    };

    let mut image = vec![0u16; 32_768];
    let mut len = image.len() as u32;
    let query = unsafe {
        QueryFullProcessImageNameW(
            *process,
            PROCESS_NAME_WIN32,
            PWSTR(image.as_mut_ptr()),
            &mut len,
        )
    };
    if let Err(err) = query {
        if unsafe { WaitForSingleObject(*process, 0) } == WAIT_OBJECT_0 {
            return Ok(());
        }
        return Err(format!("Cannot identify process {pid}: {err}"));
    }
    let image = PathBuf::from(OsString::from_wide(&image[..len as usize]));
    let actual = image
        .canonicalize()
        .map_err(|e| format!("Cannot resolve process {pid}: {e}"))?;
    let expected = target_exe
        .canonicalize()
        .map_err(|e| format!("Cannot resolve '{}': {e}", target_exe.display()))?;
    if actual != expected {
        return Err(format!(
            "Process {pid} does not match '{}'",
            target_exe.display()
        ));
    }

    match unsafe { WaitForSingleObject(*process, timeout_ms) } {
        WAIT_OBJECT_0 => Ok(()),
        WAIT_TIMEOUT => Err(format!(
            "Timed out waiting for Lighterm (PID {pid}) to exit"
        )),
        WAIT_FAILED => Err(format!(
            "Cannot wait for process {pid}: {}",
            io::Error::last_os_error()
        )),
        other => Err(format!(
            "Unexpected wait result for process {pid}: {other:?}"
        )),
    }
}

/// Wait for a safe install or uninstall without terminating any running process.
pub fn wait_for_target_release(target_exe: &Path, wait_pid: Option<u32>) -> Result<(), String> {
    if let Some(pid) = wait_pid {
        wait_for_process_exit(target_exe, pid, 6_000)?;
    }

    // Other instances can keep the executable locked after the initiating process exits.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match OpenOptions::new().write(true).open(target_exe) {
            Ok(_) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err)
                if Instant::now() < deadline
                    && (err.kind() == io::ErrorKind::PermissionDenied
                        || matches!(err.raw_os_error(), Some(32 | 33))) =>
            {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(err) => {
                return Err(format!(
                    "Cannot modify '{}'. Close Lighterm instances using this installation and retry. {err}",
                    target_exe.display()
                ));
            }
        }
    }
}

/// Queries `HKCU\...\Uninstall\Lighterm\InstallLocation` if previously installed.
pub fn query_installed_dir_from_registry() -> Option<PathBuf> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey(UNINSTALL_REG_SUBKEY).ok()?;
    let loc: String = key.get_value("InstallLocation").ok()?;
    let trimmed = loc.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

/// Infers installation integration options from system shortcuts, PATH, and Explorer registry keys
/// when an existing installation lacks `install-manifest.json`.
pub fn probe_system_install_options(install_dir: &Path) -> InstallOptions {
    let install_dir_str = install_dir.to_string_lossy().into_owned();
    let has_existing_install =
        install_dir.join(APP_EXE_NAME).exists() || query_installed_dir_from_registry().is_some();
    if !has_existing_install {
        return InstallOptions {
            install_dir: install_dir_str,
            ..InstallOptions::default()
        };
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let add_to_path = hkcu
        .open_subkey_with_flags("Environment", KEY_READ)
        .ok()
        .and_then(|env_key| env_key.get_raw_value("Path").ok())
        .map(|val| {
            let existing = decode_utf16_reg_bytes(&val.bytes);
            append_to_user_path(&existing, &install_dir_str).is_none()
        })
        .unwrap_or(false);

    let context_menu = hkcu.open_subkey(DIR_SHELL_SUBKEY).is_ok();

    InstallOptions {
        install_dir: install_dir_str,
        desktop_shortcut: desktop_shortcut_path().is_some_and(|p| p.exists()),
        start_menu_shortcut: start_menu_shortcut_path().is_some_and(|p| p.exists()),
        add_to_path,
        context_menu,
    }
}

/// Loads preserved installation options from `install-manifest.json` or system probes.
pub fn load_existing_install_options(cli_dir: Option<&str>) -> InstallOptions {
    let reg_dir = query_installed_dir_from_registry();
    resolve_existing_install_options(cli_dir, reg_dir.as_deref(), probe_system_install_options)
}

/// Appends a diagnostic line to `%TEMP%\lighterm-silent-update.log` on silent install errors.
pub fn append_silent_update_log(message: &str) {
    let log_path = std::env::temp_dir().join("lighterm-silent-update.log");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "[{ts}] {message}");
    }
}

fn create_shortcut(
    lnk_path: &Path,
    target_exe: &Path,
    working_dir: &Path,
    description: &str,
) -> Result<(), String> {
    if let Some(parent) = lnk_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "Failed creating shortcut folder '{}': {e}",
                parent.display()
            )
        })?;
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = hr.is_ok();

        let res = (|| -> Result<(), String> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance(ShellLink) failed: {e}"))?;

            let target_h = HSTRING::from(target_exe.as_os_str());
            let dir_h = HSTRING::from(working_dir.as_os_str());
            let desc_h = HSTRING::from(description);
            let lnk_h = HSTRING::from(lnk_path.as_os_str());

            link.SetPath(&target_h)
                .map_err(|e| format!("IShellLinkW::SetPath failed: {e}"))?;
            link.SetWorkingDirectory(&dir_h)
                .map_err(|e| format!("IShellLinkW::SetWorkingDirectory failed: {e}"))?;
            link.SetDescription(&desc_h)
                .map_err(|e| format!("IShellLinkW::SetDescription failed: {e}"))?;
            link.SetIconLocation(&target_h, 0)
                .map_err(|e| format!("IShellLinkW::SetIconLocation failed: {e}"))?;

            let persist: IPersistFile = windows::core::Interface::cast(&link)
                .map_err(|e| format!("Cast to IPersistFile failed: {e}"))?;
            persist
                .Save(&lnk_h, true)
                .map_err(|e| format!("IPersistFile::Save('{}') failed: {e}", lnk_path.display()))?;

            Ok(())
        })();

        if should_uninit {
            CoUninitialize();
        }
        res
    }
}

fn desktop_shortcut_path() -> Option<PathBuf> {
    dirs::desktop_dir().map(|d| d.join(format!("{APP_NAME}.lnk")))
}

fn start_menu_shortcut_path() -> Option<PathBuf> {
    dirs::data_dir().map(|d| {
        d.join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join(format!("{APP_NAME}.lnk"))
    })
}

fn broadcast_environment_change() {
    let wide = to_wide_null(OsStr::new("Environment"));
    unsafe {
        let mut _result: usize = 0;
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(wide.as_ptr() as isize),
            SMTO_ABORTIFHUNG,
            1000,
            Some(&mut _result),
        );
    }
}

fn update_user_path(install_dir: &Path, add: bool) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let env_key = hkcu
        .open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
        .or_else(|_| hkcu.create_subkey("Environment").map(|(k, _)| k))
        .map_err(|e| format!("Failed opening HKCU\\Environment: {e}"))?;

    let existing = match env_key.get_raw_value("Path") {
        Ok(val) => decode_utf16_reg_bytes(&val.bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(format!("Failed reading HKCU\\Environment\\Path: {err}")),
    };

    let dir_str = install_dir.to_string_lossy();
    let next_value = if add {
        append_to_user_path(&existing, &dir_str)
    } else {
        remove_from_user_path(&existing, &dir_str)
    };

    if let Some(updated) = next_value {
        let reg_val = RegValue {
            bytes: Cow::Owned(encode_utf16_reg_bytes(&updated)),
            vtype: RegType::REG_EXPAND_SZ,
        };
        env_key
            .set_raw_value("Path", &reg_val)
            .map_err(|e| format!("Failed updating HKCU\\Environment\\Path: {e}"))?;
        broadcast_environment_change();
    }

    Ok(())
}

fn set_context_menu_entries(target_exe: &Path, enabled: bool) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if !enabled {
        let _ = hkcu.delete_subkey_all(DIR_SHELL_SUBKEY);
        let _ = hkcu.delete_subkey_all(DIR_BG_SHELL_SUBKEY);
        return Ok(());
    }

    let exe_str = target_exe.to_string_lossy();
    let icon_val = format!("{exe_str},0");
    let cmd_val = format!("\"{exe_str}\" \"%V\"");

    for base_subkey in [DIR_SHELL_SUBKEY, DIR_BG_SHELL_SUBKEY] {
        let (shell_key, _) = hkcu
            .create_subkey(base_subkey)
            .map_err(|e| format!("Failed creating context menu key '{base_subkey}': {e}"))?;
        shell_key
            .set_value("", &tr("Open Lighterm here"))
            .and_then(|_| shell_key.set_value("Icon", &icon_val))
            .map_err(|e| format!("Failed configuring context menu key '{base_subkey}': {e}"))?;

        let (cmd_key, _) = shell_key
            .create_subkey("command")
            .map_err(|e| format!("Failed creating command subkey under '{base_subkey}': {e}"))?;
        cmd_key
            .set_value("", &cmd_val)
            .map_err(|e| format!("Failed setting context menu command: {e}"))?;
    }

    Ok(())
}

fn write_uninstall_registry(
    install_dir: &Path,
    target_exe: &Path,
    uninstall_exe: &Path,
    uncompressed_bytes: u64,
) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(UNINSTALL_REG_SUBKEY)
        .map_err(|e| format!("Failed creating Uninstall registry entry: {e}"))?;

    let exe_str = target_exe.to_string_lossy().into_owned();
    let dir_str = install_dir.to_string_lossy().into_owned();
    let uninstall_str = format!("\"{}\" --uninstall", uninstall_exe.to_string_lossy());
    let quiet_str = format!(
        "\"{}\" --uninstall --silent",
        uninstall_exe.to_string_lossy()
    );
    let estimated_kb = ((uncompressed_bytes / 1024).max(1)) as u32;

    key.set_value("DisplayName", &APP_NAME)
        .and_then(|_| key.set_value("DisplayVersion", &APP_VERSION))
        .and_then(|_| key.set_value("Publisher", &APP_NAME))
        .and_then(|_| key.set_value("DisplayIcon", &format!("{exe_str},0")))
        .and_then(|_| key.set_value("InstallLocation", &dir_str))
        .and_then(|_| key.set_value("UninstallString", &uninstall_str))
        .and_then(|_| key.set_value("QuietUninstallString", &quiet_str))
        .and_then(|_| key.set_value("NoModify", &1u32))
        .and_then(|_| key.set_value("NoRepair", &1u32))
        .and_then(|_| key.set_value("EstimatedSize", &estimated_kb))
        .map_err(|e| format!("Failed writing Uninstall registry values: {e}"))?;

    Ok(())
}

/// Applies shortcuts, PATH, Explorer context menu, Uninstall entry, and install manifest
/// after `lighterm.exe` and `uninstall.exe` have been extracted.
pub fn apply_install_integrations(
    options: &InstallOptions,
    uncompressed_bytes: u64,
    touch_system_integration: bool,
    on_progress: &mut dyn FnMut(f64, &str),
) -> Result<(), String> {
    let install_dir = PathBuf::from(&options.install_dir);
    let target_exe = install_dir.join(APP_EXE_NAME);
    let uninstall_exe = install_dir.join(UNINSTALL_EXE_NAME);

    if touch_system_integration {
        on_progress(0.90, tr("Creating shortcuts and system integrations…"));
        if let Some(desktop_lnk) = desktop_shortcut_path() {
            if options.desktop_shortcut {
                create_shortcut(
                    &desktop_lnk,
                    &target_exe,
                    &install_dir,
                    tr("Lighterm Terminal & SSH/SFTP Workbench"),
                )?;
            } else {
                let _ = fs::remove_file(&desktop_lnk);
            }
        }

        if let Some(start_lnk) = start_menu_shortcut_path() {
            if options.start_menu_shortcut {
                create_shortcut(
                    &start_lnk,
                    &target_exe,
                    &install_dir,
                    tr("Lighterm Terminal & SSH/SFTP Workbench"),
                )?;
            } else {
                let _ = fs::remove_file(&start_lnk);
            }
        }

        update_user_path(&install_dir, options.add_to_path)?;
        set_context_menu_entries(&target_exe, options.context_menu)?;

        on_progress(0.95, tr("Registering the uninstaller with Windows…"));
        write_uninstall_registry(
            &install_dir,
            &target_exe,
            &uninstall_exe,
            uncompressed_bytes,
        )?;
    }

    let manifest = InstallManifest {
        version: APP_VERSION.to_string(),
        install_dir: options.install_dir.clone(),
        options: options.clone(),
    };
    let manifest_json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("Failed serializing install manifest: {e}"))?;
    fs::write(install_dir.join(MANIFEST_FILE_NAME), manifest_json)
        .map_err(|e| format!("Failed writing install manifest: {e}"))?;

    on_progress(1.0, tr("Installation complete"));
    Ok(())
}

/// Resolves the installation directory for uninstall mode using manifest, registry, or exe parent.
pub fn resolve_uninstall_dir(cli_dir: Option<&str>, current_exe: &Path) -> PathBuf {
    if let Some(dir) = cli_dir {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir.trim());
        }
    }

    if let Some(parent) = current_exe.parent() {
        if parent.join(MANIFEST_FILE_NAME).exists() || parent.join(APP_EXE_NAME).exists() {
            return parent.to_path_buf();
        }
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey(UNINSTALL_REG_SUBKEY) {
        if let Ok(loc) = key.get_value::<String, _>("InstallLocation") {
            if !loc.trim().is_empty() {
                return PathBuf::from(loc);
            }
        }
    }

    crate::config::default_install_dir()
}

/// Removes Lighterm binaries, shortcuts, registry entries, and optionally user config data.
pub fn run_uninstall(
    install_dir: &Path,
    purge_user_data: bool,
    touch_system_integration: bool,
    wait_pid: Option<u32>,
    on_progress: &mut dyn FnMut(f64, &str),
) -> Result<(), String> {
    let target_exe = install_dir.join(APP_EXE_NAME);

    on_progress(0.15, tr("Checking that Lighterm has exited…"));
    wait_for_target_release(&target_exe, wait_pid)?;

    on_progress(0.40, tr("Removing application files…"));
    if target_exe.exists() {
        fs::remove_file(&target_exe)
            .map_err(|e| format!("Failed removing '{}': {e}", target_exe.display()))?;
    }
    let manifest_path = install_dir.join(MANIFEST_FILE_NAME);
    if manifest_path.exists() {
        let _ = fs::remove_file(&manifest_path);
    }

    if touch_system_integration {
        on_progress(0.65, tr("Removing shortcuts, PATH and registry entries…"));
        if let Some(desktop_lnk) = desktop_shortcut_path() {
            let _ = fs::remove_file(desktop_lnk);
        }
        if let Some(start_lnk) = start_menu_shortcut_path() {
            let _ = fs::remove_file(start_lnk);
        }
        let _ = update_user_path(install_dir, false);
        let _ = set_context_menu_entries(&target_exe, false);

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let _ = hkcu.delete_subkey_all(UNINSTALL_REG_SUBKEY);
    }

    if purge_user_data {
        on_progress(0.85, tr("Deleting personal settings and host data…"));
        if let Some(roaming) = dirs::data_dir() {
            let _ = fs::remove_dir_all(roaming.join("com.lighterm.app"));
        }
        if let Some(local) = dirs::data_local_dir() {
            let _ = fs::remove_dir_all(local.join("com.lighterm.app"));
        }
    }

    // Remove uninstall.exe directly if we are NOT currently running from it; otherwise defer self-delete.
    if let Ok(current_exe) = std::env::current_exe() {
        let uninstall_exe = install_dir.join(UNINSTALL_EXE_NAME);
        let same_dir = current_exe
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .zip(install_dir.canonicalize().ok())
            .is_some_and(|(a, b)| a == b);
        if !same_dir && uninstall_exe.exists() {
            let _ = fs::remove_file(&uninstall_exe);
            let _ = fs::remove_dir(install_dir);
        }
    }

    on_progress(1.0, tr("Uninstall complete"));
    Ok(())
}

/// If running from `<install_dir>\uninstall.exe`, spawns a detached hidden `cmd.exe`
/// that deletes `uninstall.exe` and removes the empty directory after process exit.
pub fn schedule_self_delete_if_inside(install_dir: &Path) {
    let Ok(current_exe) = std::env::current_exe() else {
        return;
    };
    let same_dir = current_exe
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .zip(install_dir.canonicalize().ok())
        .is_some_and(|(a, b)| a == b);
    if !same_dir {
        return;
    }

    let exe_str = current_exe.to_string_lossy();
    let dir_str = install_dir.to_string_lossy();
    let cmd_script =
        format!("ping 127.0.0.1 -n 2 > nul & del /f /q \"{exe_str}\" & rmdir \"{dir_str}\"");

    let _ = Command::new("cmd.exe")
        .args(["/C", &cmd_script])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

/// Launches the installed `lighterm.exe` detached from the installer process.
pub fn launch_installed_app(install_dir: &Path) -> Result<(), String> {
    let exe_path = install_dir.join(APP_EXE_NAME);
    Command::new(&exe_path)
        .current_dir(install_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed launching '{}': {e}", exe_path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_pid_leaves_other_instances_running() {
        // The test executable doubles as a harmless app that exits when its stdin closes.
        const CHILD: &str = "LIGHTERM_TEST_WAIT_FOR_STDIN";
        if std::env::var_os(CHILD).is_some() {
            io::copy(&mut io::stdin(), &mut io::sink()).unwrap();
            return;
        }
        let root = std::env::temp_dir().join(format!("lighterm-instances-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let copy_app = |folder: &str| {
            let dir = root.join(folder);
            fs::create_dir(&dir).unwrap();
            let path = dir.join(APP_EXE_NAME);
            fs::copy(std::env::current_exe().unwrap(), &path).unwrap();
            path
        };
        let start = |path: &Path| {
            Command::new(path)
                .args([
                    "--exact",
                    "win_ops::tests::wait_pid_leaves_other_instances_running",
                ])
                .env(CHILD, "1")
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .unwrap()
        };
        let target = copy_app("安装 A");
        let other_path = copy_app("B");
        let mut caller = start(&target);
        let mut sibling = start(&target);
        let mut other = start(&other_path);

        let wrong_pid = wait_for_target_release(&target, Some(other.id())).unwrap_err();
        assert!(wrong_pid.contains("does not match"), "{wrong_pid}");
        let timeout = wait_for_process_exit(&target, caller.id(), 0).unwrap_err();
        assert!(timeout.contains("Timed out"), "{timeout}");
        assert!(caller.try_wait().unwrap().is_none());

        // The caller exits, but the second process using the same file still blocks replacement.
        drop(caller.stdin.take());
        wait_for_process_exit(&target, caller.id(), 6_000).unwrap();
        assert!(caller.wait().unwrap().success());
        // A manual uninstall has no PID. It must also leave the active installation alone.
        let install_dir = target.parent().unwrap();
        let result = run_uninstall(install_dir, false, false, None, &mut |_, _| {});
        assert!(result.is_err());
        assert!(target.is_file());
        assert!(sibling.try_wait().unwrap().is_none());

        drop(sibling.stdin.take());
        wait_for_target_release(&target, Some(sibling.id())).unwrap();
        assert!(sibling.wait().unwrap().success());
        wait_for_target_release(&target, Some(caller.id())).unwrap();
        assert!(other.try_wait().unwrap().is_none());
        drop(other.stdin.take());
        assert!(other.wait().unwrap().success());
        fs::remove_dir_all(root).unwrap();
    }
}
