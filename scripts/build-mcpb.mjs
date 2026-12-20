// Build Claude Desktop's InstitutionalCharts extension (an MCP Bundle, .mcpb): the standalone
// `institutionalcharts-mcp` server and its manifest, packed with Anthropic's own `mcpb` CLI.
// The app ships it as a resource; Connect AI opens it and Claude Desktop installs it.
//
// Runs on Linux, macOS and Windows (Node only). The server is built for the platform the
// package is for: `tauri build --target <triple>` passes it as TAURI_ENV_TARGET_TRIPLE (on a
// Mac, aarch64-apple-darwin, x86_64-apple-darwin or universal-apple-darwin).
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
// npx is a .cmd script on Windows, which only a shell runs; its arguments here have no spaces.
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', shell: cmd === 'npx' && process.platform === 'win32' });

const version = /^version = "(.+)"/m.exec(readFileSync('Cargo.toml', 'utf8'))[1];
const host = /^host: (.+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))[1];
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || host;

// The platform the bundle is for, in MCPB's words.
const platform = triple.includes('windows') ? 'win32' : triple.includes('apple') ? 'darwin' : 'linux';
const exe = platform === 'win32' ? 'institutionalcharts-mcp.exe' : 'institutionalcharts-mcp';

const stage = mkdtempSync(join(tmpdir(), 'institutionalcharts-mcpb-'));
mkdirSync(join(stage, 'server'));
mkdirSync('src-tauri/resources', { recursive: true });

// Build the server; cargo itself reports where the executable is (`--message-format=json`,
// the `executable` of its compiler-artifact message), wherever its target folder is.
const build = (t) => {
    const out = execFileSync(
        'cargo',
        ['build', '--release', '-p', 'institutionalcharts-mcp', '--bin', 'institutionalcharts-mcp', '--target', t, '--message-format=json-render-diagnostics'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 256 * 1024 * 1024 },
    );
    const built = out
        .split('\n')
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l))
        .findLast((m) => m.reason === 'compiler-artifact' && m.executable && m.target?.name === 'institutionalcharts-mcp');
    if (!built) throw new Error('cargo did not report the institutionalcharts-mcp executable');
    return built.executable;
};
const out = join(stage, 'server', exe);
if (triple === 'universal-apple-darwin') {
    run('lipo', ['-create', '-output', out, build('aarch64-apple-darwin'), build('x86_64-apple-darwin')]);
} else {
    copyFileSync(build(triple), out);
}

copyFileSync('src-tauri/icons/icon.png', join(stage, 'icon.png'));
const manifest = JSON.parse(readFileSync('src-tauri/mcpb/manifest.json', 'utf8').replace('@VERSION@', version));
manifest.server.entry_point = `server/${exe}`;
manifest.server.mcp_config.command = `\${__dirname}/server/${exe}`;
// This bundle carries one platform's server.
manifest.compatibility.platforms = [platform];
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

const mcpb = ['--no-install', 'mcpb'];
run('npx', [...mcpb, 'validate', join(stage, 'manifest.json')]);
run('npx', [...mcpb, 'pack', stage, 'src-tauri/resources/institutionalcharts.mcpb']);
rmSync(stage, { recursive: true, force: true });
