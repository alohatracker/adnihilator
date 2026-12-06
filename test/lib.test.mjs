import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS, FORMATS, fingerprint, buildJevRequest, toDecision, heuristicDecision,
  classifyWithJev, needsEscalation, decideAction, buildClaudeRequest, parseClaudeResponse, runEscalation, redact,
} from "../src/lib.js";

const baseFeatures = {
  location: "feed", author: "Acme Co", headerLabel: "Sponsored", markers: ["aria:Sponsored"],
  strongSponsorMarker: true, ctaText: ["Shop now"], linkDomains: ["acme.com"],
  media: { images: 1, videos: 0, carouselItems: 0 }, bodyText: "Buy our stuff",
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

// --- fingerprint ---
test("fingerprint is stable for identical features", async () => {
  assert.equal(await fingerprint(baseFeatures), await fingerprint({ ...baseFeatures }));
  assert.match(await fingerprint(baseFeatures), /^[0-9a-f]{16}$/);
});

test("fingerprint changes with every field a classifier is sent (no shared cached verdict for different inputs)", async () => {
  const a = await fingerprint(baseFeatures);
  const changes = [{ author: "Other Co" }, { markers: [], strongSponsorMarker: false }, { hasCtaRole: true },
    { creative: { title: "Half price today", description: "" } }, { bodyText: baseFeatures.bodyText + " now" }];
  for (const c of changes) assert.notEqual(await fingerprint({ ...baseFeatures, ...c }), a, JSON.stringify(c));
  const long = "x".repeat(250);
  assert.notEqual(await fingerprint({ ...baseFeatures, bodyText: long + "A" }), await fingerprint({ ...baseFeatures, bodyText: long + "B" }), "text after character 200 counts");
});

// --- buildJevRequest ---
test("buildJevRequest shape", () => {
  const req = buildJevRequest(baseFeatures);
  assert.equal(req.model, "jev-latest");
  assert.deepEqual(req.state, baseFeatures); // baseFeatures has ad evidence, so redact() is a no-op
  assert.equal(req.questions.is_sponsored.type, "noul");
  assert.equal(req.questions.ad_format.type, "choice");
  for (const f of FORMATS) assert.ok(f in req.questions.ad_format.criteria, `missing criteria for ${f}`);
});

test("buildJevRequest redacts author/bodyText for an organic unit", () => {
  const organic = { ...baseFeatures, strongSponsorMarker: false, ctaText: [], linkDomains: [] };
  const req = buildJevRequest(organic);
  assert.equal(req.state.author, "");
  assert.equal(req.state.bodyText, "");
});

// --- redact ---
test("redact: organic unit clears author and bodyText", () => {
  const organic = { ...baseFeatures, strongSponsorMarker: false, ctaText: [], linkDomains: [] };
  const r = redact(organic);
  assert.equal(r.author, "");
  assert.equal(r.bodyText, "");
});

test("redact: organic unit keeps only label words in headerLabel (no friends' names, places or activity)", () => {
  const organic = { ...baseFeatures, strongSponsorMarker: false, ctaText: [], linkDomains: [], hasCtaRole: false,
    headerLabel: "Pat Doe commented · with Sam Roe · at Joe's Diner · Suggested for you · Follow · 2h" };
  assert.equal(redact(organic).headerLabel, "Suggested for you · Follow");
});

test("redact: a friend's link share (link domain only, no label or ad slot) is blanked; the domain stays", () => {
  const share = { ...baseFeatures, strongSponsorMarker: false, ctaText: [], hasCtaRole: false, linkDomains: ["news.example.com"],
    author: "Pat Example", headerLabel: "with Sam Example · at Joe's Diner", bodyText: "look at this" };
  const r = redact(share);
  assert.deepEqual([r.author, r.headerLabel, r.bodyText], ["", "", ""]);
  assert.deepEqual(r.linkDomains, ["news.example.com"]);
});

test("redact: ad unit keeps author and bodyText", () => {
  const r = redact(baseFeatures);
  assert.equal(r.author, baseFeatures.author);
  assert.equal(r.bodyText, baseFeatures.bodyText);
});

// --- toDecision ---
test("toDecision maps a Jev response", () => {
  const decision = toDecision({
    model: "jev-1.13.0",
    answers: { is_sponsored: { type: "noul", noul: 0.97 }, is_promotional: { type: "noul", noul: 0.9 }, ad_format: { type: "choice", choice: "feed_photo", confidence: 0.81 } },
  });
  assert.deepEqual(decision, { isSponsored: 0.97, promo: 0.9, format: "feed_photo", formatConfidence: 0.81, source: "jev", model: "jev-1.13.0" });
});

test("toDecision throws on malformed noul", () => {
  assert.throws(
    () => toDecision({ model: "m", answers: { is_sponsored: { noul: "high" }, ad_format: { choice: "feed_photo", confidence: 0.8 } } }),
    /malformed Jev response/
  );
});

test("toDecision throws on choice outside FORMATS", () => {
  assert.throws(
    () => toDecision({ model: "m", answers: { is_sponsored: { noul: 0.9 }, ad_format: { choice: "not_a_format", confidence: 0.8 } } }),
    /malformed Jev response/
  );
});

test("toDecision throws on malformed confidence", () => {
  assert.throws(
    () => toDecision({ model: "m", answers: { is_sponsored: { noul: 0.9 }, ad_format: { choice: "feed_photo", confidence: "high" } } }),
    /malformed Jev response/
  );
});

// --- heuristicDecision ---
test("heuristicDecision: strong marker -> high isSponsored", () => {
  const d = heuristicDecision({ ...baseFeatures, strongSponsorMarker: true, headerLabel: "Sponsored" });
  assert.equal(d.isSponsored, 0.99);
  assert.equal(d.format, "other");
  assert.equal(d.source, "heuristic");
});

test("heuristicDecision: no marker, suggested label -> low isSponsored, suggested_post", () => {
  const d = heuristicDecision({ ...baseFeatures, strongSponsorMarker: false, headerLabel: "Suggested for you" });
  assert.equal(d.isSponsored, 0.01);
  assert.equal(d.format, "suggested_post");
});

test("heuristicDecision: localized suggested labels map to suggested_post", () => {
  for (const label of ["Sugerido para ti", "Vorgeschlagen für dich", "Suggéré pour vous", "Suggerito per te", "Voor jou"]) {
    const d = heuristicDecision({ ...baseFeatures, strongSponsorMarker: false, headerLabel: label });
    assert.equal(d.format, "suggested_post", `expected suggested_post for "${label}"`);
  }
});

// --- decideAction truth table ---
test("decideAction: allow match wins over everything", () => {
  const settings = { ...DEFAULT_SETTINGS, allow: ["acme"] };
  const decision = { isSponsored: 0.99, format: "feed_photo" };
  assert.equal(decideAction(decision, baseFeatures, settings), "show");
});

test("decideAction: block match hides even a low-confidence unit", () => {
  const settings = { ...DEFAULT_SETTINGS, block: ["acme"] };
  const decision = { isSponsored: 0.01, format: "other" };
  assert.equal(decideAction(decision, baseFeatures, settings), "hide");
});

test("decideAction: sponsored above threshold hides", () => {
  const settings = { ...DEFAULT_SETTINGS, threshold: 0.7 };
  const decision = { isSponsored: 0.8, format: "feed_photo" };
  assert.equal(decideAction(decision, baseFeatures, settings), "hide");
});

test("decideAction: sponsored but format disabled shows", () => {
  const settings = { ...DEFAULT_SETTINGS, threshold: 0.7, formats: { ...DEFAULT_SETTINGS.formats, feed_photo: false } };
  const decision = { isSponsored: 0.8, format: "feed_photo" };
  assert.equal(decideAction(decision, baseFeatures, settings), "show");
});

test("decideAction: suggested_post hidden only when hideSuggested is on", () => {
  const decision = { isSponsored: 0.1, format: "suggested_post" };
  assert.equal(decideAction(decision, baseFeatures, { ...DEFAULT_SETTINGS, hideSuggested: false }), "show");
  assert.equal(decideAction(decision, baseFeatures, { ...DEFAULT_SETTINGS, hideSuggested: true }), "hide");
});

test("decideAction: collapse setting changes hide-mode to collapse", () => {
  const settings = { ...DEFAULT_SETTINGS, threshold: 0.7, collapse: true };
  const decision = { isSponsored: 0.8, format: "feed_photo" };
  assert.equal(decideAction(decision, baseFeatures, settings), "collapse");
});

// --- needsEscalation ---
test("needsEscalation: false for non-jev source", () => {
  assert.equal(needsEscalation({ source: "heuristic", isSponsored: 0.5, formatConfidence: 0, format: "other" }), false);
});

test("needsEscalation: true when isSponsored is near 0.5", () => {
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.55, formatConfidence: 0.9, format: "feed_photo" }), true);
});

// Cost: Claude only where its answer can change the action. A confident ad is hidden whatever its format.
test("needsEscalation: a confident ad never goes to Claude with default settings (any format, any format confidence)", () => {
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.98, formatConfidence: 0.9, format: "other" }, {}, DEFAULT_SETTINGS), false);
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.98, formatConfidence: 0.2, format: "feed_photo" }, {}, DEFAULT_SETTINGS), false);
});

test("needsEscalation: format doubt on an ad goes to Claude only when the user switched a format off", () => {
  const off = { ...DEFAULT_SETTINGS, formats: { ...DEFAULT_SETTINGS.formats, reels: false } };
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.98, formatConfidence: 0.3, format: "feed_video" }, {}, off), true);
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.98, formatConfidence: 0.9, format: "feed_video" }, {}, off), false);
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.1, formatConfidence: 0.3, format: "other" }, {}, off), false); // not an ad: format moot
});

test("needsEscalation: false for a confident clear-cut decision", () => {
  assert.equal(needsEscalation({ source: "jev", isSponsored: 0.95, formatConfidence: 0.9, format: "feed_photo" }), false);
});

// --- classifyWithJev ---
test("classifyWithJev retries on 429 then succeeds", async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    if (calls === 1) return jsonResponse({}, 429);
    return jsonResponse({ model: "jev-1.13.0", answers: { is_sponsored: { noul: 0.9 }, is_promotional: { noul: 0.1 }, ad_format: { choice: "feed_photo", confidence: 0.8 } } }, 200);
  };
  const decision = await classifyWithJev(baseFeatures, "key", fetchFn, 1);
  assert.equal(calls, 2);
  assert.equal(decision.isSponsored, 0.9);
});

test("classifyWithJev throws on 401 without retrying", async () => {
  let calls = 0;
  const fetchFn = async () => { calls++; return jsonResponse({}, 401); };
  await assert.rejects(() => classifyWithJev(baseFeatures, "key", fetchFn, 1));
  assert.equal(calls, 1);
});

test("classifyWithJev gives up after exhausting retries", async () => {
  let calls = 0;
  const fetchFn = async () => { calls++; return jsonResponse({}, 529); };
  await assert.rejects(() => classifyWithJev(baseFeatures, "key", fetchFn, 1));
  assert.equal(calls, 3); // initial + 2 retries
});

// --- buildClaudeRequest ---
test("buildClaudeRequest schema/headers", () => {
  const req = buildClaudeRequest([{ fp: "abc123", features: baseFeatures, decision: { isSponsored: 0.5 } }]);
  assert.equal(req.model, "claude-opus-5-5");
  assert.equal(req.max_tokens, 16000);
  assert.equal(req.output_config.effort, "low");
  assert.equal(req.output_config.format.type, "json_schema");
  const schema = req.output_config.format.schema;
  assert.deepEqual(schema.required, ["items"]);
  assert.equal(schema.additionalProperties, false);
  const itemSchema = schema.properties.items.items;
  assert.deepEqual(itemSchema.required.sort(), ["fp", "format", "is_sponsored", "new_unit", "note"].sort());
  assert.equal(itemSchema.additionalProperties, false);
  assert.deepEqual(itemSchema.properties.format.enum, FORMATS);
  assert.equal(req.messages.length, 1);
  assert.ok(req.messages[0].content.includes("abc123"));
});

test("buildClaudeRequest redacts item features for organic units", () => {
  const organic = { ...baseFeatures, strongSponsorMarker: false, ctaText: [], linkDomains: [] };
  const req = buildClaudeRequest([{ fp: "abc123", features: organic, decision: { isSponsored: 0.5 } }]);
  assert.ok(!req.messages[0].content.includes(baseFeatures.author));
});

// --- parseClaudeResponse ---
test("parseClaudeResponse extracts items from the first text block", () => {
  const resp = {
    stop_reason: "end_turn",
    content: [
      { type: "thinking", thinking: "..." },
      { type: "text", text: JSON.stringify({ items: [{ fp: "abc", is_sponsored: true, format: "feed_photo", new_unit: false, note: "" }] }) },
    ],
  };
  const items = parseClaudeResponse(resp);
  assert.equal(items.length, 1);
  assert.equal(items[0].fp, "abc");
});

test("parseClaudeResponse throws on refusal", () => {
  assert.throws(() => parseClaudeResponse({ stop_reason: "refusal", content: [] }));
});

// --- runEscalation ---
test("runEscalation posts to Anthropic and returns parsed items", async () => {
  let seenUrl, seenHeaders;
  const fetchFn = async (url, opts) => {
    seenUrl = url;
    seenHeaders = opts.headers;
    return jsonResponse({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ items: [{ fp: "abc", is_sponsored: true, format: "feed_photo", new_unit: true, note: "new pattern" }] }) }],
    });
  };
  const items = await runEscalation([{ fp: "abc", features: baseFeatures, decision: { isSponsored: 0.5 } }], "sk-key", fetchFn);
  assert.equal(seenUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(seenHeaders["x-api-key"], "sk-key");
  assert.equal(seenHeaders["anthropic-version"], "2023-06-01");
  assert.equal(items[0].new_unit, true);
});

test("runEscalation throws on non-2xx", async () => {
  const fetchFn = async () => jsonResponse({}, 500);
  await assert.rejects(() => runEscalation([], "sk-key", fetchFn));
});

test("testKey: no key → ok null; jev success reports model; 401 → invalid key", async () => {
  const { testKey } = await import("../src/lib.js");
  assert.equal((await testKey("jev", "")).ok, null);
  const okJev = async () => new Response(JSON.stringify({ model: "jev-1.13.0", answers: { is_sponsored: { type: "noul", noul: 0.9 }, is_promotional: { type: "noul", noul: 0.9 }, ad_format: { type: "choice", choice: "feed_photo", confidence: 0.8 } } }), { status: 200 });
  const r = await testKey("jev", "k", okJev);
  assert.equal(r.ok, true);
  assert.match(r.msg, /connected · jev-1\.13\.0/);
  const r401 = await testKey("claude", "bad", async () => new Response("{}", { status: 401 }));
  assert.equal(r401.ok, false);
  assert.equal(r401.msg, "invalid key (401)");
});

test("buildJevRequest asks the content-only is_promotional question alongside is_sponsored", async () => {
  const { buildJevRequest } = await import("../src/lib.js");
  const q = buildJevRequest({ strongSponsorMarker: true, ctaText: [], linkDomains: [], author: "A", bodyText: "b", creative: { title: "t", description: "d" } }).questions;
  assert.equal(q.is_promotional.type, "noul");
  assert.match(q.is_promotional.instructions.premise, /Ignore whether the post shows an 'Ad'/);
  assert.ok(q.is_sponsored && q.ad_format);
});

test("toDecision carries promo; missing promo is malformed", async () => {
  const { toDecision } = await import("../src/lib.js");
  const base = { model: "m", answers: { is_sponsored: { noul: 0.1 }, is_promotional: { noul: 0.85 }, ad_format: { choice: "feed_photo", confidence: 0.9 } } };
  assert.equal(toDecision(base).promo, 0.85);
  assert.throws(() => toDecision({ ...base, answers: { ...base.answers, is_promotional: undefined } }), /malformed/);
});

test("promo backstop: hides label-less ad-slot promo posts only", async () => {
  const { decideAction, DEFAULT_SETTINGS: S } = await import("../src/lib.js");
  const d = (promo) => ({ isSponsored: 0.1, promo, format: "feed_photo", formatConfidence: 0.9, source: "jev" });
  const f = (o) => ({ strongSponsorMarker: false, hasCtaRole: true, author: "Brand", linkDomains: [], ...o });
  assert.equal(decideAction(d(0.9), f(), S), "hide");                              // no label, ad CTA slot, promotional
  assert.equal(decideAction(d(0.9), f({ hasCtaRole: false }), S), "show");         // promotional but no ad slot (organic business post)
  assert.equal(decideAction(d(0.9), f({ hasCtaRole: false, ctaText: ["Shop now"] }), S), "hide"); // rendered CTA button counts as ad slot
  assert.equal(decideAction(d(0.9), f({ hasCtaRole: false, linkDomains: ["news.com"] }), S), "show"); // link share alone does not
  assert.equal(decideAction(d(0.5), f(), S), "show");                              // below promoThreshold
  assert.equal(decideAction(d(0.9), f(), { ...S, promoBackstop: false }), "show"); // backstop off
  assert.equal(decideAction({ ...d(0.9), promo: undefined }, f(), S), "show");     // cached pre-promo decision
});

test("needsEscalation: label-less ad-slot post with middling promo goes to Claude", async () => {
  const { needsEscalation } = await import("../src/lib.js");
  const dec = { source: "jev", isSponsored: 0.05, promo: 0.6, format: "feed_photo", formatConfidence: 0.9 };
  assert.equal(needsEscalation(dec, { strongSponsorMarker: false, hasCtaRole: true }), true);
  assert.equal(needsEscalation(dec, { strongSponsorMarker: false, hasCtaRole: false }), false);
});

test("redact blanks creative too when there is no ad evidence; hasCtaRole counts as evidence", async () => {
  const { redact } = await import("../src/lib.js");
  const org = { strongSponsorMarker: false, hasCtaRole: false, ctaText: [], linkDomains: [], author: "Friend", bodyText: "x", creative: { title: "Photos from Friend's post", description: "" } };
  assert.deepEqual(redact(org).creative, { title: "", description: "" });
  assert.equal(redact(org).author, "");
  assert.equal(redact({ ...org, hasCtaRole: true }).author, "Friend");
});

test("wilson: honest bounds on small samples", async () => {
  const { wilson } = await import("../src/lib.js");
  const z = wilson(0, 128);
  assert.equal(z.p, 0); assert.ok(z.hi > 0.028 && z.hi < 0.03);
  const a = wilson(31, 31);
  assert.ok(a.lo > 0.88 && a.lo < 0.9);
  assert.equal(wilson(0, 0).p, null);
});

test("summarize: posts/hidden/leaks/human confusion matrix", async () => {
  const { summarize } = await import("../src/lib.js");
  const t = Date.now();
  const ev = [
    { t, k: "d", fp: "a", act: "hide", src: "jev", lbl: true, ms: 400 },
    { t, k: "d", fp: "b", act: "show", src: "jev", lbl: false, ms: 600 },
    { t, k: "d", fp: "c", act: "show", src: "jev", lbl: false, cache: true },
    { t, k: "d", fp: "c2", re: true, act: "hide", src: "jev", lbl: true, ms: 500 },
    { t, k: "l", fp: "c2", shownMs: 3000, seen: true },
    { t, k: "h", fp: "a", act: "hide", ok: true },
    { t, k: "h", fp: "b", act: "show", ok: false },
    { t, k: "h", fp: "b", act: "show", ok: true }, // re-labelled: last verdict wins
    { t, k: "e", src: "jev", code: "429" },
    { t: t - 10 * 3600000, k: "d", fp: "old", act: "hide", src: "jev" }, // outside window
  ];
  const s = summarize(ev, t - 3600000);
  assert.equal(s.posts, 3); // re-sends aren't new posts
  assert.equal(s.hidden, 2);
  assert.equal(s.labelled, 2);
  assert.deepEqual([s.human.tp, s.human.fp, s.human.tn, s.human.fn], [1, 0, 1, 0]);
  assert.equal(s.leaks.seen, 1);
  assert.equal(s.jev.calls, 3); assert.equal(s.jev.errors, 1);
  assert.equal(s.sources.cache, 1);
});

test("alerts: fire on label drift, header drift, discovery drift, misses", async () => {
  const { summarize, alerts } = await import("../src/lib.js");
  const t = Date.now();
  const ev = Array.from({ length: 70 }, (_, i) => ({ t, k: "d", fp: "p" + i, act: "show", src: "jev", lbl: false, ms: 300 }));
  ev.push({ t, k: "hb", posts: 30, tagged: 10, sent: 30, noLabel: 25 }, { t, k: "s", fp: "p1", why: "shadow" });
  const msgs = alerts(summarize(ev)).map((a) => a.msg).join("\n");
  assert.match(msgs, /No ad labels read in 70 posts/);
  assert.match(msgs, /no readable header/);
  assert.match(msgs, /Only 33% of on-page posts/);
  assert.match(msgs, /main reader missed/);
  const healthy = [...ev.slice(0, 50), ...Array.from({ length: 12 }, (_, i) => ({ t, k: "d", fp: "ad" + i, act: "hide", src: "jev", lbl: true }))];
  assert.equal(alerts(summarize(healthy)).length, 0);
});

test("summarize: a re-checked post is one post, so hidden and labelled never exceed posts; enforcer hides are counted", async () => {
  const { summarize } = await import("../src/lib.js");
  const t = Date.now();
  const s = summarize([
    { t, k: "d", id: "p-1", fp: "a", act: "show", src: "heuristic", lbl: true },
    { t, k: "d", id: "p-1", fp: "b", re: true, act: "hide", src: "heuristic", lbl: true },
    { t, k: "d", id: "p-1", fp: "c", re: true, act: "hide", src: "heuristic", lbl: true },
    { t, k: "d", id: "p-2", fp: "d", act: "show", src: "heuristic", lbl: false },
    { t, k: "s", fp: "d", why: "labelledby", enf: true },
  ]);
  assert.deepEqual([s.posts, s.hidden, s.labelled], [2, 2, 1]);
  assert.deepEqual(s.hourly.map((h) => [h.posts, h.hidden, h.labelled]), [[2, 2, 1]]);
});
