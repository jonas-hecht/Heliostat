import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  // relative asset URLs: works at / and below any reverse-proxy sub-path
  base: './',
  publicDir: 'public',
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8080', changeOrigin: false },
    },
  },
});
