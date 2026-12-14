import os from 'node:os';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Builds into ../public, which server.js serves from disk per-request.
// Dev: `npm run dev` proxies /api to the live daemon — real agents, HMR UI.
export default defineConfig({
  plugins: [react()],
  publicDir: 'static',
  build: { outDir: '../public', emptyOutDir: true },
  // source-only packages: serve them raw so edits hot-reload (no prebundle dance)
  optimizeDeps: { exclude: ['@herdr/shared', '@redswoop/cyberdos'] },
  server: {
    port: 5174,
    // dev is reached by LAN/tailnet hostname, not localhost
    allowedHosts: [os.hostname().split('.')[0], '.ts.net'],
    fs: { allow: ['..'] },
    // HERDR_API_PROXY overrides the live daemon for Playwright / mock e2e.
    // ws: a pane shown as its terminal is a WebSocket (/api/term/<pane>)
    proxy: { '/api': { target: process.env.HERDR_API_PROXY || 'http://localhost:7683', ws: true } },
  },
});
