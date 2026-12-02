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

The same world in Flex. A white bubble, a memo header row (number · department · date) in grey, the title in bold, a status line with a dot, and actions as full-width buttons in `#c8306f` (primary) or as links. A stamp image is not used. "Done" and "approved" are shown as an outlined box with the word. The rich menu is a 2×3 grid on the plum rail colour, with line icons and labels in paper white.
