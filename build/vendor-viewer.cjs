#!/usr/bin/env node
'use strict';

// Vendors what the document viewer (src/frames/document.js) draws PDF and Word files with. Like
// build/vendor-katex.cjs: the app has no build step and no runtime dependencies, so it is made once,
// here, and committed in src/frames/vendor/:
//   pdfjs/       pdf.js (its "legacy" build, which also runs in somewhat older Chromium), with the
//                character maps, the stand-in fonts and the decoders some PDFs need
//   office.js    docx-preview and JSZip in one ES module
//   LICENSE.txt  their licence notices
// Run it again after changing a version below:
//
//   node build/vendor-viewer.cjs
//
// The packages are installed at exactly these versions into a temporary folder outside the
// repository, without install scripts, and pinned by build/vendor-viewer.lock.json.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WORK = path.join(os.tmpdir(), 'scalemax-viewer-vendor');
const OUT = path.join(ROOT, 'src', 'frames', 'vendor');
const LOCK = path.join(__dirname, 'vendor-viewer.lock.json');
const REGENERATE = 'node build/vendor-viewer.cjs';

// pdf.js and JSZip are the versions lib/vendor/documents.cjs has; docx-preview 0.4.1 was published
// 2026-09-21.
const PACKAGES = { 'pdfjs-dist': '6.5.438', 'docx-preview': '0.4.1', jszip: '3.10.2' };
const ESBUILD = '0.28.2';

const ENTRY = `
import JSZip from 'jszip';
export { renderAsync as renderWord } from 'docx-preview';
export { JSZip };
`;

const packageDir = (name) => path.join(WORK, 'node_modules', name);
const packageInfo = (name) => JSON.parse(fs.readFileSync(path.join(packageDir(name), 'package.json'), 'utf8'));

function install() {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  const manifest = { name: 'scalemax-viewer-vendor', private: true, version: '0.0.0', dependencies: { ...PACKAGES, esbuild: ESBUILD } };
  fs.writeFileSync(path.join(WORK, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  let locked = false;
  if (fs.existsSync(LOCK)) {
    const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    locked = JSON.stringify(lock?.packages?.['']?.dependencies) === JSON.stringify(manifest.dependencies);
    if (locked) fs.copyFileSync(LOCK, path.join(WORK, 'package-lock.json'));
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // pdf.js's canvas for Node is optional and not needed here.
  execFileSync(npm, [locked ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: WORK, stdio: 'inherit' });
  if (!locked) fs.copyFileSync(path.join(WORK, 'package-lock.json'), LOCK);
  for (const [name, version] of Object.entries({ ...PACKAGES, esbuild: ESBUILD })) {
    const installed = packageInfo(name).version;
    if (installed !== version) throw new Error(`${name} installed as ${installed}, expected ${version}.`);
  }
}

function copyFolder(from, to, wanted) {
  fs.mkdirSync(to, { recursive: true });
  let count = 0;
  for (const name of fs.readdirSync(from).sort()) {
    if (!wanted.test(name)) continue;
    fs.copyFileSync(path.join(from, name), path.join(to, name));
    count += 1;
  }
  if (!count) throw new Error(`Nothing to copy in ${from}.`);
  return count;
}

async function main() {
  install();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'pdfjs'), { recursive: true });
  const pdfjs = packageDir('pdfjs-dist');
  fs.copyFileSync(path.join(pdfjs, 'legacy', 'build', 'pdf.min.mjs'), path.join(OUT, 'pdfjs', 'pdf.mjs'));
  fs.copyFileSync(path.join(pdfjs, 'legacy', 'build', 'pdf.worker.min.mjs'), path.join(OUT, 'pdfjs', 'pdf.worker.mjs'));
  copyFolder(path.join(pdfjs, 'cmaps'), path.join(OUT, 'pdfjs', 'cmaps'), /\.bcmap$/);
  copyFolder(path.join(pdfjs, 'standard_fonts'), path.join(OUT, 'pdfjs', 'fonts'), /\.(?:pfb|ttf)$/);
  copyFolder(path.join(pdfjs, 'wasm'), path.join(OUT, 'pdfjs', 'wasm'), /\.wasm$/);
  if (fs.existsSync(path.join(pdfjs, 'iccs'))) copyFolder(path.join(pdfjs, 'iccs'), path.join(OUT, 'pdfjs', 'iccs'), /\.icc$/);

  const esbuild = require(packageDir('esbuild'));
  const entry = path.join(WORK, 'entry.mjs');
  fs.writeFileSync(entry, ENTRY);
  const result = await esbuild.build({
    absWorkingDir: WORK, entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: 'chrome130',
    minify: true, legalComments: 'none', metafile: true, write: false, logLevel: 'warning',
  });
  const meta = Object.values(result.metafile.outputs)[0];
  if (meta.imports.length) throw new Error(`The bundle still imports ${meta.imports.map((item) => item.path).join(', ')}.`);
  const header = [
    '/*',
    ' * docx-preview and JSZip for ScaleMax IDE\'s document viewer (src/frames/). Generated: do not edit.',
    ` * Regenerate: ${REGENERATE}`,
    ` * docx-preview ${PACKAGES['docx-preview']}, jszip ${PACKAGES.jszip}, bundled and minified by esbuild ${ESBUILD}; licence notices in LICENSE.txt.`,
    ' */',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'office.js'), header + result.outputFiles[0].text);

  // Every package in the bundle, and pdf.js with the licences of what it carries.
  const inBundle = [...new Set(Object.keys(result.metafile.inputs).map((input) => /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1]).filter(Boolean))];
  const notices = [];
  for (const name of ['pdfjs-dist', ...inBundle.sort()]) {
    const info = packageInfo(name);
    if (!/^\(?(?:MIT|Apache-2\.0|BSD-[23]-Clause|ISC|Zlib)\b/.test(String(info.license))) throw new Error(`${name} is licensed ${info.license}; check it before vendoring.`);
    const files = [packageDir(name), ...(name === 'pdfjs-dist' ? ['cmaps', 'standard_fonts', 'wasm', 'iccs'].map((dir) => path.join(pdfjs, dir)) : [])]
      .filter((dir) => fs.existsSync(dir))
      .flatMap((dir) => fs.readdirSync(dir).filter((file) => /^(?:licen[cs]e|copying)/i.test(file)).map((file) => path.join(dir, file)));
    notices.push('='.repeat(78), `${name} ${info.version} (${info.license})`, '='.repeat(78), '');
    for (const file of files) notices.push(`--- ${path.relative(packageDir(name), file)}`, '', fs.readFileSync(file, 'utf8').trim(), '');
    if (!files.length) notices.push(`The package has no licence file; its package.json declares ${info.license}.`, '');
  }
  fs.writeFileSync(path.join(OUT, 'LICENSE.txt'), ['Third-party software in src/frames/vendor (ScaleMax IDE).', `Generated by ${REGENERATE}.`, '', ...notices].join('\n'));
  console.log('Bundle packages:', inBundle.join(', '));
  console.log(`office.js ${(fs.statSync(path.join(OUT, 'office.js')).size / 1024).toFixed(0)} KB; pdf.mjs ${(fs.statSync(path.join(OUT, 'pdfjs', 'pdf.mjs')).size / 1024).toFixed(0)} KB; worker ${(fs.statSync(path.join(OUT, 'pdfjs', 'pdf.worker.mjs')).size / 1024).toFixed(0)} KB`);
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exit(1);
});
