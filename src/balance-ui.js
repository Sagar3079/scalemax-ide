/**
 * What is left on the ScaleMax key (lib/balance.cjs asks for it, seldom): Home's "Balance" row, over
 * Add credit, and the end of the tray under the message box, which is itself the way to add credit.
 */
import { balanceAmount, balanceText, balanceTone } from './balance.mjs';

const LOOK_EVERY_MS = 60_000;

export function bindBalance(app) {
  const api = window.scalemaxAPI?.account;
  const line = document.getElementById('user-balance');
  if (!line || typeof api?.balance !== 'function') return;
  const topUp = document.getElementById('topup-btn');
  const tray = document.getElementById('tray-balance');
  let toppedUp = false;
  let asked = 0;
  // Nothing was answered yet about the key in use.
  let changed = true;

  // While the first answer about a key is on its way the tray keeps its place (chat.css), so that the
  // message box of a chat does not move when the amount comes.
  const under = document.getElementById('composer-under');
  const waits = (on) => { if (under) under.classList.toggle('is-asking', on && app?.provider?.configured === true && app.provider.kind !== 'custom'); };

  async function look({ fresh = false } = {}) {
    // An answer that comes after a newer question may be about the key used before.
    const ask = (asked += 1);
    if (changed) waits(true);
    changed = false;
    let balance = null;
    try {
      const result = await api.balance({ fresh });
      balance = result?.ok ? result.data : null;
    } catch { /* not known */ }
    if (ask !== asked) return;
    show(balance);
    waits(false);
  }

  function show(balance) {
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
    if (!tray) return;
    const [word, left] = tray.children;
    // "Unlimited plan" is no amount: it stands by itself.
    word.hidden = balance?.kind === 'unlimited';
    left.textContent = amount;
    tray.hidden = !amount;
    tray.dataset.tone = tone;
    tray.setAttribute('aria-label', `${text}. Add credit`);
  }

  // Credit is ScaleMax's: beside another provider there is none to add.
  const offerCredit = () => { if (topUp) topUp.hidden = app?.provider?.configured === true && app.provider.kind === 'custom'; };

  for (const button of [topUp, tray]) button?.addEventListener('click', () => { toppedUp = true; });
  tray?.addEventListener('click', () => void app.topUp());
  // Back from the browser, perhaps from topping up.
  window.addEventListener('focus', () => {
    void look({ fresh: toppedUp });
    toppedUp = false;
  });
  // Only while someone is here to see it; lib/balance.cjs asks ScaleMax far less often than this.
  window.setInterval(() => { if (document.hasFocus()) void look(); }, LOOK_EVERY_MS);
  // Another provider or key: nothing is said until its own balance is known (src/composer-ui.js providerChanged).
  window.addEventListener('scalemax:provider-changed', () => {
    offerCredit();
    show(null);
    changed = true;
    void look();
  });
  offerCredit();
  void look();
}
