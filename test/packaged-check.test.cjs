'use strict';
// The packaged app's own check (lib/packaged-check.cjs, final review F2 I3). Here it runs from the
// source tree with Electron's parts faked (the helper process runs the child's handler in this
// process); CI runs it in the packaged app, where the paths are inside app.asar
// (build/ci-launch.cjs --packaged).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { runPackagedCheck, wanted } = require('../lib/packaged-check.cjs');

const ROOT = path.join(__dirname, '..');

function fakeElectron() {
  const loaded = [];
  const forked = [];
  const utilityProcess = {
    fork(file, args, options) {
      forked.push({ file, options });
      const child = new EventEmitter();
      child.pid = 4242;
      child.kill = () => {};
      child.postMessage = (job) => {
        require('../lib/documents/parse-child.cjs').handle(job).then((answer) => child.emit('message', answer));
      };
      setImmediate(() => child.emit('spawn'));
      return child;
    },
  };
  class BrowserWindow {
    constructor(options) { this.options = options; this.url = ''; this.webContents = { getURL: () => this.url }; }
    async loadFile(file) { if (!fs.existsSync(file)) throw new Error(`no ${file}`); loaded.push({ file, options: this.options }); this.url = `file://${file}`; }
    destroy() {}
  }
  return { electron: { utilityProcess, BrowserWindow, app: { getAppMetrics: () => [{ pid: 4242, memory: { workingSetSize: 1024 } }], exit() {} } }, loaded, forked };
}

test('F2 I3: the packaged check writes and reads a workbook in the helper process and a worker, lists the built-in skills and loads the blank page', async () => {
  const { electron, loaded, forked } = fakeElectron();
  const result = await runPackagedCheck({ electron, appRoot: ROOT });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.deepEqual(Object.keys(result.checks), ['documentsBundle', 'documentsHelperProcess', 'documentsWorker', 'builtinSkills', 'browserBlankPage']);
  assert.equal(forked[0].file, require('../lib/documents/isolate.cjs').CHILD, 'the helper loads the child script from the app\'s own folder');
  assert.match(result.checks.builtinSkills.detail, /docx|xlsx|pdf/);
  assert.equal(loaded[0].file, path.join(ROOT, 'src', 'browser-empty.html'));
  assert.equal(loaded[0].options.webPreferences.javascript, false);
  // A broken path says which.
  const broken = await runPackagedCheck({ electron, appRoot: path.join(ROOT, 'missing') });
  assert.equal(broken.ok, false);
  assert.equal(broken.checks.builtinSkills.ok, false);
  assert.equal(broken.checks.browserBlankPage.ok, false);
  assert.equal(broken.checks.documentsWorker.ok, true);
});

test('F2 I3: it runs only in the packaged app, only when asked for with an absolute file, and CI asks for it on every system', () => {
  assert.equal(wanted({ isPackaged: true, env: { SCALEMAX_PACKAGED_CHECK: '/tmp/out.json' } }), '/tmp/out.json');
  assert.equal(wanted({ isPackaged: false, env: { SCALEMAX_PACKAGED_CHECK: '/tmp/out.json' } }), '');
  assert.equal(wanted({ isPackaged: true, env: { SCALEMAX_PACKAGED_CHECK: 'relative.json' } }), '');
  assert.equal(wanted({ isPackaged: true, env: {} }), '');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /require\('\.\/lib\/packaged-check\.cjs'\)\.wanted\(\{ isPackaged: app\.isPackaged \}\)/);
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.equal((workflow.match(/node build\/ci-launch\.cjs --packaged /g) || []).length, 4, 'Windows, macOS on Apple silicon and on Intel, and Linux');
  const launch = fs.readFileSync(path.join(ROOT, 'build', 'ci-launch.cjs'), 'utf8');
  assert.match(launch, /SCALEMAX_PACKAGED_CHECK/);
});
