# LINE: what to test on a Vercel preview

The automated tests (`node test/run.mjs`, sections 35–39 and the card section) cover the logic and check every card against LINE's limits. Things LINE has to show on a real phone can only be checked by a person. Use a preview deploy of this branch connected to a **test** LINE OA, or the real OA outside working hours.

Before you start: Web → Admin → LINE → **ติดตั้งเมนูใหม่**. The menu changed (new picture, and the buttons are now postbacks), so it has to be installed again once. The version is `2026-12-02-office`.

| # | Do this | You should see |
|---|---|---|
| 1 | Open the chat | The new plum 2×3 menu. Tapping each button shows its word in the chat and the right answer |
| 2 | Tap **เพิ่มงาน** and type a title | One draft card: due in 7 days, you as the person responsible, your ฝ่าย, ปกติ, the usual reminders |
| 3 | Tap the **กำหนดส่ง** row | LINE's own calendar opens. Picking a date redraws the card with that date |
| 4 | Tap the **เวลา** row | The time wheel opens. The card shows "18:00 น." etc. |
| 5 | Tap **ผู้รับผิดชอบ** → tick two people → **คนอื่น ๆ** → **เลือกเสร็จแล้ว** | Ticks toggle, paging works, and the card lists both names |
| 6 | Tap **ด่วน**, then **ฝ่าย** → choose one | The priority box fills in. Only ฝ่าย you may post to are listed |
| 7 | Type a sentence, then type a nickname | The sentence becomes รายละเอียด. The nickname adds or removes that person, with a bold note on the card saying which |
| 8 | Tap **สร้างงาน** | "บันทึกงานแล้วค่ะ" with a link. The task is on the web with every field right. Tapping สร้างงาน on the old card again says it is closed |
| 9 | Open a task card (ตรวจสอบงาน → งานของฉัน → tap a row) → **เลื่อนกำหนด** | The calendar opens at the current due date. Picking a day returns the card with the new date |
| 10 | Mid-draft, tap **ตรวจสอบงาน** on the menu. Also check in dark mode on iPhone and on Android | The menu button runs and the draft is dropped. Cards are readable in both LINE themes, and nothing is cut off on a small phone |

If anything fails, a screenshot plus the time of the tap is enough: the webhook logs on Vercel show the postback data.

# LIFF: later, if wanted

The draft card covers adding tasks without typing. LIFF (a web page that opens inside LINE) is only worth it for things a card cannot do: attaching files, sub-tasks, long descriptions, or signing documents inside LINE. The steps for when you decide to do it:

1. LINE Developers console → the same provider → **Create a new channel → LINE Login** (LIFF lives on a Login channel, not the Messaging API channel). Link it to the OA under *Linked OA*.
2. In that channel → **LIFF → Add**. Size **Tall** for forms, **Full** for documents. Endpoint URL: `https://<your domain>/#/work` (any app route). Scopes: `openid`, `profile`. Turn on *Bot link feature: On (Aggressive)*.
3. Copy the LIFF ID (`1234567890-AbCdEfGh`) into Vercel as `LIFF_ID` and redeploy.
4. Code still to write, about one session of work: load `https://static.line-scdn.net/liff/edge/2/sdk.js`; on start, `liff.init({ liffId })`, then `liff.getIDToken()`. Add a server endpoint that verifies the token at `https://api.line.me/oauth2/v2.1/verify`, finds the `line_links` row for that `sub`, and signs the person in, so nobody types a password inside LINE. Then add a `uri` button on cards: `https://liff.line.me/<LIFF_ID>/t/<task id>`.
5. Test on a phone. LIFF does not open on LINE for desktop in *Tall* size.
