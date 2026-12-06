// Perf: main-thread cost of the content script on a long FB-shaped session. Streams 300 posts in the real 2026 shape
// (aria-posinset, decoy blockquotes, late aria-labelledby attributes, closed-shadow subtitles) with constant attribute
// churn, and compares CDP ScriptDuration/TaskDuration with vs. without the extension. No API key: heuristic mode.
import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSTS = 300, SECONDS = 25;
const html = `<!doctype html><html><body><div role="main"><h3>Feed posts</h3><div></div><div id="c"></div></div><div id="labels" hidden></div>
<script>
let n = 0;
const post = (i) => {
  const ad = i % 7 === 0, d = document.createElement('div');
  d.innerHTML = '<div><div aria-posinset="' + i + '">' + '<div aria-hidden="true" style="position:absolute;opacity:0"><blockquote><span>Facebook</span></blockquote></div>'.repeat(20) +
    '<div data-ad-rendering-role="profile_name"><h4><a href="/p' + i + '"><span>Page ' + i + '</span></a></h4></div><div class="sub"><span class="lb"><span></span></span><span class="sh"></span></div>' +
    '<div data-ad-rendering-role="story_message"><div dir="auto">' + 'Post body text '.repeat(12) + '</div></div><img width="500" height="300">' +
    '<div role="button"><span class="cta"></span></div><div data-ad-rendering-role="like_button" role="button"></div></div></div>';
  document.getElementById('c').append(d);
  const p = d.querySelector('[aria-posinset]');
  p.querySelector('.sh').attachShadow({ mode: 'closed' }).textContent = ad ? 'Ad' : (i % 20) + ' hours ago';
  setTimeout(() => { const id = '_r_' + i + '_'; document.getElementById('labels').insertAdjacentHTML('beforeend', '<span id="' + id + '">' + (ad ? 'Ad' : '3h') + '</span>'); p.querySelector('.lb').setAttribute('aria-labelledby', id); }, 1500);
};
const add = setInterval(() => { for (let k = 0; k < 4 && n < ${POSTS}; k++) post(++n); if (n >= ${POSTS}) clearInterval(add); }, 250);
setInterval(() => { const ps = document.querySelectorAll('[aria-posinset]'); for (let k = 0; k < 10; k++) { const p = ps[Math.floor(Math.random() * ps.length)]; if (p) p.querySelector('[data-ad-rendering-role=like_button]').setAttribute('aria-label', 'Like ' + Math.random()); } }, 100);
</script></body></html>`;

async function run(withExt) {
  const args = withExt ? [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] : [];
  const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args });
  if (withExt) {
    const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
    await sw.evaluate(() => chrome.storage.local.set({ settings: { jevKey: '' }, debug: false }));
  }
  await ctx.route('https://www.facebook.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: html }));
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  await page.goto('https://www.facebook.com/');
  await page.waitForTimeout(SECONDS * 1000);
  const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
  const counts = await page.evaluate(() => ({ posts: document.querySelectorAll('[aria-posinset]').length, tagged: document.querySelectorAll('[data-fbak-id]').length, hidden: document.querySelectorAll('[data-fbak-action=hide]').length, heapMB: Math.round(performance.memory.usedJSHeapSize / 1e6) }));
  await ctx.close();
  return { script: m.ScriptDuration, task: m.TaskDuration, ...counts };
}

const base = await run(false), withExt = await run(true);
const fmt = (s) => `${(s * 1000).toFixed(0)} ms`;
console.log(`posts streamed: ${withExt.posts} over ${SECONDS}s; tagged ${withExt.tagged}, hidden ${withExt.hidden} (expected ${Math.floor(POSTS / 7)})`);
console.log(`ScriptDuration  without: ${fmt(base.script)}  with: ${fmt(withExt.script)}  extension cost: ${fmt(withExt.script - base.script)} (${((withExt.script - base.script) / SECONDS * 100).toFixed(1)}% of wall time)`);
console.log(`TaskDuration    without: ${fmt(base.task)}  with: ${fmt(withExt.task)}`);
console.log(`page heap: ${base.heapMB} MB without, ${withExt.heapMB} MB with`);
