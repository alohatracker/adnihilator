# Chrome Web Store Listing — Adnihilator

> Last Updated: 2026-11-03

Format follows Google's `chrome-extensions` skill template (github.com/GoogleChrome/modern-web-guidance-src). `npm run preflight` checks this file.

## Store Listing

**Extension Name**
Adnihilator
<!-- Must match manifest.json "name". Renamed from "FB Ad Killer" on 2026-09-28 to avoid Meta's "FB" mark. -->

**Short Description**
Hides ads in your Facebook feed, including unlabeled ones, with an AI verdict on each post.

**Detailed Description**
Removes ads from your Facebook news feed, including promotions that carry no readable ad label.

FEATURES
• Hides sponsored posts, including "Ad", "Sponsored" and "Paid partnership" posts, and branded posts your friends share
• Skips sponsored Stories cards
• Catches promotions even when Facebook hides or scrambles the ad label, by judging what the post is selling
• Optional second opinion on borderline posts
• Optional: open your news feed sorted newest first
• Accuracy dashboard: see what was hidden, how fast, and get an alert if Facebook changes its page
• Audit mode: mark each verdict right or wrong and see precision and recall with 95% ranges

HOW TO USE
1. Install. The settings page opens.
2. Paste your TypeSafe (Jev) API key and press Test. The light turns green.
3. Optional: add an Anthropic API key for second opinions on borderline posts.
4. Browse Facebook. Ads disappear as you scroll.

Without keys, it still hides posts that carry Facebook's own ad labels.

PRIVACY
There is no server, no analytics and no tracking. Post text is sent only to the API providers you configure, and only for posts with ad evidence. Other posts have the name, text and ad fields blanked before sending; link domains, media counts and label words remain. Settings, the verdict cache and the accuracy log stay on your device.

PERMISSIONS
• "Read and change your data on facebook.com": read feed posts and hide the ads. No other site is accessed.
• Access to api.typesafe.ai and api.anthropic.com: send a post to the classifiers you configured only when it has an ad button and no readable ad label (borderline ones go on to Claude); a post with no ad evidence is never sent.

In one test on a live feed with Adblock Plus and uBlock Origin Lite both enabled (2026-09-24), this extension identified 23 ads among 81 posts, and those two extensions had hidden none of them.

Version 0.1.0: first release.

**Category**
Social & Communication

**Single Purpose**
Cleans up the Facebook news feed by hiding ads and sponsored posts.

**Primary Language**
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon | 128×128 PNG | ✅ Ready | `icons/icon-128.png` |
| Screenshot 1 | 1280×800 | ✅ Ready | `store/1-audit-verdicts.png` |
| Screenshot 2 | 1280×800 | ✅ Ready | `store/3-settings.png` |
| Screenshot 3 | 1280×800 | ✅ Ready | `store/4-accuracy-dashboard.png` |
| Small Promo Tile | 440×280 | ✅ Ready | `store/promo-440x280.png` |

### Screenshot Notes
All screenshots come from the fictional test feed (`test/fixtures/feed.html`), never a real user's feed. Regenerate them with `npm run store-shots` after any UI change.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| storage | permissions | Saves the user's settings and API keys, a 7-day cache of post verdicts so a post isn't re-classified on every visit, and the 30-day local accuracy log shown on the dashboard. |
| alarms | permissions | Every 5 minutes, sends borderline posts to the optional Claude reviewer in one batch instead of one request per post. |
| scripting | permissions | When the extension is installed or updated, Chrome cuts off its copy running in Facebook tabs that are already open, so new posts there would go unchecked until the user refreshed. The extension re-attaches its own packaged content script to those open Facebook tabs. No other scripts are injected. |
| https://*.facebook.com/* | host_permissions | Lets the extension re-attach its packaged content script to Facebook tabs that are already open after an install or update (see scripting). It covers the same site as the content script, so no new site access is added. |
| unlimitedStorage | permissions | Heavy Facebook users build a verdict cache and accuracy log larger than the 10 MB default. Without it, old verdicts are evicted and posts get re-classified. |
| https://api.typesafe.ai/* | host_permissions | Sends a post to the TypeSafe (Jev) classifier the user configured only when the rules cannot decide it (an ad button with no readable ad label, or a labelled ad when the user switched a format off). Posts with no ad evidence are never sent. |
| https://api.anthropic.com/* | host_permissions | Optional: sends borderline posts to the Claude API the user configured for a second opinion. |
| https://*.facebook.com/* | content_scripts | Reads feed posts on facebook.com to find ads, hides them, and optionally opens the newest-first feed view. No other site is accessed. |

Remote code: none. All JavaScript ships in the package. The APIs return JSON verdicts only.

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** Yes: website content and the user's own API keys, only when the user supplies keys.

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | Yes (author names on posts with ad evidence, which can be a friend) | Yes, to TypeSafe and optionally Anthropic | Classify whether the post is an ad | Only those user-configured providers, as processors |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | Yes (the user's own API keys) | Only to the key's issuer, on each request | Authenticate to the user's chosen classifier | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No | No | — | No |
| User activity | No (the accuracy log never leaves the device) | No | — | No |
| Website content | Yes (every post: link domains, media counts, label words; posts with ad evidence also: author, up to 300 characters of text, ad text) | Yes, to TypeSafe and optionally Anthropic | Classify whether the post is an ad | Only those user-configured providers, as processors |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL**
https://alohatracker.github.io/ad-killer-privacy/
Hosted copy of `PRIVACY.md`, from the repo alohatracker/ad-killer-privacy. Republish it there whenever PRIVACY.md changes; `npm run preflight` fetches the URL and checks that it matches.

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name**: set in the developer account
**Contact Email**: required. Use a monitored address in the developer account; Google sends takedown and policy notices there.
**Support URL / Email**: the listing's support tab
**Homepage URL**: none yet

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 0.1.0 | 2026-09-28 | First release: feed ad hiding with Jev classification, label-blind promo backstop, optional Claude review, newest-first feed option, accuracy dashboard, audit mode | Draft |

## Review Notes

### Known Issues / Limitations
- **Trademark:** renamed from "FB Ad Killer" to "Adnihilator" (2026-09-28) so the name uses no Meta mark. "Facebook" appears only descriptively in the description.
- Accuracy has been measured on one account, in one region, in English: 57-post visual audit, recall 69–99%.
- Feed ads are measured live. Sponsored Stories cards are skipped automatically; this is tested on fixtures and was checked live for no false skips on friends' stories, but no live story ad has been served to the test account yet. Reels and Marketplace ads are untested.
- **Newest first:** reviewers may ask whether it fits the single purpose. It serves the same goal (a cleaner feed) and can be switched off in settings.

### Rejection History
None yet.
