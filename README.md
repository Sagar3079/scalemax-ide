# ScaleMax IDE

ScaleMax IDE is a desktop app for AI-assisted work, for macOS, Windows and (in this version, new and not yet released) Linux. It has two products. **ScaleMax Code** is a coding agent in your project: it explores, changes the code and runs your tests. **ScaleMax Cowork** does research, documents and everyday work on your computer with you. Both pair a chat-first task workspace with a tabbed code workspace, an assistant configurator with MCP tools, skills and plugins, a browser the assistant can drive, an Experts · Skills · Connectors catalog, scheduled tasks, and a frameless window on macOS. The app is built with Electron; the renderer is plain ES modules with no build step, so `src/` is the source of truth you edit directly. Some files are generated and committed: the code editor, CodeMirror 6, ships as `src/vendor/codemirror.js`, made by `node build/vendor-codemirror.cjs`, and the libraries for Word, Excel, PowerPoint and PDF files ship as `lib/vendor/documents.cjs`, made by `node build/vendor-documents.cjs`, and the viewer's libraries ship in `src/frames/vendor/`, made by `node build/vendor-viewer.cjs`. Never edit them by hand.

## Screenshots

| Chat | Chat, dark | Workspace |
| --- | --- | --- |
| ![A finished reply with its steps, changes card and cost](docs/screenshots/chat-light.png) | ![A second task mid-reply in the dark theme, the companion and the sidebar tag showing it at work](docs/screenshots/chat-dark.png) | ![The editor with the reply's change under inline review](docs/screenshots/workspace.png) |

| Assistant | Experts & resources | Scheduled tasks |
| --- | --- | --- |
| ![Provider connection and model](docs/screenshots/assistant.png) | ![Experts, skills and connectors](docs/screenshots/experts.png) | ![Scheduled tasks](docs/screenshots/automation.png) |

The screenshots were taken before the two products, the ScaleMax Browser and the new Preferences panels (Long tasks, Browser, Skills, Plugins). They show the same chat, workspace and views, with the older names "Working", "Coding" and "Automation".

## Install the app

Download the newest version from [Releases](https://github.com/Sagar3079/scalemax-ide/releases):
- **Mac:** the `.dmg` for your Mac's processor: `-arm64.dmg` for Apple silicon (M1 or later), `-x64.dmg` for an Intel Mac ( → About This Mac says which). From 1.0.0 beta 8 it needs **macOS 13 (Ventura) or later**; up to 1.0.0 beta 7, macOS 11 was enough.
- **Windows:** `ScaleMax-IDE-Setup-<version>-x64.exe`, for 64-bit Windows 10 or 11. See [Windows](#windows) for what differs there.
- **Linux (new in this version, not yet released):** `ScaleMax-IDE-<version>-x86_64.AppImage` or `-arm64.AppImage`, or the `.deb` for your architecture. See [Linux](#linux).

### Mac

1. Open the `.dmg` and drag **ScaleMax IDE** into Applications. It installs as `ScaleMax IDE.app`, so it sits next to ScaleMax Studio if you have that too.
2. Open ScaleMax IDE. The app is signed ad hoc rather than by a registered Apple developer, so the first time you open a new version macOS stops it:
   - **macOS 15 (Sequoia) and later:** macOS says it could not verify that ScaleMax IDE is free of malware. Click **Done**, open **System Settings → Privacy & Security**, scroll to the message about ScaleMax IDE and click **Open Anyway**, then confirm with your password or Touch ID. Right-click → Open no longer works on macOS 15.
   - **macOS 14 and earlier:** in Applications, Control-click ScaleMax IDE, choose **Open**, then **Open** again.
3. Coming from 1.0.0 beta 4 or earlier? Enter your API key again once in **Assistant**, and likewise connector tokens and MCP server secrets. Those versions kept them with the macOS keychain. ScaleMax IDE no longer uses the keychain, so it never asks for keychain access. Your settings and tasks carry over.

If you prefer Terminal, this clears the download flag so the app opens without step 2:

```bash
xattr -dr com.apple.quarantine "/Applications/ScaleMax IDE.app"
```

Versions up to **1.0.0 beta 3** were not signed, and macOS may call them "damaged". Download a newer version, or run the command above with that version's name, `ScaleMax.app`.

ScaleMax IDE keeps its settings, tasks and encrypted keys in `~/Library/Application Support/scalemax-ide`, together with `secrets.key`, which encrypts them and only your account can read.

### Windows

1. Run `ScaleMax-IDE-Setup-<version>-x64.exe`. The installer isn't signed, so Windows may say "Windows protected your PC". Click **More info**, then **Run anyway**.
2. It installs for your account only (no administrator rights needed), adds ScaleMax IDE to the Start menu and opens it.

Settings, tasks and encrypted keys live in `%APPDATA%\scalemax-ide`. Uninstall it from **Settings → Apps**.

What differs from the Mac:
- **Commands always ask:** Windows has no sandbox for the commands the assistant runs, so ScaleMax asks before every one of them, in every permission mode.
- **GitHub CLI:** the automatic GitHub CLI install is Mac-only. Install `gh` yourself, or use a token.
- **Menu bar:** the window uses Windows' own title bar, and the menu appears when you press **Alt**.

### Linux

The Linux build is new in this version. Our automated tests build it, run the app and its command sandbox on Ubuntu 24.04, and install and start the x64 .deb there, but nobody has used it on a Linux desktop yet.

1. **AppImage:** make the file executable (in Files, Properties → allow it to run as a program, or `chmod +x` in a terminal) and open it. **.deb:** install it with your package tools, for example `sudo apt install ./` followed by the file's name.
2. **For the sandbox** (recommended): install `bubblewrap` (`sudo apt install bubblewrap`; the .deb recommends it). Without it, ScaleMax asks before every command the assistant runs, as on Windows. For commands in the sandbox to reach the network on a desktop session, also install `passt` (it provides `pasta`); without it those commands get no network and ask to run outside the sandbox when they need it. **Preferences & about → Commands** says what is missing and how to install it. Reopen ScaleMax IDE after installing either.
3. **Ubuntu 23.10 and later** block the unprivileged user namespaces that bubblewrap and the AppImage's own Chromium sandbox need. If the AppImage does not start, or Preferences says the sandbox is unavailable because user namespaces are blocked, allow them with `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` or an AppArmor profile for the app (Preferences names both). The .deb's install script is set up to install, where that restriction is on, an AppArmor profile (`/etc/apparmor.d/scalemax-ide`) that lets ScaleMax IDE create the user namespaces Chromium's sandbox needs, and if the profile cannot be loaded it makes Chromium's sandbox helper setuid instead; removing the package removes the profile. The command sandbox (bubblewrap) is a separate program and still needs the setting or a profile of its own. **What is known:** CI installs the x64 .deb on Ubuntu 24.04 with the restriction on, starts the installed app and removes it again, and that passes; nothing has been installed on a person's Linux machine, and the arm64 .deb, other distributions and the AppImage under the restriction have no check at all.

Commands the assistant runs, background commands and hooks start bash without its start-up files (`bash --noprofile --norc`), so aliases and settings from `~/.bashrc` are not there; the PATH still comes from your login shell. Settings, tasks and encrypted keys live in `~/.config/scalemax-ide`. In the sandbox, Git folders are read-only, so commits and new branches run outside it (you are asked each time) or through **Commit…**.

### Updates

ScaleMax IDE checks GitHub for a newer version when it starts and every six hours. A beta is offered newer betas; a stable version only stable releases. When one is out, the status bar says **Update to …**. **Update now** is in **Preferences & about → Updates**, and **Check for updates** asks right away.
- **Windows:** **Update now** downloads the installer, closes ScaleMax IDE, installs the update and opens the new version. The installer starts only once ScaleMax IDE has really closed: if you cancel the close (to keep unsaved changes or a running reply), nothing is installed, the download stays, and Preferences says the update is ready; it installs the next time ScaleMax IDE quits, or when you choose **Update now** again.
- **Mac:** a release whose notes say it needs a newer macOS than this Mac has is not offered: the status says which macOS it needs. (Copies of 1.0.0 beta 7 and earlier do not know this yet: on macOS 11 or 12 they offer beta 8 anyway, and it will not open there. Stay on beta 7 on those Macs.)
- **Mac:** **Update now** downloads the `.dmg` and opens it. Quit ScaleMax IDE, drag the new copy onto Applications, choose **Replace** and open it again. Apple only lets an app install its own updates when it is signed with a paid Developer ID; a build signed that way is set up to install the update itself and open again (and to open the `.dmg` if that fails); this has not been tried yet. Released versions are not signed that way yet.
- **Linux:** **Update now** saves the new AppImage in Downloads and shows it. Make it executable, quit ScaleMax IDE and open the new file. An installed .deb updates with your system's package tools.
- **Integrity:** a download is used only if its size and SHA-256 checksum match what GitHub publishes for that release file.
- **Privacy:** GitHub sees your computer's address and the app's version number, nothing else. To stop the automatic checks, turn off **Check for updates automatically** in the same place.

### Counting copies

From 1.0.0 beta 12, each copy of the app says once a day that it is in use, so the developer knows how many people use it.
- **What's sent:** a random number the copy made for itself, the version, whether it runs on Mac, Windows or Linux, and the chip (arm64 or x64). Never your name, keys, messages, files or folders.
- **Where it goes:** to `dashboard.scalemax.pro`, which keeps it without your network address.
- **To stop it:** turn off **Count this copy** in **Settings**, under **Your data stays yours**.

### Bug reports

**Report a bug** in **Preferences & about** (or `/bug` in the message box, or "bug" in search) sends the developer a short message about a problem.
- **What's sent:** your message, the app's version and your system (for example macOS 15.1, arm64). No name, files, chats, settings or keys. A random ID, made at your first report, tells your reports apart without saying who you are.
- **Where it goes:** to a small Cloudflare Worker (`relay/`), which forwards it to the developer's Telegram. The Worker keeps network addresses only as salted hashes, and deletes counts older than 24 hours when the next report arrives.
- **Limits:** 3 reports per install in 24 hours, 10 per network address and 100 in total.
- A build whose `REPORT_URL` in `lib/bug-report.cjs` is empty has no Report a bug. Setting up the relay: `relay/README.md`.

## Features

New in this version (not yet released; none of it has been tried in the running app yet):

- **Voice mode (1.0.0 beta 11, with a ScaleMax key)** — **push-to-talk:** hold ⌘⇧Space on a Mac (Ctrl+Space on Windows and Linux; Settings → Voice offers others, or off), say what you want, let go, and your words land in the message box; a quick tap listens until you tap again, and the microphone button does the same with clicks. **Send what I say at once** (off by default) sends them too. **Read aloud:** the speaker beside the microphone reads each finished answer of the task on screen with ScaleMax Voice, without code and Markdown signs and cut at about 1,500 characters ("the rest is on screen"); Stop or Escape ends it. **Hands-free:** the voice-mode button listens, sends what you said when you pause, reads the answer, and listens again; the strip above the message box says what it is doing, with Stop always there, and after a restart it waits for **Listen**. It never sends by itself under Bypass permissions, after five answers with no key or click ("Are you still there?"), or for one word alone: those words wait in the message box. An answer is never read while the microphone is open. **Settings → Voice** picks the voice (with a sample), its speed, sending at once, reading aloud from the start, and the push-to-talk keys. What you say is written down with ScaleMax Transcribe (transcription minutes) and answers are spoken with ScaleMax Voice (voice characters), both from your key; when either runs out, ScaleMax says so with **Top up**, which opens Voice credits. The speaker and voice mode appear once ScaleMax Voice is switched on for your key. The microphone opens only for a few seconds after you ask to be heard, never by itself
- **Two products: ScaleMax Code and ScaleMax Cowork** — pick one with the pills above the message box, the product chip next to it, or `/mode code` and `/mode cowork`. **Code** works in your project like a careful engineer: it reads before it edits, makes small changes and runs your tests. **Cowork** does everyday work with you: research on the web, files and documents, your clipboard, and Gmail, Drive and Calendar when you connect them. Each task keeps the product it started in; a started task offers "New task in Code" (or Cowork) instead of switching. An empty task shows three examples to start from, and the status bar shows the product of the task on screen
- **Long tasks** — a reply can take up to 400 rounds of tool calls and work for up to 8 hours (Preferences → Long tasks: 1 to 24 hours). When it reaches a limit it says where it stopped, and **Continue** lets it carry on. Long replies summarize their own older steps to stay within the model's context, and the summary's cost shows in the reply
- **Keeps working when you close the window** — replies go on with the window closed (on Windows and Linux ScaleMax asks first and shows a tray icon), and reopening the window shows them live again. A notification tells you when a reply that ran a minute or more finishes, or needs your approval; it names the task, never what the reply said. ScaleMax keeps the computer from sleeping while a reply works (the screen can still turn off). Each can be switched off in Preferences → Long tasks
- **Scheduled tasks** (formerly Automations) — runs now stream into their task while the window is open, and Cowork's empty task has a **Schedule a task** button
- **Skills** — folders with a `SKILL.md` that teach the assistant a kind of work. ScaleMax lists them to the assistant and it loads the one that fits; `/skill-name` uses one directly. They come from ScaleMax itself (Word, Excel, PowerPoint and PDF), your `~/.scalemax/skills` (or `~/.claude/skills`), the project's `.scalemax/skills` (or `.claude/skills`) and plugins. Preferences → Skills switches each on or off
- **Plugins** — install a bundle of commands, skills, hooks and MCP servers from a folder, a Git address or a marketplace (Preferences → Plugins). Commands and skills work at once; hooks run only after you allow them and servers are added only after you confirm their exact commands, and any change to the plugin asks again
- **More hook events** — besides PreToolUse, PostToolUse, UserPromptSubmit and Stop: PostToolUseFailure, SessionStart, SubagentStop, Notification and PreCompact. A Stop hook can now send a reply on (at most three times)
- **Word, Excel, PowerPoint and PDF** — in both products the assistant writes documents with headings, tables, images, headers, footers and page numbers; workbooks with typed cells, formulas, frozen headers and filters; presentations; and PDFs. It reads the text of all four. Each file it writes is in the reply's changes card and can be undone. Files it reads are opened in a separate helper process with memory and time limits (a headless run parses them in a worker thread of its own process, with a heap limit)
- **Documents, web pages and folders, inside the app** — a PDF, Word, Excel or PowerPoint file opens in ScaleMax itself, from a card under a reply, an attached file or the Files tab (macros never run; a `.doc`, `.xls` or `.ppt` opens in its own app). A web page the assistant made runs in a preview that follows the file as it changes, at computer or phone width; it has no internet until you press **Load them**. Drop a whole folder on the message box to attach it, or on the file tree to copy it in.
- **A browser the assistant can drive** — the **Browser** button opens the ScaleMax Browser, a window of its own where the assistant opens pages, reads them, clicks, types and takes screenshots while you watch, including your own dev server on localhost. Other addresses on your network are refused, it never fills in passwords, card numbers or one-time codes (you type those). A file a page downloads is held outside your project, in a private temporary folder, and is never saved in Plan; it goes into the task's folder only when the assistant saves it, which asks first in Basic and Manual, always asks for the hooks settings file (`.scalemax/settings.json`), and is refused for programs and scripts that would run when opened. A download you start yourself in the browser window asks you and goes to your Downloads folder. Before it opens a page on a site where you are signed in in that window, at an address you did not type yourself in the conversation (a link from a mail, a page or a file, or one the assistant wrote), it asks: **Open <site> while you are signed in there?**, once per site per reply (**Allow <site> in this reply**), in Plan, Manual and Basic; Bypass does not ask, and your own dev server on localhost never does. Each subagent gets browser tabs of its own, closed when it ends, and asks the same way; an "explore" subagent has no browser. Preferences → Browser switches it off and clears its sign-ins
- **Gmail, Drive and Calendar in Cowork** — once a card is connected, Cowork can search and read mail, write drafts, send mail (it asks every time, in every mode except Plan, where it is refused), search and read Drive files, upload a file of the task folder to Drive (it asks every time, in every mode except Plan, where it is refused, and says which file, its size and which folder it goes to), and list, create and change events (it asks whenever guests would hear about it). For now each card is connected with a Google OAuth app of your own; a one-click ScaleMax sign-in for Google is not available yet. Connections made with an earlier version need connecting again before the assistant can write
- **Headless runs and an SDK** — `ScaleMax IDE --headless -p "…" --cwd <folder>` runs one conversation without a window and prints it as text or JSON lines, for scripts and CI. It uses your saved provider and settings without changing them. `sdk/` wraps it for Node.js (see [SDK](#sdk))
- **Linux** — an AppImage and a .deb for x64 and arm64, with the assistant's commands in a bubblewrap sandbox (see [Linux](#linux)). In a repository whose Git submodules ScaleMax cannot read (a split or sparse index, for example), commands run outside the sandbox and ask you first, saying why
- **A virtual machine for Cowork's commands (off by default; tried on one Mac so far, not yet on Windows or Linux)** — **Preferences & about → Cowork → Run commands in a virtual machine** sets up a small Linux machine (Lima on a Mac or Linux PC, about 630 MB to download; a WSL 2 distribution on Windows, about 370 MB) and runs Cowork's commands there as an account of their own without admin rights. It is built so that each command sees only its own task's folder, with its Git folders and hook settings read-only. If that folder holds private data (your keys, other tools' sign-ins, browser profiles, ScaleMax's own data, as when it is your home folder), it is built to hide those places from the command, or, where it cannot be sure to (on a disk that ignores upper and lower case, as Mac and Windows disks usually do), the task runs its commands on this computer instead, in the sandbox or asking first. That choice is made once, the first time the folder is used, and kept until ScaleMax quits: if private data that cannot be hidden appears later in a folder that uses the machine, the command is refused and says why, rather than moved out of the machine. With the network on, services on this computer that listen on all its network addresses can be reached through its local network address (Lima blocks only the way to this computer itself; WSL has no firewall), and on Windows WSL's `localhostForwarding` setting (in your `.wslconfig`, which ScaleMax leaves as you have it) can make a server started in the machine appear on Windows' localhost. On Windows the machine image is for x64 PCs only; on a Linux PC you install QEMU yourself (Preferences says what to install). ScaleMax Code keeps using the sandbox. So far it has run on one Mac (Apple silicon), where its checks (`node build/probe-vm.cjs --yes`) all pass. It has not run on a Windows PC or a Linux PC yet, so leave it off there, and keep in mind that no one has used it day to day; on a Mac, a folder that holds private data still runs its commands on this computer, as described above
- **A safer sandbox on macOS** — commands the assistant runs can no longer reach your running tmux, screen, Emacs, Neovim, VS Code, terminal or SSH and GPG agent sessions at their usual places; a socket at a path you chose yourself (`tmux -S ~/x`, kitty's `listen_on`) is not covered. Separately, a reply's file, document and other tools can no longer reach ScaleMax's own data folder, on every system, even in a folder that contains it (such as your home folder); commands you let run outside the sandbox, and MCP servers, still can
- **A calmer look, with pixel-art characters** — one aligned column on the New task page, two product cards, soft colours in light and dark, and the pages renamed in plain words (Chat, Files, Assistant, Experts, Apps, Schedule, Settings). The experts, the companion beside a reply and the two product marks are drawn as pixel art from grids in `src/pixel-characters.mjs` (no picture files).
- **Top up** — the button at the bottom of the sidebar opens ScaleMax's top-up page in your browser, already signed in to the account behind the saved key, through a link that works once and for a few minutes. The key itself is never put in an address. Without a ScaleMax key it opens the plans page. (A key the website cannot make a link for opens the sign-in page instead.)
- **Any window size** — the layout holds from the smallest window (900×700) to very wide and very tall ones: the message box stays on screen, the product cards and the message box share one column, and the first-run prompts (choose a folder, connect a model) shrink to fit short windows.
- **A tidy message box** — the controls under your message stay on one row. Names always show in full first (the model, the folder, an expert or skill); the smaller words ("Thinking · High", "of context", the product, "Specs") show whenever there is room for them whole and step aside when there is not, and each control's tooltip still says them. Only a task with an expert or skill chip on a narrow window takes a second row. Until a model is connected the button beside Send reads **Connect a model** and opens Assistant; the app says "No model connected" in one place, the status bar, and the same two phrases are used everywhere.
- **Its own controls everywhere** — every dropdown, date and time picker, number field, slider, checkbox, radio button, tooltip and "Are you sure?" question is drawn by ScaleMax in its own look, in light and dark, and works from the keyboard. The real form control stays underneath as the source of truth, so the rest of the app reads and sets it as before. The questions asked when you close, reload or quit with unsaved files or a running reply, when you quit while replies work in the background, when you close the window on Windows and Linux while replies run ("Keep working in the background?"), and when you save a download in the ScaleMax Browser are asked in the same sheet too; the one about leaving names the files with unsaved changes. If the window cannot show its sheet, the system's own message box asks instead, so nothing is ever left unasked. Left to the operating system: the file and folder chooser, the menu bar and the tray menu.

And from earlier versions:

- **API-key provider connection** — connect the ScaleMax endpoint (or any OpenAI-compatible endpoint) with an `sm_live_` key; the key is encrypted at rest (without the macOS keychain) and never crosses the renderer bridge
- **Real chat, streamed** — replies appear as they are written; every file the assistant reads or edits and every command it runs shows as a step (with the command's output while it runs), folded above the answer when it is done. Stop keeps what was written so far. Reloading the window stops the replies it was showing and keeps what they had written, with a note so the assistant knows the window went away (a crashed window stops them too); scheduled tasks keep running. Closing the window did the same up to 1.0.0 beta 7; in this version replies keep working (see above)
- **Review and undo what a reply changed** — under every reply that changed files, a card lists them with their added and removed lines; open one to see the diff, then keep it or undo it (file by file, or all at once). Undo never overwrites work done since, and the assistant is told what you undid. A file the reply changed that is open in the editor shows each change inline with Keep / Undo (see Workspace below)
- **Commit, push and open a pull request** — **Commit…** on a reply's changes card, in the Git panel or in a worktree's header ticks the reply's files (secret-looking files are never ticked or sent), suggests a one-line conventional commit message from your provider, commits to the current branch or a new `scalemax/<name>` branch, runs your commit hooks unless you tick "Skip hooks", then pushes and opens a pull request through the GitHub CLI with a link to it. Git runs with your own identity, settings and credentials; these are your actions, never tools the assistant can call. The Workspace header shows the branch with commits ahead ↑ and behind ↓; the Git panel adds Pull (fast-forward only) and Switch branch (stashing your changes if you ask)
- **A worktree per task** — a new, empty task in a Git repository can work in its own checkout (`<app data>/worktrees/<repo>-<task>` on a `scalemax/<name>` branch), so its changes stay out of your main checkout until you merge them. Its header offers Show in Finder, Commit, Merge into the base branch (in your main checkout, which must be clean and on that branch; a conflicting merge is undone), Create PR and Remove (the branch is kept)
- **Rewind, fork and export conversations** — under any of your messages, **Rewind to here** puts that message back in the message box and can undo the later replies' file changes (newest first, never over newer edits, with a list of what stayed); **Fork from here** copies the conversation before that message into a new task in the same folder, with the message waiting in the message box. **Recent sessions** (⌘⇧O) searches your tasks, and **Export transcript** saves a task as Markdown
- **Subagents** — in both products the assistant can hand a self-contained piece of work to a subagent with its own fresh conversation. An "explore" subagent only reads; a "general" one can do what the reply can, under the same permission, approvals (labelled "Subagent: …") and sandbox. Up to three run side by side, each shows as a collapsible group in the reply with its own steps, its file changes land in the reply's changes card and its tokens in the reply's cost, and Stop ends them all. Your PreToolUse, PostToolUse and PostToolUseFailure hooks run for a subagent's tool calls too, and each subagent has browser tabs of its own
- **Slash commands** — type `/` at the start of a message for a command menu: `/bug [what went wrong]` (opens Report a bug, when this version has it), `/clear`, `/compact`, `/cost`, `/help`, `/init`, `/mode code|cowork`, `/model`, `/plan` and `/review [focus]` (a read-only review of the folder's uncommitted changes, run in Plan permission), plus your own commands written as Markdown files (see Customization), plugin commands and skills
- **Hooks** — run your own shell commands before or after a tool call, when you send a message, or when a reply ends: block a call, allow it without a prompt, add a note or extra context. A project's hooks run only after you allow exactly that set, and any change asks again; Preferences → Hooks switches each one on or off (see Customization)
- **Long-running commands without losing the reply** — the assistant can run a dev server, watcher or long build in the background, then read its output, type into it or stop it. A bar above the composer shows what is running; **Show** opens a jobs dialog with live output and controls. Background commands stay with their project, are stopped when ScaleMax quits and never need `&`
- **Tokens and cost you can see** — every reply shows the tokens it used and what it cost with your provider's published prices, and the chat header keeps a running total for the task. When a provider does not report usage or prices, ScaleMax says so instead of showing a made-up `$0.00`
- **Conversations that stay in context** — type `/compact` (or use Compact) to summarize older turns: your transcript stays exactly as it is, only what the model sees is shortened. If your model publishes a context limit, ScaleMax compacts automatically before a message would overflow it, and leaves your message in the box if it still would not fit. Preferences → Conversation turns the automatic behaviour off
- **Plan before anything changes** — set permissions to **Plan** and the assistant can only look: it reads and searches, then answers with a plan, and every tool that would change something is refused outright, so there is nothing to approve by accident. Your folder is untouched, notes included. When you agree, **Run this plan** puts your permission back where it was and the assistant carries the plan out
- **Write a feature down before you build it** — the assistant keeps requirements, a design and a task list per feature as plain Markdown in your project (`.scalemax/specs/<feature>/`), one document at a time so you can correct each one before the next. The **Specs** chip in the composer shows how many tasks are still open; the dialog shows the three documents and lets you tick a task off yourself. Because they are ordinary project files, they show up in the reply's changes card and can be undone like any other edit
- **Nothing leaves without you knowing** — pages the assistant finds or you give it open on their own, but an address it puts together itself asks first ("Open an address on …?", with an option to allow that site for the rest of the reply), so a file or web page that tries to talk it into sending your data somewhere cannot do it quietly. Reading your clipboard always asks. A server's own "read-only" labels only count once you trust that server. Local addresses stay unreachable in every spelling
- **Sandboxed model commands** — on macOS (and with bubblewrap on Linux, in this version), the assistant's foreground and background commands default to a Seatbelt sandbox: project/temp/cache writes only, credential and app-data reads blocked (shell histories, browser data and other AI tools' sign-ins too), no Git hook/config changes (in a task's worktree no commits either: use **Commit…**), no writing ScaleMax's hook settings, no clipboard, Docker or desktop control, and signals only to processes the command started itself. Preferences → Commands controls sandbox/network; turning network off still allows localhost. Leaving the sandbox, or typing into an already outside-sandbox command, always asks one at a time — including in Bypass. Your own Workspace terminal is never sandboxed
- **Keeps going, and sees what you show it** — a rate limit, an overloaded server or a dropped connection is tried again on its own, an answer cut off at the length limit is continued, and long tasks stay within the model's context. For multi-step work the assistant keeps a to-do list you can watch. Paste or drop a picture into the message box (for models that can read pictures), or type `@` to send a file from your folder along with your message — or `@folder/` for a two-level listing, `@https://…` for a web page (fetched with the same guards as the assistant's own page reading) and `@job:j2` for a background command's recent output
- **Several tasks at once** — start a task, switch to another one (in another folder too) and ask there while the first keeps working; the sidebar shows which tasks are working and which finished while you were away
- **Two products that really differ** — **Cowork** researches on the web, works with your files and hands results back (it can put something on your clipboard or open a file you asked for; apps, programs and launchers are never opened, only shown in the Finder); **Code** explores your project, makes focused changes and runs your tests before it reports. Earlier versions called them Working and Coding
- **Every task lives in a folder** — a conversation starts once you choose a folder (any folder, the Desktop included), and after the first message the task stays in that folder. The sidebar lists your projects with their tasks and a **+** to start another task in the same folder; New task lets you pick a different one
- **Clean replies** — answers are formatted (headings, lists, tables, code blocks with a Copy button) instead of showing raw Markdown symbols
- **Works in your project folder** — pick a folder from the folder menu (recent folders included; the last one opens again at start). The model can list, read, search, edit and write its files and run commands there (reads run on their own in Basic; changes and commands ask first unless you chose Bypass all). Each chat remembers its folder. Secret files such as `.env` and keys stay off limits
- **Project notes** — on the first message in a folder ScaleMax writes `.scalemax/SCALEMAX.md` (overview, stack, commands, structure) and reads it, plus any `AGENTS.md`, `CLAUDE.md` or `.kiro/steering` files, into every chat there. Type `/init` to have ScaleMax rewrite the notes after reading the project; Preferences → Projects turns the automatic notes off
- **MCP tools, resources and prompts** — add Model Context Protocol servers (local stdio commands or remote Streamable HTTP endpoints); the model can call their tools during chat, under the same permission modes as the built-in tools, and each call is listed under the reply. It can also list and read a server's resources (a made-up address on a server you don't trust asks first), and a server's prompts can be filled in from its panel in the MCP view and inserted into the message box. Servers switched on for chat start in the background shortly after launch; one that is not ready within 5 seconds is left out of that reply with a note instead of holding it up. A reply can offer at most 128 tools: when servers bring more, the reply says which servers lost how many tools, and the assistant is told the same
- **Composer controls** — pick the model next to Send, turn thinking on or off and set reasoning effort; tool permissions: Plan (read-only, propose first), Manual (ask every time), Basic (read-only tools run automatically) or Bypass all (autonomous, after your consent)
- **Image & video** — pick an image or video model in the model menu; its options (size, quality, aspect ratio, resolution, duration, edit, image-to-video) appear above the message box, results show in the chat with Download
- **Several providers** — save more than one provider; the model menu lists all of their models
- **Seven views**, one click away in the sidebar:
  - **Chat** — the chat-first workspace with the two products and example chips
  - **Workspace** — an IDE layout: file tree with filter and Git decorations, a tabbed CodeMirror 6 editor, Terminal / Git changes / Diff panel with Commit, Pull and Switch branch, the branch with ahead/behind in the header, resizable panes. The editor highlights 22 languages and has multiple cursors (⌘D, Alt+click), find/replace (⌘F / ⌘⌥F), go to line (Ctrl+G), ⌘/ comments, folding, completion and auto-closing brackets; each tab keeps its own undo history, selection and scroll, and a file's line breaks (CRLF) and indentation are kept. When a reply changes a file you have open (with no unsaved edits), the tab shows each change against the earlier text with Keep / Undo per change and a bar to step through them (F7 / Shift+F7), keep or undo all, or open the full review
  - **Assistant** — provider connection, model catalog, system prompt, temperature, permissions and MCP servers (with each server's resources and prompts)
  - **Experts & resources** — animated expert characters, prompt templates, your own custom experts and skills, and community references
  - **Connectors** — the apps connected to your ScaleMax key, the same list as on dashboard.scalemax.pro: connect one here and it is connected on the website and in Web Chat too, and the other way round. Their tools are available in chat in both products. Every card shows the app's own logo. Below them, the 40 connectors that live on this computer (one-click sign-in for 14 of them, otherwise OAuth with your own app or an access token)
  - **Scheduled tasks** (called Automation before this version) — once, hourly, daily, weekly, monthly or every-N-minutes schedules with run now, pause/resume, edit and run history. Automations run on schedule while ScaleMax is running, also with its window closed (Preferences → Scheduled tasks → "Run scheduled tasks when the window is closed", on by default; when it is off, a run that comes due waits for a window and then runs once). A run that needs your approval while no window is open is refused at once and named under its reply
  - **Preferences & about** — theme, long tasks, commands sandbox, scheduled tasks, the browser, skills, plugins, hooks, updates, local data and app information
- **Search across tasks** with an overlay, plus a collapsible sidebar
- **Secure Electron renderer** — `contextIsolation: true`, no node integration; all filesystem and credential access goes through the preload bridge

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

In browser preview, tasks, settings and automations persist to `localStorage` instead of the Electron user-data file. Because a conversation needs a folder, the preview keeps a small demo folder (`demo-project`) in memory: **Open folder…** offers it, the Workspace view can browse and edit it (edits last until the tab is reloaded), and sending a message gets a labelled demo reply instead of a real one. Provider, connector, MCP, Git and real file access need the desktop app.

> The shim is a **no-op inside Electron** — if `preload.js` has already installed the real bridge, `web-shim.js` does nothing. It is safe to ship.

## Building a distributable

```bash
npm run build       # on a Mac: the .dmg and .zip, for Apple silicon and for Intel
```

```bash
npm run build:win   # on Windows: the installer .exe
```

```bash
npm run build:linux # on Linux: the AppImage and .deb, x64 and arm64 (new in this version, not built yet)
```

Everything is written to `dist/`:
- **Mac:** `ScaleMax IDE.app` twice (`mac-arm64/` for Apple silicon, `mac/` for Intel), with `ScaleMax-IDE-<version>-arm64.dmg` and `-arm64-mac.zip`, and `ScaleMax-IDE-<version>-x64.dmg` and `-x64-mac.zip`. An Apple silicon Mac builds both; `npm run build:dir` makes only the unpacked app for the Mac it runs on.
- **Windows:** `ScaleMax-IDE-Setup-<version>-x64.exe`.
- **Linux:** `ScaleMax-IDE-<version>-<arch>.AppImage` and `.deb`.

Details:
- **Version:** the `version` in `package.json` (for example `1.0.0-beta.6`) is the version shown in Finder or Explorer, the About panel and Preferences, and the one in the file names. Raise it for every build you hand out. Update now compares it with the release tags (`v1.0.0-beta.6`), so a tag must match its version.
- **Build number:** `build/build.cjs` sets the build number to the number of commits on the checked-out branch. On a Mac it is `CFBundleVersion`, which the About panel shows after the version. On Windows it is the file version's last part (1.0.0.87).
- **Signing:** without certificates, `build/after-pack.cjs` signs the Mac app ad hoc, so a downloaded copy can be allowed in Privacy & Security (see [Install the app](#install-the-app)), and the Windows installer isn't signed, which is why SmartScreen warns. CI is set up to sign and notarize the Mac app with a Developer ID and to sign the Windows installer once the certificates are added as GitHub secrets (never run yet); [docs/signing.md](docs/signing.md) says what to buy and which secrets to set. Linux builds are not signed. Released versions are still unsigned.

### Continuous integration and releases

`.github/workflows/ci.yml` runs on every push to `main`, every pull request and every `v*` tag. It runs on macOS and Windows, and in this version on Linux (Ubuntu, with bubblewrap) too:
- the unit tests and the end-to-end smoke check;
- the build, kept for two weeks as artifacts of the run;
- on Windows, a silent install of the new installer, then a test start of the installed app (the Mac and Linux apps are started from `dist`);
- in each packaged app, its own check of the paths that exist only there (`build/ci-launch.cjs --packaged`): a document read back in the helper process and in a worker, the built-in skills and the browser's blank page;
- on Linux, an install of the x64 .deb with Ubuntu's user-namespace restriction on, and a test start of the installed app;
- on a `v*` tag, a check that the tag is `v` plus the version in `package.json` (`build/release-version.cjs`), before anything is built or uploaded.

These steps run on every pull request; the tag check runs only on a `v*` tag and has not run yet.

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

## Authentication

ScaleMax is local-first: there is no sign-in screen and no account server. Access to a model provider is what unlocks the composer, and it is configured in the **Assistant** view.

1. Choose **ScaleMax (preconfigured)** and paste an `sm_live_…` key, or choose **Custom OpenAI-compatible endpoint** and enter its base URL plus key.
2. Press **Test connection** — the app verifies the key, discovers the model catalog and shows every model with an availability badge.
3. Pick a model for chat (every model the key can use is available), then **Save provider**.

Keys are encrypted at rest with AES-256-GCM, under a random key in `secrets.key` in the app's data folder that only your macOS account can read (kept only for the session if that file can't be used).
- **Why not the keychain:** it would ask for access again after every update of an ad-hoc signed app.
- **What this protects:** keys never sit in the settings file in plain text, and the model's sandboxed commands can't read either file.
- **What it doesn't:** any program you run yourself can read both files, so this is weaker than the keychain.

The renderer never receives the key — only a `hasKey` flag crosses the bridge. **Clear provider** removes the stored credential and settings.

## Project structure

```
scalemax-ide/
├── assets/               # icons, font files and the built-in skills (shipped in the app)
├── .github/workflows/ci.yml # tests and builds on macOS, Windows and Linux; attaches release files on a v* tag
├── .github/workflows/installer-check.yml # Windows: 25 first installs, and updates from the last releases, when the build changes
├── build/                # build.cjs (npm run build / build:win), runtime check, smoke test and its CI runner,
│                         # ci-launch.cjs (starts a packaged app), ci-install-loop.ps1 (repeated first installs),
│                         # ci-update-check.cjs (updates an installed release on Windows),
│                         # icon rendering, signing (build.cjs, after-pack.cjs, entitlements.mac.plist)
│   ├── vendor-codemirror.cjs # regenerates src/vendor/codemirror.js from pinned versions
│   ├── vendor-katex.cjs  # regenerates src/vendor/katex.js (the maths reader) from a pinned version
│   ├── vendor-documents.cjs  # regenerates lib/vendor/documents.cjs from pinned versions
│   └── vendor-viewer.cjs # regenerates src/frames/vendor/ (pdf.js and the Office readers) from pinned versions
├── dist/                 # build output (generated)
├── docs/screenshots/     # the screenshots in this README (not shipped in the app)
├── relay/                # the bug-report relay, a Cloudflare Worker (not shipped in the app)
├── sdk/                  # @scalemax/ide-sdk: runs the app headless from Node.js (not shipped in the app)
├── docs/signing.md       # what signing needs: certificates and GitHub secrets
├── lib/
│   ├── provider.cjs      # OpenAI-compatible provider client (keys, models, chat, tool calls)
│   ├── subagents.cjs     # agent_task: subagents with their own tool loop inside a reply
│   ├── automations.cjs   # automations fired from the main process, also with the window closed
│   ├── git-flow.cjs      # commit, push, pull, switch branch, pull requests and task worktrees (user actions only)
│   ├── slash-commands.cjs # custom /commands from .scalemax/commands (and .claude/commands), /review
│   ├── hooks.cjs         # hooks (nine events) and their approvals
│   ├── skills.cjs        # skills: where they come from, the skill tools, /skill-name
│   ├── plugins.cjs       # plugins: install, update, approvals of their hooks and servers, marketplaces
│   ├── background.cjs    # replies that keep working with the window closed, notifications, sleep
│   ├── window-questions.cjs # close, reload, quit and download questions asked in the window's own sheet, with the system box as the fallback
│   ├── compaction.cjs    # the summary used by /compact and inside long replies
│   ├── browser.cjs       # the ScaleMax Browser window; browser-proxy.cjs checks every address it opens
│   ├── browser-tools.cjs # the browser tools the assistant uses
│   ├── document-tools.cjs # Word, Excel, PowerPoint and PDF tools; documents/ holds their parts
│   ├── vendor/           # documents.cjs (generated bundle of the document libraries) + its licence notices
│   ├── google-tools.cjs  # Gmail, Drive and Calendar tools (Cowork)
│   ├── hosted-oauth.cjs  # the slot for ScaleMax's own Google sign-in (empty: off)
│   ├── headless.cjs      # --headless runs; headless-args.cjs reads their flags
│   ├── app-data-guard.cjs # keeps every reply's tools out of ScaleMax's own data folder
│   ├── sandbox-guard.cjs # Linux: Git folders a sandboxed command may have planted
│   ├── mac-updates.cjs   # in-place updates on a Developer ID-signed Mac
│   ├── connectors.cjs    # encrypted connector credentials, validation, OAuth sessions
│   ├── hub-connectors.cjs # the apps connected to the ScaleMax key (the website's Connector Hub) and their tools
│   ├── topup-link.cjs    # Top up: a one-time signed-in link to ScaleMax's top-up page, opened in the browser
│   ├── oauth.cjs         # loopback OAuth 2.0 engine (PKCE, token exchange, refresh)
│   ├── oauth-catalog.cjs # provider OAuth endpoints and rules (main process only)
│   ├── cli-auth.cjs      # GitHub sign-in through the GitHub CLI (downloads gh if missing)
│   ├── mcp.cjs           # MCP client: stdio + Streamable HTTP servers
│   ├── media.cjs         # image/video generation, polling, downloads (main process)
│   ├── attachments.cjs   # files attached to a message: kept in the app's data, read as text (file-types.cjs says what each is)
│   ├── dictation.cjs     # the microphone in the message box: speech to text with the ScaleMax key (ScaleMax Transcribe 1)
│   ├── voice.cjs         # voice mode: answers read aloud with ScaleMax Voice 1, the voice list and samples
│   ├── file-actions.cjs  # open, show in folder, download, previews, and the file tree's rename, new and Trash
│   ├── folder-files.cjs  # the files of a dropped folder: what is taken, what is left out
│   ├── page-frames.cjs   # documents and web pages in frames of their own (scalemax-page:): what each may load
│   ├── media-files.cjs   # sizes and names of kept pictures and videos; media-share.cjs saves, copies and drags them out
│   ├── context-menu.cjs  # the right-click menu; window-setup.cjs and window-state.cjs remember the window's place and zoom
│   ├── balance.cjs       # what is left on the ScaleMax key, for the sidebar
│   ├── reply-model.cjs   # Try again with another model: which model one answer uses; reply-pictures.cjs: pictures a reply shows from the folder
│   ├── mcp-oauth.cjs     # zero-setup MCP sign-in: discovery, dynamic client registration, PKCE
│   ├── mcp-directory.cjs # official MCP servers behind one-click connector sign-in
│   ├── tool-loop.cjs     # chat tool-calling loop, approvals and streamed steps
│   ├── metrics.cjs       # token usage and USD cost accounting for replies and compaction
│   ├── commands.cjs      # cross-platform shell, macOS terminal wrapper, Windows environment and .cmd launching, cleaned output
│   ├── updates.cjs       # newer releases on GitHub, checked downloads, Update now
│   ├── app-count.cjs     # once a day: this copy is in use (a random number, version, system, chip)
│   ├── bug-report.cjs    # bug reports: the message, version and system to the relay
│   ├── local-secrets.cjs # encryption for saved keys and tokens without the keychain
│   ├── jobs.cjs          # main-level background commands: output, input, stop and process groups
│   ├── sandbox.cjs       # sandbox policy for commands the model runs: Seatbelt on macOS, bubblewrap on Linux
│   ├── progress.cjs      # forwards a reply's progress to the window in 40 ms batches
│   ├── checkpoints.cjs   # what each reply changed: review, undo and keep
│   ├── line-diff.cjs     # line diffs for the review
│   ├── workspace-tools.cjs # built-in chat tools for the open folder
│   ├── modes.cjs         # what ScaleMax Cowork and ScaleMax Code mean: tools, working agreement, rounds
│   ├── specs.cjs         # feature specs as project files: requirements, design, task list
│   ├── web-tools.cjs     # web search and reading a page (guarded fetches)
│   ├── computer-tools.cjs # clipboard, open in the default app, show in the Finder
│   ├── project-notes.cjs # .scalemax/SCALEMAX.md and the per-chat project context
│   ├── shell-path.cjs    # login-shell PATH for apps opened from the Finder
│   ├── state.cjs         # atomic, validated JSON state store
│   └── workspace.cjs     # project folder access: list, read, write, Git, commands
├── src/
│   ├── app.js            # renderer logic: views, tasks, chat, catalogs, automations
│   ├── workspace-ui.js   # Workspace tab: tabs, tree, splitters, inline review of a reply's edits
│   ├── editor.js         # CodeMirror 6 setup: languages, keys, per-tab state, review helpers
│   ├── vendor/           # codemirror.js and katex.js (generated bundles) + their licence notices
│   ├── gitflow-ui.js     # commit dialog, Git panel actions, branch switch, worktree header + gitflow.css
│   ├── sessions-ui.js    # rewind, fork, Recent sessions (⌘⇧O), export transcript
│   ├── sessions.mjs      # pure helpers for rewind/fork/export
│   ├── slash-ui.js       # the / command menu + slash.css
│   ├── hooks-ui.js       # Preferences → Hooks: list, allow, switch on/off
│   ├── skills-ui.js      # Preferences → Skills
│   ├── plugins-ui.js     # Preferences → Plugins
│   ├── long-tasks-ui.js  # Preferences → Long tasks, and Schedule a task + long-tasks.css
│   ├── background-ui.js  # the window's side of replies that kept working while it was closed
│   ├── browser-ui.js     # the Browser button and Preferences → Browser + browser.css
│   ├── sandbox-guard-ui.js # the Linux sandbox guard's notice above the message box
│   ├── scheduler.js      # the window's side of automations (main fires them)
│   ├── catalog-ui.js     # catalog filters, details, connectors and OAuth dialog
│   ├── hub-ui.js         # the Connectors view (apps connected to the ScaleMax key) + hub-view.mjs, hub.css
│   ├── connector-badge.js # the logo (or initials) beside a connector's name
│   ├── connector-logos/  # the brands' logos, one PNG per connector + connector-logos.mjs, the list
│   ├── custom-ui.js      # create/edit custom experts and skills
│   ├── mcp-ui.js         # MCP server management
│   ├── composer-ui.js    # composer model/reasoning menu, permission modes, tool approval prompts
│   ├── composer-fit.js   # which words the message box's one row has room for
│   ├── markdown.js       # replies as formatted text (DOM only, never HTML) + markdown.css
│   ├── reply-ui.js       # replies in progress (one per task), steps + reply.css
│   ├── message-actions-ui.js # the buttons under a message: copy, edit, read aloud, try again, fork + messages.css; versions.mjs keeps the old answers
│   ├── reading-ui.js     # following a reply without jumping, Latest, day marks, why a reply failed; find-ui.js: find in this chat
│   ├── reply-tools.js    # the buttons of code blocks and tables, files a reply names; reply-links.mjs, reply-text.mjs, math.js, morph.js are its parts
│   ├── changes-ui.js     # the changes card under a reply and the review dialog + changes.css
│   ├── jobs-ui.js        # background commands bar/dialog and command sandbox preferences + jobs.css
│   ├── updates-ui.js     # Preferences > Updates (Update now) and the status bar notice
│   ├── report-ui.js      # Report a bug: the card, its dialog, /bug and the search entry
│   ├── specs-ui.js       # specs chip/dialog and the "Run this plan" card + specs.css
│   ├── media-ui.js       # image/video generation options, results in chat, download
│   ├── viewer-ui.js      # the big picture view: zoom, move, next, download, copy + viewer.css; player-ui.js plays videos
│   ├── media-chat.js     # pictures and videos in the chat (media-view.js, media-actions.js, media-wait.js, media-job.mjs are its parts)
│   ├── files-ui.js       # the cards under a reply: Open, Download, Show in folder + files.css (file-bridge.js, file-menu.js, file-kinds.mjs)
│   ├── workspace-preview.js # pictures, sound, video, Markdown and tables shown in the Files tab; workspace-files.js: new, rename, Trash
│   ├── page-viewer.js    # PDF, Word, Excel, PowerPoint and web pages in the window + page-viewer.css; frames/ is what runs inside
│   ├── transcript-html.mjs # a conversation as a web page or a PDF
│   ├── attachments-ui.js # files in the message box + attachments.css; drafts.js keeps what was not sent yet
│   ├── dictation-ui.js   # the microphone button + dictation.css
│   ├── voice-ui.js       # voice mode: push-to-talk, the speaker, hands-free, Settings → Voice + voice.css; voice.mjs and voice-settings.mjs are its rules
│   ├── composer-help.js  # hints in the message box + composer-help.css; model-picks.js, recipes.js, personalize-ui.js
│   ├── task-menu-ui.js   # a chat's menu: rename, pin, archive, delete + task-menu.css; task-list.mjs sorts them
│   ├── window-ui.js      # find, zoom and the window's own keys + window.css; toast-ui.js; theme-boot.js (no light flash)
│   ├── mcp-presets.js    # one-step MCP servers (sign-in, public URL, local)
│   ├── mcp-directory.js  # renderer mirror of the one-click directory (connector ids only)
│   ├── pixel-characters.mjs # pixel art as grids: expert portraits, the companion, the two product marks
│   ├── avatars.js        # animated expert characters (pixel-art SVG, drawn from pixel-characters.mjs)
│   ├── mascot.js         # the companion beside a reply and in task rows + mascot.css
│   ├── controls.mjs      # the app's own form controls, the logic: list moves, type-ahead, panel placement, calendar, time, steps
│   ├── select-ui.js      # the dropdown that stands in for every <select> (the system popup is never shown)
│   ├── picker-ui.js      # the date and time pickers, the number stepper and the slider's filled track
│   ├── tooltip-ui.js     # the tooltip: every title is moved out of the page and shown in the app's look
│   ├── controls-ui.js    # starts them for every control in the page, now and as controls are added
│   ├── settings-ui.js    # the Settings page: the list of groups beside it, and More on long explanations
│   ├── questions-ui.js   # questions the main process asks (close, reload, quit, keep working, save a download) shown in the app's own sheet
│   ├── controls.css      # their look, plus checkbox, radio, search clear, progress and the textarea grip (linked before theme.css)
│   ├── data.js           # experts, skills, community references, connectors
│   ├── index.html        # single-page shell with all seven views
│   ├── sm-tokens.css     # design tokens (light + dark themes)
│   ├── styles.css        # component styles built on the tokens
│   ├── theme.css         # the look, linked last: colours, the home column, window-size rules, dark outlines for pixel art
│   ├── workspace.css     # Workspace IDE layout
│   └── web-shim.js       # browser preview stand-in with an in-memory demo folder (no-op under Electron)
├── test/                 # node --test unit suites
├── main.js               # Electron main process (project root)
├── preload.js            # exposes window.scalemaxAPI bridge (project root)
├── package.json
└── README.md
```

## Customization

- **Theme** — switch between the light and dark token sets in **Preferences & about**, or edit the custom properties in `src/sm-tokens.css`
- **Accent color** — edit `--sm-brand-primary` in `src/sm-tokens.css`; primary accents, badges and brand marks derive from it
- **Brand name** — update the `ScaleMax` strings in `src/index.html` (title bar, sidebar, headings), `APP_NAME` in `lib/app-branding.cjs` (menus and About panel), `NAME` in `build/dev-app.cjs` and the `productName` field in `package.json`
- **App icon** — edit the SVG sources in `assets/icons/` (`scalemax-icon.svg`, `scalemax-icon-small.svg` for 16/32 px, `scalemax-mark.svg` for the sidebar), run `npm run icons` to re-render `icon.png` and `icon.icns`, then `npm run build`
- **Catalog content** — edit the arrays in `src/data.js` (`skill-catalog.js` and `connector-catalog.js` hold the full libraries)
- **Your own slash commands** — put a Markdown file in `<project>/.scalemax/commands/` or `~/.scalemax/commands/` (`.claude/commands/` is read too); `review-api.md` becomes `/review-api`, and a subfolder becomes a namespace (`frontend/component.md` → `/frontend:component`). Optional front matter: `description`, `argument-hint`, `model`, `mode`, `allowed-tools` (only narrows the tools offered). `$ARGUMENTS` and `$1`…`$9` are filled in from what you type after the name, and `@path` attaches files. A project's command wins over one of yours with the same name, and the built-in commands win over both
- **Hooks** — in `.scalemax/settings.json` of the project or of your home folder:

  ```json
  {"hooks": {"PreToolUse": [{"matcher": "workspace_(write|edit)",
    "hooks": [{"type": "command", "command": "./check.sh", "timeout": 30}]}]}}
  ```

  Events: `PreToolUse` (block the call, or allow it without the prompt), `PostToolUse` (adds a note to the result of a call that worked), `PostToolUseFailure` (the same for a call that failed), `UserPromptSubmit` (adds context or blocks the message), `Stop` (exit 2 sends the reply on with your reason, at most three times), `SessionStart` (adds context to a task's first message), `SubagentStop`, `Notification` and `PreCompact`. A hook gets the event as JSON on stdin and runs in the project folder, outside the sandbox, with your login shell's PATH. Its shell reads no start-up files (`zsh -f` on a Mac, `bash --noprofile --norc` on Linux), so write hooks as scripts or full commands rather than relying on aliases. Exit 2 blocks with stderr as the reason; or print JSON `{decision, reason, additionalContext}`. Each run shows as a step of the reply. Writing `.scalemax/settings.json` always asks you first, even in Bypass, and sandboxed commands cannot write it

- **Skills** — a folder with a `SKILL.md` in `~/.scalemax/skills/<name>/` or the project's `.scalemax/skills/<name>/` (`.claude/skills/` is read too). Front matter: `description` (required), `name`, `mode` (`coding` or `working`, to offer it in one product only) and `allowed-tools` (narrows the tools when you run it as `/name`). Other files in the folder can be read by the assistant with `skill_read`
- **Plugins** — a folder with `.scalemax-plugin/plugin.json` (`{ "name", "version", "description" }`; `.claude-plugin/` is read too) and any of `commands/`, `skills/`, `hooks/hooks.json` (the same format as above) and `.mcp.json` (`mcpServers`). `${SCALEMAX_PLUGIN_ROOT}` in a hook or server command is the plugin's folder

## License

MIT. See [LICENSE](LICENSE).
