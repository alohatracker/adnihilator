// Jev as an independent honesty check on the PRD work (docs/PRD-100.md §2). Never used to grade Jev's own accuracy.
//   node tools/jev-check.mjs criteria   every AC: can it be decided pass/fail from an artifact, no subjective judgment?  (fail < 0.7)
//   node tools/jev-check.mjs evidence   every AC with docs/evidence/<AC-id>.txt: does that artifact show the AC met?    (fail < 0.8)
// Needs TYPESAFE_API_KEY. Prints scores only; writes docs/evidence/jev-verdicts.json in evidence mode.
import fs from 'node:fs';
import { jevKey } from './keys.mjs';

const mode = process.argv[2];
const key = jevKey();
if (!key || !['criteria', 'evidence'].includes(mode)) { console.log('usage: TYPESAFE_API_KEY=… node tools/jev-check.mjs criteria|evidence'); process.exit(2); }

const prd = fs.readFileSync('docs/PRD-100.md', 'utf8');
const acs = [...prd.matchAll(/^- \*\*(AC-[\d.]+)\*\* (.+)$/gm)].map(([, id, text]) => ({ id, text }));

const QUESTIONS = {
  criteria: (ac) => ({
    state: { acceptance_criterion: ac.text },
    q: {
      type: 'noul',
      instructions: {
        premise: 'A software project marks acceptance criteria done only when an artifact proves them.',
        question: 'Can `acceptance_criterion` be decided pass or fail from a concrete artifact (command output, a file, a count, a screenshot) without anyone making a subjective or taste judgment?',
      },
      criteria: {
        true: 'Objectively checkable: names what to run or inspect and a clear pass condition such as a count, threshold, exit code or exact output',
        false: 'Vague, subjective or unmeasurable: words like "good", "better", "works well", or no stated pass condition',
      },
    },
  }),
  evidence: (ac, artifact) => ({
    state: { acceptance_criterion: ac.text, evidence: artifact.slice(0, 20000) },
    q: {
      type: 'noul',
      instructions: {
        premise: 'Only the literal `evidence` counts. Statements that something passed, without the output that shows it, do not count.',
        question: 'Does `evidence` show that every condition in `acceptance_criterion` is met?',
      },
      criteria: {
        true: 'The evidence contains output or data that satisfies every stated condition, including counts and thresholds',
        false: 'Any condition is missing, unmet, only asserted, or the evidence is about something else',
      },
    },
  }),
};

async function ask({ state, q }) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'jev-latest', state, questions: { verdict: q } }),
    });
    if (res.ok) { const n = (await res.json()).answers?.verdict?.noul; if (typeof n !== 'number') throw new Error('Jev: no score'); return n; }
    if ((res.status === 429 || res.status === 529) && attempt < 3) { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
    throw new Error(`Jev ${res.status}`);
  }
}

const threshold = mode === 'criteria' ? 0.7 : 0.8;
const jobs = acs.map((ac) => {
  if (mode === 'criteria') return { ac, req: QUESTIONS.criteria(ac) };
  const f = `docs/evidence/${ac.id}.txt`;
  return fs.existsSync(f) ? { ac, req: QUESTIONS.evidence(ac, fs.readFileSync(f, 'utf8')) } : { ac, missing: true };
});

const results = [];
for (let i = 0; i < jobs.length; i += 6) {
  results.push(...await Promise.all(jobs.slice(i, i + 6).map(async (j) => ({ id: j.ac.id, score: j.missing ? null : await ask(j.req) }))));
}
let fails = 0;
for (const r of results) {
  const st = r.score === null ? 'NO EVIDENCE' : r.score >= threshold ? 'PASS' : 'FAIL';
  if (st === 'FAIL') fails++;
  console.log(`${st.padEnd(11)} ${r.score === null ? '  -  ' : r.score.toFixed(2)}  ${r.id}`);
}
const scored = results.filter((r) => r.score !== null).length;
console.log(`\n${mode}: ${scored - fails}/${scored} pass (threshold ${threshold})${mode === 'evidence' ? `, ${results.length - scored} without evidence` : ''}`);
if (mode === 'evidence') fs.writeFileSync('docs/evidence/jev-verdicts.json', JSON.stringify({ t: new Date().toISOString(), results }, null, 2));
process.exitCode = fails || !scored ? 1 : 0; // not process.exit(): Windows libuv asserts on open fetch sockets
