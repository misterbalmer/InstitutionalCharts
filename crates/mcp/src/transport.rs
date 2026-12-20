//! The local connection between the app and the MCP server, on each system's own local IPC:
//! a Unix domain socket on Linux and macOS (`ai.sock` in the app's data directory), a named
//! pipe on Windows (`tokio::net::windows::named_pipe`). Both sides use this module, so the
//! line exchange above it (`endpoint.rs`) is the same everywhere.
//!
//! Who may connect: on Unix the socket is mode 0600 and the app checks the peer's user id
//! (`presence::same_user_peer` in the app). On Windows the pipe refuses remote clients, and
//! its default security descriptor gives read/write access only to the creating user,
//! LocalSystem and administrators (others get read only, and a client needs both to open it).

use std::io;
use std::path::Path;

#[cfg(unix)]
pub type ClientStream = tokio::net::UnixStream;
#[cfg(windows)]
pub type ClientStream = tokio::net::windows::named_pipe::NamedPipeClient;

#[cfg(unix)]
pub type ServerStream = tokio::net::UnixStream;
#[cfg(windows)]
pub type ServerStream = tokio::net::windows::named_pipe::NamedPipeServer;

/// The pipe name for an endpoint path on Windows: one per data directory, like the socket.
/// (`\\.\pipe\` names are global; the hash of the data directory, which lives in the user's
/// profile, keeps users and test copies apart.)
pub fn pipe_name(endpoint: &Path) -> String {
    // FNV-1a, 64 bits: stable across builds and platforms.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in endpoint.to_string_lossy().to_lowercase().bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!(r"\\.\pipe\institutionalcharts-{h:016x}")
}

/// Connect to the running app.
#[cfg(unix)]
pub async fn connect(endpoint: &Path) -> io::Result<ClientStream> {
    tokio::net::UnixStream::connect(endpoint).await
}

/// Connect to the running app. Every pipe instance busy (another call is being accepted
/// this instant): wait a moment and try again, as Microsoft's pipe client example does.
#[cfg(windows)]
pub async fn connect(endpoint: &Path) -> io::Result<ClientStream> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;
    let name = pipe_name(endpoint);
    let mut tries = 0;
    loop {
        match ClientOptions::new().open(&name) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && tries < 100 => {
                tries += 1;
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Whether an app is accepting connections at this endpoint now.
pub fn in_use(endpoint: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::net::UnixStream::connect(endpoint).is_ok()
    }
    #[cfg(windows)]
    {
        // A pipe that exists answers an open (busy or not); one that does not, NOT_FOUND.
        let name = pipe_name(endpoint);
        !matches!(
            std::fs::OpenOptions::new().read(true).write(true).open(&name),
            Err(e) if e.kind() == io::ErrorKind::NotFound
        )
    }
}

/// The app's listener.
pub struct Listener {
    #[cfg(unix)]
    inner: tokio::net::UnixListener,
    #[cfg(windows)]
    name: String,
    #[cfg(windows)]
    next: tokio::net::windows::named_pipe::NamedPipeServer,
}

impl Listener {
    /// Listen at the endpoint. On Unix the caller has made sure the path is free (and
    /// restricts it afterwards); on Windows the first instance is created exclusively, so a
    /// second app on the same data cannot take it over.
    pub fn bind(endpoint: &Path) -> io::Result<Self> {
        #[cfg(unix)]
        {
            Ok(Self {
                inner: tokio::net::UnixListener::bind(endpoint)?,
            })
        }
        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ServerOptions;
            let name = pipe_name(endpoint);
            let next = ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&name)?;
            Ok(Self { name, next })
        }
    }

    /// The next connection.
    pub async fn accept(&mut self) -> io::Result<ServerStream> {
        #[cfg(unix)]
        {
            self.inner.accept().await.map(|(stream, _)| stream)
        }
        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ServerOptions;
            self.next.connect().await?;
            // A fresh instance waits for the next client before this one is handed over
            // (Tokio's documented server loop).
            let fresh = ServerOptions::new()
                .reject_remote_clients(true)
                .create(&self.name)?;
            Ok(std::mem::replace(&mut self.next, fresh))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipe_names_are_stable_and_per_directory() {
        let a = pipe_name(Path::new(r"C:\Users\a\AppData\Roaming\x\ai.sock"));
        assert_eq!(
            a,
            pipe_name(Path::new(r"c:\users\A\AppData\Roaming\X\ai.sock"))
        );
        assert_ne!(
            a,
            pipe_name(Path::new(r"C:\Users\b\AppData\Roaming\x\ai.sock"))
        );
        assert!(a.starts_with(r"\\.\pipe\institutionalcharts-"));
        assert_eq!(a.len(), r"\\.\pipe\institutionalcharts-".len() + 16);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_client_reaches_the_listener() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = std::env::temp_dir().join(format!("ic-transport-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ai.sock");
        let _ = std::fs::remove_file(&path);
        assert!(!in_use(&path));
        let mut listener = Listener::bind(&path).unwrap();
        assert!(in_use(&path)); // its probe connection is the first one accepted
        let server = tokio::spawn(async move {
            drop(listener.accept().await.unwrap());
            let mut s = listener.accept().await.unwrap();
            let mut b = [0u8; 2];
            s.read_exact(&mut b).await.unwrap();
            s.write_all(&b).await.unwrap();
        });
        let mut c = connect(&path).await.unwrap();
        c.write_all(b"hi").await.unwrap();
        let mut b = [0u8; 2];
        c.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"hi");
        server.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
