// Playwright e2e: loads the unpacked extension against the local fixture,
// asserts AC2 (with TYPESAFE_API_KEY) or AC3 (--nokey), plus AC4 (privacy).
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS } from '../src/lib.js';
import { jevKey as savedJevKey } from '../tools/keys.mjs'; // env var, else the key saved in the Main Chrome profile

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, '..');
const fixturePath = path.resolve(__dirname, 'fixtures', 'feed.html');

const NO_KEY = process.argv.includes('--nokey');

async function main() {
  const fixtureHtml = await fs.readFile(fixturePath, 'utf8');

  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });

  const consoleErrors = [];
  const attachConsole = (target) => {
    target.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    target.on('pageerror', (err) => consoleErrors.push(String(err)));
  };

  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent('serviceworker');
  attachConsole(sw);

  // Seed settings before navigation. jevKey never printed.
  const jevKey = NO_KEY ? '' : savedJevKey();
  const seedSettings = { ...DEFAULT_SETTINGS, jevKey, hideSuggested: true };
  // debug:true turns on content.js's per-unit data-fbak-debug mirror read below.
  await sw.evaluate((settings) => chrome.storage.local.set({ settings, debug: true }), seedSettings);

  await context.route('https://www.facebook.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: fixtureHtml })
  );

  const page = await context.newPage();
  attachConsole(page);

  await page.goto('https://www.facebook.com/');

  // Wait until every fixture unit has been decided, or ~6s elapses.
  await page
    .waitForFunction(() => {
      const units = document.querySelectorAll('[data-fixture]');
      return units.length > 0 && Array.from(units).every((u) => u.hasAttribute('data-fbak-action'));
    }, { timeout: 6000 })
    .catch(() => {});

  // Let the 1.5s infinite-scroll append + remount settle, then re-poll.
  await page.waitForTimeout(2500);
  await page
    .waitForFunction(() => {
      const units = document.querySelectorAll('[data-fixture]');
      return units.length > 0 && Array.from(units).every((u) => u.hasAttribute('data-fbak-action'));
    }, { timeout: 6000 })
    .catch(() => {});

  // Fixtures 14/16/19/20/21/29 get their Ad label after a first "show" decision (20/21 only after 11s): wait for the re-checks.
  await page
    .waitForFunction(() => ['14', '16', '19', '20', '21', '29', '32'].every((n) => ['hide', 'collapse'].includes(document.querySelector(`[data-fixture="${n}"]`)?.dataset.fbakAction)), { timeout: 15000 })
    .catch(() => {});

  // 33 (an ad left marked "show" by a previous copy): the enforcer acts on posts near the screen, so scroll to it like a
  // user would; it must be hidden by the time it's in view.
  await page.evaluate(() => document.querySelector('[data-fixture="33"]')?.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(1500);

  // content.js runs in an isolated world: window.__fbakLastBatch lives there, not in the
  // page's main world Playwright evaluates in, and document.documentElement.dataset.fbakLastBatch
  // only ever holds the LAST batch sent. Per builder integration note, each [data-fixture]
  // element instead carries its own data-fbak-debug = JSON {id, features, action, decision} —
  // that covers every fixture, not just whichever one landed in the final batch.
  const rows = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('[data-fixture]')).map((el) => {
      let debugInfo = null;
      try { debugInfo = el.dataset.fbakDebug ? JSON.parse(el.dataset.fbakDebug) : null; } catch (e) { debugInfo = null; }
      return {
        fixture: el.dataset.fixture,
        expect: el.dataset.expect,
        expectNokey: el.dataset.expectNokey,
        expectPrivacy: el.dataset.expectPrivacy,
        action: el.dataset.fbakAction || '(none)',
        visible: typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.offsetParent !== null,
        debugInfo,
      };
    });
  });

  // AC2: FB re-creates a Jev-routed post (24: ad button, no label, shown so its text stays readable); its verdict must
  // come from the cache, not a new call. Same node re-inserted, since its text lives in closed shadow roots a clone would lose.
  if (!NO_KEY) {
    await page.evaluate(() => { const p = document.querySelector('[data-fixture="24"]'); if (!p) return; const at = p.nextSibling, host = p.parentNode;
      p.remove(); for (const a of [...p.attributes]) if (a.name.startsWith('data-fbak')) p.removeAttribute(a.name); host.insertBefore(p, at); });
    await page.waitForFunction(() => document.querySelector('[data-fixture="24"]')?.hasAttribute('data-fbak-action'), null, { timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(300); // stats are flushed after the decision is sent
  }

  const stats = await sw.evaluate(() => chrome.storage.local.get('stats').then((r) => r.stats));

  let failures = 0;
  // data-expect-nokey: fixtures only Jev can decide (e.g. 25, label-less promo) have a different no-key expectation.
  for (const r of rows) if (NO_KEY && r.expectNokey) r.expect = r.expectNokey;
  const table = rows.map((r) => {
    const source = r.debugInfo?.decision?.source ?? 'n/a';
    const isSponsored = r.debugInfo?.decision?.isSponsored ?? 'n/a';
    const format = r.debugInfo?.decision?.format ?? 'n/a';
    const hideModeOk = r.expect === 'hide' ? (r.action === 'hide' || r.action === 'collapse') && !r.visible : r.action === 'show' && r.visible;
    if (!hideModeOk) failures++;
    return {
      fixture: r.fixture,
      expect: r.expect,
      actual: hideModeOk ? 'OK' : `action=${r.action} visible=${r.visible}`,
      source,
      isSponsored,
      format,
    };
  });

  console.log('\nfixture | expect | actual | decision source | isSponsored | format');
  console.log('---|---|---|---|---|---');
  for (const row of table) {
    console.log(`${row.fixture} | ${row.expect} | ${row.actual} | ${row.source} | ${row.isSponsored} | ${row.format}`);
  }

  // AC4: no organic unit without link/CTA/marker sends non-empty bodyText. Ground truth is the fixture's own
  // data-expect-privacy="empty" (not the extension's features), and a missing debug record counts as a failure.
  // author is not asserted: its redaction happens outbound in lib.js, not in content features.
  let ac4Checked = 0;
  let ac4Failures = 0;
  for (const r of rows) {
    if (r.expectPrivacy !== 'empty') continue;
    ac4Checked++;
    if (r.debugInfo?.features?.bodyText !== '') ac4Failures++;
  }
  console.log(`\nAC4 (privacy): checked ${ac4Checked} data-expect-privacy="empty" fixture unit(s), ${ac4Failures} leaked/missing bodyText.`);
  if (ac4Failures > 0 || ac4Checked < 6) failures++;

  if (!NO_KEY) {
    const cacheHitsOk = (stats?.cacheHits ?? 0) >= 1;
    console.log(`\nAC2 stats: cacheHits=${stats?.cacheHits} jevCalls=${stats?.jevCalls} jevErrors=${stats?.jevErrors} (cacheHits>=1 expected after remount: ${cacheHitsOk ? 'OK' : 'FAIL'})`);
    if (!cacheHitsOk) failures++;
  }

  // Telemetry: the event log fills, show→hide leaks are caught, events carry no text, the dashboard renders,
  // and audit mode keeps posts visible with a verdict badge whose Right/Wrong lands in the log.
  const tlog = () => sw.evaluate(() => chrome.storage.local.get(null).then((a) => Object.keys(a).filter((k) => k.startsWith('tl:')).flatMap((k) => a[k])));
  await page.waitForTimeout(2500); // content-script telemetry flushes every 2s
  const ev = await tlog();
  const kinds = (k) => ev.filter((e) => e.k === k);
  const TEXT_KEYS = ['author', 'bodyText', 'headerLabel', 'creative', 'features'];
  const leakyEv = ev.filter((e) => Object.entries(e).some(([k, v]) => TEXT_KEYS.includes(k) || (typeof v === 'string' && v.length > 40)));
  const tChecks = [
    [`all 34 fixtures present (${rows.length})`, rows.length === 34],
    [`decision events >= fixtures (${kinds('d').length} >= ${rows.length})`, kinds('d').length >= rows.length],
    [`leak events for late-labelled ads (${kinds('l').length} >= 3)`, kinds('l').length >= 3],
    [`no text in any of ${ev.length} events`, leakyEv.length === 0],
    // newestFirst is on by default, so "/" redirects to Feeds > All and every event must say so.
    [`events tagged newest-first (${ev.filter((e) => e.nf === true).length}/${ev.length}; untagged kinds: ${JSON.stringify(ev.filter((e) => e.nf !== true).reduce((a, e) => ((a[e.k] = (a[e.k] || 0) + 1), a), {}))})`, ev.length > 0 && ev.every((e) => e.nf === true)],
  ];
  // The content script must not be able to read extension storage: that is where the API keys are.
  const cdp = await context.newCDPSession(page);
  const worlds = [];
  cdp.on('Runtime.executionContextCreated', (e) => worlds.push(e.context));
  await cdp.send('Runtime.enable');
  const iso = worlds.find((c) => c.auxData?.type === 'isolated' && String(c.origin).startsWith('chrome-extension://'));
  const probe = !iso ? 'no content-script world found' : (await cdp.send('Runtime.evaluate', { contextId: iso.id, awaitPromise: true, returnByValue: true,
    expression: "(async () => { try { const r = await chrome.storage.local.get('settings'); return 'readable, ' + Object.keys(r.settings || {}).length + ' settings'; } catch (e) { return 'blocked'; } })()" })).result.value;
  tChecks.push([`content script cannot read extension storage (${probe})`, probe === 'blocked']);
  const extId = new URL(sw.url()).host;
  const dash = await context.newPage();
  attachConsole(dash);
  await dash.goto(`chrome-extension://${extId}/src/telemetry.html`);
  await dash.waitForSelector('#tiles .tile', { timeout: 5000 }).catch(() => {});
  const postsTile = await dash.evaluate(() => document.querySelector('#tiles .tile b')?.textContent);
  tChecks.push([`dashboard renders posts seen = ${postsTile}`, Number(postsTile) >= rows.length]);
  await dash.close();

  // A post the enforcer hid must not flip back to show when a late classifier verdict lands.
  await sw.evaluate(() => { const s = chrome.storage.local, g = s.get; globalThis.__g = g; s.get = (k) => new Promise((r) => setTimeout(r, 600)).then(() => g.call(s, k)); });
  const seen = await page.evaluate(async () => {
    const src = document.querySelector('[data-fixture="31"]');
    const p = src.cloneNode(true);
    for (const a of [...p.attributes]) if (a.name.startsWith('data-fbak')) p.removeAttribute(a.name);
    p.removeAttribute('data-fixture'); p.className = src.className.replace(/fbak-\S+/g, ''); p.setAttribute('aria-posinset', '60');
    src.after(p); p.scrollIntoView({ block: 'center' });
    const log = [];
    new MutationObserver(() => log.push(p.getAttribute('data-fbak-action'))).observe(p, { attributes: true, attributeFilter: ['data-fbak-action'] });
    const armed = setInterval(() => { if (!p.hasAttribute('data-fbak-id')) return; clearInterval(armed); log.push('inflight'); p.insertAdjacentHTML('beforeend', '<a href="/ads/about">why</a>'); }, 10);
    await new Promise((r) => setTimeout(r, 6000));
    return log;
  });
  await sw.evaluate(() => { chrome.storage.local.get = globalThis.__g; });
  tChecks.push([`enforced post never flips back to show (${JSON.stringify(seen)})`, seen.includes('inflight') && seen.includes('hide') && !seen.includes('show') && seen.indexOf('hide') > 0]);

  // A Claude verdict lands minutes after the post was shown: it must reach the post already on screen, not only later sightings.
  // 24 (ad button, no label) is a post a model is asked about; a friend post like 6 never reads a model verdict.
  const late = await page.evaluate(() => JSON.parse(document.querySelector('[data-fixture="24"]')?.getAttribute('data-fbak-debug') || '{}').fp);
  if (late) await sw.evaluate((fp) => chrome.storage.local.set({ ['d:' + fp]: { d: { isSponsored: 1, format: 'feed_photo', formatConfidence: 1, source: 'claude' }, t: Date.now() } }), late);
  await page.waitForFunction(() => document.querySelector('[data-fixture="24"]')?.getAttribute('data-fbak-action') === 'hide', null, { timeout: 4000 }).catch(() => {});
  const lateAction = await page.evaluate(() => document.querySelector('[data-fixture="24"]')?.getAttribute('data-fbak-action'));
  tChecks.push([`late Claude verdict re-applied to the post on screen (fp ${!!late}, action ${lateAction})`, !!late && lateAction === 'hide']);

  await sw.evaluate((settings) => chrome.storage.local.set({ settings: { ...settings, audit: true } }), seedSettings);
  const ap = await context.newPage();
  attachConsole(ap);
  await ap.goto('https://www.facebook.com/');
  await ap.waitForSelector('[data-fixture="22"][data-fbak-action]', { timeout: 8000 }).catch(() => {});
  const audit22 = await ap.evaluate(() => {
    const p = document.querySelector('[data-fixture="22"]');
    const b = p?.previousElementSibling;
    return { visible: !!p?.checkVisibility(), outlined: !!p?.classList.contains('fbak-audit-hide'), badge: b?.classList.contains('fbak-audit') ? b.querySelector('.fbak-v').textContent : null };
  });
  // Facebook's page script shares the DOM: a scripted click on Wrong (and edited attributes) must not be logged as a human verdict.
  await ap.evaluate(() => { const b = document.querySelector('[data-fixture="22"]').previousElementSibling; b.dataset.src = 'forged'; b.querySelector('button[data-ok="0"]').click(); });
  await ap.click('[data-fixture="22"] >> xpath=preceding-sibling::div[contains(@class,"fbak-audit")][1] >> button[data-ok="1"]').catch(() => {});
  await ap.waitForTimeout(2500);
  const human = (await tlog()).filter((e) => e.k === 'h');
  tChecks.push([`audit mode: would-hide post stays visible, outlined, badged ("${audit22.badge}")`, audit22.visible && audit22.outlined && /WOULD HIDE/.test(audit22.badge || '')]);
  tChecks.push([`audit mode: Right click logged as verdict (${JSON.stringify(human.at(-1) || null)})`, human.some((e) => e.ok === true && e.act === 'hide' && e.fp)]);
  tChecks.push([`audit mode: scripted click ignored (${human.length} verdict(s))`, human.length === 1 && human[0].src !== 'forged']);
  await sw.evaluate((settings) => chrome.storage.local.set({ settings: { ...settings, audit: false } }), seedSettings);
  await ap.waitForTimeout(500);
  const off = await ap.evaluate(() => ({ badges: document.querySelectorAll('.fbak-audit').length, visible22: document.querySelector('[data-fixture="22"]').checkVisibility() }));
  tChecks.push([`audit off without reload: badges ${off.badges}, would-hide post visible=${off.visible22}`, off.badges === 0 && !off.visible22]);
  await ap.close();

  // The user's Always show list beats the label enforcer: 33 (a labelled ad a previous copy left marked "show") stays shown.
  await sw.evaluate((s) => chrome.storage.local.set({ settings: { ...s, allow: ['Glowline'] } }), seedSettings);
  const al = await context.newPage();
  attachConsole(al);
  await al.goto('https://www.facebook.com/');
  await al.waitForSelector('[data-fixture="33"]', { timeout: 8000 }).catch(() => {});
  await al.evaluate(() => document.querySelector('[data-fixture="33"]')?.scrollIntoView({ block: 'center' }));
  await al.waitForTimeout(2000);
  const kept33 = await al.evaluate(() => { const p = document.querySelector('[data-fixture="33"]'); return { action: p?.getAttribute('data-fbak-action'), visible: !!p?.checkVisibility() }; });
  tChecks.push([`Always show list beats the label enforcer (${JSON.stringify(kept33)})`, kept33.action === 'show' && kept33.visible]);
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), seedSettings);
  await al.close();

  // Stories (WI-5): sponsored cards are skipped via "Next Bucket", friends' stories are left alone.
  const storiesHtml = await fs.readFile(path.resolve(__dirname, 'fixtures', 'stories.html'), 'utf8');
  await context.route('https://www.facebook.com/stories/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: storiesHtml }));
  const sp = await context.newPage();
  attachConsole(sp);
  await sp.goto('https://www.facebook.com/stories/');
  const story = async (id) => {
    await sp.evaluate((i) => { window.skipped = []; window.show(i); }, id);
    await sp.waitForTimeout(1600);
    return sp.evaluate(() => window.skipped.length > 0);
  };
  for (const [id, want] of [[38, 'show'], [37, 'hide'], [39, 'hide'], [40, 'show']]) {
    const got = (await story(id)) ? 'hide' : 'show';
    console.log(`  ${id} | ${got} | ${got === want ? 'OK' : 'FAIL'} (story)`);
    tChecks.push([`story fixture ${id} ${want}`, got === want]);
  }
  await sp.waitForTimeout(2500);
  const stEv = (await tlog()).filter((e) => e.k === 'st').length;
  tChecks.push([`story skips logged once per sponsored card (${stEv} === 2)`, stEv === 2]);
  // FB can take over a second to swap the card: one sponsored card must cost exactly one Next press, or the second press
  // skips a friend's story.
  const presses = await sp.evaluate(async () => {
    window.slowNext = true; window.skipped = []; window.show(37);
    await new Promise((r) => setTimeout(r, 3000));
    window.slowNext = false; return window.skipped.length;
  });
  console.log(`  37s | ${presses} Next press(es) | ${presses === 1 ? 'OK' : 'FAIL'} (story, slow card swap)`);
  tChecks.push([`slow story swap: one sponsored card = one Next press (${presses})`, presses === 1]);
  // The Stories format switched off in settings: a sponsored story is left alone.
  await sw.evaluate((s) => chrome.storage.local.set({ settings: { ...s, formats: { ...s.formats, story: false } } }), seedSettings);
  await sp.reload();
  const storyOff = await story(37);
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), seedSettings);
  tChecks.push([`story format off: sponsored story not skipped (${!storyOff})`, !storyOff]);
  await sp.close();
  // The settings page must really save a typed key: without it Jev never runs and unlabeled ads get through.
  const op = await context.newPage();
  attachConsole(op);
  await op.route('https://api.typesafe.ai/**', (r) => r.fulfill({ status: 200, body: '{"model":"jev-1.13.0"}' }));
  await op.goto(`chrome-extension://${extId}/src/options.html`);
  await op.fill('#jevKey', ' test-key ');
  await op.click('button[type="submit"]');
  await op.waitForFunction(() => /Saved/.test(document.getElementById('saveStatus').textContent));
  const savedKey = await sw.evaluate(() => chrome.storage.local.get('settings').then((r) => r.settings.jevKey));
  tChecks.push([`options: typed key saved (${savedKey === 'test-key'})`, savedKey === 'test-key']);
  await op.close();
  // Re-attach after an extension update (background.js reattachOpenTabs) can't be exercised here: in headless Chromium a
  // --load-extension extension does not come back from chrome.runtime.reload(). It is verified in real Chrome instead.
  console.log('\nTelemetry:');
  for (const [name, ok] of tChecks) { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failures++; }

  if (consoleErrors.length) {
    console.log(`\nConsole/SW errors (${consoleErrors.length}):`);
    for (const e of consoleErrors) console.log(`  ${e}`);
    failures += consoleErrors.length;
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} (${NO_KEY ? '--nokey' : 'with key'}) — ${failures} failing check(s)`);

  await context.close();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
