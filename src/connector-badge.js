// The square beside a connector's name: the brand's logo when the app has a file for it
// (src/connector-logos.mjs), else its initials on one of six tints. Drawn on the cards of the
// ScaleMax key (hub-ui.js) and on the cards of this computer's connectors (app.js renderCatalog).
// The logos are files of the app: nothing is fetched.
import { connectorLogo } from './connector-logos.mjs';
import { initials, tone } from './hub-view.mjs';

export function connectorBadge(id, name) {
  const badge = document.createElement('span');
  badge.className = 'hub-avatar';
  badge.setAttribute('aria-hidden', 'true');
  const letters = () => {
    badge.classList.remove('has-logo');
    badge.dataset.tone = String(tone(id));
    badge.replaceChildren(initials(name));
  };
  const file = connectorLogo(id);
  if (!file) {
    letters();
    return badge;
  }
  const picture = document.createElement('img');
  picture.className = 'hub-logo';
  picture.alt = '';
  picture.width = 24;
  picture.height = 24;
  picture.draggable = false;
  // A file that cannot be read (a damaged install) falls back to the initials.
  picture.addEventListener('error', letters, { once: true });
  picture.src = file;
  badge.classList.add('has-logo');
  badge.append(picture);
  return badge;
}
