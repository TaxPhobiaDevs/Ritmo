//! Deep link handling for `ritmo://` (cold launch + warm launch).
//!
//! Supported links:
//! - `ritmo://room/CODE` -> stores pending room invite + emits `room:invite` to `main`.
//! - `ritmo://friend/CODE` or `.../@handle` -> stores the pending link + emits `social:friendLink` to `main`.
//! - `ritmo://oauth/callback?code=...` -> validates strictly and forwards to sidecar `auth:oauthCallback`.

use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, Window};
use url::Url;

use crate::AppState;

pub struct DeepLinkState {
    pending_room_invite: Mutex<Option<String>>,
    pending_friend_link: Mutex<Option<String>>,
}

impl Default for DeepLinkState {
    fn default() -> Self {
        Self {
            pending_room_invite: Mutex::new(None),
            pending_friend_link: Mutex::new(None),
        }
    }
}

impl DeepLinkState {
    pub fn set_invite(&self, code: String) {
        if let Ok(mut guard) = self.pending_room_invite.lock() {
            *guard = Some(code);
        }
    }

    pub fn take_invite(&self) -> Option<String> {
        self.pending_room_invite.lock().ok().and_then(|mut g| g.take())
    }

    pub fn set_friend_link(&self, link: String) {
        if let Ok(mut guard) = self.pending_friend_link.lock() {
            *guard = Some(link);
        }
    }

    pub fn take_friend_link(&self) -> Option<String> {
        self.pending_friend_link.lock().ok().and_then(|mut g| g.take())
    }
}

/// Extracts a valid room code from a `ritmo://room/CODE` URL (matching `src/lib/roomSync.ts`).
/// Room codes are 6 uppercase alphanumeric chars (excluding confusable I/O/0/1 in generation,
/// accepting 4..=16 ASCII alphanumerics or hyphens for forward compatibility).
pub fn parse_room_invite(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.to_ascii_lowercase().starts_with("ritmo://room/") {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "ritmo" {
        return None;
    }
    if parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() != Some("room") {
        return None;
    }
    let seg = parsed.path().trim_matches('/');
    if seg.is_empty() || seg.contains('/') {
        return None;
    }
    let code: String = seg
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_uppercase();
    if (4..=16).contains(&code.len()) {
        Some(code)
    } else {
        None
    }
}

/// The friend code (`K7M39P2X`) or handle (`@alice_99`) of a `ritmo://friend/...` link, matching
/// `src/lib/socialValidation.ts`. Only those characters pass, so queries and fragments don't.
pub fn parse_friend_link(raw: &str) -> Option<String> {
    const PREFIX: &str = "ritmo://friend/";
    let trimmed = raw.trim();
    if !trimmed.get(..PREFIX.len())?.eq_ignore_ascii_case(PREFIX) {
        return None;
    }
    let seg = trimmed[PREFIX.len()..].trim_end_matches('/');
    // Browsers and messengers encode the @.
    if let Some(name) = seg.strip_prefix('@').or_else(|| seg.strip_prefix("%40")) {
        let name = name.to_ascii_lowercase();
        let ok = (3..=20).contains(&name.len())
            && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
        return ok.then(|| format!("@{name}"));
    }
    let code = seg.replace('-', "").to_ascii_uppercase();
    let ok = code.len() == 8 && code.chars().all(|c| "ABCDEFGHJKMNPQRSTUVWXYZ23456789".contains(c));
    ok.then_some(code)
}

/// Validates a `ritmo://oauth/callback?code=...` URL before forwarding to Supabase auth.
/// Enforces exact scheme (`ritmo`), host (`oauth`), path (`/callback`), no URL fragment,
/// and a non-empty `code` (or `error`) query parameter.
pub fn validate_oauth_callback_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() > 4096 {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "ritmo" {
        return None;
    }
    if parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() != Some("oauth") {
        return None;
    }
    if parsed.path().trim_end_matches('/') != "/callback" {
        return None;
    }
    if parsed.fragment().is_some() {
        return None;
    }
    let has_code = parsed
        .query_pairs()
        .any(|(k, v)| (k == "code" || k == "error") && !v.trim().is_empty());
    if !has_code {
        return None;
    }
    Some(trimmed.to_string())
}

/// Processes any incoming `ritmo://` deep link URL (from cold launch, warm launch, or macOS open-url).
pub fn handle_deep_link_url(app: &AppHandle, url: &str) {
    if let Some(code) = parse_room_invite(url) {
        let state = app.state::<AppState>();
        state.deeplink.set_invite(code);
        let _ = app.emit_to("main", "room:invite", ());
        return;
    }

    if let Some(link) = parse_friend_link(url) {
        let state = app.state::<AppState>();
        state.deeplink.set_friend_link(link);
        let _ = app.emit_to("main", "social:friendLink", ());
        return;
    }

    if let Some(valid_oauth) = validate_oauth_callback_url(url) {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                if let Err(err) = state
                    .sidecar
                    .call("auth:oauthCallback", vec![Value::String(valid_oauth)])
                    .await
                {
                    eprintln!("[ritmo] oauth callback failed: {err}");
                }
            });
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = app.emit_to("main", "auth:oauthCallback", Value::String(valid_oauth));
        }
    }
}

#[tauri::command]
pub fn room_take_invite(window: Window, state: State<'_, AppState>) -> Result<Option<String>, String> {
    crate::require_main_window(&window)?;
    Ok(state.deeplink.take_invite())
}

#[tauri::command]
pub fn social_take_friend_link(window: Window, state: State<'_, AppState>) -> Result<Option<String>, String> {
    crate::require_main_window(&window)?;
    Ok(state.deeplink.take_friend_link())
}

#[cfg(test)]
mod tests {
    use super::{parse_friend_link, parse_room_invite, validate_oauth_callback_url, DeepLinkState};

    #[test]
    fn parses_friend_codes_and_handles() {
        let code = Some("K7M39P2X".to_string());
        assert_eq!(parse_friend_link("ritmo://friend/K7M39P2X"), code);
        assert_eq!(parse_friend_link("RITMO://friend/k7m3-9p2x/"), code);
        let handle = Some("@alice_99".to_string());
        assert_eq!(parse_friend_link("ritmo://friend/@Alice_99"), handle);
        assert_eq!(parse_friend_link("ritmo://friend/%40Alice_99"), handle);
    }

    #[test]
    fn rejects_other_friend_links() {
        for raw in [
            "ritmo://friend/",
            "ritmo://friend/a/b",
            "ritmo://friend/K7M39P2X#x",
            "ritmo://friend/K7M39P2X?x=1",
            "ritmo://friend/%2e%2e",
            "https://example.com/friend/abc",
            "ritmo://friend/K7M39P2",
            "ritmo://friend/K7M39P2XA",
            "ritmo://friend/K7M39P20", // 0 is not in the alphabet
            "ritmo://friend/alice_99", // a handle needs its @
            "ritmo://friend/@al",
            "ritmo://friend/@abcdefghijklmnopqrstu",
            "ritmo://friend/@al.ice",
            "ritmo://friend/@alic\u{e9}",
            "ritmo://frien\u{e9}/K7M39P2X",
            "ritmo://room/ABCDEF",
        ] {
            assert_eq!(parse_friend_link(raw), None, "{raw}");
        }
    }

    #[test]
    fn a_friend_link_leaves_a_waiting_room_invite_alone() {
        let state = DeepLinkState::default();
        state.set_invite("ABCDEF".to_string());
        state.set_friend_link("@alice_99".to_string());
        assert_eq!(state.take_friend_link(), Some("@alice_99".to_string()));
        assert_eq!(state.take_friend_link(), None);
        assert_eq!(state.take_invite(), Some("ABCDEF".to_string()));
    }

    #[test]
    fn parses_valid_room_invite_urls() {
        assert_eq!(parse_room_invite("ritmo://room/ab3d9k"), Some("AB3D9K".to_string()));
        assert_eq!(parse_room_invite("RITMO://room/XYZ-123/"), Some("XYZ123".to_string()));
        assert_eq!(parse_room_invite("ritmo://room/"), None);
        assert_eq!(parse_room_invite("ritmo://room/a/b"), None);
        assert_eq!(parse_room_invite("https://example.com/room/AB3D9K"), None);
    }

    #[test]
    fn validates_oauth_callback_strictly() {
        assert!(validate_oauth_callback_url("ritmo://oauth/callback?code=abc123").is_some());
        assert!(validate_oauth_callback_url("ritmo://oauth/callback?error=access_denied").is_some());
        // Reject fragments, wrong host/path, missing code, or foreign schemes
        assert!(validate_oauth_callback_url("ritmo://oauth/callback?code=abc#token=evil").is_none());
        assert!(validate_oauth_callback_url("ritmo://oauth/other?code=abc").is_none());
        assert!(validate_oauth_callback_url("ritmo://evil/callback?code=abc").is_none());
        assert!(validate_oauth_callback_url("ritmo://oauth/callback").is_none());
        assert!(validate_oauth_callback_url("https://oauth/callback?code=abc").is_none());
    }
}
