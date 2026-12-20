//! InstitutionalCharts' MCP server, shared by the app (`institutionalcharts --mcp`) and the
//! standalone `institutionalcharts-mcp` that Claude Desktop's extension runs.
//!
//! * `args`     — the tools' inputs (their JSON Schemas are what AI clients see);
//! * `endpoint` — where the running app accepts AI requests, and the line exchange on it;
//! * `presence` — how the server tells the app which client is connected;
//! * `server`   — the stdio MCP server itself, relaying each call to the app;
//! * `transport` — the local connection: a Unix socket, or a named pipe on Windows.

pub mod args;
pub mod endpoint;
pub mod presence;
pub mod server;
pub mod transport;
