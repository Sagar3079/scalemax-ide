/** What is left on the ScaleMax key: Home's "Balance" row, over Add credit (lib/balance.cjs asks for it, seldom). */
import { balanceAmount, balanceText, balanceTone } from './balance.mjs';

const LOOK_EVERY_MS = 60_000;

export function bindBalance(app) {
  const api = window.scalemaxAPI?.account;
  const line = document.getElementById('user-balance');
  if (!line || typeof api?.balance !== 'function') return;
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
    const amount = balanceAmount(balance);
    if (line.lastElementChild?.textContent !== amount) {
      line.replaceChildren(...(amount ? ['Balance', amount].map((words, index) => {
        const span = document.createElement('span');
        span.className = index ? 'place-line-side' : '';
        span.textContent = words;
        return span;
      }) : []));
    }
    line.title = text;
    line.hidden = !text;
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
