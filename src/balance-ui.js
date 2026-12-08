/**
 * What is left on the ScaleMax key, in the rail beside Top up (lib/balance.cjs asks for it, seldom),
 * and the button under a reply that failed for want of it: Top up, or Check your key.
 */
import { balanceText, balanceTone, failureHelp } from './balance.mjs';

const LOOK_EVERY_MS = 60_000;

/** The buttons that help with a failed reply, for src/app.js renderChat (none for most). */
export function failureButtons(app, message) {
  const kind = failureHelp(message);
  // Top up is ScaleMax's; another provider's bill is paid elsewhere.
  if (!kind || (kind === 'credit' && app.provider?.kind !== 'scalemax')) return [];
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button primary compact msg-help-btn';
  button.textContent = kind === 'credit' ? 'Top up' : 'Check your key';
  button.addEventListener('click', () => { if (kind === 'credit') void app.topUp(); else app.openAssistant(); });
  return [button];
}

export function bindBalance(app) {
  const api = window.scalemaxAPI?.account;
  const line = document.getElementById('user-balance');
  if (!line || typeof api?.balance !== 'function') return;
  const model = document.getElementById('user-email');
  const topUp = document.getElementById('topup-btn');
  let toppedUp = false;

  async function look({ fresh = false } = {}) {
    let balance = null;
    try {
      const result = await api.balance({ fresh });
      balance = result?.ok ? result.data : null;
    } catch { /* not known */ }
    const text = balanceText(balance);
    const tone = balanceTone(balance);
    if (line.textContent !== text) line.textContent = text;
    line.hidden = !text;
    // The model is named by the message box; here the one line goes to what is left.
    // (Unless it offers to connect one.)
    if (model) model.hidden = Boolean(text) && !model.querySelector('.sidebar-connect-link');
    line.dataset.tone = tone;
    if (topUp) topUp.dataset.tone = tone;
  }

  topUp?.addEventListener('click', () => { toppedUp = true; });
  // Back from the browser, perhaps from topping up.
  window.addEventListener('focus', () => {
    void look({ fresh: toppedUp });
    toppedUp = false;
  });
  // Only while someone is here to see it; lib/balance.cjs asks ScaleMax far less often than this.
  window.setInterval(() => { if (document.hasFocus()) void look(); }, LOOK_EVERY_MS);
  window.addEventListener('scalemax:profiles-changed', () => void look());
  void look();
}
