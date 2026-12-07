// Chrome Web Store screenshots (1280x800) from the fixture feed: fictional posts, never a real user's feed.
// Uses TYPESAFE_API_KEY when set (Jev verdicts), else rules only. Keys are never printed or rendered unmasked.
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../src/lib.js';
import { jevKey } from './keys.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = await fs.readFile(path.join(root, 'test', 'fixtures', 'feed.html'), 'utf8');
await fs.mkdir(path.join(root, 'store'), { recursive: true });
const shot = (p, name) => p.screenshot({ path: path.join(root, 'store', name) });

const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
});
const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
const settings = { ...DEFAULT_SETTINGS, jevKey: jevKey(), hideSuggested: true };
await ctx.route('https://www.facebook.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: html }));
for (const p of ctx.pages()) if (!p.url().startsWith('https://www.facebook.com')) await p.close(); // first-install settings tab

// 1: audit mode, every post badged with its verdict.
await sw.evaluate((s) => chrome.storage.local.set({ settings: { ...s, audit: true } }), settings);
const feed = await ctx.newPage();
await feed.goto('https://www.facebook.com/');
await feed.waitForTimeout(6000);
await feed.evaluate(() => document.querySelector('[data-fixture="22"]')?.scrollIntoView({ block: 'center' }));
await feed.waitForTimeout(500);
await shot(feed, '1-audit-verdicts.png');

// 2: settings with the Jev status light. A dummy key fills the (masked) field so the real key is never in the shot;
// Claude shows its real no-key state.
const id = new URL(sw.url()).host;
await sw.evaluate((s) => chrome.storage.local.set({ settings: { ...s, jevKey: 'x'.repeat(48), claudeKey: '' }, keyStatus: {
  jev: { ok: true, msg: 'connected · jev-1.13.0 · 131 ms', t: Date.now() },
  claude: { ok: null, msg: 'no key: escalation off', t: Date.now() } } }), settings);
const opt = await ctx.newPage();
await opt.goto(`chrome-extension://${id}/src/options.html`);
await opt.waitForTimeout(800);
await shot(opt, '3-settings.png');

// 3: accuracy dashboard after the fixture session.
const dash = await ctx.newPage();
await dash.goto(`chrome-extension://${id}/src/telemetry.html`);
await dash.waitForSelector('#tiles .tile');
await dash.waitForTimeout(500);
await shot(dash, '4-accuracy-dashboard.png');

// Promo tile (440x280, Web Store) and the GitHub social card (1280x640, also the README banner): icon + name + one line.
// The icon stays at its native 128px on the card so it is never upscaled.
const icon = (await fs.readFile(path.join(root, 'icons', 'icon-128.png'))).toString('base64');
const tile = await ctx.newPage();
for (const [w, h, ic, gap, title, sub, name] of [[440, 280, 112, 22, 30, 16, 'promo-440x280.png'], [1280, 640, 128, 44, 84, 34, 'social-1280x640.png']]) {
  await tile.setViewportSize({ width: w, height: h });
  await tile.setContent(`<body style="margin:0;width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:${w > 440 ? 'center' : 'flex-start'};gap:${gap}px;padding:0 32px;box-sizing:border-box;
    background:#1c1e21;color:#fff;font-family:Segoe UI,Helvetica,Arial,sans-serif">
    <img src="data:image/png;base64,${icon}" width="${ic}" height="${ic}">
    <div><div style="font-size:${title}px;font-weight:700;line-height:1.1">Adnihilator</div>
    <div style="font-size:${sub}px;margin-top:10px;color:#cfd3d8;line-height:1.35">${w > 440 ? 'Hides Facebook feed ads, even unlabeled ones' : 'Hides feed ads, even unlabeled ones'}</div></div></body>`);
  await tile.screenshot({ path: path.join(root, 'store', name) });
}

await ctx.close();
console.log('store screenshots: 1-audit-verdicts 3-settings 4-accuracy-dashboard promo-440x280 social-1280x640');
