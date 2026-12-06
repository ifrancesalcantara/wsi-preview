import { defineConfig } from 'vite';

// Demo site (deployable as static files, e.g. GitHub Pages).
export default defineConfig({
  root: 'demo',
  base: './',
  build: { outDir: '../demo-dist', emptyOutDir: true, target: 'es2022' },
  server: { port: 5199, strictPort: true },
});
