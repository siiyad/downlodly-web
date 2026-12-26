use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde_json::{Map, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const STRICT_BIND_HOST: &str = "127.0.0.1";
pub const DEFAULT_HELPER_PORT: u16 = 17860;
pub const REQUIRED_PROTOCOL_VERSION: u64 = 1;
pub const MIN_TOKEN_LEN: usize = 32;

pub fn data_dir() -> PathBuf {
    if let Some(override_dir) = env::var_os("DOWNLODLY_DATA_DIR") {
        return PathBuf::from(override_dir);
    }
    #[cfg(windows)]
    {
        let base = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join("AppData").join("Local"));
        // Keep path short on Windows to avoid MAX_PATH (260) errors during remux.
        base.join("dl")
    }
    #[cfg(not(windows))]
    {
        let base = env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join(".local").join("share"));
        base.join("downlodly")
    }
}

pub fn config_path() -> PathBuf {
    #[cfg(windows)]
    {
        data_dir().join("config.json")
    }
    #[cfg(not(windows))]
    {
        let base = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join(".config"));
        base.join("downlodly").join("config.json")
    }
}

pub fn downloads_dir() -> PathBuf {
    home_dir().join("Downloads").join("Downlodly")
}

pub fn venv_dir() -> PathBuf {
    data_dir().join("venv")
}

pub fn tools_dir() -> PathBuf {
    data_dir().join("tools")
}

pub fn venv_python() -> PathBuf {
    #[cfg(windows)]
    {
        venv_dir().join("Scripts").join("python.exe")
    }
    #[cfg(not(windows))]
    {
        venv_dir().join("bin").join("python")
    }
}

pub fn venv_helper_bin() -> PathBuf {
    #[cfg(windows)]
    {
        venv_dir().join("Scripts").join("downlodly-helper.exe")
    }
    #[cfg(not(windows))]
    {
        venv_dir().join("bin").join("downlodly-helper")
    }
}

pub fn managed_uv_bin() -> PathBuf {
    #[cfg(windows)]
    {
        tools_dir().join("uv.exe")
    }
    #[cfg(not(windows))]
    {
        tools_dir().join("uv")
    }
}

pub fn install_stamp_path() -> PathBuf {
    venv_dir().join(".downlodly_install_stamp")
}

pub fn ytdlp_check_stamp_path() -> PathBuf {
    data_dir().join("ytdlp_check.json")
}

pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    }
    #[cfg(not(windows))]
    {
        env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    }
}

pub fn extra_search_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        tools_dir(),
        home_dir().join(".local").join("bin"),
        home_dir().join(".cargo").join("bin"),
    ];
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    #[cfg(windows)]
    {
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            dirs.push(base.join("Microsoft").join("WinGet").join("Links"));
        }
    }
    dirs
}

pub fn build_augmented_path() -> std::ffi::OsString {
    let mut entries = extra_search_dirs();
    if let Some(current) = env::var_os("PATH") {
        entries.extend(env::split_paths(&current));
    }
    env::join_paths(entries).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

pub fn find_executable(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates: Vec<String> = if name.ends_with(".exe") {
        vec![name.to_string()]
    } else {
        vec![format!("{name}.exe"), name.to_string()]
    };
    #[cfg(not(windows))]
    let candidates: Vec<String> = vec![name.to_string()];

    let mut search_dirs = extra_search_dirs();
    if let Some(path_var) = env::var_os("PATH") {
        search_dirs.extend(env::split_paths(&path_var));
    }

    for dir in search_dirs {
        for cand in &candidates {
            let full = dir.join(cand);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

pub fn load_or_create_pairing_token(path: &Path) -> Result<String, String> {
    let mut map = if path.is_file() {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    } else {
        Map::new()
    };

    if let Some(existing) = map.get("pairing_token").and_then(|v| v.as_str()) {
        let trimmed = existing.trim();
        if trimmed.len() >= MIN_TOKEN_LEN {
            return Ok(trimmed.to_string());
        }
    }

    let mut random_bytes = [0u8; 32];
    OsRng.fill_bytes(&mut random_bytes);
    let token = URL_SAFE_NO_PAD.encode(random_bytes);

    map.insert("pairing_token".to_string(), Value::String(token.clone()));

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create config folder {}: {e}", parent.display()))?;
    }

    let tmp_path = path.with_extension("tmp");
    let serialized = serde_json::to_string_pretty(&Value::Object(map))
        .map_err(|e| format!("Could not encode config JSON: {e}"))?;
    fs::write(&tmp_path, serialized)
        .map_err(|e| format!("Could not write config file: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }

    fs::rename(&tmp_path, path)
        .map_err(|e| format!("Could not finalize config file: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }

    Ok(token)
}

pub fn ffmpeg_install_hint() -> &'static str {
    #[cfg(windows)]
    {
        "winget install Gyan.FFmpeg"
    }
    #[cfg(target_os = "macos")]
    {
        "brew install ffmpeg"
    }
    #[cfg(target_os = "linux")]
    {
        "sudo apt install ffmpeg"
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        "Install ffmpeg and ffprobe and add them to PATH"
    }
}

pub fn uv_download_url() -> Result<&'static str, String> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Ok("https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip")
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        Ok("https://github.com/astral-sh/uv/releases/latest/download/uv-aarch64-pc-windows-msvc.zip")
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Ok("https://github.com/astral-sh/uv/releases/latest/download/uv-aarch64-apple-darwin.tar.gz")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Ok("https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-apple-darwin.tar.gz")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Ok("https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-unknown-linux-gnu.tar.gz")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Ok("https://github.com/astral-sh/uv/releases/latest/download/uv-aarch64-unknown-linux-gnu.tar.gz")
    }
    #[cfg(not(any(
        all(target_os = "windows", any(target_arch = "x86_64", target_arch = "aarch64")),
        all(target_os = "macos", any(target_arch = "x86_64", target_arch = "aarch64")),
        all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")),
    )))]
    {
        Err("Unsupported platform architecture for automatic uv bootstrap. Install uv manually.".to_string())
    }
}
