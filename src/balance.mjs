/**
 * The words for what is left on the ScaleMax key, and for a reply that failed because of it or of
 * the key itself. Pure; src/balance-ui.js shows them. Tested in test/balance.test.mjs.
 */

function compact(value, unit) {
  // One decimal below 10 ("1.2M"), none above ("12M"): rounded down, so it never promises more.
  const shown = value < 10 ? Math.floor(value * 10) / 10 : Math.floor(value);
  return `${shown}${unit}`;
}

/** "950", "12K", "1.2M", "3B". */
export function shortNumber(value) {
  const number = Number.isFinite(value) && value > 0 ? value : 0;
  if (number >= 1e9) return compact(number / 1e9, 'B');
  if (number >= 1e6) return compact(number / 1e6, 'M');
  if (number >= 1e3) return compact(number / 1e3, 'K');
  return String(Math.floor(number));
}

/** "1.2M tokens left", "$4.20 left", "Unlimited plan", or '' when it is not known. */
export function balanceText(balance) {
  if (balance?.kind === 'unlimited') return 'Unlimited plan';
  if (!Number.isFinite(balance?.left)) return '';
  if (balance.kind === 'tokens') return balance.left > 0 ? `${shortNumber(balance.left)} tokens left` : 'No tokens left';
  if (balance.kind === 'credit') {
    if (balance.left <= 0) return 'No balance left';
    // Less than a cent is still something.
    return balance.left < 0.01 ? 'Less than $0.01 left' : `$${(Math.floor(balance.left * 100) / 100).toFixed(2)} left`;
  }
  return '';
}

/** The same beside the word "Balance": the amount alone. */
export function balanceAmount(balance) {
  if (balance?.kind === 'unlimited') return 'Unlimited plan';
  if (!Number.isFinite(balance?.left)) return '';
  if (balance.kind === 'tokens') return `${balance.left > 0 ? shortNumber(balance.left) : '0'} tokens`;
  if (balance.kind !== 'credit') return '';
  if (balance.left <= 0) return '$0.00';
  return balance.left < 0.01 ? 'Under $0.01' : `$${(Math.floor(balance.left * 100) / 100).toFixed(2)}`;
}

/** How it is shown: 'empty', 'low' or ''. */
export function balanceTone(balance) {
  if (balance?.kind === 'unlimited') return '';
  if (balance?.level === 'empty') return 'empty';
  return balance?.level === 'low' || balance?.level === 'critical' ? 'low' : '';
}

const NO_CREDIT = /not enough (?:balance|credits?|tokens)|(?:balance|credit)s? (?:is|are) too low|insufficient[_ ](?:credits?|balance|funds|quota|tokens)|out of (?:credits?|tokens)|quota[_ ]exhausted/i;
const BAD_KEY = /key (?:was|is) not (?:accepted|allowed)|rejected this api key|(?:invalid|incorrect|missing|expired|no) api key|unauthorized/i;

/**
 * What would help with a reply that failed, from what it says: 'credit' (top up), 'key' (check the
 * key) or ''. Read from the words, so a reply saved earlier, or by main, has its button too.
 */
export function failureHelp(message) {
  if (message?.interrupted !== 'failed' || typeof message.notice !== 'string') return '';
  if (NO_CREDIT.test(message.notice)) return 'credit';
  return BAD_KEY.test(message.notice) ? 'key' : '';
}
