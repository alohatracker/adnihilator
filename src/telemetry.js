import { summarize, alerts } from './lib.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const pc = (x) => (x == null ? '–' : `${(100 * x).toFixed(1)}%`);
const range = (w) => (w.n ? `${pc(w.p)}` : '–');
const ci = (w) => (w.n ? `95%: ${pc(w.lo)} – ${pc(w.hi)} (n=${w.n})` : 'no data yet');

async function events() {
  const all = await chrome.storage.local.get(null);
  return Object.keys(all).filter((k) => k.startsWith('tl:')).sort().flatMap((k) => all[k]);
}

function tile(label, value, note = '') {
  return el('div', { className: 'tile' }, el('b', { textContent: value }), el('span', { textContent: label }), note ? el('div', { className: 'ci', textContent: note }) : '');
}

async function render() {
  // Events logged before the nf tag existed can't be attributed to a view: they only count under "Both views".
  const v = $('view').value;
  const ev = (await events()).filter((e) => v === 'all' || (typeof e.nf === 'boolean' && e.nf === (v === 'newest')));
  const s = summarize(ev, Date.now() - Number($('win').value));

  const al = alerts(s);
  $('alerts').replaceChildren(...(al.length ? al.map((a) => el('div', { className: `alert ${a.level}`, textContent: a.msg }))
    : [el('div', { className: 'alert ok', textContent: s.posts ? 'No drift or miss alarms in this window.' : 'No posts logged in this window yet. Browse Facebook with the extension on.' })]));

  const h = s.human;
  $('truth').replaceChildren(h.n
    ? el('table', {},
      el('thead', {}, el('tr', {}, el('th', { textContent: '' }), el('th', { textContent: 'Marked right' }), el('th', { textContent: 'Marked wrong' }))),
      el('tbody', {},
        el('tr', {}, el('th', { textContent: 'Hidden' }), el('td', { className: 'n', textContent: h.tp }), el('td', { className: 'n', textContent: h.fp })),
        el('tr', {}, el('th', { textContent: 'Shown' }), el('td', { className: 'n', textContent: h.tn }), el('td', { className: 'n', textContent: h.fn })),
        el('tr', {}, el('th', { textContent: 'Precision (hidden posts that were ads)' }), el('td', { colSpan: 2, textContent: `${range(h.precision)}  ` }, el('span', { className: 'ci', textContent: ci(h.precision) }))),
        el('tr', {}, el('th', { textContent: 'Recall (ads that got hidden)' }), el('td', { colSpan: 2, textContent: `${range(h.recall)}  ` }, el('span', { className: 'ci', textContent: ci(h.recall) }))),
        el('tr', {}, el('th', { textContent: 'Wrongly hidden (of real posts)' }), el('td', { colSpan: 2, textContent: `${range(h.fpr)}  ` }, el('span', { className: 'ci', textContent: ci(h.fpr) })))))
    : el('p', { className: 'hint', textContent: 'No verdicts yet. Turn on Audit mode in settings, reload Facebook, and press Right/Wrong on the badge above each post. This is the only independent truth: every other number here is the extension grading itself.' }));

  const j = s.jev;
  $('tiles').replaceChildren(
    tile('posts seen', s.posts),
    tile('hidden', s.hidden, s.posts ? `${pc(s.hidden / s.posts)} of posts` : ''),
    tile('"Ad" labels read', s.labelled, s.posts ? `ad load ${pc(s.labelled / s.posts)}` : ''),
    tile('hidden with no label (promo backstop)', s.backstop),
    tile('leaks: shown, then hidden', s.leaks.n, s.leaks.n ? `${s.leaks.seen} reached the screen · median ${((s.leaks.medianMs || 0) / 1000).toFixed(1)}s` : ''),
    tile('suspects: label on a shown post', s.suspects, 'independent full-label scan'),
    tile('story ads skipped', s.stories),
    tile('Claude second opinions', s.claude.n, s.claude.n ? `${s.claude.overrides} disagreed with Jev` : 'needs the Claude key'),
    tile('Jev latency p50 / p95', j.calls ? `${j.p50} / ${j.p95} ms` : '–', `${j.calls} calls`),
    tile('Jev error rate', range(j.errRate), ci(j.errRate)),
    tile('decision sources', Object.entries(s.sources).map(([k, v]) => `${k} ${v}`).join(' · ') || '–'),
  );

  const hl = s.health;
  $('health').replaceChildren(hl.beats
    ? el('table', {}, el('tbody', {},
      el('tr', {}, el('th', { textContent: 'Posts on page picked up' }), el('td', { textContent: `${hl.tagged} / ${hl.posts} (${pc(hl.tagged / hl.posts)})` })),
      el('tr', {}, el('th', { textContent: 'Posts with a readable header (name line, "Ad"/time)' }), el('td', { textContent: hl.sent ? `${hl.sent - hl.noLabel} / ${hl.sent} (${pc((hl.sent - hl.noLabel) / hl.sent)})` : '–' })),
      el('tr', {}, el('th', { textContent: 'Heartbeats' }), el('td', { textContent: `${hl.beats} (one a minute while Facebook is visible)` }))))
    : el('p', { className: 'hint', textContent: 'No heartbeats yet (sent once a minute while a Facebook tab is visible).' }));

  $('hourly').replaceChildren(...s.hourly.slice(0, 48).map((r) => el('tr', {},
    el('td', { textContent: new Date(r.h).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit' }) }),
    el('td', { className: 'n', textContent: r.posts }), el('td', { className: 'n', textContent: r.hidden }),
    el('td', { className: 'n', textContent: r.labelled }), el('td', { className: 'n', textContent: r.posts ? pc(r.labelled / r.posts) : '–' }))));
}

$('win').addEventListener('change', render);
$('view').addEventListener('change', render);
$('export').addEventListener('click', async () => {
  const blob = new Blob([JSON.stringify(await events())], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `fbak-telemetry-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('clear').addEventListener('click', async () => {
  if (!confirm('Delete the whole telemetry log? Accuracy measurements start over.')) return;
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('tl:')));
  $('status').textContent = 'Log cleared.';
  render();
});
let t = 0;
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && Object.keys(c).some((k) => k.startsWith('tl:'))) { clearTimeout(t); t = setTimeout(render, 1000); }
});
render();
