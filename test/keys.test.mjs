// tools/keys.mjs reads the extension's LevelDB log: newest write of "settings" wins, a delete clears it, the env var is only a fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbak-keys-'));
process.env.FBAK_EXT_STORAGE = dir;
delete process.env.FBAK_CLAUDE_KEY;
const { claudeKey, stored } = await import('../tools/keys.mjs');

const v = (n) => Buffer.from([n]); // varints < 128
function batch(seq, ops) { // ops: [key, value|null]
  const head = Buffer.alloc(12); head.writeBigUInt64LE(BigInt(seq)); head.writeUInt32LE(ops.length, 8);
  return Buffer.concat([head, ...ops.flatMap(([k, val]) => val === null
    ? [v(0), v(k.length), Buffer.from(k)]
    : [v(1), v(k.length), Buffer.from(k), v(Buffer.byteLength(val)), Buffer.from(val)])]);
}
function log(...batches) { // each batch as one FULL physical record (fits one 32 KiB block here)
  return Buffer.concat(batches.map((b) => { const h = Buffer.alloc(7); h.writeUInt16LE(b.length, 4); h[6] = 1; return Buffer.concat([h, b]); }));
}

test('newest settings write wins; older and unrelated keys ignored', () => {
  fs.writeFileSync(path.join(dir, '000003.log'), log(
    batch(5, [['settings', '{"claudeKey":"old"}']]),
    batch(9, [['stats', '{"seen":1}'], ['settings', '{"claudeKey":" new "}']]),
  ));
  assert.equal(claudeKey(), 'new');
  assert.deepEqual(stored('stats'), { seen: 1 });
  process.env.FBAK_CLAUDE_KEY = 'stale-env';
  assert.equal(claudeKey(), 'new'); // saved key beats a stale env var
});

test('a later delete clears the key; a missing folder gives empty', () => {
  fs.appendFileSync(path.join(dir, '000003.log'), log(batch(12, [['settings', null]])));
  assert.equal(claudeKey(), 'stale-env'); // nothing saved: env fallback
  delete process.env.FBAK_CLAUDE_KEY;
  fs.rmSync(dir, { recursive: true });
  assert.equal(claudeKey(), '');
});
