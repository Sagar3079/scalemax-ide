/**
 * What a reply points at: files ("src/app.js:12", file: addresses, relative links) and pictures.
 * Only names are read here. Opening one is up to the main process, which checks the real path first.
 */

const MAX_PATH_CHARS = 1024;
const MEDIA_ID = /^m-[a-f0-9]{16}$/;
// "app.js:12", "app.js:12:3", "app.js:12-20", "app.js#L12", "app.js#L12-L20".
const LINE = /(?::(\d{1,7})(?::\d{1,7}|-\d{1,7})?|#L(\d{1,7})(?:-L?\d{1,7})?)$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE = /^[a-z]:[\\/]/i;
const PLAIN_NAMES = /^(?:Dockerfile|Makefile|Gemfile|Procfile|LICENSE|README|CHANGELOG|\.gitignore|\.gitattributes|\.dockerignore|\.editorconfig|\.env(?:\.[a-z]+)?|\.npmrc|\.prettierrc|\.eslintrc)$/;
// A name of this kind is a file even without a folder in front of it.
const FILE_TYPES = new Set(('js mjs cjs ts tsx jsx json jsonc py ipynb rb go rs java kt kts swift cpp cc hpp cs php lua dart '
  + 'html htm css scss sass less vue svelte astro md mdx txt rst csv tsv xml yml yaml toml ini cfg conf sh bash zsh bat ps1 sql graphql prisma '
  + 'svg png jpg jpeg gif webp ico pdf docx xlsx pptx zip lock gradle tf log').split(' '));
// Not files, however much they look like one: products, and code that reads a property.
const NOT_FILES = /^(?:(?:node|next|vue|nuxt|react|express|three|d3|deno|bun|ember|backbone|chart|socket|discord|alpine|p5|moment|knockout|solid|angular|electron|anime|nest|ext|require|handlebars|mustache)\.js|(?:res|req|request|response|r|resp|body|data|application)\.json|asp\.net|console\.log|math\.log|np\.log|logger\.log|self\.\w+|this\.\w+)$/i;
// The last part of a web address without "https://" (docs.example.com/a.html).
const WEB_NAMES = /^(?:www\..+|.+\.(?:com|org|net|io|dev|ai|co|in|pro|app|gov|edu|me|info|uk|us|de|fr|eu|cloud|site|xyz|tech))$/i;

// The line a name ends with, and the name without it.
function splitLine(text) {
  const match = LINE.exec(text);
  if (!match || match.index === 0) return { name: text };
  const line = Number(match[1] || match[2]);
  return line > 0 ? { name: text.slice(0, match.index), line } : { name: text.slice(0, match.index) };
}

const found = (path, line) => (line ? { path, line } : { path });
const lastPart = (path) => path.split(/[\\/]/).pop();
const extensionOf = (name) => /[^.]\.([a-z][a-z0-9]{0,9})$/i.exec(name)?.[1].toLowerCase() || '';

/** The file a Markdown link points at, as { path, line? }, or null (a web address, an anchor, anything else). */
export function filePath(href) {
  if (typeof href !== 'string') return null;
  const text = href.trim();
  if (!text || text.length > MAX_PATH_CHARS || /[\u0000-\u001f]/.test(text) || /^(?:[#?]|\/\/|\\\\)/.test(text)) return null;
  let { name, line } = splitLine(text);
  if (/^file:/i.test(name)) {
    // Only this computer's own files: file://server/share names another machine.
    const local = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(name) || /^file:(\/[^/].*)$/i.exec(name);
    if (!local) return null;
    name = /^\/[a-z]:/i.test(local[1]) ? local[1].slice(1) : local[1];
  } else if (SCHEME.test(name) && !DRIVE.test(name)) return null;
  if (/[?#]/.test(name)) name = name.replace(/[?#].*$/, '');
  try { name = decodeURIComponent(name); } catch { /* a literal % in the name */ }
  if (!name || /[\u0000-\u001f<>|"*]/.test(name) || /^(?:\/\/|\\\\)/.test(name) || /^~/.test(name)) return null;
  const last = lastPart(name);
  if (name === last) {
    if (WEB_NAMES.test(name) && !FILE_TYPES.has(extensionOf(name))) return null;
    if (!extensionOf(name) && !PLAIN_NAMES.test(name)) return null;
  } else if (!/^[./\\]/.test(name) && !DRIVE.test(name) && WEB_NAMES.test(name.split(/[\\/]/)[0])) return null;
  return found(name, line);
}

/** The project file a piece of `code` clearly names, as { path, line? }, or null. */
export function codePath(code) {
  if (typeof code !== 'string' || code.length < 3 || code.length > 200) return null;
  if (!/^[\w@.+()[\]/\\:#-]+$/.test(code) || /^[-+@(#:]/.test(code)) return null;
  const { name, line } = splitLine(code);
  if (SCHEME.test(name) && !DRIVE.test(name)) return null;
  if (/^(?:\/\/|\\\\)/.test(name) || /[:#]/.test(DRIVE.test(name) ? name.slice(2) : name)) return null;
  const last = lastPart(name);
  if (NOT_FILES.test(last)) return null;
  if (name === last) {
    if (PLAIN_NAMES.test(name)) return /^(?:LICENSE|README|CHANGELOG)$/.test(name) ? null : found(name, line);
    if (/[()[\]]/.test(name) || !/^[\w.-]*\w\.\w+$/.test(name)) return null;
    return FILE_TYPES.has(extensionOf(name)) ? found(name, line) : null;
  }
  const first = name.split(/[\\/]/)[0];
  if (!/^\.{1,2}$/.test(first) && !DRIVE.test(name) && WEB_NAMES.test(first)) return null;
  return extensionOf(last) && !/[()]/.test(last) ? found(name, line) : null;
}

/**
 * Where a picture in a reply is: { kind: 'media', id } for one the app made, { kind: 'web', host,
 * href } for an address (never loaded, only offered), { kind: 'file', path } for one on this
 * computer, or null.
 */
export function pictureSource(src) {
  if (typeof src !== 'string') return null;
  const text = src.trim();
  const media = /^(?:scalemax-media:\/\/)?(m-[a-f0-9]{16})\/?$/.exec(text);
  if (media && MEDIA_ID.test(media[1])) return { kind: 'media', id: media[1] };
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      return { kind: 'web', host: url.hostname.replace(/^www\./, ''), href: url.href };
    } catch {
      return null;
    }
  }
  const file = filePath(text);
  return file ? { kind: 'file', path: file.path } : null;
}
