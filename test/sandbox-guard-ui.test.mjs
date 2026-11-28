// The window's sentence for what the Linux sandbox guard found (src/sandbox-guard-ui.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { guardItemText } from '../src/sandbox-guard-ui.js';

test('the guard notice names the path, the folder and the command, and says Git and hooks wait', () => {
  const text = guardItemText({ root: '/home/me/app', relative: 'vendor/lib/.git', kind: 'untrusted', source: 'a sandboxed command (npm run dev)' });
  assert.match(text, /^vendor\/lib\/\.git in "app" appeared or changed while a sandboxed command \(npm run dev\) ran/);
  assert.match(text, /no Git or hooks there until you choose/);
  assert.match(guardItemText({ root: '/home/me/app', relative: 'libs/x/.git', kind: 'pending' }), /Git work in progress/);
  assert.match(guardItemText({ root: '/home/me/app', relative: '', kind: 'incomplete' }), /could not finish checking "app".*Search again.*trust this folder as it is/);
  assert.match(guardItemText({ root: '/home/me/app', relative: '', kind: 'decide' }), /lost its record of the Git folders in "app".*Trust this folder as it is/);
});
