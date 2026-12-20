//! The MCP server Claude Desktop's InstitutionalCharts extension runs: the chart tools over
//! stdio, each call relayed to the running InstitutionalCharts app.
fn main() {
    std::process::exit(institutionalcharts_mcp::server::run());
}
