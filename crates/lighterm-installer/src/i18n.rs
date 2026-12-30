//! The installer runs before the plugin kernel is available. Embed the installer
//! resources from the built-in language packs and follow the Windows UI language.
use std::collections::BTreeMap;
use std::sync::OnceLock;

const SIMPLIFIED: &str = include_str!("../../../src/plugins/languages/installer/zh-Hans.json");
const TRADITIONAL: &str = include_str!("../../../src/plugins/languages/installer/zh-Hant.json");

#[cfg(windows)]
fn system_language() -> &'static str {
    use windows::Win32::Globalization::GetUserDefaultUILanguage;

    // Windows LANGIDs for Chinese UI languages, including neutral script IDs.
    match unsafe { GetUserDefaultUILanguage() } {
        0x0404 | 0x0c04 | 0x1404 | 0x7c04 => "zh-Hant", // Taiwan, Hong Kong, Macao
        0x0004 | 0x0804 | 0x1004 | 0x7804 => "zh-Hans", // Chinese, mainland China, Singapore
        _ => "en",
    }
}

#[cfg(not(windows))]
fn system_language() -> &'static str {
    "en"
}

type Messages = BTreeMap<String, String>;

fn messages_for(locale: &str) -> Messages {
    let raw = match locale {
        "zh-Hans" => SIMPLIFIED,
        "zh-Hant" => TRADITIONAL,
        _ => return Messages::new(),
    };
    serde_json::from_str(raw).unwrap_or_default()
}

fn messages() -> &'static Messages {
    static MESSAGES: OnceLock<Messages> = OnceLock::new();
    MESSAGES.get_or_init(|| messages_for(system_language()))
}

pub fn tr(key: &str) -> &str {
    messages().get(key).map(String::as_str).unwrap_or(key)
}

pub fn ui_html() -> String {
    let json = serde_json::to_string(messages())
        .unwrap()
        .replace('<', "\\u003c");
    include_str!("ui.html")
        .replacen("lang=\"en\"", &format!("lang=\"{}\"", system_language()), 1)
        .replacen("/* language pack */ {}", &json, 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installer_packs_cover_the_same_messages() {
        let simplified = messages_for("zh-Hans");
        let traditional = messages_for("zh-Hant");
        assert!(simplified.keys().eq(traditional.keys()));
        assert_eq!(simplified["Install"], "开始安装");
        assert_eq!(traditional["Install"], "開始安裝");
        assert!(messages_for("en").is_empty());
        for (source, text) in simplified.iter().chain(traditional.iter()) {
            for token in ["{version}", "{path}", "{size}"] {
                assert_eq!(source.matches(token).count(), text.matches(token).count());
            }
        }
        let page = ui_html();
        assert!(!page.contains("/* language pack */"));
        assert!(page.contains(&format!("lang=\"{}\"", system_language())));
    }
}
