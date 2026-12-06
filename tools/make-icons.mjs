// Renders icons/icon-{16,32,48,128}.png from one inline SVG via Playwright (already a devDependency).
import { chromium } from 'playwright';
import fs from 'node:fs/promises';

// Red rounded square, white "AD" with a diagonal strike. Generic signifier, no third-party branding.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect x="4" y="4" width="120" height="120" rx="26" fill="#c62828"/>
  <text x="64" y="84" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="58" fill="#fff">AD</text>
  <line x1="24" y1="104" x2="104" y2="24" stroke="#fff" stroke-width="12" stroke-linecap="round"/>
</svg>`;

await fs.mkdir('icons', { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.locator('svg').screenshot({ path: `icons/icon-${size}.png`, omitBackground: true });
}
await browser.close();
console.log('icons written: 16 32 48 128');
