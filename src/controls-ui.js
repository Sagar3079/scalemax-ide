/**
 * Starts ScaleMax's own form controls for the whole window: the dropdown (src/select-ui.js),
 * the date and time pickers, the number stepper and the slider (src/picker-ui.js) and the
 * tooltip (src/tooltip-ui.js). Their look is src/controls.css.
 *
 * Every <select> and every date, time, number and range <input> in the page is given its own
 * control now, and one that enters the page later (the image and video options, a dialog built
 * on demand) is given it as it arrives. One that leaves the page for good takes what was drawn
 * for it along. Loaded after app.js (index.html), so the page is already built.
 */
import { enhanceInput, releaseInput } from './picker-ui.js';
import { enhanceSelect, releaseSelect } from './select-ui.js';
import { startTooltips } from './tooltip-ui.js';

const CONTROLS = 'select, input[type="date"], input[type="time"], input[type="number"], input[type="range"]';
let started = false;

function controlsIn(node) {
  if (!(node instanceof Element)) return [];
  const found = node.matches(CONTROLS) ? [node] : [];
  return found.concat([...node.querySelectorAll(CONTROLS)]);
}

function enhance(control) {
  if (control instanceof HTMLSelectElement) enhanceSelect(control);
  else enhanceInput(control);
}

function release(control) {
  if (control instanceof HTMLSelectElement) releaseSelect(control);
  else releaseInput(control);
}

/** Every control in the page now, and every one that enters it later. */
export function startCustomControls() {
  if (started || typeof document === 'undefined') return;
  started = true;
  for (const control of document.querySelectorAll(CONTROLS)) enhance(control);
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) for (const control of controlsIn(node)) enhance(control);
      for (const node of record.removedNodes) {
        for (const control of controlsIn(node)) {
          // Removed for good, not moved: what was drawn for it goes with it.
          queueMicrotask(() => { if (!control.isConnected) release(control); });
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  startTooltips();
}

startCustomControls();
