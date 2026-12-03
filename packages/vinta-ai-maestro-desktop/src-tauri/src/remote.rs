//! Remote projects (desktop plan 3c): a `ui` that runs on another machine and
//! is reached through an SSH port-forward, so it answers on this machine's
//! loopback. The app never starts anything for one. It keeps the address in the
//! project list and the token **in memory only**: after the app restarts, the
//! person pastes the address `ui` printed again. A remote `ui` hands out no
//! attention token, so "Waiting on you" reads its stream with the operator
//! token, which the app holds in memory anyway.
//!
//! Only loopback addresses are accepted. A `ui` reached over a LAN address would
//! mean its `--host` was widened, which SPEC §11 makes the person's explicit
//! choice, not something this app asks for.

use std::time::Duration;

use url::Url;

/// The address to keep (no token, no path) and the token, from what `ui` printed.
pub fn parse(pasted: &str) -> Result<(String, String), String> {
    let url = Url::parse(pasted.trim())
        .map_err(|_| "that is not an address: paste the line maestro's ui printed".to_string())?;
    if url.scheme() != "http" {
        return Err("maestro's ui serves http on loopback; the SSH tunnel carries it".into());
    }
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(name)) => name == "localhost",
        None => false,
    };
    if !loopback {
        return Err(
            "only a loopback address (127.0.0.1 or localhost), reached through an SSH port-forward"
                .into(),
        );
    }
    let port = url.port().ok_or("the address has no port")?;
    let token = url
        .query_pairs()
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.to_string())
        .filter(|token| {
            !token.is_empty()
                && token
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        })
        .ok_or("the address carries no token: paste the whole line, with ?token=")?;
    let host = match url.host() {
        Some(url::Host::Ipv6(ip)) => format!("[{ip}]"),
        Some(host) => host.to_string(),
        None => unreachable!(),
    };
    Ok((format!("http://{host}:{port}"), token))
}

/// Checks that a `ui` answers at `url` and takes the token.
pub fn probe(url: &str, token: &str) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(5))
        .build();
    match agent
        .get(&format!("{url}/api/attention"))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
    {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(401 | 403, _)) => Err(
            "maestro refused the token: that ui has restarted since, so paste its new address"
                .into(),
        ),
        Err(ureq::Error::Status(code, _)) => Err(format!(
            "maestro answered {code}: is that a maestro ui from this release?"
        )),
        Err(_) => Err("nothing answers there: is the SSH tunnel up?".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_loopback_address_and_takes_its_token() {
        assert_eq!(
            parse("  http://127.0.0.1:47123/?token=abc_DEF-123#/runs ").unwrap(),
            (
                "http://127.0.0.1:47123".to_string(),
                "abc_DEF-123".to_string()
            )
        );
        assert_eq!(
            parse("http://localhost:9000/?token=t").unwrap().0,
            "http://localhost:9000"
        );
        assert_eq!(
            parse("http://[::1]:9000/?token=t").unwrap().0,
            "http://[::1]:9000"
        );
    }

    #[test]
    fn refuses_anything_but_loopback_http_with_a_port_and_a_token() {
        assert!(parse("http://10.0.0.5:47123/?token=t")
            .unwrap_err()
            .contains("loopback"));
        assert!(parse("http://devbox.internal:47123/?token=t")
            .unwrap_err()
            .contains("loopback"));
        assert!(parse("https://127.0.0.1:47123/?token=t").is_err());
        assert!(parse("http://127.0.0.1/?token=t")
            .unwrap_err()
            .contains("port"));
        assert!(parse("http://127.0.0.1:47123/")
            .unwrap_err()
            .contains("token"));
        assert!(parse("http://127.0.0.1:47123/?token=a%22b").is_err());
        assert!(parse("not a url").is_err());
    }
}
