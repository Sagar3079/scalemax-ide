// A small stand-in DOM for the pictures' tests (viewer-ui, media-chat): elements with classes,
// attributes, children, events and simple selectors (tag, #id, .class, [attr="x"], descendants,
// lists, :not(.class)). Layout is given by hand (rect). Motion is off, so nothing waits for frames.

function parse(text) {
  const not = [...text.matchAll(/:not\(\.([\w-]+)\)/g)].map((match) => match[1]);
  const plain = text.replace(/:[\w-]+(\([^)]*\))?/g, '');
  return {
    not, tag: /^[a-z][a-z0-9-]*/i.exec(plain)?.[0]?.toUpperCase() || '', id: /#([\w-]+)/.exec(plain)?.[1] || '',
    classes: [...plain.matchAll(/\.([\w-]+)/g)].map((match) => match[1]),
    attrs: [...plain.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map((match) => [match[1], match[2]]),
  };
}
const camel = (name) => name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
function fits(node, part) {
  if (!node?.tagName || (part.tag && node.tagName !== part.tag) || (part.id && node.id !== part.id)) return false;
  if (part.classes.some((name) => !node.classes.has(name)) || part.not.some((name) => node.classes.has(name))) return false;
  return part.attrs.every(([name, value]) => {
    const actual = name.startsWith('data-') ? node.dataset[camel(name)] : name === 'type' ? node.type : node.getAttribute(name);
    return actual !== undefined && actual !== null && (value === undefined || String(actual) === value);
  });
}
function matches(node, selector) {
  return selector.split(',').some((one) => {
    const parts = one.trim().split(/\s+(?![^[]*\])/).map(parse);
    if (!fits(node, parts.at(-1))) return false;
    let index = parts.length - 2;
    for (let up = node.parentElement; up && index >= 0; up = up.parentElement) if (fits(up, parts[index])) index -= 1;
    return index < 0;
  });
}

class Style {
  setProperty(name, value) { this[name] = String(value); }
  getPropertyValue(name) { return this[name] || ''; }
  removeProperty(name) { delete this[name]; }
}

export class FakeElement {
  constructor(tag = 'div') {
    Object.assign(this, {
      tagName: tag.toUpperCase(), childNodes: [], dataset: {}, classes: new Set(), listeners: {}, style: new Style(),
      attributes: new Map(), hidden: false, disabled: false, value: '', title: '', id: '', type: '', rect: null, parentElement: null,
      naturalWidth: 0, naturalHeight: 0, clientWidth: 0, clientHeight: 0, scrollTop: 0, scrollHeight: 0,
    });
  }
  get className() { return [...this.classes].join(' '); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get classList() {
    const set = this.classes;
    return {
      add: (...names) => names.forEach((name) => set.add(name)),
      remove: (...names) => names.forEach((name) => set.delete(name)),
      contains: (name) => set.has(name),
      toggle: (name, force) => { const on = force === undefined ? !set.has(name) : Boolean(force); if (on) set.add(name); else set.delete(name); return on; },
    };
  }
  get textContent() { return this.childNodes.map((node) => (typeof node === 'string' ? node : node.textContent)).join(''); }
  set textContent(value) { this.replaceChildren(...(value === '' ? [] : [String(value)])); }
  get children() { return this.childNodes.filter((node) => typeof node === 'object'); }
  get isConnected() { for (let node = this; node; node = node.parentElement) if (node === document.body) return true; return false; }
  remove() {
    const list = this.parentElement?.childNodes;
    if (list) list.splice(list.indexOf(this), 1);
    this.parentElement = null;
  }
  put(at, nodes) {
    const added = nodes.filter((node) => node !== null && node !== undefined);
    for (const node of added) if (typeof node === 'object') { node.remove(); node.parentElement = this; }
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, ...added);
  }
  append(...nodes) { this.put(-1, nodes); }
  prepend(...nodes) { this.put(0, nodes); }
  replaceChildren(...nodes) { for (const node of this.children) node.remove(); this.childNodes = []; this.append(...nodes); }
  replaceWith(node) { const up = this.parentElement; const at = up.childNodes.indexOf(this); this.remove(); up.put(at, [node]); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === 'id') this.id = String(value); if (name === 'class') this.className = value; }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  toggleAttribute(name, on) { if (on) this.attributes.set(name, ''); else this.attributes.delete(name); }
  addEventListener(type, listener, options) { (this.listeners[type] ||= []).push({ listener, once: options?.once === true }); }
  removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] || []).filter((each) => each.listener !== listener); }
  /** Sends an event here and on up. Returns it. */
  fire(type, fields = {}) {
    let stopped = false;
    const event = {
      type, target: this, timeStamp: 1e6 + (FakeElement.clock += 1000), button: 0, pointerId: 1, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; }, ...fields,
    };
    for (let node = this; node && !stopped; node = node.parentElement) {
      for (const each of [...(node.listeners[type] || [])]) {
        if (each.once) node.removeEventListener(type, each.listener);
        each.listener(event);
      }
    }
    return event;
  }
  click() { if (!this.disabled) this.fire('click'); }
  focus() { document.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  setPointerCapture() {}
  pause() {}
  load() {}
  contains(node) { for (let up = node; up; up = up.parentElement) if (up === this) return true; return false; }
  closest(selector) { for (let up = this; up; up = up.parentElement) if (matches(up, selector)) return up; return null; }
  matches(selector) { return matches(this, selector); }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => { for (const child of node.children) { if (matches(child, selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() {
    const { left = 0, top = 0, width = 0, height = 0 } = this.rect || {};
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
  get offsetHeight() { return this.rect?.height ?? 0; }
}
FakeElement.clock = 0;

/** Puts the stand-in in place of the page's globals; returns its body. */
export function installDom({ width = 1000, height = 700 } = {}) {
  const body = new FakeElement('body');
  globalThis.window = globalThis;
  globalThis.innerWidth = width;
  globalThis.innerHeight = height;
  globalThis.CSS = { escape: String };
  globalThis.Image = class { set src(value) { this.address = value; } };
  globalThis.matchMedia = () => ({ matches: true, addEventListener() {} });
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.dispatchEvent = () => true;
  globalThis.document = {
    body, documentElement: body, activeElement: body, addEventListener() {}, removeEventListener() {},
    querySelector: (selector) => body.querySelector(selector), querySelectorAll: (selector) => body.querySelectorAll(selector),
    getElementById: (id) => body.querySelector(`#${id}`), elementFromPoint: () => null,
    createElement: (tag) => new FakeElement(tag), createElementNS: (_, tag) => new FakeElement(tag), createTextNode: String,
  };
  return body;
}
