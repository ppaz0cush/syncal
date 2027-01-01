import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Vite builds only the web app. Wrangler bundles the Worker (src/worker) and serves dist/ as static assets.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    // The content security policy does not allow data: scripts or fonts.
    assetsInlineLimit: 0,
    // Libraries change rarely, so browsers keep them when only the app is updated.
    rolldownOptions: { output: { codeSplitting: { groups: [{ name: 'vendor', test: /node_modules/ }] } } },
  },
  server: {
    port: 5173,
    strictPort: true,
    // Keep the original Host header: the Worker compares it with Origin.
    proxy: Object.fromEntries(
      // Like run_worker_first in wrangler.jsonc.
      ['/api/', '^/mcp(/|$)', '^/oauth/(register|token|revoke)$', '/.well-known/'].map((path) => [
        path,
        { target: 'http://127.0.0.1:8787', changeOrigin: false },
      ]),
    ),
  },
});
