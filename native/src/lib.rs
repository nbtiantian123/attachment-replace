//! Sunbird native library for the attachment-replace plugin (Windows x86_64).
//!
//! Two exports, called from JS via `phoenix.native.call(lib, name, json)`:
//! - `pick_file`   {} -> {ok, path, filename, size} | {ok:false, cancelled}
//! - `upload_file` {path, uploadUrl} -> {ok, status} | {ok:false, error}
//!
//! The DLL only opens a file dialog and PUTs the picked file to Discord's
//! presigned upload_url. It never sees the account token; the JS plugin
//! owns every authenticated Discord request (upload slot + message PATCH).
//! ABI per crates/runtime/src/native.rs (Api version 1), same as chat-export.

use std::ffi::c_void;
use std::sync::atomic::{AtomicUsize, Ordering};

type Reply = unsafe extern "C" fn(slot: *mut c_void, bytes: *const u8, len: usize);

#[repr(C)]
pub struct Api {
    pub version: u32,
    pub context: usize,
    pub log: unsafe extern "C" fn(context: usize, level: u32, text: *const u8, len: usize),
    // Remaining function pointers are not used.
    pub _rest: [usize; 11],
}

static CONTEXT: AtomicUsize = AtomicUsize::new(0);
static LOG_FN: AtomicUsize = AtomicUsize::new(0);

fn log(level: u32, text: &str) {
    let f = LOG_FN.load(Ordering::SeqCst);
    if f != 0 {
        let log_fn: unsafe extern "C" fn(usize, u32, *const u8, usize) =
            unsafe { std::mem::transmute(f) };
        unsafe {
            log_fn(CONTEXT.load(Ordering::SeqCst), level, text.as_ptr(), text.len());
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn sunbird_native_init(api: *const Api) -> i32 {
    if api.is_null() {
        return 1;
    }
    let api = &*api;
    if api.version != 1 {
        return 1;
    }
    CONTEXT.store(api.context, Ordering::SeqCst);
    LOG_FN.store(api.log as usize, Ordering::SeqCst);
    log(2, "attachment-replace-native: init ok");
    0
}

#[no_mangle]
pub unsafe extern "C" fn sunbird_native_unload() {}

fn dispatch(
    arg: *const u8,
    len: usize,
    reply: Reply,
    slot: *mut c_void,
    name: &str,
    handler: fn(&serde_json::Value) -> serde_json::Value,
) {
    let json = if arg.is_null() || len == 0 {
        String::new()
    } else {
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(arg, len) }).into_owned()
    };
    let out = std::panic::catch_unwind(|| {
        let value: serde_json::Value =
            serde_json::from_str(&json).unwrap_or(serde_json::Value::Null);
        handler(&value).to_string()
    })
    .unwrap_or_else(|_| {
        serde_json::json!({"ok": false, "error": format!("internal panic in {name}")}).to_string()
    });
    log(2, &format!("attachment-replace-native: {name} -> {out}"));
    unsafe { reply(slot, out.as_ptr(), out.len()) };
}

/// phoenix.native.call(lib, "pick_file", "{}")
#[no_mangle]
pub unsafe extern "C" fn pick_file(
    arg: *const u8,
    len: usize,
    reply: Reply,
    slot: *mut c_void,
) {
    dispatch(arg, len, reply, slot, "pick_file", |_| pick_file_impl());
}

/// phoenix.native.call(lib, "upload_file", json)
/// {"path": "...", "uploadUrl": "https://..."}
#[no_mangle]
pub unsafe extern "C" fn upload_file(
    arg: *const u8,
    len: usize,
    reply: Reply,
    slot: *mut c_void,
) {
    dispatch(arg, len, reply, slot, "upload_file", upload_file_impl);
}

fn err(message: impl Into<String>) -> serde_json::Value {
    serde_json::json!({"ok": false, "error": message.into()})
}

fn pick_file_impl() -> serde_json::Value {
    #[cfg(windows)]
    {
        match windows_pick() {
            Ok(Some(path)) => {
                let meta = match std::fs::metadata(&path) {
                    Ok(m) if m.is_file() => m,
                    Ok(_) => return err("選到的不是檔案"),
                    Err(e) => return err(format!("讀不到檔案資訊：{e}")),
                };
                let filename = std::path::Path::new(&path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                if filename.is_empty() {
                    return err("檔名是空的");
                }
                serde_json::json!({
                    "ok": true,
                    "path": path,
                    "filename": filename,
                    "size": meta.len(),
                })
            }
            Ok(None) => serde_json::json!({"ok": false, "cancelled": true}),
            Err(e) => err(e),
        }
    }
    #[cfg(not(windows))]
    {
        err("pick_file 只支援 Windows")
    }
}

#[cfg(windows)]
fn windows_pick() -> Result<Option<String>, String> {
    use windows_sys::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetOpenFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
        OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };

    // Filter: "所有檔案\0*.*\0\0" as UTF-16.
    let filter: Vec<u16> = "所有檔案\0*.*\0\0".encode_utf16().collect();
    let title: Vec<u16> = "選擇要替換上去的檔案\0".encode_utf16().collect();
    let mut file_buf = vec![0u16; 32768];
    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.lpstrFilter = filter.as_ptr();
    ofn.nFilterIndex = 1;
    ofn.lpstrFile = file_buf.as_mut_ptr();
    ofn.nMaxFile = file_buf.len() as u32;
    ofn.lpstrTitle = title.as_ptr();
    ofn.Flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;

    let ok = unsafe { GetOpenFileNameW(&mut ofn) };
    if ok == 0 {
        let code = unsafe { CommDlgExtendedError() };
        if code == 0 {
            return Ok(None); // user cancelled
        }
        return Err(format!("選檔對話框錯誤（CommDlgExtendedError {code}）"));
    }
    let end = file_buf.iter().position(|&c| c == 0).unwrap_or(file_buf.len());
    Ok(Some(String::from_utf16_lossy(&file_buf[..end])))
}

fn valid_upload_url(url: &str) -> bool {
    // Only ever PUT to an https URL Discord handed the plugin.
    url.starts_with("https://") && url.len() > "https://".len()
}

fn upload_file_impl(req: &serde_json::Value) -> serde_json::Value {
    let path = req.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let url = req.get("uploadUrl").and_then(|v| v.as_str()).unwrap_or("");
    if path.is_empty() {
        return err("缺少 path");
    }
    if !valid_upload_url(url) {
        return err("uploadUrl 不是 https 網址，已拒絕上傳");
    }
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) => return err(format!("打不開檔案：{e}")),
    };
    let size = match file.metadata() {
        Ok(m) if m.is_file() => m.len(),
        Ok(_) => return err("選到的不是檔案"),
        Err(e) => return err(format!("讀不到檔案資訊：{e}")),
    };

    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(1800))
        .build();
    let result = agent
        .put(url)
        .set("Content-Type", "application/octet-stream")
        .set("Content-Length", &size.to_string())
        .send(file);
    match result {
        Ok(resp) => {
            let status = resp.status();
            if (200..300).contains(&status) {
                serde_json::json!({"ok": true, "status": status})
            } else {
                err(format!("上傳被拒（HTTP {status}）"))
            }
        }
        Err(ureq::Error::Status(status, _)) => err(format!("上傳被拒（HTTP {status}）")),
        Err(e) => err(format!("上傳失敗：{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_url_must_be_https() {
        assert!(valid_upload_url("https://discord-attachments-uploads-prd.storage.googleapis.com/x"));
        assert!(!valid_upload_url("http://example.com/x"));
        assert!(!valid_upload_url("https://"));
        assert!(!valid_upload_url(""));
    }

    #[test]
    fn upload_rejects_bad_requests_without_network() {
        let out = upload_file_impl(&serde_json::json!({"path": "", "uploadUrl": "https://x/y"}));
        assert_eq!(out["ok"], false);
        let out = upload_file_impl(&serde_json::json!({
            "path": "/nonexistent/file.bin", "uploadUrl": "http://example.com/x"
        }));
        assert_eq!(out["ok"], false);
        assert!(out["error"].as_str().unwrap().contains("https"));
    }
}
