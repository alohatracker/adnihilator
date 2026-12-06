// Adnihilator — content script (classic script, not a module: MV3 content scripts can't be ESM).
// DOM discovery, feature extraction, batching to the background, applying actions. See docs/PRD.md.
(() => {
  'use strict';

  const BATCH = 20;
  const UNIT_SEL = '[role="feed"] > :not([data-fbak-id]), [role="article"]:not([data-fbak-id]), [data-pagelet^="FeedUnit"]:not([data-fbak-id]), [aria-posinset]:not([data-fbak-id])';
  const HEADING_SEL = 'h2, h3, h4, [role="heading"]';
  const AUTHOR_SEL = '[data-ad-rendering-role="profile_name"], h2, h3, h4';
  const MESSAGE_SEL = '[data-ad-rendering-role="story_message"], [data-ad-preview="message"], [data-ad-comet-preview="message"]';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'LINK', 'META', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  // Meta's ad call-to-action button labels. Whitelist, so organic "Like/Follow/Join" never count as CTA
  // (a CTA unlocks bodyText under the privacy rule).
  const CTA_RE = /^(shop now|buy now|order now|start order|learn more|sign up|subscribe|install now|install|use app|get app|download|play game|book now|contact us|send message|send whatsapp message|call now|get directions|get offer|view offer|get quote|apply now|get started|donate now|listen now|watch more|see menu|request time|buy tickets|get tickets|get showtimes|open link|visit website|see more deals)$/i;
  const FB_HOST_RE = /(^|\.)(facebook\.com|fb\.com|fb\.me|fbcdn\.net|fbsbx\.com)$/i;
  const ZW = /[​-‏⁠﻿]/g;
  // Avatar presence a11y text that real FB puts in the header box — not a label.
  const NOISE_RE = /^(online status indicator|active( now)?|active \d+\s*[mhd] ago)$/i;
  const PAID_RE = /paid partnership|colaboración pagada|bezahlte partnerschaft|partenariat rémunéré|partnership retribuita/i;
  const PAID_EXACT = new RegExp(`^(?:${PAID_RE.source})$`, 'i');

  // Not page localStorage: Facebook's own scripts could flip that.
  let debug = false;

  const prefix = Math.random().toString(36).slice(2, 7) + '-';
  let seq = 0;
  let timer = 0;
  let dead = false;
  let observer = null;
  const inflight = new Map(); // id -> element awaiting a result
  const dirty = new Set(); // processed units mutated since the last scan
  const sentJson = new WeakMap(); // el -> features JSON last sent
  const rechecks = new WeakMap(); // el -> [firstSentMs, lastCheckMs]
  const RECHECK_GAP_MS = 400;
  const RECHECK_WINDOW_MS = 10000;
  const retries = new WeakMap(); // el -> classify failures re-offered so far (cap 2)
  // Units whose aria-labelledby targets ("Ad", "2h", "Shop now") did not exist yet when read. FB inserts those spans
  // later and OUTSIDE the post, so no mutation inside the unit marks it dirty; poll them each scan instead.
  // Some references never resolve (reaction/icon refs), so the trigger is "label text changed", not "all resolved".
  const unresolved = new Set();
  const labelSigs = new WeakMap(); // el -> label texts at last extract
  const labelResends = new WeakMap(); // el -> re-sends caused by label changes (cap: ticking "1m"/"2m" timestamps)
  const MAX_LABEL_RESENDS = 5;

  // Telemetry (no post text): leaks, suspects, human verdicts, heartbeats → background event log.
  let audit = false; // settings.audit: badge every post with right/wrong buttons instead of hiding
  let tick = 0;
  const fps = new WeakMap(); // el -> fingerprint of its latest decision
  const shownAt = new WeakMap(); // el -> ms when first shown
  const suspected = new WeakSet();
  const badges = new WeakMap(); // el -> audit badge
  const hb = { sent: 0, noLabel: 0 };
  const tq = [];
  let flushT = 0;
  // Newest-first (Feeds > All) is a different feed than algorithmic Home: every event carries which one it came from.
  const nf = () => new URLSearchParams(location.search).get('sk') === 'h_chr';
  function emit(e) {
    tq.push({ ...e, nf: nf() });
    if (!flushT) flushT = setTimeout(() => {
      flushT = 0;
      if (!alive()) return;
      try { chrome.runtime.sendMessage({ type: 'telemetry', events: tq.splice(0) }, () => { try { void chrome.runtime.lastError; } catch { /* gone */ } }); } catch { /* invalidated */ }
    }, 2000);
  }

  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  function shutdown() {
    dead = true;
    try { observer?.disconnect(); } catch { /* already gone */ }
    clearTimeout(timer);
    clearInterval(tick);
  }

  // ---------- text helpers ----------
  const norm = (s) => (s || '').replace(ZW, '').replace(/[ \t ]+/g, ' ').trim();
  const squash = (s) => (s || '').replace(ZW, '').replace(/\s+/g, '').toLowerCase();
  const lines = (s) => (s || '').split(/\n+/).map(norm).filter(Boolean);
  const segs = (s) => s.split(/[·•]/).map(norm).filter(Boolean);
  // "Sponsored" in Meta's UI locales, squashed. ponytail: fixed list, add a locale when it shows up unlabeled.
  const SPONSORED_WORDS = ['sponsored', 'patrocinado', 'patrocinada', 'gesponsert', 'sponsorisé', 'sponsorisée', 'sponsorizzato',
    'sponsorizzata', 'gesponsord', 'sponsorowane', 'sponsrad', 'sponsoreret', 'sponset', 'sponsoroitu', 'реклама', 'спонсорирано',
    '広告', '赞助内容', '贊助', '광고', 'ممول', 'sponsorlu', 'được tài trợ', 'bersponsor', 'ditaja'].map(squash);
  // Since 2026 FB labels ads "Ad" (resolved via aria-labelledby). Short words: exact match only, never substring.
  const AD_WORDS = ['ad', 'anuncio', 'anzeige', 'publicité', 'annuncio', 'advertentie', 'reklam', 'reklama', 'annonce', 'mainos'].map(squash);
  const isSponsored = (s) => { const q = squash(s); return SPONSORED_WORDS.includes(q) || AD_WORDS.includes(q); };
  // Text FB renders only through aria-labelledby (subtitle "Ad"/"2h", CTA "Shop now"); visible innerText is blank.
  const labelOf = (n) => (n?.getAttribute('aria-labelledby') || '').split(/\s+/)
    .map((id) => (id && document.getElementById(id)?.textContent) || '').map(norm).filter(Boolean).join(' ');
  // Real FB (2026) draws the visible subtitle ("Ad", "13 hours ago") and CTA text inside CLOSED shadow roots on
  // childless spans: invisible to innerText/page scripts, readable by extensions via chrome.dom.openOrClosedShadowRoot.
  // Real FB also carries invisible 0x0 a11y labels ("Learn More" on friends' photo links): never evidence.
  const rendered = (n) => { const r = n?.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0; };
  function shadowTexts(root, keep = rendered) {
    const out = [];
    for (const s of root.querySelectorAll('span:empty')) {
      if (!keep(s)) continue;
      let sr = null;
      try { sr = chrome.dom?.openOrClosedShadowRoot(s); } catch { /* API missing */ }
      const t = sr && norm(sr.textContent);
      if (t) out.push(t);
    }
    return out;
  }
  // innerText minus aria-hidden subtrees: real posts carry dozens of absolutely-positioned "Facebook" decoy lines.
  // ponytail: drops any line that also appears inside an aria-hidden subtree (e.g. a duplicated avatar name) — harmless for parsing.
  // Comments are role=article nested in the post's article or in a list item. What a commenter writes (a line saying
  // "Paid partnership", an /ads/about link, a Page named "Subscribe") is never ad evidence for the post above it.
  const commentsOf = (el) => [...el.querySelectorAll('[role="article"]')].filter((a) => { const p = a.parentElement?.closest('[role="article"], li'); return !!p && el.contains(p); });
  const ownFilter = (el) => { const cm = commentsOf(el); return cm.length ? (n) => !cm.some((c) => c.contains(n)) : () => true; };
  function textLines(el) {
    const hidden = new Set();
    for (const h of [...el.querySelectorAll('[aria-hidden="true"]'), ...commentsOf(el)]) for (const l of lines(h.innerText)) hidden.add(l);
    return lines(el.innerText).filter((l) => !hidden.has(l));
  }
  // Obfuscated labels render letters as flex items, so innerText puts each on its own line: rejoin "S","p","o",...
  function joinLetters(ls) {
    const out = [];
    let run = false;
    for (const l of ls) {
      const single = l.length === 1 && /\p{L}/u.test(l);
      if (single && run) out[out.length - 1] += l;
      else out.push(l);
      run = single;
    }
    return out;
  }

  // ---------- discovery ----------
  function railBlocks() {
    const out = [];
    for (const rail of document.querySelectorAll('[data-pagelet="RightRail"]')) {
      const count = (el) => el.querySelectorAll(HEADING_SEL).length;
      for (const h of rail.querySelectorAll(HEADING_SEL)) {
        if (h.closest('[data-fbak-id]')) continue;
        const tc = h.textContent;
        // innerText (drops decoy letters) only for short headings: it forces layout.
        if (!isSponsored(tc) && !(tc.length < 60 && isSponsored(h.innerText))) continue;
        // Climb to the section holding this heading and its ads, stopping before the next section (Contacts, Birthdays...).
        let el = h;
        while (el.parentElement && el.parentElement !== rail && count(el.parentElement) === count(el) + (el.matches(HEADING_SEL) ? 1 : 0)) {
          el = el.parentElement;
        }
        out.push(el);
      }
    }
    return out;
  }

  function hasCandidateAncestor(el, cands) {
    for (let p = el.parentElement; p; p = p.parentElement) if (cands.has(p)) return true;
    return false;
  }

  function discover() {
    const cands = new Set(document.querySelectorAll(UNIT_SEL));
    for (const el of railBlocks()) cands.add(el);
    const units = [];
    for (const el of cands) {
      if (el.hasAttribute('data-fbak-id') || SKIP_TAGS.has(el.tagName) || el.classList.contains('fbak-placeholder') || el.classList.contains('fbak-audit')) continue;
      // Comments are role=article too: drop anything nested in a unit (processed or current) or in a list.
      if (el.parentElement?.closest('[data-fbak-id]')) continue;
      if (el.matches('[role="article"]') && el.parentElement?.closest('[role="article"], li')) continue;
      if (hasCandidateAncestor(el, cands)) continue;
      // ponytail: skeleton/lazy units have no text yet; they are picked up by a later scan once filled.
      if (el.textContent.trim().length < 10) continue;
      if (el.matches('[aria-posinset]') && !el.querySelector(AUTHOR_SEL)) continue;
      units.push(el);
    }
    return units;
  }

  // ---------- extraction (touches only the unit subtree + referenced label nodes) ----------
  function locationOf(el) {
    if (el.closest('[data-pagelet="RightRail"]')) return 'right_rail';
    const p = location.pathname;
    if (p.startsWith('/marketplace')) return 'marketplace';
    if (/^\/reels?(\/|$)/.test(p)) return 'reels';
    if (p.startsWith('/watch')) return 'watch';
    if (el.closest('[role="feed"], [data-pagelet^="FeedUnit"], [aria-posinset]')) return 'feed';
    return 'other';
  }

  function domainOf(href) {
    let u;
    try { u = new URL(href, location.href); } catch { return ''; }
    if (/^(l|lm)\.facebook\.com$/i.test(u.hostname) && u.pathname === '/l.php') {
      const target = u.searchParams.get('u');
      if (!target) return '';
      try { u = new URL(target); } catch { return ''; }
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    return h && !FB_HOST_RE.test(h) ? h : '';
  }

  function header(el, loc, allLines) {
    if (loc === 'right_rail') return { author: '', label: 'Sponsored' }; // block was found by its "Sponsored" heading
    const authorEl = el.querySelector(AUTHOR_SEL);
    if (!authorEl) return { author: '', label: '' };
    const aLines = lines(authorEl.innerText);
    const first = aLines[0] || '';
    const [author = '', ...inline] = segs(first); // "Page · Follow" -> author "Page", label gets "Follow"
    // Header box = nearest ancestor that adds lines beyond the author (the subtitle: "Sponsored · 🌐", "2h", ...).
    let hdr = authorEl;
    for (let i = 0; i < 6 && hdr.parentElement && hdr !== el; i++) {
      hdr = hdr.parentElement;
      if (lines(hdr.innerText).length > aLines.length) break;
    }
    const hLines = joinLetters(lines(hdr.innerText));
    const k = hLines.indexOf(first);
    const sub = hLines.join(' ').length <= 200 && k >= 0 ? hLines.slice(k + aLines.length, k + aLines.length + 3) : [];
    // Lines above the author ("Suggested for you", "X commented") live in a top bar outside the header box.
    const ai = allLines.indexOf(first);
    const pre = ai > 0 && ai <= 3 ? joinLetters(allLines.slice(0, ai)) : [];
    const msg = el.querySelector(MESSAGE_SEL);
    const lb = [...el.querySelectorAll('[aria-labelledby]')]
      .filter((n) => rendered(n) && (!msg || n.compareDocumentPosition(msg) & Node.DOCUMENT_POSITION_FOLLOWING))
      .slice(0, 2).map(labelOf).filter(Boolean);
    const shadow = shadowTexts(el).filter((t, i, a) => a.indexOf(t) === i);
    const beforeMsg = msg ? shadow.slice(0, 3) : shadow.slice(0, 2);
    const parts = [...pre, ...inline, ...sub, ...lb, ...beforeMsg].flatMap(segs)
      .filter((t, i, a) => a.indexOf(t) === i && !NOISE_RE.test(t));
    return { author: author.slice(0, 100), label: parts.join(' · ').slice(0, 120) };
  }

  function markersOf(el, label, authorLine, allLines = [], mine = () => true) {
    const m = [];
    const all = (sel) => [...el.querySelectorAll(sel)].filter(mine);
    for (const a of all('a[aria-label]')) {
      if (isSponsored(a.getAttribute('aria-label'))) { m.push('aria:Sponsored'); break; }
    }
    if (all('a[href*="/ads/about"]').length) m.push('href:/ads/about');
    // Ad links carry Attribution Reporting registration on real FB.
    if (all('a[attributionsrc*="privacy_sandbox"]').length) m.push('attributionsrc');
    outer: for (const n of all('[aria-labelledby]')) {
      for (const id of n.getAttribute('aria-labelledby').split(/\s+/)) {
        const t = id && document.getElementById(id);
        if (t && isSponsored(t.textContent)) { m.push('labelledby:Sponsored'); break outer; }
      }
    }
    for (const u of all('use')) {
      const ref = u.getAttribute('href') || u.getAttribute('xlink:href') || '';
      const t = ref.startsWith('#') && document.getElementById(ref.slice(1));
      if (t && isSponsored(t.textContent)) { m.push('svg:Sponsored'); break; }
    }
    // innerText-derived label: display:none decoy letters are already gone; letters split onto lines are rejoined.
    // Letter-split labels ("S·p·o·n·s·o·r·e·d") are rejoined from runs of 1–2 char pieces; any longer piece must BE the
    // label word, so a sentence like "Kai commented on Sponsored Run Club's post" is never a marker.
    const runs = [];
    let run = '';
    for (const s of segs(label)) { const q = squash(s); if (q.length <= 2) run += q; else { if (run) runs.push(run); run = ''; } }
    if (run) runs.push(run);
    if (runs.some((r) => SPONSORED_WORDS.includes(r)) || segs(label).some(isSponsored)) m.push('text:Sponsored');
    // Branded content can sit inside a friend's share: the embedded post's subtitle "Paid partnership · July 13" is
    // below the header (closed shadow root or plain text). Exact segment only, so a sentence mentioning it never counts.
    const paidSeg = (t) => segs(t).some((s) => PAID_EXACT.test(s));
    if (PAID_RE.test(label + ' ' + authorLine) || allLines.some(paidSeg) || shadowTexts(el, (s) => rendered(s) && mine(s)).some(paidSeg) ||
      all('[aria-labelledby]').some((n) => paidSeg(labelOf(n)))) m.push('paid_partnership');
    return m;
  }

  const labelSig = (el) => [...el.querySelectorAll('[aria-labelledby]')].slice(0, 8).map(labelOf).join('|') + '#' + shadowTexts(el).slice(0, 4).join('|');
  const labelsMissing = (el) => [...el.querySelectorAll('[aria-labelledby]')].some((n) =>
    n.getAttribute('aria-labelledby').split(/\s+/).some((id) => id && !document.getElementById(id)?.textContent.trim()));

  function extract(el) {
    labelSigs.set(el, labelSig(el));
    if (labelsMissing(el)) unresolved.add(el); else unresolved.delete(el);
    const loc = locationOf(el);
    const allLines = textLines(el);
    const { author, label } = header(el, loc, allLines);
    const mine = ownFilter(el);
    const markers = markersOf(el, label, author, allLines, mine);
    const strong = markers.length > 0;

    const ctaText = [];
    for (const n of el.querySelectorAll('a, button, [role="button"], [data-ad-rendering-role^="cta"]')) {
      if (n.textContent.length > 60 || !rendered(n) || !mine(n)) continue;
      const inner = n.querySelector('[aria-labelledby]');
      const t = norm(n.innerText) || labelOf(n) || (rendered(inner) ? labelOf(inner) : '') || shadowTexts(n)[0];
      if (t && t.length <= 40 && CTA_RE.test(t) && !ctaText.includes(t)) {
        ctaText.push(t);
        if (ctaText.length === 5) break;
      }
    }

    const linkDomains = [];
    for (const a of el.querySelectorAll('a[href]')) {
      const d = domainOf(a.getAttribute('href'));
      if (d && !linkDomains.includes(d)) {
        linkDomains.push(d);
        if (linkDomains.length === 5) break;
      }
    }

    let images = 0;
    for (const img of el.querySelectorAll('img')) {
      const w = img.width || +img.getAttribute('width') || 0;
      if (!w || w >= 80) images++; // skip emoji / tiny icons
    }
    let carouselItems = 0;
    for (const list of el.querySelectorAll('ul, [role="list"]')) {
      let n = 0;
      for (const li of list.children) if (li.querySelector('img, video')) n++;
      if (n > carouselItems) carouselItems = n;
    }
    if (carouselItems < 2) carouselItems = 0;

    // Privacy rule: organic text is read only when there is ad evidence (marker, CTA, or external link).
    let bodyText = '';
    // Structural ad evidence even when the label is unreadable: FB's ad CTA slot and the link-card creative.
    const ctaRoleEl = el.querySelector('[data-ad-rendering-role^="cta"]');
    const hasCtaRole = !!ctaRoleEl && rendered(ctaRoleEl);
    const roleText = (r) => {
      const n = el.querySelector(`[data-ad-rendering-role="${r}"]`);
      return n && rendered(n) ? norm(n.innerText || shadowTexts(n).join(' ') || labelOf(n)).slice(0, 120) : '';
    };
    const evidence = strong || ctaText.length || linkDomains.length || hasCtaRole;
    // Advertiser creative, gated like bodyText: on a friend's photo post "title" reads "Photos from <friend>'s post".
    const creative = evidence ? { title: roleText('title'), description: roleText('description') } : { title: '', description: '' };
    if (evidence) {
      const msg = el.querySelector(MESSAGE_SEL);
      const raw = msg ? msg.innerText : allLines.filter((l) => l !== author && !label.includes(l)).join(' ');
      bodyText = norm(raw.replace(/\s+/g, ' ')).slice(0, 300);
    }

    return {
      location: loc,
      author,
      headerLabel: label,
      markers,
      strongSponsorMarker: strong,
      ctaText,
      linkDomains,
      media: { images, videos: el.querySelectorAll('video').length, carouselItems },
      hasCtaRole,
      creative,
      bodyText,
    };
  }

  // ---------- apply ----------
  function placeholderOf(el) {
    const p = el.previousElementSibling;
    return p && p.classList.contains('fbak-placeholder') ? p : null;
  }

  // Audit mode: nothing is hidden. A badge before the post shows the verdict; Right/Wrong become human ground truth.
  // The badge is a sibling, never inside the post, so extraction can't read its "Ad"-ish text.
  function auditBadge(el, r) {
    let b = badges.get(el);
    if (!b) {
      b = document.createElement('div');
      b.className = 'fbak-audit';
      badges.set(el, b);
      b.addEventListener('click', (ev) => {
        const ok = ev.target?.dataset?.ok;
        // Facebook's page script shares this DOM: a scripted click (isTrusted false) or edited attributes must not count as a human verdict.
        if (ok === undefined || !ev.isTrusted) return;
        emit({ k: 'h', fp: fps.get(el), ok: ok === '1', ...b.fbak });
        b.dataset.done = ok;
        b.querySelector('.fbak-v').textContent = ok === '1' ? 'marked right' : 'marked WRONG';
      });
    }
    const d = r.decision || {};
    const f2 = (x) => (typeof x === 'number' ? x.toFixed(2) : '-');
    b.fbak = { act: r.action, src: d.source || '', sp: +(d.isSponsored ?? 0) }; // JS property: isolated world only
    b.textContent = '';
    const v = document.createElement('span');
    v.className = 'fbak-v';
    v.textContent = `${r.action === 'show' ? 'SHOWN' : 'WOULD HIDE'} · ${d.source || '?'} ad ${f2(d.isSponsored)} · promo ${f2(d.promo)}`;
    b.append(v);
    for (const [ok, t] of [['1', 'Right'], ['0', 'Wrong']]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.ok = ok;
      btn.textContent = t;
      b.append(btn);
    }
    if (b.nextElementSibling !== el) el.before(b);
  }

  function apply(el, action, r) {
    // FB's own ad label was seen on it: a later "show" verdict can't undo that, unless the user's own settings (Always
    // show list, a format switched off) are what keeps it on screen.
    if (action === 'show' && enforced.has(el) && !kept.has(el)) return;
    el.classList.remove('fbak-pending', 'fbak-hide', 'fbak-collapse', 'fbak-audit-hide');
    if (r?.fp) fps.set(el, r.fp);
    const prev = el.getAttribute('data-fbak-action');
    if (prev === 'show' && action !== 'show') {
      // Leak: shown first, hidden later. "seen" = it had reached (or passed) the viewport by then.
      emit({ k: 'l', fp: r?.fp, shownMs: Date.now() - (shownAt.get(el) || Date.now()), seen: el.getBoundingClientRect().top < innerHeight });
    }
    if (action === 'show' && !shownAt.has(el)) shownAt.set(el, Date.now());
    if (audit && r) {
      auditBadge(el, r);
      if (action !== 'show') el.classList.add('fbak-audit-hide');
      el.setAttribute('data-fbak-action', action === 'show' ? 'show' : action);
      return;
    }
    if (action === 'hide') {
      el.classList.add('fbak-hide');
      placeholderOf(el)?.remove();
    } else if (action === 'collapse') {
      el.classList.add('fbak-collapse');
      if (!placeholderOf(el)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fbak-placeholder';
        b.textContent = 'Ad hidden · show';
        b.addEventListener('click', () => { el.classList.remove('fbak-collapse'); b.remove(); });
        el.before(b);
      }
    } else {
      action = 'show';
      placeholderOf(el)?.remove();
    }
    el.setAttribute('data-fbak-action', action);
  }

  function release(units) {
    for (const u of units) {
      inflight.get(u.id)?.classList.remove('fbak-pending');
      inflight.delete(u.id);
    }
  }

  function exposeDebug(units, results) {
    if (!debug) return;
    const byId = new Map((results || []).map((r) => [r.id, r]));
    const batch = units.map((u) => ({ ...u, fp: byId.get(u.id)?.fp, action: byId.get(u.id)?.action, decision: byId.get(u.id)?.decision }));
    window.__fbakLastBatch = batch;
    try {
      // Isolated world: the page (and e2e) can only see DOM, not our window.
      document.documentElement.dataset.fbakLastBatch = JSON.stringify(batch);
      for (const b of batch) inflight.get(b.id)?.setAttribute('data-fbak-debug', JSON.stringify(b));
    } catch { /* detached */ }
  }

  // Fail open (never leave content invisible on a broken background) and re-offer the unit to a later scan,
  // capped so a dead background can't turn into a hot loop.
  function fail(units) {
    for (const u of units) {
      const el = inflight.get(u.id);
      const n = el ? retries.get(el) || 0 : 2;
      if (n < 2) { retries.set(el, n + 1); el.removeAttribute('data-fbak-id'); }
    }
    release(units);
  }

  function send(units) {
    if (!alive()) { release(units); shutdown(); return; }
    try {
      chrome.runtime.sendMessage({ type: 'classify', units }, (resp) => {
        let err = null;
        try { err = chrome.runtime.lastError; } catch { err = true; }
        if (err || !resp || !Array.isArray(resp.results)) {
          exposeDebug(units, null);
          fail(units);
          if (!alive()) shutdown();
          return;
        }
        exposeDebug(units, resp.results);
        const sentF = new Map(units.map((u) => [u.id, u.features]));
        for (const r of resp.results) {
          const el = inflight.get(r.id);
          if (!el) continue;
          // Shown although its ad label was read, or its advertiser is on the Always show list: the user's settings
          // decided that, so the enforcer leaves it alone.
          const f = sentF.get(r.id) || {};
          if (r.action === 'show' && (f.strongSponsorMarker || onAllow(f))) kept.add(el); else kept.delete(el);
          apply(el, r.action, r);
        }
        release(units);
        if (dirty.size) schedule(); // units mutated while in flight
      });
    } catch {
      fail(units); // "Extension context invalidated" throws synchronously
      if (!alive()) shutdown();
    }
  }

  // ---------- scan loop ----------
  function scan() {
    clearTimeout(timer);
    timer = 0;
    if (dead) return;
    if (!alive()) { shutdown(); return; }
    // Late hydration: FB renders the author line before the Sponsored badge/CTA, so re-check mutated "show" units.
    // Runs before discover() so a unit re-offered by fail() (id removed) is only handled there, as new.
    const els = [];
    const units = [];
    const now = Date.now();
    // Real FB renders posts ahead of the viewport and only adds the subtitle/CTA label elements ("Ad", "2h", "Shop now")
    // once the post is on screen, often long after tagging, sometimes with the label text living outside the post.
    // So a changed label signature re-opens the re-check with no time limit (capped re-sends); unresolved refs are polled.
    // ponytail: unresolved is polled every scan; it only holds connected "show" units, add an IntersectionObserver if it grows.
    for (const el of unresolved) {
      const action = el.getAttribute('data-fbak-action'); // null = still in flight: keep watching
      if (!el.isConnected || (action && action !== 'show')) { unresolved.delete(el); continue; }
      if (labelSig(el) !== labelSigs.get(el)) dirty.add(el);
    }
    for (const el of dirty) {
      const id = el.getAttribute('data-fbak-id');
      if (id && inflight.has(id)) continue; // keep: re-checked once its result lands
      const [first = now, last = 0] = rechecks.get(el) || [];
      if (id && now - last < RECHECK_GAP_MS) continue; // too soon: keep dirty
      dirty.delete(el);
      if (!id || !el.isConnected || el.getAttribute('data-fbak-action') !== 'show') continue;
      // Within 10s of first sight any mutation re-reads (late badge/CTA); after that only a label change does.
      const labelsChanged = labelSig(el) !== labelSigs.get(el);
      if (now - first >= RECHECK_WINDOW_MS && !labelsChanged) continue;
      const n = labelResends.get(el) || 0;
      if (labelsChanged && n >= MAX_LABEL_RESENDS) continue;
      rechecks.set(el, [first, now]);
      const features = extract(el);
      if (JSON.stringify(features) === sentJson.get(el)) continue;
      if (labelsChanged) labelResends.set(el, n + 1);
      els.push(el);
      units.push({ id, features, re: true, nf: nf() });
    }
    // Read everything first, then write classes: avoids layout thrash, and innerText is empty under visibility:hidden.
    for (const el of discover()) {
      const id = prefix + (++seq);
      el.setAttribute('data-fbak-id', id);
      els.push(el);
      const features = extract(el);
      hb.sent++;
      if (!features.headerLabel) hb.noLabel++;
      units.push({ id, features, nf: nf() });
    }
    units.forEach((u, i) => {
      inflight.set(u.id, els[i]);
      if (!rechecks.has(els[i])) rechecks.set(els[i], [now, now]);
      sentJson.set(els[i], JSON.stringify(u.features));
      if (u.features.strongSponsorMarker) els[i].classList.add('fbak-pending');
    });
    for (let i = 0; i < units.length; i += BATCH) send(units.slice(i, i + BATCH));
    if (dirty.size) schedule(); // throttled re-checks still waiting
  }

  // ponytail: throttle, not a resetting debounce — FB mutates constantly and a trailing debounce could starve.
  function schedule() {
    if (!timer && !dead && document.readyState !== 'loading') timer = setTimeout(scan, 150);
  }

  function start() {
    observer = new MutationObserver((records) => {
      for (const r of records) {
        const u = (r.target.nodeType === 1 ? r.target : r.target.parentElement)?.closest('[data-fbak-id]');
        if (u) dirty.add(u);
      }
      schedule();
    });
    // Real FB sets aria-labelledby on an existing header span once the post is on screen (no childList mutation).
    // Filtered to that one attribute, so our own data-fbak-* writes can't feed back into the observer.
    observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-labelledby'] });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan, { once: true });
    else scan();
  }

  // Independent miss detector: a looser, full read of every label on SHOWN posts in the viewport. A hit means the
  // main header reader missed an "Ad" label (logged, not acted on: it measures the reader, it doesn't replace it).
  function suspectWhy(el) {
    const hit = (t) => segs(t).some((s) => isSponsored(s) || PAID_EXACT.test(s));
    const mine = ownFilter(el);
    if ([...el.querySelectorAll('[aria-labelledby]')].some((n) => mine(n) && hit(labelOf(n)))) return 'labelledby';
    if (shadowTexts(el, (s) => rendered(s) && mine(s)).some(hit)) return 'shadow';
    if ([...el.querySelectorAll('a[href*="/ads/about"]')].some(mine)) return 'adsabout';
    return '';
  }
  // Enforcer: Facebook's own ad label on a post that is on (or about to be on) screen and not hidden gets it hidden within
  // half a second, whatever the classifier decided or hasn't decided yet: a lazy label, a stale verdict, posts tagged by a
  // previous copy of the extension after an update. Still logged as 's' so the dashboard counts what the main path missed.
  const enforced = new WeakSet();
  const kept = new WeakSet();
  const onAllow = (f) => { const hay = [f.author, ...(f.linkDomains || [])].map((s) => (s || '').toLowerCase()); return allow.some((a) => hay.some((h) => h.includes(a))); };
  function enforceTick() {
    // With a format switched off, hide vs show depends on the ad's format, which only the classifier knows: stand down.
    if (dead || audit || !hideAds || formatsOff || document.visibilityState !== 'visible') return;
    for (const el of document.querySelectorAll('[data-fbak-action="show"], [aria-posinset]:not([data-fbak-action])')) {
      if (kept.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r.height || r.bottom < -200 || r.top > innerHeight * 2) continue;
      const why = suspectWhy(el);
      if (!why) continue;
      if (allow.length && onAllow(extract(el))) { kept.add(el); continue; } // advertiser on the user's Always show list
      enforced.add(el);
      apply(el, collapseMode ? 'collapse' : 'hide', null);
      if (!suspected.has(el)) { suspected.add(el); emit({ k: 's', fp: fps.get(el), why, enf: true }); }
    }
  }
  let beat = 0;
  const HB_PATHS = new Set(['home', 'home.php', 'groups', 'watch', 'marketplace', 'reel', 'reels', 'stories']);
  function telemetryTick() {
    if (dead || document.visibilityState !== 'visible') return;
    for (const el of document.querySelectorAll('[data-fbak-action="show"]')) {
      if (suspected.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight || !r.height) continue;
      const why = suspectWhy(el);
      if (why) { suspected.add(el); emit({ k: 's', fp: fps.get(el), why }); }
    }
    if (++beat % 4) return; // heartbeat once a minute
    const posts = [...document.querySelectorAll('[aria-posinset]')].filter((p) => p.querySelector(AUTHOR_SEL));
    if (!posts.length && !hb.sent) return;
    emit({ k: 'hb', posts: posts.length, tagged: posts.filter((p) => p.hasAttribute('data-fbak-id')).length, sent: hb.sent, noLabel: hb.noLabel,
      path: HB_PATHS.has(location.pathname.split('/')[1] || 'home') ? location.pathname.split('/')[1] || 'home' : 'other' });
    hb.sent = 0; hb.noLabel = 0;
  }

  // Stories viewer: a sponsored card is skipped by pressing FB's own "Next Bucket" (hiding would leave a black card).
  // Scope = the card (widest ancestor of Pause/Play that still excludes the Next arrow, so the friends list is out),
  // then only its header row: text level with the Pause button ("Name · Sponsored"), never a friend's caption or sticker.
  // ponytail: exact label words only (text nodes, closed shadow roots, aria-labelledby); audit mode leaves cards alone.
  function storyTick() {
    if (dead || audit || !hideAds || !storyOn || !location.pathname.startsWith('/stories/') || document.visibilityState !== 'visible') return;
    const next = document.querySelector('[aria-label="Next Bucket"], [aria-label="Next card"]');
    const pause = document.querySelector('[aria-label="Pause"], [aria-label="Play"]');
    if (!next || !pause) return;
    let card = pause;
    while (card.parentElement && !card.parentElement.contains(next)) card = card.parentElement;
    const band = pause.getBoundingClientRect();
    const range = document.createRange();
    // Text nodes are measured by their own glyph box: a padded parent can start in the header row while its text sits mid-card.
    const inRow = (n) => {
      if (n.nodeType === 3) range.selectNodeContents(n);
      const r = (n.nodeType === 3 ? range : n).getBoundingClientRect();
      return r.height > 0 && r.bottom >= band.top - 24 && r.top <= band.bottom + 24;
    };
    const texts = shadowTexts(card, inRow);
    const w = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) if (inRow(w.currentNode)) texts.push(w.currentNode.nodeValue);
    for (const n of card.querySelectorAll('[aria-labelledby]')) if (inRow(n)) texts.push(labelOf(n));
    if (!texts.some((t) => segs(norm(t)).some((s) => isSponsored(s) || PAID_EXACT.test(s)))) return;
    // FB can take over a second to swap the card: pressing again on the same header would skip the NEXT (friend's) card.
    // ponytail: same header text within 2.5s = still the card we skipped; a genuinely stuck ad gets one more press after.
    const sig = texts.join('|');
    if (allow.some((a) => sig.toLowerCase().includes(a))) return; // advertiser on the user's Always show list
    if (sig === skipped.sig && Date.now() - skipped.t < 2500) return;
    skipped.sig = sig; skipped.t = Date.now();
    next.click();
    emit({ k: 'st' });
  }
  const skipped = { sig: '', t: 0 };

  // The background tells open tabs what changed (this script cannot read extension storage, which holds the API keys).
  try {
    chrome.runtime.onMessage.addListener((m) => {
      if (dead || m?.type !== 'changed') return;
      // Audit mode switched off in settings: drop badges and actually hide "would hide" posts, no tab reload needed.
      if (m.auditOff) {
        audit = false;
        for (const b of document.querySelectorAll('.fbak-audit')) b.remove();
        for (const el of document.querySelectorAll('.fbak-audit-hide')) {
          el.classList.remove('fbak-audit-hide');
          el.classList.add(el.getAttribute('data-fbak-action') === 'collapse' ? 'fbak-collapse' : 'fbak-hide');
        }
      }
      // Claude's verdict lands minutes after a post was shown and only updates the cache: re-offer posts with that
      // fingerprint so the background re-decides them now (with the real features and the user's allow/block lists).
      const fresh = new Set(m.fps || []);
      let hit = false;
      for (const el of fresh.size ? document.querySelectorAll('[data-fbak-id]') : []) if (fresh.has(fps.get(el))) { el.removeAttribute('data-fbak-id'); hit = true; }
      if (hit) schedule();
    });
  } catch { /* extension context invalidated */ }

  // Newest first: the algorithmic Home feed ("/" or "/home.php" without a feed filter) is swapped for FB's own
  // chronological Feeds > All view. FB routes Home clicks client-side, so SPA navigations are caught too.
  // ponytail: full-page replace, not an in-app route; one extra load per Home click.
  let newestFirst = false;
  let collapseMode = false; // settings.collapse, for the enforcer (classifier verdicts carry their own action)
  let hideAds = true, storyOn = true, formatsOff = false, allow = []; // hideSponsored, formats.story, any format off, allow list (lower case)
  let leaving = false;
  const NEWEST = '/?filter=all&sk=h_chr';
  function toNewest(href) {
    const u = new URL(href, location.href);
    if (!newestFirst || u.hostname !== location.hostname || !['/', '/home.php'].includes(u.pathname) || u.searchParams.has('sk')) return false;
    location.replace(NEWEST);
    return true;
  }
  window.navigation?.addEventListener('navigatesuccess', () => toNewest(location.href));

  // Preferences come from the background (never the keys). Debug mirror (data-fbak-debug, fbakLastBatch) is off unless
  // chrome.storage.local {debug: true}; scan waits for it.
  try {
    chrome.runtime.sendMessage({ type: 'prefs' }).then((r) => {
      debug = r?.debug === true; audit = r?.audit === true;
      newestFirst = r?.newestFirst !== false;
      collapseMode = r?.collapse === true;
      hideAds = r?.hideSponsored !== false; storyOn = r?.story !== false; formatsOff = r?.formatsOff === true;
      allow = r?.allow || [];
      leaving = toNewest(location.href);
    }, () => {})
      .finally(() => { if (leaving) return; // this page is being replaced: classifying it would double-count and waste calls
        start(); tick = setInterval(telemetryTick, 15000); setInterval(storyTick, 700); setInterval(enforceTick, 500); });
  } catch { /* extension context invalidated */ }
})();
