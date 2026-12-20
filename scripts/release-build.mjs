// Build the release installers without the build machine's folder names in the executables.
//
// Rust records source paths in panic messages and other compiled-in locations; for crates
// from crates.io that is the absolute path of Cargo's registry under the builder's home
// folder. rustc's own `--remap-path-prefix FROM=TO` rewrites those paths as it compiles
// (https://doc.rust-lang.org/rustc/command-line-arguments.html). This script passes it for
// the home, project, Cargo and target folders, then runs `tauri build` with the arguments
// given, so both the app and Claude Desktop's extension server (built by `npm run build:mcpb`)
// get it. (Cargo's `trim-paths` profile setting does the same but is still unstable.)
//
//   npm run build:release -- --bundles deb,rpm
//
// Runs on Linux, macOS and Windows (Node only). Behaviour of the built app is unchanged.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const cargoHome = process.env.CARGO_HOME ? resolve(process.env.CARGO_HOME) : join(home, '.cargo');
const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target');

// When several prefixes match, rustc uses the last one given: the most specific go last.
const remaps = [
    [home, '~'],
    [root, '.'],
    [cargoHome, '/cargo'],
    [target, '/target'],
].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);

// Keep any flags the builder already set. CARGO_ENCODED_RUSTFLAGS (separated by 0x1f) takes
// precedence over RUSTFLAGS in Cargo, and carries paths with spaces intact.
const sep = '\x1f';
const existing = process.env.CARGO_ENCODED_RUSTFLAGS
    ? process.env.CARGO_ENCODED_RUSTFLAGS.split(sep)
    : (process.env.RUSTFLAGS ?? '').split(/\s+/);
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: [...existing.filter(Boolean), ...remaps].join(sep) };
delete env.RUSTFLAGS;

// npx is a .cmd script on Windows, which only a shell runs.
const r = spawnSync('npx', ['--no-install', 'tauri', 'build', ...process.argv.slice(2)], {
    cwd: root,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
});
process.exit(r.status ?? 1);
