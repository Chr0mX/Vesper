// Renders the PWA icons and iOS launch images from the owner-approved master
// docs/brand/vesper-icon-1024.png (opaque black square; iOS applies its own corner mask).
// Needs Playwright with Chromium, which is not a dependency of the app:
//   npm i -D playwright && npx playwright install chromium && npm run icons -w web
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const master = path.resolve(process.env.VESPER_ICON_MASTER ?? path.join(here, '../../docs/brand/vesper-icon-1024.png'));
const out = path.resolve(process.env.VESPER_ICON_OUT ?? path.join(here, '../public/icons'));
const src = `data:image/png;base64,${fs.readFileSync(master).toString('base64')}`;

// [file, size, content scale, rounded corners]
const ICONS = [
  ['icon-512.png', 512, 1, false],
  ['icon-192.png', 192, 1, false],
  ['apple-touch-icon.png', 180, 1, false],
  // Maskable icons must keep their content inside the central 80% circle.
  ['maskable-512.png', 512, 0.8, false],
  ['favicon-32.png', 32, 1, true],
  ['favicon-64.png', 64, 1, true],
];

// Portrait iPhone and iPad screens: [pixel width, pixel height, CSS width, CSS height, pixel ratio].
const LAUNCH = [
  [1320, 2868, 440, 956, 3],
  [1206, 2622, 402, 874, 3],
  [1290, 2796, 430, 932, 3],
  [1179, 2556, 393, 852, 3],
  [1284, 2778, 428, 926, 3],
  [1170, 2532, 390, 844, 3],
  [1125, 2436, 375, 812, 3],
  [1242, 2688, 414, 896, 3],
  [828, 1792, 414, 896, 2],
  [750, 1334, 375, 667, 2],
  [2048, 2732, 1024, 1366, 2],
  [1668, 2388, 834, 1194, 2],
  [1640, 2360, 820, 1180, 2],
  [1620, 2160, 810, 1080, 2],
  [1536, 2048, 768, 1024, 2],
];

fs.mkdirSync(path.join(out, 'launch'), { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [file, size, scale, rounded] of ICONS) {
    await page.setViewportSize({ width: size, height: size });
    const inner = Math.round(size * scale);
    const radius = rounded ? `border-radius:${Math.round(size * 0.225)}px;overflow:hidden;` : '';
    await page.setContent(
      `<html><body style="margin:0;background:transparent"><div style="width:${size}px;height:${size}px;background:${rounded ? 'transparent' : '#000'};display:flex;align-items:center;justify-content:center;${radius}">` +
        `<img src="${src}" style="width:${inner}px;height:${inner}px;display:block"></div></body></html>`,
    );
    await page.waitForFunction(() => document.images[0]?.complete);
    await page.screenshot({ path: path.join(out, file), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  }
  await page.close();
  for (const [w, h, cw, ch, r] of LAUNCH) {
    const p = await browser.newPage({ viewport: { width: cw, height: ch }, deviceScaleFactor: r });
    const m = Math.round(Math.min(cw, ch) * 0.42);
    await p.setContent(
      `<html><body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#000;` +
        `font:600 ${Math.round(m * 0.13)}px -apple-system,system-ui,sans-serif;color:#ece9f7;letter-spacing:-0.01em">` +
        `<img src="${src}" style="width:${m}px;height:${m}px;display:block"><div style="margin-top:${Math.round(m * 0.02)}px">Vesper</div></body></html>`,
    );
    await p.waitForFunction(() => document.images[0]?.complete);
    await p.screenshot({ path: path.join(out, 'launch', `launch-${w}x${h}.png`) });
    await p.close();
  }
} finally {
  await browser.close();
}
console.log(`Rendered ${ICONS.length} icons and ${LAUNCH.length} launch images into ${out}`);
