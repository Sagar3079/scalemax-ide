'use strict';
// Loaded into the app's main process before main.js (electron -r). The two things a journey cannot
// do from outside: the ScaleMax API answers from the stand-in model (test/journey/model.cjs), every
// other address is offline; and the system's folder dialog gives the folder of the journey.
// SIGUSR2 presses the window's own close button, SIGWINCH presses Escape as the keyboard does (keys sent
// over DevTools never pass main). The file journey-pid says which process runs.
const fs = require('node:fs');
const path = require('node:path');
const { app, dialog, BrowserWindow } = require('electron');

const MODEL = `http://127.0.0.1:${Number(process.env.JOURNEY_MODEL_PORT)}`;
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.host === 'api.scalemax.pro') return real(`${MODEL}${url.pathname}${url.search}`, init);
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) return real(input, init);
  return Promise.reject(new TypeError(`offline in the journey: ${url.host}`));
};
app.whenReady().then(() => {
  // A system box (the window has no page to ask in): noted, and its first button pressed.
  dialog.showMessageBox = async (...args) => {
    const { message } = args.at(-1);
    fs.appendFileSync(path.join(process.env.SCALEMAX_USER_DATA, 'journey-boxes'), `${message}\n`);
    return { response: 0 };
  };
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.JOURNEY_FOLDER] });
});
if (process.platform !== 'win32') {
  process.on('SIGUSR2', () => BrowserWindow.getAllWindows()[0]?.close());
  process.on('SIGWINCH', () => { for (const type of ['keyDown', 'keyUp']) BrowserWindow.getAllWindows()[0]?.webContents.sendInputEvent({ type, keyCode: 'Escape' }); });
}
fs.mkdirSync(process.env.SCALEMAX_USER_DATA, { recursive: true });
fs.writeFileSync(path.join(process.env.SCALEMAX_USER_DATA, 'journey-pid'), String(process.pid));
