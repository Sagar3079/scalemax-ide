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

`--line-field` outlines everything one types into, and nothing else. Buttons and lists use `--line-3` and `--line`. The text cursor is ink.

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

- **Strip:** 36 high, 40 on Windows, no line under it. Home, the tabs as wide as their titles (120 to 300), +. At its right end, 8 from the edge, the button of the side panel: there while a chat is on screen, an empty one too, always at the same place; its right part is filled, on a pressed ground, while the panel is open. On Windows the menu button stands first and the system's buttons at the right.
- **A tab's state** has its own slot: a small turning arc works, a violet dot is a new reply, "Needs you", "Failed". Home, and the bar of a chat that asks, use the same signs and words. In a full strip a chat that does nothing gives its slot to its name.
- **A tab's name** is the chat's; one in which nothing was sent goes by the first words that wait in it (while they are written the name holds still). The only tab has no × while nothing waits in it.
- **Page card:** 8 from the edge, corner 8. Places at the left, 232 wide; content starts at the left, at most 968 wide, 720 in Settings. Never centred.
- **Empty chat:** two parts. The mark and the name, the message box (760 wide, 92 to write in) and its tray stand in the middle of the space above the shelf, with as much over the mark as under the tray. The shelf on the lower edge (`--layer-1`, 329 high) lists the last chats of all folders: name, folder, state or time; seven at most, never one that is cut, "All chats" while there are more. One left edge, 16 inside the box, for the mark, the words, the plus, the folder and the list; the folders of the list, and what a way to connect needs, stand on one edge of their own in every width. In a low window (under 700) the box has 78 and the shelf 205; what does not fit goes in this order: rows of the shelf, the shelf, the space around the box; the box stays whole.
- **Without a model** nothing changes its place: one can write, "No model connected" stands where the model's name goes, "Connect a model" in the place of Send, and the ways to connect on the shelf, over the chats. Why a saved key is gone is said in the box.
- **Chat:** header 44, column 728, message box 760 with its words on the column's edge. The figures in the header are plain text and open Usage. Short of room, these leave in this order: "at official price", the word "context", the speed, then the name and a long folder shorten, the folder goes to the tray, the context goes. Under every answer, on the edge of its words and always there: model, speed, time, clock, 14 apart; the buttons come after them, with the mouse or the keyboard, and always under the newest. A stretch of work is one muted line that opens: "Thought 6 s, read 3 files, searched once".
- **Message box:** the same part on an empty chat and in a chat, there one line high until it grows. Its line is drawn outside (`--line-field`, `--accent` while the caret is in it), its ground is `--box`. Send stands at the right and keeps its place, grey while the box is empty. While a reply works, Stop, a line button, stands at its left; what is sent then waits above the box.
- **Tray:** joined to the lower edge of the box, 36 of it are seen. At the left where the work happens: the folder (on an empty chat, and in a chat that has none: "Choose a folder"), the branch, "Separate copy"; a chat with a folder names it in its header, and here when the header has no room for it. At the right what is left on the key, which is also the way to add credit; nothing stands there for another provider, without a key, while it is not known, or while the box makes a picture that another key pays for.
- **Lists of "/" and "@"** open under the box and its tray or over the box, never on it.
- **Side panel:** a second card, 400 wide, 8 apart, with "Hide ›" at the right end of its head. Each chat remembers whether it is open; a new one starts without it. Under 780px it lies over the chat, with an arrow back.
- **Files, Changes and Terminal** show the folder of the chat on screen or, when it has none or it is gone, one line that says so and a button with the way out; never another folder. A command of the user runs until it ends or its Stop is pressed; what it leaves at work in the background is said on its last line, with Stop beside Run; what it prints comes as it is printed, and while it runs both stay in sight in its chat, with a line above them when the chat works in another folder by now or its folder is gone. A list that is cut says so under its last row. What is not saved says "not saved" at the end of its row.
- **Settings:** one section at a time. A row has a second line only when it says something the first does not.

## 5. Controls

A button's words are 13px wherever it stands. The app draws its own dropdown, pickers, checkbox, slider, tooltip and question (`src/controls.css`, `select-ui.js`, `picker-ui.js`, `tooltip-ui.js`, `confirm-dialog.js`). At most one filled button on a screen; the rest are line buttons or plain words. Icons are 16px, 1.25px stroke, one drawn set, and stand only where they are the button or in the places list. An app's logo is 20px, as its maker draws it.

- **Menus** (`menus.js`): one at a time. A menu opens on the left edge of its button and turns only where there is no room. It closes when its button is pressed again, with Escape, and when another page or chat comes up.
- **What belongs to a chat stays with it:** the find bar, a rewritten message, the line about the microphone, a message that says "this chat". In another chat, or over a page, nothing of it shows. The microphone stops when its chat leaves the screen; the words go into that chat's box. What was sent goes out in the chat it was written in, whichever is on screen by then. A picture made with another key is that chat's own matter: the chats keep their provider and their model.
- **A question of a chat** never comes up over another chat or a page. The bar on top says "Needs you" and names the chat, and Review opens it there.
- **A press always does or says something.** A button beside an empty field says what is missing and puts the cursor there. What could not be loaded says so, never "none" or "not connected". A note never lies on a row of tabs.
- **Questions** keep their title and their buttons in view; what is between them scrolls. What was typed in a form and not saved is there again when it is opened.
- **The keyboard** is never nowhere: when what had it goes, it goes to the button that opened it, the row, the title of the page or the message box.

## 6. Motion

None on hover, press, menus or tab changes. 120 ms for what appears on hover, 200 ms for the side panel. Nothing with reduced motion.

## 7. Words

Plain, short, second person, sentence case. "Chat" for a conversation, "schedule" for what starts by itself, "Build" and "Plan". Labels are one to three words. No slogans, no greeting, no exclamation marks, no emoji, no technical word where a plain one does.

## 8. The mark and the companion

The pixel mark (12 x 12, drawn at 24px) stands beside the name on the empty chat and in About. The companion's head (8 x 8, drawn at 16px) stands in the working line, holds still, and can be switched off. Nowhere else. Both are drawn in `src/pixel-characters.mjs`.

## 9. Never

Gradients, glass, blur, glows, tinted greys. Pills around plain information. Big figures with small labels, progress rings, stat tiles. Coloured letter badges, icon tiles, an icon before every line. Cards inside the page, card grids, bordered boxes around settings. Entrance animations, hover lift, scale on press. System controls.
