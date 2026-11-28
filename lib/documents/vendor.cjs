'use strict';

// The document libraries (lib/vendor/documents.cjs, about 3 MB, made by
// build/vendor-documents.cjs) are loaded on the first document tool call that needs them, never
// at start-up. (pdf.js then logs once that it found no canvas package: it needs none for text.)

let loaded = null;

function vendor() {
  loaded ||= require('../vendor/documents.cjs');
  return loaded;
}

module.exports = { vendor };
