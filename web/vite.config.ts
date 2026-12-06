import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Emits sw.js from sw-template.js with the list of built files to precache and a version
 * derived from their contents, so every build replaces the previous cache.
 */
function serviceWorker(): Plugin {
  return {
    name: 'vesper-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle).filter((f) => !f.endsWith('.map'));
      const pub = path.join(here, 'public');
      const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const full = path.join(dir, e.name);
          return e.isDirectory() ? walk(full) : [path.relative(pub, full).split(path.sep).join('/')];
        });
      // Launch images are large and only read by iOS at install time; they are not precached.
      const publicFiles = fs.existsSync(pub) ? walk(pub).filter((f) => !f.startsWith('icons/launch/')) : [];
      const precache = ['/', ...[...files, ...publicFiles].filter((f) => f !== 'index.html').map((f) => `/${f}`)];
      const hash = createHash('sha256');
      for (const f of files) {
        const item = bundle[f];
        hash.update(f);
        hash.update(item.type === 'chunk' ? item.code : typeof item.source === 'string' ? item.source : Buffer.from(item.source));
      }
      const template = fs.readFileSync(path.join(here, 'sw-template.js'), 'utf8');
      const source = template
        .replace('__VESPER_CACHE_VERSION__', hash.digest('hex').slice(0, 16))
        .replace('__VESPER_PRECACHE__', JSON.stringify(precache));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

// During development the API runs on the Vesper server; set VESPER_DEV_API if it is not the default.
const api = process.env.VESPER_DEV_API ?? 'https://localhost:1738';
const proxied = { target: api, changeOrigin: true, secure: false };

export default defineConfig({
  plugins: [react(), serviceWorker()],
  // assetsInlineLimit 0: no data: URLs, which the Content-Security-Policy (default-src 'self') blocks.
  build: { outDir: 'dist', assetsDir: 'assets', sourcemap: false, target: 'es2022', assetsInlineLimit: 0 },
  server: {
    port: 5173,
    proxy: { '/api': proxied, '/install': proxied, '/ca': proxied, '/trust': proxied },
  },
});
