/**
 * ScaleMax IDE — Browser preview shim (development only)
 *
 * The renderer talks to Electron exclusively through `window.scalemaxAPI`,
 * which is installed by preload.js via contextBridge. When index.html is
 * opened in a plain browser (no Electron), that bridge does not exist and
 * the app would boot to a permanently unusable login screen.
 *
 * This file installs a faithful browser stand-in so the UI can be previewed
 * and exercised without packaging the app. It mirrors the key rules and
 * persistence semantics of main.js, backed by localStorage instead of
 * `app.getPath('userData')/scalemax-state.json`.
 *
 * IMPORTANT: this is a NO-OP inside Electron. If `window.scalemaxAPI` is
 * already present (installed by preload.js), nothing here runs.
 */

(function () {
  'use strict';

  // Already running inside Electron — the real bridge wins.
  if (window.scalemaxAPI) return;

  console.info(
    '[ScaleMax] Electron bridge not detected — using browser preview shim.'
  );

  var STATE_KEY = 'scalemax-preview-state';
  function readState() {
    try {
      var raw = window.localStorage.getItem(STATE_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      return {};
    }
  }

  function writeState(state) {
    try {
      window.localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch (err) {
      /* storage unavailable */
    }
  }

  function delay(ms) {
    return new Promise(function (resolve) {
      window.setTimeout(resolve, ms);
    });
  }

  // A small project folder kept in memory: chat needs an open folder, so without one the preview
  // could never send. "Open folder…" picks it, the Workspace view browses and edits it, and the
  // composer gets the labelled demo reply. Response shapes follow preload.js; nothing touches
  // the disk, and edits last until the tab is reloaded. The open folder is remembered like main
  // remembers it (reopened at the next start).
  var FOLDER_KEY = 'scalemax-preview-folder';
  var DEMO_ROOT = '/preview/demo-project';
  var DEMO_FOLDER = { name: 'demo-project', path: DEMO_ROOT };
  var demoFiles = {
    'README.md': '# Demo project\n\nA folder the browser preview of ScaleMax IDE keeps in memory.\n',
    'package.json': '{\n  "name": "demo-project",\n  "version": "1.0.0",\n  "scripts": { "test": "node --test" }\n}\n',
    'src/index.js': 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n',
    'src/styles.css': 'body {\n  margin: 0;\n  font-family: system-ui, sans-serif;\n}\n'
  };
  var openRoot = '';
  try {
    openRoot = window.localStorage.getItem(FOLDER_KEY) === DEMO_ROOT ? DEMO_ROOT : '';
  } catch (err) {
    openRoot = '';
  }

  function failure(code, message) {
    return { ok: false, error: { code: code, message: message } };
  }

  // 64 hex characters like main's SHA-256 revisions (FNV-1a here: only equality matters).
  function revisionOf(content) {
    var hash = 0x811c9dc5;
    for (var index = 0; index < content.length; index += 1) {
      hash ^= content.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    var hex = hash.toString(16);
    return new Array(65 - hex.length).join('0') + hex;
  }

  // One directory level: { name, path, type }, folders first, like lib/workspace.cjs.
  function listDemo(relative) {
    var prefix = relative ? relative + '/' : '';
    var seen = {};
    var entries = [];
    Object.keys(demoFiles).forEach(function (path) {
      if (path.indexOf(prefix) !== 0) return;
      var rest = path.slice(prefix.length);
      var name = rest.split('/')[0];
      if (!name || seen[name]) return;
      seen[name] = true;
      entries.push({ name: name, path: prefix + name, type: rest.indexOf('/') === -1 ? 'file' : 'directory' });
    });
    if (relative && !entries.length) return null;
    entries.sort(function (a, b) {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  }

  function noFolder() {
    return failure('NO_WORKSPACE', 'Open a folder first.');
  }

  function workspaceState() {
    return { root: openRoot, files: openRoot ? listDemo('') : [], recent: [DEMO_FOLDER] };
  }

  // Pictures "made" in the preview: drawn from their id, so they are still there after a reload.
  // The first letter of an id is its shape (a wide, b tall, c a video, others square); one that
  // begins m-dead is a picture whose file is gone. Pasted ones last until the reload.
  var pastedPictures = {};
  var mediaListeners = [];
  var mediaCancelled = {};
  var DEMO_SHAPES = { a: [1536, 1024], b: [1024, 1536], c: [1280, 720] };
  function demoShape(id) {
    return DEMO_SHAPES[id.charAt(2)] || [1024, 1024];
  }
  function demoId(first) {
    var id = 'm-' + first;
    while (id.length < 18) id += Math.floor(Math.random() * 16).toString(16);
    return id;
  }
  function demoPicture(id) {
    if (pastedPictures[id]) return pastedPictures[id];
    if (id.indexOf('m-dead') === 0) return 'data:image/png;base64,AAAA';
    var size = demoShape(id);
    var hue = parseInt(id.slice(-3), 16) % 360;
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + size[0] + '" height="' + size[1] + '" viewBox="0 0 ' + size[0] + ' ' + size[1] + '">'
      + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="hsl(' + hue + ',75%,62%)"/><stop offset="1" stop-color="hsl(' + (hue + 70) % 360 + ',70%,42%)"/></linearGradient></defs>'
      + '<rect width="100%" height="100%" fill="url(#g)"/><circle cx="70%" cy="30%" r="120" fill="hsl(' + (hue + 40) % 360 + ',95%,80%)"/>'
      + '<path d="M0 ' + size[1] * 0.75 + ' L' + size[0] * 0.3 + ' ' + size[1] * 0.45 + ' L' + size[0] * 0.55 + ' ' + size[1] * 0.7 + ' L' + size[0] * 0.75 + ' ' + size[1] * 0.55 + ' L' + size[0] + ' ' + size[1] * 0.8 + ' V' + size[1] + ' H0 Z" fill="hsl(' + (hue + 160) % 360 + ',45%,26%)"/>'
      + '<text x="40" y="' + (size[1] - 40) + '" font-family="sans-serif" font-size="30" fill="#fff">Preview picture ' + id.slice(-4) + '</text></svg>';
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  function demoItem(id, name) {
    var size = demoShape(id);
    var item = { id: id, kind: id.charAt(2) === 'c' ? 'video' : 'image', mime: 'image/png', width: size[0], height: size[1] };
    if (name) item.name = name;
    return item;
  }

  window.scalemaxAPI = {
    media: {
      // Only the preview has this: where the page finds a picture (src/media-actions.js mediaUrl).
      previewUrl: function (id) {
        return id.charAt(2) === 'c' ? '' : demoPicture(id);
      },
      generate: async function (input) {
        for (var step = 1; step <= 5; step += 1) {
          await delay(900);
          if (mediaCancelled[input.requestId]) return failure('CANCELLED', 'Generation was cancelled.');
          mediaListeners.forEach(function (tell) {
            tell({ requestId: input.requestId, kind: input.kind, phase: 'generating', taskId: 'vid_demo', progress: input.kind === 'video' ? step * 20 : null });
          });
        }
        if (/credit/i.test(input.prompt)) return failure('INSUFFICIENT_CREDIT', 'Not enough credit on this key: this needs $0.42 and the key has $0.10.');
        if (/fail/i.test(input.prompt)) return failure('MEDIA_REQUEST_FAILED', 'The provider refused the request (HTTP 400): blocked by the content policy');
        var options = input.options || {};
        var size = /^(\d+)x(\d+)$/.exec(options.size || '') || [0, 1, 1];
        var shape = input.kind === 'video' ? 'c' : +size[1] > +size[2] ? 'a' : +size[1] < +size[2] ? 'b' : '0';
        var items = [];
        for (var count = 0; count < (input.kind === 'video' ? 1 : options.n || 1); count += 1) items.push(demoItem(demoId(shape)));
        return { ok: true, data: { items: items, request: {} } };
      },
      cancel: async function (requestId) {
        mediaCancelled[requestId] = true;
        return { ok: true, data: true };
      },
      info: async function (input) {
        return { ok: true, data: Object.assign(demoItem(input.id), { exists: true }) };
      },
      pickImage: async function () {
        return { ok: true, data: demoItem(demoId('0'), 'holiday photo.png') };
      },
      importImage: async function (input) {
        var id = demoId('0');
        pastedPictures[id] = 'data:image/png;base64,' + input.data;
        return { ok: true, data: demoItem(id, input.name) };
      },
      save: async function () {
        return { ok: true, data: { saved: true, name: 'preview picture.png', savedId: 'demo' } };
      },
      saveAll: async function (input) {
        return { ok: true, data: { saved: true, count: input.ids.length, folder: 'Downloads', savedId: 'demo' } };
      },
      reveal: async function () { return { ok: true, data: { shown: true } }; },
      copy: async function () { return { ok: true, data: { copied: true } }; },
      drag: async function () { return failure('UNAVAILABLE', 'Dragging files out requires the desktop app.'); },
      onProgress: function (callback) {
        mediaListeners.push(callback);
        return function () {
          mediaListeners = mediaListeners.filter(function (each) { return each !== callback; });
        };
      }
    },

    app: {
      getVersion: async function () {
        return '1.0.0 (browser preview)';
      },

      quit: async function () {
        /* no-op in a browser tab */
      }
    },

    store: {
      get: async function (key) {
        if (typeof key !== 'string') return undefined;
        var state = readState();
        return Object.prototype.hasOwnProperty.call(state, key)
          ? state[key]
          : undefined;
      },

      set: async function (key, value) {
        if (typeof key !== 'string') return;
        var state = readState();
        state[key] = value;
        writeState(state);
      }
    },

    // Provider calls need the desktop process for fetch + the saved key, so the
    // preview reports an unconfigured provider and declines to act.
    provider: (function () {
      var UNAVAILABLE = {
        ok: false,
        error: {
          code: 'UNAVAILABLE',
          message: 'Provider connections require the desktop app.'
        }
      };
      return {
        get: async function () {
          return {
            ok: true,
            data: {
              kind: 'scalemax',
              baseUrl: 'https://api.scalemax.pro/token/v1',
              model: '',
              hasKey: false,
              keyStorage: 'none',
              enabledModels: [],
              // One of each, so making pictures and videos can be looked at.
              models: [
                {
                  id: 'demo-image', displayName: 'Demo Image', chat: false, output: 'image', available: true,
                  media: { kind: 'image', sizes: ['1024x1024', '1536x1024', '1024x1536'], qualities: ['low', 'medium', 'high'], maxImages: 4, edit: true, pricing: { min: 0.011, max: 0.167 } }
                },
                {
                  id: 'demo-video', displayName: 'Demo Video', chat: false, output: 'video', available: true,
                  media: { kind: 'video', aspectRatios: ['16:9', '9:16', '1:1'], resolutions: ['480p', '720p'], durationMin: 1, durationMax: 15, defaultDuration: 6, textToVideo: true, imageToVideo: true, edit: true, extend: false, requiresImage: false, pricing: { perSecond: { '480p': 0.05, '720p': 0.07 } } }
                }
              ],
              configured: false
            }
          };
        },
        save: async function () { return UNAVAILABLE; },
        test: async function () { return UNAVAILABLE; },
        discover: async function () { return UNAVAILABLE; },
        send: async function () { return UNAVAILABLE; },
        cancel: async function () { return { ok: true, data: false }; },
        clear: async function () { return UNAVAILABLE; }
      };
    })(),

    // The folder picker always offers the in-memory demo folder.
    dialog: {
      openFolder: async function () {
        return { ok: true, data: { path: DEMO_ROOT } };
      }
    },

    workspace: {
      select: async function (path) {
        if (path !== DEMO_ROOT) return failure('ENOENT', 'The browser preview can only open its demo folder.');
        openRoot = DEMO_ROOT;
        try {
          window.localStorage.setItem(FOLDER_KEY, DEMO_ROOT);
        } catch (err) {
          /* storage unavailable: the folder is open for this session only */
        }
        return { ok: true, data: workspaceState() };
      },
      current: async function () {
        return { ok: true, data: workspaceState() };
      },
      list: async function (path) {
        if (!openRoot) return noFolder();
        var entries = listDemo(typeof path === 'string' ? path : '');
        if (!entries) return failure('ENOENT', 'That folder does not exist.');
        return { ok: true, data: { root: openRoot, files: entries, total: entries.length } };
      },
      read: async function (path) {
        if (!openRoot) return noFolder();
        if (!Object.prototype.hasOwnProperty.call(demoFiles, path)) return failure('ENOENT', 'That file does not exist.');
        return { ok: true, data: { path: path, content: demoFiles[path], revision: revisionOf(demoFiles[path]) } };
      },
      find: async function (query, where) {
        if (!openRoot) return noFolder();
        var needle = typeof query === 'string' ? query.toLowerCase() : '';
        // The search over the files: every one with the words in its name.
        if (where && where.names) {
          var found = Object.keys(demoFiles).map(function (path) {
            return { path: path, name: path.split('/').pop(), type: 'file' };
          }).filter(function (entry) {
            return needle && entry.name.toLowerCase().indexOf(needle) !== -1;
          });
          return { ok: true, data: { entries: found, total: found.length, complete: true } };
        }
        var files = Object.keys(demoFiles).filter(function (path) {
          return path.toLowerCase().indexOf(needle) !== -1;
        }).sort();
        return { ok: true, data: { files: files, complete: true } };
      },
      write: async function (input) {
        if (!openRoot) return noFolder();
        var path = input && input.path;
        if (!Object.prototype.hasOwnProperty.call(demoFiles, path)) return failure('ENOENT', 'That file does not exist.');
        if (typeof input.content !== 'string') return failure('INVALID_CONTENT', 'File content must be a string.');
        if (input.revision !== revisionOf(demoFiles[path])) return failure('CONFLICT', 'The file changed; reload it before saving.');
        demoFiles[path] = input.content;
        return { ok: true, data: { path: path, revision: revisionOf(input.content) } };
      },
      gitStatus: async function () {
        if (!openRoot) return noFolder();
        return { ok: true, data: { isRepo: false, branch: null, files: [] } };
      },
      gitDiff: async function () {
        if (!openRoot) return noFolder();
        return { ok: true, data: { diff: '' } };
      },
      run: async function () {
        return failure('UNAVAILABLE', 'Commands require the desktop app.');
      },
      cancel: async function () {
        return { ok: true, data: false };
      }
    },

    // Automations run in the desktop app's main process: the preview lists and edits them but
    // never runs one (src/scheduler.js reads these answers).
    automations: {
      state: async function () {
        return { ok: true, data: { running: [], background: true } };
      },
      runNow: async function () {
        return failure('UNAVAILABLE', 'Schedules run in the desktop app.');
      },
      setContext: async function () {
        return { ok: true, data: { saved: false } };
      },
      onChanged: function () {
        return function () {};
      }
    },

    // Add-ons (lib/add-ons.cjs): the desktop app finds out what is there; the preview lists the ones
    // that come with it, so the page can be looked at, and keeps no choice.
    addOns: {
      list: async function () {
        return {
          ok: true,
          data: [
            { id: 'documents', name: 'Documents', kind: 'tool', there: true, on: true, always: false, tools: 5, tokens: 1400 },
            { id: 'browser', name: 'Browser', kind: 'tool', there: false, on: true, always: false, tools: 12, tokens: null },
            { id: 'computer', name: 'Computer', kind: 'tool', there: false, on: true, always: false, tools: 4, tokens: null }
          ]
        };
      },
      set: async function () { return failure('UNAVAILABLE', 'Add-ons require the desktop app.'); },
      onChanged: function () { return function () {}; }
    },

    // MCP servers need the desktop app; the MCP view checks for each method it uses, so only the
    // resource and prompt listings are stood in for.
    mcp: {
      resources: async function () {
        return failure('UNAVAILABLE', 'MCP servers require the desktop app.');
      },
      prompts: async function () {
        return failure('UNAVAILABLE', 'MCP servers require the desktop app.');
      },
      getPrompt: async function () {
        return failure('UNAVAILABLE', 'MCP servers require the desktop app.');
      }
    },

    // Git flow, worktrees and sessions: main runs Git with the user's own settings and saves
    // files, so the preview has none of it. Its in-memory folder is no repository.
    git: {
      status: async function () {
        return { ok: true, data: { isRepo: false } };
      },
      branches: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      suggestMessage: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      commit: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      push: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      pull: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      fetch: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      restoreStash: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      switchBranch: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); },
      createPr: async function () { return failure('UNAVAILABLE', 'Git requires the desktop app.'); }
    },

    worktrees: {
      create: async function () { return failure('UNAVAILABLE', 'Worktrees require the desktop app.'); },
      info: async function () { return failure('UNAVAILABLE', 'Worktrees require the desktop app.'); },
      merge: async function () { return failure('UNAVAILABLE', 'Worktrees require the desktop app.'); },
      remove: async function () { return failure('UNAVAILABLE', 'Worktrees require the desktop app.'); },
      reveal: async function () { return failure('UNAVAILABLE', 'Worktrees require the desktop app.'); }
    },

    // Files (lib/file-actions.cjs): the demo folder's text files in memory, saves as the browser's
    // own downloads. Opening one in another app or in its folder needs the desktop app.
    files: (function () {
      function isFile(path) { return Object.prototype.hasOwnProperty.call(demoFiles, path); }
      function inside(path) { return Object.keys(demoFiles).filter(function (item) { return item.indexOf(path + '/') === 0; }); }
      function clean(path) { return String(path || '').replace(DEMO_ROOT + '/', '').replace(/^[.]?[/]+/, ''); }
      function save(name, parts) {
        var link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob(parts));
        link.download = name;
        link.click();
        window.setTimeout(function () { URL.revokeObjectURL(link.href); }, 4000);
        return { ok: true, data: { saved: true, name: name, path: 'Downloads/' + name } };
      }
      var desktop = async function () { return failure('UNAVAILABLE', 'Opening files requires the desktop app.'); };
      return {
        open: desktop,
        reveal: desktop,
        openSaved: desktop,
        revealSaved: desktop,
        info: async function (input) {
          return { ok: true, data: { root: openRoot, files: ((input && input.paths) || []).map(function (given) {
            var path = clean(given);
            if (openRoot && isFile(path)) return { path: given, relative: path, name: path.split('/').pop(), exists: true, type: 'file', size: demoFiles[path].length, modified: 0, runs: false };
            if (openRoot && (!path || inside(path).length)) return { path: given, relative: path, name: path.split('/').pop(), exists: true, type: 'directory', size: 0, modified: 0, runs: false };
            return { path: given, exists: false, type: null, size: 0, reason: 'MISSING' };
          }) } };
        },
        made: async function (input) {
          return { ok: true, data: { files: ((input && input.windows) || []).map(function () { return []; }), complete: true } };
        },
        saveCopy: async function (input) {
          var path = clean(input && input.path);
          return isFile(path) ? save(path.split('/').pop(), [demoFiles[path]]) : failure('MISSING', 'That file was moved or deleted.');
        },
        saveText: async function (input) { return save(input.name, [input.text]); },
        saveBytes: async function (input) {
          return save(input.name, [Uint8Array.from(atob(input.data), function (char) { return char.charCodeAt(0); })]);
        },
        newFile: async function (input) {
          if (isFile(input.path)) return failure('EXISTS', 'There is already something with that name.');
          demoFiles[input.path] = '';
          return { ok: true, data: { path: input.path } };
        },
        newFolder: desktop,
        rename: async function (input) {
          if (isFile(input.to) || inside(input.to).length) return failure('EXISTS', 'There is already something with that name.');
          var moving = isFile(input.from) ? [input.from] : inside(input.from);
          if (!moving.length) return failure('MISSING', 'That file was moved or deleted.');
          moving.forEach(function (path) {
            demoFiles[input.to + path.slice(input.from.length)] = demoFiles[path];
            delete demoFiles[path];
          });
          return { ok: true, data: { from: input.from, path: input.to, type: moving[0] === input.from ? 'file' : 'directory' } };
        },
        trash: async function (input) {
          (isFile(input.path) ? [input.path] : inside(input.path)).forEach(function (path) { delete demoFiles[path]; });
          return { ok: true, data: { path: input.path, removed: true } };
        }
      };
    })(),

    sessions: {
      exportTranscript: async function () { return failure('UNAVAILABLE', 'Saving files requires the desktop app.'); }
    },

    // --- Slash commands and hooks ---
    // The preview has no custom commands and no hooks (main reads them from disk): the app's own
    // commands still work, and other "/…" text is sent as typed.
    slash: {
      list: async function () {
        return { ok: true, data: { commands: [] } };
      },
      expand: async function (input) {
        var name = input && typeof input.name === 'string' ? input.name : '';
        return failure('NO_COMMAND', 'There is no /' + name + ' command in the browser preview.');
      }
    },
    hooks: {
      list: async function () {
        return { ok: true, data: { folder: openRoot ? DEMO_FOLDER : null, scopes: [] } };
      },
      approve: async function () {
        return failure('UNAVAILABLE', 'Hooks require the desktop app.');
      },
      setEnabled: async function () {
        return failure('UNAVAILABLE', 'Hooks require the desktop app.');
      }
    },
    // Dictation: main sends the recording to ScaleMax (lib/dictation.cjs). The preview always hears
    // the same sentence.
    dictation: {
      arm: async function () { return { ok: true, data: { seconds: 300 } }; },
      transcribe: async function () {
        await delay(900);
        return { ok: true, data: { text: 'Make the headline shorter and move the sign-up button to the top.' } };
      },
      cancel: async function () { return { ok: true, data: { cancelled: true } }; },
      open: async function () { return { ok: true, data: { opened: true } }; }
    },
    // Files attached to a message: main copies and reads them (lib/attachments.cjs). The preview
    // keeps the text of text files in memory, and its picker always offers the same two files (or
    // the same folder).
    attachments: (function () {
      var kept = {};
      var count = 0;
      function keep(name, bytes, text, facts, folder) {
        count += 1;
        var id = 'a-' + ('0000000000000000' + count.toString(16)).slice(-16);
        var file = { id: id, name: name, bytes: bytes, read: text.length };
        if (facts) file.facts = facts;
        if (folder) file.folder = true;
        kept[id] = { file: file, text: text };
        return { ok: true, data: { file: file } };
      }
      return {
        pick: async function () {
          return { ok: true, data: { files: [{ ticket: 'report', name: 'Quarterly report.pdf', bytes: 412000 }, { ticket: 'sales', name: 'Sales 2026.xlsx', bytes: 38400 }], left: 0 } };
        },
        add: async function (input) {
          await delay(900);
          if (input.ticket === 'report') return keep('Quarterly report.pdf', 412000, '## Page 1\nA good quarter. Sales grew in every region.\n\n## Page 2\nWhat comes next.\n', '12 pages');
          if (input.ticket === 'sales') return keep('Sales 2026.xlsx', 38400, '## Sheet: Sales\nMonth\tTotal\nJanuary\t120\nFebruary\t134\n', '3 sheets');
          if (/\.(exe|app|dmg|msi)$/i.test(input.name)) return failure('PROGRAM', '"' + input.name + '" is a program, and programs cannot be attached.');
          return keep(input.name, input.data.length, new TextDecoder().decode(input.data));
        },
        pickFolder: async function () {
          return { ok: true, data: { ticket: 'folder', name: 'Holiday plans', path: '' } };
        },
        folderPath: function () { return ''; },
        addFolder: async function (input) {
          await delay(900);
          return keep(input.name || 'Holiday plans', 48200, '2 files in the folder, 1 read:\n- packing.txt\n- beach.jpg (a picture)\n\n=== packing.txt ===\nSun hat\nBook\n', '2 files', true);
        },
        hold: async function () { return { ok: true, data: { missing: [] } }; },
        missing: async function () { return { ok: true, data: { missing: [] } }; },
        view: async function (input) {
          var found = kept[input.id];
          if (!found) return failure('NOT_FOUND', 'This file is no longer on this computer. Attach it again to use it.');
          return { ok: true, data: Object.assign({ text: found.text, more: false }, found.file) };
        }
      };
    })(),
    mentions: {
      resolve: async function () {
        return failure('UNAVAILABLE', 'Folders, web pages and background commands go along in the desktop app.');
      }
    },

    getPlatform: function () {
      return 'browser';
    }
  };
})();
