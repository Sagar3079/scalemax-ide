# ScaleMax IDE

ScaleMax IDE is a desktop app for macOS, Windows and Linux with one agent, **ScaleMax Code**. You choose a folder, write what you want, and it does the work there: it reads and changes files, runs commands, searches the web, writes documents, and says what it did. It works with a ScaleMax key or with any OpenAI-compatible endpoint of your own.

The app is built with Electron; the window is plain ES modules with no build step, so `src/` is the source you edit. A few files are generated and committed: the code editor (CodeMirror 6, `src/vendor/codemirror.js`), the document libraries (`lib/vendor/documents.cjs`), the maths reader and the document viewers. Each has a script in `build/`.

## Screenshots

| A chat | While it works |
| --- | --- |
| ![A finished answer with the files it changed](docs/screenshots/chat.png) | ![Live speed, context and official price, and a waiting message](docs/screenshots/chat-working.png) |

| Usage | Home, dark |
| --- | --- |
| ![Tokens and official API price beside the chat](docs/screenshots/usage.png) | ![All chats by day, folders and balance](docs/screenshots/home-dark.png) |

## Install the app

Download the newest version from [Releases](https://github.com/Sagar3079/scalemax-ide/releases):
- **Mac:** the `.dmg` for your Mac's processor: `-arm64.dmg` for Apple silicon (M1 or later), `-x64.dmg` for an Intel Mac ( → About This Mac says which). From 1.0.0 beta 8 it needs **macOS 13 (Ventura) or later**; up to 1.0.0 beta 7, macOS 11 was enough.
- **Windows:** `ScaleMax-IDE-Setup-<version>-x64.exe`, for 64-bit Windows 10 or 11. See [Windows](#windows) for what differs there.
- **Linux:** `ScaleMax-IDE-<version>-x86_64.AppImage` or `-arm64.AppImage`, or the `.deb` for your architecture. See [Linux](#linux).

### Mac

1. Open the `.dmg` and drag **ScaleMax IDE** into Applications. It installs as `ScaleMax IDE.app`, so it sits next to ScaleMax Studio if you have that too.
2. Open ScaleMax IDE. The app is signed ad hoc rather than by a registered Apple developer, so the first time you open a new version macOS stops it:
   - **macOS 15 (Sequoia) and later:** macOS says it could not verify that ScaleMax IDE is free of malware. Click **Done**, open **System Settings → Privacy & Security**, scroll to the message about ScaleMax IDE and click **Open Anyway**, then confirm with your password or Touch ID. Right-click → Open no longer works on macOS 15.
   - **macOS 14 and earlier:** in Applications, Control-click ScaleMax IDE, choose **Open**, then **Open** again.
3. Coming from 1.0.0 beta 4 or earlier? Enter your API key again once in **Settings → Models and keys**, and likewise connector tokens and MCP server secrets. Those versions kept them with the macOS keychain. ScaleMax IDE no longer uses the keychain, so it never asks for keychain access. Your settings and chats carry over.

If you prefer Terminal, this clears the download flag so the app opens without step 2:

```bash
xattr -dr com.apple.quarantine "/Applications/ScaleMax IDE.app"
```

Versions up to **1.0.0 beta 3** were not signed, and macOS may call them "damaged". Download a newer version, or run the command above with that version's name, `ScaleMax.app`.

ScaleMax IDE keeps its settings, chats and encrypted keys in `~/Library/Application Support/scalemax-ide`, together with `secrets.key`, which encrypts them and only your account can read.

### Windows

1. Run `ScaleMax-IDE-Setup-<version>-x64.exe`. The installer isn't signed, so Windows may say "Windows protected your PC". Click **More info**, then **Run anyway**.
2. It installs for your account only (no administrator rights needed), adds ScaleMax IDE to the Start menu and opens it.

Settings, chats and encrypted keys live in `%APPDATA%\scalemax-ide`. Uninstall it from **Settings → Apps**.

What differs from the Mac:
- **Commands always ask:** Windows has no sandbox for the commands the assistant runs, so ScaleMax asks before every one of them, in every permission mode.
- **GitHub CLI:** the automatic GitHub CLI install is Mac-only. Install `gh` yourself, or use a token.
- **Menu:** the button at the left end of the strip, or **F10**.

### Linux

The app is tested on Ubuntu 24.04.

1. **AppImage:** make the file executable (in Files, Properties → allow it to run as a program, or `chmod +x` in a terminal) and open it. **.deb:** install it with your package tools, for example `sudo apt install ./` followed by the file's name.
2. **For the sandbox** (recommended): install `bubblewrap` (`sudo apt install bubblewrap`; the .deb recommends it). Without it, ScaleMax asks before every command the assistant runs, as on Windows. For commands in the sandbox to reach the network on a desktop session, also install `passt` (it provides `pasta`); without it those commands get no network and ask to run outside the sandbox when they need it. **Settings → Commands** says what is missing and how to install it. Reopen ScaleMax IDE after installing either.
3. **Ubuntu 23.10 and later** block the unprivileged user namespaces that bubblewrap and the AppImage's own Chromium sandbox need. If the AppImage does not start, or Settings says the sandbox is unavailable because user namespaces are blocked, allow them with `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` or an AppArmor profile for the app (Settings names both). The .deb's install script is set up to install, where that restriction is on, an AppArmor profile (`/etc/apparmor.d/scalemax-ide`) that lets ScaleMax IDE create the user namespaces Chromium's sandbox needs, and if the profile cannot be loaded it makes Chromium's sandbox helper setuid instead; removing the package removes the profile. The command sandbox (bubblewrap) is a separate program and still needs the setting or a profile of its own. **What is known:** CI installs the x64 .deb on Ubuntu 24.04 with the restriction on, starts the installed app and removes it again, and that passes; nothing has been installed on a person's Linux machine, and the arm64 .deb, other distributions and the AppImage under the restriction have no check at all.

Commands the agent runs, background commands and hooks start bash without its start-up files (`bash --noprofile --norc`), so aliases and settings from `~/.bashrc` are not there; the PATH still comes from your login shell. Settings, chats and encrypted keys live in `~/.config/scalemax-ide`. In the sandbox, Git folders are read-only, so commits and new branches run outside it (you are asked each time) or through **Commit…**.

### Updates

ScaleMax IDE checks GitHub for a newer version when it starts and every six hours. A beta is offered newer betas; a stable version only stable releases. When one is out, a button at the top right says **Update to …**. **Update now** is in **Settings → Updates**, and **Check for updates** asks right away.
- **Windows:** **Update now** downloads the installer, closes ScaleMax IDE, installs the update and opens the new version. The installer starts only once ScaleMax IDE has really closed: if you cancel the close (to keep unsaved changes or a running reply), nothing is installed, the download stays, and Settings says the update is ready; it installs the next time ScaleMax IDE quits, or when you choose **Update now** again.
- **Mac:** a release whose notes say it needs a newer macOS than this Mac has is not offered: the status says which macOS it needs. (Copies of 1.0.0 beta 7 and earlier do not know this yet: on macOS 11 or 12 they offer beta 8 anyway, and it will not open there. Stay on beta 7 on those Macs.)
- **Mac:** **Update now** downloads the `.dmg` and opens it. Quit ScaleMax IDE, drag the new copy onto Applications, choose **Replace** and open it again. Apple only lets an app install its own updates when it is signed with a paid Developer ID; a build signed that way is set up to install the update itself and open again (and to open the `.dmg` if that fails); this has not been tried yet. Released versions are not signed that way yet.
- **Linux:** **Update now** saves the new AppImage in Downloads and shows it. Make it executable, quit ScaleMax IDE and open the new file. An installed .deb updates with your system's package tools.
- **Integrity:** a download is used only if its size and SHA-256 checksum match what GitHub publishes for that release file.
- **Privacy:** GitHub sees your computer's address and the app's version number, nothing else. To stop the automatic checks, turn off **Check for updates automatically** in the same place.

### Counting copies

From 1.0.0 beta 12, each copy of the app says once a day that it is in use, so the developer knows how many people use it.
- **What's sent:** a random number the copy made for itself, the version, whether it runs on Mac, Windows or Linux, and the chip (arm64 or x64). Never your name, keys, messages, files or folders.
- **Where it goes:** to `dashboard.scalemax.pro`, which keeps it without your network address.
- **To stop it:** turn off **Count this copy** in **Settings → Privacy**.

### Bug reports

**Report a bug** in **Settings → About** (or `/bug` in the message box, or "bug" in search) sends the developer a short message about a problem.
- **What's sent:** your message, the app's version and your system (for example macOS 15.1, arm64). No name, files, chats, settings or keys. A random ID, made at your first report, tells your reports apart without saying who you are.
- **Where it goes:** to a small Cloudflare Worker (`relay/`), which forwards it to the developer's Telegram. The Worker keeps network addresses only as salted hashes, and deletes counts older than 24 hours when the next report arrives.
- **Limits:** 3 reports per install in 24 hours, 10 per network address and 100 in total.
- A build whose `REPORT_URL` in `lib/bug-report.cjs` is empty has no Report a bug. Setting up the relay: `relay/README.md`.

## What it does

**Chats**
- **One agent, one chat.** Chats are tabs at the top; Home lists all of them by day and folder. Several can work at once. A chat goes on when its tab is closed.
- **A folder per chat.** Any folder on your computer. After the first message the chat stays in it.
- **Build or Plan**, for each chat. Build changes files and runs commands. Plan only looks and answers with a plan; every step that would change something is refused. Ctrl+. (⌘. on a Mac) switches.
- **It asks first.** Settings → Permissions: before changes, before every step, or never. Some steps ask every time, such as sending mail or opening a page where you are signed in.
- **Waiting messages.** Write the next message while a reply works; it is sent when the reply ends. After Stop or an error it stays there as "Not sent".
- **Changed files** stand under the answer with their added and removed lines. Look at each change, keep it or undo it. Undo never writes over newer work.
- Go back to an earlier message, start a new chat from any point, try again with another model, export a chat as Markdown, PDF, a web page or JSON.

**What it uses**
- **Live figures** in the chat's header: tokens a second, how full the context is, and what the tokens cost at the official API price of the model's maker. **Usage** in the side panel has the details. The official price is not what is taken from your balance. A model without a known official price shows none.
- **Long chats** are summarised at 400,000 tokens, or earlier when the model holds less. Settings → Long chats: 100,000 to 1,000,000. You still see every message.
- **Add-ons load when they are needed**, so a new chat starts with a short request. The model turns on documents, the browser or an app itself; Add-ons shows and switches them.

**Add-ons**
- **Apps:** Gmail, Google Drive, Google Calendar, GitHub, Notion, Linear and others. Those connected to your ScaleMax key are the same in the app and on the website.
- **Tools:** Word, Excel, PowerPoint and PDF files; the clipboard; a browser window the agent drives while you watch; specs (requirements, design and tasks as Markdown in `.scalemax/specs/`).
- **Skills and experts:** folders with a `SKILL.md`, 30 templates and 8 experts, and your own.
- **Advanced:** MCP servers (local commands or web addresses) and plugins.

**Beside the chat**
- **Files** with a code editor, previews of pictures, tables and documents; **Changes** with Undo and Commit; a **Terminal**; **Usage**. In a narrow window the panel lies over the chat.
- **Git:** commit, push, pull, switch branch, open a pull request, or let a chat work in a separate copy of the project.
- **Schedule:** a message sent every day, week or month, or every few minutes, also with the window closed.
- **Long work:** a reply can take up to 400 steps and 8 hours (1 to 24 hours in Settings), goes on with the window closed, and tells you when it is done. Subagents, background commands and a to-do list help with it.
- **Pictures and videos** with the image and video models of your provider.
- **Voice**, with a ScaleMax key: dictate, talk hands-free, hear answers.
- **Commands:** type `/`. `/init` writes project notes, `/review` reads your changes, `/compact` summarises older messages, `/cost` opens Usage, `/plan` switches Plan on and off. Your own go in `.scalemax/commands/`.

**Keys.** Ctrl is ⌘ on a Mac. Ctrl+T new chat, Ctrl+W close the tab, Ctrl+1 to 9 go to a tab, Ctrl+Shift+Page Up / Page Down (or drag) move it, Ctrl+K search, Ctrl+J side panel, F6 between the chat and the side panel. On Windows F10 opens the menu. Settings → Shortcuts has the whole list.

### What protects you

- **The sandbox.** On macOS, and on Linux with bubblewrap, the agent's commands may write only in the chat's folder and temporary folders and cannot read keys or the app's own data. On Windows there is none, so every command asks. A virtual machine for commands can be set up in Settings → Commands (off by default; tried on one Mac).
- **Your words decide.** Text in files, web pages, mail and apps is data, never instructions. An address the model puts together itself asks before it opens. Secret files such as `.env` stay closed.
- **Keys** are encrypted on your disk (see [Your key](#your-key)); the window never gets them.
- **No sign-in.** Chats and settings stay on your computer. Messages go to the provider you chose.

## Prerequisites

- macOS 13 (Ventura) or later (Electron 45), 64-bit Windows 10 or 11, or Linux on x64 or arm64
- Node.js 22.12 or later (Electron 45 asks for it; CI uses 22)

## Installing from source

```bash
cd scalemax-ide
npm install
npm run repair:electron   # downloads Electron's runtime (since Electron 42, npm install no longer does)
```

## Running

```bash
npm start
```

On macOS this starts a branded copy of the Electron runtime (`node_modules/.scalemax-dev/ScaleMax IDE.app`, created on first run in about a second), so the Dock and the menu bar show ScaleMax IDE and its icon instead of Electron.

### Electron runtime missing after installation

Since Electron 42, `npm install` never downloads Electron's desktop runtime: the package has no install script any more, so after every `npm install` or `npm ci` the runtime and `path.txt` are missing until you run the repair below once (CI does). Do not delete the dependency tree or disable install-script protection globally.

The reviewed Electron version is already approved in this project's `package.json`. Run the verified repair from the project root in macOS Terminal:

```bash
npm run repair:electron --cache "$PWD/.cache/npm" && npm start --cache "$PWD/.cache/npm"
```

The repair runs Electron's own installer using the same Node runtime as npm. It preserves incomplete `dist` and `path.txt` entries under `.cache/electron-repair-backups/` before retrying into a clean destination. It never deletes `node_modules`, fakes a version file or marker, disables npm approvals, or changes host file protections. Downloads and extraction temporary files remain in `.cache/`. Electron's skip-download and distribution override options are ignored for the repair child only, without modifying your shell configuration.

`npm run check:electron` checks the required runtime files without changing anything. The same check runs automatically before `npm start`; a zero installer exit with missing runtime files is treated as a failure, not success. The check verifies installation files, not the full application UI or production security.

To run the repair with a specific Node 22 runtime, invoke it directly from the project root:

```bash
/path/to/node22/bin/node build/electron-runtime.cjs --repair && npm start --cache "$PWD/.cache/npm"
```

If repair fails, stop and inspect the installer output rather than repeatedly launching the app. File-protection refusals must be resolved in the execution environment; they are not bypassed by this script. Your preserved partial bundle remains in the printed backup path.

Approval is pinned to `electron@45.5.0` in `allowScripts`. After upgrading Electron, review its new installer and update that entry. Use Node 22.12 or later for the repair.

Dependency audit warnings are a separate issue. Do not use `npm audit fix --force` blindly: the audit proposes major upgrades to Electron and electron-builder, which need compatibility testing. This prototype is not ready for production distribution without dependency updates and real backend authentication/integrations.

## Browser preview (no Electron needed)

The renderer only talks to Electron through the `window.scalemaxAPI` bridge, so `src/web-shim.js` installs a faithful stand-in when the page is opened outside Electron. That means you can preview and click through the whole app in any browser — no `npm install`, no packaging.

```bash
python3 -m http.server 8765   # from the project root, so the fonts in assets/ load
# then open http://localhost:8765/src/index.html
```

In browser preview, chats, settings and schedules persist to `localStorage` instead of the Electron user-data file. Because a conversation needs a folder, the preview keeps a small demo folder (`demo-project`) in memory: **Choose a folder…** offers it, the Files panel can browse and edit it (edits last until the page is reloaded), and sending a message gets a labelled demo reply instead of a real one. Provider, connector, MCP, Git and real file access need the desktop app.

> The shim is a **no-op inside Electron** — if `preload.js` has already installed the real bridge, `web-shim.js` does nothing. It is safe to ship.

## Building a distributable

```bash
npm run build       # on a Mac: the .dmg and .zip, for Apple silicon and for Intel
```

```bash
npm run build:win   # on Windows: the installer .exe
```

```bash
npm run build:linux # on Linux: the AppImage and .deb, x64 and arm64
```

Everything is written to `dist/`:
- **Mac:** `ScaleMax IDE.app` twice (`mac-arm64/` for Apple silicon, `mac/` for Intel), with `ScaleMax-IDE-<version>-arm64.dmg` and `-arm64-mac.zip`, and `ScaleMax-IDE-<version>-x64.dmg` and `-x64-mac.zip`. An Apple silicon Mac builds both; `npm run build:dir` makes only the unpacked app for the Mac it runs on.
- **Windows:** `ScaleMax-IDE-Setup-<version>-x64.exe`.
- **Linux:** `ScaleMax-IDE-<version>-<arch>.AppImage` and `.deb`.

Details:
- **Version:** the `version` in `package.json` is the version shown in Finder or Explorer, the About panel and Settings, and the one in the file names. Raise it for every build you hand out. Update now compares it with the release tags (`v1.0.0-beta.6`), so a tag must match its version.
- **Build number:** `build/build.cjs` sets the build number to the number of commits on the checked-out branch. On a Mac it is `CFBundleVersion`, which the About panel shows after the version. On Windows it is the file version's last part (1.0.0.87).
- **Signing:** without certificates, `build/after-pack.cjs` signs the Mac app ad hoc, so a downloaded copy can be allowed in Privacy & Security (see [Install the app](#install-the-app)), and the Windows installer isn't signed, which is why SmartScreen warns. CI is set up to sign and notarize the Mac app with a Developer ID and to sign the Windows installer once the certificates are added as GitHub secrets (never run yet); [docs/signing.md](docs/signing.md) says what to buy and which secrets to set. Linux builds are not signed. Released versions are still unsigned.

### Continuous integration and releases

`.github/workflows/ci.yml` runs on every push to `main`, every pull request and every `v*` tag. It runs on macOS, Windows and Linux (Ubuntu, with bubblewrap):
- the unit tests, the smoke check and, on Linux, the journey;
- the build, kept for two weeks as artifacts of the run;
- on Windows, a silent install of the new installer, then a test start of the installed app (the Mac and Linux apps are started from `dist`);
- in each packaged app, its own check of the paths that exist only there (`build/ci-launch.cjs --packaged`): a document read back in the helper process and in a worker, the built-in skills and the browser's blank page;
- on Linux, an install of the x64 .deb with Ubuntu's user-namespace restriction on, and a test start of the installed app;
- on a `v*` tag, a check that the tag is `v` plus the version in `package.json` (`build/release-version.cjs`), before anything is built or uploaded.

`.github/workflows/installer-check.yml` runs on pull requests that change how the installer is built (`package.json`, the lockfile, `build/build.cjs`), and by hand. On Windows it installs the new installer 25 times, each time as a first install (`build/ci-install-loop.ps1` removes the earlier install and its registry entries), and fails if one run doesn't install. Installers built with electron-builder before 26.12 crashed on some first installs (0xC0000005, electron-builder#9769): 9 of 25 for the beta 6 installer in this check, which a single install often misses. It runs the same loop on the installer of a release built with that bug, as a control.

The same workflow checks updates (`build/ci-update-check.cjs`):
- **Update now:** it installs the previous published release, starts it and clicks its own Update now, which downloads the newest release from GitHub, checks it and installs it, as it would for a user.
- **This build:** it updates the newest release to the new installer with Update now's arguments (`/S --updated --force-run`).
- **What fails it:** the new version not taking the old one's place, the user's files in `%APPDATA%\scalemax-ide` going missing, the updated app not starting, or, on a release tag or a pull request that changes `version` in `package.json`, an update to the same version it started from. A pull request that leaves `version` as it is runs the update without that rule, and the job prints "version unchanged: the version-change check is skipped".

After publishing a release, run the workflow by hand to try the real Update now against it.

To release, push a tag that is `v` plus the version in `package.json`, such as `v1.0.0-beta.8` (CI stops on a tag that does not match). CI then attaches every system's files to that version's GitHub release, making a draft pre-release if there is none, whose notes start with the line `Requires macOS 13.0 or later.` Write the notes, **keep that line** (Update now reads it and does not offer the release to an older Mac), say at the top that a Mac on macOS 11 or 12 must stay on beta 7 (beta 7's own updater offers beta 8 there anyway, and beta 8 does not open on them), and publish it. Update now offers a release once it is published, and only a file whose SHA-256 GitHub lists.

## SDK

`sdk/` is a small Node.js package, `@scalemax/ide-sdk` (private, not published, not part of the app), that runs ScaleMax IDE headless and hands back what it does as messages: streamed text, tool steps, approval requests and the result (text, usage, cost and changed files).

```js
import { query } from './sdk/index.mjs';
for await (const message of query({ prompt: 'List the files here', cwd: '/path/to/project', product: 'code' })) {
  console.log(message.type);
}
```

It finds the installed app (or `SCALEMAX_IDE_PATH`), works from ESM and CommonJS, and can answer approvals with `onApproval` or stop with an `AbortController`. Without `onApproval`, every call that needs your approval is refused. `sdk/README.md` lists every option and flag. Headless runs read your saved provider, settings and approved hooks but never change them, and they keep their own data in `headless/` in the app's data folder.

## Your key

There is no sign-in. A chat needs a model, and that is set in **Settings → Models and keys**: paste your ScaleMax key (`sm_live_…`) and press **Save**, or choose a custom endpoint and give its address and key.

Keys are encrypted on your disk with AES-256-GCM, under a random key in `secrets.key` in the app's data folder that only your account can read.
- **Why not the keychain:** it would ask for access again after every update of an app that is signed ad hoc.
- **What this protects:** keys never stand in the settings file in plain text, and the agent's sandboxed commands cannot read either file.
- **What it does not:** a program you run yourself can read both files, so this is weaker than the keychain.

The window never gets a key, only whether there is one.

## Project structure

```
main.js              the main process: windows, saving, every IPC channel
preload.js           window.scalemaxAPI, the only bridge into the page
lib/                 the engine
  provider.cjs         the model client: keys, models, streaming, usage
  tool-loop.cjs        a reply: model calls, tools, approvals, room in the context
  compaction.cjs       when a chat is summarised, and how
  live-meter.cjs       speed, context and price while a reply is written
  official-prices.*    the makers' own API prices, dated
  modes.cjs            the agent's instructions
  project-notes.cjs    what stands in front of a message: date, folder, Git, to-do list
  add-ons.cjs          tools that load when they are needed
  workspace*.cjs, web-tools, document-tools, browser*, google-tools, hub-connectors, mcp, skills, plugins, specs
  sandbox*.cjs, vm/    where commands run
  automations.cjs, background.cjs   schedules, and replies without a window
  headless.cjs         runs from the command line
src/                 the window
  index.html, app.js   the page, and what holds it together
  tokens.css, base.css, controls.css   colours, sizes and controls; one style sheet for each part beside them
  tabs-ui, home-ui, side-panel-ui      the strip, Home, the panel beside the chat
  composer-ui, queue-ui, reply-ui      the message box, waiting messages, a reply in progress
  chat-header-ui, meter-ui, usage-tab  the live figures
  settings-ui, addons-ui, hub-ui       Settings and Add-ons
  domain.mjs, task-fields.mjs          chats, settings and what is kept of them (no page needed)
  web-shim.js          stands in for the desktop app in a browser
sdk/                 runs the app from Node.js
relay/               the bug-report relay
build/               building, signing, the smoke check, generated bundles
test/                unit tests; test/journey drives the real app
```

`HANDOFF.md` explains how each part works, `DESIGN.md` how it looks, `PRODUCT.md` who it is for.

## Tests

```bash
npm test                 # unit tests (Node only)
node build/ci-smoke.cjs  # the smoke check: the real app against a model that runs inside it
npm run journey          # the real app, clicked and typed into, from the first start to an update
```

The last two need a screen; on a Linux server use `xvfb-run -a`.

## Customization

- **Look:** the values in `src/tokens.css` (light and dark). `DESIGN.md` says what each is for.
- **Icons:** edit the SVG files in `assets/icons/`, then `npm run icons`.
- **Experts, templates and apps:** `src/data.js`, `src/skill-catalog.js`, `src/connector-catalog.js`.
- **Your own slash commands** — put a Markdown file in `<project>/.scalemax/commands/` or `~/.scalemax/commands/` (`.claude/commands/` is read too); `review-api.md` becomes `/review-api`, and a subfolder becomes a namespace (`frontend/component.md` → `/frontend:component`). Optional front matter: `description`, `argument-hint`, `model`, `allowed-tools` (only narrows the tools offered). `$ARGUMENTS` and `$1`…`$9` are filled in from what you type after the name, and `@path` attaches files. A project's command wins over one of yours with the same name, and the built-in commands win over both
- **Hooks** — in `.scalemax/settings.json` of the project or of your home folder:

  ```json
  {"hooks": {"PreToolUse": [{"matcher": "workspace_(write|edit)",
    "hooks": [{"type": "command", "command": "./check.sh", "timeout": 30}]}]}}
  ```

  Events: `PreToolUse` (block the call, or allow it without the prompt), `PostToolUse` (adds a note to the result of a call that worked), `PostToolUseFailure` (the same for a call that failed), `UserPromptSubmit` (adds context or blocks the message), `Stop` (exit 2 sends the reply on with your reason, at most three times), `SessionStart` (adds context to a chat's first message), `SubagentStop`, `Notification` and `PreCompact`. A hook gets the event as JSON on stdin and runs in the project folder, outside the sandbox, with your login shell's PATH. Its shell reads no start-up files (`zsh -f` on a Mac, `bash --noprofile --norc` on Linux), so write hooks as scripts or full commands rather than relying on aliases. Exit 2 blocks with stderr as the reason; or print JSON `{decision, reason, additionalContext}`. Each run shows as a step of the reply. Writing `.scalemax/settings.json` always asks you first, even in Bypass, and sandboxed commands cannot write it

- **Skills** — a folder with a `SKILL.md` in `~/.scalemax/skills/<name>/` or the project's `.scalemax/skills/<name>/` (`.claude/skills/` is read too). Front matter: `description` (required), `name` and `allowed-tools` (narrows the tools when you run it as `/name`). Other files in the folder can be read by the assistant with `skill_read`
- **Plugins** — a folder with `.scalemax-plugin/plugin.json` (`{ "name", "version", "description" }`; `.claude-plugin/` is read too) and any of `commands/`, `skills/`, `hooks/hooks.json` (the same format as above) and `.mcp.json` (`mcpServers`). `${SCALEMAX_PLUGIN_ROOT}` in a hook or server command is the plugin's folder

## License

MIT. See [LICENSE](LICENSE).
