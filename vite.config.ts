import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
// vite-plugin-cesium è distribuito come CommonJS; il cast è necessario con module:nodenext
import cesiumImport from 'vite-plugin-cesium';
const cesium = cesiumImport as unknown as () => Plugin;

export default defineConfig({
  base: '/',
  plugins: [react(), cesium()],
  define: {
    CESIUM_BASE_URL: JSON.stringify('/cesium/'),
  },
  // A9: source map "nascoste" (senza riferimento nel JS) solo quando si caricano su Sentry; in CI vengono poi cancellate da dist.
  build: {
    sourcemap: process.env.SENTRY_AUTH_TOKEN ? 'hidden' : false,
  },
  server: {
    proxy: {
      '/awmc': {
        target: 'https://cawm.lib.uiowa.edu',
        changeOrigin: true,
        secure: false,
        rewrite: (path) => path.replace(/^\/awmc/, '/tiles'),
      },
      '/tiles': {
        target: 'https://dh.gu.se',
        changeOrigin: true,
        secure: false,
      },
      '/gplates': {
        target: 'https://gws.gplates.org',
        changeOrigin: true,
        secure: true,
        rewrite: (path) => path.replace(/^\/gplates/, '/reconstruct/coastlines'),
      },
    },
  },
});
