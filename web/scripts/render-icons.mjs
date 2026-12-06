// Renders the PWA icons, favicons and iOS launch images from the vector brand masters in
// docs/brand: vesper-icon.svg (full-bleed square; iOS and Android apply their own corner mask),
// vesper-tile.svg (rounded tile, for favicons) and vesper-symbol.svg (feather alone, for launch
// images). Needs Playwright with Chromium, which is not a dependency of the app:
//   npm i -D playwright && npx playwright install chromium && npm run icons -w web
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const brand = path.resolve(here, '../../docs/brand');
const out = path.resolve(process.env.VESPER_ICON_OUT ?? path.join(here, '../public/icons'));
const svg = (name) => `data:image/svg+xml;base64,${fs.readFileSync(path.join(brand, name)).toString('base64')}`;
const icon = svg('vesper-icon.svg');
const tile = svg('vesper-tile.svg');
const symbol = svg('vesper-symbol.svg');
const font = pathToFileURL(path.resolve(here, '../../node_modules/@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2')).href;

const INK = '#0B090A';

// [file, size, source]
const ICONS = [
  ['icon-512.png', 512, icon],
  ['icon-192.png', 192, icon],
  ['apple-touch-icon.png', 180, icon],
  // The feather stays inside the central 80% circle, so the full-bleed icon is also maskable.
  ['maskable-512.png', 512, icon],
  ['favicon-32.png', 32, tile],
  ['favicon-64.png', 64, tile],
  [path.join(brand, 'vesper-icon-1024.png'), 1024, icon],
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
  for (const [file, size, src] of ICONS) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0;background:transparent"><img src="${src}" style="width:${size}px;height:${size}px;display:block"></body></html>`);
    await page.waitForFunction(() => document.images[0]?.complete);
    const target = path.isAbsolute(file) ? file : path.join(out, file);
    await page.screenshot({ path: target, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  }
  await page.close();
  for (const [w, h, cw, ch, r] of LAUNCH) {
    const p = await browser.newPage({ viewport: { width: cw, height: ch }, deviceScaleFactor: r });
    const m = Math.round(Math.min(cw, ch) * 0.34);
    await p.setContent(
      `<html><head><style>@font-face{font-family:Brand;src:url(${font}) format('woff2');font-weight:200 800}</style></head>` +
        `<body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:${INK};` +
        `font:700 ${Math.round(m * 0.17)}px Brand,-apple-system,system-ui,sans-serif;color:#F4F1FA;letter-spacing:0.14em">` +
        `<img src="${symbol}" style="width:${m}px;height:${m}px;display:block"><div style="margin-top:${Math.round(m * 0.12)}px">VESPER</div></body></html>`,
    );
    await p.waitForFunction(() => document.images[0]?.complete && document.fonts.status === 'loaded');
    await p.screenshot({ path: path.join(out, 'launch', `launch-${w}x${h}.png`) });
    await p.close();
  }
} finally {
  await browser.close();
}
console.log(`Rendered ${ICONS.length} icons and ${LAUNCH.length} launch images into ${out}`);
