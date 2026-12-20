//! Navigation guard for the main webview.

use tauri::Url;

/// Returns whether the main webview may navigate to `url`.
///
/// Only the bundled frontend is allowed (`tauri://localhost` on Linux and
/// macOS, `http(s)://tauri.localhost` on Windows). Development builds also
/// allow the exact origin of the configured dev server; production builds
/// pass `None`. Every other destination, including remote sites, `file:`,
/// `data:` and `javascript:` URLs, is refused.
pub fn is_allowed_navigation(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => {
            (url.host_str() == Some("tauri.localhost") && url.port().is_none())
                || dev_url.is_some_and(|dev| dev.origin() == url.origin())
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(url: &str, dev: Option<&str>) -> bool {
        let dev = dev.map(|d| Url::parse(d).unwrap());
        is_allowed_navigation(&Url::parse(url).unwrap(), dev.as_ref())
    }

    #[test]
    fn allows_the_bundled_frontend() {
        assert!(allowed("tauri://localhost", None));
        assert!(allowed("tauri://localhost/index.html", None));
        assert!(allowed("http://tauri.localhost/", None));
        assert!(allowed("https://tauri.localhost/assets/index.js", None));
    }

    #[test]
    fn allows_the_dev_server_only_when_configured() {
        let dev = Some("http://127.0.0.1:1420");
        assert!(allowed("http://127.0.0.1:1420/", dev));
        assert!(!allowed("http://127.0.0.1:1420/", None));
        assert!(!allowed("http://127.0.0.1:1421/", dev));
        assert!(!allowed("http://localhost:1420/", dev));
        assert!(!allowed("https://127.0.0.1:1420/", dev));
    }

    #[test]
    fn refuses_everything_else() {
        let dev = Some("http://127.0.0.1:1420");
        for url in [
            "https://example.com/",
            "http://tauri.localhost.example.com/",
            "http://tauri.localhost@example.com/",
            "http://tauri.localhost:8080/",
            "tauri://example.com/",
            "tauri://localhost:9999/",
            "file:///etc/passwd",
            "data:text/html,hello",
            "javascript:alert(1)",
            "ws://127.0.0.1:45731/motion",
            "about:blank",
        ] {
            assert!(!allowed(url, dev), "allowed: {url}");
        }
    }
}
