use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const APP_NAME: &str = "Lighterm";
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_EXE_NAME: &str = "lighterm.exe";
pub const UNINSTALL_EXE_NAME: &str = "uninstall.exe";
pub const MANIFEST_FILE_NAME: &str = "install-manifest.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallOptions {
    pub install_dir: String,
    pub desktop_shortcut: bool,
    pub start_menu_shortcut: bool,
    pub add_to_path: bool,
    pub context_menu: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallManifest {
    pub version: String,
    pub install_dir: String,
    pub options: InstallOptions,
}

impl Default for InstallOptions {
    fn default() -> Self {
        Self {
            install_dir: default_install_dir().to_string_lossy().into_owned(),
            desktop_shortcut: true,
            start_menu_shortcut: true,
            add_to_path: false,
            context_menu: false,
        }
    }
}

/// Returns `%LOCALAPPDATA%\Programs\Lighterm` (or a safe fallback when unavailable).
pub fn default_install_dir() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from(r"C:\Users\Public"));
    base.join("Programs").join(APP_NAME)
}

/// Ensures user-selected installation folders always terminate in a dedicated `Lighterm` directory
/// so uninstall cleanup never removes a shared parent folder.
pub fn normalize_browse_folder(picked: &Path) -> PathBuf {
    let is_lighterm = picked
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(APP_NAME));
    if is_lighterm {
        picked.to_path_buf()
    } else {
        picked.join(APP_NAME)
    }
}

fn normalize_path_entry(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let without_trailing = trimmed.trim_end_matches(['\\', '/']);
    without_trailing.to_ascii_lowercase()
}

/// Appends `dir` to a semicolon-separated Windows `PATH` value if not already present.
/// Returns `None` if `dir` is already listed.
pub fn append_to_user_path(existing: &str, dir: &str) -> Option<String> {
    let target_norm = normalize_path_entry(dir);
    if target_norm.is_empty() {
        return None;
    }

    let mut entries: Vec<String> = existing
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();

    if entries
        .iter()
        .any(|entry| normalize_path_entry(entry) == target_norm)
    {
        return None;
    }

    entries.push(dir.trim().trim_end_matches(['\\', '/']).to_string());
    Some(entries.join(";"))
}

/// Removes `dir` from a semicolon-separated Windows `PATH` value if present.
/// Returns `None` if `dir` was not in `existing`.
pub fn remove_from_user_path(existing: &str, dir: &str) -> Option<String> {
    let target_norm = normalize_path_entry(dir);
    if target_norm.is_empty() {
        return None;
    }

    let mut changed = false;
    let kept: Vec<String> = existing
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|entry| {
            let matches = normalize_path_entry(entry) == target_norm;
            if matches {
                changed = true;
            }
            !matches
        })
        .map(ToString::to_string)
        .collect();

    if changed {
        Some(kept.join(";"))
    } else {
        None
    }
}

/// Reads and parses `install-manifest.json` inside `install_dir` if present and valid.
pub fn read_install_manifest(install_dir: &Path) -> Option<InstallManifest> {
    let raw = fs::read_to_string(install_dir.join(MANIFEST_FILE_NAME)).ok()?;
    serde_json::from_str::<InstallManifest>(&raw).ok()
}

/// Resolves target directory (`cli_dir` -> `registry_dir` -> `default_install_dir`) and returns
/// preserved `InstallOptions` from `install-manifest.json` or `fallback_options`.
pub fn resolve_existing_install_options<F>(
    cli_dir: Option<&str>,
    registry_dir: Option<&Path>,
    fallback_options: F,
) -> InstallOptions
where
    F: FnOnce(&Path) -> InstallOptions,
{
    let target_dir = cli_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            registry_dir
                .filter(|p| !p.as_os_str().is_empty())
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(default_install_dir);

    let target_dir_str = target_dir.to_string_lossy().into_owned();
    if let Some(manifest) = read_install_manifest(&target_dir) {
        let mut opts = manifest.options;
        opts.install_dir = target_dir_str;
        return opts;
    }

    let mut opts = fallback_options(&target_dir);
    opts.install_dir = target_dir_str;
    opts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_options_match_requirements() {
        let opts = InstallOptions::default();
        assert!(opts.desktop_shortcut);
        assert!(opts.start_menu_shortcut);
        assert!(!opts.add_to_path);
        assert!(!opts.context_menu);
        assert!(opts.install_dir.ends_with("Lighterm"));
    }

    #[test]
    fn browse_folder_appends_lighterm_unless_already_named_lighterm() {
        assert_eq!(
            normalize_browse_folder(Path::new(r"D:\Apps")),
            PathBuf::from(r"D:\Apps\Lighterm")
        );
        assert_eq!(
            normalize_browse_folder(Path::new(r"D:\Apps\lighterm")),
            PathBuf::from(r"D:\Apps\lighterm")
        );
    }

    #[test]
    fn user_path_append_and_remove_are_case_insensitive_and_idempotent() {
        let existing = r"%USERPROFILE%\AppData\Local\Microsoft\WindowsApps;C:\Tools\";
        assert_eq!(append_to_user_path(existing, r"c:\tools"), None);

        let updated = append_to_user_path(existing, r"C:\Users\MingL\AppData\Local\Programs\Lighterm\")
            .expect("should append new dir");
        assert!(updated.ends_with(r";C:\Users\MingL\AppData\Local\Programs\Lighterm"));
        assert!(updated.contains(r"%USERPROFILE%\AppData\Local\Microsoft\WindowsApps"));

        assert_eq!(
            remove_from_user_path(&updated, r"c:\users\mingl\appdata\local\programs\lighterm"),
            Some(r"%USERPROFILE%\AppData\Local\Microsoft\WindowsApps;C:\Tools\".to_string())
        );
        assert_eq!(
            remove_from_user_path(existing, r"D:\NonExistent"),
            None
        );
    }

    fn temp_test_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lighterm-cfg-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_existing_install_options_preserves_manifest_in_cli_dir() {
        let dir = temp_test_dir("cli-manifest");
        let manifest = InstallManifest {
            version: "0.1.3".to_string(),
            install_dir: r"C:\Old\Path".to_string(),
            options: InstallOptions {
                install_dir: r"C:\Old\Path".to_string(),
                desktop_shortcut: false,
                start_menu_shortcut: true,
                add_to_path: true,
                context_menu: true,
            },
        };
        fs::write(
            dir.join(MANIFEST_FILE_NAME),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let dir_str = dir.to_string_lossy().into_owned();
        let resolved = resolve_existing_install_options(Some(&dir_str), None, |_| {
            panic!("fallback should not be called when manifest is valid")
        });

        assert_eq!(resolved.install_dir, dir_str);
        assert!(!resolved.desktop_shortcut);
        assert!(resolved.start_menu_shortcut);
        assert!(resolved.add_to_path);
        assert!(resolved.context_menu);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_existing_install_options_falls_back_to_registry_dir_then_fallback() {
        let reg_dir = temp_test_dir("reg-manifest");
        let manifest = InstallManifest {
            version: "0.1.2".to_string(),
            install_dir: reg_dir.to_string_lossy().into_owned(),
            options: InstallOptions {
                install_dir: reg_dir.to_string_lossy().into_owned(),
                desktop_shortcut: false,
                start_menu_shortcut: false,
                add_to_path: true,
                context_menu: false,
            },
        };
        fs::write(
            reg_dir.join(MANIFEST_FILE_NAME),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let from_reg = resolve_existing_install_options(None, Some(&reg_dir), |_| {
            panic!("fallback should not be called when registry manifest is valid")
        });
        assert_eq!(from_reg.install_dir, reg_dir.to_string_lossy().into_owned());
        assert!(!from_reg.desktop_shortcut);
        assert!(!from_reg.start_menu_shortcut);
        assert!(from_reg.add_to_path);
        assert!(!from_reg.context_menu);

        let corrupt_dir = temp_test_dir("corrupt-manifest");
        fs::write(corrupt_dir.join(MANIFEST_FILE_NAME), "{not-valid-json").unwrap();
        let corrupt_str = corrupt_dir.to_string_lossy().into_owned();
        let from_fallback =
            resolve_existing_install_options(Some(&corrupt_str), None, |target| InstallOptions {
                install_dir: target.to_string_lossy().into_owned(),
                desktop_shortcut: false,
                start_menu_shortcut: true,
                add_to_path: false,
                context_menu: true,
            });
        assert_eq!(from_fallback.install_dir, corrupt_str);
        assert!(!from_fallback.desktop_shortcut);
        assert!(from_fallback.context_menu);

        let _ = fs::remove_dir_all(&reg_dir);
        let _ = fs::remove_dir_all(&corrupt_dir);
    }
}
