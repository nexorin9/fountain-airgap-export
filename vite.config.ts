import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/app'),
  publicDir: path.resolve(__dirname, 'public'),
  resolve: {
    alias: {
      '@core': path.resolve(__dirname, 'src/core'),
      '@evidence': path.resolve(__dirname, 'src/evidence'),
      '@receiver': path.resolve(__dirname, 'src/receiver'),
      '@sender': path.resolve(__dirname, 'src/sender'),
      '@app': path.resolve(__dirname, 'src/app'),
      '@bench': path.resolve(__dirname, 'src/bench')
    }
  },
  server: {
    https: {
      key: process.env.HTTPS_KEY,
      cert: process.env.HTTPS_CERT
    },
    port: 5173,
    strictPort: false
  },
  preview: {
    port: 4173
  },
  build: {
    outDir: path.resolve(__dirname, 'src/app/dist'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false
  },
  plugins: [react()]
});