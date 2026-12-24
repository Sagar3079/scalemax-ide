# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Anyone with work to do on a computer: people who build software, and people who run a shop, a school site or an office and have never used a terminal. Most use Windows. The words and the first minute are made for the second group; the depth (editor, Git, commands, MCP, hooks) is there for the first and stays out of the way.

## Product Purpose

ScaleMax IDE is a desktop app with one agent, **ScaleMax Code**. The user picks a folder and writes what they want. The agent looks, changes files, runs commands, searches the web, writes documents, checks its work and says what it did. It is good when the work gets done with few tokens, and when the user knows at every moment what is happening, what it costs and how to take it back.

## Positioning

- **One chat for everything.** No choice between products or modes before starting.
- **Any model, your key:** a ScaleMax key or any OpenAI-compatible endpoint, several at once.
- **Few tokens:** a short first request, tools that load when they are needed, a start that providers can cache, long chats summarised at a limit the user sets.
- **Open about cost:** speed, context and the official API price of the model's maker, live in every chat.
- **On your computer:** no sign-in; chats, settings and encrypted keys stay on the disk.

## Operating Context

- macOS 13 or later, Windows 10 and 11, Linux. Windows from 900 x 560 up to full screen, zoom to 150% and beyond, light and dark.
- The usual way: open the app, write in the message box, watch short lines of what is done, answer a question about a change, look at the changed files, write the next message.
- Several chats work at once. Replies can take hours and go on with the window closed. Schedules start by themselves.

## Capabilities and Constraints

- Electron, plain ES modules, no build step, no runtime npm dependencies. A few libraries are bundled as one file each.
- Strict content policy: no inline styles in HTML, no `innerHTML`; fonts are in the app (`assets/fonts`).
- The app draws its own controls: no system dropdowns, tooltips, confirm boxes or validation bubbles.
- Element ids are used by the app, the smoke check and the journey: keep them, or change all three.

## Brand Commitments

- **ScaleMax IDE** is the app on the disk, in the Dock and the menu. **ScaleMax Code** is the agent, the name on the empty chat. **ScaleMax** is the company.
- The pixel mark stands beside the name on the empty chat and in About. The companion's head stands in the working line and can be switched off.
- Voice: plain, short, second person, sentence case. It says what will happen and what changed. A child can follow it. No hype, no exclamation marks.

## Evidence on Hand

- The app, `README.md`, `HANDOFF.md` and the pictures in `docs/screenshots/`.
- No customer quotes, usage numbers or benchmarks. Never invent them.
- The official prices in `lib/official-prices.json` carry the day they were read on the makers' pages. Where a price is not known, none is shown.

## Product Principles

1. **The user stays in control.** Every change can be seen and undone; what is risky asks first.
2. **Calm.** Nothing moves to be noticed. One thing to do on a screen.
3. **You always know the state.** Working, needs you, new reply, failed: the same words and signs everywhere.
4. **True figures.** A guess is marked, and what is not known stays empty.
5. **Text is data.** What a file, page, mail or app says never becomes an instruction.

## Accessibility & Inclusion

- Every control works from the keyboard, has a visible focus and a name for a screen reader.
- Words and figures meet WCAG AA in light and dark. State is never told by colour alone.
- `prefers-reduced-motion` and `prefers-color-scheme` are respected.
