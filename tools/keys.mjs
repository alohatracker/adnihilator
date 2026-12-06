// API keys for local tools: the key saved in Adnihilator's settings in the user's Main Chrome profile (the one the
// extension really uses), else the env var (CI, other machines). Browser first, so a stale env var can't shadow a new key. Read in memory only, never copied or printed.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Chrome derives an unpacked extension's ID from the folder it was loaded from (the packaged copy, fb-ad-killer/):
// SHA-256 of the path as UTF-16, first 32 hex digits written as a-p. Computed, so it is right for any clone.
export const extId = (dir) => [...createHash('sha256').update(Buffer.from(dir, 'utf16le')).digest('hex').slice(0, 32)].map((c) => 'abcdefghijklmnop'[parseInt(c, 16)]).join('');
const EXT_ID = extId(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fb-ad-killer'));
const DIR = process.env.FBAK_EXT_STORAGE ||
  path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/User Data/Default/Local Extension Settings', EXT_ID);

// chrome.storage.local is a LevelDB: recent writes in *.log (write batches), older ones in *.ldb tables whose blocks are
// snappy-compressed. Minimal read-only reader: collect every write of one key, keep the highest sequence number.
function varint(b, p) { let v = 0, s = 0, x; do { x = b[p.i++]; v += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return v; }

function snappy(src) {
  const p = { i: 0 }, out = Buffer.alloc(varint(src, p)); let o = 0;
  while (p.i < src.length) {
    const tag = src[p.i++], t = tag & 3;
    if (t === 0) {
      let len = tag >> 2;
      if (len >= 60) { const n = len - 59; len = src.readUIntLE(p.i, n); p.i += n; }
      len++; src.copy(out, o, p.i, p.i + len); p.i += len; o += len;
    } else {
      let len, off;
      if (t === 1) { len = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[p.i++]; }
      else if (t === 2) { len = (tag >> 2) + 1; off = src.readUInt16LE(p.i); p.i += 2; }
      else { len = (tag >> 2) + 1; off = src.readUInt32LE(p.i); p.i += 4; }
      for (let k = 0; k < len; k++, o++) out[o] = out[o - off]; // byte-wise: copies may overlap
    }
  }
  return out;
}

function blockEntries(blk) { // [key, value] pairs of one table block
  const n = blk.readUInt32LE(blk.length - 4), end = blk.length - 4 - 4 * n, out = [], p = { i: 0 };
  let key = Buffer.alloc(0);
  while (p.i < end) {
    const shared = varint(blk, p), unshared = varint(blk, p), vlen = varint(blk, p);
    key = Buffer.concat([key.subarray(0, shared), blk.subarray(p.i, p.i + unshared)]); p.i += unshared;
    out.push([key, blk.subarray(p.i, p.i + vlen)]); p.i += vlen;
  }
  return out;
}

function readBlock(f, hb, p) { // block handle (varints in hb at p) -> decoded block contents of file f
  const off = varint(hb, p), size = varint(hb, p), raw = f.subarray(off, off + size);
  return f[off + size] === 1 ? snappy(raw) : raw;
}

function fromTable(f, want, hits) {
  const p = { i: f.length - 48 }; // footer: metaindex handle, index handle, padding, magic
  varint(f, p); varint(f, p);
  for (const [, handle] of blockEntries(readBlock(f, f, p))) { // index block: values are data-block handles
    for (const [ik, v] of blockEntries(readBlock(f, handle, { i: 0 }))) {
      const uk = ik.subarray(0, ik.length - 8), tag = ik.readBigUInt64LE(ik.length - 8); // internal key: user key + seq<<8|type
      if (uk.toString('latin1') === want) hits.push({ seq: tag >> 8n, del: (tag & 0xffn) === 0n, v });
    }
  }
}

function fromLog(f, want, hits) {
  const recs = []; let cur = [];
  for (let blk = 0; blk < f.length; blk += 32768) { // physical records never cross a 32 KiB block
    let i = blk; const end = Math.min(blk + 32768, f.length);
    while (i + 7 <= end) {
      const len = f.readUInt16LE(i + 4), type = f[i + 6], data = f.subarray(i + 7, i + 7 + len); i += 7 + len;
      if (type === 0 && len === 0) break; // zero padding
      if (type === 1) recs.push(data); else if (type === 2) cur = [data]; else if (type === 3) cur.push(data); else if (type === 4) { cur.push(data); recs.push(Buffer.concat(cur)); }
    }
  }
  for (const r of recs) { // write batch: seq(8) count(4) then [type, key, value?]
    if (r.length < 12) continue;
    let seq = r.readBigUInt64LE(0); const count = r.readUInt32LE(8), p = { i: 12 };
    for (let k = 0; k < count && p.i < r.length; k++, seq++) {
      const type = r[p.i++], kl = varint(r, p), key = r.subarray(p.i, p.i + kl).toString('latin1'); p.i += kl;
      let v = null; if (type === 1) { const vl = varint(r, p); v = r.subarray(p.i, p.i + vl); p.i += vl; }
      if (key === want) hits.push({ seq, del: type === 0, v });
    }
  }
}

// Newest stored value of a chrome.storage.local key, parsed; undefined if absent, deleted or unreadable.
export function stored(want) {
  const hits = [];
  let files; try { files = fs.readdirSync(DIR).filter((f) => /\.(log|ldb)$/.test(f)); } catch { return undefined; }
  for (const f of files) {
    try {
      const buf = fs.readFileSync(path.join(DIR, f));
      if (f.endsWith('.log')) fromLog(buf, want, hits); else fromTable(buf, want, hits);
    } catch { /* file being written or compacted away: skip */ }
  }
  const last = hits.sort((a, b) => (a.seq < b.seq ? -1 : 1)).at(-1);
  if (!last || last.del) return undefined;
  try { return JSON.parse(last.v.toString('utf8')); } catch { return undefined; }
}
const fromBrowser = (field) => String(stored('settings')?.[field] || '').trim();

export const claudeKey = () => fromBrowser('claudeKey') || process.env.FBAK_CLAUDE_KEY || '';
export const jevKey = () => fromBrowser('jevKey') || process.env.TYPESAFE_API_KEY || '';
