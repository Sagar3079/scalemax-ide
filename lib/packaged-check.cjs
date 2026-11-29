'use strict';
// CI only (final review F2 I3): the paths that exist only inside the packaged app, checked in the
// packaged app itself. The smoke check (build/smoke-check.cjs) runs from the source tree and is
// not packaged, so without this the following could break only in the installed app with every
// CI job green:
//   - documents: the vendored bundle loads in the main process (a workbook is written), and a
//     file is read back in the helper process (Electron's utility process, which loads
//     lib/documents/parse-child.cjs from inside app.asar) and in a worker thread (what headless
//     runs and a windowless app use, which also loads it from inside app.asar);
//   - the built-in skills (assets/skills inside app.asar) are listed;
//   - the ScaleMax Browser's blank page (src/browser-empty.html) loads in a hidden window.
//
// main.js runs this only when the app is packaged and SCALEMAX_PACKAGED_CHECK names an absolute
// file: the results go there as JSON ({ ok, checks: { name: { ok, detail } } }) and the app
// quits. It reads only the app's own files and a workbook it makes itself, and sends nothing
// anywhere. build/ci-launch.cjs --packaged starts it and reads the file.
const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'ScaleMax packaged check';
const TIMEOUT_MS = 60_000;

const within = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms); timer.unref?.(); }),
]);

/**
 * Runs every check; resolves { ok, checks }. `electron` gives utilityProcess, BrowserWindow and
 * app (getAppMetrics); `appRoot` is the app's own folder (app.asar when packaged).
 */
async function runPackagedCheck({ electron, appRoot }) {
  const checks = {};
  const record = async (name, run) => {
    try {
      const detail = await within(Promise.resolve().then(run), TIMEOUT_MS, name);
      checks[name] = { ok: true, detail: String(detail ?? '').slice(0, 300) };
    } catch (error) {
      checks[name] = { ok: false, detail: String(error?.message || error).slice(0, 300) };
    }
  };
  const { normalizeWorkbook, writeXlsx } = require('./documents/xlsx.cjs');
  const { createUtilityRunner, createWorkerRunner } = require('./documents/isolate.cjs');
  let workbook = null;
  await record('documentsBundle', async () => {
    workbook = Buffer.from(await writeXlsx(normalizeWorkbook({ sheets: [{ name: 'Check', rows: [[MARKER]] }] })));
    return `${workbook.length} bytes`;
  });
  const readBack = async (runner) => {
    if (!workbook) throw new Error('no workbook to read (documentsBundle failed)');
    const result = await runner({ op: 'read', bytes: workbook, extension: '.xlsx', options: {} });
    if (!String(result?.text || '').includes(MARKER)) throw new Error('the workbook read back without its text');
    return result.kind;
  };
  await record('documentsHelperProcess', () => readBack(createUtilityRunner({
    utilityProcess: electron.utilityProcess,
    processMemory: require('./documents/process-memory.cjs').createProcessMemory({ getAppMetrics: () => electron.app.getAppMetrics() }),
  })));
  await record('documentsWorker', () => readBack(createWorkerRunner()));
  await record('builtinSkills', async () => {
    const skills = require('./skills.cjs');
    const { skills: found } = await skills.loadSkills(skills.skillRoots({ builtinDir: path.join(appRoot, 'assets', 'skills') }));
    const names = found.filter((skill) => skill.scope === 'builtin').map((skill) => skill.name);
    if (names.length < 1) throw new Error('no built-in skill was found');
    return names.join(', ');
  });
  await record('browserBlankPage', async () => {
    const page = path.join(appRoot, 'src', 'browser-empty.html');
    const window = new electron.BrowserWindow({ show: false, webPreferences: { partition: 'scalemax-packaged-check', sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
    try {
      await window.loadFile(page);
      return window.webContents.getURL().endsWith('browser-empty.html') ? 'loaded' : window.webContents.getURL();
    } finally {
      window.destroy();
    }
  });
  return { ok: Object.values(checks).every((check) => check.ok), checks };
}

/** Writes the results to `file` (an absolute path), then quits with 0 or 1. */
async function runAndQuit({ electron, appRoot, file }) {
  let result;
  try {
    result = await runPackagedCheck({ electron, appRoot });
  } catch (error) {
    result = { ok: false, checks: { run: { ok: false, detail: String(error?.message || error) } } };
  }
  try { fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`); } catch { /* the exit code still says it */ }
  electron.app.exit(result.ok ? 0 : 1);
}

/** Whether main.js should run it: packaged, and the variable names an absolute file. */
function wanted({ isPackaged, env = process.env }) {
  const file = env.SCALEMAX_PACKAGED_CHECK;
  return Boolean(isPackaged && typeof file === 'string' && path.isAbsolute(file)) ? file : '';
}

module.exports = { runPackagedCheck, runAndQuit, wanted, MARKER };
