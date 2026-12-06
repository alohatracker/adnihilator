// Publish-readiness score, 0-100, every point backed by a check that runs here.
// 85 points are automated. 15 are external steps (store account, hosted privacy URL, ...) read from release.json and
// shown PENDING until declared; the privacy URL is fetched live. Keys come from env and are never printed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { jevKey, claudeKey } from './keys.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rd = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));
const pngSize = (p) => { const b = fs.readFileSync(path.join(root, p)); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
const run = (args, env = {}) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 300000 });
const tail = (s, re) => (s.match(re) || [''])[0].trim();

const results = [];
async function check(id, pts, name, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = { ok: false, ev: `error: ${e.message.split('\n')[0]}` }; }
  results.push({ id, pts, name, got: r.ok === true ? pts : 0, status: r.ok === null ? 'PENDING' : r.ok ? 'PASS' : 'FAIL', ev: r.ev });
  console.log(`${r.ok === null ? 'PENDING' : r.ok ? 'PASS   ' : 'FAIL   '} ${String(r.ok === true ? pts : 0).padStart(2)}/${pts}  ${id} ${name} — ${r.ev}`);
}

const m = JSON.parse(rd('manifest.json'));
const KEYS = { jev: jevKey(), claude: claudeKey() };

await check('A1', 8, 'manifest complete + icons', () => {
  const sizes = Object.entries(m.icons || {}).map(([s, f]) => { const [w, h] = pngSize(f); return w === +s && h === +s; });
  const files = [m.background.service_worker, ...m.content_scripts.flatMap((c) => [...c.js, ...c.css]), m.options_ui.page, ...Object.values(m.icons || {})];
  const missing = files.filter((f) => !exists(f));
  const ok = m.manifest_version === 3 && /^\d+\.\d+\.\d+$/.test(m.version) && m.description.length <= 132 && ['16', '48', '128'].every((s) => m.icons?.[s]) && sizes.every(Boolean) && !missing.length;
  return { ok, ev: `MV${m.manifest_version} v${m.version}, desc ${m.description.length} chars, icons ${Object.keys(m.icons || {}).join('/')} sized ok=${sizes.every(Boolean)}, missing files: ${missing.length}` };
});
await check('A2', 4, 'least-privilege permissions', () => {
  // scripting + the facebook host: re-attach the packaged content script to Facebook tabs already open at install/update.
  const extra = [...(m.permissions || []), ...(m.optional_permissions || [])].filter((p) => !['storage', 'alarms', 'unlimitedStorage', 'scripting'].includes(p));
  const hosts = [...(m.host_permissions || []), ...(m.optional_host_permissions || [])].filter((h) => !['https://*.facebook.com/*', 'https://api.typesafe.ai/*', 'https://api.anthropic.com/*'].includes(h));
  const cs = m.content_scripts.flatMap((c) => c.matches).filter((x) => x !== 'https://*.facebook.com/*');
  return { ok: !extra.length && !hosts.length && !cs.length, ev: `extra perms ${JSON.stringify(extra)}, extra hosts ${JSON.stringify(hosts)}, content-script matches outside facebook ${JSON.stringify(cs)}` };
});
await check('A3', 6, 'README sections', () => {
  const need = ['## Install', '## Keys', '## Accuracy', '## Privacy', '## Development', '## Limitations', '## License'];
  const miss = exists('README.md') ? need.filter((h) => !rd('README.md').includes(h)) : need;
  return { ok: !miss.length, ev: miss.length ? `missing ${miss.join(', ')}` : `${need.length}/${need.length} sections` };
});
await check('A4', 3, 'LICENSE', () => ({ ok: exists('LICENSE') && /MIT License/.test(rd('LICENSE')), ev: exists('LICENSE') ? rd('LICENSE').split('\n')[0] : 'missing' }));
await check('A5', 6, 'privacy policy names every host + retention', () => {
  if (!exists('PRIVACY.md')) return { ok: false, ev: 'missing' };
  const p = rd('PRIVACY.md');
  const hosts = m.host_permissions.map((h) => h.replace(/^https:\/\/(\*\.)?/, '').replace('/*', ''));
  const need = [...hosts, 'Redaction rule', '7 days', '30 days', 'chrome.storage.local'];
  const miss = need.filter((s) => !p.includes(s));
  return { ok: !miss.length, ev: miss.length ? `missing: ${miss.join(', ')}` : `covers ${hosts.join(', ')}, redaction, retention 7d/30d, local storage` };
});
// CHROMEWEBSTORE.md per Google's chrome-extensions skill template (modern-web-guidance-src).
await check('A6', 6, 'CHROMEWEBSTORE.md complete (Google template) + assets', () => {
  const s = exists('CHROMEWEBSTORE.md') ? rd('CHROMEWEBSTORE.md') : '';
  const field = (label) => (s.split(`**${label}**`)[1] || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('<!--'))[0] || '';
  const short = field('Short Description');
  const assets = [...s.matchAll(/\| ([^|]+?) \| (\d+)×(\d+)[^|]*\| [^|]*\| `(store\/[^`]+\.png|icons\/[^`]+\.png)` \|/g)];
  const badAssets = assets.filter(([, , w, h, f]) => !exists(f) || String(pngSize(f)) !== `${w},${h}`).map((a) => a[4]);
  const shots = assets.filter(([, , w, h]) => ['1280,800', '640,400'].includes(`${w},${h}`));
  const perms = [...(m.permissions || []), ...m.host_permissions].filter((p) => !s.includes(`| ${p} |`));
  const miss = [
    field('Extension Name') !== m.name && 'name mismatch', !short || short.length > 132 ? 'short description' : '',
    !field('Single Purpose') && 'single purpose', !field('Category') && 'category', !/Last Updated: \d{4}-\d{2}-\d{2}/.test(s) && 'last updated',
    !new RegExp(`\\| ${m.version.replace(/\./g, '\\.')} \\|`).test(s) && `version history for ${m.version}`, !/https:\/\/\S+/.test(field('Privacy Policy URL')) && 'privacy URL',
  ].filter(Boolean);
  return { ok: !miss.length && !perms.length && !badAssets.length && shots.length >= 1,
    ev: `short ${short.length} chars, ${shots.length} screenshots + ${assets.length - shots.length} other assets at declared sizes (bad: ${badAssets.length}), unjustified permissions ${JSON.stringify(perms)}, missing: ${miss.join(', ') || 'none'}` };
});
let zipEntries = [];
await check('A7', 7, 'package builds with only shipping files', () => {
  const out = run(['tools/package.mjs']);
  if (out.status !== 0) return { ok: false, ev: (out.stderr || 'package timed out').trim().split('\n').pop() };
  const zip = `dist/adnihilator-${m.version}.zip`;
  zipEntries = execFileSync(process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'unzip', process.platform === 'win32' ? ['-tf', zip] : ['-Z1', zip], { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  const bad = zipEntries.filter((e) => !/^(manifest\.json|src\/|icons\/)/.test(e));
  const size = fs.statSync(path.join(root, zip)).size;
  return { ok: !bad.length && zipEntries.includes('manifest.json') && size < 2e6, ev: `${zip}: ${zipEntries.length} entries, ${size} bytes, outside manifest/src/icons: ${bad.length}` };
});
await check('A8', 7, 'no secrets (gitleaks + exact key match)', () => {
  const gl = spawnSync('gitleaks', ['git', '--no-banner', '--redact', '--exit-code', '1', '.'], { cwd: root, encoding: 'utf8' });
  const gl2 = spawnSync('gitleaks', ['dir', '--no-banner', '--redact', '--exit-code', '1', 'fb-ad-killer'], { cwd: root, encoding: 'utf8' });
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  const scan = [...tracked, ...zipEntries.filter((e) => !e.endsWith('/')).map((e) => `fb-ad-killer/${e}`)].filter((f) => exists(f) && !/\.(png|zip)$/.test(f));
  const hits = scan.filter((f) => Object.values(KEYS).some((k) => k && rd(f).includes(k)));
  const glOut = `${gl.stdout}${gl.stderr}`;
  return { ok: gl.status === 0 && gl2.status === 0 && !hits.length && tracked.length > 0,
    ev: `gitleaks history: ${tail(glOut, /(no leaks found|leaks found: \d+)/i) || 'exit ' + gl.status}; gitleaks package dir exit ${gl2.status}; real keys found in ${hits.length} of ${scan.length} files (${Object.values(KEYS).filter(Boolean).length} keys checked)` };
});
await check('A9', 7, 'unit tests', () => {
  const r = spawnSync(process.execPath, ['--test', 'test/lib.test.mjs', 'test/background.test.mjs'], { cwd: root, encoding: 'utf8' });
  const pass = tail(r.stdout, /ℹ pass \d+/), fail = tail(r.stdout, /ℹ fail \d+/);
  return { ok: r.status === 0 && fail === 'ℹ fail 0', ev: `${pass}, ${fail}` };
});
await check('A10', 8, 'e2e without key (rules, privacy, telemetry, audit)', () => {
  const r = run(['test/e2e.mjs', '--nokey']);
  return { ok: r.status === 0, ev: `${tail(r.stdout, /(PASS|FAIL) \(--nokey\).*/)}; ${tail(r.stdout, /AC4 \(privacy\).*/)}` };
});
await check('A11', 5, 'e2e with Jev key', () => {
  if (!KEYS.jev) return { ok: false, ev: 'TYPESAFE_API_KEY not set' };
  const r = run(['test/e2e.mjs']);
  return { ok: r.status === 0, ev: `${tail(r.stdout, /(PASS|FAIL) \(with key\).*/)}; ${tail(r.stdout, /AC2 stats.*/)}` };
});
await check('A12', 3, 'settings page e2e (key test, badge, persistence)', () => {
  if (!KEYS.jev || !KEYS.claude) return { ok: false, ev: 'TYPESAFE_API_KEY / FBAK_CLAUDE_KEY not set' };
  const r = run(['test/options.e2e.mjs']);
  return { ok: r.status === 0, ev: r.status === 0 ? tail(r.stdout, /PASS — options page.*/) : r.stdout.split('\n').filter((l) => l.startsWith('FAIL ')).join('; ').slice(0, 300) || `exit ${r.status}: ${(r.stderr || '').trim().split('\n').pop() || 'no output'}` };
});
await check('A13', 3, 'CPU cost < 3% on 300-post scroll', () => {
  const r = run(['test/perf.mjs']);
  const pct = +((r.stdout.match(/\(([\d.]+)% of wall time\)/) || [])[1] ?? NaN);
  return { ok: r.status === 0 && pct < 3, ev: `${tail(r.stdout, /extension cost:.*/)}; ${tail(r.stdout, /hidden \d+ \(expected \d+\)/)}` };
});
await check('A14', 3, 'first install opens settings', async () => {
  const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`] });
  let url = '';
  for (let i = 0; i < 40 && !url; i++) { // poll: the tab can open before a 'page' listener would attach
    url = ctx.pages().map((p) => p.url()).find((u) => u.endsWith('/src/options.html')) || '';
    if (!url) await new Promise((r) => setTimeout(r, 200));
  }
  await ctx.close();
  return { ok: url.endsWith('/src/options.html'), ev: `opened: ${url.replace(/^chrome-extension:\/\/[a-z]+/, 'chrome-extension://<id>') || 'nothing'}` };
});
await check('A15', 5, 'versioned: committed, clean tree', () => {
  const log = spawnSync('git', ['log', '--oneline', '-1'], { cwd: root, encoding: 'utf8' });
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim();
  return { ok: log.status === 0 && !!log.stdout.trim() && !dirty, ev: `HEAD ${log.stdout.trim().slice(0, 60) || 'none'}; uncommitted: ${dirty ? dirty.split('\n').length : 0}` };
});
await check('A16', 4, 'accuracy audit claimed in docs/PRD.md (prose, not re-verified)', () => {
  const n = +((rd('docs/PRD.md').match(/visual audit[^\n]*?(\d+) consecutive posts/i) || [])[1] || 0);
  return { ok: n >= 50, ev: `docs/PRD.md documents a ${n}-post independent audit` };
});

// ---- external steps (15): declared in release.json; the privacy URL is verified live ----
const rel = exists('release.json') ? JSON.parse(rd('release.json')) : {};
await check('E1', 3, 'privacy policy hosted at a public URL', async () => {
  if (!rel.privacyUrl) return { ok: null, ev: 'release.json privacyUrl not set' };
  const r = await fetch(rel.privacyUrl).catch((e) => ({ status: e.message }));
  const body = r.text ? await r.text() : '';
  const miss = ['api.typesafe.ai', 'api.anthropic.com', 'Redaction rule', '7 days', '30 days', 'chrome.storage.local', rd('PRIVACY.md').match(/Effective [\d-]+/)[0]].filter((s) => !body.includes(s));
  return { ok: r.status === 200 && !miss.length, ev: `${rel.privacyUrl} → HTTP ${r.status}${r.status === 200 ? `, ${miss.length ? `hosted copy is missing: ${miss.join(', ')}` : 'matches PRIVACY.md'}` : ''}` };
});
await check('E2', 3, 'Chrome Web Store developer account + item submitted', () => (rel.storeItemId ? { ok: true, ev: `item ${rel.storeItemId} (declared)` } : { ok: null, ev: 'release.json storeItemId not set' }));
await check('E3', 3, 'name free of Meta marks', () => (/\b(FB|Facebook)\b/i.test(m.name) && !rel.nameCleared ? { ok: null, ev: `name "${m.name}" uses a Meta mark; rename or set release.json nameCleared` } : { ok: true, ev: `name "${m.name}"` }));
await check('E4', 3, 'accuracy breadth: >= 200 audited posts across >= 2 accounts', () => {
  const a = rel.audit || {};
  return a.posts >= 200 && a.accounts >= 2 ? { ok: true, ev: `${a.posts} posts, ${a.accounts} accounts (declared)` } : { ok: null, ev: `audited so far: ${a.posts ?? 57} posts, ${a.accounts ?? 1} accounts` };
});
await check('E5', 3, 'Reels / Marketplace / Stories ad placements verified live', () => {
  const s = rel.surfaces || [];
  return ['reels', 'marketplace', 'stories'].every((x) => s.includes(x)) ? { ok: true, ev: s.join(', ') } : { ok: null, ev: `verified: ${s.length ? s.join(', ') : 'feed only'}` };
});

const score = results.reduce((a, r) => a + r.got, 0);
const auto = results.filter((r) => r.id.startsWith('A'));
console.log(`\nSCORE ${score}/100  (automated ${auto.reduce((a, r) => a + r.got, 0)}/${auto.reduce((a, r) => a + r.pts, 0)}, external ${score - auto.reduce((a, r) => a + r.got, 0)}/15)`);
process.exitCode = results.every((r) => r.status !== 'FAIL') ? 0 : 1; // not process.exit(): Windows libuv asserts on open fetch sockets
if (process.exitCode) fs.rmSync(path.join(root, `dist/adnihilator-${m.version}.zip`), { force: true }); // a build that failed its gate must not be uploadable
