import { defineConfig } from 'vite';
import { realpathSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
// The vendored Vela fork is consumed as SOURCE (no build step): its UI kit resolves to the
// workspace package's sources the same way Vela's own playground does.
import { velaUiSource } from './vela/scripts/vela-ui-source.mjs';

const here = import.meta.dirname;
// node_modules may be symlinks (see docs/BUILDING.md): allow their real locations too.
const real = (p: string): string[] => (existsSync(p) ? [realpathSync(p)] : []);

export default defineConfig({
    root: resolve(here, 'app'),
    base: './',
    clearScreen: false,
    // Tauri expects a fixed port in development and must not fall back to another.
    server: {
        host: '127.0.0.1',
        port: 5199,
        strictPort: true,
        fs: { allow: [here, ...real(resolve(here, 'node_modules')), ...real(resolve(here, 'vela/node_modules'))] },
    },
    resolve: { alias: { '@vela': resolve(here, 'vela/src') } },
    plugins: [velaUiSource()],
    envPrefix: ['VITE_', 'TAURI_ENV_'],
    build: {
        outDir: resolve(here, 'dist'),
        emptyOutDir: true,
        // The oldest engines Tauri 2 targets: WebView2 (Chromium), WebKitGTK 4.1, Safari 13+.
        target: ['es2021', 'chrome105', 'safari15'],
        sourcemap: false,
        chunkSizeWarningLimit: 4_000,
        // Licences of every bundled npm dependency (Vite's built-in `build.license`); the
        // Linux packages install it next to LICENSE and NOTICE.
        license: { fileName: 'licenses/web-dependencies.md' },
    },
    test: {
        root: here,
        include: ['app/test/**/*.test.ts'],
        environment: 'jsdom',
    },
});
