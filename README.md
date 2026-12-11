# Fair Tasks

A task tracker for the fair committee. Thai and English, accounts driven by your Google Sheet, departments from the org chart, a calendar, and reminders.

No Slack. No paid service. Vercel's free plan and its free Postgres are the whole stack.

---

## What was built, against your list

| # | Asked for | Built |
| --- | --- | --- |
| 1 | Thai and English | Full translation, toggle in the header, remembered per person |
| 2 | Admin page managing users | Directory with access badges, department assignment, suspend, password-reset authorisation. Membership and access come from your sheet — see the note below |
| 3 | Set password on first use; reset via admin | First sign-in sets a password. Forgotten ones need an Admin or Co-Admin to authorise, then the person sets their own. Nobody ever types someone else's password |
| 4 | Profile page | Picture, display name, position, role, department. Picture and display name are editable |
| 5 | Tag real users on tasks | Searchable picker with avatars and positions |
| 6 | Optional time on tasks | Date plus optional time |
| 7 | Task detail popup | Title, description, due date and time, people, departments, status, reminder settings |
| 8 | Departments from the org chart | All eleven from your chart, taggable as everyone / heads only / members only, plus "all heads" and "all members" |
| 9 | Main page of only my work | "My tasks" — tasks you're tagged in, directly or through a department |
| 10 | Calendar, 1 / 7 / 30 days | With an "only mine" filter |
| 11 | Reminders, customisable per task | On being added, 7 days before, 1 day before, and on the due date. The creator picks which |

### One thing that works differently from the brief

You chose to keep the Google Sheet as the master for accounts. That is a real trade-off, and it means **adding and removing people happens in the sheet, not in the app** — the admin page shows a Sync button and a link to the sheet instead of an "Add user" form.

The reason is honesty about what would otherwise happen: if the app let you set someone's access to Admin, the next sync would silently reset it to whatever the sheet said. A control that quietly undoes itself is worse than no control. So the app refuses that edit and tells you where to make it.

Everything the sheet does not own — passwords, profile pictures, department assignments, suspensions — is owned by the app and is never touched by a sync. That is tested.

---

## ⚠️ Change your sheet's sharing first

Your sheet is currently **"Anyone with the link can edit."** Since the sheet decides who gets Admin, anyone who ever sees that link can make themselves Admin here.

Open the sheet → **Share** → change "Anyone with the link" from **Editor** to **Viewer**.

Viewer is all the sync needs. People you've explicitly shared it with can still edit.

---

## Notification wording

The line browsers show on every push — the app's name — comes from the PWA manifest and the browser stamps it on itself, as an anti-spoofing rule so people always know which site notified them. It cannot be removed. It has been shortened to **จุฬาฯแฟร์** so it reads as a small grey line rather than a long bilingual banner. On an iPhone lock screen it comes from the Home Screen name, which stays.

---

## ⚠️ Deleting is not automatic

Dragging a zip into GitHub **adds and overwrites files, but never removes** ones that are no longer in it. Retired files therefore pile up in the repo — and because Vercel turns every single file under `api/` into its own Serverless Function, and the Hobby plan allows twelve, those leftovers eventually fail a deploy with a message that does not say which files are to blame.

That already happened once: the repo had thirteen files under `api/` (`api/scope.js` and `api/slack/events.js` were both dead) while the build only had eleven.

Two things now prevent it. This project ships a **`.vercelignore`** listing every known-dead path, so those files can sit in the repo without being uploaded, counted, or able to break anything. And if you ever want to tidy properly, these are safe to delete on GitHub:

- `api/scope.js` and the whole `api/slack/` folder — retired endpoints
- `src/` — the original Slack bot
- `app.js`, `auth.js`, `cron.js`, `db.js`, `tasks.js`, `users.js`, `manifest.json` at the **root** (not the copies inside `lib/` and `public/`, which are the real ones)
- `DEPLOY.md`, `test/e2e.mjs`

**To count your functions before deploying:** open the repo's `api` folder on GitHub and count the files, including any inside sub-folders. Eleven is correct; more than twelve fails.

---

## Setup

### 1. Replace the old files

Delete everything from the previous version — `api/`, `src/`, `index.html`, `app.js`, `manifest.json`, `test/` — then upload this project. The safest route on GitHub is to delete the old files first, since a leftover file that imports a package no longer listed will fail the build.

Upload `api/`, `lib/`, `public/`, `test/` and `package.json`. `package.json` matters this time — it now lists `web-push`, and Vercel installs it during the build.

### 2. Connect the database

Vercel → **Storage** → **Neon** → **Create** → connect it to your project. Vercel sets `DATABASE_URL` itself; there is nothing to copy.

Then **Deployments** → top one → **⋯** → **Redeploy**.

### 3. First sign-in

Open your site. Enter the username exactly as it appears in the sheet — `Jade_Pres`. The app pulls the roster automatically on its first request, recognises you, and asks you to set a password.

Everyone else does the same with their own username.

### The pages, and the three added in 2026-11

Every page is listed, with what it is for, inside the app itself:
**วิธีใช้งาน** (`#/guide`), reachable from the profile menu. It is written for
somebody's first week and is the place to add an explanation rather than in a
LINE message that scrolls away.

Three pages were added in `2026-11-19a`, and one was removed:

* **`#/account`** — email, username and password, split out of the profile.
  The profile is how the committee sees you; this is how you get in, and
  mixing them put a password field under a profile picture.
* **`#/guide`** — the page above.
* **`#/control`** — the control panel, admin and co-admin only: people, work,
  documents, meetings and the state of the machinery (the hourly run, push,
  LINE, Drive, storage) on one screen. Read-only by design.
* **ฟีดโครงการ was removed.** The page, its strings and its stylesheet are
  gone. `lib/feed.js`, the endpoints on `/api/notifications` and the tables
  are deliberately still there, so nothing anybody wrote was destroyed and
  the page can be restored by putting back `pageFeed` and its route.

`dev-tests/shots.mjs` photographs every page for the handbook; it is not a
test and nothing fails if it is never run.

### 4. Hourly reminders

Vercel runs this itself, from `crons` in `vercel.json`:

```json
"crons": [{ "path": "/api/cron", "schedule": "0 * * * *" }]
```

1. In Vercel → Settings → Environment Variables, add `CRON_SECRET` with any long random string (letters and numbers; it is sent as an HTTP header).
2. Deploy. Vercel sends that secret as `Authorization: Bearer …` on every run, and `/api/cron` checks it.
3. Watch it under Schedules → Cron Jobs → View Logs.

The schedule is in **UTC**, which for Bangkok (UTC+7, no daylight saving) means the top of every hour either way. An hourly run is what the code expects: the "meeting in 1 hour" notice is worked out from whole hours, and the day-based reminders are written once per person per thing, so a missed run catches up on the next one and a repeated run sends nothing twice.

This needs a **Pro** plan. Hobby allows one run a day, which is why this used to be poked from cron-job.org — an arrangement that failed quietly on 20 October 2026 and went unnoticed for a month. If you are on Hobby, keep an external pinger on `https://your-site.vercel.app/api/cron?key=YOUR_SECRET` and check it monthly.

Without the hourly run, reminders simply never fire, the daily digest never goes out, and sent documents are never archived to Drive — nothing else breaks.

### 5. Phone notifications

Nothing to configure. The app generates its own signing keys the first time someone switches notifications on, and keeps them in the database — there is no key to paste anywhere, and no Apple or Google developer account involved.

What each person does once:

**Android / computer.** Profile → เปิดแจ้งเตือน → allow. Done.

**iPhone and iPad.** Apple only delivers notifications to a site that has been installed, so there is one extra step:

1. Open the site in **Safari** (Chrome on iPhone cannot do this).
2. Tap **Share** → **Add to Home Screen**.
3. Open the app from the new icon, go to Profile, and tap เปิดแจ้งเตือน.

The Profile page detects an iPhone still in a browser tab and shows these steps instead of a button that could not work.

---

## How access levels behave

| | Admin | Co-Admin | Editor |
| --- | --- | --- | --- |
| Create and edit any task | ✅ | ✅ | ✅ |
| See the directory | ✅ | ✅ | ✅ |
| Authorise password resets, suspend, set departments | ✅ | Editors only | ❌ |
| Act on an Admin or another Co-Admin | ✅ | ❌ | ❌ |
| Sync from the sheet | ✅ | ✅ | ❌ |

Every one of these is enforced on the server and tested, not just hidden in the interface. Hiding a button is not security; refusing the request is.

---

## Run the tests

```bash
npm test          # needs a Postgres; set DATABASE_URL
```

70 checks covering the permission boundaries, the password-reset flow, department tagging, reminder scheduling, and that a sheet sync never destroys passwords, pictures or department assignments.

---

## Files

```
public/index.html     page shell
public/styles.css     base styling (colour tokens live in theme.css)
public/app.js         the whole client
public/i18n.js        every visible string, in Thai
public/i18n-en.js     the same strings in English, loaded only for English users
api/auth.js           sign in, first password, reset
api/users.js          directory, profile, account management, sheet sync
api/tasks.js          tasks, sub-tasks, attached work, tagging
api/events.js         events — dates with no work attached
api/notifications.js  the bell + urgent acknowledgements
api/push.js           phone notifications and announcements
api/cron.js           hourly reminder run
api/meta.js           department tree
public/manifest.json  makes the site installable on a phone
public/sw.js          service worker: shows pushes, handles taps
lib/db.js             schema and connection
lib/auth.js           password hashing, sessions, permission rules
lib/push.js           web push: keys, encryption, delivery
lib/scope.js          statuses, priorities, who may see what
lib/sheet.js          Google Sheet reader and sync
lib/departments.js    your org chart, in code
test/run.mjs          the test suite
test/sw.mjs           service worker tests
```

---

## Who can change what

| | See it | Change status | Edit / delete | Split into parts | Attach work |
| --- | --- | --- | --- | --- | --- |
| Admin / Co-Admin | every task | yes | yes | yes | yes |
| The person who created it | — | yes | yes | yes | yes |
| Someone tagged in it | yes | yes | no | no | yes |
| Someone else in the department | yes | no | no | no | no |

An Editor whose sheet row says `All` **sees** every task, but that is visibility only — they cannot edit other people's tasks. Editing authority comes from the access level and from owning the task, never from how much you can see.

Sub-tasks work the same way: the owner breaks a task into parts and gives each part to someone, and only that person (or an admin) can tick their own part off.

---

## Documents for signing

A new **เอกสาร** tab. Somebody uploads a PDF that needs signing, marks where each signature goes, and the system walks it up the chain, stamping signatures in as they are given.

### The chain

staff → หัวหน้าหน่วยย่อย → ประธานฝ่าย → ประธานโครงการ → เลขานุการ

A document enters the chain **immediately above whoever uploaded it**, so nobody approves their own work: a department head's letter goes straight to the director, and the director's own letter goes straight to the secretary with no head signatures at all. Only **ประธานฝ่าย and ประธานโครงการ put a signature into the PDF** — the other steps approve without signing.

The chain is **frozen when the document is submitted**. Who had to sign is a fact about that letter on that day; if somebody changes role in November, the letter they signed in September still says they signed it.

The roster has no way of knowing who runs a section, so the system proposes the chain from your position and you confirm or change the actual people before sending. A wrong guess costs a tap, not a misdirected letter.

### Marking where the signature goes

After choosing the approvers you see the PDF itself and tap where each signature belongs, page by page. The position is stored as a **fraction of the page**, not as pixels — which is what makes it survive a phone in portrait, a desktop at any width, and A4 versus Letter. Measured end to end, a signature lands within about 2% of where it was tapped, and that residual is only because the image keeps its proportions and centres in the box rather than stretching to fill it.

pdf.js is **shipped with the app** rather than loaded from a CDN. Marking a signature is the one thing this feature cannot do without, and a university network blocking a CDN — or an offline phone — would otherwise break it completely.

### Signing

A head or the director signs once in โปรไฟล์ → ลายเซ็น, either drawing it with a finger or mouse or uploading a photo of a real one. It is saved and reused, so every later document is one tap.

The signed copy is **rebuilt from the untouched original every time**, never stamped on top of the previous copy. That way a mistake can be undone, and an approval that is reversed does not leave its signature behind in the file. Both versions stay available: ไฟล์ต้นฉบับ and ไฟล์ที่ลงนามแล้ว.

A signing role with no signature saved is stopped **before** anything is written, and told to go and set one up — rather than the document advancing with an empty box where a name should be.

### Progress

Every document shows where it is: each stage with the date and time it happened, who the contact is at that stage, who has signed, and any comment. Nobody can sign out of turn — being named later in the chain is not permission to sign early.

### When something is wrong

Two ways out, and the second is usually better. **ตีกลับ** requires a reason, and that reason travels with the notification to the uploader so they are not left hunting for someone to ask. Or **อัปโหลดไฟล์แก้ไขแทน**: anyone in the chain can put a corrected file in place and the document carries on from where it was, without the uploader repeating every step. Signatures already given are re-stamped onto the new file, and everyone who had already signed is told, because the paper they signed has changed.

### Notifications

Whoever the document is now waiting on gets told, carrying its priority, through the bell, web push and LINE. **Secretaries are copied on every step** by design. The in-app notice is written first and always, because it is the only channel that cannot fail; push and LINE are best effort on top and can never stop a document advancing.

### Storage, and the Drive archive

While a document is in flight both versions live in the database — only a handful are ever open at once. The fields for archiving to Google Drive are in place; switching it on is a small change rather than a rebuild.

Two rules for when it is: the database copy is deleted only after the app has **confirmed** the file is really in Drive, never just because an upload call returned, and once deleted the app serves the Drive link instead so nothing breaks. If you set it up, the OAuth app must be **published, not left in Testing** — a testing-mode refresh token expires every seven days and the archive would silently stop. Publishing is allowed without a security review because the `drive.file` scope is non-sensitive.

---

## LINE

Each person connects their own LINE account, and the bot then sends **only their own work** — one message a morning, addressed to them alone, listing what they have due. It is never a broadcast: a broadcast would go to everyone who ever added the account, would tell people about work that is not theirs, and would cost exactly the same per person anyway. Anyone can switch their digest off, from the website or by typing ปิดแจ้งเตือน in the chat, and back on the same way.

### What it costs, and why the design is what it is

LINE charges for messages the account **starts**, counted per recipient — one reminder to twenty-five people is twenty-five messages. Messages that **reply** to something a person sent are free and unlimited. Thailand's free plan is about 300 chargeable messages a month, Basic about ฿1,200 for 15,000.

So everything the bot says in conversation is a reply and costs nothing, however much the committee uses it. The only charged messages the app ever sends are the daily digests, and even those are skipped entirely for anyone who has nothing due that day. Sending one ping per task instead would have cost roughly ten times as much and been far more annoying.

### Setting it up (about twenty minutes, and you do this part)

**1 — Make the Official Account.** Go to **manager.line.biz** and sign in with your LINE account (create a LINE Business ID if it asks). Make a new Official Account: name it something the committee will recognise, and pick Thailand as the country — that is what puts it on the Thai free plan.

**2 — Turn on the Messaging API.** Still in that manager, open **Settings → Messaging API** and enable it. It asks you to choose or create a **Provider** — any name will do, "Chula Fair" is fine. This creates the developer channel behind the account.

**3 — Get the two secrets.** Go to **developers.line.biz**, open the channel you just made, and collect:
- **Basic settings** tab → **Channel secret**
- **Messaging API** tab → under Channel access token, issue a **long-lived** token

**4 — Put them into Vercel.** Project → Settings → **Environment Variables**:
- `LINE_CHANNEL_SECRET` — from Basic settings
- `LINE_CHANNEL_ACCESS_TOKEN` — the long-lived token
- optionally `LINE_DIGEST_HOUR` — a number 0–23 in Bangkok time; 8 if you leave it out

Then redeploy, using the **top** row of the Deployments list.

**5 — Point LINE at the app.** Back in the Developers Console, **Messaging API** tab → **Webhook URL** → Edit → `https://cu-ftm.vercel.app/api/line` → **Verify** (it should say success) → turn **Use webhook** on.

**6 — Silence LINE's own robot.** This one is in a *different* console: back at **manager.line.biz** → Settings → **Response settings**, set **Greeting messages** and **Auto-reply messages** to **Disabled**. Leave them on and LINE's canned replies talk over the bot.

**7 — Hand out the QR code**, from the Official Account Manager's home screen.

**Paste those two secrets straight into Vercel. Never send them to me, or put them in the repo** — anyone holding the access token can send messages as your official account, and anyone holding the channel secret can forge webhook calls.

### How a person connects

Website → โปรไฟล์ → แจ้งเตือนทาง LINE → **ขอรหัสเชื่อมต่อ**. They add the OA as a friend and send it the six-character code. The code lasts fifteen minutes, works once, and only ever binds the account that asked for it — which is what makes it safe to read off a screen. Unlinking works from either side, and blocking the account unlinks it automatically.

### The three-button menu

There is a panel under the keyboard in the LINE chat with **เพิ่มงาน · ตรวจสอบงาน · จัดการงาน**. To put it there: website → โปรไฟล์ → แจ้งเตือนทาง LINE → **ติดตั้งเมนูใน LINE**. Admins and co-admins only, because it changes what everyone sees. One press uploads the picture, sets the tap regions and makes it the default for every member — no dragging boxes over an image in the Official Account Manager.

Each button simply sends its own word, so the menu and typing are the same single path through the code.

### Adding a task by answering questions

**เพิ่มงาน** starts a conversation that asks one thing at a time, eleven steps, with buttons at every one:

ชื่องาน → รายละเอียด → กำหนดส่ง → เวลา → ผู้รับผิดชอบ → แท็กหัวหน้า/สมาชิกฝ่าย → ฝ่าย → หน่วยย่อย → ความสำคัญ → สถานะ → แจ้งเตือน → ตรวจสอบแล้วบันทึก

Only the title has to be typed. The people step offers **real names as buttons**, the asker's own departments first, with ▸ คนอื่น ๆ for the rest and free typing to search the whole roster — and several people can be picked before moving on. The section step offers only the sections that actually belong to the department just chosen. A date can be tapped (วันนี้ / พรุ่งนี้ / ศุกร์นี้) or typed in any of the forms the importer understands.

**Nothing is written until the summary is confirmed.** The last step shows every answer back and waits.

**Every step accepts ยกเลิก**, which ends the conversation and saves nothing. Optional steps offer ข้าม. After saving, the reply offers เพิ่มงานอีก / ตรวจสอบงาน / จบ — so there is always an end, never a loop. A conversation nobody finishes is forgotten after a day rather than waiting for an answer forever.

While a conversation is in progress, what you type is taken as the answer to the question on screen, not as a command — so a task can be called "วันนี้" without the bot mistaking it for a request to list today's work.

### ตรวจสอบงาน and จัดการงาน

**ตรวจสอบงาน** opens a row of choices: งานของฉัน, วันนี้, สัปดาห์นี้, เลยกำหนด, กิจกรรม.

**จัดการงาน** lists your open work numbered, you tap a number, and it names the task back before offering เสร็จแล้ว / กำลังทำ / รอตรวจ / ลบงานนี้ / เลือกงานอื่น / จบ. Only the actions you are actually allowed to take are shown, and deleting always asks a second time.

### What they can type

Reading — free, instant: `งาน`, `วันนี้`, `สัปดาห์นี้`, `เลยกำหนด`, `กิจกรรม`, `หา <คำ>`, `ช่วยเหลือ`.

Every list comes back numbered, and the numbers are what the next command refers to: `เสร็จ 3`, `กำลังทำ 3`, `รอตรวจ 3`, `ลบ 3`.

Creating: `เพิ่มงาน ติดต่อสถานที่ 20/11 18:00 @กุ๊งกิ๊ง #เนื้อหา !ด่วน`. The markers can come in any order and the date can be written several ways — `20/11`, `2026-11-20`, `20/11/2569`, `พรุ่งนี้`, `ศุกร์นี้`. Anything it could not match is said back rather than silently dropped. Also `เพิ่มกิจกรรม ซ้อมใหญ่ 20/11 14:00`.

Deleting always asks first, because a typo in a chat cannot be taken back.

### Links back to the website

A chat is good at "mark it done" and bad at sub-tasks, attachments and long descriptions, so rather than building clumsy half-versions of those in LINE, the bot links to the page that already does them properly.

Every list of work ends with a link to the work page. Picking a task in จัดการงาน links **straight to that task** — the link opens the site and pops that task open, in read mode, over the work page. A newly saved task links to itself so sub-tasks or files can be added immediately. The daily digest carries a link too.

The address comes from Vercel automatically. Set `SITE_URL` only if you move to a custom domain. If no address is known, the links are left out entirely rather than printing something broken.

For external document-signing invitations (`/sign/<token>`), set `APP_ORIGIN` (e.g. `https://task.chulafair.com`) if you want an explicit origin for emailed signing links; otherwise it falls back to `SITE_URL` or `https://task.chulafair.com`.

One thing this had to survive: a link opened on a laptop tab that has been sitting open all day, for a task added on a phone ten minutes ago. The page has never heard of that task, so a miss refetches the list once before saying anything — only a task that is genuinely gone, or genuinely not yours to see, gets "ไม่พบงานนี้".

### What the bot will not do

It obeys exactly the same permission rules as the website, checked on the server, not in the interface. A task somebody cannot see never appears in their list; a task they do not own cannot be deleted by them; filing into a department they have no access to is refused. Being tagged in a task is enough to move its status, and nothing more — the same boundary as the browser.

The webhook URL is public and its address is guessable, so **every** incoming call is checked against an HMAC signature made with the channel secret. Anything unsigned or wrongly signed is refused before a single field of the body is read.

---

## Sections inside a department

อำนวยการ is three real departments — อำนวยการ 1, 2 and 3 — because each has its own head and your roster sheet files people that way. Everywhere else the org chart's sub-groups are **sections**: สถานที่, พัสดุ, ยานพาหนะและประสาน ปอ.พ., CSO and Green Guide inside อำนวยการ 2; Stage and กิจกรรม inside เนื้อหา; Media Relations, Admin, Content Creative, Graphic Design, Photographer and Production inside ประชาสัมพันธ์.

A section is a level of **filing, not of authority**. Putting a task in สถานที่ changes nothing about who can see or edit it — that is still decided by the department. What it gives you is a shorter list: a chip on the card, a line in the read view, and a filter next to the department one, so the head of อำนวยการ 2 can look at สถานที่ alone instead of all thirty-odd tasks at once.

The picker in the task form only offers the sections belonging to the teamspace you chose, and it disappears entirely for a department that has none. Moving a task to a different department clears a section that department does not have, rather than carrying a stale one forward. The sections themselves live in the org chart in `lib/departments.js`, so they are the same everywhere and cannot be invented by typing one.

The CSV importer takes them in a **`unit`** column (`section` also works). A name that does not belong to that row's teamspace is reported in the preview beside the row rather than quietly dropped, and spelling is forgiven — "ยานพาหนะและประสาน ป.อ.พ." finds "ยานพาหนะและประสาน ปอ.พ.".

---

## Opening a task or an event

Both open as something to **read**, not a form. The top band carries the two facts people came for — how it stands, and when it is due, said the way a person would say it ("20 พฤศจิกายน 2569 · อีก 11 วัน", "เลยกำหนด"). Underneath is the description, then who is on it, which departments it concerns, how many sub-tasks are done and how much work has been handed in. The sub-task and work counts are links: pressing one takes you to that tab.

**แก้ไข turns the same pop-up into the form**, for the people allowed to change it — the person who created it, and Admin or Co-Admin. ยกเลิก takes you back to reading rather than closing the whole thing, so backing out of an edit does not lose your place.

Anyone tagged in a task can move its **status straight from the read view**, in one tap, without going near the form. That is the change people make most often, so it is the one that costs the least. What they may not change is still simply absent — no greyed-out fields to puzzle over.

A new task or event skips the read view entirely and opens as the form, because there is nothing to read yet.

---

## Colour

Two different things are coloured, on purpose, and they never mean the same thing.

**A task is coloured by how urgent it is** — you do not choose this, it follows the deadline. The stripe down the left edge runs red for past due, orange for due today, amber for close, green when there is still time, and no colour at all when nothing is pressing. Priority does not get a colour of its own; it lifts a task **up** the ramp, because "important and soon" is one feeling rather than two. A `ด่วนที่สุด` task due in two days sits with the things due today. Finished work drops off the scale completely and goes grey, whatever its deadline once was.

The list is ordered the same way, most urgent at the top: overdue, then due today, then soon, then everything with time left. Within one band the earlier deadline comes first, then the louder priority. The calendar uses the same ramp, so a red day there and a red card in the list mean the same thing.

**An event is coloured by whoever made it** — the colour picked in the form, carried through the upcoming strip, the calendar and the pop-up. A red task is late; a red event is just red.

---

## Importing from a spreadsheet

The "นำเข้าจากไฟล์" button takes a pasted CSV, a Google Sheet link, or a `.csv` file, and it now imports **two different things** — tasks or events. The switch at the top of the dialog picks which, and the column list underneath changes with it. Switching throws away whatever you had previewed, because the same column name means different things on the two sides.

Nothing is ever saved from the preview alone. Every row is shown back to you first with what it parsed, and rows with a problem are greyed out and left behind; only the sound ones are created.

**Tasks** — `title, description, assignees, departments, teamspace, unit, due date, due time, priority, status, parts, links, notify`

Only `title` is required. Two columns hold more than one thing each:

- **parts** — sub-tasks, written `what@who`, separated by semicolons: `ทำหนังสือขอใช้สถานที่@Jade_Pres; ยืนยันผังเวที@Kaew_VP`. The name after `@` is optional; a part with nobody on it can be handed out later. Anyone named only in a sub-task is put on the task as well, so they can see it.
- **links** — finished work, written `label|url`, separated by semicolons: `ผังเวที|https://drive.google.com/file/d/xxx/view; https://example.org/notes`. The label is optional. A Google Drive, Docs, Figma or Canva address is recognised and labelled as such.

Because those two columns use `|` and `,` inside a single item, **semicolons** separate the items — not commas. The people and department columns are the other way round and accept either.

**Events** — `title, description, starts on, starts at, ends on, ends at, all day, place, who, departments, colour, notify`

An event has a start and an end rather than a deadline, and nobody owes anything on it, so there is no status, no priority and no sub-tasks. Leave `who` and `departments` both blank and the event is for the whole committee. An end date before the start is caught in the preview rather than saved.

Both templates download from the dialog itself — the button hands you whichever one matches the switch — and both are in this folder as `fair-tasks-template.csv` and `fair-events-template.csv`. They open in Excel with Thai intact.

---

## Keeping it quick

Two free-tier facts decide how fast the app feels, and one of them you can fix in five minutes.

**The database sleeps.** Neon's free plan shuts the database down after a few minutes with no traffic, and waking it costs a second or two on whichever request arrives first. `https://your-site.vercel.app/api/meta?ping=1` wakes it with one trivial query, needs no sign-in and exposes nothing. Think before scheduling it every five minutes, though: a database that never sleeps burns compute hours around the clock, which is more than Neon's free plan allows in a month.

**Run the functions where the database is.** `regions` in `vercel.json` pins them to Singapore, next to the Neon instance. This is not a detail: measured on 18 November 2026 with the functions still in Washington, one `SELECT 1` cost 217ms and `/api/tasks` took 2.4–3.1 seconds. Moved to `sin1`, the same query cost 3–5ms and the same endpoint 138–231ms. If the database is ever moved, this line moves with it.

**Saving is written to be one conversation, not twenty.** Creating a task used to take about forty separate round trips to the database and sent each phone notification one after another. It is now fifteen, with the notifications going out together — and the app no longer waits for any of it: the task appears in the list the moment you press the button and quietly firms up when the server agrees. If a save ever does fail, the task disappears again and you are told, which is the honest trade for it feeling instant.

---

## Google Calendar

Four separate feeds, on the Profile page. Each one becomes **its own calendar** in Google, which is the only way to give them different colours — Google paints a subscribed calendar in one colour, so committee dates and personal deadlines have to be separate subscriptions.

| Feed | What is in it |
| --- | --- |
| งานของฉัน | Tasks you are tagged in, plus events that concern you |
| งานของฝ่าย | Every task in the departments you have access to |
| กิจกรรมอย่างเดียว | Events only — no deadlines |
| ทั้งหมด | Everything |

To subscribe: copy a link, then in Google Calendar on a **computer** go to Other calendars → **From URL** → paste → Add calendar. Then click the three dots beside the new calendar to rename it and pick a colour. The "Add to Google" button on each row opens that page with the link already filled in.

Two honest limits. Google decides how often it re-reads an external feed — usually a few hours, sometimes up to a day — so a task added this minute will not appear instantly. And the feed is read-only: ticking something off in Google does nothing here. The link is also a secret, since anyone holding it can read those tasks; "ออกลิงก์ใหม่" issues a fresh one and kills the old.

Writing into people's calendars instantly, with colours set by the app, would need a Google Cloud OAuth app. Unverified, Google caps that at 100 users and shows everyone a warning screen, so it was not worth it for a committee this size.

---

## If notifications don't arrive

Open **Profile → แจ้งเตือนเข้ามือถือ** on the device in question. The panel reports what the *server* knows, not what the browser believes — those can disagree, and when they do it is always the server that matters.

- **ปิดอยู่, with an orange "เครื่องนี้ยังไม่ได้ลงทะเบียน" box** — the phone allowed notifications but the registration never reached the server. Tap **ลงทะเบียนเครื่องนี้ใหม่**. If it fails, the error from the server is printed underneath.
- **เปิดอยู่** — tap **ส่งทดสอบ**. If it does not arrive, the exact refusal from Apple or Google is printed: the service name, the HTTP status, and their own wording (`BadJwtToken`, `VapidPkHashMismatch`, and so on). That line is the answer; it is not decoration.
- **A test that says it sent but no banner appears** — iOS does not show a banner while the app is the one you are looking at. Lock the screen or switch to another app, then send another test.
- **On a Mac, switched on but nothing shows** — macOS has its own switch on top of the browser's. System Settings → Notifications → Google Chrome → allow, and pick Banners or Alerts. Check Focus / Do Not Disturb too. Chrome also has to be running: fully quit, nothing arrives. The Profile page shows these steps on a Mac.

---

## Honest limits

**Passwords.** Salted scrypt, HttpOnly cookies, no plaintext anywhere. Sensible for an internal club tool; not bank-grade. There's no two-factor and no rate limiting beyond Vercel's own. Nobody should reuse a password here that protects anything important.

**Phone notifications need the hourly run.** Being added to a task, and any announcement, pushes immediately. But the due-date reminders — 7 days, 3 days, 24 hours, due today, overdue — only go out when something calls `/api/cron`. On Pro that is Vercel's own scheduler (see Setup); on Hobby it has to be an external pinger, because Hobby allows one run a day.

**iPhone needs the Home Screen step.** Apple will not deliver a push to a site sitting in a Safari tab. Everyone on an iPhone has to open the site in Safari, tap Share → Add to Home Screen, then turn notifications on from inside the app. The Profile page walks them through it. Apple's delivery is also less reliable than Android's — roughly 70–85% of pushes arrive, against 90–95% — and iOS sometimes drops a subscription after a long quiet spell, which is why the app silently re-registers every time someone opens it.

**"Urgent" is not an Apple Critical Alert.** Those bypass silent mode and Do Not Disturb, and Apple grants them only to native apps holding an entitlement it issues case by case — a web app cannot have one, whatever it does. What urgent does here is everything the web genuinely allows: high-priority delivery, a notification that stays on screen until dealt with, a stronger vibration, and — the part that actually matters for a committee — the message blocks the app until the person taps รับทราบ, so you can see exactly who has and has not seen it.

**No history or undo.** Deleting a task asks once, then it's gone.

**Free Postgres sleeps.** The first request after a quiet spell takes a few seconds, unless you set up the 5-minute ping above.

**Anyone with a username and no password set can claim it.** The first person to reach a never-used account sets its password. With an 18-person internal roster that's usually right, but tell people to sign in early rather than leaving accounts unclaimed.

**Department heads were guessed** from the ตำแหน่ง column — anyone whose title contains ประธานฝ่าย is marked a head. Check the Users page and untick anyone that's wrong; your choices there survive every sync.
