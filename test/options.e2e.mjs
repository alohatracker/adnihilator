// Settings page e2e: key Test buttons, status lights, test-on-Save, toolbar badge. Uses real keys from env
// (TYPESAFE_API_KEY, FBAK_CLAUDE_KEY); keys are seeded into extension storage, never printed.
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jevKey as savedJevKey, claudeKey as savedClaudeKey } from '../tools/keys.mjs';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = process.argv[2] || '.';
const jevKey = savedJevKey();
const claudeKey = savedClaudeKey();
let failures = 0;
const check = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) failures++; };

const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const errors = [];
  // First install opens the settings tab itself (background.js onInstalled); let it open and close it, or it can hijack our navigation.
  const auto = ctx.pages().find((p) => p.url().endsWith('/src/options.html')) ??
    await ctx.waitForEvent('page', { predicate: (p) => p.url().endsWith('/src/options.html'), timeout: 3000 }).catch(() => null);
  await auto?.close();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const status = async (kind) => page.$eval(`#${kind}Status`, (el) => ({ state: el.dataset.state, msg: el.querySelector('.msg').textContent }));
  const waitDone = (kind) => page.waitForFunction((k) => !['testing'].includes(document.getElementById(`${k}Status`).dataset.state), kind, { timeout: 90000 });
  const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));

  // 1) Good keys → Test buttons go green.
  await sw.evaluate(({ jevKey, claudeKey }) => chrome.storage.local.set({ settings: { jevKey, claudeKey } }), { jevKey, claudeKey });
  await page.goto(`chrome-extension://${id}/src/options.html`);
  check('initial state is "Not tested"', (await status('jev')).msg === 'Not tested');
  await page.click('[data-test="jev"]'); await waitDone('jev');
  await page.click('[data-test="claude"]'); await waitDone('claude');
  const j = await status('jev'), c = await status('claude');
  check('Jev key test green', j.state === 'ok', j.msg);
  check('Claude key test green', c.state === 'ok', c.msg);
  check('badge clear with good keys', (await badge()) === '', JSON.stringify(await badge()));
  await page.screenshot({ path: path.join(shots, 'options-ok.png'), fullPage: false });

  // 2) Status persists across reload.
  await page.reload();
  check('status persists after reload', (await status('jev')).state === 'ok', (await status('jev')).msg);

  // 2b) Typed a new key and pressed Test without Save: a passing key is saved, so "connected" is the key in use.
  await sw.evaluate(({ claudeKey }) => chrome.storage.local.set({ settings: { jevKey: 'stale-key', claudeKey } }), { claudeKey });
  await page.reload();
  await page.fill('#jevKey', jevKey);
  await page.click('[data-test="jev"]'); await waitDone('jev');
  const savedJev = await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => r.settings.jevKey));
  check('key that passes Test is saved without pressing Save', savedJev === jevKey, savedJev === 'stale-key' ? 'still the old key' : 'other');

  // 3) Bad Jev key via Save → red + badge "!" + save message names the failing key.
  await sw.evaluate(({ claudeKey }) => chrome.storage.local.set({ settings: { jevKey: 'invalid-test-key', claudeKey }, keyStatus: {} }), { claudeKey });
  await page.reload();
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => /Saved/.test(document.getElementById('saveStatus').textContent) && !/Testing/.test(document.getElementById('saveStatus').textContent), null, { timeout: 90000 });
  const bad = await status('jev');
  check('bad Jev key → red "invalid key"', bad.state === 'fail' && /invalid key \(40[13]\)/.test(bad.msg), bad.msg);
  check('save message names failing key', /Jev (and Claude )?key failed/.test(await page.textContent('#saveStatus')), await page.textContent('#saveStatus'));
  await page.waitForTimeout(300);
  check('toolbar badge shows "!"', (await badge()) === '!', JSON.stringify(await badge()));
  await page.screenshot({ path: path.join(shots, 'options-fail.png'), fullPage: false });

  // 4) Empty key → grey "no key".
  await sw.evaluate(() => chrome.storage.local.set({ settings: { jevKey: '', claudeKey: '' } }));
  await page.reload();
  await page.click('[data-test="jev"]'); await waitDone('jev');
  const none = await status('jev');
  check('empty Jev key → grey "no key: heuristic mode"', none.state === 'none' && /no key: heuristic mode/.test(none.msg), none.msg);
  await page.waitForTimeout(300);
  check('badge clears once no key is failing', (await badge()) === '', JSON.stringify(await badge()));

  // 5) Restore good keys through Save → green again.
  await sw.evaluate(({ jevKey, claudeKey }) => chrome.storage.local.set({ settings: { jevKey, claudeKey }, keyStatus: {} }), { jevKey, claudeKey });
  await page.reload();
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => /Saved/.test(document.getElementById('saveStatus').textContent) && !/Testing/.test(document.getElementById('saveStatus').textContent), null, { timeout: 90000 });
  check('Save with good keys → both green', (await status('jev')).state === 'ok' && (await status('claude')).state === 'ok', `${(await status('jev')).msg} | ${(await status('claude')).msg}`);
  // 6) Saving a changed checkbox with both keys green makes no API call.
  let apiCalls = 0;
  page.on('request', (r) => { if (/api\.(anthropic\.com|typesafe\.ai)/.test(r.url())) apiCalls++; });
  await page.$eval('input[name="collapse"]', (el) => { el.checked = !el.checked; });
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => document.getElementById('saveStatus').textContent === 'Saved.', null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);
  check('Save with unchanged, passing keys makes no API call', apiCalls === 0, `${apiCalls} call(s)`);

  // 7) A key removed while its test is still in flight must stay removed.
  await page.route('https://api.typesafe.ai/**', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await page.click('[data-test="jev"]');
  await page.fill('#jevKey', '');
  await page.click('button[type="submit"]');
  await page.waitForTimeout(5000);
  const afterRemove = await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => r.settings.jevKey));
  check('key removed during a running test stays removed', afterRemove === '', afterRemove === '' ? '' : 'the old key came back');
  check('no page errors', errors.length === 0, errors.join('; '));
} finally {
  await ctx.close();
}
console.log(failures ? `FAIL — ${failures} check(s)` : 'PASS — options page');
process.exit(failures ? 1 : 0);
