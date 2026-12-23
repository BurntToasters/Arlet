//! Launch at startup through the per-user `Run` key. The entry starts Arlet
//! with `--autostart`, which startup uses to keep the window out of sight.
//! Windows keeps its own off switch for the entry (Task Manager, Startup
//! apps) under `StartupApproved`.

/// Value name under the Run key; the NSIS uninstaller deletes it by this name.
const VALUE_NAME: &str = "Arlet";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// The uninstaller deletes the value here too.
const APPROVED_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
/// Redirects the Run key so E2E runs never touch the real startup list.
const RUN_KEY_OVERRIDE_ENV: &str = "ARLET_E2E_RUN_KEY";
/// Argument the Run entry passes on sign-in.
pub const AUTOSTART_ARG: &str = "--autostart";

/// True when this process was started by the Run entry.
pub fn launched_at_startup() -> bool {
    std::env::args().any(|arg| arg == AUTOSTART_ARG)
}

/// Ordinary builds ignore the override, so the environment cannot redirect
/// writes to another registry key.
fn run_key_path() -> String {
    if !cfg!(feature = "e2e") {
        return RUN_KEY.to_string();
    }
    match std::env::var(RUN_KEY_OVERRIDE_ENV) {
        Ok(path) if !path.is_empty() => path,
        _ => RUN_KEY.to_string(),
    }
}

/// The environment a restart is started with. A deliberate restart (reset,
/// update, crash recovery, second launch during quit) is not a sign-in launch,
/// so it must not inherit the argument that keeps the window out of sight.
pub fn relaunch_env() -> tauri::Env {
    let mut env = tauri::Env::default();
    env.args_os
        .retain(|arg| arg.to_str() != Some(AUTOSTART_ARG));
    env
}

/// The test key stands in for both registry keys.
fn approved_key_path() -> String {
    let run = run_key_path();
    if run == RUN_KEY {
        APPROVED_KEY.to_string()
    } else {
        format!(r"{run}\StartupApproved")
    }
}

/// Windows marks a turned-off entry with an odd first byte.
fn marks_disabled(data: &[u8]) -> bool {
    data.first().is_some_and(|flag| flag & 1 == 1)
}

/// True when the user turned the entry off in Windows. An absent or
/// unreadable record means on, as Windows treats it.
pub fn disabled_by_windows() -> bool {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::System::Registry::{
            RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_BINARY,
        };
        let subkey = HSTRING::from(approved_key_path());
        let name = HSTRING::from(VALUE_NAME);
        // Windows writes 12 bytes.
        let mut data = [0u8; 64];
        let mut size = data.len() as u32;
        // SAFETY: the strings live for the call, and `data` holds `size` bytes.
        let read = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                &subkey,
                &name,
                RRF_RT_REG_BINARY,
                None,
                Some(data.as_mut_ptr().cast()),
                Some(&mut size),
            )
        };
        read.is_ok() && marks_disabled(&data[..(size as usize).min(data.len())])
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Removes Windows' off mark. Only for a switch the user just turned on.
pub fn enable_in_windows() -> Result<(), String> {
    #[cfg(windows)]
    {
        delete_value(&approved_key_path())
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

/// Quoted so an install path with spaces still launches.
fn run_command() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|error| format!("Unable to find Arlet: {error}"))?;
    Ok(format!("\"{}\" {AUTOSTART_ARG}", exe.display()))
}

/// Writes or removes the Run entry. A missing entry counts as removed.
pub fn apply(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        if enabled {
            write_value(&run_command()?)
        } else {
            delete_value(&run_key_path())
        }
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(())
    }
}

#[cfg(windows)]
fn write_value(command: &str) -> Result<(), String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    let subkey = HSTRING::from(run_key_path());
    let mut key = HKEY(std::ptr::null_mut());
    // SAFETY: `key` receives the opened handle, and `subkey` lives for the call.
    unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &subkey,
            None,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            None,
            &mut key,
            None,
        )
    }
    .ok()
    .map_err(|error| format!("Unable to open the startup registry key: {error}"))?;
    // REG_SZ data is UTF-16LE with a terminating NUL.
    let data: Vec<u8> = command
        .encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(u16::to_le_bytes)
        .collect();
    let name = HSTRING::from(VALUE_NAME);
    // SAFETY: `key` is open until the close below, and `data` lives for the call.
    let written = unsafe { RegSetValueExW(key, &name, None, REG_SZ, Some(&data)) };
    // SAFETY: `key` was opened by RegCreateKeyExW above and is closed once.
    unsafe {
        let _ = RegCloseKey(key);
    }
    written
        .ok()
        .map_err(|error| format!("Unable to write the startup entry: {error}"))
}

#[cfg(windows)]
fn delete_value(key_path: &str) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
    };
    let subkey = HSTRING::from(key_path);
    let mut key = HKEY(std::ptr::null_mut());
    // SAFETY: `key` receives the opened handle, and `subkey` lives for the call.
    let opened =
        unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, &subkey, None, KEY_SET_VALUE, &mut key) };
    if opened == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    opened
        .ok()
        .map_err(|error| format!("Unable to open the startup registry key: {error}"))?;
    let name = HSTRING::from(VALUE_NAME);
    // SAFETY: `key` is open until the close below, and `name` lives for the call.
    let deleted = unsafe { RegDeleteValueW(key, &name) };
    // SAFETY: `key` was opened by RegOpenKeyExW above and is closed once.
    unsafe {
        let _ = RegCloseKey(key);
    }
    if deleted == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    deleted
        .ok()
        .map_err(|error| format!("Unable to remove the startup entry: {error}"))
}
