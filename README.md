# Adnihilator

A Chrome extension (Manifest V3) that hides ads in the Facebook feed, including promotions that carry no readable "Ad" label.

## How it works

1. **Read the post.** A content script finds each feed post and extracts its features: author, header label, CTA buttons, link domains, media counts and ad-slot markers. It can read the labels Facebook draws inside closed shadow roots (`chrome.dom.openOrClosedShadowRoot`).
2. **Classify.** The service worker sends each post, in batches, to **Jev** (TypeSafe), which answers three questions:
   - Is this sponsored?
   - Is the content promotional? This question deliberately ignores the label.
   - What ad format is it?
   Decisions are cached for 7 days.
3. **Decide in code.** A post is hidden when:
   - it is sponsored (default threshold 0.7); or
   - it has no readable label, sits in Facebook's ad slot, and its content scores as promotional (0.8 or higher).
4. **Escalate** (optional). Borderline posts are sent in batches to **Claude** (`claude-opus-5-5`) every 5 minutes, and its verdict replaces the cached one.

Without a Jev key it falls back to rules that read the "Ad" / "Sponsored" / "Paid partnership" label only.

## Install

- **From source:** `chrome://extensions` → enable Developer mode → run `npm run package`, then **Load unpacked** → choose `fb-ad-killer/`.
- **From a build:** `npm run package` writes `dist/adnihilator-<version>.zip`.

The settings page opens on first install.

## Keys (bring your own; usage is billed to your accounts)

| Key | Needed for | Without it |
|---|---|---|
| Jev (TypeSafe) | content judgment, label-blind backstop | label-only rules |
| Claude (Anthropic) | second opinion on borderline posts | no escalation |

Each key has a **Test** button with a status light. A failing key shows a red **!** on the toolbar icon.

## Accuracy (measured, not claimed)

- **Visual audit, 57 consecutive live posts (2026-09-24):**
  - Precision: 13 of 13 hidden posts were ads (95% Wilson range 77–100%).
  - Recall: 13 of 14 ads caught (69–99%).
  - Wrongly hidden: 0 of 43 non-ads (0–8.2%).
  - The one miss (a friend-shared "Paid partnership") was fixed and is covered by a test fixture.
- **Head-to-head with Adblock Plus and uBlock Origin Lite:** with both enabled, they hid 0 of 23 feed ads (0–14.3%). This extension flagged all 23.
- Evidence comes from one account, one region, English only. See **Limitations**.

### Measure it yourself

- **Settings → Open the accuracy dashboard.** It shows posts seen, ad load, leaks (shown, then hidden), suspects (an independent full-label scan found an ad on a shown post), Jev latency and errors, and drift alarms.
- **Settings → Audit mode.** Nothing is hidden. Each post gets a verdict badge with Right/Wrong buttons, and your clicks become ground truth with 95% ranges.
- The telemetry log stays in `chrome.storage.local` for 30 days and is never transmitted.

## Privacy

See [PRIVACY.md](PRIVACY.md). In short, post text, author and creative are sent to Jev or Claude **only for posts with ad evidence**: a label, a CTA button or Facebook's ad slot. For other posts they are blanked before sending.

## Development

```
npm install
npm test                  # unit tests
node test/e2e.mjs --nokey # extension against the fixture feed, rules only
npm run e2e               # same with Jev (key: the one saved in Adnihilator in your Main Chrome profile, else TYPESAFE_API_KEY)
npm run e2e:options       # settings page (keys: the saved ones, else TYPESAFE_API_KEY / FBAK_CLAUDE_KEY, via tools/keys.mjs)
npm run perf              # 300-post scroll, CPU cost
npm run preflight         # publish-readiness score with evidence
npm run package           # dist zip + refresh the fb-ad-killer/ unpacked copy
```

`docs/PRD.md` has the spec and the live-Facebook DOM findings. Every real-Facebook quirk has a fixture in `test/fixtures/feed.html`.

## Limitations

- Accuracy is proven on one account, one region, English. "Sponsored" is recognized in 25 spellings across languages, "Ad" in 10.
- The feed and sponsored Stories cards are covered (Stories on fixtures only). Reels, Marketplace and Watch ad placements are untested.
- Facebook changes its page structure often. The dashboard's drift alarms flag breakage, but fixing it needs a code change.
- Suggested posts marked "· Follow" aren't hidden (they aren't ads).

## License

[MIT](LICENSE)
