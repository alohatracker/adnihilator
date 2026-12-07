# Adnihilator

[![ci](https://github.com/alohatracker/adnihilator/actions/workflows/ci.yml/badge.svg)](https://github.com/alohatracker/adnihilator/actions/workflows/ci.yml)

![Adnihilator: hides Facebook feed ads, even unlabeled ones](store/social-1280x640.png)

**A Chrome extension that hides the ads in your Facebook feed.**

In a test on a live feed with Adblock Plus and uBlock Origin Lite both enabled (2026-09-24), Adnihilator identified 23 ads among 81 posts, and those two blockers had hidden none of them. See [how that was measured](#accuracy-measured-not-claimed).

- **Works with no keys and no sign-up.** It reads Facebook's own "Ad", "Sponsored" and "Paid partnership" labels and hides those posts.
- **Optional AI judgment, with your own keys.** It can also hide a promotion that carries no readable label, by judging what the post is selling.
- **No server, no analytics, no tracking.** The extension talks only to Facebook pages and, if you add keys, to the two model providers. See [Privacy](#privacy).
- **It measures itself.** A built-in dashboard shows what was hidden, and audit mode lets you mark each verdict right or wrong.

| Audit mode: a verdict on every post | Settings | Accuracy dashboard |
|---|---|---|
| ![Audit mode](store/1-audit-verdicts.png) | ![Settings](store/3-settings.png) | ![Accuracy dashboard](store/4-accuracy-dashboard.png) |

The screenshots use a made-up test feed, not a real account.

## Why it works

Adnihilator does not use filter lists. It decides post by post, from what the post itself says.

1. **It reads Facebook's own ad label.** Facebook marks ads with the words "Ad", "Sponsored" or "Paid partnership". The extension looks for that label in every place we have seen Facebook put it: plain text, an `aria-label`, an `aria-labelledby` reference, SVG text, and closed shadow roots, which an extension can open through `chrome.dom.openOrClosedShadowRoot`. Each placement has a test fixture that runs in CI. This needs no key.
2. **It skips decoy text.** Posts on the live page carry hidden filler text: a median of 44 hidden blocks per post in a 60-post sample on 2026-12-06. Text marked hidden does not count as a label.
3. **With a Jev key, it judges what the post is selling.** A post that has a "Shop now"-style button but no readable label is judged on its content: is this a business promoting something it sells? That question ignores the label. In the test feed, an unlabeled sales pitch is hidden with a key and shown without one.

Where Facebook puts the label changes. On 2026-09-24 the visible label sat inside closed shadow roots. On 2026-12-06 it was plain page text on all 6 ads in a 60-post sample. Both placements are handled.

Jev returns probabilities, and plain code with adjustable thresholds makes the hide-or-show decision.

## How it works

1. **Read the post.** A content script finds each feed post and extracts its features: author, header label, call-to-action buttons, link domains and media counts.
2. **Decide locally when the answer is clear.** A post with a readable ad label is hidden. A post with no label and no call-to-action button is shown, unless it is a "Suggested for you" post and that switch is on. Neither case calls a model, and nothing about the post leaves your browser. There is one exception: if you switch an ad format off, labeled ads go to Jev so it can tell their format. Your "Always show" and "Always hide" lists override all of this.
3. **Ask Jev about the rest** (needs a Jev key). A post with a call-to-action button but no readable label goes to Jev, which answers three questions:
   - Is this sponsored?
   - Is the content promotional? This question deliberately ignores the label.
   - What ad format is it?

   With default settings the post is hidden when the sponsored score is 0.7 or higher, or the promotional score is 0.8 or higher. The answer is cached for 7 days.
4. **Ask Claude about close calls** (needs both keys). Posts where Jev was unsure are sent to Claude (`claude-opus-5-5`) in batches every 5 minutes. Its verdict replaces the cached one and is applied to the post if it is still on your screen.

- **No keys:** steps 3 and 4 are skipped, and only labeled ads are hidden.
- **Jev key:** unlabeled promotions are hidden too, and the per-format switches work.
- **Jev and Claude keys:** the posts Jev was unsure about also get a second opinion from Claude.

## Install

Adnihilator is not in the Chrome Web Store, so Chrome loads it as an unpacked extension. No build is needed.

1. Download `adnihilator-0.1.0.zip` from the [latest release](https://github.com/alohatracker/adnihilator/releases/latest) and unzip it into a folder you will keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose that folder.

The settings page opens on first install. With no keys, labeled ads are hidden straight away. Add a Jev key to also hide unlabeled promotions, and a Claude key for a second opinion on Jev's close calls. See [Keys](#keys-what-each-one-gets-you).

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

**Jev key.** Jev is a classification model from [TypeSafe](https://typesafe.ai) that returns probabilities instead of text. Get a key at [console.typesafe.ai/keys](https://console.typesafe.ai/keys).

- Hides promotions that carry no readable label, by judging the content.
- Identifies the ad format (photo, video, carousel and so on), which the per-format switches in settings need.
- Is called only for posts that have a call-to-action button and no readable label, plus labeled ads if you have switched an ad format off.
- Responded in a median of 131 ms (95th percentile 183 ms) over 52 live calls on 2026-09-24. Answers are cached for 7 days.

**Claude key.** Claude is Anthropic's model. Get a key at [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys).

- Gives a second opinion on the posts Jev was unsure about, and its verdict overrides Jev's.
- Is called only for close calls: a sponsored score between 0.3 and 0.7, a promotional score between 0.4 and 0.8, or an uncertain format when you have switched a format off.
- Runs in batches of up to 10 posts every 5 minutes, keeps at most the 50 newest posts waiting, and tries each post at most 3 times. One measured batch of 10 posts took 6.8 seconds (2026-12-06).
- Does nothing without a Jev key, because it only reviews Jev's answers.

Each key has a **Test** button with a status light. A failing key shows a red **!** on the toolbar icon.

## Accuracy (measured, not claimed)

Every figure here is a one-off sample from one account, in one region, in English. The September samples were taken with an earlier build and have not been repeated.

- **Screenshot audit, 57 consecutive live posts (2026-09-24).** Claude, the AI model, judged each post from screenshots, separately from the extension's own reading of the page. No human panel was involved.
  - 13 of 13 hidden posts were ads (95% Wilson range 77–100%).
  - 13 of 14 ads were hidden (69–99%).
  - 0 of 43 non-ads were hidden (0–8.2%).
  - The one miss was a friend's share of a "Paid partnership" post. It was fixed and has test fixtures.
- **With Adblock Plus 4.44.1 and uBlock Origin Lite 2026.920.1710 both enabled (2026-09-24).** Adnihilator ran in audit mode, which marks ads without hiding anything. It marked 23 of 81 posts as ads, and all 23 were still visible, so the two blockers had hidden 0 of 23 (0–14.3%). The 23 are the ads Adnihilator found, so an ad it missed would not be counted. We did not test other blockers or other blocker settings, and we did not investigate why these two left the ads in place.
- **Content check with the label ignored, 159 live posts (2026-09-24).** All 31 labeled ads were hidden and no organic post was hidden. Scored with the label ignored, the content check alone would have caught 22 of the 31.
- **Label check, 60 live posts (2026-12-06, current build).** 6 posts were hidden and 54 shown. A separate script found an ad-label word in all 6 hidden posts and in 0 of the 54 shown posts (0–6.6%). This checks labeled ads only.

### Measure it yourself

- **Settings → Open the accuracy dashboard.** It shows posts seen, ad load, leaks (shown, then hidden), suspects (an independent full-label scan found an ad on a shown post), Jev latency and errors, and drift alarms.
- **Settings → Audit mode.** Nothing is hidden. Each post gets a verdict badge with Right/Wrong buttons, and your clicks become ground truth with 95% ranges.
- The telemetry log stays in `chrome.storage.local` for 30 days and is never transmitted.

## Privacy

See [PRIVACY.md](PRIVACY.md). In short:

- Without keys, nothing is sent anywhere.
- With a Jev key, a post is sent to TypeSafe only if it has a call-to-action button and no readable ad label, or if it is a labeled ad and you have switched an ad format off.
- With a Claude key as well, the posts Jev was unsure about are also sent to Anthropic.
- Every other post, such as a friend's photo or a shared link, never leaves your browser.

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

`docs/PRD.md` has the spec and the live-Facebook page findings, each with a fixture in `test/fixtures/feed.html`.

## Limitations

- Every accuracy figure comes from one account, one region and English, and most were taken with an earlier build.
- The label is recognized in 25 spellings of "Sponsored" and 10 of "Ad" across languages. Only English has been tested on a live feed.
- The feed and sponsored Stories cards are covered (Stories on test fixtures only). Reels, Marketplace and Watch ad placements are untested.
- If Facebook changes its page structure, detection can break. The dashboard's drift alarms flag it, but the fix needs a code change.
- A post that carries only a "· Follow" link, with no "Suggested for you" label, is not hidden.

## License

[MIT](LICENSE)
