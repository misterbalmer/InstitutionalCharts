//! Upgrade from CandleDesk, this app's former name.
//!
//! The data folder is named after the app identifier, so the rename to InstitutionalCharts
//! gave the app a new, empty folder. On the first start without a database, the CandleDesk
//! database (settings, layouts, drawings, watchlists, alerts and their history) is copied
//! into the new folder as one consistent snapshot. The CandleDesk folder is only read, never
//! changed or removed: it stays as it was, so the previous version keeps working from it.

use institutionalcharts_store::{Store, StoreError};
use std::path::{Path, PathBuf};

/// CandleDesk's identifier, which named its data folder.
const LEGACY_IDENTIFIER: &str = "io.github.candledesk";
const LEGACY_DATABASE: &str = "candledesk.sqlite";

/// What the first start found to carry over.
#[derive(Debug)]
pub enum Adoption {
    /// A database is already in place, or there is no CandleDesk data.
    None,
    /// The CandleDesk database at this path was copied in.
    Copied(PathBuf),
    /// The CandleDesk database at this path could not be copied; it was left untouched.
    Failed(PathBuf, StoreError),
}

/// Copy CandleDesk's database to `database` (in `data_dir`, the app's data folder) when
/// `database` does not exist yet and CandleDesk's does. The folder sits beside this one:
/// both are `<platform data dir>/<identifier>`.
pub fn adopt(data_dir: &Path, database: &Path) -> Adoption {
    if database.exists() {
        return Adoption::None;
    }
    let Some(legacy) = data_dir
        .parent()
        .map(|p| p.join(LEGACY_IDENTIFIER).join(LEGACY_DATABASE))
    else {
        return Adoption::None;
    };
    if !legacy.is_file() {
        return Adoption::None;
    }
    match copy(&legacy, database) {
        Ok(()) => Adoption::Copied(legacy),
        Err(e) => Adoption::Failed(legacy, e),
    }
}

/// Snapshot into a side file first, then rename it into place: an interrupted copy never
/// leaves a half-written database where the app would open it.
fn copy(legacy: &Path, database: &Path) -> Result<(), StoreError> {
    if let Some(dir) = database.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let partial = database.with_extension("sqlite.partial");
    if partial.exists() {
        // Left by an interrupted earlier attempt; it is this app's own unfinished file.
        std::fs::remove_file(&partial)?;
    }
    if let Err(e) = Store::snapshot(legacy, &partial) {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    std::fs::rename(&partial, database)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn platform_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("institutionalcharts-legacy-{name}-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copies_candledesk_data_once_and_leaves_it_in_place() {
        let root = platform_dir("copy");
        let legacy = root.join(LEGACY_IDENTIFIER).join(LEGACY_DATABASE);
        {
            let old = Store::open(&legacy).unwrap();
            old.kv_set("watchlists", Some("[]")).unwrap();
        }
        let before = std::fs::read(&legacy).unwrap();
        let data_dir = root.join("io.github.institutionalcharts");
        let database = data_dir.join("institutionalcharts.sqlite");

        assert!(matches!(adopt(&data_dir, &database), Adoption::Copied(p) if p == legacy));
        assert_eq!(
            Store::open(&database)
                .unwrap()
                .kv_get("watchlists")
                .unwrap()
                .as_deref(),
            Some("[]")
        );
        assert_eq!(
            std::fs::read(&legacy).unwrap(),
            before,
            "CandleDesk's file is unchanged"
        );
        assert!(!database.with_extension("sqlite.partial").exists());

        // Later starts use the app's own database: nothing is copied over it again.
        Store::open(&database)
            .unwrap()
            .kv_set("watchlists", Some("[1]"))
            .unwrap();
        assert!(matches!(adopt(&data_dir, &database), Adoption::None));
        assert_eq!(
            Store::open(&database)
                .unwrap()
                .kv_get("watchlists")
                .unwrap()
                .as_deref(),
            Some("[1]")
        );
    }

    #[test]
    fn a_new_installation_starts_empty() {
        let root = platform_dir("fresh");
        let data_dir = root.join("io.github.institutionalcharts");
        assert!(matches!(
            adopt(&data_dir, &data_dir.join("institutionalcharts.sqlite")),
            Adoption::None
        ));
    }

    #[test]
    fn an_unreadable_candledesk_database_is_reported_and_left_alone() {
        let root = platform_dir("damaged");
        let legacy = root.join(LEGACY_IDENTIFIER).join(LEGACY_DATABASE);
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        std::fs::write(&legacy, b"not a database").unwrap();
        let data_dir = root.join("io.github.institutionalcharts");
        let database = data_dir.join("institutionalcharts.sqlite");

        assert!(matches!(adopt(&data_dir, &database), Adoption::Failed(p, _) if p == legacy));
        assert_eq!(std::fs::read(&legacy).unwrap(), b"not a database");
        assert!(!database.exists() && !database.with_extension("sqlite.partial").exists());
    }
}
