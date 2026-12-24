/** The × at the top right of a dialog that has no Cancel (index.html writes the same button). */
export function closeButton(run) {
  const SVG = 'http://www.w3.org/2000/svg';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button dialog-close';
  button.setAttribute('aria-label', 'Close');
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M4.5 4.5l7 7M11.5 4.5l-7 7');
  svg.append(path);
  button.append(svg);
  button.addEventListener('click', run);
  return button;
}
