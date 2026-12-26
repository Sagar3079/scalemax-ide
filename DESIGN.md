---
name: ScaleMax IDE
description: A quiet, exact desktop tool. Neutral greys, hairlines, one typeface, one accent.
colors:
  ground: "#f4f4f6"
  card: "#ffffff"
  layer-2: "#f4f4f6"
  layer-3: "#e9e9ed"
  text: "#14151a"
  text-muted: "#5d606b"
  text-faint: "#6a6d78"
  line: "#ececf0"
  line-3: "#cdcdd5"
  line-field: "#8f929d"
  accent: "#5b21b6"
  ok: "#0b7350"
  warn: "#865300"
  bad: "#b42318"
  ground-dark: "#0b0c10"
  card-dark: "#131419"
  text-dark: "#eeeff3"
  text-muted-dark: "#9fa2ae"
  line-dark: "#202229"
  line-field-dark: "#666a78"
  accent-dark: "#a78bfa"
  accent-fill-dark: "#7c3aed"
typography:
  name:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 600
  title:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: "24px"
  reading:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 440
    lineHeight: "23px"
  body:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 440
    lineHeight: "20px"
  group-head:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 530
    lineHeight: "16px"
  code:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "12px"
rounded:
  control: "6px"
  card: "8px"
  dialog: "10px"
  message-box: "12px"
spacing:
  steps: "4 8 12 16 20 28 44"
---

# Design System: ScaleMax IDE

The values live in `src/tokens.css`; this file says how they are used. It earns trust by alignment and restraint, not by decoration.

## 1. Colour

Two grounds: the window (`--bg-deep`) and the page card on it (`--bg-base`). Greys are neutral, never tinted.

**Violet has five uses and no others:** the Send button (and the one main button of a page without a message box), what is switched on (a switch, a ticked box, a chosen radio button), the dot of a new reply, the focus ring, the context bar. Selected is a grey fill (`--press`) or a 2px ink underline. Links in answers are ink with an underline.

Green, amber and red carry meaning only: added and removed lines, "Needs you", "Failed", a warning.

`--line-field` outlines everything one types into, and nothing else. Buttons and lists use `--line-3` and `--line`.

The one main button before there is a model, "Connect a model" in the message box, is filled in ink, not violet.

## 2. Type

Inter, bundled, for everything but code. 13 / 20 for controls and rows, 14 / 23 for answers, 14 / 22 in the message box, 12 / 16 for group heads, 16 / 600 for a page title, 20 / 600 only for the name on the empty chat. Weights 440, 530, 600; two of them in any one place. Figures are `tabular-nums` and stand at the right.

## 3. Lines, heights, corners

- A list is rows with a hairline above each. Its group head stands above the first line: 28px over it, 8px under it.
- Buttons 28 high, search fields 32, places 30, chat rows on Home 36, add-on rows 44, table rows in the panel 32.
- Rows on the shelf 36, ways to connect 44.
- Corners 6 (controls, rows), 8 (page card, the user's message), 10 (dialogs), 12 (message box and its tray).
- Only what floats has a shadow (`--shadow-float`): menus, dialogs, toasts. Always with a hairline.

## 4. The window

- **Strip:** 36 high, 40 on Windows, no line under it. Home, the tabs as wide as their titles (120 to 300), +. On Windows the menu button stands first and the system's buttons at the right.
- **A tab's state** has its own slot: a small turning arc works, a violet dot is a new reply, "Needs you", "Failed". Home uses the same signs and words.
- **Page card:** 8 from the edge, corner 8. Places at the left, 232 wide; content starts at the left, at most 968 wide, 720 in Settings. Never centred.
- **Empty chat:** two parts. The mark and the name, the message box (760 wide, 92 to write in) and its tray stand in the middle of the space above the shelf, with as much over the mark as under the tray. The shelf on the lower edge (`--layer-1`, 329 high) lists the last chats of all folders: name, folder, state or time; seven at most, never one that is cut, "All chats" while there are more. One left edge, 16 inside the box, for the mark, the words, the plus, the folder and the list. In a low window (under 700) the box has 78 and the shelf 205; what does not fit goes in this order: rows of the shelf, the shelf, the space around the box; the box stays whole.
- **Without a model** nothing changes its place: one can write, "No model connected" stands where the model's name goes, "Connect a model" in the place of Send, and the ways to connect on the shelf, over the chats. Why a saved key is gone is said in the box.
- **Chat:** header 44, column 728, message box 760 with its words on the column's edge. The figures in the header are plain text and open Usage. A stretch of work is one muted line that opens: "Thought 6 s, read 3 files, searched once".
- **Message box:** the same part on an empty chat and in a chat, there one line high until it grows. Its line is drawn outside (`--line-field`, `--accent` while the caret is in it), its ground is `--box`. Send stands at the right and keeps its place, grey while the box is empty. While a reply works, Stop, a line button, stands at its left; what is sent then waits above the box.
- **Tray:** joined to the lower edge of the box, 36 of it are seen. At the left where the work happens: the folder (on an empty chat, and in a chat that has none: "Choose a folder"), the branch, "Separate copy"; a chat with a folder names it in its header. At the right what is left on the key, which is also the way to add credit; nothing stands there for another provider, without a key or while it is not known.
- **Lists of "/" and "@"** open under the box and its tray or over the box, never on it.
- **Side panel:** a second card, 400 wide, 8 apart. Under 780px it lies over the chat, with an arrow back.
- **Settings:** one section at a time. A row has a second line only when it says something the first does not.

## 5. Controls

The app draws its own dropdown, pickers, checkbox, slider, tooltip and question (`src/controls.css`, `select-ui.js`, `picker-ui.js`, `tooltip-ui.js`, `confirm-dialog.js`). At most one filled button on a screen; the rest are line buttons or plain words. Icons are 16px, 1.25px stroke, one drawn set, and stand only where they are the button or in the places list. An app's logo is 20px, as its maker draws it.

## 6. Motion

None on hover, press, menus or tab changes. 120 ms for what appears on hover, 200 ms for the side panel. Nothing with reduced motion.

## 7. Words

Plain, short, second person, sentence case. "Chat" for a conversation, "schedule" for what starts by itself, "Build" and "Plan". Labels are one to three words. No slogans, no greeting, no exclamation marks, no emoji, no technical word where a plain one does.

## 8. The mark and the companion

The pixel mark (12 x 12, drawn at 24px) stands beside the name on the empty chat and in About. The companion's head (8 x 8, drawn at 16px) stands in the working line, holds still, and can be switched off. Nowhere else. Both are drawn in `src/pixel-characters.mjs`.

## 9. Never

Gradients, glass, blur, glows, tinted greys. Pills around plain information. Big figures with small labels, progress rings, stat tiles. Coloured letter badges, icon tiles, an icon before every line. Cards inside the page, card grids, bordered boxes around settings. Entrance animations, hover lift, scale on press. System controls.
