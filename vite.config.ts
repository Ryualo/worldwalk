/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { fileURLToPath } from 'node:url';

// Cesium loads its workers, shaders' assets and the bundled Natural Earth
// imagery at run time from CESIUM_BASE_URL, so they are copied beside the app.
const cesium = 'node_modules/cesium/Build/Cesium';
const base = process.env.WORLDWALK_BASE ?? '/';

/**
 * Cesium's sources check every argument of every maths call unless its own build removes the
 * checks. Those run hundreds of thousands of times per second here, so they are removed too.
 */
const cesiumWithoutChecks = {
  name: 'cesium-without-checks',
  transform(code: string, id: string) {
    if (!/@cesium[\\/](engine|core)[\\/]/.test(id) || !code.includes("includeStart('debug'")) return null;
    return { code: code.replace(/\/\/>>includeStart\('debug'[\s\S]*?\/\/>>includeEnd\('debug'\);?/g, ''), map: null };
  },
};

export default defineConfig({
  base,
  plugins: [
    cesiumWithoutChecks,
    react(),
    ...(process.env.VITEST
      ? []
      : [
          viteStaticCopy({
            targets: ['Workers', 'ThirdParty', 'Assets', 'Widgets'].map((dir) => ({
              src: `${cesium}/${dir}/**/*`,
              dest: 'cesium',
              rename: { stripBase: 4 },
            })),
          }),
        ]),
  ],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  worker: { format: 'es' },
  // The big libraries are prepared when the server starts, not when the map first asks for them.
  optimizeDeps: { include: ['cesium', 'maplibre-gl', 'three'], rolldownOptions: { plugins: [cesiumWithoutChecks] } },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 5000,
    sourcemap: false,
  },
  server: { port: 5173 },
  preview: { port: 4173 },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    testTimeout: 20000,
  },
});
