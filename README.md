# Adnihilator

[![ci](https://github.com/alohatracker/adnihilator/actions/workflows/ci.yml/badge.svg)](https://github.com/alohatracker/adnihilator/actions/workflows/ci.yml)

![Adnihilator: hides Facebook feed ads, even unlabeled ones](store/social-1280x640.png)

**A Chrome extension that hides the ads in your Facebook feed, including the ones regular ad blockers miss.**

With Adblock Plus and uBlock Origin Lite both enabled, those two hid 0 of 23 feed ads on a live feed. Adnihilator flagged all 23. See [how that was measured](#accuracy-measured-not-claimed).

- **Works with no keys and no account.** It reads Facebook's own "Ad", "Sponsored" and "Paid partnership" labels, including the ones Facebook draws where page scripts cannot read them.
- **Optional AI judgment, with your own keys.** It catches promotions that carry no readable label by judging what the post is selling.
- **No server, no analytics, no tracking.** See [Privacy](#privacy).
- **It measures itself.** A built-in dashboard and an audit mode show what was hidden and how often it was right.

| Audit mode: a verdict on every post | Settings | Accuracy dashboard |
|---|---|---|
| ![Audit mode](store/1-audit-verdicts.png) | ![Settings](store/3-settings.png) | ![Accuracy dashboard](store/4-accuracy-dashboard.png) |

The screenshots use a made-up test feed, not a real account.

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

Adnihilator is not in the Chrome Web Store, so Chrome loads it as an unpacked extension. No build is needed.

1. Download `adnihilator-0.1.0.zip` from the [latest release](https://github.com/alohatracker/adnihilator/releases/latest) and unzip it into a folder you will keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose that folder.

The settings page opens on first install. Labeled ads are hidden straight away, and keys are optional.

To build from source instead (needs git and Node.js):

```
git clone https://github.com/alohatracker/adnihilator
cd adnihilator
npm run package
```

Then **Load unpacked** → choose the `fb-ad-killer/` folder it writes. It also writes `dist/adnihilator-<version>.zip`.

## Keys (optional)

Without keys, every post that carries a readable ad label is hidden. Keys add judgment for posts that hide the label. They are your own keys, and usage is billed to your accounts.

| Key | Adds | Get one |
|---|---|---|
| Jev, a fast classification model from [TypeSafe](https://typesafe.ai) | content judgment; catches unlabeled promotions | [console.typesafe.ai/keys](https://console.typesafe.ai/keys) |
| Claude, from Anthropic | second opinion on borderline posts | [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) |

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
npm install               # Playwright, for the browser tests
npx playwright install chromium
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
