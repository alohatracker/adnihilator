// Builds dist/adnihilator-<version>.zip and the fb-ad-killer/ unpacked copy from HEAD, not the working tree, so what ships
// is byte-for-byte what CI tested. The unpacked manifest carries version_name <version>+<sha>: chrome://extensions shows it,
// which is how a deploy proves which commit is running. The zip stays exactly the commit.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHIP = ['manifest.json', 'src', 'icons'];
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 1 << 26 });
const archive = (fmt) => git('-c', 'core.autocrlf=false', 'archive', `--format=${fmt}`, 'HEAD', ...SHIP); // autocrlf would put CRLF in the archive

const dirty = git('status', '--porcelain', '--', ...SHIP).toString().trim();
if (dirty) { console.error(`commit first, these would not ship:\n${dirty}`); process.exit(1); }

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const sha = git('rev-parse', '--short', 'HEAD').toString().trim();

// Replace wholesale so deleted files don't linger; dist too, so an older zip can't be uploaded by mistake.
const unpacked = path.join(root, 'fb-ad-killer');
fs.rmSync(unpacked, { recursive: true, force: true });
fs.mkdirSync(unpacked);
execFileSync(process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar', ['-xf', '-', '-C', unpacked], { input: archive('tar') });
const mPath = path.join(unpacked, 'manifest.json');
fs.writeFileSync(mPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(mPath, 'utf8')), version_name: `${version}+${sha}` }, null, 2));

const dist = path.join(root, 'dist');
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist);
const zip = path.join(dist, `adnihilator-${version}.zip`);
fs.writeFileSync(zip, archive('zip'));

console.log(`${path.relative(root, zip)} ${fs.statSync(zip).size} bytes; fb-ad-killer/ refreshed at ${version}+${sha}`);
