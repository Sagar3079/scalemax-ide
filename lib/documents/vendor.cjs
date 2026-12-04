'use strict';

// The document libraries (lib/vendor/documents.cjs, about 3 MB, made by
// build/vendor-documents.cjs) are loaded on the first document tool call that needs them, never
// at start-up. (pdf.js then logs once that it found no canvas package: it needs none for text.)

const { DocumentError } = require('./common.cjs');

const BUNDLE = require('node:path').join(__dirname, '..', 'vendor', 'documents.cjs');
let loaded = null;

/** The libraries; `file` is for tests only. */
function vendor(file = BUNDLE) {
  if (loaded && file === BUNDLE) return loaded;
  try {
    const value = require(file);
    if (file !== BUNDLE) return value;
    loaded = value;
  } catch (error) {
    // A failed require names absolute paths (the require stack): logged here, never given to the model.
    console.error('[ScaleMax] The document libraries could not be loaded:', error?.code || 'error');
    throw new DocumentError('The document libraries could not be loaded, so documents cannot be made or read right now.', 'NO_LIBRARIES');
  }
  return loaded;
}

module.exports = { vendor };
