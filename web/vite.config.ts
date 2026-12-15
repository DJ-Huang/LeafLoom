import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), {
    name: 'leafloom-loopback-hmr',
    apply: 'serve',
    config({server}) {
      // dev-browser serves the page through FastAPI, not Vite. Its WebSocket
      // must use Vite's own loopback port, just like scripts/dev-desktop.cjs.
      if (server?.host === '127.0.0.1' && server.strictPort && server.port && server.hmr === undefined) {
        return {server: {hmr: {host: server.host, protocol: 'ws', clientPort: server.port}}};
      }
    },
  }],
  worker: {format: 'es'},
  build: {outDir: process.env.VAULT_WEB_OUTPUT || '../vault_rag/static', emptyOutDir: true},
  server: {proxy: {'/api': 'http://127.0.0.1:18080'}},
});
