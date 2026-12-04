'use strict';
// Every font shipped in assets/fonts has its licence text beside it, and both are in the packaged
// files (final review F2 M7: the Assistant files shipped without theirs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FONTS = path.join(__dirname, '..', 'assets', 'fonts');

test('final follow-up 4: each font family in assets/fonts ships its SIL Open Font License 1.1 text', () => {
  const files = fs.readdirSync(FONTS);
  const families = [...new Set(files.filter((name) => /\.(woff2?|ttf|otf)$/.test(name)).map((name) => name.split(/[-.]/)[0]))];
  assert.ok(families.includes('Assistant'));
  for (const family of families) {
    const licence = path.join(FONTS, `${family}-OFL.txt`);
    assert.ok(fs.existsSync(licence), `${family}-OFL.txt`);
    const text = fs.readFileSync(licence, 'utf8');
    assert.match(text, /SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/, family);
    assert.match(text, /^Copyright \d{4} /m, `${family}: its copyright line`);
    assert.match(text, /5\) The Font Software, modified or unmodified, in part or in whole,/, `${family}: the whole licence`);
  }
  assert.match(fs.readFileSync(path.join(FONTS, 'Assistant-OFL.txt'), 'utf8'), /^Copyright 2020 The Assistant Project Authors \(https:\/\/github\.com\/hafontia\/Assistant\)\./);
  // Packaged: build.files takes all of assets, and nothing leaves the licences out.
  const { files: packaged } = require('../package.json').build;
  assert.ok(packaged.includes('assets/**/*'));
  assert.ok(!packaged.some((pattern) => pattern.startsWith('!') && /assets|\.txt|OFL/.test(pattern)));
});
