'use strict';

// The files of a whole folder the user dropped or picked (lib/attachments.cjs attaches it,
// lib/file-actions.cjs copies it into the project). Links are never followed, and a folder that
// cannot be opened is passed over.

const fs = require('node:fs');
const path = require('node:path');
const { secretPath } = require('./workspace.cjs');

// Made by tools, and made again by them: never what somebody means by "this folder".
const NOISE = new Set(['node_modules', 'bower_components', '__pycache__', '__macosx', '.venv', 'venv', '.git', '.hg', '.svn', '.next', '.cache', '.tox', '.gradle', 'dist']);
// For a copy, only what is big and never hand-made.
const COPY_NOISE = new Set(['node_modules', '__pycache__', '__macosx', '.venv', '.git']);
const JUNK = /^(?:\.DS_Store|\.localized|Icon\r|Thumbs\.db|desktop\.ini|\._.*)$/i;

/**
 * Walks a folder, the files nearest the top first.
 * @param {string} root
 * @param {{ maxFiles: number, maxDepth?: number, hidden?: boolean, noise?: Set<string>, blocked?: (absolute: string) => boolean, io?: typeof fs.promises }} options
 *   `hidden`: names that start with a dot too. `blocked`: a folder that is never opened.
 * @returns {Promise<{ files: { path: string, name: string, size: number }[], folders: string[], left: number, bytes: number, more: boolean }>}
 *   `name` is relative to the folder, with forward slashes; `left`: links and private files left
 *   out; `more`: there are more files than `maxFiles` (and the walk stopped).
 */
async function walkFolder(root, { maxFiles, maxDepth = 12, hidden = false, noise = NOISE, blocked = () => false, io = fs.promises }) {
  const files = [];
  const folders = [];
  let left = 0;
  let bytes = 0;
  let level = [{ absolute: root, name: '' }];
  for (let depth = 0; level.length; depth += 1) {
    const next = [];
    for (const folder of level) {
      let entries;
      try {
        entries = await io.readdir(folder.absolute, { withFileTypes: true });
      } catch (error) {
        // The folder itself must open; one inside it may not.
        if (!folder.name) throw error;
        left += 1;
        continue;
      }
      entries.sort((one, two) => one.name.localeCompare(two.name, 'en', { numeric: true }));
      for (const entry of entries) {
        const name = folder.name ? `${folder.name}/${entry.name}` : entry.name;
        const absolute = path.join(folder.absolute, entry.name);
        if (JUNK.test(entry.name) || (!hidden && entry.name.startsWith('.'))) continue;
        if (entry.isDirectory()) {
          if (noise.has(entry.name.toLowerCase())) continue;
          if (secretPath(name) || blocked(absolute) || depth + 1 > maxDepth) { left += 1; continue; }
          if (folders.length >= maxFiles) return { files, folders, left, bytes, more: true };
          folders.push(name);
          next.push({ absolute, name });
        } else if (!entry.isFile() || secretPath(name)) left += 1;
        else {
          if (files.length >= maxFiles) return { files, folders, left, bytes, more: true };
          let size = 0;
          try { ({ size } = await io.lstat(absolute)); } catch { left += 1; continue; }
          files.push({ path: absolute, name, size });
          bytes += size;
        }
      }
    }
    level = next;
  }
  return { files, folders, left, bytes, more: false };
}

module.exports = { walkFolder, NOISE, COPY_NOISE };
