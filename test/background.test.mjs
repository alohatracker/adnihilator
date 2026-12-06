// background.js with a mocked chrome + fetch: behaviour that headless Chromium can't exercise (an extension update with
// Facebook tabs already open) and the Claude escalation queue under repeated failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { redact, fingerprint } from '../src/lib.js';

const store = new Map();
const listeners = {};
const ev = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
const calls = { query: [], css: [], js: [] };
const TABS = [{ id: 11, url: 'https://www.facebook.com/?filter=all&sk=h_chr' }, { id: 12, url: 'https://web.facebook.com/groups/x' }];
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (keys === null) return Object.fromEntries(store);
        return Object.fromEntries([].concat(keys).filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))]));
      },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v)); },
      async remove(keys) { for (const k of [].concat(keys)) store.delete(k); },
    },
    onChanged: ev('storageChanged'),
  },
  runtime: { onMessage: ev('onMessage'), onInstalled: ev('onInstalled'), onStartup: ev('onStartup'), id: 'x', openOptionsPage() {} },
  alarms: { onAlarm: ev('onAlarm'), create() {} },
  action: { onClicked: ev('onClicked'), setBadgeBackgroundColor() {}, setBadgeText() {}, setTitle() {} },
  tabs: { async query(q) { calls.query.push(q); return TABS.filter((t) => /facebook\.com/.test(t.url)); } },
  scripting: {
    async insertCSS(o) { calls.css.push([o.target.tabId, o.files]); },
    async executeScript(o) { calls.js.push([o.target.tabId, o.files]); },
  },
};
let reply = { status: 200, body: { stop_reason: 'refusal', content: [], usage: {} } };
const sent = [];
let jevCalls = 0;
let jev = { sponsored: 0.9, promo: 0.1 };
let claudeThrows = null, claudeHangs = false;
let jevNow = 0, jevPeak = 0, jevDelay = 0;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('typesafe')) {
    jevCalls++;
    jevPeak = Math.max(jevPeak, ++jevNow);
    if (jevDelay) await new Promise((r) => setTimeout(r, jevDelay));
    jevNow--;
    return new Response(JSON.stringify({ model: 'jev-1.13.0', answers: { is_sponsored: { noul: jev.sponsored }, is_promotional: { noul: jev.promo }, ad_format: { choice: 'feed_photo', confidence: 0.8 } } }), { status: 200 });
  }
  if (claudeThrows) throw claudeThrows;
  sent.push(JSON.parse(JSON.parse(init.body).messages[0].content.split('Items:\n\n')[1]).map((i) => i.fp).join(','));
  if (claudeHangs) return new Promise(() => {}); // the worker is killed before any answer
  return new Response(JSON.stringify(reply.body), { status: reply.status });
};
await import('../src/background.js');
const tick = () => new Promise((r) => setTimeout(r, 60));

test('an update/reload re-attaches the content script + CSS to every Facebook tab already open', async () => {
  listeners.onInstalled({ reason: 'update' });
  await tick();
  assert.deepEqual(calls.query, [{ url: 'https://*.facebook.com/*' }]);
  assert.deepEqual(calls.js, [[11, ['src/content.js']], [12, ['src/content.js']]]);
  assert.deepEqual(calls.css, [[11, ['src/content.css']], [12, ['src/content.css']]]);
});

test('escalation queue: a refusal gets 3 tries then moves on; an HTTP error keeps the batch for the next alarm', async () => {
  const q = Array.from({ length: 12 }, (_, i) => ({ fp: `q${i}`, features: { author: '', bodyText: '' }, decision: { isSponsored: 0.5, format: 'other', formatConfidence: 0.9, source: 'jev' } }));
  store.set('settings', { claudeKey: 'sk-test' });
  store.set('escalations', q);
  reply = { status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
  listeners.onAlarm({ name: 'escalate' }); await tick();
  assert.equal(store.get('escalations').length, 12, 'overloaded (not billed): nothing dropped');
  reply = { status: 200, body: { stop_reason: 'refusal', content: [], usage: {} } };
  for (let i = 0; i < 4; i++) { listeners.onAlarm({ name: 'escalate' }); await tick(); }
  assert.deepEqual(sent.slice(1), ['q0,q1,q2,q3,q4,q5,q6,q7,q8,q9', 'q0,q1,q2,q3,q4,q5,q6,q7,q8,q9', 'q0,q1,q2,q3,q4,q5,q6,q7,q8,q9', 'q10,q11']);
});

test('manifest grants what re-attach needs and targets Facebook', async () => {
  const m = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.ok(m.permissions.includes('scripting'));
  assert.ok(m.host_permissions.includes('https://*.facebook.com/*'));
  assert.ok(m.content_scripts[0].matches.includes('https://*.facebook.com/*'));
});

const post = (id, author, extra = { ctaText: ['Shop now'] }) => ({ id, features: { location: 'feed', author, headerLabel: '', markers: [], strongSponsorMarker: false, ctaText: [], linkDomains: [], media: { images: 1, videos: 0, carouselItems: 0 }, bodyText: 'x', ...extra } });
const classify = (units) => new Promise((res) => listeners.onMessage({ type: 'classify', units }, { id: 'x' }, res));

test('with a key, Jev decides a label-less post, and the repeat comes from the cache', async () => {
  store.set('settings', { jevKey: 'k' });
  const { results: [r] } = await classify([post('u1', 'Acme')]);
  assert.equal(r.decision.source, 'jev');
  assert.equal(r.action, 'hide');
  const before = jevCalls;
  await classify([post('u1', 'Acme')]);
  assert.equal(jevCalls, before, 'second copy served from cache');
});

test('borderline posts queue for Claude only with a Claude key, stored exactly as redact() leaves them', async () => {
  jev = { sponsored: 0.5, promo: 0.1 };
  store.set('escalations', []);
  store.set('settings', { jevKey: 'k' });
  await classify([post('u2', 'A Friend')]);
  await tick();
  assert.deepEqual(store.get('escalations'), [], 'no Claude key: nothing stored');
  store.set('settings', { jevKey: 'k', claudeKey: 'sk-test' });
  await classify([post('u3', 'Another Friend')]);
  await tick();
  const [queued] = store.get('escalations');
  assert.deepEqual(queued.features, redact(post('u3', 'Another Friend').features));
});

test('Jev is asked only where the rules cannot decide: no call for a labelled ad or a post with no ad evidence', async () => {
  jev = { sponsored: 0.9, promo: 0.1 };
  store.set('settings', { jevKey: 'k' });
  const before = jevCalls;
  const labelled = post('u4', 'Brand', { strongSponsorMarker: true, markers: ['labelledby:Sponsored'], headerLabel: 'Sponsored' });
  const friend = post('u5', 'A Friend', {});
  const { results } = await classify([labelled, friend]);
  assert.equal(jevCalls, before, 'no Jev call');
  assert.equal(results[0].action, 'hide');
  assert.equal(results[1].action, 'show');
  await classify([post('u6', 'Shop', { ctaText: ['Shop now'] })]);
  assert.equal(jevCalls, before + 1, 'ad button, no label: Jev decides');
});

test('the 3-try cap also covers timeouts, parse errors that carry digits, and posts Claude leaves out of its reply', async () => {
  const mk = () => ['t0', 't1'].map((fp) => ({ fp, features: { author: '', bodyText: '' }, decision: { isSponsored: 0.5, format: 'other', formatConfidence: 0.9, source: 'jev' } }));
  const alarms = async (n) => { for (let i = 0; i < n; i++) { listeners.onAlarm({ name: 'escalate' }); await tick(); } };
  const text = (t) => ({ status: 200, body: { content: [{ type: 'text', text: t }] } });
  store.set('settings', { claudeKey: 'sk-test' });

  store.set('escalations', mk()); claudeThrows = new DOMException('signal timed out', 'TimeoutError'); // Chrome's wording
  await alarms(2); assert.equal(store.get('escalations').length, 2, 'two timeouts: still queued');
  await alarms(1); claudeThrows = null;
  assert.deepEqual(store.get('escalations'), [], 'third timeout: dropped');

  store.set('escalations', mk()); reply = text(' '.repeat(150) + '1 x'); // JSON error text says "position 152"
  await alarms(3);
  assert.deepEqual(store.get('escalations'), [], 'unparseable reply: dropped after 3 tries, not treated as HTTP 152');

  store.set('escalations', mk()); reply = text(JSON.stringify({ items: [{ fp: 't0', is_sponsored: true, format: 'other', new_unit: false, note: '' }] }));
  await alarms(1); assert.deepEqual(store.get('escalations').map((q) => [q.fp, q.tries]), [['t1', 1]], 'answered post leaves, left-out post gets a strike');
  await alarms(2);
  assert.deepEqual(store.get('escalations'), [], 'left-out post dropped on its third try');

  store.set('escalations', mk()); reply = text('{"items":[]}');
  await alarms(3);
  assert.deepEqual(store.get('escalations'), [], 'empty reply: dropped after 3 tries');
});

test('a cached model verdict never decides a post the rules decide (32-bit fingerprint collision)', async () => {
  store.set('settings', { jevKey: 'k' });
  const friend = post('u7', 'Pat Example', {});
  store.set('d:' + await fingerprint(friend.features), { d: { isSponsored: 0.95, promo: 0.9, format: 'feed_photo', formatConfidence: 0.9, source: 'jev' }, t: Date.now() });
  const { results: [r] } = await classify([friend]);
  assert.equal(r.action, 'show');
  assert.equal(r.decision.source, 'heuristic');
});

test('heartbeat keeps section names only, never a profile slug', async () => {
  for (const k of [...store.keys()]) if (k.startsWith('tl:')) store.delete(k);
  const hb = (path) => ({ k: 'hb', posts: 1, tagged: 1, sent: 1, noLabel: 0, path });
  listeners.onMessage({ type: 'telemetry', events: [hb('dummy.friend.42'), hb('groups')] }, { id: 'x' }, () => {});
  await tick();
  const paths = [...store.entries()].filter(([k]) => k.startsWith('tl:')).flatMap(([, v]) => v).filter((e) => e.k === 'hb').map((e) => e.path);
  assert.deepEqual(paths, [undefined, 'groups']);
});

test('a try is counted before the request goes out: a worker killed mid-call cannot retry forever', async () => {
  store.set('settings', { claudeKey: 'sk-test' });
  store.set('escalations', [{ fp: 'k0', features: { author: '', bodyText: '' }, decision: { isSponsored: 0.5, format: 'other', formatConfidence: 0.9, source: 'jev' } }]);
  claudeHangs = true;
  const before = sent.length;
  for (let i = 0; i < 3; i++) { listeners.onAlarm({ name: 'escalate' }); await tick(); }
  assert.equal(store.get('escalations')[0].tries, 3, 'three tries on record although no call ever returned');
  listeners.onAlarm({ name: 'escalate' }); await tick();
  claudeHangs = false;
  assert.equal(sent.length - before, 3, 'the fourth alarm sends nothing');
  assert.deepEqual(store.get('escalations'), []);
});

test('Jev calls share one worker-wide limit across concurrent batches', async () => {
  store.set('settings', { jevKey: 'k' });
  jevDelay = 20; jevPeak = 0;
  await Promise.all(Array.from({ length: 5 }, (_, b) => classify(Array.from({ length: 8 }, (_, i) => post(`c${b}-${i}`, `Shop ${b}-${i}`)))));
  jevDelay = 0;
  assert.ok(jevPeak > 1 && jevPeak <= 8, `peak concurrent Jev calls: ${jevPeak}`);
});

test('the content script is given preferences, never the keys', async () => {
  store.set('settings', { jevKey: 'jev-secret', claudeKey: 'sk-secret', allow: ['Acme'], formats: { reels: false } });
  const p = await Promise.race([new Promise((res) => listeners.onMessage({ type: 'prefs' }, { id: 'x' }, res)), tick().then(() => 'no answer')]);
  assert.ok(!JSON.stringify(p).includes('secret'), JSON.stringify(p));
  assert.deepEqual([p.allow, p.formatsOff, p.hideSponsored, p.audit], [['acme'], true, true, false]);
});
