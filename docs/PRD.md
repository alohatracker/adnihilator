# Adnihilator — PRD

Chrome MV3 extension that hides Facebook ads and (optionally) "Suggested" content.
**Jev** (TypeSafe System One) classifies each feed unit at runtime; **Claude** reviews the
uncertain ones in a background batch. Rules applied to cached decisions decide what is hidden.

## Goals
1. Sponsored feed units are hidden (or collapsed to a placeholder) before the user can read them.
2. Re-rendered units (FB remounts on scroll) never trigger a second model call.
3. Works with no API keys (heuristic mode), better with a Jev key, best with both keys.
4. Friends' organic post text is not sent to any third party.

## Non-goals
Blocking network requests to ad servers · mobile/app · Instagram · Messenger · syncing settings across devices · a build step.

## Architecture (vanilla JS, no bundler, no runtime deps)

```
content.js ──features batch──▶ background.js ──▶ cache hit? ──yes──▶ action
 (extract)      (sendMessage)    (service worker)      │no
     ▲                                                  ▼
     └────── [{id, action}] ◀── decideAction ◀── classifyWithJev (lib.js) ──uncertain──▶ escalation queue
                                                                                             │ alarm 5 min
                                                                                             ▼
                                                                         runEscalation → Claude → cache fix + flags
```

## Files (exact)

| Path | Kind | Owns |
|---|---|---|
| `manifest.json` | MV3 | permissions `storage`, `alarms`, `unlimitedStorage`; host_permissions `https://api.typesafe.ai/*`, `https://api.anthropic.com/*`; content script on `https://*.facebook.com/*` (`run_at: document_start`, js `src/content.js`, css `src/content.css`); background `src/background.js` `type: module`; `options_ui` `src/options.html` `open_in_tab: true`; `action` (click opens options) |
| `src/lib.js` | ESM, **pure + injected fetch** | every piece of logic that can be unit-tested in Node (contract below) |
| `src/background.js` | ESM SW | thin glue: messages, storage, in-flight dedupe, alarms, stats |
| `src/content.js` | classic script | DOM discovery, feature extraction, batching, applying actions |
| `src/content.css` | CSS | `.fbak-hide`, `.fbak-collapse`, `.fbak-pending` |
| `src/options.html` + `src/options.js` | page | keys, rules, stats, flags, clear cache |
| `test/lib.test.mjs` | node:test | unit tests for lib.js |
| `test/fixtures/feed.html` | HTML | FB-like feed covering every variant in §Fixtures |
| `test/e2e.mjs` | Playwright | loads the unpacked extension, routes `https://www.facebook.com/` to the fixture, asserts |
| `package.json` | | `"type":"module"`, scripts `test` (node --test test/), `e2e` (node test/e2e.mjs); devDep `playwright` only |

## Data contracts

### Features (content → background), one per feed unit
```js
{
  location: "feed"|"right_rail"|"marketplace"|"reels"|"watch"|"other",
  author: string,               // page/person name in the unit header, "" if none
  headerLabel: string,          // visible text of the header subtitle line (e.g. "Sponsored", "Suggested for you · Follow")
  markers: string[],            // deterministic ad evidence found, e.g. "aria:Sponsored","href:/ads/about","labelledby:Sponsored","svg:Sponsored","paid_partnership"
  strongSponsorMarker: boolean, // markers.length > 0
  ctaText: string[],            // button/link texts like "Shop now","Learn more","Install now" (max 5, each ≤40 chars)
  linkDomains: string[],        // external domains (decode l.facebook.com/l.php?u=), max 5, excludes facebook.com/fb.com
  media: { images: number, videos: number, carouselItems: number },
  bodyText: string              // ≤300 chars; "" UNLESS strongSponsorMarker || ctaText.length || linkDomains.length  (privacy rule)
}
```
`author` is likewise redacted (`""`) from outbound Jev/Claude payloads (`lib.js` `redact()`) unless the unit has ad evidence (`strongSponsorMarker || ctaText.length || linkDomains.length`).

### Messages
- content → background: `{type:"classify", units:[{id:string, features}]}` → response `{results:[{id, action:"show"|"hide"|"collapse", decision}]}` via `sendResponse` (listener returns `true`).
- options → background: `{type:"clearCache"}` → `{ok:true}`.

### Decision
```js
{ isSponsored: number /*0..1*/, format: FORMAT, formatConfidence: number /*0..1*/, source: "jev"|"claude"|"heuristic", model?: string }
```
`FORMAT` ∈ `feed_photo, feed_video, carousel, reels, marketplace, collection, story, suggested_post, other`.

### Storage (`chrome.storage.local`)
| Key | Value |
|---|---|
| `settings` | see `DEFAULT_SETTINGS` |
| `d:<fp>` | `{d: Decision, t: epochMs}` — only `jev`/`claude` decisions are cached; TTL 7 days |
| `escalations` | array of `{fp, features, decision}`; cap 50 (drop oldest); deduped by fp |
| `flags` | array of `{t, fp, note}` from Claude "new ad unit" findings; cap 50 |
| `stats` | `{seen, hidden, cacheHits, jevCalls, jevErrors, escalated, claudeFixes}` |

### `DEFAULT_SETTINGS`
```js
{ jevKey:"", claudeKey:"", threshold:0.7, hideSponsored:true, hideSuggested:false, collapse:false,
  formats:{feed_photo:true, feed_video:true, carousel:true, reels:true, marketplace:true, collection:true, story:true, suggested_post:true, other:true},
  allow:[], block:[] }   // allow/block: case-insensitive substrings matched against author and linkDomains
```

## `src/lib.js` contract (all exported)
| Export | Behavior |
|---|---|
| `DEFAULT_SETTINGS`, `FORMATS` | constants above |
| `fingerprint(features) → Promise<string>` | first 64 bits (hex) of SHA-256 over a version number and every field a classifier is sent |
| `buildJevRequest(features) → body` | `{model:"jev-latest", state:features, questions:{is_sponsored:{type:"noul",…}, ad_format:{type:"choice", criteria:{…one entry per FORMAT…}}}}` |
| `toDecision(jevResponse) → Decision` | `isSponsored=answers.is_sponsored.noul`, `format=answers.ad_format.choice`, `formatConfidence=answers.ad_format.confidence`, `source:"jev"`, `model` |
| `heuristicDecision(features) → Decision` | `isSponsored: strong?0.99:0.01`; format `suggested_post` if headerLabel matches /suggested/i else `other`; `formatConfidence 0`; `source:"heuristic"` |
| `classifyWithJev(features, key, fetchFn=fetch) → Promise<Decision>` | POST `https://api.typesafe.ai/v1/systemone`, Bearer key; retries 429/529 with backoff (2 retries, 300ms·2ⁿ); 3s timeout via AbortSignal.timeout; throws on other non-2xx |
| `needsEscalation(decision) → bool` | `source==="jev"` and (`abs(isSponsored-0.5)<0.2` or `formatConfidence<0.4` or (`format==="other"` and `isSponsored>=0.5`)) |
| `decideAction(decision, features, settings) → "show"|"hide"|"collapse"` | allow match → show; block match → hide-mode; sponsored (`isSponsored>=threshold`) & `hideSponsored` & `formats[format]!==false` → hide-mode; not sponsored & `format==="suggested_post"` & `hideSuggested` → hide-mode; else show. hide-mode = `collapse?"collapse":"hide"` |
| `buildClaudeRequest(items) → body` | `model:"claude-opus-5-5"`, `max_tokens:16000`, `thinking:{type:"adaptive"}`, `output_config:{effort:"low", format:{type:"json_schema", schema}}`, `fallbacks:"default"`; one user message with the taxonomy and the items (fp, features, Jev decision) as JSON. Schema: `{items:[{fp, is_sponsored:boolean, format:FORMAT enum, new_unit:boolean, note:string}]}` (all required, additionalProperties false) |
| `parseClaudeResponse(resp) → items[]` | throws if `stop_reason==="refusal"`; JSON.parse the first `text` block; returns `items` |
| `runEscalation(items, key, fetchFn=fetch) → Promise<items[]>` | POST `https://api.anthropic.com/v1/messages` with headers `x-api-key`, `anthropic-version: 2023-06-01`, `anthropic-beta: server-side-fallback-2026-07-01`, `anthropic-dangerous-direct-browser-access: true`, `content-type`; 60s timeout; returns `parseClaudeResponse` |

Raw `fetch` (not the SDK) for Claude is deliberate: the extension has no bundler.

## background.js behavior
1. On `classify`: load settings once per message; for each unit: fp → cache lookup (hit & fresh → `cacheHits++`); misses: if `jevKey` → `classifyWithJev` (dedupe concurrent same-fp via in-memory `Map<fp,Promise>`; chunks of 8 in parallel) → cache → if `needsEscalation` push to queue; on error or no key → `heuristicDecision` (not cached, `jevErrors++` on error). Return actions from `decideAction`. Update stats (`seen`, `hidden`, `jevCalls`).
2. `chrome.alarms.create("escalate",{periodInMinutes:5})` on install/startup. On alarm: prune `d:*` older than 7 days; if `claudeKey` and queue non-empty → take ≤10 → `runEscalation` → write corrected decisions to cache (`isSponsored: is_sponsored?1:0`, `format`, `formatConfidence:1`, `source:"claude"`), `new_unit` → push flag, remove processed from queue; on error keep queue.
3. `chrome.action.onClicked` → `chrome.runtime.openOptionsPage()`.
4. Never assume in-memory state survives: everything that matters is in storage.

## content.js behavior
1. Feed-unit discovery: children of `[role="feed"]`, plus `[role="article"]` not nested in another `[role="article"]`, plus `[data-pagelet^="FeedUnit"]`, plus sponsored block in `[data-pagelet="RightRail"]` (the element containing a "Sponsored" heading). Dedupe by element; mark processed with `data-fbak-id`.
2. `MutationObserver` on `document.documentElement` (childList, subtree); rescans debounced 150ms; also initial scan on DOMContentLoaded.
3. Extraction per §Features. Ad markers: `a[aria-label="Sponsored" i]`, `a[href*="/ads/about"]`, `[aria-labelledby]` whose referenced element text is "Sponsored", SVG `<use href="#id">` whose target `<text>` reads "Sponsored", header innerText containing "Sponsored" or "Paid partnership". Use `innerText` (layout-aware; skips `display:none` decoy letters).
4. Units with `strongSponsorMarker` get `fbak-pending` immediately (visibility hidden, keeps layout) until the result arrives.
5. Batch send (≤20 units/message). Apply action: `hide` → `fbak-hide` (display:none !important); `collapse` → `fbak-collapse` + insert one sibling placeholder button "Ad hidden · show" that reveals the unit on click; `show` → remove classes. Always remove `fbak-pending`.
6. A remounted unit (new element, same content) is re-extracted; background serves it from cache.
7. If the runtime context is invalidated (extension reloaded), disconnect observer silently.

## Jev questions (content of `buildJevRequest`)
- `is_sponsored` (noul): "Is this Facebook feed unit a paid advertisement — marked Sponsored, Paid partnership, or with other ad disclosure — rather than an organic post from a person, group, or page, or an unpaid recommendation?" criteria true: "Paid ad or paid partnership", false: "Organic post or unpaid recommendation such as Suggested for you".
- `ad_format` (choice): "Which format best describes this Facebook feed unit?" criteria: one plain-language description per FORMAT; `suggested_post` = unpaid recommended post/page/group/reel ("Suggested for you", "Follow", "Join"); `other` = none fits.

## Fixtures (`test/fixtures/feed.html`) — each unit carries `data-expect="hide|show"` for defaults+`hideSuggested:true`
1. Sponsored photo post, `a[aria-label="Sponsored"]`, CTA "Shop now", external link → hide
2. Sponsored video post, obfuscated label: header letters split into spans with decoy `display:none` spans, `aria-labelledby` → hidden span "Sponsored" → hide
3. Sponsored carousel (4 items), SVG `<use>` label → hide
4. Paid partnership post → hide
5. Suggested for you (page, "Follow" button, no ad marker) → hide (hideSuggested)
6. Organic friend photo post → show
7. Organic group post with a shared news link (external domain, no marker) → show
8. Reels tray organic → show
9. Right-rail "Sponsored" block with 2 ads → hide
10. Sponsored post whose only evidence is text "Sponsored" in header (no aria/href) → hide
Plus: script that appends 3 more units (1 sponsored, 2 organic) after 1.5s (infinite scroll), and one that removes + re-inserts unit 1 (remount → cache hit).

## Acceptance criteria
- AC1 `npm test` passes: covers fingerprint stability/sensitivity, buildJevRequest shape, toDecision, decideAction truth table (allow, block, threshold, format off, suggested, collapse), needsEscalation, classifyWithJev retry on 429 then success + throw on 401, buildClaudeRequest schema/headers, parseClaudeResponse incl. refusal, runEscalation with stub fetch.
- AC2 `npm run e2e` with `TYPESAFE_API_KEY` set: every fixture unit ends in its `data-expect` state (real Jev), appended units classified, remount served from cache (`stats.cacheHits ≥ 1`, `jevCalls` not incremented by remount), no console errors from the extension.
- AC3 `npm run e2e` with no key: units with strong markers hidden, organic shown (heuristic mode).
- AC4 No organic unit without link/CTA/marker sends non-empty `bodyText` (asserted in e2e by inspecting features — expose last batch on `window.__fbakLastBatch` only when `localStorage.fbakDebug==="1"`).
- AC5 Manifest loads in Chrome with no errors; options page saves & reloads settings.

## Risks
- FB markup churn → extraction is the maintenance surface; Jev + Claude flags soften it, fixtures must be refreshed from real DOM periodically.
- Jev rate limits (1,200 rpm) and pricing move post-launch; cache is the main cost control.
- Keys stored in `chrome.storage.local` (plain). Acceptable for a personal BYO-key extension; never synced.

## Real Facebook, as observed live (2026-09-24)
The original fixtures (role=feed, "Sponsored") were wrong for 2026 Facebook. What the live feed actually does, each pinned by a fixture:
| Behavior | Handling | Fixture |
|---|---|---|
| No `role="feed"`/`data-pagelet`; posts are `[aria-posinset]` shells, filled only near the viewport (virtualized) | discover `[aria-posinset]` once `profile_name` exists | 17, 18 |
| Ads are labelled **"Ad"** (sometimes "Sponsored"), not only "Sponsored" | exact-match short ad words | 17 |
| ~20–44 `aria-hidden` "Facebook" decoy blockquotes per post | `textLines` drops aria-hidden lines | 17 |
| Visible subtitle ("Ad", "13 hours ago") and CTA text live in **closed shadow roots** on childless spans | `chrome.dom.openOrClosedShadowRoot` on `span:empty` | 22 |
| `aria-labelledby` is set lazily (attribute set on an existing span) once on screen; target text lives outside the post | observer watches `aria-labelledby` attribute; label-signature re-check, no time limit, ≤5 re-sends | 19, 20, 21 |
| Invisible 0×0 a11y "Learn More" labels on friends' photo links | only rendered elements count as CTA/label evidence (privacy) | 23 |

Live evaluation (Jev key, hideSponsored, default 0.7 threshold): ad blockers off: 37 posts, 5 ads, 5 hidden, 0 organic hidden; Jev ads ≥0.97, organic ≤0.07; 0 organic posts sent body text. Ad blockers on: 27 posts, 1 ad leaked past them, hidden. Perf (`npm run perf`, 300 posts/25s): +291 ms script = 1.2% main thread.
Dev loop: `tools/chrome-ui.ps1 -ReloadExt` reloads the unpacked extension via UI Automation; `-Front` brings the Claude-group Facebook tab forward (Facebook stops loading in hidden tabs).

## Label-blind intelligence (Jev `is_promotional` backstop), 2026-09-24

Jev's `is_sponsored` mostly reads FB's own "Ad" label (blind ablation: 0/15). A second, content-only Jev question, `is_promotional`, ignores the label and judges the post as "a business promoting something it sells". Its inputs: creative title/description, CTA text, link domains, body and `hasCtaRole` (all behind the same privacy gate). The policy lives in code (`promoBackstopHit`): hide when there is no readable label, the post sits in FB's ad slot (a `data-ad-rendering-role^="cta"` element or a rendered CTA button; link domains alone don't count), and promo ≥ `promoThreshold` (0.8). Posts in that slot with promo 0.4–0.8 escalate to Claude. The setting is on the options page ("Also hide unlabeled posts in Facebook's ad slot…"). Jev decisions cached before this question existed get re-scored once.

| Measurement | Result |
|---|---|
| Fixture ablation, label + markers stripped (`node test/jev-ablation.mjs`) | policy catches 7/15 ads (was 0/15), 0 false positives. The remaining misses carry no ad content at all. |
| Live feed, 159 posts sampled | 31/31 labelled ads hidden, 0 organic hidden. With the label removed, the backstop alone would catch 22/31 and escalate 1. |
| Live organic promo (44 freshly scored) | max 0.06 |
| Live organic posts in the ad slot | 1 of 44: a Page event notice with a "Send message" CTA. Promo 0.04, so shown. This is why the slot alone is not treated as an ad (fixture 24). |
| Fixture 25 (unlabelled sales pitch in the ad slot) | hidden with a key. Without a key it shows (`data-expect-nokey`), because the heuristics can't judge content. |

## Accuracy telemetry, 2026-09-24

**Event log:** `tl:<hour>` buckets in `chrome.storage.local`, kept for 30 days. Events hold numbers and flags only, never text; e2e asserts this.

| Event | Source |
|---|---|
| `d` decision (source, scores, label/slot flags, cache, Jev ms, backstop) | background |
| `e` API error | background |
| `c` Claude verdict vs Jev | background |
| `l` leak (shown, later hidden; ms visible; reached the screen?) | content |
| `s` suspect (independent full-label scan found "Ad"/"Sponsored"/"Paid partnership" on a shown post in view) | content |
| `hb` heartbeat (posts on page vs picked up, readable headers) | content |
| `h` human verdict (audit mode Right/Wrong) | content |

**Pieces:**
- `summarize()` / `alerts()` / `wilson()` in lib.js (unit-tested).
- `src/telemetry.html` is the dashboard, linked from settings. It shows Wilson 95% ranges and alerts on label drift, header drift, discovery drift, Jev errors, suspects and leaks.
- **Audit mode** (settings) hides nothing. Each post gets a verdict badge (a sibling element, never inside the post) with Right/Wrong buttons.

**Live re-check, 2026-12-06 (60 posts, Feeds › All, page-context script):** no closed shadow root on any rendered `span:empty` in a shown post; an exact ad-label word was a plain text leaf in 6 of 6 hidden ads and in 0 of 54 shown posts; 60 of 60 posts carried `aria-hidden` decoy blockquotes (median 44). The closed-shadow-root path stays (fixture 22) in case Facebook switches back.

**Live, 2026-09-24:**
- Dashboard: 172 posts, 26 hidden = 26 "Ad" labels read (15.1% ad load), 0 leaks, 0 suspects, 21/21 on-page posts picked up, 172/172 headers readable, Jev p50/p95 131/183 ms, 0/52 errors.
- Independent visual audit by Claude (screenshots, not DOM) of 57 consecutive posts:

| | Count |
|---|---|
| Ads hidden | 13 |
| Non-ads hidden | 0 |
| Non-ads shown | 43 |
| Ads missed | 1 |

- 95% ranges: precision 77–100%, recall 69–99%, wrongly hidden 0–8.2%.
- The miss was a friend's share of a "Paid partnership" post, whose label sits in the embedded post below the header. Fixed with an exact-segment "Paid partnership" marker anywhere in the post (fixtures 26/27; 28 = a friend only mentioning it stays shown).
- Not counted as ads (shown, by design): the Reels tray, suggested "· Follow" posts, and organic posts from followed businesses.
