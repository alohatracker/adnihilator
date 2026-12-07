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

## Why it works where other blockers don't

Blockers such as Adblock Plus and uBlock Origin Lite work from filter lists. They block requests to known ad servers and hide page elements that match known selectors. Facebook's feed ads give them nothing to match:

- Ads come from Facebook's own servers, in the same generic containers as a friend's post.
- The "Ad" label is drawn inside closed shadow roots, where CSS selectors and page scripts cannot read it.
- Each post carries dozens of hidden decoy text lines.

Adnihilator does two things a filter list cannot:

1. **It reads the label the way you do.** Chrome gives extensions an API (`chrome.dom.openOrClosedShadowRoot`) that opens those shadow roots, so the extension reads the real "Ad", "Sponsored" or "Paid partnership" text on each post. This needs no key.
2. **It judges what the post is selling.** With a Jev key, a post that has a "Shop now"-style button but no readable label is judged on its content: is this a business promoting something it sells? That question ignores the label, so an ad is still caught when Facebook hides or changes the label. In a 159-post live sample, this check alone would have caught 22 of the 31 ads with the label ignored, and no ordinary post was hidden.

The models only supply probabilities. Plain code with fixed thresholds makes the hide-or-show decision, and the built-in dashboard lets you check the results.

## How it works

1. **Read the post.** A content script finds each feed post and extracts its features: author, header label, call-to-action buttons, link domains and media counts.
2. **Decide locally when the answer is clear.** A post with a readable ad label is hidden. A post with no label and no call-to-action button is shown, unless it is a "Suggested for you" post and that switch is on. Neither case makes an API call, and nothing about the post leaves your browser.
3. **Ask Jev about the rest** (needs a Jev key). A post with a call-to-action button but no readable label goes to Jev, which answers three questions with probabilities:
   - Is this sponsored?
   - Is the content promotional? This question deliberately ignores the label.
   - What ad format is it?

   The post is hidden when the sponsored score is 0.7 or higher (adjustable), or the promotional score is 0.8 or higher. The answer is cached for 7 days.
4. **Ask Claude about close calls** (needs both keys). Posts where Jev was unsure are sent to Claude (`claude-opus-5-5`) in batches every 5 minutes. Its verdict replaces the cached one and is applied to the post if it is still on your screen.

Without a Jev key, steps 3 and 4 are skipped and only labeled ads are hidden.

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

## Keys: what each one gets you

Both keys are optional, both are your own, and usage is billed to your accounts by TypeSafe and Anthropic.

**No keys**

- Hides every feed post with a readable "Ad", "Sponsored" or "Paid partnership" label, and "Suggested for you" posts if you leave that switch on.
- Makes no API calls.

**Jev key.** Jev is a fast classification model from [TypeSafe](https://typesafe.ai) that returns probabilities instead of text. Get a key at [console.typesafe.ai/keys](https://console.typesafe.ai/keys).

- Catches promotions that carry no readable label, by judging the content.
- Identifies the ad format (photo, video, carousel and so on), which the per-format switches in settings need.
- Is called only for posts that have a call-to-action button and no readable label, plus labeled ads if you have switched an ad format off.
- Answers in about 0.15 seconds in our runs. Each new post is asked about once, then served from the cache.

**Claude key.** Claude is Anthropic's model. Get a key at [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys).

- Gives a second opinion from a stronger, slower model on the posts Jev was unsure about, and its verdict overrides Jev's.
- Is called only for close calls: a sponsored score between 0.3 and 0.7, a promotional score between 0.4 and 0.8, or an uncertain format when you have switched a format off.
- Runs in batches of up to 10 posts every 5 minutes, and tries each post at most 3 times.
- Does nothing without a Jev key, because it only reviews Jev's answers.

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
