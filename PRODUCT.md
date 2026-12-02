# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
The Chulalongkorn University Fair (งานจุฬาฯแฟร์) organising committee: the project director, the secretariat, and the heads and members of about eleven departments (ฝ่ายเนื้อหา, Marketing, HR, อำนวยการ 1–3, หาทุนและสิทธิประโยชน์ and others). They are students running a large public event alongside their studies. They work mostly at a computer when planning and on their phones between classes and on site. LINE is where they already talk, so the LINE Official Account is the second front door to the product.

## Product Purpose
CUFTM ("Fair Tasks") tracks the committee's work: tasks with owners, departments and due dates; meetings and events; documents sent for approval and signature; announcements; and reminders by web push and LINE. It succeeds when nobody misses a deadline or a meeting because the information was buried in a chat, and when approving a document or updating a task takes seconds.

## Positioning
Built for one committee's real shape, not a generic project tool: departments and roles come from the fair's org chart, accounts come from the committee's own Google Sheet, documents carry a numbered register and a SHA-256 audit trail like official university paperwork, and almost every action can be done from inside LINE.

## Operating Context
- The roster Google Sheet is the master for membership and access. The app never overrides it.
- Documents flow through a signing chain (ส่งเอกสาร), including external signers on `/sign/:token`, and are archived to Google Drive.
- Records are numbered: tasks `T0142`, events `E0031`, reports `R0007`, plus the document register.
- An hourly cron sends reminders, the daily digest and meeting notices.
- In LINE: a six-button rich menu (เพิ่มงาน, ตรวจสอบงาน, จัดการงาน, ประชุม, กิจกรรม, เอกสาร), Flex cards for tasks, meetings, events and documents, and an add-task flow.

## Capabilities and Constraints
- Stack: vanilla HTML/CSS/JS SPA in `public/`, Node serverless functions in `api/` on Vercel (Hobby plan limit: 12 functions), Neon Postgres. No framework is to be introduced.
- Fonts from Google Fonts only. Light and dark themes are both required.
- `test/run.mjs` must pass. It checks among other things that the two dark-theme token blocks match.
- Thai first, full English translation.
- PWA with web push; iPhone users install it to the home screen.
- LINE Flex limits apply (bubble size, 13 quick replies, label lengths). There is no LINE token in development sessions, so LINE is verified by tests and previews, then by a person on a Vercel preview.
- LIFF is not set up yet. It is planned but undecided.

## Brand Commitments
- Name: งานจุฬาฯแฟร์ · ระบบติดตามงาน (short: จุฬาฯแฟร์, CUFTM).
- Chula pink is the committee's colour and stays.
- The LINE bot speaks politely in a female voice (ลงท้าย "ค่ะ"). Copy in both languages is factual and plain.
- The official Chulalongkorn emblem (พระเกี้ยว) is not used.

## Evidence on Hand
Real departments in `lib/departments.js`; the real feature set in the README and the in-app guide (`#/guide`). There are no testimonials, metrics or public claims, and none are to be invented.

## Product Principles
1. Show the work, not the tool: the next thing someone has to do is always the first thing they see.
2. Tap, don't type: wherever a choice can be offered (in the app or in LINE), offer it.
3. The record is the authority: numbers, dates, signers and history are always visible and never ambiguous.
4. The sheet owns people, the app owns work. Never offer a control that a sync would silently undo.
5. Phone and computer are equal citizens; LINE is a full client, not a notification pipe.

## Accessibility & Inclusion
WCAG 2.1 AA contrast in both themes (already enforced on several tokens), keyboard access, visible focus, and `prefers-reduced-motion`. Thai text needs a line height that keeps stacked vowels and tone marks clear.
