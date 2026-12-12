import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Single-project Vite config serving client/ and proxying /api to Express in local dev
export default defineConfig({
  root: 'client',
  plugins: [react()],
  build: {
    outDir: '../dist',
    emptyOutDir: true
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true
      }
    }
  }
});
