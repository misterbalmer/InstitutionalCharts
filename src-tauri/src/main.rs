// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // An AI client starts `institutionalcharts --mcp` (stdio MCP server); it runs before any
    // window, tray or single-instance handling.
    if std::env::args_os().nth(1).is_some_and(|a| a == "--mcp") {
        std::process::exit(institutionalcharts_lib::run_mcp());
    }
    // Chat apps that reach MCP servers only over HTTPS (proof of concept): see ai/http.rs.
    if std::env::args_os()
        .nth(1)
        .is_some_and(|a| a == "--mcp-http")
    {
        let rest: Vec<String> = std::env::args().skip(2).collect();
        std::process::exit(institutionalcharts_lib::run_mcp_http(&rest));
    }
    institutionalcharts_lib::run()
}
