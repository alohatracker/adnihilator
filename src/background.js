// MV3 service worker — thin glue only. All logic lives in lib.js.
// Listeners MUST be registered synchronously at top level (MV3 requirement).
import {
  DEFAULT_SETTINGS,
  fingerprint,
  classifyWithJev,
  heuristicDecision,
  needsEscalation,
  needsJev,
  redact,
  decideAction,
  runEscalation,
  explainError,
  promoBackstopHit,
} from './lib.js';

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ESCALATIONS = 50;
const MAX_FLAGS = 50;
const CHUNK_SIZE = 8;
const ESCALATION_BATCH = 10;
const TLOG_DAYS = 30;
const EMPTY_STATS = { seen: 0, hidden: 0, cacheHits: 0, jevCalls: 0, jevErrors: 0, escalated: 0, claudeFixes: 0 };

// In-flight dedupe for concurrent classify calls on the same fingerprint.
// Module-level (SW lifetime only) — fine, storage cache is the durable layer.
const inFlight = new Map(); // fp -> Promise<Decision>

// Serializes every storage read-modify-write (stats, escalations, flags) so
// concurrent classify calls / alarm cycles in this SW instance can't race
// each other's read→modify→set. A SW restart drops this in-memory chain,
// but nothing is "in flight" across restarts — storage itself is durable and
// every awaited step here is a safe resume point.
let chain = Promise.resolve();
const serial = (fn) => (chain = chain.then(fn, fn));

function applyStatsDelta(delta) {
  return serial(async () => {
    const stats = await getStats();
    for (const k in delta) stats[k] = (stats[k] || 0) + delta[k];
    await chrome.storage.local.set({ stats });
  });
}

// The API keys live in chrome.storage.local. The content script shares a process with facebook.com, so storage is closed
// to it: it gets its display preferences from prefs() and change notices from tellTabs(), never the keys.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
async function prefs() {
  const [s, { debug }] = await Promise.all([getSettings(), chrome.storage.local.get('debug')]);
  return { debug: debug === true, audit: s.audit === true, newestFirst: s.newestFirst !== false, collapse: s.collapse === true,
    hideSponsored: s.hideSponsored !== false, story: s.formats?.story !== false, formatsOff: Object.values(s.formats || {}).includes(false),
    allow: (s.allow || []).map((a) => String(a).toLowerCase()).filter(Boolean) };
}
async function tellTabs(msg) {
  for (const t of await chrome.tabs.query({ url: 'https://*.facebook.com/*' })) chrome.tabs.sendMessage(t.id, msg).catch(() => {}); // no content script there
}

// Telemetry: append-only event log in hourly buckets (tl:<hour>), so a write never rewrites the whole history.
// Events hold numbers/flags only, never post text. Read by telemetry.html via summarize()/alerts() in lib.js.
function logEvents(events) {
  if (!events.length) return;
  return serial(async () => {
    const key = `tl:${Math.floor(Date.now() / 3600000)}`;
    const { [key]: bucket = [] } = await chrome.storage.local.get(key);
    await chrome.storage.local.set({ [key]: bucket.concat(events) });
  });
}
// Content-script events (leaks, suspects, human verdicts, heartbeats): whitelist kinds and fields.
const CS_FIELDS = { l: ['fp', 'shownMs', 'seen'], s: ['fp', 'why', 'enf'], h: ['fp', 'act', 'ok', 'src', 'sp'], hb: ['posts', 'tagged', 'sent', 'noLabel', 'path'], st: [] };
const HB_PATHS = new Set(['home', 'home.php', 'groups', 'watch', 'marketplace', 'reel', 'reels', 'stories', 'other']);
function cleanEvent(e) {
  const f = CS_FIELDS[e?.k];
  if (!f) return null;
  const out = { t: Date.now(), k: e.k, nf: e.nf === true };
  for (const k of f) {
    const v = e[k];
    if (k === 'path' && !HB_PATHS.has(v)) continue; // section names only: anything else could be a profile slug
    if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 40)) out[k] = v;
  }
  return out;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.type === 'telemetry' && Array.isArray(msg.events)) {
    logEvents(msg.events.slice(0, 200).map(cleanEvent).filter(Boolean));
    return false;
  }
  if (msg?.type === 'prefs') {
    prefs().then(sendResponse);
    return true;
  }
  if (msg?.type === 'classify') {
    handleClassify(msg.units).then(sendResponse);
    return true; // keep the message channel open for the async response
  }
  if (msg?.type === 'clearCache') {
    handleClearCache().then(sendResponse);
    return true;
  }
  return false;
});

// Toolbar badge: red "!" while a key's last test (settings page) or live traffic got an auth failure.
function updateBadge(keyStatus) {
  const bad = ['jev', 'claude'].filter((k) => keyStatus?.[k]?.ok === false);
  chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
  chrome.action.setBadgeText({ text: bad.length ? '!' : '' });
  chrome.action.setTitle({ title: bad.length ? `Adnihilator: ${bad.join(' + ')} key failing. Click to open settings.` : 'Adnihilator' });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.keyStatus) updateBadge(changes.keyStatus.newValue);
  // Open Facebook tabs learn that audit mode ended, and which posts Claude just ruled on (to re-decide them on screen).
  const fps = Object.keys(changes).filter((k) => k.startsWith('d:') && changes[k].newValue?.d?.source === 'claude').map((k) => k.slice(2));
  const auditOff = !!changes.settings && changes.settings.newValue?.audit !== true;
  if (fps.length || auditOff) tellTabs({ type: 'changed', fps, auditOff });
});
chrome.storage.local.get('keyStatus').then(({ keyStatus }) => updateBadge(keyStatus));

// Only auth errors flip the badge; timeouts/429s are transient and already fall back to heuristics.
function markKeyFailed(kind, e) {
  if (!/ 40[13]$/.test(e?.message || '')) return;
  return serial(async () => {
    const { keyStatus = {} } = await chrome.storage.local.get('keyStatus');
    if (keyStatus[kind]?.ok === false) return;
    await chrome.storage.local.set({ keyStatus: { ...keyStatus, [kind]: { ok: false, msg: `${explainError(e)}, seen in live traffic`, t: Date.now() } } });
  });
}

// An install, update or reload cuts off the content script already running in open Facebook tabs: every post loaded
// there afterwards went unchecked (ads shown) until the tab was refreshed. Re-attach to each open Facebook tab.
async function reattachOpenTabs() {
  for (const t of await chrome.tabs.query({ url: 'https://*.facebook.com/*' })) {
    const target = { tabId: t.id };
    chrome.scripting.insertCSS({ target, files: ['src/content.css'] }).catch(() => {}); // tab closed / discarded
    chrome.scripting.executeScript({ target, files: ['src/content.js'] }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  chrome.alarms.create('escalate', { periodInMinutes: 5 });
  reattachOpenTabs();
  // First install: open settings so the user can add keys (without a Jev key only the "Ad" label is read).
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('escalate', { periodInMinutes: 5 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'escalate') runEscalationCycle();
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function getStats() {
  const { stats } = await chrome.storage.local.get('stats');
  return { ...EMPTY_STATS, ...(stats || {}) };
}

// One worker-wide gate for Jev calls: every classify batch from every tab shares these slots.
let jevActive = 0;
const jevWaiting = [];
async function jevSlot(fn) {
  if (jevActive >= CHUNK_SIZE) await new Promise((r) => jevWaiting.push(r)); else jevActive++;
  try { return await fn(); } finally { const next = jevWaiting.shift(); if (next) next(); else jevActive--; } // a waiter inherits the slot
}

async function handleClassify(units) {
  const settings = await getSettings();
  // ponytail: stats are accumulated in a local delta and applied once via
  // `serial()` at the end, so the actual storage RMW can't race concurrent
  // classify calls or the escalation cycle.
  const delta = { seen: 0, hidden: 0, cacheHits: 0, jevCalls: 0, jevErrors: 0, escalated: 0 };

  const fps = await Promise.all(units.map((u) => fingerprint(u.features)));
  const cacheKeys = fps.map((fp) => `d:${fp}`);
  const cacheData = await chrome.storage.local.get(cacheKeys);
  const now = Date.now();

  const results = new Array(units.length);
  const toClassify = [];

  units.forEach((unit, i) => {
    const fp = fps[i];
    // A cached model verdict is read only where a model would be asked: a friend's post or a labelled ad is decided by
    // the rules alone.
    const cached = needsJev(unit.features, settings) ? cacheData[`d:${fp}`] : undefined;
    // Jev decisions cached before the is_promotional question existed are re-scored once.
    if (cached && now - cached.t < CACHE_TTL_MS && (cached.d.source !== 'jev' || typeof cached.d.promo === 'number')) {
      delta.cacheHits++;
      results[i] = { fp, decision: cached.d, unit };
    } else {
      toClassify.push({ index: i, unit, fp });
    }
  });

  const cacheWrites = {};
  const escalationItems = [];
  const events = [];
  const ms = new Map(); // fp -> Jev round-trip ms (fresh calls only)

  for (let i = 0; i < toClassify.length; i += CHUNK_SIZE) {
    const chunk = toClassify.slice(i, i + CHUNK_SIZE);
    await Promise.all(
      chunk.map(async ({ index, unit, fp }) => {
        let decision;
        if (settings.jevKey && needsJev(unit.features, settings)) {
          try {
            let promise = inFlight.get(fp);
            if (!promise) {
              delta.jevCalls++;
              let t0;
              promise = jevSlot(() => { t0 = Date.now(); return classifyWithJev(unit.features, settings.jevKey); }).finally(() => inFlight.delete(fp));
              promise.then(() => ms.set(fp, Date.now() - t0), () => {});
              inFlight.set(fp, promise);
            }
            decision = await promise;
            cacheWrites[`d:${fp}`] = { d: decision, t: now };
            if (settings.claudeKey && needsEscalation(decision, unit.features, settings)) {
              delta.escalated++;
              escalationItems.push({ fp, features: redact(unit.features), decision });
            }
          } catch (e) {
            delta.jevErrors++;
            events.push({ t: Date.now(), k: 'e', src: 'jev', code: String(e?.message || '').match(/\d{3}|timeout/i)?.[0] || 'other' });
            markKeyFailed('jev', e);
            decision = heuristicDecision(unit.features);
          }
        } else {
          decision = heuristicDecision(unit.features);
        }
        results[index] = { fp, decision, unit };
      })
    );
  }

  // Cache writes: one chrome.storage.local.set call per batch.
  if (Object.keys(cacheWrites).length) {
    await chrome.storage.local.set(cacheWrites);
  }
  if (escalationItems.length) {
    await pushEscalations(escalationItems);
  }

  const actions = results.map(({ fp, decision, unit }, i) => {
    delta.seen++;
    const f = unit.features;
    const action = decideAction(decision, f, settings);
    if (action !== 'show') delta.hidden++;
    events.push({ t: now, k: 'd', id: String(unit.id).slice(0, 24), fp, re: !!unit.re, nf: unit.nf === true, loc: f.location, act: action, src: decision.source, sp: decision.isSponsored, pr: decision.promo,
      fmt: decision.format, lbl: !!f.strongSponsorMarker, slot: !!(f.hasCtaRole || (f.ctaText || []).length), dom: !!(f.linkDomains || []).length,
      bs: action !== 'show' && decision.isSponsored < settings.threshold && promoBackstopHit(decision, f, settings),
      cache: toClassify.every((c) => c.index !== i), ms: ms.get(fp) });
    return { id: unit.id, action, decision, fp };
  });

  await applyStatsDelta(delta);
  logEvents(events);

  return { results: actions };
}

async function handleClearCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith('d:'));
  if (keys.length) await chrome.storage.local.remove(keys);
  return { ok: true };
}

function pushEscalations(items) {
  return serial(async () => {
    const { escalations } = await chrome.storage.local.get('escalations');
    let queue = escalations || [];
    for (const item of items) {
      const idx = queue.findIndex((q) => q.fp === item.fp);
      if (idx !== -1) queue[idx] = { ...item, tries: queue[idx].tries };
      else queue.push(item);
    }
    if (queue.length > MAX_ESCALATIONS) queue = queue.slice(queue.length - MAX_ESCALATIONS);
    await chrome.storage.local.set({ escalations: queue });
  });
}

function pushFlags(newFlags) {
  return serial(async () => {
    const { flags } = await chrome.storage.local.get('flags');
    let list = flags || [];
    list = list.concat(newFlags);
    if (list.length > MAX_FLAGS) list = list.slice(list.length - MAX_FLAGS);
    await chrome.storage.local.set({ flags: list });
  });
}

async function pruneCache() {
  const all = await chrome.storage.local.get(null);
  const now = Date.now();
  const oldest = Math.floor(now / 3600000) - TLOG_DAYS * 24;
  const stale = Object.keys(all).filter((k) => (k.startsWith('d:') && now - all[k].t >= CACHE_TTL_MS) || (k.startsWith('tl:') && +k.slice(3) < oldest));
  if (stale.length) await chrome.storage.local.remove(stale);
}

async function runEscalationCycle() {
  await pruneCache();

  const settings = await getSettings();
  if (!settings.claudeKey) return;
  // The try is counted before the request goes out: a worker that dies mid-call, a timeout, a refusal, an unparseable or
  // incomplete reply all leave the strike in place. Three tries with no answer and Jev's verdict stands.
  const batch = await serial(async () => {
    const { escalations = [] } = await chrome.storage.local.get('escalations');
    if (!escalations.length) return [];
    const live = escalations.filter((q) => (q.tries || 0) < 3);
    const picked = live.slice(0, ESCALATION_BATCH).map((q) => ({ ...q, tries: (q.tries || 0) + 1 }));
    await chrome.storage.local.set({ escalations: [...picked, ...live.slice(ESCALATION_BATCH)] });
    return picked;
  });
  if (!batch.length) return;
  const spent = (q) => batchFps.has(q.fp) && (q.tries || 0) >= 3;
  const batchFps = new Set(batch.map((b) => b.fp));
  try {
    const items = await runEscalation(batch, settings.claudeKey);
    // F2: only accept items for fps we actually sent — Claude can't invent results for others.
    const accepted = items.filter((item) => batchFps.has(item.fp));

    const now = Date.now();
    const cacheWrites = {};
    const newFlags = [];
    const delta = { claudeFixes: 0 };

    const jevOf = new Map(batch.map((b) => [b.fp, b.decision]));
    const events = [];
    for (const item of accepted) {
      events.push({ t: now, k: 'c', fp: item.fp, jevSp: jevOf.get(item.fp)?.isSponsored, jevPr: jevOf.get(item.fp)?.promo, cl: item.is_sponsored ? 1 : 0 });
      const decision = {
        isSponsored: item.is_sponsored ? 1 : 0,
        format: item.format,
        formatConfidence: 1,
        source: 'claude',
      };
      cacheWrites[`d:${item.fp}`] = { d: decision, t: now };
      delta.claudeFixes++;
      if (item.new_unit) newFlags.push({ t: now, fp: item.fp, note: item.note });
    }

    if (Object.keys(cacheWrites).length) await chrome.storage.local.set(cacheWrites);
    if (newFlags.length) await pushFlags(newFlags);
    if (delta.claudeFixes) await applyStatsDelta(delta);
    logEvents(events);

    // Remove only the fps Claude actually returned, with a fresh read: items pushed to the queue during the call must
    // survive. A post that was sent and left out of the reply keeps its strike.
    const done = new Set(accepted.map((item) => item.fp));
    await requeue((q) => (done.has(q.fp) || spent(q) ? null : q));
  } catch (e) {
    const m = String(e?.message || '');
    // The status comes only from our own "request failed: NNN": a JSON parse error carries digits too ("position 123").
    const code = m.match(/request failed: (\d{3})$/)?.[1] || (e?.name === 'TimeoutError' || /time(d )?out/i.test(m) ? 'timeout' : /refus/i.test(m) ? 'refus' : 'other');
    logEvents([{ t: Date.now(), k: 'e', src: 'claude', code }]);
    markKeyFailed('claude', e);
    // HTTP errors heal on their own and aren't billed: the strike is taken back and the batch waits for the next alarm.
    if (/^\d{3}$/.test(code)) await requeue((q) => (batchFps.has(q.fp) ? { ...q, tries: Math.max(0, (q.tries || 1) - 1) } : q));
    else await requeue((q) => (spent(q) ? null : q));
  }
}

// One read-modify-write over the Claude queue: fn returns the item to keep (possibly changed) or null to drop it.
function requeue(fn) {
  return serial(async () => {
    const { escalations = [] } = await chrome.storage.local.get('escalations');
    await chrome.storage.local.set({ escalations: escalations.map(fn).filter(Boolean) });
  });
}
