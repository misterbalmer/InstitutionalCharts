//! Local persistence in one SQLite file in the user's application-data directory.
//!
//! - WAL journal, `synchronous = NORMAL`: a crash or power loss can lose at most the last
//!   transaction, never corrupt the file.
//! - Schema versioned with `PRAGMA user_version`; migrations run in one transaction.
//! - A file that fails SQLite's quick check at open is renamed aside (never deleted) and a
//!   fresh database is created, so a damaged file cannot stop the app from starting.

use institutionalcharts_alerts::{Alert, Condition, Direction, Trigger};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Invalid(String),
    #[error("the database is damaged: {0}")]
    Corrupt(String),
    #[error("this database was written by a newer InstitutionalCharts (schema {found}, this build knows {known}); update InstitutionalCharts to open it")]
    NewerSchema { found: i64, known: i64 },
}

impl StoreError {
    fn is_corruption(&self) -> bool {
        match self {
            StoreError::Corrupt(_) => true,
            StoreError::Sqlite(rusqlite::Error::SqliteFailure(e, _)) => {
                matches!(
                    e.code,
                    rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt
                )
            }
            _ => false,
        }
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// Trigger history kept on disk.
pub const MAX_ALERT_EVENTS: i64 = 2_000;

const MIGRATIONS: &[&str] = &[
    // 1
    r#"
    CREATE TABLE kv (
        key        TEXT PRIMARY KEY NOT NULL,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE TABLE drawings (
        instrument TEXT PRIMARY KEY NOT NULL,   -- venue-id:symbol
        data       TEXT NOT NULL,               -- the chart's drawings JSON
        updated_at INTEGER NOT NULL
    );
    CREATE TABLE alerts (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        instrument        TEXT NOT NULL,
        condition         TEXT NOT NULL CHECK (condition IN ('crossing','crossingUp','crossingDown')),
        price             REAL NOT NULL,
        frequency         TEXT NOT NULL CHECK (frequency IN ('once','recurring')),
        cooldown_ms       INTEGER NOT NULL DEFAULT 60000,
        enabled           INTEGER NOT NULL DEFAULT 1,
        sound             INTEGER NOT NULL DEFAULT 1,
        note              TEXT NOT NULL DEFAULT '',
        created_at        INTEGER NOT NULL,
        last_triggered_at INTEGER,
        trigger_count     INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX alerts_instrument ON alerts(instrument);
    CREATE TABLE alert_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        alert_id   INTEGER,                     -- the alert may since have been deleted
        instrument TEXT NOT NULL,
        condition  TEXT NOT NULL,
        level      REAL NOT NULL,
        direction  TEXT NOT NULL,
        price      REAL NOT NULL,
        at         INTEGER NOT NULL,
        late       INTEGER NOT NULL DEFAULT 0,
        note       TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX alert_events_at ON alert_events(at);
    -- Last price the alert engine saw per instrument, to detect crossings that happened
    -- while the app was closed.
    CREATE TABLE last_prices (
        instrument TEXT PRIMARY KEY NOT NULL,
        price      REAL NOT NULL,
        at         INTEGER NOT NULL
    );
    "#,
];

pub struct Store {
    conn: Mutex<Connection>,
    pub path: Option<PathBuf>,
    /// Set when a damaged database was moved aside at open.
    pub recovered_from: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertEvent {
    pub id: i64,
    pub alert_id: Option<i64>,
    pub instrument: String,
    pub condition: Condition,
    pub level: f64,
    pub direction: Direction,
    pub price: f64,
    pub at: i64,
    pub late: bool,
    pub note: String,
}

fn enum_str<T: Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

fn enum_parse<T: serde::de::DeserializeOwned>(s: &str) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(s.to_string())).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        match Self::open_checked(path) {
            Ok(conn) => Ok(Store {
                conn: Mutex::new(conn),
                path: Some(path.to_path_buf()),
                recovered_from: None,
            }),
            Err(e) if e.is_corruption() && path.exists() => {
                // Keep the damaged file (and its WAL) for the user; start fresh.
                let aside = path.with_extension(format!("corrupt-{}.sqlite", now_ms()));
                tracing::error!(error = %e, ?aside, "database failed its check; moving it aside");
                std::fs::rename(path, &aside)?;
                for ext in ["sqlite-wal", "sqlite-shm"] {
                    let side = path.with_extension(ext);
                    if side.exists() {
                        let _ = std::fs::rename(&side, aside.with_extension(ext));
                    }
                }
                let conn = Self::open_checked(path)?;
                Ok(Store {
                    conn: Mutex::new(conn),
                    path: Some(path.to_path_buf()),
                    recovered_from: Some(aside),
                })
            }
            Err(e) => Err(e),
        }
    }

    /// Write a copy of the database at `from` into the new file `to`, as one consistent
    /// snapshot (SQLite's `VACUUM INTO`): what a reader of `from` sees, rows still in its
    /// write-ahead log included, even while another process has it open. `from` is opened
    /// read-only and left exactly as it was. `to` must not exist yet.
    pub fn snapshot(from: &Path, to: &Path) -> Result<()> {
        let target = to
            .to_str()
            .ok_or_else(|| StoreError::Invalid(format!("not a UTF-8 path: {}", to.display())))?;
        let conn = Connection::open_with_flags(from, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute("VACUUM INTO ?1", [target])?;
        Ok(())
    }

    pub fn open_in_memory() -> Result<Store> {
        let mut conn = Connection::open_in_memory()?;
        Self::migrate(&mut conn)?;
        Ok(Store {
            conn: Mutex::new(conn),
            path: None,
            recovered_from: None,
        })
    }

    fn open_checked(path: &Path) -> Result<Connection> {
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let check: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        if check != "ok" {
            return Err(StoreError::Corrupt(format!("quick_check: {check}")));
        }
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        Self::migrate(&mut conn)?;
        Ok(conn)
    }

    fn migrate(conn: &mut Connection) -> Result<()> {
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version as usize > MIGRATIONS.len() {
            return Err(StoreError::NewerSchema {
                found: version,
                known: MIGRATIONS.len() as i64,
            });
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", (i + 1) as i64)?;
            tx.commit()?;
        }
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row("PRAGMA user_version", [], |r| r.get(0))?)
    }

    // ----- key/value (settings, workspace, watchlists) -----

    pub fn kv_get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn kv_all(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT key, value FROM kv ORDER BY key")?;
        let rows = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// `None` deletes the key.
    pub fn kv_set(&self, key: &str, value: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        match value {
            Some(v) => conn.execute(
                "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![key, v, now_ms()],
            )?,
            None => conn.execute("DELETE FROM kv WHERE key = ?1", [key])?,
        };
        Ok(())
    }

    // ----- drawings, per instrument -----

    pub fn drawings_get(&self, instrument: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT data FROM drawings WHERE instrument = ?1",
                [instrument],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn drawings_all(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT instrument, data FROM drawings")?;
        let rows = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// `None` (or an empty drawing list) removes the instrument's row.
    pub fn drawings_set(&self, instrument: &str, data: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        match data.filter(|d| !d.trim().is_empty() && d.trim() != "[]") {
            Some(d) => conn.execute(
                "INSERT INTO drawings (instrument, data, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(instrument) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
                params![instrument, d, now_ms()],
            )?,
            None => conn.execute("DELETE FROM drawings WHERE instrument = ?1", [instrument])?,
        };
        Ok(())
    }

    // ----- alerts -----

    fn row_to_alert(r: &rusqlite::Row) -> rusqlite::Result<Alert> {
        Ok(Alert {
            id: r.get("id")?,
            instrument: r.get("instrument")?,
            condition: enum_parse(&r.get::<_, String>("condition")?)?,
            price: r.get("price")?,
            frequency: enum_parse(&r.get::<_, String>("frequency")?)?,
            cooldown_ms: r.get("cooldown_ms")?,
            enabled: r.get("enabled")?,
            sound: r.get("sound")?,
            note: r.get("note")?,
            created_at: r.get("created_at")?,
            last_triggered_at: r.get("last_triggered_at")?,
            trigger_count: r.get("trigger_count")?,
        })
    }

    pub fn alerts(&self) -> Result<Vec<Alert>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT * FROM alerts ORDER BY id")?;
        let rows = st
            .query_map([], Self::row_to_alert)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn alert(&self, id: i64) -> Result<Option<Alert>> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT * FROM alerts WHERE id = ?1",
                [id],
                Self::row_to_alert,
            )
            .optional()?)
    }

    fn check_alert(a: &Alert) -> Result<()> {
        if !a.price.is_finite() || a.price <= 0.0 {
            return Err(StoreError::Invalid(
                "the alert price must be a positive number".into(),
            ));
        }
        if a.instrument
            .split_once(':')
            .is_none_or(|(v, s)| v.is_empty() || s.is_empty())
        {
            return Err(StoreError::Invalid(
                "the alert must name an instrument".into(),
            ));
        }
        if a.cooldown_ms < 0 {
            return Err(StoreError::Invalid(
                "the cooldown cannot be negative".into(),
            ));
        }
        Ok(())
    }

    /// Insert (`id <= 0`) or update an alert; returns it as stored.
    pub fn alert_save(&self, a: &Alert) -> Result<Alert> {
        Self::check_alert(a)?;
        let id = {
            let conn = self.conn.lock().unwrap();
            if a.id <= 0 {
                conn.execute(
                    "INSERT INTO alerts (instrument, condition, price, frequency, cooldown_ms, enabled, sound, note, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![a.instrument, enum_str(&a.condition), a.price, enum_str(&a.frequency), a.cooldown_ms, a.enabled, a.sound, a.note, now_ms()],
                )?;
                conn.last_insert_rowid()
            } else {
                let n = conn.execute(
                    "UPDATE alerts SET instrument = ?2, condition = ?3, price = ?4, frequency = ?5, cooldown_ms = ?6,
                     enabled = ?7, sound = ?8, note = ?9 WHERE id = ?1",
                    params![a.id, a.instrument, enum_str(&a.condition), a.price, enum_str(&a.frequency), a.cooldown_ms, a.enabled, a.sound, a.note],
                )?;
                if n == 0 {
                    return Err(StoreError::Invalid(format!(
                        "alert {} does not exist",
                        a.id
                    )));
                }
                a.id
            }
        };
        self.alert(id)?
            .ok_or_else(|| StoreError::Invalid("alert vanished".into()))
    }

    pub fn alert_delete(&self, id: i64) -> Result<bool> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .execute("DELETE FROM alerts WHERE id = ?1", [id])?
            > 0)
    }

    /// Persist triggers: the alert's counters/enabled flag and the history rows, atomically.
    pub fn record_triggers(&self, triggers: &[Trigger]) -> Result<Vec<AlertEvent>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut out = Vec::with_capacity(triggers.len());
        for t in triggers {
            tx.execute(
                "UPDATE alerts SET last_triggered_at = ?2, trigger_count = trigger_count + 1,
                 enabled = CASE WHEN ?3 THEN 0 ELSE enabled END WHERE id = ?1",
                params![t.alert_id, t.at, t.disabled],
            )?;
            let note: String = tx
                .query_row("SELECT note FROM alerts WHERE id = ?1", [t.alert_id], |r| {
                    r.get(0)
                })
                .optional()?
                .unwrap_or_default();
            tx.execute(
                "INSERT INTO alert_events (alert_id, instrument, condition, level, direction, price, at, late, note)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![t.alert_id, t.instrument, enum_str(&t.condition), t.level, enum_str(&t.direction), t.price, t.at, t.late, note],
            )?;
            out.push(AlertEvent {
                id: tx.last_insert_rowid(),
                alert_id: Some(t.alert_id),
                instrument: t.instrument.clone(),
                condition: t.condition,
                level: t.level,
                direction: t.direction,
                price: t.price,
                at: t.at,
                late: t.late,
                note,
            });
        }
        tx.execute(
            "DELETE FROM alert_events WHERE id <= (SELECT id FROM alert_events ORDER BY id DESC LIMIT 1 OFFSET ?1)",
            [MAX_ALERT_EVENTS],
        )?;
        tx.commit()?;
        Ok(out)
    }

    pub fn alert_events(&self, limit: i64) -> Result<Vec<AlertEvent>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT * FROM alert_events ORDER BY id DESC LIMIT ?1")?;
        let rows = st
            .query_map([limit], |r| {
                Ok(AlertEvent {
                    id: r.get("id")?,
                    alert_id: r.get("alert_id")?,
                    instrument: r.get("instrument")?,
                    condition: enum_parse(&r.get::<_, String>("condition")?)?,
                    level: r.get("level")?,
                    direction: enum_parse(&r.get::<_, String>("direction")?)?,
                    price: r.get("price")?,
                    at: r.get("at")?,
                    late: r.get("late")?,
                    note: r.get("note")?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn alert_events_clear(&self) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM alert_events", [])?;
        Ok(())
    }

    // ----- last prices seen by the alert engine -----

    pub fn last_prices(&self) -> Result<Vec<(String, f64, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut st = conn.prepare("SELECT instrument, price, at FROM last_prices")?;
        let rows = st
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn save_last_prices(&self, prices: &[(String, f64, i64)]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut st = tx.prepare(
                "INSERT INTO last_prices (instrument, price, at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(instrument) DO UPDATE SET price = excluded.price, at = excluded.at",
            )?;
            for (i, p, at) in prices {
                if p.is_finite() {
                    st.execute(params![i, p, at])?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Forget prices of instruments no alert watches any more.
    pub fn prune_last_prices(&self) -> Result<()> {
        self.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM last_prices WHERE instrument NOT IN (SELECT instrument FROM alerts WHERE enabled = 1)", [])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alert(price: f64) -> Alert {
        Alert {
            id: 0,
            instrument: "okx_swap:BTC-USDT-SWAP".into(),
            condition: Condition::CrossingUp,
            price,
            frequency: Frequency::Once,
            cooldown_ms: 60_000,
            enabled: true,
            sound: true,
            note: "breakout".into(),
            created_at: 0,
            last_triggered_at: None,
            trigger_count: 0,
        }
    }

    fn temp_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "institutionalcharts-store-test-{}-{}",
            name,
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("institutionalcharts.sqlite")
    }

    #[test]
    fn snapshot_copies_a_live_database_and_leaves_it_untouched() {
        let from = temp_path("snapshot-from");
        let to = from.with_file_name("copy.sqlite");
        // The source stays open, as a running copy of the app would keep it: its last
        // writes are still in the write-ahead log, not yet in the main file.
        let live = Store::open(&from).unwrap();
        live.kv_set("workspace.main", Some(r#"{"layout":"1"}"#))
            .unwrap();
        live.drawings_set("binance_spot:BTCUSDT", Some(r#"{"drawings":[]}"#))
            .unwrap();
        let saved = live.alert_save(&alert(64_000.5)).unwrap();
        let wal = from.with_extension("sqlite-wal");
        assert!(
            std::fs::metadata(&wal)
                .map(|m| m.len() > 0)
                .unwrap_or(false),
            "rows are in the WAL"
        );
        let before = std::fs::read(&from).unwrap();

        Store::snapshot(&from, &to).unwrap();

        assert_eq!(
            std::fs::read(&from).unwrap(),
            before,
            "the source file is not modified"
        );
        let copy = Store::open(&to).unwrap();
        assert_eq!(
            copy.kv_get("workspace.main").unwrap().as_deref(),
            Some(r#"{"layout":"1"}"#)
        );
        assert!(copy.drawings_get("binance_spot:BTCUSDT").unwrap().is_some());
        let alerts = copy.alerts().unwrap();
        assert_eq!(alerts.len(), 1);
        assert_eq!((alerts[0].id, alerts[0].price), (saved.id, 64_000.5));
        // The source still works for its own process afterwards.
        live.kv_set("after", Some("1")).unwrap();
        // An existing target is refused rather than overwritten.
        assert!(Store::snapshot(&from, &to).is_err());
    }

    #[test]
    fn kv_and_drawings_round_trip_across_reopen() {
        let p = temp_path("reopen");
        {
            let s = Store::open(&p).unwrap();
            s.kv_set("settings", Some(r#"{"theme":"dark"}"#)).unwrap();
            s.drawings_set("binance_spot:BTCUSDT", Some(r#"[{"type":"trendline"}]"#))
                .unwrap();
            s.drawings_set("bybit_spot:BTCUSDT", Some(r#"[{"type":"hline"}]"#))
                .unwrap();
        }
        let s = Store::open(&p).unwrap();
        assert_eq!(s.schema_version().unwrap(), MIGRATIONS.len() as i64);
        assert_eq!(
            s.kv_get("settings").unwrap().as_deref(),
            Some(r#"{"theme":"dark"}"#)
        );
        // Same ticker on two exchanges: two separate drawing sets.
        assert_eq!(
            s.drawings_get("binance_spot:BTCUSDT").unwrap().as_deref(),
            Some(r#"[{"type":"trendline"}]"#)
        );
        assert_eq!(
            s.drawings_get("bybit_spot:BTCUSDT").unwrap().as_deref(),
            Some(r#"[{"type":"hline"}]"#)
        );
        s.drawings_set("bybit_spot:BTCUSDT", Some("[]")).unwrap();
        assert_eq!(s.drawings_get("bybit_spot:BTCUSDT").unwrap(), None);
        s.kv_set("settings", None).unwrap();
        assert_eq!(s.kv_get("settings").unwrap(), None);
    }

    use institutionalcharts_alerts::Frequency;

    #[test]
    fn alerts_crud_and_validation() {
        let s = Store::open_in_memory().unwrap();
        let a = s.alert_save(&alert(100_000.0)).unwrap();
        assert!(a.id > 0 && a.created_at > 0);
        let mut b = a.clone();
        b.price = 101_000.0;
        b.frequency = Frequency::Recurring;
        let b = s.alert_save(&b).unwrap();
        assert_eq!(b.price, 101_000.0);
        assert_eq!(b.frequency, Frequency::Recurring);
        assert_eq!(s.alerts().unwrap().len(), 1);
        assert!(s.alert_save(&alert(f64::NAN)).is_err());
        assert!(s.alert_save(&alert(-1.0)).is_err());
        let mut bad = alert(1.0);
        bad.instrument = "BTCUSDT".into();
        assert!(s.alert_save(&bad).is_err());
        let mut ghost = alert(1.0);
        ghost.id = 999;
        assert!(s.alert_save(&ghost).is_err());
        assert!(s.alert_delete(b.id).unwrap());
        assert!(s.alerts().unwrap().is_empty());
    }

    #[test]
    fn triggers_update_alert_and_history() {
        let s = Store::open_in_memory().unwrap();
        let a = s.alert_save(&alert(100.0)).unwrap();
        let t = Trigger {
            alert_id: a.id,
            instrument: a.instrument.clone(),
            condition: a.condition,
            level: 100.0,
            direction: Direction::Up,
            price: 100.5,
            at: 42,
            late: false,
            disabled: true,
        };
        let ev = s.record_triggers(&[t]).unwrap();
        assert_eq!(ev[0].note, "breakout");
        let a = s.alert(a.id).unwrap().unwrap();
        assert!(!a.enabled);
        assert_eq!(a.trigger_count, 1);
        assert_eq!(a.last_triggered_at, Some(42));
        let hist = s.alert_events(10).unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].direction, Direction::Up);
        // History survives deleting the alert.
        s.alert_delete(a.id).unwrap();
        assert_eq!(s.alert_events(10).unwrap().len(), 1);
    }

    #[test]
    fn history_is_bounded() {
        let s = Store::open_in_memory().unwrap();
        let a = s.alert_save(&alert(100.0)).unwrap();
        let t = Trigger {
            alert_id: a.id,
            instrument: a.instrument.clone(),
            condition: a.condition,
            level: 100.0,
            direction: Direction::Up,
            price: 100.5,
            at: 1,
            late: false,
            disabled: false,
        };
        let batch: Vec<Trigger> = (0..500).map(|_| t.clone()).collect();
        for _ in 0..6 {
            s.record_triggers(&batch).unwrap();
        }
        let n = s.alert_events(1_000_000).unwrap().len() as i64;
        assert_eq!(n, MAX_ALERT_EVENTS);
    }

    #[test]
    fn last_prices_round_trip_and_prune() {
        let s = Store::open_in_memory().unwrap();
        s.alert_save(&alert(100.0)).unwrap();
        s.save_last_prices(&[
            ("okx_swap:BTC-USDT-SWAP".into(), 99.0, 5),
            ("gone:X".into(), 1.0, 5),
        ])
        .unwrap();
        assert_eq!(s.last_prices().unwrap().len(), 2);
        s.prune_last_prices().unwrap();
        assert_eq!(
            s.last_prices().unwrap(),
            vec![("okx_swap:BTC-USDT-SWAP".to_string(), 99.0, 5)]
        );
    }

    #[test]
    fn corrupt_file_is_moved_aside_not_deleted() {
        let p = temp_path("corrupt");
        std::fs::write(
            &p,
            b"this is not a database, just bytes that used to be one",
        )
        .unwrap();
        let s = Store::open(&p).unwrap();
        let aside = s.recovered_from.clone().expect("recovered");
        assert!(aside.exists(), "the damaged file is kept");
        assert_eq!(
            std::fs::read(&aside).unwrap(),
            b"this is not a database, just bytes that used to be one"
        );
        s.kv_set("a", Some("1")).unwrap();
    }

    #[test]
    fn refuses_a_newer_schema() {
        let p = temp_path("newer");
        {
            let c = Connection::open(&p).unwrap();
            c.pragma_update(None, "user_version", 99).unwrap();
        }
        // A newer schema is not corruption: refuse to open, leave the file where it is.
        let err = Store::open(&p).err().expect("refused").to_string();
        assert!(err.contains("newer InstitutionalCharts"), "{err}");
        assert!(p.exists());
        let siblings = std::fs::read_dir(p.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("corrupt"))
            .count();
        assert_eq!(siblings, 0);
    }
}
