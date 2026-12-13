import { defineConfig } from 'vite';

// Library build: framework-agnostic core, optional React binding and the synthetic slide generator.
export default defineConfig({
  build: {
    target: 'es2022',
    sourcemap: true,
    lib: {
      entry: {
        index: 'src/index.ts',
        react: 'src/react.tsx',
        openseadragon: 'src/openseadragon.ts',
        worker: 'src/worker/index.ts',
        synthetic: 'src/synthetic/index.ts',
      },
      formats: ['es'],
    },
    rollupOptions: {
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      output: {
        banner: (chunk: { name: string }) => (chunk.name === 'react' ? '"use client";' : ''),
      },
    },
  },
  test: {
    environment: 'node',
  },
} as never);
