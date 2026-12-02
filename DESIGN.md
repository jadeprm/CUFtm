---
name: CUFTM — ห้องทำงานกรรมการ
updated: 2026-12-02
---

# Design

The committee's office, drawn as a modern working tool. Plain paper surfaces ruled with hairlines, one Chula pink, a plum-ink folder rail for navigation, and four details borrowed from university paperwork: the folder tab, the memo header, the running number and the rubber stamp. Everything else is a standard, well-made web control.

Mode: **Operate** for the app, **Read** for the guide, privacy and terms. The world provides type, palette, density and the four signature details. It never changes the layout model, the navigation model or the controls.

## Colour

Strategy: restrained surfaces, with a committed shell. The rail carries the brand at page scale and the work area stays paper.

| Token | Light | Dark | Job |
|---|---|---|---|
| `--bg` | `#f3f1ed` | `#141211` | page ground |
| `--surface` | `#fffefc` | `#1b1918` | paper: panels, rows, sheets |
| `--surface-2` | `#f8f6f3` | `#201d1c` | quiet fill, table head |
| `--surface-3` | `#eeebe6` | `#292624` | pressed / selected fill |
| `--ink` | `#1b1917` | `#f1ede9` | text |
| `--ink-soft` | `#4d4843` | `#c9c2bb` | secondary text |
| `--ink-faint` | `#69635d` | `#a29b94` | meta, ≥4.5:1 |
| `--line` | `#e2ded8` | `#332f2c` | hairline rules |
| `--line-strong` | `#8a847d` | `#7a736c` | control edges, 3:1 |
| `--pink` | `#e0457b` | `#ff6fa3` | brand mark, focus, current place |
| `--accent` | `#c8306f` | `#ff6fa3` | filled primary action (white on it 5.1:1) |
| `--rail` | `#33121f` | `#1c0f15` | the folder rail |
| `--rail-ink` | `#f3e6ec` | `#eadde3` | rail text |

Task status is printed in five ink colours, each with an `-ink` text shade and a `-soft` fill: todo graphite `#6e6973`, doing ink blue `#2a5db0`, review ochre `#a86400`, feedback violet `#6f45c0`, done green `#1b7a4c`. They appear as a 8px dot beside a word, never as a coloured bar on the side of a box.

## Type

- **IBM Plex Sans Thai** for the interface (400 / 500 / 600 / 700). Body 14.5px, line height 1.6 so Thai stacked marks never collide.
- **IBM Plex Mono** (400 / 500) for record numbers (`T0142`), dates, times and counts: data, never decoration. Tabular numerals everywhere numbers line up.
- **Sarabun** (400 / 600) only inside documents: the document page, the signing page and the memo header, where the paper is meant to read like a บันทึกข้อความ.

Scale: 12 / 13 / 14.5 / 16 / 19 / 24 / 30. Headings are 600–700 and slightly tight (−0.01em). No eyebrows above headings.

## Shape and depth

- Radius `6px` for panels and inputs, `4px` for chips and small controls, `999px` only for avatars and status dots.
- Panels are paper on paper: a 1px `--line` border, no shadow. Rows inside are separated by hairlines.
- Shadows only on things that float: menus, popovers, dialogs, the floating sidebar (`--shadow-3`).

## Signature details

1. **Folder tab.** In the rail, the current page is a paper-coloured tab that joins the work area, like a tab on a file folder. The other items sit on the plum rail.
2. **Memo header.** Task, meeting and document details open with a ruled grid in the style of a บันทึกข้อความ: ที่ (record number) · ส่วนงาน (department) · วันที่ (date) · เรื่อง (title).
3. **Running numbers.** Every record shows its number in Plex Mono at small size, in `--ink-faint`.
4. **Rubber stamp.** "เสร็จแล้ว", "อนุมัติแล้ว" and "ลงนามแล้ว" are shown as a stamp (double-ruled outline, 600 weight, slightly rotated) in task detail, the signed document and LINE cards, and nowhere else.

## Density

Rows are 40px on a computer and 48px on a phone. Panels have 16–20px of padding, and sections are separated by 24–32px.

## Motion

120–180ms ease-out for state changes, opening panels and the stamp landing. There is no page-load choreography, no marquee and no glow, and all motion is removed under `prefers-reduced-motion`.

## LINE

The same world, built in Flex. Bubbles are white paper. The header holds a memo row (number · department · date) in `#69635D`, the title in bold, and a status line with a dot. A hairline separates header, body and footer. The primary action is a full-width button in `#C8306F`; everything else is a secondary button or a link. "Done", "approved" and "signed" use the stamp, drawn as a double-ruled box with the word in it (Flex can't rotate it). No emoji is used as an icon.

- **Draft card (adding a task).** The person types only the title. The bot answers with one card already filled in: due in 7 days, the asker as owner, their ฝ่าย, ปกติ, and the usual reminders. Each row is a tap target:
  - dates and times open LINE's own picker;
  - people and ฝ่าย open a short list to tick;
  - priority is four boxes in a row.

  Typed text still works: a name toggles that person, a date sets the due date, anything else becomes the description, and the card shows a bold note saying what changed. `lib/linedraft.js`.
- **Task card.** "เลื่อนกำหนด" opens LINE's calendar, so a date is never typed.
- **Rich menu.** A 2×3 grid on the rail plum `#33121f`, with 1px-weight rules in `#4c2234`, line icons and labels in paper `#f3e6ec`. "เพิ่มงาน" sits on the lighter rail fill and has a pink plus as its only accent. Each region is a postback (`menu:<word>`), so a tap always means the button, even in the middle of a conversation. Source: `dev-tests/richmenu.html`, rendered at 2500×1686 and embedded in `lib/richmenu-image.js`. Bump `RICH_MENU_VERSION` when it changes.

## Other surfaces

- **Sign-in.** The paper card has the plum rail across its top with the mark and the name, so the brand is present before anyone signs in.
- **Fallback page and emails.** These use the same tokens inline, a memo row (name · `/s/code` in mono), 6px radius and no shadow.
- **Control panel.** The six figures are one ruled strip with numbers in Plex Mono, like the home KPIs.
- **อีเมลฝ่าย.** One ruled sheet: the list on the left (a dot marks unread, sender in 600, time in Plex Mono) and the letter on the right, opening with a From / To / Date grid like the memo header. The message's own HTML renders in a sandboxed frame on white paper in both themes, because mail is written for white. On a phone the list and the letter take turns full-width.
