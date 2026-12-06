// Ablation: does Jev add intelligence beyond Facebook's own "Ad"/"Sponsored" label?
// Extracts every fixture's features with the real extension, then asks Jev twice per unit:
//   full    = features as sent in production
//   blind   = ad label + markers stripped (what we'd have if FB hid the label from us)
// Needs TYPESAFE_API_KEY. Never prints the key.
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, classifyWithJev, heuristicDecision, decideAction } from '../src/lib.js';
import { jevKey } from '../tools/keys.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const ext = path.resolve(dir, '..');
const key = jevKey();
if (!key) { console.log('TYPESAFE_API_KEY missing'); process.exit(1); }
const html = await fs.readFile(path.join(dir, 'fixtures', 'feed.html'), 'utf8');

const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
await sw.evaluate((s) => chrome.storage.local.set({ settings: s, debug: true }), { ...DEFAULT_SETTINGS, jevKey: '' });
await ctx.route('https://www.facebook.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: html }));
const page = await ctx.newPage();
await page.goto('https://www.facebook.com/');
await page.waitForTimeout(16000); // let late-label fixtures (19-21) settle
const units = await page.evaluate(() => [...document.querySelectorAll('[data-fixture]')].map((el) => {
  let d = null; try { d = JSON.parse(el.dataset.fbakDebug || 'null'); } catch {}
  return { fx: el.dataset.fixture, expect: el.dataset.expect, sugg: /suggested/i.test(el.textContent), features: d?.features };
}).filter((u) => u.features));
await ctx.close();

const AD_WORD = /^(ad|ads|sponsored|patrocinado|paid partnership)$/i;
const blind = (f) => ({ ...f, markers: [], strongSponsorMarker: false,
  headerLabel: f.headerLabel.split(/\s*·\s*/).filter((s) => !AD_WORD.test(s.trim()) && !/sponsor|patrocin|paid partnership/i.test(s)).join(' · ') });

const rows = [];
for (const u of units) {
  const truthAd = u.expect === 'hide' && !u.sugg; // 5 = Suggested (hidden by hideSuggested, not an ad)
  const [full, bl] = await Promise.all([classifyWithJev(u.features, key), classifyWithJev(blind(u.features), key)]);
  const bf = blind(u.features);
  rows.push({ fx: u.fx, truthAd, cta: !!u.features.hasCtaRole, full: full.isSponsored, blind: bl.isSponsored, promo: bl.promo, heurBlind: heuristicDecision(bf).isSponsored,
    // production policy on the blind features (backstop included); hideSuggested off so only ad hides count
    policyBlind: decideAction(bl, bf, { ...DEFAULT_SETTINGS, hideSuggested: false }) !== 'show' ? 1 : 0 });
}
const at = (k, t = 0.7) => ({ tp: rows.filter((r) => r.truthAd && r[k] >= t).length, fp: rows.filter((r) => !r.truthAd && r[k] >= t).length, fn: rows.filter((r) => r.truthAd && r[k] < t).length });
console.log('fixture | truth | ctaRole | Jev full | Jev blind | promo blind | rules blind | policy blind');
for (const r of rows) console.log(`${r.fx.padEnd(3)} | ${r.truthAd ? 'AD ' : 'org'} | ${r.cta ? 'cta' : '   '} | ${r.full.toFixed(2)} | ${r.blind.toFixed(2)} | ${r.promo.toFixed(2)} | ${r.heurBlind.toFixed(2)} | ${r.policyBlind ? 'HIDE' : 'show'}`);
for (const k of ['full', 'blind', 'promo', 'heurBlind', 'policyBlind']) { const m = at(k); console.log(`${k.padEnd(9)} @0.7: caught ${m.tp}/${m.tp + m.fn} ads, false positives ${m.fp}`); }
