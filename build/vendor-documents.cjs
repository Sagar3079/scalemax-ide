#!/usr/bin/env node
'use strict';

// Vendors the document libraries for the document tools (lib/document-tools.cjs, lib/documents/).
// The app has no build step and no runtime dependencies, so the packages are bundled once, here,
// into one committed CommonJS file, lib/vendor/documents.cjs, with their licence notices next to
// it in lib/vendor/documents.LICENSE.txt. Run it again after changing a version below:
//
//   node build/vendor-documents.cjs
//
// Like build/vendor-codemirror.cjs: the packages are installed at exactly these versions into a
// temporary folder outside the repository, never into this project's node_modules or
// package.json, and install scripts do not run. Their dependencies are pinned by the lockfile
// next to this script (build/vendor-documents.lock.json): with it the install is `npm ci`, so a
// rebuild bundles the same code; without it (the first run, or after changing a version) the
// install resolves them and writes a new lockfile. esbuild bundles the entry below into one
// minified file whose only imports are Node's own modules, and the script checks that, and the
// licence of every package that ends up in the bundle, before writing anything.
//
// Left out of the bundle (STUBBED): ExcelJS's streaming reader and writer and its CSV support
// (unzipper, archiver, fast-csv). The tools only load and save whole workbooks from memory
// (workbook.xlsx.load / writeBuffer, which use JSZip), and those packages bring dozens of
// dependencies, some under licences outside the allowed list. Calling one of them throws.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WORK = path.join(os.tmpdir(), 'scalemax-documents-vendor');
const OUT = path.join(ROOT, 'lib', 'vendor', 'documents.cjs');
const LICENSE_OUT = path.join(ROOT, 'lib', 'vendor', 'documents.LICENSE.txt');
const LOCK = path.join(__dirname, 'vendor-documents.lock.json');
const REGENERATE = 'node build/vendor-documents.cjs';

// Versions published at least two weeks before they were pinned (2026-11-29).
const PACKAGES = {
  docx: '9.15.4', // MIT: writes .docx
  exceljs: '4.4.0', // MIT: reads and writes .xlsx
  pptxgenjs: '4.0.1', // MIT: writes .pptx
  mammoth: '1.13.0', // BSD-2-Clause: .docx to text
  jszip: '3.10.2', // MIT (or GPL-3.0-or-later): .pptx text, zip checks
  'pdfjs-dist': '6.5.438', // Apache-2.0: .pdf to text
};
const ESBUILD = '0.28.2';
const STUBBED = ['unzipper', 'archiver', 'fast-csv'];

// Licences a bundled package may have. ISC and Zlib are permissive licences of the same kind as
// MIT and BSD (Zlib covers the zlib port inside pako, which JSZip needs). An expression with OR
// is used under the first allowed choice; one with AND needs every part allowed.
const ALLOWED = new Set(['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'ISC', 'Zlib', '0BSD']);

const ENTRY = `
'use strict';
module.exports = {
  docx: require('docx'),
  ExcelJS: require('exceljs'),
  PptxGenJS: require('pptxgenjs'),
  mammoth: require('mammoth'),
  JSZip: require('jszip'),
  pdfjs: require('pdfjs-dist/legacy/build/pdf.mjs'),
  // Text extraction runs in this process ("fake worker"): lib/documents/read.cjs hands it over.
  pdfjsWorker: require('pdfjs-dist/legacy/build/pdf.worker.mjs'),
};
`;

function install() {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  const manifest = {
    name: 'scalemax-documents-vendor',
    private: true,
    version: '0.0.0',
    dependencies: { ...PACKAGES, esbuild: ESBUILD },
  };
  fs.writeFileSync(path.join(WORK, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const flags = ['--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
  let locked = false;
  if (fs.existsSync(LOCK)) {
    const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
    const wanted = lock?.packages?.['']?.dependencies || {};
    locked = JSON.stringify(wanted) === JSON.stringify(manifest.dependencies);
    if (locked) fs.copyFileSync(LOCK, path.join(WORK, 'package-lock.json'));
    else console.log('The lockfile was made for other versions: resolving the dependencies again.');
  }
  execFileSync(npm, [locked ? 'ci' : 'install', ...flags], { cwd: WORK, stdio: 'inherit' });
  if (!locked) fs.copyFileSync(path.join(WORK, 'package-lock.json'), LOCK);
  for (const [name, version] of Object.entries({ ...PACKAGES, esbuild: ESBUILD })) {
    const installed = packageInfo(path.join(WORK, 'node_modules', name)).version;
    if (installed !== version) throw new Error(`${name} installed as ${installed}, expected ${version}.`);
  }
  return locked;
}

function packageInfo(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
}

function licenseText(dir, info) {
  const file = fs.readdirSync(dir).find((name) => /^(licen[cs]e|copying)([.-].*)?$/i.test(name));
  if (file) return fs.readFileSync(path.join(dir, file), 'utf8').trim();
  const author = typeof info.author === 'string' ? info.author : info.author?.name || '';
  return `The package has no licence file; its package.json declares the licence ${info.license}${author ? ` and the author ${author}` : ''}.`;
}

// The licence a package is used under, or null when none of its choices is allowed.
function chosenLicense(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const expression = value.trim().replace(/^\((.*)\)$/, '$1');
  if (/\bAND\b/.test(expression)) {
    const parts = expression.split(/\s+AND\s+/).map((part) => part.trim());
    return parts.every((part) => ALLOWED.has(part)) ? parts.join(' AND ') : null;
  }
  return expression.split(/\s+OR\s+/).map((part) => part.trim()).find((part) => ALLOWED.has(part)) || null;
}

// …/node_modules/pdfjs-dist/legacy/build/pdf.mjs → the folder of pdfjs-dist (nested ones too).
function packageDirOf(input) {
  const parts = input.split(/[\\/]/);
  const at = parts.lastIndexOf('node_modules');
  if (at === -1) return null;
  const length = parts[at + 1].startsWith('@') ? 2 : 1;
  return parts.slice(0, at + 1 + length).join('/');
}

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

async function bundle() {
  const esbuild = require(path.join(WORK, 'node_modules', 'esbuild'));
  const entry = path.join(WORK, 'entry.cjs');
  fs.writeFileSync(entry, ENTRY);
  const stubbed = new Set();
  const result = await esbuild.build({
    absWorkingDir: WORK,
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    minify: true,
    legalComments: 'none',
    metafile: true,
    write: false,
    logLevel: 'warning',
    // pdf.js asks for its own address to find optional native packages; there are none here.
    define: { 'import.meta.url': 'undefined' },
    plugins: [{
      name: 'stubs',
      setup(build) {
        const filter = new RegExp(`^(?:${STUBBED.map((name) => name.replace(/[-]/g, '\\-')).join('|')})(?:/.*)?$`);
        build.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          stubbed.add(args.path);
          return {
            loader: 'js',
            contents: `const fail = () => { throw new Error(${JSON.stringify(`${args.path} is not part of ScaleMax's document bundle.`)}); };
module.exports = new Proxy(function stub() { fail(); }, {
  get(target, key) { return key === '__esModule' || key === 'then' || typeof key === 'symbol' ? undefined : function stub() { fail(); }; },
  construct: fail, apply: fail,
});`,
          };
        });
      },
    }],
  });
  const [output] = result.outputFiles;
  const meta = Object.values(result.metafile.outputs)[0];
  const foreign = meta.imports.filter((item) => !BUILTINS.has(item.path));
  if (foreign.length) throw new Error(`The bundle still imports ${foreign.map((item) => item.path).join(', ')}.`);
  const dirs = [...new Set(Object.keys(result.metafile.inputs).map(packageDirOf).filter(Boolean))];
  return { code: output.text, dirs, stubbed: [...stubbed].sort(), bytesByPackage: bytesPerPackage(meta) };
}

// Bytes of the minified output per top-level package (for the report on bundle size).
function bytesPerPackage(meta) {
  const sizes = {};
  for (const [input, { bytesInOutput }] of Object.entries(meta.inputs)) {
    const dir = packageDirOf(input);
    const parts = dir ? dir.split('/') : [];
    const name = dir ? (parts[parts.length - 2].startsWith('@') ? parts.slice(-2).join('/') : parts[parts.length - 1]) : '(entry)';
    // Grouped under the package that brought it in where it is one of the six.
    const owner = Object.keys(PACKAGES).find((item) => input.includes(`node_modules/${item}/node_modules/`)) || name;
    sizes[owner] = (sizes[owner] || 0) + bytesInOutput;
  }
  return sizes;
}

function header(packages, stubbed) {
  const list = packages.map(({ name, version }) => `${name} ${version}`);
  const lines = [];
  let line = ' *  ';
  for (const item of list) {
    if (line.length + item.length > 98) { lines.push(line.trimEnd()); line = ' *  '; }
    line += `${item}, `;
  }
  lines.push(line.replace(/, $/, '.'));
  return [
    '/*',
    ' * Document libraries for ScaleMax IDE (lib/documents/). Generated: do not edit.',
    ` * Regenerate: ${REGENERATE}`,
    ` * One CommonJS file bundled and minified by esbuild ${ESBUILD}; licence notices in documents.LICENSE.txt.`,
    ' * Packages:',
    ...lines,
    ` * Left out (calling them throws): ${stubbed.join(', ') || 'none'}.`,
    ' */',
    '',
  ].join('\n');
}

function licenses(packages) {
  const parts = [
    'Third-party software bundled in lib/vendor/documents.cjs (ScaleMax IDE).',
    `Generated by ${REGENERATE}; one notice per package.`,
    '',
  ];
  for (const { name, version, license, declared, text } of packages) {
    const how = declared === license ? license : `${license}; declared ${declared}`;
    parts.push('='.repeat(78), `${name} ${version} (${how})`, '='.repeat(78), '', text, '');
  }
  return `${parts.join('\n').trimEnd()}\n`;
}

async function main() {
  const locked = install();
  const { code, dirs, stubbed, bytesByPackage } = await bundle();
  const seen = new Map();
  const refused = [];
  for (const dir of dirs) {
    const info = packageInfo(path.join(WORK, dir.slice(dir.indexOf('node_modules'))));
    const key = `${info.name}@${info.version}`;
    if (seen.has(key)) continue;
    const declared = typeof info.license === 'string' ? info.license : JSON.stringify(info.license || info.licenses || null);
    const license = chosenLicense(declared);
    if (!license) { refused.push(`${key} (${declared})`); continue; }
    seen.set(key, { name: info.name, version: info.version, license, declared, text: licenseText(path.join(WORK, dir.slice(dir.indexOf('node_modules'))), info) });
  }
  if (refused.length) throw new Error(`Licences outside the allowed list: ${refused.join(', ')}. Check them before vendoring.`);
  const packages = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, header(packages, stubbed) + code);
  fs.writeFileSync(LICENSE_OUT, licenses(packages));
  // The bundle loads and has what lib/documents/ uses.
  const loaded = require(OUT);
  for (const name of ['docx', 'ExcelJS', 'PptxGenJS', 'mammoth', 'JSZip', 'pdfjs', 'pdfjsWorker']) {
    if (!loaded[name]) throw new Error(`The bundle has no ${name}.`);
  }
  const size = fs.statSync(OUT).size;
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${(size / 1024).toFixed(0)} KB, ${packages.length} packages) and ${path.relative(ROOT, LICENSE_OUT)}${locked ? '' : `; new lockfile ${path.relative(ROOT, LOCK)}`}.`);
  console.log(`Licences: ${[...new Set(packages.map((item) => item.license))].sort().join(', ')}.`);
  console.log('KB per package:', Object.entries(bytesByPackage).sort((a, b) => b[1] - a[1]).map(([name, bytes]) => `${name} ${(bytes / 1024).toFixed(0)}`).join(', '));
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exit(1);
});
