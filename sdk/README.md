# @scalemax/ide-sdk

Drive ScaleMax IDE from a program, without its window. The SDK starts the installed app with
`--headless`, sends it your prompt and hands back what it does as an async iterator of messages:
streamed text, tool steps, approval requests and the result (text, usage, cost and changed files).

It has no dependencies and works from ESM and CommonJS (Node 18 or later). It is not published to
npm: use it from this folder (`npm install /path/to/scalemax-ide/sdk`) or copy it.

The app must be installed and set up: the SDK uses the providers, settings, saved MCP servers and
approved hooks you set up in ScaleMax IDE. It works while the app's window is open.

## Quick start

```js
import { query } from '@scalemax/ide-sdk';

for await (const message of query({ prompt: 'Run the tests and fix what fails', cwd: '/path/to/project' })) {
  if (message.type === 'assistant_delta' && message.kind === 'text') process.stdout.write(message.text);
  if (message.type === 'result') console.log('\nChanged:', message.changedFiles.map((file) => file.path));
  if (message.type === 'error') console.error(message.code, message.message);
}
```

CommonJS: `const { query } = require('@scalemax/ide-sdk');`

## Options

| Option | Default | |
|---|---|---|
| `prompt` | required | A message, or an (async) iterable of messages for several turns |
| `cwd` | `process.cwd()` | The project folder |
| `permission` | `'basic'` | `'plan'` (changes nothing), `'basic'` (asks before changes), `'bypass'` (asks nothing; needs `allowBypass: true`) |
| `model` | the app's | A chat model of the active provider, by id or name |
| `maxRounds` | 400 | Tool rounds per reply, 1 to 64 |
| `mcp` | `true` | `false` offers no tools of saved MCP servers |
| `onApproval` | none | Answers calls that need approval (below) |
| `signal` | none | An `AbortSignal`: aborting stops the reply and ends the run |
| `appPath` | | The app to start (overrides `SCALEMAX_IDE_PATH`) |
| `env` | | Extra environment variables for the app |

`product` (`'code'` or `'cowork'`) is only for scripts from before ScaleMax Code was one agent. It is
still accepted and said back in the first message. `'cowork'` also offers the clipboard and opening
files in other apps.

The iterator also has `stop()`. Leaving the `for await` loop early stops the run too.

## Approvals

With `'basic'`, a call that changes something (writing a file, running a command) needs
approval, and some calls always do (a command outside the sandbox, sending data to a site the model
chose). Give `onApproval` to answer them:

```js
query({
  prompt: 'Add a CHANGELOG entry',
  onApproval: async (request) => {
    console.log(`${request.server} · ${request.tool}`, request.arguments);
    return request.tool === 'write_file' ? 'once' : 'deny';
  },
});
```

Answer `'once'` (or `true`) to allow this call, `'request'` to allow such calls for the rest of the
reply (never covers calls that always ask), or `'deny'` (or `false`). A throw denies. Without
`onApproval`, every call that needs approval is denied as unattended and the model is told so.

## Finding the app

`SCALEMAX_IDE_PATH` (or `appPath`) names the app: the executable, or on macOS the `.app` bundle.
Otherwise the SDK looks in:

- macOS: `/Applications/ScaleMax IDE.app`, `~/Applications/ScaleMax IDE.app`
- Windows: `%LOCALAPPDATA%\Programs\scalemax-ide\ScaleMax IDE.exe`, `%ProgramFiles%\ScaleMax IDE\ScaleMax IDE.exe`
- Linux: `/opt/ScaleMax IDE/scalemax-ide`, `/usr/local/bin/scalemax-ide`, `/usr/bin/scalemax-ide`

`findApp()` returns the path it would use, or `null`.

## Messages

One JSON object per line on the app's stdout; the SDK parses them for you.

| `type` | When | Fields |
|---|---|---|
| `system` | first | `session`, `cwd`, `product`, `mode` (both only for older scripts), `permission`, `model`, `mcp`, `version` |
| `assistant_delta` | as the model writes | `turn`, `round`, `kind` (`text`/`reasoning`), `text`; `replace: true` when `text` replaces the round's text so far |
| `step` | a tool call | `turn`, `phase` (`approval`, `started`, `output`, `done`, `todos`), `callId`, `title`, `server`, `tool`, `ok`, `outcome` |
| `approval_request` | a call needs approval | `id`, `server`, `tool`, `readOnly`, `arguments`, `reason`, `host`, `subagent` |
| `result` | a turn ended | `turn`, `session`, `subtype` (`success`/`stopped`), `text`, `model`, `usage`, `cost`, `changedFiles`, `checkpoint`, `durationMs`, `plan` |
| `error` | something failed | `turn` (a turn failed) or `fatal: true` (the run ends), `code`, `message`; with neither, one line you sent was refused |

## The command line

The SDK runs `"ScaleMax IDE" --headless …`; you can too:

```
"/Applications/ScaleMax IDE.app/Contents/MacOS/ScaleMax IDE" --headless -p "Explain this project" --cwd ~/code/app
```

| Flag | |
|---|---|
| `-p`, `--print <prompt>` | The first message (with `--input-format text` and no `-p`, read from stdin) |
| `--cwd <folder>` | The project folder |
| `--permission plan\|basic\|bypass` | `bypass` also needs `--allow-bypass` |
| `--model <id>` | |
| `--max-rounds <n>` | |
| `--no-mcp` | |
| `--output-format text\|json\|stream-json` | `text` prints the answer; `json` prints the result message; `stream-json` every message |
| `--input-format text\|stream-json` | `stream-json` reads messages from stdin (needs `--output-format stream-json`) |

With `--input-format stream-json` the caller may send, one per line:
`{"type":"user","text":"…"}` (another turn, queued), `{"type":"approval_response","id":"approval-1","decision":"once"}`
and `{"type":"stop"}` (stops the reply in progress). The run ends when stdin closes and the last
turn has finished. Ctrl+C (SIGINT) stops the reply and ends the run; a second Ctrl+C ends it at once.

The process exits 0 when every turn answered, and 1 otherwise (an error, a stopped reply, bad
arguments). It shows no Dock icon and opens no window.

## What a headless run keeps

It never writes the app's settings. Its own records go in the app's data folder under `headless/`:
each conversation in `headless/sessions/<session>.json` (the newest 100 are kept) and the changes of
each reply in `headless/checkpoints/`. It does not create the project notes file
(`.scalemax/SCALEMAX.md`); existing notes are read. MCP servers you signed in to with OAuth are not
offered in headless runs.
