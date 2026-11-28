'use strict';
// Builds Git index files for tests (lib/gitlinks.cjs), without Git: versions 2, 3 and 4, SHA-1
// or SHA-256, with any extensions, and a correct checksum (or none, as index.skipHash writes).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const GITLINK = 0o160000;
const FILE = 0o100644;

function varint(value) {
  const bytes = [value & 127];
  let rest = value;
  while ((rest = Math.floor(rest / 128))) {
    rest -= 1;
    bytes.unshift(128 | (rest & 127));
  }
  return Buffer.from(bytes);
}

/**
 * entries: [{ path, mode = FILE, extended = false }] (sorted as given). Returns a Buffer.
 */
function buildIndex(entries, { version = 2, hash = 'sha1', extensions = [], skipHash = false, count = null } = {}) {
  const size = hash === 'sha1' ? 20 : 32;
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(count === null ? entries.length : count, 8);
  const parts = [header];
  let previous = '';
  for (const { path: name, mode = FILE, extended = false } of entries) {
    const fixed = Buffer.alloc(40 + size + 2 + (extended ? 2 : 0));
    fixed.writeUInt32BE(mode, 24);
    fixed.fill(0xab, 40, 40 + size);
    const bytes = Buffer.from(name, 'utf8');
    fixed.writeUInt16BE(Math.min(bytes.length, 0xfff) | (extended ? 0x4000 : 0), 40 + size);
    parts.push(fixed);
    if (version === 4) {
      const before = Buffer.from(previous, 'utf8');
      let common = 0;
      while (common < before.length && common < bytes.length && before[common] === bytes[common]) common += 1;
      parts.push(varint(before.length - common), bytes.subarray(common), Buffer.alloc(1));
    } else {
      const total = (fixed.length + bytes.length + 8) & ~7;
      parts.push(bytes, Buffer.alloc(total - fixed.length - bytes.length));
    }
    previous = name;
  }
  for (const { signature, data = Buffer.alloc(0) } of extensions) {
    const head = Buffer.alloc(8);
    head.write(signature, 0, 'latin1');
    head.writeUInt32BE(data.length, 4);
    parts.push(head, data);
  }
  const body = Buffer.concat(parts);
  const sum = skipHash ? Buffer.alloc(size) : crypto.createHash(hash).update(body).digest();
  return Buffer.concat([body, sum]);
}

/** A repository folder at `root` whose .git/index lists `gitlinks` (and a file or two). */
function writeRepo(root, gitlinks = [], options = {}) {
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  // The object format comes from the config (lib/gitlinks.cjs objectFormat).
  fs.writeFileSync(path.join(root, '.git', 'config'), options.hash === 'sha256' ? '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n' : '[core]\n\trepositoryformatversion = 0\n');
  const entries = [{ path: 'README.md' }, ...gitlinks.map((item) => ({ path: item, mode: GITLINK }))].sort((a, b) => (Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))));
  fs.writeFileSync(path.join(root, '.git', 'index'), buildIndex(entries, options));
}

module.exports = { buildIndex, writeRepo, varint, GITLINK, FILE };
