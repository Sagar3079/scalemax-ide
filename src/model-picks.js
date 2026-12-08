/**
 * Choosing a model without knowing their names: Fast, Smart and Best at the top of the model menu,
 * a price word beside each model, and what the search box matches. The same rules as the web chat's
 * picker, worked out from the catalog alone: no model is ever named here, so a retired one cannot
 * linger.
 */

export const PRICE_LABELS = Object.freeze({ free: 'Free', low: 'Low cost', standard: 'Standard', premium: 'Premium' });
export const PICKS = Object.freeze([
  { id: 'fast', label: 'Fast', hint: 'Quick, for everyday questions' },
  { id: 'smart', label: 'Smart', hint: 'Careful, for trickier work' },
  { id: 'best', label: 'Best', hint: 'For the hardest work' },
].map((pick) => Object.freeze(pick)));

// Words that mean "small and quick" in model names.
const QUICK = /(?:^|[-_.])(?:flash|mini|lite|luna|haiku|lightning|nano|spark|small)(?:$|[-_.])/i;
// A speed tier of another model costs several times as much: only ever chosen by name.
const SPEED_TIER = /-(?:ultra)?fast$/i;

/** 'claude-x-5-20251001[1m]' -> 'claude-x-5'. */
const bareId = (id) => String(id || '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');

function prices(model) {
  const { inputPerMillion: input, outputPerMillion: output } = model?.pricing || {};
  return [input, output].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0) ? { input, output } : null;
}

/**
 * 'free' | 'low' | 'standard' | 'premium', or '' when the catalog has no prices. A chat sends about
 * three times as many tokens as it gets back, so the two prices are weighed that way.
 */
export function priceTier(model) {
  const price = prices(model);
  if (!price) return '';
  if (price.input === 0 && price.output === 0) return 'free';
  const blended = (3 * price.input + price.output) / 4;
  return blended < 1 ? 'low' : blended < 5 ? 'standard' : 'premium';
}

/** The line a model belongs to and its version: 'gpt-5.6-sol' -> ['gpt-*-sol', [5, 6]]. */
function line(id) {
  const match = /\d+(?:[.-]\d{1,2}(?!\d))*/.exec(bareId(id));
  return match ? [`${bareId(id).slice(0, match.index)}*${bareId(id).slice(match.index + match[0].length)}`, match[0].split(/[.-]/).map(Number)] : null;
}

function newer(one, two) {
  for (let index = 0; index < Math.max(one.length, two.length); index += 1) {
    const difference = (one[index] || 0) - (two[index] || 0);
    if (difference) return difference > 0;
  }
  return false;
}

/** Whether a model is an older version of another one in the list. */
function isOutdated(model, models) {
  const own = line(model.id);
  return Boolean(own) && models.some((other) => {
    const theirs = line(other.id);
    return theirs && theirs[0] === own[0] && newer(theirs[1], own[1]);
  });
}

/**
 * The three shortcuts for a list of chat models: [{ id, label, hint, model }]. Fast is the cheapest
 * quick model that also reads pictures, Smart a standard-priced and Best a premium one, each the
 * newest of its line. A shortcut that has no model is left out.
 */
export function modelPicks(models) {
  const usable = (Array.isArray(models) ? models : []).filter((model) => model && model.available !== false && model.chat !== false
    && model.tools !== false && !SPEED_TIER.test(bareId(model.id)));
  const current = usable.filter((model) => !isOutdated(model, usable));
  const cost = (model) => { const price = prices(model); return price.input + price.output; };
  const cheap = current.filter((model) => priceTier(model) === 'low').sort((one, two) => cost(one) - cost(two));
  const found = {
    fast: cheap.find((model) => model.vision === true && QUICK.test(bareId(model.id))) || cheap.find((model) => model.vision === true)
      || cheap.find((model) => QUICK.test(bareId(model.id))) || cheap[0],
    smart: current.find((model) => priceTier(model) === 'standard'),
    best: current.find((model) => priceTier(model) === 'premium'),
  };
  return PICKS.filter((pick) => found[pick.id]).map((pick) => ({ ...pick, model: found[pick.id] }));
}

/** Whether a model fits what was typed in the search box: every word, in its name or what it can do. */
export function matchesSearch(model, query) {
  const wanted = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!wanted.length) return true;
  const tier = priceTier(model);
  const text = [model.displayName, model.id, model.vision === true ? 'pictures images vision' : '', model.reasoning === true ? 'reasoning thinking' : '',
    PRICE_LABELS[tier] || '', tier === 'free' || tier === 'low' ? 'cheap' : ''].join(' ').toLowerCase();
  return wanted.every((word) => text.includes(word));
}
