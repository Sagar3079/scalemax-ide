# ScaleMax Code and ScaleMax Cowork: implementation plan

Owner's request (2026-11-29): make ScaleMax IDE two products in one app, and bring each to this level.

| | ScaleMax Code | ScaleMax Cowork |
|---|---|---|
| Models | any OpenAI-compatible key (unchanged) | same |
| Runs in | the desktop app only | the desktop app only |
| Code editor | the built-in editor with per-change keep/undo stays | none needed |
| Long tasks | hours, in the background | long tasks, scheduled tasks |
| Isolation | sandbox on Mac and Linux | virtual machine |
| Extending | MCP, hooks, skills, plugins, SDK | skills, plugins, connectors |
| Web | search, fetch, browser control | browser control, hosted Gmail/Drive/Calendar |
| Documents | through skills | Word, Excel, PowerPoint, PDF |
| Install trust | signed, auto-updates | signed, auto-updates |

Not in this plan: running replies on ScaleMax's servers ("cloud"). It needs a server-side service and the owner's go-ahead.

## Global Constraints

Every task follows these. They are also in `.superpowers/sdd/2026-11-29-code-cowork/constraints.md`.

1. **Mode ids never change.** Internally the two modes stay `working` and `coding` (stored tasks, automations and slash-command front matter use them). `working` is the product **ScaleMax Cowork**, `coding` is **ScaleMax Code**. Only Task 1 changes labels and mode UI.
2. **Stack.** Main process is CommonJS in `lib/*.cjs` and `main.js`; the renderer is ES modules in `src/`. No build step, no TypeScript, no new runtime npm dependency unless the task says so.
3. **Renderer rules.** No `innerHTML`, no inline `style=`; build DOM with `createElement`/`textContent`; CSS goes in `src/*.css` on the `--sm-app-*` tokens; the CSP is not loosened. UI follows `DESIGN.md` and `PRODUCT.md`: both themes, 900×700 minimum window, full keyboard access, `prefers-reduced-motion`.
4. **Security rules.** Read `HANDOFF.md` §6 for the area you touch (grep for the keyword; the lines are long). Every new IPC channel goes through `wrap()` in `main.js` (trusted sender) with a paired `preload.js` method. Secrets never cross the bridge and never appear in errors or logs. A tool that changes anything is `readOnly: false`, so Plan refuses it and Basic asks. A tool that sends data to an address the model chose declares `egressUrl(args)`. Anything that runs outside the sandbox uses `alwaysAsk`. Start processes with an argument array and `shell: false`. Text that comes from outside (pages, mail, files, servers) is untrusted data and is labelled so when it goes to the model.
5. **A new tool family** gets its name added to `FAMILIES` and to the right mode(s) in `lib/modes.cjs`, and is wired in two places in `main.js`: `BUILTIN_TOOLS` (near line 384) and the per-reply `families` object in the chat session (near line 658). `combineToolSources` skips a family nothing is wired for.
6. **Shared files.** Other tasks edit `main.js`, `preload.js`, `src/index.html`, `src/app.js`, `lib/modes.cjs` and `package.json` at the same time on other branches. Keep your edits there small and additive; put your logic in new files. Prefer a **new** preload namespace for your feature. Do not edit `build/smoke-check.cjs` unless you changed the method count of an existing namespace (then fix the exact count and say so). Do not edit `HANDOFF.md` or `README.md`: put documentation notes in your report.
7. **Tests.** New behaviour gets `test/<name>.test.cjs` or `.test.mjs` (`node:test`, no dependencies; the test script globs both patterns). Tests must pass on Node 22: a test that waits only on an unref'd timer is cancelled there (HANDOFF §11 gotcha 70), so hold a ref'd timer. Platform-specific tests skip themselves elsewhere.
8. **This machine must stay cool.** You run on the owner's MacBook. Allowed here: reading, editing, and `node --test <one or two test files>`. Not allowed here: `npm install`, `npm ci`, `npx`, the full `npm test`, `npm start`, Electron, builds, Docker, virtual machines, big downloads. For the full suite run `.superpowers/sdd/2026-11-29-code-cowork/ide-remote.sh test <your worktree path>` from the main checkout path given in your dispatch (Linux, Node 22, a minute or two); run it once before your last commit. Mac-only and Windows-only tests are skipped there: say what was not run.
9. **Git.** Work only inside your worktree. First run `/usr/bin/git checkout -b <branch named in your dispatch>`. Commit with `/usr/bin/git` in small commits titled like the repo's history ("Area: what changed"). Never push, never touch another branch or the main checkout.
10. **Report.** Write the full report to the file named in your dispatch: what you built, files, tests and their output, what you could not verify, documentation notes for HANDOFF, and the smoke checks your feature should get. Reply with at most 150 words: status (DONE, DONE_WITH_CONCERNS, BLOCKED or NEEDS_CONTEXT), branch, commit range, one line of test results, concerns.

## Task 1: Two products, ScaleMax Code and ScaleMax Cowork

**Goal.** The app presents two named products instead of two "modes", and a task belongs to one of them.

**Requirements.**
- `lib/modes.cjs`: labels become "ScaleMax Cowork" (`working`) and "ScaleMax Code" (`coding`), with short labels "Cowork" and "Code" and new one-line summaries. `normalizeMode` also accepts the aliases `cowork` and `code`. The two working agreements name the product instead of "Mode: Working/Coding"; their rules stay.
- Renderer: the pills above the message box, the mode chip and its menu, the welcome hero, the status bar and `/mode` use the product names (`/mode cowork|code`; the old words still work). `/help` and search follow.
- **A task has a product.** A task's mode is stored with it at its first message (like its folder) and shown as a small "Code" or "Cowork" mark on its row in the sidebar. Selecting a task shows its product; a new task takes the product currently shown. Requests send the task's own mode. Today a mode switch is refused while any reply runs: with per-task modes, switching between tasks of different products must work while replies run, and only changing the product of a task that already has messages is refused (with a "New task in Cowork/Code" action instead). Tasks saved before this keep working: a task without a stored mode takes the window's last mode.
- Each product's empty state says what it is for in one sentence and offers three example prompts that seed the message box.

**Files.** `lib/modes.cjs`, `src/domain.mjs`, `src/app.js`, `src/composer-ui.js`, `src/slash-ui.js`, `src/index.html`, `src/styles.css`. Tests in the existing mode, domain and slash suites plus new cases.

**Out of scope.** Tool families, rounds, scheduled tasks, anything outside mode naming and task ownership.

## Task 2: Long tasks, background work and scheduled tasks

**Goal.** A reply can work for hours, keeps working with the window closed, and scheduled tasks are a first-class Cowork feature.

**Requirements.**
- **Round budget.** Replace the 30/40 round caps with a budget: default 400 rounds per reply, hard limit 2,000, and a wall-clock limit (setting `longTaskHours`, default 8, 1 to 24). `lib/metrics.cjs` keeps at most 64 usage rounds: beyond that, fold the oldest rounds into one summed entry so no cost is ever dropped. Subagents: 100 rounds and 2 hours.
- **Context over hours.** When pruning old tool results (`makeRoom`) cannot bring the conversation under about 85% of the model's context, summarize the older rounds with one no-tools completion (the same instruction and limits as `provider:compact`) and continue. The summary enters as marked untrusted data; run `learnAddresses` before anything is shortened (gotchas 44, 47, 53). Its tokens and cost join the reply's ledger.
- **At a limit.** The reply ends with a plain note saying which limit was reached, and a **Continue** button under it sends a fixed app-written follow-up (`handleSend({ internal })`).
- **Stop hooks can continue a reply.** A Stop hook that exits 2 or answers `decision: "block"` feeds its reason back as a note and the reply goes on, at most 3 times per reply.
- **Background.** Closing the window no longer stops replies when `settings.repliesInBackground` is on (default on): on macOS the app stays running; on Windows and Linux closing the last window while replies run asks "Keep working in the background?" and keeps the process alive without a window. Reload and renderer crash still stop replies as today. With no window, main itself saves a reply's text, steps and usage into its task (reuse the `run`-id merge automations use in `lib/automations.cjs`), and a reopened window re-attaches to replies still running: a new channel returns the running replies with what they have produced so far, then streaming continues. An approval needed with no window shows a system notification and waits (the existing 15-minute limit); clicking it opens the window on that prompt.
- **Notifications and sleep.** A system notification when a reply that ran longer than a minute finishes, fails or needs approval while the window is closed or unfocused (setting, default on). While replies run, hold `powerSaveBlocker` ('prevent-app-suspension'; setting, default on).
- **Scheduled tasks.** User-facing copy says "Scheduled tasks" instead of "Automations" (ids, keys and channels unchanged). A run streams its progress to an open window like a chat reply (it sends to nobody today). Cowork's empty state gets a "Schedule a task" action.

**Files.** You own `lib/tool-loop.cjs` and `lib/metrics.cjs`. Also `lib/modes.cjs` (rounds only), `lib/subagents.cjs`, `lib/automations.cjs`, `main.js` (window lifecycle, persistence, re-attach, notifications), `preload.js`, `src/app.js`, `src/reply-ui.js`, `src/scheduler.js`. Tests: the tool-loop, metrics, automations and app-send suites plus new ones.

**Out of scope.** Cloud runs. Mode labels (Task 1). Hook events other than Stop (Task 4).

## Task 3: Linux build and a Linux sandbox

**Goal.** ScaleMax IDE builds and runs on Linux, and model commands are sandboxed there as they are on macOS.

**Requirements.**
- `lib/sandbox.cjs` gains a Linux backend on bubblewrap (`bwrap`) behind the same interface (`available()`, the wrap function `lib/commands.cjs` calls, the policy `commandPolicy()` reads). Same policy as the Seatbelt profile: writes only in the project, temp folders and package caches; app data and credential stores are not visible (`.ssh`, `.aws`, `.gnupg`, Git credentials, cloud and kube credentials, browser profiles, other AI tools' sign-ins, shell histories, keyrings); Git hooks and config (also `config.worktree`, `commondir`, nested and worktree Git folders) and `.scalemax/settings.json` are read-only; the session D-Bus and container sockets are closed; network off uses `--unshare-net`. `available()` runs a real probe once and reports why it is unavailable (no `bwrap`, or unprivileged user namespaces blocked, with the fix in plain words). Without it Linux behaves like Windows: every command asks.
- Linux platform behaviour: the shell for commands and jobs, terminal mode through `script`, the login-shell PATH, "Files" wording where macOS says Finder, `computer_open` through `xdg-open` with launchers refused (execute bit, `.desktop`, `.AppImage`, `.sh`, `.run`), reveal through the file manager.
- Build: electron-builder Linux targets AppImage and deb for x64 and arm64 (`npm run build:linux`, `build/build.cjs --linux`), with icon and desktop entry (category Development).
- CI: `ubuntu-latest` joins the test and build matrices in `.github/workflows/ci.yml` (smoke under `xvfb-run`; handle the runner's user-namespace restriction), and Linux files are attached on a `v*` tag.
- Updates on Linux: `lib/updates.cjs` picks the AppImage for the running architecture, verifies it as it does other files, saves it to Downloads and shows it. Touch only the Linux branch of that file.

**Files.** You own `lib/sandbox.cjs` and `lib/commands.cjs`. Also `lib/shell-path.cjs`, `lib/computer-tools.cjs`, `lib/updates.cjs` (Linux only), `package.json` (`build.linux`, scripts), `build/build.cjs`, `.github/workflows/ci.yml`, platform strings in `src/`. Tests: argument and policy builders as pure tests; live sandbox tests that run only on Linux when the probe passes.

**Out of scope.** Virtual machines (Task 8). Signing (Task 10).

## Task 4: Skills, plugins and more hook events

**Goal.** ScaleMax can be extended the way Claude Code can: real skills, installable plugins, and a fuller set of hook events.

**Requirements.**
- **Skills.** A skill is a folder with `SKILL.md` whose front matter has `name` and `description` (optional `mode`, `allowed-tools`). Roots, lowest to highest priority: built-in `assets/skills/` in the app, `~/.scalemax/skills/` and `~/.claude/skills/`, `<project>/.scalemax/skills/` and `<project>/.claude/skills/`, plus enabled plugins. New family `skills` (server id `Skills`) in both modes: the instructions carry a compact list (name and description, capped in total size); read-only tool `skill` loads one skill's body and its file list; read-only `skill_read` reads a file inside that skill's folder only (canonical paths, no links out, 1 MiB). Scripts in a skill run through the normal `run_command`, so the sandbox and permissions apply. `/skill-name` loads a skill from the message box. Skill text is untrusted project content, like `AGENTS.md`. Preferences gets a Skills panel: skills per scope with on/off switches.
- **Plugins.** A plugin is a folder with `.scalemax-plugin/plugin.json` (`.claude-plugin/plugin.json` is read too): `name`, `version`, `description`, and optional `commands/`, `skills/`, `hooks/hooks.json`, `.mcp.json`. Install from a local folder or an https Git URL (`git clone --depth 1`, no shell, hooks off, into `<userData>/plugins/`), or pick from a marketplace: a `marketplace.json` list the user adds by URL or Git repository. Per-plugin enable, update and remove. A plugin's commands and skills are namespaced `plugin:name`. Its hooks need the same approval-by-hash as project hooks and its MCP servers the same confirmation as any stdio server; an update that changes them asks again. New IPC namespace `plugins`; Preferences gets a Plugins panel showing what each plugin contains.
- **Hook events.** Add `SessionStart` (a task's first message), `SubagentStop`, `Notification` (approval needed, reply finished), `PostToolUseFailure` and `PreCompact` (the `/compact` and automatic compaction paths in `main.js`). In `lib/tool-loop.cjs` touch only the PostToolUse call site (Task 2 owns that file and does Stop-continue).

**Files.** New `lib/skills.cjs`, `lib/plugins.cjs`, `src/skills-ui.js`, `src/plugins-ui.js`. Also `lib/hooks.cjs`, `lib/slash-commands.cjs`, `lib/subagents.cjs` (SubagentStop only), `lib/modes.cjs`, `lib/project-notes.cjs` (the skills list in the instructions), `main.js`, `preload.js`, `src/index.html`. Tests for each new module, including path-escape and approval cases.

**Out of scope.** The existing catalog of prompt templates stays as it is (its heading becomes "Skill templates"). Custom subagent definitions. The SDK (Task 9).

## Task 5: Browser control

**Goal.** In both products the assistant can drive a real browser the user can watch.

**Requirements.**
- A separate visible window, "ScaleMax Browser", that the user can watch and use. It has its own persistent session partition (`persist:agent-browser`), no preload, `sandbox: true`, context isolation, no Node. All web permissions are denied. Pop-ups become tabs. Downloads ask and save only inside the task's folder. Only http(s): public addresses, plus `localhost`/127.0.0.1/::1 for dev previews; every other private, link-local or metadata address is refused with `lib/web-tools.cjs`'s byte-level classifier, on every navigation and redirect.
- New family `browser` (server id `Browser`) in both modes. Tools: `browser_navigate` (declares `egressUrl`), `browser_snapshot` (read-only: the page as an accessibility-style outline with element refs plus visible text, capped), `browser_click`, `browser_type` (optional submit), `browser_key`, `browser_scroll`, `browser_back`, `browser_tabs` (list, new, switch, close), `browser_wait`, `browser_console` (read-only), `browser_screenshot` (read-only; a picture goes to the model only when it reads pictures). Drive the page through `webContents.debugger` (CDP) or an isolated world; refs are valid for the snapshot that issued them.
- Safety: click, type and key are changing tools. Typing into a password field or a payment-card field is refused with a clear code, and the user types it in the window. Page text is untrusted data and is labelled. Tabs belong to the task that opened them, and a reply can act only on its own task's tabs. A model-made address asks first through the existing egress rule.
- UI: a Browser button that shows the window; Preferences switch "Let the assistant use the browser" (default on) and "Clear browser data"; plain step labels ("Opened example.com", "Clicked Sign in").
- Use only Electron APIs that exist in both Electron 33 and 45.

**Files.** New `lib/browser.cjs` (the window and tab manager), `lib/browser-tools.cjs`, `src/browser-ui.js`. Also `lib/modes.cjs`, `main.js`, `preload.js`, `src/index.html`. Tests with a fake webContents/debugger: address policy, redirects, password refusal, tab ownership, ref expiry.

**Out of scope.** Controlling the user's own Chrome. Screen, mouse or keyboard control of the computer.

## Task 6: Documents

**Goal.** Cowork creates and reads Word, Excel, PowerPoint and PDF files; Code does it through skills.

**Requirements.**
- Vendoring, like CodeMirror: `build/vendor-documents.cjs` installs pinned `docx`, `exceljs`, `pptxgenjs`, `mammoth`, `jszip` and a PDF text reader plus esbuild in a temp folder (no install scripts), bundles them into `lib/vendor/documents.cjs` with a licence file, and never touches `package.json`. Do not run it on the Mac: run it with `ide-remote.sh vendor <worktree> build/vendor-documents.cjs lib/vendor` and commit the result.
- New family `documents` (server id `Documents`) in both modes. Changing tools: `document_write_docx` (title, headings, paragraphs with bold/italic/links, lists, tables, images, page breaks, header/footer with page numbers), `document_write_xlsx` (sheets, typed cells, formulas, number formats, column widths, header style, freeze panes, filters), `document_update_xlsx` (set cells in an existing workbook), `document_write_pptx` (title, bullet, two-column, image and table slides, notes, a restrained built-in theme), `document_write_pdf` (the same block model as docx, rendered to HTML with a print stylesheet in a hidden, script-less, network-less window and saved with `printToPDF`, so every script and language renders). Read-only `document_read` returns the text of a docx, xlsx, pptx or pdf (capped, labelled untrusted).
- Files are written through `lib/workspace.cjs` so path guards, the per-folder lock, backups and the reply's changes card apply. Add a binary write path there (cap 25 MB) and teach `lib/checkpoints.cjs` binary files: the card shows "Binary file", undo restores the earlier bytes or deletes a created file, with the same revision checks as text.
- Built-in skills in `assets/skills/{docx,xlsx,pptx,pdf}/SKILL.md` (format from Task 4: front matter `name`, `description`) that teach the model how to produce a good document of each kind with these tools. Code's working agreement says to load the matching skill before writing a document.

**Files.** New `lib/document-tools.cjs`, `lib/documents/*.cjs`, `build/vendor-documents.cjs`, `lib/vendor/documents.cjs`, `assets/skills/*`. Also `lib/workspace.cjs`, `lib/checkpoints.cjs`, `src/changes-ui.js`, `lib/modes.cjs`, `main.js`. Tests: each writer produces a file the matching reader reads back; binary undo; caps.

**Out of scope.** Editing an existing docx or pptx in place.

## Task 7: Gmail, Drive and Calendar

**Goal.** In Cowork the assistant can work with the user's Google mail, files and calendar, and ScaleMax can host the sign-in.

**Requirements.**
- New family `google` (server id `Google`) in Cowork, offered only for the Google services the user has connected. Gmail: `gmail_search`, `gmail_read` (read-only), `gmail_draft` (changing), `gmail_send` (always asks, in every mode, showing recipients and subject). Drive: `drive_search`, `drive_read` (read-only; Docs, Sheets and Slides exported as text or CSV), `drive_upload` (a file from the task folder; changing). Calendar: `calendar_list` (read-only), `calendar_create`, `calendar_update` (changing; an event with attendees always asks).
- Tokens come from the existing connector store and refresh as they do today (`lib/connectors.cjs`); the three Google cards get the scopes these tools need and show "Connected · N tools in chat". Requests go only to Google API hosts over https with a host allowlist, size caps and timeouts; the token is never sent anywhere else. Mail and file content is untrusted data and is labelled.
- **Hosted sign-in slot.** New `lib/hosted-oauth.cjs` with `HOSTED_CLIENTS.google = { clientId: '' }`. Empty means off, and the cards use the existing "your own OAuth app" path. When the owner fills in a ScaleMax-owned Google desktop client, Connect on the three cards is one click to Google's consent page with PKCE on the loopback port, with no app registration by the user. A unit test checks the format. Put the owner's steps (Google Cloud project, consent screen, verification for the sensitive scopes) in your report.

**Files.** New `lib/google-tools.cjs`, `lib/hosted-oauth.cjs`. Also `lib/connectors.cjs`, `lib/oauth-catalog.cjs` and its renderer mirror, `src/catalog-ui.js`, `lib/modes.cjs`, `main.js`. Tests with a fake fetch: every tool, refresh on 401, host allowlist, always-ask reasons, the off and on states of the hosted client.

**Out of scope.** Other Google products. Any server-side component.

## Task 8: A virtual machine for Cowork

**Goal.** In Cowork, the assistant's commands run inside a Linux virtual machine that sees only the task's folder.

**Requirements.**
- New `lib/vm/` with one interface (`available()`, `status()`, `ensure({ onProgress })`, `exec({ cwd, command, env, signal, onOutput, tty })`, `stop()`, `remove()`) and three drivers: `lima` (macOS and Linux hosts), `wsl` (Windows), and a fake for tests.
- **Lima driver.** Download a pinned official Lima release for the platform from GitHub into `<userData>/tools/lima/<version>/`, verified against the release's checksum file, from allowlisted hosts (follow the pattern `lib/cli-auth.cjs` uses for the GitHub CLI). `LIMA_HOME` lives under `<userData>/vm/`. One instance from a generated config: `vz` with virtiofs on macOS, QEMU on Linux; 2 CPUs, 2 GiB, 20 GiB disk; a pinned Ubuntu LTS image with its digest; the host home is not mounted; no SSH agent forwarding; only the folders of Cowork tasks are mounted writable (changing the list restarts the instance when no command is running). `exec` runs `limactl shell --workdir …` with an argument array.
- **WSL driver.** Detect WSL 2 and explain in plain words when it is missing. Import a pinned, checksum-verified Ubuntu WSL rootfs as its own distribution under `<userData>/vm/`; turn off drive automount and Windows interop in its `wsl.conf`; mount only the task's folder.
- **Integration.** With `settings.coworkVm` on and the machine ready, model commands and background jobs of a Cowork reply run in the VM instead of the host sandbox, through the same seam `commandPolicy()` and `lib/commands.cjs` give the Seatbelt sandbox (Task 3 refactors that seam for Linux and is already merged in your base). Without the VM, behaviour is unchanged. The VM stops after 15 idle minutes and on quit.
- **UI.** Preferences → Cowork: "Run commands in a virtual machine", a Set up button that states the download size before starting and shows progress, the status, Stop and Remove. The first Cowork command with the switch on and no machine asks once.
- `build/probe-vm.cjs`: a script the owner can run on a real machine that sets up in a throwaway profile, boots, runs a command, writes a file through the mount, checks the host's `~/.ssh` is not visible, then stops and removes everything. Do not run it or download anything yourself.

**Files.** New `lib/vm/*.cjs`, `src/vm-ui.js`, `build/probe-vm.cjs`. Also `main.js`, `preload.js`, `src/index.html`, the command seam. Tests with the fake driver and pure tests of the config and argument builders, checksum checks and mount-list changes.

**Out of scope.** Network policy inside the VM. Running the browser in the VM.

## Task 9: Headless mode and an SDK

**Goal.** Programs can drive ScaleMax IDE without its window.

**Requirements.**
- `lib/headless.cjs` runs one conversation with no window, built on the services main already has (provider, tool loop, workspace session, sandbox policy, hooks, saved MCP servers). The app starts it when launched with `--headless`. Flags: `-p/--print <prompt>`, `--cwd <folder>`, `--product code|cowork`, `--permission plan|basic|bypass` (bypass also needs `--allow-bypass`), `--model <id>`, `--max-rounds <n>`, `--no-mcp`, `--output-format text|json|stream-json`, `--input-format text|stream-json`.
- With `stream-json`, messages are one JSON object per line: `system`, `assistant_delta`, `step`, `approval_request`, `result` (text, usage, cost, changed files) and `error`; the caller may send further user turns, `approval_response` and `stop`. With no responder, a call that needs approval is denied as unattended.
- A headless process must work while the app's window is open elsewhere: it reads the saved providers and secrets but never writes the app's state file, and keeps its own sessions under `<userData>/headless/`. It shows no Dock icon, exits 0 or 1, and treats SIGINT as Stop.
- `sdk/`: a dependency-free npm package `@scalemax/ide-sdk` (ESM with a CommonJS entry and hand-written `.d.ts`): `query({ prompt, cwd, product, permission, model, onApproval, signal })` returns an async iterator of those messages. It finds the installed app per platform or uses `SCALEMAX_IDE_PATH`. It has a README and is not packaged into the app (`build.files`) and not published.

**Files.** New `lib/headless.cjs`, `lib/headless-args.cjs`, `sdk/*`. Also `main.js` (the start-up branch only), `package.json` (`build.files` exclusion if needed). Tests: the argument parser, the line protocol, the runner with a fake provider, and the SDK against a small fake app script.

**Out of scope.** A terminal UI. Installing a command on the PATH.

## Task 10: Current Electron, signing and in-place updates

**Goal.** The app ships on a supported Electron and is ready to be signed, notarized and updated in place the moment the owner adds certificates.

**Requirements.**
- **Electron 33 → 45.** Update `package.json` (also the `allowScripts` entry) and the lockfile with `npm install --package-lock-only --ignore-scripts` (allowed on this machine: it downloads no packages). Read Electron's breaking-changes notes for 34 through 45 and check every Electron API the app uses in `main.js`, `preload.js`, `lib/` and `build/` (protocol handlers, permission handlers, `webContents` events, window options, `powerMonitor`, the dev-app clone in `build/dev-app.cjs`, the runtime check in `build/electron-runtime.cjs`); fix what changed, and note the new minimum macOS version. You cannot run Electron here: list precisely what CI must confirm.
- **Signing when secrets exist.** `build/build.cjs` chooses: with a Developer ID certificate in the environment, electron-builder signs with the hardened runtime and an entitlements file and notarizes with an App Store Connect API key, and the ad-hoc step in `build/after-pack.cjs` is skipped; without one, today's ad-hoc build is unchanged. Windows signs through Azure Trusted Signing (or a certificate file) when its variables are present. CI passes the secrets to the build jobs only and never prints them. Write `docs/signing.md`: what the owner buys, and the exact GitHub secret names.
- **In-place updates on a signed Mac.** The build records whether it is Developer ID signed. When it is, Update now downloads the `-mac.zip`, verifies size and SHA-256 as today, and installs it in place through Electron's `autoUpdater` (Squirrel.Mac) fed from a loopback server that serves only that verified file, then restarts. Unsigned builds keep today's "open the .dmg" path. Touch only the macOS and shared parts of `lib/updates.cjs` (Task 3 adds Linux there).

**Files.** `package.json`, `package-lock.json`, `build/build.cjs`, `build/after-pack.cjs`, new `build/entitlements.mac.plist`, `docs/signing.md`, `.github/workflows/ci.yml` (signing env only), `lib/updates.cjs`, `src/updates-ui.js`, and whatever the Electron upgrade requires. Tests: the build's signing decision as a pure function, the update path choice, the loopback feed serving only the verified file.

**Out of scope.** Buying certificates. Returning secrets to the keychain.

## Task 11: Integration fixes found during the build

**Goal.** Close four gaps that the task reviews found and that no single task owned. Two of them exist in the released app today.

**Requirements.**

1. **The window's replies must not reach the app's own data folder** (exists in the released app). A reply working in a folder that contains the app's data folder (for example the home folder) can read `scalemax-state.json` through the file tools, and write it after one approval in Basic or with none in Bypass (adding an approved hook hash or bypass consent behind the user's back). The headless mode already has the fix: `guardAppData` in `lib/headless.cjs` wraps the workspace session so the file, computer, spec, notes and hook tools refuse anything under the app-data folder (real letter case on disk, case-insensitive on macOS and Windows). Move that guard into a module both use (for example `lib/app-data-guard.cjs`), keep headless on it, and apply it to every chat reply's session in `main.js` (`openChatSession`), to automation runs, to subagents (they use the reply's tools) and to the Workspace tab's own file service where the model's tools reach it. The user's own editor may still open any file the workspace service allows today; say in the report if the user's editor can open the state file and whether that should change. One exception must keep working: a task worktree lives under `<userData>/worktrees/<repo>-<taskId>`; a reply whose folder is such a worktree works inside that one folder and nowhere else under app data (see `isManagedWorktree` and HANDOFF §11 gotcha 62).

2. **The macOS sandbox must not let commands reach the user's terminal multiplexers and editors** (exists in the released app). The Seatbelt profile in `lib/sandbox.cjs` allows connections to Unix sockets (with the network on through `(allow default)`, with it off through `(allow network-outbound (remote unix-socket))`), so a sandboxed command can run `tmux -S /private/tmp/tmux-<uid>/default new-window <cmd>`, or talk to a `screen` or `emacs --daemon` socket, and run a program outside the sandbox. Deny, in both network modes, connections to: the tmux socket folders (`/private/tmp/tmux-<uid>/` and `$TMUX_TMPDIR`), screen's (`/private/tmp/uscreens`, `~/.screen`, `$SCREENDIR`), emacs server sockets (`$TMPDIR/emacs<uid>`, `/private/tmp/emacs<uid>`, `~/.emacs.d/server`, `$XDG_RUNTIME_DIR/emacs`), Zellij, WezTerm, kitty and iTerm2 remote-control sockets where they have known locations, the SSH agent and ControlMaster sockets (`$SSH_AUTH_SOCK`, `~/.ssh/`), the GPG agent sockets (`~/.gnupg/S.*`), and VS Code / JetBrains IPC sockets under `$TMPDIR` (`vscode-ipc-*.sock`, `vscode-git-*.sock`). Keep what legitimately needs Unix sockets working: localhost dev servers and databases the project itself starts (sockets under the project and under the command's own temp folder), Docker is already closed, and DNS behaviour stays as it is. Paths enter the profile only as canonical `-D` parameters, as the existing rules do. Add pure tests on the generated profile and, where the existing Mac live tests run `sandbox-exec`, a live test that a sandboxed command cannot connect to a tmux-style socket in a temp folder standing in for the real one (skipped elsewhere).

3. **Headless mode offers the new tool families that make sense without a window.** `lib/headless.cjs` builds its own `families` map (workspace, web, computer, specs, todos, agents). Add `skills` (with the built-in, user and project roots, as the window does) and `documents` (with a worker-thread parse runner, since there is no window; PDF writing needs a hidden window, so in headless `document_write_pdf` returns a clear "not available without the app's window" error unless a renderer is injected). Do not add `browser` (it needs a window) or `google` (its approvals need a person). The mode's family list still decides what is offered.

4. **Linux: submodule Git folders under skipped folder names are still writable in the sandbox.** `lib/sandbox.cjs` puts the `.gitmodules` paths into the guard's stamps but not into the read-only binds, and an existing `.git` folder's stamp is only its inode, so a sandboxed command can edit such a submodule's `.git/config` (for example `core.fsmonitor`) unseen. Bind every `.git` found at a `.gitmodules` path read-only, like the others, and make the guard's stamp for an existing Git folder cover the files that decide what runs (`config`, `config.worktree`, `commondir`, the `hooks` folder listing with sizes and modification times), not only the inode.

**Files.** New `lib/app-data-guard.cjs`. Also `lib/headless.cjs`, `main.js` (the chat session and automation wiring only), `lib/sandbox.cjs` (the macOS profile and the Linux submodule binds), `lib/sandbox-guard.cjs` (stamps). Tests for each item; item 1 needs a test that a window reply in a folder containing the app data cannot read or write the state file in any permission mode, and that a task worktree still works.

**Out of scope.** Anything else. Do not refactor.
