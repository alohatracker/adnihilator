import { DEFAULT_SETTINGS, testKey } from './lib.js';

const form = document.getElementById('settingsForm');
const formatsGrid = document.getElementById('formatsGrid');
const saveStatus = document.getElementById('saveStatus');
const clearStatus = document.getElementById('clearStatus');

const formatKeys = Object.keys(DEFAULT_SETTINGS.formats);

// Build one checkbox per format, id = `format_<key>`.
for (const key of formatKeys) {
  const row = document.createElement('div');
  row.className = 'checkbox-row';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = `format_${key}`;
  input.name = `format_${key}`;
  const label = document.createElement('label');
  label.setAttribute('for', input.id);
  label.textContent = key[0].toUpperCase() + key.slice(1).replace(/_/g, ' '); // feed_photo -> Feed photo
  row.append(label, input);
  formatsGrid.append(row);
}

function linesToArray(text) {
  return text.split('\n').map((s) => s.trim()).filter(Boolean);
}

function populateForm(settings) {
  form.jevKey.value = settings.jevKey;
  form.claudeKey.value = settings.claudeKey;
  form.threshold.value = settings.threshold;
  form.hideSponsored.checked = settings.hideSponsored;
  form.hideSuggested.checked = settings.hideSuggested;
  form.collapse.checked = settings.collapse;
  form.promoBackstop.checked = settings.promoBackstop !== false;
  form.audit.checked = settings.audit === true;
  form.newestFirst.checked = settings.newestFirst !== false;
  for (const key of formatKeys) {
    document.getElementById(`format_${key}`).checked = settings.formats[key] !== false;
  }
  form.allow.value = settings.allow.join('\n');
  form.block.value = settings.block.join('\n');
}

function readForm() {
  const formats = {};
  for (const key of formatKeys) {
    formats[key] = document.getElementById(`format_${key}`).checked;
  }
  return {
    jevKey: form.jevKey.value,
    claudeKey: form.claudeKey.value,
    threshold: Number(form.threshold.value),
    hideSponsored: form.hideSponsored.checked,
    hideSuggested: form.hideSuggested.checked,
    collapse: form.collapse.checked,
    promoBackstop: form.promoBackstop.checked,
    audit: form.audit.checked,
    newestFirst: form.newestFirst.checked,
    formats,
    allow: linesToArray(form.allow.value),
    block: linesToArray(form.block.value),
  };
}

function renderStats(stats) {
  const s = { seen: 0, hidden: 0, cacheHits: 0, jevCalls: 0, jevErrors: 0, escalated: 0, claudeFixes: 0, ...(stats || {}) };
  document.getElementById('statSeen').textContent = s.seen;
  document.getElementById('statHidden').textContent = s.hidden;
  document.getElementById('statCacheHits').textContent = s.cacheHits;
  document.getElementById('statJevCalls').textContent = s.jevCalls;
  document.getElementById('statJevErrors').textContent = s.jevErrors;
  document.getElementById('statEscalated').textContent = s.escalated;
  document.getElementById('statClaudeFixes').textContent = s.claudeFixes;
}

function renderFlags(flags) {
  const list = document.getElementById('flagsList');
  list.innerHTML = '';
  for (const flag of (flags || []).slice().reverse()) {
    const li = document.createElement('li');
    const when = new Date(flag.t).toLocaleString();
    li.textContent = `${when} — ${flag.fp}: ${flag.note}`;
    list.append(li);
  }
}

// Key status: green = connected, red = failing, amber = testing, grey = not tested / no key.
function renderKeyStatus(kind, st) {
  const el = document.getElementById(`${kind}Status`);
  el.dataset.state = !st ? 'none' : st.testing ? 'testing' : st.ok === true ? 'ok' : st.ok === false ? 'fail' : 'none';
  const when = st?.t && !st.testing ? ` (${new Date(st.t).toLocaleTimeString()})` : '';
  el.querySelector('.msg').textContent = st ? (st.testing ? 'Testing…' : st.msg + when) : 'Not tested';
}

const testRun = { jev: 0, claude: 0 };
async function runTest(kind) {
  renderKeyStatus(kind, { testing: true });
  const run = ++testRun[kind];
  const key = form[`${kind}Key`].value.trim();
  const st = await testKey(kind, key);
  // The key was edited, removed or re-tested while this call was in flight: its result describes a key that is no
  // longer wanted, and saving it would bring a removed key back.
  if (run !== testRun[kind]) return st;
  if (form[`${kind}Key`].value.trim() !== key) { renderKeyStatus(kind, null); return st; }
  renderKeyStatus(kind, st);
  // Stored so the toolbar badge (background.js) can flag a failing key.
  const { keyStatus = {}, settings } = await chrome.storage.local.get(['keyStatus', 'settings']);
  // A key that passes Test is saved with it: the status must describe the key the extension uses, not an unsaved one.
  const save = st.ok ? { settings: { ...DEFAULT_SETTINGS, ...(settings || {}), [`${kind}Key`]: key } } : {};
  await chrome.storage.local.set({ keyStatus: { ...keyStatus, [kind]: st }, ...save });
  return st;
}

for (const b of document.querySelectorAll('[data-test]')) b.addEventListener('click', () => runTest(b.dataset.test));

async function load() {
  const { settings, stats, flags, debug, keyStatus } = await chrome.storage.local.get(['settings', 'stats', 'flags', 'debug', 'keyStatus']);
  populateForm({ ...DEFAULT_SETTINGS, ...(settings || {}) });
  form.debug.checked = debug === true; // top-level key, read by content.js (not part of settings)
  renderStats(stats);
  renderFlags(flags);
  renderKeyStatus('jev', keyStatus?.jev);
  renderKeyStatus('claude', keyStatus?.claude);
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const t = Number(form.threshold.value);
  if (form.threshold.value.trim() === '' || !Number.isFinite(t) || t < 0 || t > 1) {
    saveStatus.textContent = 'Threshold must be between 0 and 1';
    return;
  }
  const settings = readForm();
  settings.jevKey = settings.jevKey.trim();
  settings.claudeKey = settings.claudeKey.trim();
  const { settings: prev = {}, keyStatus = {} } = await chrome.storage.local.get(['settings', 'keyStatus']);
  await chrome.storage.local.set({ settings, debug: form.debug.checked });
  // A key is tested when it changed or its last test did not pass: ticking a checkbox must not cost a Claude call.
  const kinds = ['jev', 'claude'].filter((k) => settings[`${k}Key`] !== (prev[`${k}Key`] || '') || (settings[`${k}Key`] && keyStatus[k]?.ok !== true));
  if (kinds.length) saveStatus.textContent = 'Saved. Testing keys…';
  const res = await Promise.all(kinds.map(runTest));
  const failed = kinds.filter((k, i) => res[i].ok === false).map((k) => (k === 'jev' ? 'Jev' : 'Claude'));
  saveStatus.textContent = failed.length ? `Saved, but ${failed.join(' and ')} key failed.` : 'Saved.';
  saveStatus.style.color = failed.length ? '#c62828' : 'green';
});

document.getElementById('clearCacheBtn').addEventListener('click', async () => {
  const resp = await chrome.runtime.sendMessage({ type: 'clearCache' });
  clearStatus.textContent = resp?.ok ? 'Cache cleared.' : 'Failed.';
  setTimeout(() => { clearStatus.textContent = ''; }, 2000);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.stats) renderStats(changes.stats.newValue);
  if (changes.flags) renderFlags(changes.flags.newValue);
});

load();
