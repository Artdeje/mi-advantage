import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    build: {
      // Broaden mobile JS/CSS compatibility (budget Android WebViews, Safari 13+, Edge, Opera).
      // Keep Vite's default Rollup chunking so lazy routes stay small and on-demand.
      target: ["es2018", "chrome70", "safari13", "edge79", "firefox68"],
      cssTarget: ["chrome70", "safari13"],
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: {
        '/api/db': {
          target: 'http://localhost:3002',
          changeOrigin: true,
        },
        '/api/send-email': {
          target: 'http://localhost:3001',
          changeOrigin: true,
        },
        '/api/health': {
          target: 'http://localhost:3001',
          changeOrigin: true,
        },
      },
    },
  };
});
