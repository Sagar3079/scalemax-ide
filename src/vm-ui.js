/**
 * Preferences > Cowork: "Run commands in a virtual machine" (lib/vm). Main owns the setting and
 * the machine; this module shows their state (`vm:changed`), asks main to act, and asks once
 * when the first Cowork command finds the switch on and no machine (`vm:needed`). It binds itself
 * when the page loads, so app.js needs nothing for it. DOM by createElement / textContent only.
 */
import { askConfirm } from './confirm-dialog.js';

const STATES = ['not-set-up', 'downloading', 'starting', 'running', 'stopping', 'stopped', 'failed'];
const state = { status: null, busy: false, bound: false };

function bridge() {
  return typeof window !== 'undefined' ? window.scalemaxAPI?.vm || null : null;
}

/** "640 MB", "1.2 GB": a download size in words people read. */
export function sizeText(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  const mb = value / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(mb))} MB`;
}

/** The state main sent, or null when it is not one. */
export function vmStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const machine = STATES.includes(value.state) ? value.state : 'not-set-up';
  const progress = value.progress && typeof value.progress === 'object'
    ? { phase: String(value.progress.phase || '').slice(0, 40), received: Number(value.progress.received) || 0, total: Number(value.progress.total) || 0 }
    : null;
  const available = value.available && typeof value.available === 'object'
    ? { ok: value.available.ok === true, reason: String(value.available.reason || '').slice(0, 600) }
    : null;
  return {
    enabled: value.enabled === true,
    state: machine,
    ready: value.ready === true,
    error: typeof value.error === 'string' ? value.error.slice(0, 600) : '',
    progress,
    folders: Array.isArray(value.folders) ? value.folders.filter((name) => typeof name === 'string').map((name) => name.slice(0, 80)).slice(0, 8) : [],
    busy: Number.isSafeInteger(value.busy) && value.busy > 0 ? value.busy : 0,
    downloadBytes: Number(value.downloadBytes) || 0,
    available,
    driver: value.driver === 'wsl' ? 'wsl' : value.driver === 'lima' ? 'lima' : '',
  };
}

// What the switch's description says, per platform, and only what holds there (lib/vm/guest.cjs,
// lib/vm/wsl.cjs). Until main says which machine this is, only what holds on both.
const DESCRIPTION_COMMON = 'Cowork\'s commands run as a user without admin rights, and each sees only its own task\'s folder, not other tasks\' folders or the rest of this computer. If that folder holds private data (your keys and other credential folders, other tools\' sign-ins, browser profiles, shell histories or ScaleMax\'s own data, as when it is your home folder), those places are hidden from the command, or, where the machine cannot be sure to hide them (on a disk that ignores upper and lower case, as macOS and Windows disks usually do), the task runs its commands on this computer instead. Git folders and files and hook settings stay read-only there. A task that is a Git worktree runs its commands on this computer instead (in the sandbox where there is one). "Network in the sandbox" applies there too (on Windows, except for the machine\'s VM sockets to Windows). ScaleMax Code keeps using the sandbox.';
const DESCRIPTIONS = {
  '': DESCRIPTION_COMMON,
  lima: 'Cowork\'s commands run in a small Linux computer of their own, as a user without admin rights, and each sees only its own task\'s folder, not other tasks\' folders or the rest of this computer. If that folder holds private data (your keys and other credential folders, other tools\' sign-ins, browser profiles, shell histories or ScaleMax\'s own data, as when it is your home folder), those places are hidden from the command, or, where the machine cannot be sure to hide them (on a disk that ignores upper and lower case, as macOS and Windows disks usually do), the task runs its commands on this computer instead. Git folders and files and hook settings stay read-only there. A task that is a Git worktree runs its commands in the sandbox on this computer instead. "Network in the sandbox" applies there too, and with network on commands still cannot reach this computer\'s own services. Servers started there (a dev server preview) are not reachable from this computer. ScaleMax Code keeps using the sandbox.',
  wsl: 'Cowork\'s commands run in a Linux distribution of WSL 2 of their own, as a user without admin rights, and each sees only its own task\'s folder: not your Windows drives or other tasks\' folders, and they cannot start Windows programs. A task whose folder holds private data (your keys and other credential folders, other tools\' sign-ins, browser profiles or ScaleMax\'s own data, as when it is your user folder) asks before each command instead, as Windows disks ignore upper and lower case and the machine cannot be sure to hide them. Git folders and files and hook settings stay read-only there. A task that is a Git worktree asks before each command instead. "Network in the sandbox" applies there too, except for VM sockets. Not isolated on Windows: VM sockets (AF_VSOCK) from the machine to Windows are not blocked, also with network off, so a Windows service that listens on one may be reachable; with network on, commands share WSL\'s network with your other WSL distributions, so servers running in those and services Windows offers to the network may be reachable (Windows\' own localhost is not), and servers started in the machine may be reachable from this computer through WSL\'s localhost forwarding. WSL in mirrored networking is not used. ScaleMax Code is not affected.',
};

/** The description under the switch, for the machine main reported ('lima', 'wsl' or unknown). */
export function descriptionText(driver) {
  return DESCRIPTIONS[driver === 'wsl' || driver === 'lima' ? driver : ''];
}

const PHASES = {
  'downloading-lima': 'Downloading Lima',
  'downloading-image': 'Downloading Ubuntu',
  unpacking: 'Unpacking',
  importing: 'Importing Ubuntu into WSL',
  starting: 'Starting',
  ready: 'Verified',
};

/** The one line under the switch: what the machine is doing, in words. */
export function stateText(status) {
  if (!status) return 'Checking this computer…';
  if (status.available && !status.available.ok) return status.available.reason || 'This computer cannot run the virtual machine.';
  const folders = status.folders.length ? ` Sharing: ${status.folders.join(', ')}.` : '';
  switch (status.state) {
    case 'not-set-up': {
      const size = sizeText(status.downloadBytes);
      return `Not set up.${size ? ` Setting it up downloads about ${size}.` : ''}`;
    }
    case 'downloading': {
      const phase = PHASES[status.progress?.phase] || 'Downloading';
      const total = status.progress?.total || 0;
      const percent = total ? ` ${Math.min(100, Math.floor((status.progress.received / total) * 100))}%` : '';
      return `${phase}…${percent}`;
    }
    case 'starting': return 'Starting the virtual machine…';
    case 'running': return `Running.${folders}${status.busy ? ` ${status.busy} command${status.busy === 1 ? '' : 's'} running.` : ' It stops after 15 idle minutes.'}`;
    case 'stopping': return 'Stopping…';
    case 'stopped': return status.enabled ? 'Set up. It starts when a Cowork command needs it.' : 'Set up, and switched off.';
    case 'failed': return status.error || 'The virtual machine failed.';
    default: return '';
  }
}

/** Which controls are usable for a state. */
export function controls(status, busy = false) {
  const usable = Boolean(status) && status.available?.ok !== false;
  const machine = status?.state;
  return {
    toggle: usable && !busy,
    setup: usable && !busy && (machine === 'not-set-up' || machine === 'failed' || (machine === 'stopped' && !status.ready)),
    cancel: machine === 'downloading',
    stop: !busy && (machine === 'running' || machine === 'failed'),
    remove: !busy && Boolean(status) && (status.ready || machine === 'failed') && machine !== 'downloading' && machine !== 'starting' && machine !== 'stopping',
  };
}

const $ = (selector) => (typeof document === 'undefined' ? null : document.querySelector(selector));

function setText(text) {
  const node = $('#vm-state');
  if (node) node.textContent = text || '';
}

function render() {
  const card = $('#vm-card');
  if (!card) return;
  card.hidden = !bridge();
  const status = state.status;
  const can = controls(status, state.busy);
  const toggle = $('#vm-enabled-toggle');
  if (toggle) {
    toggle.setAttribute('aria-checked', String(Boolean(status?.enabled)));
    toggle.disabled = !can.toggle;
  }
  const setup = $('#vm-setup-btn');
  if (setup) {
    setup.disabled = !can.setup;
    setup.textContent = status?.state === 'failed' && status.ready ? 'Start again' : 'Set up';
  }
  const cancel = $('#vm-cancel-btn');
  if (cancel) cancel.hidden = !can.cancel;
  const stop = $('#vm-stop-btn');
  if (stop) stop.disabled = !can.stop;
  const remove = $('#vm-remove-btn');
  if (remove) remove.disabled = !can.remove;
  const bar = $('#vm-progress');
  if (bar) {
    const progress = status?.state === 'downloading' ? status.progress : null;
    bar.hidden = !progress || !progress.total;
    if (progress?.total) bar.value = Math.min(1, progress.received / progress.total);
  }
  const description = $('#vm-enabled-desc');
  if (description) description.textContent = descriptionText(status?.driver);
  setText(stateText(status));
}

function apply(result) {
  const next = result?.ok ? vmStatus(result.data) : null;
  if (!next) return false;
  state.status = next;
  render();
  return true;
}

async function act(run, failure) {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    const result = await run();
    if (!apply(result)) setText(result?.error?.message || failure);
  } catch {
    setText(failure);
  } finally {
    state.busy = false;
    render();
  }
}

async function confirmSetup(returnFocus) {
  const size = sizeText(state.status?.downloadBytes);
  return askConfirm({
    title: 'Set up the virtual machine for Cowork?',
    message: `ScaleMax downloads ${size ? `about ${size}` : 'Lima and Ubuntu 24.04'} from GitHub and Ubuntu, checks each file against its pinned checksum, and starts a small Linux machine (2 processors, 2 GB of memory, a disk of up to 20 GB) that sees only the folders of your Cowork tasks.`,
    note: 'Nothing that fails its checksum is kept or run. You can stop or remove it here at any time.',
    confirmLabel: 'Download and set up',
    returnFocus,
  });
}

async function setup(event, { confirmed = false, ask = confirmSetup } = {}) {
  const api = bridge();
  if (!api || state.busy) return;
  if (!confirmed && !state.status?.ready && !(await ask(event?.currentTarget || null))) return;
  // Long: the window keeps working; progress arrives through vm:changed meanwhile.
  state.status = state.status ? { ...state.status, state: state.status.ready ? 'starting' : 'downloading', error: '' } : state.status;
  render();
  try {
    const result = await api.setup();
    if (!apply(result)) {
      await refresh();
      if (result?.error?.code !== 'CANCELLED') setText(result?.error?.message || 'The virtual machine could not be set up.');
    }
  } catch {
    await refresh();
  }
}

async function remove(event) {
  const api = bridge();
  if (!api) return;
  const confirmed = await askConfirm({
    title: 'Remove the virtual machine?',
    message: 'Its disk, the downloaded Ubuntu image and Lima are deleted. Anything installed inside it is lost. Your task folders are not touched.',
    confirmLabel: 'Remove',
    danger: true,
    returnFocus: event?.currentTarget || null,
  });
  if (confirmed) await act(() => api.remove(), 'The virtual machine could not be removed.');
}

async function flip() {
  const api = bridge();
  if (!api) return;
  const wanted = !state.status?.enabled;
  await act(() => api.setEnabled(wanted), 'The setting could not be saved.');
}

async function refresh() {
  const api = bridge();
  if (!api) return;
  try {
    apply(await api.status());
  } catch { /* the line keeps saying it checks */ }
}

// The first Cowork command found the switch on and no machine: offer it once.
export async function needed(value, { ask = confirmSetup } = {}) {
  const next = vmStatus(value);
  if (next) {
    state.status = next;
    render();
  }
  if (state.busy || state.status?.state === 'downloading' || state.status?.available?.ok === false) return;
  // Asked once: the set-up itself does not ask again.
  if (await ask(null)) await setup(null, { confirmed: true, ask });
}

export function bindVmUi() {
  if (state.bound || typeof document === 'undefined') return;
  state.bound = true;
  const api = bridge();
  render();
  if (!api) return;
  api.onChanged?.((value) => {
    const next = vmStatus(value);
    if (!next) return;
    state.status = next;
    render();
  });
  api.onNeeded?.((value) => void needed(value));
  $('#vm-enabled-toggle')?.addEventListener('click', () => void flip());
  $('#vm-setup-btn')?.addEventListener('click', (event) => void setup(event));
  $('#vm-cancel-btn')?.addEventListener('click', () => void act(() => api.cancel(), 'The download could not be cancelled.'));
  $('#vm-stop-btn')?.addEventListener('click', () => void act(() => api.stop(), 'The virtual machine could not be stopped.'));
  $('#vm-remove-btn')?.addEventListener('click', (event) => void remove(event));
  void refresh();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindVmUi, { once: true });
  else bindVmUi();
}
