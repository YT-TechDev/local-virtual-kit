//! Opens one of the two fixed Web Preview pages in the default browser, only
//! when the user asks for it.
//!
//! The renderer may name a [`PreviewDestination`] and nothing else. The
//! address behind it is a constant of this module, and only that constant
//! reaches the launcher: there is no command that takes a URL, a path, a
//! program or an argument. The MotionFrame endpoint is not a destination.
//!
//! Nothing here checks, contacts or starts the Web Preview, Native Core or
//! OBS. Success means that the system took the request, not that a page
//! loaded.

mod browser;

use browser::LaunchRefused;
use serde::Serialize;
use serde_json::Value;

/// The closed set of pages that may be opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewDestination {
    /// The interactive page, where an avatar is chosen.
    Setup,
    /// The page for the OBS Browser Source.
    Obs,
}

impl PreviewDestination {
    /// Exactly the two identifiers, as JSON strings. Anything else, also an
    /// address that happens to be one of ours, names no destination.
    fn from_request(request: Option<&Value>) -> Option<Self> {
        match request?.as_str()? {
            "setup" => Some(Self::Setup),
            "obs" => Some(Self::Obs),
            _ => None,
        }
    }

    /// The same addresses that the OBS Output page shows and copies
    /// (`src/runtime/obsOutput.ts`); a frontend test compares them.
    pub const fn url(self) -> &'static str {
        match self {
            Self::Setup => "http://localhost:5173/?source=native",
            Self::Obs => "http://localhost:5173/?mode=obs&source=native",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalPreviewErrorCode {
    /// The request names no destination. Nothing was opened.
    UnknownDestination,
    /// The system did not take the request to open the page.
    LaunchFailed,
}

/// The code only: neither the request nor a reason of the system is returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LocalPreviewError {
    pub code: LocalPreviewErrorCode,
}

impl LocalPreviewError {
    const fn new(code: LocalPreviewErrorCode) -> Self {
        Self { code }
    }
}

/// Resolves the request and launches its destination, once, or nothing.
fn open(
    request: Option<&Value>,
    launch: impl FnOnce(PreviewDestination) -> Result<(), LaunchRefused>,
) -> Result<(), LocalPreviewError> {
    let destination = PreviewDestination::from_request(request)
        .ok_or_else(|| LocalPreviewError::new(LocalPreviewErrorCode::UnknownDestination))?;
    launch(destination).map_err(|_| LocalPreviewError::new(LocalPreviewErrorCode::LaunchFailed))
}

/// `destination` is untyped so that every invalid request is refused with our
/// own code instead of an error text that repeats it. The launch may wait for
/// the system, so it runs on a blocking thread.
#[tauri::command]
pub async fn local_preview_open(destination: Option<Value>) -> Result<(), LocalPreviewError> {
    tauri::async_runtime::spawn_blocking(move || open(destination.as_ref(), browser::launch))
        .await
        .unwrap_or(Err(LocalPreviewError::new(
            LocalPreviewErrorCode::LaunchFailed,
        )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The outcome of a request, and what a launcher that accepts everything
    /// was asked to open. No browser is involved.
    fn request(value: Option<Value>) -> (Result<(), LocalPreviewError>, Vec<&'static str>) {
        let mut launched = Vec::new();
        let outcome = open(value.as_ref(), |destination| {
            launched.push(destination.url());
            Ok(())
        });
        (outcome, launched)
    }

    #[test]
    fn each_destination_opens_exactly_its_page() {
        for (name, url) in [
            ("setup", "http://localhost:5173/?source=native"),
            ("obs", "http://localhost:5173/?mode=obs&source=native"),
        ] {
            assert_eq!(request(Some(json!(name))), (Ok(()), vec![url]));
        }
    }

    #[test]
    fn nothing_else_can_be_opened() {
        let refused = Err(LocalPreviewError::new(
            LocalPreviewErrorCode::UnknownDestination,
        ));
        for name in [
            // Identifiers that are not one of the two.
            "",
            "Setup",
            "OBS",
            " setup",
            "setup ",
            "setup\0",
            "setup\n",
            "obs,setup",
            "dummy",
            "motion",
            "endpoint",
            // Addresses, including the two that the identifiers stand for.
            "http://localhost:5173/?source=native",
            "http://localhost:5173/?mode=obs&source=native",
            "http://localhost:5173/",
            "http://localhost:5174/?source=native",
            "http://localhost:80/?source=native",
            "http://127.0.0.1:5173/?source=native",
            "http://localhost:5173/?source=dummy",
            "http://localhost:5173/?source=native&mode=obs",
            "http://localhost:5173/?source=native&utm_source=lvk",
            "http://localhost:5173/?source=native#x",
            "http://localhost:5173@example.com/?source=native",
            "http://localhost.example.com:5173/?source=native",
            "http://example.com/",
            "https://example.com/",
            "https://localhost:5173/?source=native",
            "//example.com/",
            "ws://127.0.0.1:45731/motion",
            "wss://example.com/motion",
            "file:///etc/passwd",
            "file:///C:/Windows/System32/calc.exe",
            "data:text/html,hello",
            "javascript:alert(1)",
            "ms-settings:",
            // Paths and commands.
            "/usr/bin/xdg-open",
            "C:\\Windows\\System32\\calc.exe",
            "..\\..\\setup",
            "../setup",
            "calc",
            "cmd /c start http://example.com",
            "setup; calc",
            "setup && calc",
            "$(calc)",
            "`calc`",
            "--help",
        ] {
            assert_eq!(request(Some(json!(name))), (refused, vec![]), "{name:?}");
        }
        for malformed in [
            json!(null),
            json!(true),
            json!(0),
            json!(1.5),
            json!([]),
            json!(["setup"]),
            json!({}),
            json!({ "setup": null }),
            json!({ "destination": "setup" }),
            json!({ "url": "http://localhost:5173/?source=native" }),
        ] {
            assert_eq!(
                request(Some(malformed.clone())),
                (refused, vec![]),
                "{malformed}"
            );
        }
        // The argument is missing.
        assert_eq!(request(None), (refused, vec![]));
    }

    #[test]
    fn a_refused_launch_is_reported_without_a_reason() {
        for name in ["setup", "obs"] {
            assert_eq!(
                open(Some(&json!(name)), |_| Err(LaunchRefused)),
                Err(LocalPreviewError::new(LocalPreviewErrorCode::LaunchFailed))
            );
        }
        let serialized = |code| serde_json::to_value(LocalPreviewError::new(code)).unwrap();
        assert_eq!(
            serialized(LocalPreviewErrorCode::LaunchFailed),
            json!({ "code": "launchFailed" })
        );
        assert_eq!(
            serialized(LocalPreviewErrorCode::UnknownDestination),
            json!({ "code": "unknownDestination" })
        );
    }
}
