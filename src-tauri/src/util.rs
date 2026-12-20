pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Debug builds only: the directory a self-test run writes its report into
/// (`INSTITUTIONALCHARTS_SELFTEST=<dir>`). Release builds never run the self-test.
pub fn selftest_dir() -> Option<std::path::PathBuf> {
    if cfg!(debug_assertions) {
        std::env::var_os("INSTITUTIONALCHARTS_SELFTEST")
            .filter(|v| !v.is_empty())
            .map(Into::into)
    } else {
        None
    }
}

/// Debug builds only: a data directory to use instead of the platform one
/// (`INSTITUTIONALCHARTS_DATA_DIR=<dir>`), so tests never touch the user's data.
pub fn data_dir_override() -> Option<std::path::PathBuf> {
    institutionalcharts_mcp::endpoint::data_dir_override()
}
