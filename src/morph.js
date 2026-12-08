/**
 * Brings what is on the page up to date with freshly built nodes by changing it in place, so that
 * text someone has selected stays selected while a reply is being written into it.
 */

// What the app or the reader has changed on a node since it was drawn; a new drawing leaves it.
const KEPT = new Set(['data-sm-tip', 'data-wrap', 'aria-pressed']);

function sameText(current, next) {
  if (current.data === next.data) return;
  const limit = Math.min(current.data.length, next.data.length);
  let start = 0;
  while (start < limit && current.data.charCodeAt(start) === next.data.charCodeAt(start)) start += 1;
  // Only what differs is touched: everything before it keeps its selection.
  if (start === current.data.length) current.appendData(next.data.slice(start));
  else current.replaceData(start, current.data.length - start, next.data.slice(start));
}

function sameAttributes(current, next) {
  for (const { name, value } of [...next.attributes]) {
    if (name === 'title' && current.getAttribute('data-sm-tip') === value) continue;
    if (current.getAttribute(name) !== value) current.setAttribute(name, value);
  }
  for (const { name } of [...current.attributes]) {
    if (next.hasAttribute(name) || KEPT.has(name)) continue;
    // The tooltip names a button that had no name of its own (src/tooltip-ui.js).
    if (name === 'aria-label' && current.hasAttribute('data-sm-tip')) continue;
    current.removeAttribute(name);
  }
}

function morph(current, next) {
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    current.replaceWith(next);
    return;
  }
  if (current.nodeType === 3) {
    sameText(current, next);
    return;
  }
  if (current.nodeType !== 1) return;
  // A formula or a picture that is already drawn, and a button that may be saying "Copied".
  const tex = next.getAttribute('data-tex');
  if (tex !== null || current.hasAttribute('data-tex')) {
    if (current.getAttribute('data-tex') !== tex || current.className !== next.className) current.replaceWith(next);
    return;
  }
  const picture = next.getAttribute('data-picture');
  if (picture !== null && picture === current.getAttribute('data-picture')) return;
  if (current.nodeName === 'BUTTON' && current.className === next.className) return;
  sameAttributes(current, next);
  morphInto(current, 0, [...next.childNodes]);
}

/** Makes the children of `parent` from `from` on the same as `next` (nodes, which may be used up). */
export function morphInto(parent, from, next) {
  const current = [...parent.childNodes].slice(from);
  next.forEach((node, index) => {
    if (current[index]) morph(current[index], node);
    else parent.append(node);
  });
  for (const extra of current.slice(next.length)) extra.remove();
}

/** The reader's selection when it touches `root`, as a function that puts it back (after a move). */
export function keepSelection(root) {
  const selection = root?.ownerDocument?.defaultView?.getSelection?.();
  if (!selection || selection.isCollapsed || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return () => {};
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  return () => {
    if (!anchorNode.isConnected || !focusNode.isConnected) return;
    if (selection.anchorNode === anchorNode && selection.focusNode === focusNode && selection.anchorOffset === anchorOffset && selection.focusOffset === focusOffset) return;
    try { selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset); } catch { /* the text got shorter */ }
  };
}
