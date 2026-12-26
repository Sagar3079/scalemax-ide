/**
 * The window's own storage (localStorage: drafts, open tabs) reaches the disk some seconds after it was
 * written. Whoever writes something the user would miss after a crash or a power cut asks for it soon.
 */
const SOON_MS = 300;
let timer = 0;

export function keepStorage({ now = false } = {}) {
  if (timer && !now) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = 0;
    void Promise.resolve(window.scalemaxAPI?.app?.keepStorage?.()).catch(() => {});
  }, now ? 0 : SOON_MS);
  timer.unref?.();
}
