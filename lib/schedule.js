/**
 * Personal schedules: appointments, office hours, bookings, and finding a
 * time that suits everybody.
 *
 *   GET    /api/calendar?do=schedule&from=&to=     my appointments, office hours, Google events
 *   POST   /api/calendar?do=appt                    a personal appointment or focus block
 *   DELETE /api/calendar?do=appt&id=…               cancel one (a booking: both sides)
 *   GET    /api/calendar?do=office&user=            someone's weekly office hours
 *   PUT    /api/calendar?do=office                  replace my office hours
 *   GET    /api/calendar?do=hosts                   who has office hours at all
 *   GET    /api/calendar?do=slots&host=&from=&to=   that person's open slots
 *   POST   /api/calendar?do=book                    take one
 *   POST   /api/calendar?do=find                    times when all of these people are free
 *   GET    /api/calendar?do=google                  is my Google Calendar connected
 *   POST   /api/calendar?do=google-sync             send my meetings and events to Google
 *   PATCH  /api/calendar?do=google                  settings (send meetings too?)
 *   DELETE /api/calendar?do=google                  disconnect
 *
 * Everything works in Bangkok wall time — a date and an HH:MM — because that
 * is what people type and read. Stored stamps carry +07:00 explicitly;
 * Thailand has no daylight saving, so the offset never changes.
 *
 * What other people see of your time is "busy" and nothing else. Titles,
 * places and notes stay with their owner.
 */
import { minutesOf, clockOf, isWeekday, weekdayOf, WEEKDAYS } from './availability.js';
import {
  googleEvents, putEvent, dropEvent, linkStatus, unlink, linkedAmong, isLinked, googleConfigured,
} from './googlecal.js';
import { syncUserTasks } from './googletasks.js';
import { sendToMany } from './push.js';
import { sortRecipients } from './notifyprefs.js';
import {
  actsForOrSelf, canAssistPrincipal, scopeForPrincipal, notifyAssistantsOf, assistantsOf, normalizeScopes,
} from './assistants.js';
import { mailConfigured, sendMail } from './mail.js';
import { siteUrl } from './line.js';
import { randomBytes } from 'node:crypto';

export const APPT_KINDS = ['personal', 'focus', 'booking'];
export const SLOT_SIZES = [15, 20, 30, 45, 60, 90];
const MAX_RANGE_DAYS = 62;

const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const cleanDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null);
const cleanTime = (v) => { const m = minutesOf(v); return m === null ? null : clockOf(m); };
const newId = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export const toStamp = (on, at) => `${on}T${at}:00+07:00`;
export function fromStamp(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  const t = new Date(d.getTime() + 7 * 3600000).toISOString();
  return { on: t.slice(0, 10), at: t.slice(11, 16) };
}
export function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysIn(fromOn, toOn) {
  const out = [];
  for (let d = fromOn; d <= toOn && out.length <= MAX_RANGE_DAYS; d = addDays(d, 1)) out.push(d);
  return out;
}
const isoDay = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return [v.getFullYear(), String(v.getMonth() + 1).padStart(2, '0'), String(v.getDate()).padStart(2, '0')].join('-');
};
/** Bangkok's today, and its clock as minutes. */
export function nowLocal(now = new Date()) {
  const { on, at } = fromStamp(now);
  return { on, minutes: minutesOf(at) };
}

/** A from/to pair read from the query, bounded. */
function readRange(url, fallbackDays = 7) {
  const today = nowLocal().on;
  const fromOn = cleanDate(url.searchParams.get('from')) || today;
  let toOn = cleanDate(url.searchParams.get('to')) || addDays(fromOn, fallbackDays - 1);
  if (toOn < fromOn) toOn = fromOn;
  if (daysIn(fromOn, toOn).length > MAX_RANGE_DAYS) toOn = addDays(fromOn, MAX_RANGE_DAYS - 1);
  return { fromOn, toOn };
}

/* ---- delegation helpers ------------------------------------------------ */

function requestedTarget(url, body = {}, fallback = '') {
  const q = url?.searchParams;
  const raw = (q && (q.get('for') || q.get('target') || q.get('onBehalfOf')))
    || body?.onBehalfOf || body?.for || body?.target || '';
  return clean(raw, 64) || fallback;
}

async function canActSchedule(sql, user, principal) {
  if (!user || !principal) return false;
  if (user.username === principal) return true;
  if (actsForOrSelf(user, principal, 'schedule')) return true;
  if (user.assisting === undefined) {
    const list = await assistantsOf(sql, principal, 'schedule');
    return list.includes(user.username);
  }
  return false;
}

async function canAssistScheduleOnly(sql, user, principal) {
  if (!user || !principal || user.username === principal) return false;
  if (canAssistPrincipal(user, principal, 'schedule')) return true;
  if (user.assisting === undefined) {
    const list = await assistantsOf(sql, principal, 'schedule');
    return list.includes(user.username);
  }
  return false;
}

async function scheduleScopeOf(sql, user, principal) {
  if (!user || !principal || user.username === principal) return null;
  if (user.assisting !== undefined) return scopeForPrincipal(user, principal);
  const rows = await sql`
    SELECT scopes FROM user_assistants
    WHERE principal = ${principal} AND assistant = ${user.username} AND active = TRUE`;
  if (!rows.length) return null;
  return normalizeScopes(rows[0].scopes);
}

/* ---- appointments ------------------------------------------------------ */

function shapeAppt(r, viewer) {
  const s = fromStamp(r.starts_at);
  const e = fromStamp(r.ends_at);
  return {
    id: r.id, kind: r.kind, title: r.title, note: r.note || '', place: r.place || '',
    on: s.on, at: s.at, toOn: e.on, to: e.at,
    owner: r.owner,
    with: r.with_user || null, bookingId: r.booking_id || null,
    guestName: r.guest_name || null, guestEmail: r.guest_email || null,
    mine: r.owner === viewer, createdBy: r.created_by,
    ...(r.booking_host ? { host: r.booking_host } : {}),
  };
}

export async function appointmentsOf(sql, username, fromOn, toOn, { viewer } = {}) {
  // booking_host: the same answer as bookingHostOf, so the page knows which
  // side of a booking this row is and offers the booker only what they may do.
  const rows = await sql`
    SELECT a.*,
           CASE WHEN a.booking_id IS NULL THEN NULL ELSE COALESCE(
             (SELECT br.host FROM booking_requests br
              JOIN appointments p ON p.id = br.appointment_id
              WHERE p.booking_id = a.booking_id
              ORDER BY br.created_at DESC LIMIT 1),
             CASE WHEN a.with_user IS NULL THEN a.owner
                  WHEN a.owner = a.created_by THEN a.with_user
                  ELSE a.owner END) END AS booking_host
    FROM appointments a
    WHERE owner = ${username}
      AND starts_at < ${toStamp(addDays(toOn, 1), '00:00')}::timestamptz
      AND ends_at   > ${toStamp(fromOn, '00:00')}::timestamptz
    ORDER BY starts_at`;
  const viewAs = viewer || username;
  return rows.map((r) => shapeAppt(r, viewAs));
}

/** Reads { on, at, to } and checks it makes sense. */
function readSpan(body) {
  const on = cleanDate(body.on);
  const at = cleanTime(body.at);
  const to = cleanTime(body.to);
  if (!on) return { error: 'DATE_REQUIRED' };
  if (!at || !to) return { error: 'BAD_TIME' };
  if (minutesOf(to) <= minutesOf(at)) return { error: 'ENDS_BEFORE_IT_STARTS' };
  return { on, at, to };
}

async function addAppointment(sql, me, body, json, url) {
  const target = clean(
    body?.onBehalfOf ?? body?.host ?? body?.for ?? body?.target
    ?? url?.searchParams?.get('for') ?? url?.searchParams?.get('target') ?? url?.searchParams?.get('onBehalfOf'),
    64,
  ) || me.username;
  if (!(await canActSchedule(sql, me, target))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  if (target !== me.username) {
    const [targetRow] = await sql`SELECT username FROM users WHERE username = ${target} AND active = true AND suspended = false`;
    if (!targetRow) return json({ error: 'NO_SUCH_USER' }, 404);
  }

  const kind = body.kind === 'focus' ? 'focus' : 'personal';
  const span = readSpan(body);
  if (span.error) return json({ error: span.error }, 400);
  const title = clean(body.title, 200) || (kind === 'focus' ? 'โฟกัส' : 'นัดส่วนตัว');
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM appointments WHERE owner = ${target} AND ends_at > now()`;
  if (n >= 500) return json({ error: 'TOO_MANY_APPOINTMENTS' }, 400);

  const id = newId('ap');
  const note = clean(body.note, 2000);
  const place = clean(body.place, 200);
  const [created] = await sql`
    INSERT INTO appointments (id, owner, kind, title, note, place, starts_at, ends_at, created_by)
    VALUES (${id}, ${target}, ${kind}, ${title}, ${note}, ${place},
            ${toStamp(span.on, span.at)}::timestamptz, ${toStamp(span.on, span.to)}::timestamptz, ${me.username})
    RETURNING *`;
  if (await isLinked(sql, target)) {
    try {
      await putEvent(sql, target, {
        kind: 'appt', id, title, on: span.on, at: span.at, to: span.to, place, note,
      });
    } catch { /* the page still has it */ }
  }
  return json({ ok: true, id, owner: target, appointment: shapeAppt(created, target) }, 201);
}

/**
 * The host of a booking: the person whose office hours were booked.
 *
 * A booking is two rows sharing one booking_id — the host's, and a mirror in
 * the booker's own schedule — and neither row names the host. An approved
 * request does; a direct booking is created by the booker, so the host is
 * the side that is not them; a guest's booking has only the host's row.
 */
async function bookingHostOf(sql, row) {
  if (!row?.booking_id) return null;
  const pair = await sql`SELECT id FROM appointments WHERE booking_id = ${row.booking_id}`;
  const [req] = await sql`
    SELECT host FROM booking_requests
    WHERE appointment_id = ANY(${pair.map((p) => p.id)})
    ORDER BY created_at DESC LIMIT 1`;
  if (req?.host) return req.host;
  if (!row.with_user) return row.owner;
  return row.owner === row.created_by ? row.with_user : row.owner;
}

async function editAppointment(sql, me, body, json, url) {
  const id = clean(body?.id ?? url?.searchParams?.get('id'), 64);
  if (!id) return json({ error: 'ID_REQUIRED' }, 400);
  const [row] = await sql`SELECT * FROM appointments WHERE id = ${id}`;
  if (!row) return json({ error: 'NO_SUCH_APPOINTMENT' }, 404);

  const isAssist = await canAssistScheduleOnly(sql, me, row.owner);
  const allowed = row.owner === me.username
    || isAssist
    || me.access === 'admin'
    || (!row.booking_id && row.created_by === me.username);
  if (!allowed) return json({ error: 'NOT_YOUR_APPOINTMENT' }, 403);

  const curStart = fromStamp(row.starts_at);
  const curEnd = fromStamp(row.ends_at);
  const nextOn = body.on !== undefined ? cleanDate(body.on) : curStart.on;
  const nextAt = body.at !== undefined ? cleanTime(body.at) : curStart.at;
  const nextTo = body.to !== undefined ? cleanTime(body.to) : curEnd.at;
  if (!nextOn) return json({ error: 'DATE_REQUIRED' }, 400);
  if (!nextAt || !nextTo) return json({ error: 'BAD_TIME' }, 400);
  if (minutesOf(nextTo) <= minutesOf(nextAt)) return json({ error: 'ENDS_BEFORE_IT_STARTS' }, 400);

  const nextKind = (!row.booking_id && body.kind !== undefined)
    ? (body.kind === 'focus' ? 'focus' : 'personal')
    : row.kind;
  const nextTitle = body.title !== undefined
    ? (clean(body.title, 200) || (nextKind === 'focus' ? 'โฟกัส' : 'นัดส่วนตัว'))
    : row.title;
  const nextPlace = body.place !== undefined ? clean(body.place, 200) : (row.place || '');
  const nextNote = body.note !== undefined ? clean(body.note, 2000) : (row.note || '');

  /**
   * A booking's time and place are the host's to change.
   *
   * The booker owns the mirror row in their own schedule, but moving it would
   * move the host's appointment too — past their office hours, their approval
   * and any clash check, without telling them. So only the host, their
   * schedule assistant or an admin may change when or where it is (or the
   * note both sides share); the booker may relabel their own copy, or cancel
   * and ask again.
   */
  const timeMoved = nextOn !== curStart.on || nextAt !== curStart.at || nextTo !== curEnd.at;
  // Compared as the form would send them back, so an untouched note with
  // stray spaces or \r\n does not read as a change.
  const same = (a, b, max) => clean(String(a ?? '').replace(/\r\n?/g, '\n'), max)
    === clean(String(b ?? '').replace(/\r\n?/g, '\n'), max);
  const sharedChange = Boolean(row.booking_id)
    && (timeMoved || !same(nextPlace, row.place, 200) || !same(nextNote, row.note, 2000));
  if (sharedChange && me.access !== 'admin') {
    const host = await bookingHostOf(sql, row);
    const hostSide = host === me.username || (await canAssistScheduleOnly(sql, me, host));
    if (!hostSide) return json({ error: 'BOOKING_HOST_ONLY' }, 403);
  }

  const [updated] = await sql`
    UPDATE appointments
    SET kind = ${nextKind},
        title = ${nextTitle},
        note = ${nextNote},
        place = ${nextPlace},
        starts_at = ${toStamp(nextOn, nextAt)}::timestamptz,
        ends_at = ${toStamp(nextOn, nextTo)}::timestamptz
    WHERE id = ${row.id}
    RETURNING *`;

  if (sharedChange) {
    const paired = await sql`
      UPDATE appointments
      SET place = ${nextPlace},
          note = ${nextNote},
          starts_at = ${toStamp(nextOn, nextAt)}::timestamptz,
          ends_at = ${toStamp(nextOn, nextTo)}::timestamptz
      WHERE booking_id = ${row.booking_id} AND id <> ${row.id}
      RETURNING *`;
    for (const p of paired) {
      try {
        if (await isLinked(sql, p.owner)) {
          await putEvent(sql, p.owner, {
            kind: 'appt', id: p.id, title: p.title, on: nextOn, at: nextAt, to: nextTo,
            place: p.place, note: p.note,
          });
        }
      } catch { /* best effort */ }
    }
    // The approved request points at the host's row, which may be the paired one.
    const pairIds = [row.id, ...paired.map((p) => p.id)];
    await sql`
      UPDATE booking_requests
      SET "on" = ${nextOn}, at = ${nextAt}, to_time = ${nextTo}, place = ${nextPlace}
      WHERE appointment_id = ANY(${pairIds}) AND status = 'approved'`;

    // The other side of a booking hears when it moves.
    if (timeMoved) {
      const others = [...new Set([row.owner, ...paired.map((p) => p.owner)])];
      for (const u of others) {
        await tell(sql, u, me, 'booking',
          `เปลี่ยนเวลานัดหมาย · ${nextOn} ${nextAt}–${nextTo}`,
          `${me.display_name || me.username} เลื่อนนัดหมายจาก ${curStart.on} ${curStart.at} เป็น ${nextOn} ${nextAt}–${nextTo}`);
      }
    }
  }

  try {
    if (await isLinked(sql, updated.owner)) {
      await putEvent(sql, updated.owner, {
        kind: 'appt', id: updated.id, title: updated.title, on: nextOn, at: nextAt, to: nextTo,
        place: updated.place, note: updated.note,
      });
    }
  } catch { /* best effort */ }

  return json({ ok: true, appointment: shapeAppt(updated, updated.owner) });
}

async function removeAppointment(sql, me, id, json) {
  const [row] = await sql`SELECT * FROM appointments WHERE id = ${clean(id, 64)}`;
  if (!row) return json({ error: 'NO_SUCH_APPOINTMENT' }, 404);
  const isAssist = await canAssistScheduleOnly(sql, me, row.owner);
  const allowed = row.owner === me.username
    || isAssist
    || row.created_by === me.username
    || me.access === 'admin';
  if (!allowed) return json({ error: 'NOT_YOUR_APPOINTMENT' }, 403);

  // A booking belongs to two people; cancelling it cancels it for both.
  const rows = row.booking_id
    ? await sql`DELETE FROM appointments WHERE booking_id = ${row.booking_id} RETURNING *`
    : await sql`DELETE FROM appointments WHERE id = ${row.id} RETURNING *`;
  for (const r of rows) {
    try { if (await isLinked(sql, r.owner)) await dropEvent(sql, r.owner, 'appt', r.id); } catch { /* best effort */ }
  }
  const removedIds = rows.map((r) => r.id);
  if (removedIds.length) {
    await sql`
      UPDATE booking_requests SET status = 'cancelled', decided_at = COALESCE(decided_at, now())
      WHERE appointment_id = ANY(${removedIds}) AND status = 'approved'`;
  }
  if (row.booking_id) {
    const when = fromStamp(row.starts_at);
    const other = rows.find((r) => r.owner !== row.owner);
    if (other) {
      await tell(sql, other.owner, me, 'booking',
        `ยกเลิกนัดหมาย · ${when.on} ${when.at}`,
        `${me.display_name || me.username} ยกเลิกนัดหมายนี้แล้ว`);
    } else if (row.guest_email && mailConfigured()) {
      try {
        await sendMail({
          to: row.guest_email,
          subject: `ยกเลิกนัดหมาย ${when.on} ${when.at} / Appointment cancelled`,
          text:
            `นัดหมายวันที่ ${when.on} เวลา ${when.at} น. ถูกยกเลิกแล้ว\n\n` +
            `Your appointment on ${when.on} at ${when.at} has been cancelled.\n`,
        });
      } catch { /* best effort */ }
    }
  }
  return json({ ok: true, removed: removedIds });
}

/** One notice in the bell, and out loud if their settings allow. */
async function tell(sql, username, actor, kind, title, body) {
  if (!username || username === actor.username) return;
  const { loud, quiet } = await sortRecipients(sql, [username], { category: 'event' });
  const to = loud.concat(quiet);
  if (!to.length) return;
  const id = newId('n');
  await sql`INSERT INTO notifications (id, username, kind, title, body) VALUES (${id}, ${username}, ${kind}, ${title}, ${body})`;
  if (loud.length) {
    try { await sendToMany(sql, loud, () => ({ id, title, body, level: 'normal', tag: `booking-${id}`, url: '/#/schedule' })); }
    catch { /* the bell still has it */ }
  }
}

async function notifyRecipients(sql, usernames, { actor = '', category = 'desk', kind = 'booking', title, body, url = '/#/schedule', tagPrefix = 'booking' } = {}) {
  const targets = [...new Set((usernames || []).filter((u) => u && u !== actor))];
  if (!targets.length) return;
  const { loud, quiet } = await sortRecipients(sql, targets, { category });
  const to = loud.concat(quiet);
  if (!to.length) return;
  const idFor = {};
  for (const u of to) idFor[u] = newId('n');
  await sql`
    INSERT INTO notifications (id, username, kind, title, body)
    SELECT i, u, ${kind}, ${title}, ${body}
    FROM unnest(${to.map((u) => idFor[u])}::text[], ${to}::text[]) AS t(i, u)`;
  if (loud.length) {
    try {
      await sendToMany(sql, loud, (u) => ({
        id: idFor[u], title, body, level: 'normal', tag: `${tagPrefix}-${idFor[u]}`, url,
      }));
    } catch { /* the bell still has it */ }
  }
}

export async function notifyDeskWithAssistants(sql, host, actor, { title, body, url = '/#/desk', category = 'desk' } = {}) {
  const assistants = await notifyAssistantsOf(sql, host, 'schedule');
  await notifyRecipients(sql, [host, ...assistants], { actor, category, kind: 'booking', title, body, url });
}

export async function ccScheduleAssistants(sql, host, actor, { title, body, url = '/#/schedule', category = 'desk' } = {}) {
  const assistants = (await notifyAssistantsOf(sql, host, 'schedule')).filter((u) => u !== host && u !== actor);
  if (!assistants.length) return;
  await notifyRecipients(sql, assistants, { actor, category, kind: 'booking', title, body, url });
}

/* ---- office hours ------------------------------------------------------ */

export async function officeHoursOf(sql, username) {
  const rows = await sql`SELECT * FROM office_hours WHERE owner = ${username}`;
  return rows
    .map((r) => ({ id: r.id, day: r.weekday, from: r.from_at, to: r.to_at, slot: Number(r.slot_min) || 30,
      place: r.place || '', note: r.note || '' }))
    .sort((a, b) => WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day) || a.from.localeCompare(b.from));
}

export function readOfficeWindow(raw = {}) {
  const day = clean(raw.day, 3).toLowerCase();
  if (!isWeekday(day)) return { error: 'BAD_DAY' };
  const from = cleanTime(raw.from);
  const to = cleanTime(raw.to);
  if (!from || !to) return { error: 'BAD_TIME' };
  if (minutesOf(to) <= minutesOf(from)) return { error: 'ENDS_BEFORE_IT_STARTS' };
  const slot = SLOT_SIZES.includes(Number(raw.slot)) ? Number(raw.slot) : 30;
  if (minutesOf(to) - minutesOf(from) < slot) return { error: 'WINDOW_TOO_SHORT' };
  return { window: { day, from, to, slot, place: clean(raw.place, 200), note: clean(raw.note, 300) } };
}

async function setOfficeHours(sql, me, body, json, url) {
  const target = requestedTarget(url, body, me.username);
  if (!(await canActSchedule(sql, me, target))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  if (target !== me.username) {
    const [targetRow] = await sql`SELECT username FROM users WHERE username = ${target} AND active = true AND suspended = false`;
    if (!targetRow) return json({ error: 'NO_SUCH_USER' }, 404);
  }

  const hasApprovalField = body.officeApproval !== undefined || body.office_approval !== undefined;
  const shouldUpdateWindows = body.windows !== undefined || !hasApprovalField;

  if (shouldUpdateWindows) {
    const list = Array.isArray(body.windows) ? body.windows : [];
    if (list.length > 30) return json({ error: 'TOO_MANY_WINDOWS' }, 400);
    const wanted = [];
    for (const raw of list) {
      const got = readOfficeWindow(raw);
      if (got.error) return json({ error: got.error, at: raw }, 400);
      wanted.push(got.window);
    }
    await sql`DELETE FROM office_hours WHERE owner = ${target}`;
    for (const w of wanted) {
      await sql`
        INSERT INTO office_hours (id, owner, weekday, from_at, to_at, slot_min, place, note)
        VALUES (${newId('oh')}, ${target}, ${w.day}, ${w.from}, ${w.to}, ${w.slot}, ${w.place}, ${w.note})`;
    }
  }

  if (hasApprovalField) {
    const approval = Boolean(body.officeApproval ?? body.office_approval);
    await sql`UPDATE users SET office_approval = ${approval}, updated_at = now() WHERE username = ${target}`;
  }

  const [userRow] = await sql`SELECT office_approval FROM users WHERE username = ${target}`;
  return json({
    ok: true,
    username: target,
    windows: await officeHoursOf(sql, target),
    officeApproval: Boolean(userRow?.office_approval),
  });
}

/** Office-hour windows laid onto actual dates. */
export function expandOffice(windows, fromOn, toOn) {
  const out = [];
  for (const on of daysIn(fromOn, toOn)) {
    const wd = weekdayOf(on);
    for (const w of windows) if (w.day === wd) out.push({ on, at: w.from, to: w.to, slot: w.slot, place: w.place, note: w.note });
  }
  return out;
}

/* ---- busy -------------------------------------------------------------- */

/**
 * When each of these people is taken, as minutes on each date:
 *   { username: [{ on, from, to, kind }] }
 *
 * Meetings they have not declined, timed events they are on, their own
 * appointments and bookings, days they marked themselves away, and — for
 * anybody who connected Google — their Google events. Deadlines are not
 * busy: a task due at 14:00 does not stop somebody meeting at 14:00.
 */
export async function busyOf(sql, usernames, fromOn, toOn, { google = true } = {}) {
  const out = {};
  for (const u of usernames) out[u] = [];
  if (!usernames.length) return out;
  const push = (u, on, from, to, kind) => {
    if (!out[u] || from === null || to === null || to <= from) return;
    if (on < fromOn || on > toOn) return;
    out[u].push({ on, from, to, kind });
  };

  const meetings = await sql`
    SELECT m.meets_on, m.meets_at, m.ends_at, p.username
    FROM meetings m JOIN meeting_people p ON p.meeting_id = m.id
    WHERE p.username = ANY(${usernames}) AND p.reply <> 'declined' AND m.status = 'planned'
      AND m.meets_at IS NOT NULL AND m.meets_on BETWEEN ${fromOn}::date AND ${toOn}::date`;
  for (const m of meetings) {
    const from = minutesOf(m.meets_at);
    const to = minutesOf(m.ends_at) ?? (from === null ? null : Math.min(1440, from + 60));
    push(m.username, isoDay(m.meets_on), from, to, 'meeting');
  }

  const events = await sql`
    SELECT e.starts_on, e.ends_on, e.starts_at, e.ends_at, p.username
    FROM events e JOIN event_people p ON p.event_id = e.id
    WHERE p.username = ANY(${usernames}) AND e.all_day = false AND e.starts_at IS NOT NULL
      AND e.starts_on <= ${toOn}::date AND COALESCE(e.ends_on, e.starts_on) >= ${fromOn}::date`;
  for (const e of events) {
    const a = isoDay(e.starts_on);
    const b = isoDay(e.ends_on) || a;
    const from = minutesOf(e.starts_at);
    const to = minutesOf(e.ends_at) ?? (from === null ? null : Math.min(1440, from + 60));
    if (a === b) { push(e.username, a, from, to, 'event'); continue; }
    for (const on of daysIn(a, b)) push(e.username, on, on === a ? from : 0, on === b ? (to ?? 1440) : 1440, 'event');
  }

  const appts = await sql`
    SELECT owner, kind, starts_at, ends_at FROM appointments
    WHERE owner = ANY(${usernames})
      AND starts_at < ${toStamp(addDays(toOn, 1), '00:00')}::timestamptz
      AND ends_at   > ${toStamp(fromOn, '00:00')}::timestamptz`;
  for (const r of appts) {
    const s = fromStamp(r.starts_at);
    const e = fromStamp(r.ends_at);
    if (s.on === e.on) push(r.owner, s.on, minutesOf(s.at), minutesOf(e.at), r.kind === 'booking' ? 'booking' : 'appt');
    else for (const on of daysIn(s.on, e.on)) push(r.owner, on, on === s.on ? minutesOf(s.at) : 0, on === e.on ? minutesOf(e.at) : 1440, 'appt');
  }

  const blocks = await sql`
    SELECT username, from_on, to_on, from_at, to_at FROM user_blocks
    WHERE username = ANY(${usernames}) AND from_on <= ${toOn}::date AND to_on >= ${fromOn}::date`;
  for (const b of blocks) {
    const a = isoDay(b.from_on);
    const z = isoDay(b.to_on);
    for (const on of daysIn(a, z)) {
      push(b.username, on, b.from_at && on === a ? minutesOf(b.from_at) : 0,
        b.to_at && on === z ? minutesOf(b.to_at) : 1440, 'away');
    }
  }

  if (google) {
    for (const u of await linkedAmong(sql, usernames)) {
      try {
        const got = await googleEvents(sql, u, fromOn, toOn, { titles: false });
        for (const ev of got.events) {
          if (!ev.at) continue; // all-day Google events read as notes, not busy
          if (ev.on === ev.toOn || !ev.toOn) push(u, ev.on, minutesOf(ev.at), minutesOf(ev.to) || 1440, 'google');
          else for (const on of daysIn(ev.on, ev.toOn)) push(u, on, on === ev.on ? minutesOf(ev.at) : 0, on === ev.toOn ? minutesOf(ev.to) : 1440, 'google');
        }
      } catch { /* their calendar being unreachable is not a reason to fail */ }
    }
  }
  for (const u of usernames) out[u].sort((x, y) => (x.on < y.on ? -1 : x.on > y.on ? 1 : x.from - y.from));
  return out;
}

const clashes = (list, on, from, to) => list.some((b) => b.on === on && b.from < to && from < b.to);

/* ---- booking office hours & approval gate ------------------------------ */

function shapeBookingRequest(r, names) {
  return {
    id: r.id,
    host: r.host,
    hostName: names?.get(r.host) || r.host,
    requester: r.requester || '',
    requesterName: r.requester ? (names?.get(r.requester) || r.requester) : (r.guest_name || ''),
    guestName: r.guest_name || '',
    guestEmail: r.guest_email || '',
    guestNote: r.guest_note || '',
    note: r.guest_note || '',
    on: r.on,
    at: r.at,
    to: r.to_time,
    toTime: r.to_time,
    title: r.title,
    place: r.place || '',
    status: r.status,
    decidedBy: r.decided_by || '',
    decidedByName: r.decided_by ? (names?.get(r.decided_by) || r.decided_by) : '',
    decidedAt: r.decided_at || null,
    decisionNote: r.decision_note || '',
    appointmentId: r.appointment_id || '',
    createdAt: r.created_at,
  };
}

async function formatBookingRequests(sql, rows) {
  const namesToLoad = [...new Set(rows.flatMap((r) => [r.host, r.requester, r.decided_by]).filter(Boolean))];
  const names = new Map();
  if (namesToLoad.length) {
    const users = await sql`SELECT username, display_name, nickname FROM users WHERE username = ANY(${namesToLoad})`;
    for (const u of users) names.set(u.username, u.display_name || u.nickname || u.username);
  }
  return rows.map((r) => shapeBookingRequest(r, names));
}

/**
 * Every slot inside somebody's office hours, free or not.
 *
 * A slot the host already has something in used to be left out of the list
 * altogether, which made it look as though they had simply closed that hour.
 * Being busy is now something the person booking is TOLD, not something they
 * are stopped by: they can see it is taken and ask anyway, which is how
 * asking a colleague for ten minutes actually works. What they are never
 * told is WHAT the host is doing — only that something is there.
 */
export async function freeSlots(sql, host, fromOn, toOn, now = new Date()) {
  const windows = await officeHoursOf(sql, host);
  if (!windows.length) return [];
  const busy = (await busyOf(sql, [host], fromOn, toOn))[host];
  const here = nowLocal(now);
  const out = [];
  for (const w of expandOffice(windows, fromOn, toOn)) {
    const a = minutesOf(w.at);
    const z = minutesOf(w.to);
    for (let m = a; m + w.slot <= z; m += w.slot) {
      // Nothing that starts within the next half hour: nobody can get there.
      if (w.on < here.on || (w.on === here.on && m < here.minutes + 30)) continue;
      const over = busy.filter((bz) => bz.on === w.on && bz.from < m + w.slot && m < bz.to);
      out.push({
        on: w.on, at: clockOf(m), to: clockOf(m + w.slot), place: w.place,
        taken: over.length > 0,
        // 'booking' means somebody already has this slot, which is a
        // different thing from the host being busy elsewhere.
        reason: over.some((bz) => bz.kind === 'booking') ? 'booking' : (over.length ? 'busy' : null),
      });
    }
  }
  return out;
}

async function book(sql, me, body, json) {
  const host = clean(body.host, 64);
  if (!host) return json({ error: 'HOST_REQUIRED' }, 400);
  if (host === me.username) return json({ error: 'CANNOT_BOOK_YOURSELF' }, 400);
  const on = cleanDate(body.on);
  const at = cleanTime(body.at);
  if (!on || !at) return json({ error: 'BAD_TIME' }, 400);
  const [hostRow] = await sql`
    SELECT username, display_name, office_approval
    FROM users WHERE username = ${host} AND active = true AND suspended = false`;
  if (!hostRow) return json({ error: 'NO_SUCH_USER' }, 404);

  const slot = (await freeSlots(sql, host, on, on)).find((s) => s.at === at);
  // Outside their office hours, or already past, is still a no: the host said
  // when they are open, and nothing here invents an hour they did not offer.
  if (!slot) return json({ error: 'NOT_OFFERED' }, 409);
  /**
   * Busy is a warning, not a wall.
   *
   * The page shows that the host already has something then; `anyway` is the
   * person saying they know and want to ask regardless. Without it the answer
   * says what is in the way so the page can offer the choice.
   */
  if (slot.taken && !body.anyway) {
    return json({ error: 'SLOT_TAKEN', reason: slot.reason, slot: { on, at: slot.at, to: slot.to } }, 409);
  }

  const note = clean(body.note, 1000);
  const guestName = me.display_name || me.username;
  const hostName = hostRow.display_name || host;
  const isHostOrAssistant = host === me.username || (await canAssistScheduleOnly(sql, me, host));
  const needsApproval = Boolean(hostRow.office_approval) && !isHostOrAssistant;

  if (needsApproval) {
    const id = newId('br');
    const cancelToken = newOfficeToken();
    const title = clean(body.title, 200) || ('นัดหมาย · ' + guestName);
    const place = clean(body.place, 200) || slot.place || '';
    const [reqRow] = await sql`
      INSERT INTO booking_requests
        (id, host, requester, guest_name, guest_email, guest_note, "on", at, to_time, title, place, status, cancel_token)
      VALUES
        (${id}, ${host}, ${me.username}, '', '', ${note}, ${on}, ${slot.at}, ${slot.to}, ${title}, ${place}, 'pending', ${cancelToken})
      RETURNING *`;

    await notifyDeskWithAssistants(sql, host, me.username, {
      title: `คำขอนัดหมายใหม่ · ${on} ${slot.at}–${slot.to}`,
      body: `${guestName} ขอจองเวลา Office hour ของคุณ${note ? ' — ' + note : ''}`
        + (slot.taken ? ' · ช่วงนี้คุณมีนัดอื่นอยู่แล้ว' : ''),
      url: '/#/desk',
      category: 'desk',
    });

    const [formatted] = await formatBookingRequests(sql, [reqRow]);
    return json({
      ok: true,
      pending: true,
      status: 'pending',
      request: formatted,
      cancelToken,
      slot: { on, at: slot.at, to: slot.to, place },
    }, 201);
  }

  const bookingId = newId('bk');
  const hostId = newId('ap');
  const guestId = newId('ap');
  await sql`
    INSERT INTO appointments (id, owner, kind, title, note, place, starts_at, ends_at, with_user, booking_id, created_by)
    VALUES (${hostId}, ${host}, 'booking', ${'นัดหมาย · ' + guestName}, ${note}, ${slot.place},
            ${toStamp(on, slot.at)}::timestamptz, ${toStamp(on, slot.to)}::timestamptz, ${me.username}, ${bookingId}, ${me.username}),
           (${guestId}, ${me.username}, 'booking', ${'นัดหมาย · ' + hostName}, ${note}, ${slot.place},
            ${toStamp(on, slot.at)}::timestamptz, ${toStamp(on, slot.to)}::timestamptz, ${host}, ${bookingId}, ${me.username})`;

  /**
   * Two people pressing the same free slot in the same second.
   *
   * Only undone when the slot was free when they pressed: somebody who was
   * shown "ไม่ว่าง" and asked anyway meant it, and pulling their booking out
   * from under them because the clash they accepted is still there would be
   * absurd.
   */
  if (!slot.taken) {
    const [{ n }] = await sql`
      SELECT count(DISTINCT booking_id)::int AS n FROM appointments
      WHERE owner = ${host} AND kind = 'booking'
        AND starts_at < ${toStamp(on, slot.to)}::timestamptz AND ends_at > ${toStamp(on, slot.at)}::timestamptz`;
    if (n > 1) {
      await sql`DELETE FROM appointments WHERE booking_id = ${bookingId}`;
      return json({ error: 'SLOT_TAKEN', reason: 'booking' }, 409);
    }
  }

  const noticeTitle = `นัดหมายใหม่ · ${on} ${slot.at}–${slot.to}`;
  const noticeBody = `${guestName} จองเวลา Office hour ของคุณ${note ? ' — ' + note : ''}` +
    // The host is the one who can see what the clash actually is, so they
    // are the one told there is one.
    (slot.taken ? ' · ช่วงนี้คุณมีนัดอื่นอยู่แล้ว' : '');
  await tell(sql, host, me, 'booking', noticeTitle, noticeBody);
  await ccScheduleAssistants(sql, host, me.username, { title: noticeTitle, body: noticeBody, url: '/#/schedule' });

  for (const [owner, id, title] of [[host, hostId, 'นัดหมาย · ' + guestName], [me.username, guestId, 'นัดหมาย · ' + hostName]]) {
    try {
      if (await isLinked(sql, owner)) await putEvent(sql, owner, { kind: 'appt', id, title, on, at: slot.at, to: slot.to, place: slot.place, note });
    } catch { /* best effort */ }
  }
  return json({ ok: true, bookingId, overBusy: Boolean(slot.taken),
    slot: { on, at: slot.at, to: slot.to, place: slot.place } }, 201);
}

async function listBookingRequests(sql, me, url, json) {
  const mine = ['1', 'true'].includes(String(url.searchParams.get('mine') || '').toLowerCase());
  const statusFilter = clean(url.searchParams.get('status'), 24).toLowerCase();
  const allowedStatuses = ['pending', 'approved', 'declined', 'cancelled'];
  const status = allowedStatuses.includes(statusFilter) ? statusFilter : null;

  if (mine) {
    const rows = status
      ? await sql`
          SELECT * FROM booking_requests
          WHERE requester = ${me.username} AND status = ${status}
          ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, "on" ASC, at ASC, created_at DESC`
      : await sql`
          SELECT * FROM booking_requests
          WHERE requester = ${me.username}
          ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, "on" ASC, at ASC, created_at DESC`;
    return json({ ok: true, mine: true, requests: await formatBookingRequests(sql, rows) });
  }

  const host = clean(
    url.searchParams.get('for') || url.searchParams.get('target')
    || url.searchParams.get('onBehalfOf') || url.searchParams.get('host'),
    64,
  ) || me.username;
  if (!(await canActSchedule(sql, me, host))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);

  const rows = status
    ? await sql`
        SELECT * FROM booking_requests
        WHERE host = ${host} AND status = ${status}
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, "on" ASC, at ASC, created_at DESC`
    : await sql`
        SELECT * FROM booking_requests
        WHERE host = ${host}
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, "on" ASC, at ASC, created_at DESC`;
  return json({ ok: true, host, requests: await formatBookingRequests(sql, rows) });
}

async function decideBookingRequest(sql, me, body, json, url) {
  const id = clean(body?.id ?? url?.searchParams?.get('id'), 64);
  if (!id) return json({ error: 'ID_REQUIRED' }, 400);
  const action = clean(body?.action, 24).toLowerCase();
  if (!['approve', 'decline', 'reschedule'].includes(action)) return json({ error: 'BAD_ACTION' }, 400);

  const [req] = await sql`SELECT * FROM booking_requests WHERE id = ${id}`;
  if (!req) return json({ error: 'NO_SUCH_BOOKING_REQUEST' }, 404);
  if (!(await canActSchedule(sql, me, req.host))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  if (req.status !== 'pending') return json({ error: 'ALREADY_DECIDED', status: req.status }, 409);

  const [hostRow] = await sql`SELECT username, display_name, nickname FROM users WHERE username = ${req.host}`;
  const hostName = hostRow?.display_name || hostRow?.nickname || req.host;
  const note = clean(body?.note ?? body?.decisionNote, 1000);

  if (action === 'decline') {
    const [updated] = await sql`
      UPDATE booking_requests
      SET status = 'declined',
          decided_by = ${me.username},
          decided_at = now(),
          decision_note = ${note}
      WHERE id = ${req.id} AND status = 'pending'
      RETURNING *`;
    if (!updated) return json({ error: 'ALREADY_DECIDED' }, 409);

    const when = `${req.on} ${req.at}–${req.to_time}`;
    if (req.requester) {
      await notifyRecipients(sql, [req.requester], {
        actor: me.username,
        category: 'desk',
        kind: 'booking',
        title: `คำขอนัดหมายไม่ได้รับการอนุมัติ · ${when}`,
        body: `${hostName} ไม่สามารถรับนัดหมายช่วงเวลานี้ได้${note ? ' — ' + note : ''}`,
        url: '/#/schedule',
      });
    } else if (req.guest_email && mailConfigured()) {
      try {
        await sendMail({
          to: req.guest_email,
          subject: `แจ้งผลคำขอนัดหมาย ${when} / Booking request declined`,
          text:
            `คำขอนัดหมายกับ ${hostName} วันที่ ${when} น. ไม่ได้รับการอนุมัติ\n` +
            (note ? `หมายเหตุ: ${note}\n` : '') +
            `\nYour booking request with ${hostName} (${when}) was declined.\n` +
            (note ? `Note: ${note}\n` : ''),
        });
      } catch { /* best effort */ }
    }

    const [formatted] = await formatBookingRequests(sql, [updated]);
    return json({ ok: true, request: formatted });
  }

  // approve or reschedule
  const nextOn = body?.on !== undefined ? cleanDate(body.on) : req.on;
  const nextAt = body?.at !== undefined ? cleanTime(body.at) : req.at;
  let nextTo;
  if (body?.to !== undefined || body?.toTime !== undefined) {
    nextTo = cleanTime(body.to ?? body.toTime);
  } else if (body?.at !== undefined && req.at && req.to_time) {
    const dur = Math.max(15, (minutesOf(req.to_time) ?? 0) - (minutesOf(req.at) ?? 0));
    const endMin = (minutesOf(nextAt) ?? 0) + dur;
    nextTo = endMin > 0 && endMin < 1440 ? clockOf(endMin) : null;
  } else {
    nextTo = req.to_time;
  }
  if (!nextOn) return json({ error: 'DATE_REQUIRED' }, 400);
  if (!nextAt || !nextTo) return json({ error: 'BAD_TIME' }, 400);
  if (minutesOf(nextTo) <= minutesOf(nextAt)) return json({ error: 'ENDS_BEFORE_IT_STARTS' }, 400);

  const nextPlace = body?.place !== undefined ? clean(body.place, 200) : (req.place || '');

  // Verify no clash with existing appointments on host.
  const clashes = await sql`
    SELECT id, kind FROM appointments
    WHERE owner = ${req.host}
      AND starts_at < ${toStamp(nextOn, nextTo)}::timestamptz
      AND ends_at   > ${toStamp(nextOn, nextAt)}::timestamptz
    LIMIT 1`;
  if (clashes.length && body?.anyway !== true) {
    return json({ error: 'SLOT_TAKEN', reason: clashes[0].kind === 'booking' ? 'booking' : 'busy' }, 409);
  }

  const bookingId = newId('bk');
  const hostApptId = newId('ap');

  if (req.requester) {
    const [reqUser] = await sql`SELECT username, display_name FROM users WHERE username = ${req.requester}`;
    const guestDisplay = reqUser?.display_name || req.requester;
    const hostTitle = clean(body?.title, 200) || req.title || ('นัดหมาย · ' + guestDisplay);
    const guestApptId = newId('ap');
    await sql`
      INSERT INTO appointments (id, owner, kind, title, note, place, starts_at, ends_at, with_user, booking_id, created_by)
      VALUES (${hostApptId}, ${req.host}, 'booking', ${hostTitle}, ${req.guest_note || ''}, ${nextPlace},
              ${toStamp(nextOn, nextAt)}::timestamptz, ${toStamp(nextOn, nextTo)}::timestamptz, ${req.requester}, ${bookingId}, ${me.username}),
             (${guestApptId}, ${req.requester}, 'booking', ${'นัดหมาย · ' + hostName}, ${req.guest_note || ''}, ${nextPlace},
              ${toStamp(nextOn, nextAt)}::timestamptz, ${toStamp(nextOn, nextTo)}::timestamptz, ${req.host}, ${bookingId}, ${me.username})`;

    const [updated] = await sql`
      UPDATE booking_requests
      SET status = 'approved',
          "on" = ${nextOn},
          at = ${nextAt},
          to_time = ${nextTo},
          place = ${nextPlace},
          decided_by = ${me.username},
          decided_at = now(),
          decision_note = ${note},
          appointment_id = ${hostApptId}
      WHERE id = ${req.id} AND status = 'pending'
      RETURNING *`;
    if (!updated) {
      await sql`DELETE FROM appointments WHERE booking_id = ${bookingId}`;
      return json({ error: 'ALREADY_DECIDED' }, 409);
    }

    for (const [owner, apptId, title] of [[req.host, hostApptId, hostTitle], [req.requester, guestApptId, 'นัดหมาย · ' + hostName]]) {
      try {
        if (await isLinked(sql, owner)) {
          await putEvent(sql, owner, {
            kind: 'appt', id: apptId, title, on: nextOn, at: nextAt, to: nextTo,
            place: nextPlace, note: req.guest_note || '',
          });
        }
      } catch { /* best effort */ }
    }

    const when = `${nextOn} ${nextAt}–${nextTo}`;
    const isRescheduled = action === 'reschedule' || nextOn !== req.on || nextAt !== req.at || nextTo !== req.to_time;
    await notifyRecipients(sql, [req.requester], {
      actor: me.username,
      category: 'desk',
      kind: 'booking',
      title: isRescheduled ? `อนุมัติและปรับเวลานัดหมาย · ${when}` : `อนุมัตินัดหมาย · ${when}`,
      body: `${hostName} ยืนยันนัดหมายของคุณแล้ว${nextPlace ? ' · ' + nextPlace : ''}${note ? ' — ' + note : ''}`,
      url: '/#/schedule',
    });

    const [formatted] = await formatBookingRequests(sql, [updated]);
    return json({ ok: true, request: formatted, appointmentId: hostApptId });
  }

  // External guest booking
  const hostTitle = clean(body?.title, 200) || req.title || ('นัดหมาย · ' + (req.guest_name || 'ผู้จอง'));
  await sql`
    INSERT INTO appointments
      (id, owner, kind, title, note, place, starts_at, ends_at, booking_id, created_by,
       guest_name, guest_email, guest_token)
    VALUES (${hostApptId}, ${req.host}, 'booking', ${hostTitle}, ${req.guest_note || ''}, ${nextPlace},
            ${toStamp(nextOn, nextAt)}::timestamptz, ${toStamp(nextOn, nextTo)}::timestamptz,
            ${bookingId}, ${me.username}, ${req.guest_name || ''}, ${req.guest_email || ''}, ${req.cancel_token || null})`;

  const [updated] = await sql`
    UPDATE booking_requests
    SET status = 'approved',
        "on" = ${nextOn},
        at = ${nextAt},
        to_time = ${nextTo},
        place = ${nextPlace},
        decided_by = ${me.username},
        decided_at = now(),
        decision_note = ${note},
        appointment_id = ${hostApptId}
    WHERE id = ${req.id} AND status = 'pending'
    RETURNING *`;
  if (!updated) {
    await sql`DELETE FROM appointments WHERE booking_id = ${bookingId}`;
    return json({ error: 'ALREADY_DECIDED' }, 409);
  }

  try {
    if (await isLinked(sql, req.host)) {
      await putEvent(sql, req.host, {
        kind: 'appt', id: hostApptId, title: hostTitle, on: nextOn, at: nextAt, to: nextTo,
        place: nextPlace, note: req.guest_note || '',
      });
    }
  } catch { /* best effort */ }

  if (req.guest_email && mailConfigured()) {
    const site = siteUrl() || url?.origin || '';
    const cancelUrl = (site && req.cancel_token) ? `${site}/#/unbook/${req.cancel_token}` : '';
    const when = `${nextOn} ${nextAt}–${nextTo}`;
    const isRescheduled = action === 'reschedule' || nextOn !== req.on || nextAt !== req.at || nextTo !== req.to_time;
    try {
      await sendMail({
        to: req.guest_email,
        subject: isRescheduled
          ? `ยืนยันนัดหมาย (ปรับเวลา) ${when} / Appointment confirmed (rescheduled)`
          : `ยืนยันนัดหมาย ${when} / Appointment confirmed`,
        text:
          `นัดหมายกับ ${hostName} ได้รับการยืนยันเรียบร้อยแล้ว\n` +
          `วันเวลา: ${when} น.\n` +
          (nextPlace ? `สถานที่: ${nextPlace}\n` : '') +
          (note ? `หมายเหตุ: ${note}\n` : '') +
          (cancelUrl ? `\nถ้าต้องการยกเลิก เปิดลิงก์นี้: ${cancelUrl}\n` : '') +
          `\nYour appointment with ${hostName} is confirmed.\n${when}\n` +
          (nextPlace ? `Location: ${nextPlace}\n` : '') +
          (note ? `Note: ${note}\n` : '') +
          (cancelUrl ? `To cancel, open: ${cancelUrl}\n` : ''),
      });
    } catch { /* best effort */ }
  }

  const [formatted] = await formatBookingRequests(sql, [updated]);
  return json({ ok: true, request: formatted, appointmentId: hostApptId });
}

/* ---- finding a time ---------------------------------------------------- */

/**
 * Times when everybody asked is free, Outlook's scheduling assistant style.
 *
 * Walks the days in steps, skipping anything that would start in the past,
 * and returns the slots where nobody is busy — or, when there are none, the
 * ones where the fewest are. Stated weekly availability counts: a slot
 * outside someone's stated hours is "outside hours" rather than free.
 * Alongside, each person's busy blocks for the range, as bars to draw.
 */
export async function findTimes(sql, me, body, now = new Date()) {
  const target = clean(body?.for || body?.target || body?.onBehalfOf, 64) || me.username;
  if (target !== me.username && !(await canActSchedule(sql, me, target))) {
    return { error: 'FORBIDDEN_ACT_AS', people: [], slots: [], busy: {}, google: [] };
  }
  const extra = (Array.isArray(body?.people) ? body.people : [])
    .map((p) => clean(p, 64)).filter(Boolean);
  // Check the target principal as host without forcing a delegated secretary into clashes
  // unless they were explicitly included in body.people.
  const people = [...new Set([target, ...extra])].slice(0, 40);
  const fromOn = cleanDate(body?.fromOn) || nowLocal(now).on;
  let toOn = cleanDate(body?.toOn) || addDays(fromOn, 6);
  if (toOn < fromOn) toOn = fromOn;
  if (daysIn(fromOn, toOn).length > 21) toOn = addDays(fromOn, 20);
  const duration = Math.max(15, Math.min(480, Math.round(Number(body?.duration) || 60)));
  const dayFrom = minutesOf(body?.dayFrom) ?? 8 * 60;
  const dayTo = minutesOf(body?.dayTo) ?? 20 * 60;
  const step = [15, 30, 60].includes(Number(body?.step)) ? Number(body.step) : 30;
  const skipWeekends = body?.weekends !== true;

  const busy = await busyOf(sql, people, fromOn, toOn);
  const windows = await sql`SELECT username, weekday, from_at, to_at FROM user_availability WHERE username = ANY(${people})`;
  const hours = {};
  for (const w of windows) (hours[w.username] ||= []).push({ day: w.weekday, from: minutesOf(w.from_at), to: minutesOf(w.to_at) });

  const here = nowLocal(now);
  const slots = [];
  for (const on of daysIn(fromOn, toOn)) {
    const wd = weekdayOf(on);
    if (skipWeekends && (wd === 'sat' || wd === 'sun')) continue;
    for (let m = dayFrom; m + duration <= dayTo; m += step) {
      if (on < here.on || (on === here.on && m < here.minutes + 15)) continue;
      const taken = [];
      const outside = [];
      for (const u of people) {
        if (clashes(busy[u], on, m, m + duration)) { taken.push(u); continue; }
        const mine = hours[u];
        if (mine && mine.length && !mine.some((w) => w.day === wd && w.from <= m && m + duration <= w.to)) outside.push(u);
      }
      slots.push({ on, at: clockOf(m), to: clockOf(m + duration), busy: taken, outside });
    }
  }
  const score = (s) => s.busy.length * 10 + s.outside.length;
  const free = slots.filter((s) => !s.busy.length && !s.outside.length);
  /**
   * The busy ones stay on the list.
   *
   * Hiding them answered a question nobody asked — "when is everyone free" —
   * when the real one is "when shall we meet, and who will I be pulling away
   * from something". A committee meets when it has to; the person calling it
   * can see who is not free and go ahead. Six a day of each kind keeps a
   * week's answer a week's answer rather than Monday morning. Eight of each
   * a day covers a working day at half-hour steps, so in practice a day is
   * shown whole and the cap only bites on a long range.
   */
  const perDay = {};
  const take = (list, cap) => list.filter((x) => {
    const key = x.on + (x.busy.length || x.outside.length ? '!' : '');
    perDay[key] = (perDay[key] || 0) + 1;
    return perDay[key] <= cap;
  });
  const busyOnes = slots
    .filter((s) => s.busy.length || s.outside.length)
    .sort((a, b) => score(a) - score(b) || (a.on < b.on ? -1 : a.on > b.on ? 1 : a.at.localeCompare(b.at)));
  const best = take(free, 8).concat(take(busyOnes, 8))
    .sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.at.localeCompare(b.at)))
    .slice(0, 80);
  return {
    host: target,
    people, fromOn, toOn, duration,
    allFree: free.length > 0,
    slots: best,
    busy,
    google: await linkedAmong(sql, people),
  };
}

/* ---- the endpoint ------------------------------------------------------ */

export async function handleSchedule(sql, me, request, url, json) {
  const action = url.searchParams.get('do');
  const method = request.method;
  const body = method === 'GET' || method === 'DELETE' ? {} : await request.json().catch(() => ({}));

  if (action === 'schedule' && method === 'GET') {
    const target = requestedTarget(url, {}, me.username);
    if (!(await canActSchedule(sql, me, target))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    const isActingFor = target !== me.username;
    const scope = isActingFor ? await scheduleScopeOf(sql, me, target) : null;
    const seeGoogleTitles = !isActingFor || Boolean(scope?.seeGoogleTitles);

    const { fromOn, toOn } = readRange(url, 7);
    const status = await linkStatus(sql, target);
    let google = [];
    let googleOk = null;
    if (status.linked && googleConfigured()) {
      const got = await googleEvents(sql, target, fromOn, toOn, { titles: seeGoogleTitles });
      googleOk = got.ok;
      google = (isActingFor && !seeGoogleTitles)
        ? (got.events || []).map((ev) => ({
            on: ev.on,
            at: ev.at,
            toOn: ev.toOn,
            to: ev.to,
            title: 'ไม่ว่าง (Google Calendar)',
          }))
        : got.events;
    }
    const office = await officeHoursOf(sql, target);
    const [publicRow] = await sql`SELECT office_public, office_token, office_approval FROM users WHERE username = ${target}`;
    return json({
      principal: target,
      fromOn, toOn,
      appointments: await appointmentsOf(sql, target, fromOn, toOn),
      officeHours: office,
      officeDays: expandOffice(office, fromOn, toOn),
      officePublic: Boolean(publicRow?.office_public),
      officeToken: publicRow?.office_public ? (publicRow.office_token || null) : null,
      officeApproval: Boolean(publicRow?.office_approval),
      google, googleOk, googleStatus: status,
    });
  }

  if (action === 'appt' && method === 'POST') return addAppointment(sql, me, body, json, url);
  if (action === 'appt' && method === 'PATCH') return editAppointment(sql, me, body, json, url);
  if (action === 'appt' && method === 'DELETE') {
    let delId = url.searchParams.get('id');
    if (!delId) {
      const delBody = await request.json().catch(() => ({}));
      delId = delBody?.id;
    }
    return removeAppointment(sql, me, delId, json);
  }

  if ((action === 'office' || action === 'office-hours') && method === 'GET') {
    const forTarget = clean(
      url.searchParams.get('for') || url.searchParams.get('target') || url.searchParams.get('onBehalfOf'),
      64,
    );
    if (forTarget) {
      if (!(await canActSchedule(sql, me, forTarget))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
      const windows = await officeHoursOf(sql, forTarget);
      const [row] = await sql`SELECT office_public, office_token, office_approval FROM users WHERE username = ${forTarget}`;
      return json({
        username: forTarget, windows,
        public: Boolean(row?.office_public),
        token: row?.office_public ? (row.office_token || null) : null,
        officeApproval: Boolean(row?.office_approval),
      });
    }

    const who = clean(url.searchParams.get('user'), 64) || me.username;
    const windows = await officeHoursOf(sql, who);
    if (who !== me.username) {
      const [row] = await sql`SELECT office_approval FROM users WHERE username = ${who}`;
      return json({ username: who, windows, officeApproval: Boolean(row?.office_approval) });
    }
    // My own: also whether the public page is on, and its address.
    const [row] = await sql`SELECT office_public, office_token, office_approval FROM users WHERE username = ${me.username}`;
    return json({
      username: who, windows,
      public: Boolean(row?.office_public),
      token: row?.office_public ? (row.office_token || null) : null,
      officeApproval: Boolean(row?.office_approval),
    });
  }
  if ((action === 'office' || action === 'office-hours') && (method === 'PUT' || method === 'POST')) {
    return setOfficeHours(sql, me, body, json, url);
  }
  if (action === 'office-public' && method === 'POST') return setOfficePublic(sql, me, body, json, url);

  if (action === 'hosts' && method === 'GET') {
    const rows = await sql`
      SELECT o.owner AS username, count(*)::int AS windows, bool_or(u.office_approval) AS office_approval
      FROM office_hours o
      JOIN users u ON u.username = o.owner AND u.active = true AND u.suspended = false
      GROUP BY o.owner ORDER BY o.owner`;
    return json({
      hosts: rows.map((r) => ({
        username: r.username,
        windows: r.windows,
        officeApproval: Boolean(r.office_approval),
      })),
    });
  }
  if (action === 'slots' && method === 'GET') {
    const forTarget = clean(
      url.searchParams.get('for') || url.searchParams.get('target') || url.searchParams.get('onBehalfOf'),
      64,
    );
    if (forTarget && !(await canActSchedule(sql, me, forTarget))) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }
    const host = clean(url.searchParams.get('host'), 64) || forTarget;
    if (!host) return json({ error: 'HOST_REQUIRED' }, 400);
    const { fromOn, toOn } = readRange(url, 14);
    const [hostRow] = await sql`SELECT office_approval FROM users WHERE username = ${host} AND active = true AND suspended = false`;
    return json({
      host, fromOn, toOn,
      windows: await officeHoursOf(sql, host),
      slots: await freeSlots(sql, host, fromOn, toOn),
      officeApproval: Boolean(hostRow?.office_approval),
    });
  }
  if (action === 'book' && method === 'POST') return book(sql, me, body, json);
  if (action === 'booking-requests' && method === 'GET') return listBookingRequests(sql, me, url, json);
  if (action === 'booking-decide' && method === 'POST') return decideBookingRequest(sql, me, body, json, url);
  if ((action === 'find' || action === 'find-times') && method === 'POST') {
    const target = requestedTarget(url, body, me.username);
    if (!(await canActSchedule(sql, me, target))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    return json(await findTimes(sql, me, { ...body, for: target }));
  }

  if (action === 'google' && method === 'GET') {
    const target = requestedTarget(url, {}, me.username);
    if (!(await canActSchedule(sql, me, target))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    return json(await linkStatus(sql, target));
  }
  if (action === 'google' && method === 'PATCH') {
    if (body.pushEvents !== undefined) {
      await sql`UPDATE google_links SET push_events = ${Boolean(body.pushEvents)} WHERE username = ${me.username}`;
    }
    if (body.pushTasks !== undefined) {
      await sql`UPDATE google_links SET push_tasks = ${Boolean(body.pushTasks)} WHERE username = ${me.username}`;
    }
    return json(await linkStatus(sql, me.username));
  }
  if (action === 'google' && method === 'DELETE') {
    await unlink(sql, me.username);
    return json(await linkStatus(sql, me.username));
  }
  if (action === 'google-sync' && method === 'POST') return json(await syncToGoogle(sql, me));
  if (action === 'google-tasks-sync' && method === 'POST') return json(await syncUserTasks(sql, me.username));

  return json({ error: 'METHOD' }, 405);
}

/**
 * Sends this person's coming meetings and timed events to their Google
 * Calendar — for people who would rather have them there than subscribe to
 * the feed. Ids are derived from what each thing is here, so pressing it
 * twice updates rather than duplicates. Only what is ahead, and at most
 * sixty days of it.
 */
export async function syncToGoogle(sql, me, now = new Date()) {
  if (!(await isLinked(sql, me.username))) return { ok: false, error: 'GOOGLE_NOT_LINKED' };
  const fromOn = nowLocal(now).on;
  const toOn = addDays(fromOn, 60);
  let sent = 0;
  let failed = 0;
  const meetings = await sql`
    SELECT m.* FROM meetings m JOIN meeting_people p ON p.meeting_id = m.id
    WHERE p.username = ${me.username} AND p.reply <> 'declined' AND m.status = 'planned'
      AND m.meets_on BETWEEN ${fromOn}::date AND ${toOn}::date`;
  for (const m of meetings) {
    const got = await putEvent(sql, me.username, { kind: 'meeting', id: m.id, title: m.title, on: isoDay(m.meets_on),
      at: m.meets_at, to: m.ends_at, place: m.place, note: m.note, link: m.join_url });
    if (got.ok) sent += 1; else failed += 1;
  }
  const events = await sql`
    SELECT e.* FROM events e JOIN event_people p ON p.event_id = e.id
    WHERE p.username = ${me.username} AND COALESCE(e.ends_on, e.starts_on) >= ${fromOn}::date
      AND e.starts_on <= ${toOn}::date`;
  for (const e of events) {
    const got = await putEvent(sql, me.username, { kind: 'event', id: e.id, title: e.title, on: isoDay(e.starts_on),
      toOn: isoDay(e.ends_on) || isoDay(e.starts_on), at: e.all_day ? null : e.starts_at, to: e.all_day ? null : e.ends_at,
      place: e.place, note: e.description });
    if (got.ok) sent += 1; else failed += 1;
  }
  let tasksPushed = 0;
  let tasksPulled = 0;
  const st = await linkStatus(sql, me.username);
  if (st.pushTasks && st.hasTasksScope) {
    const tSync = await syncUserTasks(sql, me.username).catch(() => ({ ok: false }));
    if (tSync.ok) {
      tasksPushed = tSync.pushed || 0;
      tasksPulled = tSync.pulled || 0;
    }
  }
  return { ok: failed === 0, sent: sent + tasksPushed, failed, tasksPushed, tasksPulled };
}

/* ---- office hours the public may book ---------------------------------- */

/**
 * Letting somebody outside the committee book a time.
 *
 * The committee works with people who have no account here — a faculty
 * officer, a sponsor, a supplier, a student society — and the alternative to
 * this is a chain of LINE messages ending in a time that suits nobody and is
 * written down nowhere. So the page is deliberately an outsider's page: it
 * shows WHEN, never WHAT. A visitor sees the open slots and whether each one
 * is still free, and no title, place, note or name of anybody else's booking
 * ever reaches it.
 *
 * Three things keep it from becoming a way in:
 *   1. It is off until the person turns it on, per person, never by default.
 *   2. The address carries a token of its own rather than a username, so the
 *      page cannot be found by trying names, and a new token retires an
 *      address that got loose — the same idea as the calendar feed.
 *   3. A booking is only written after the visitor has proved they can read
 *      the email address they typed, so a name alone cannot fill somebody's
 *      week with appointments that reach nobody.
 */
export const newOfficeToken = () => randomBytes(16).toString('base64url');
const GUEST_PURPOSE = 'book';

/** The host behind a public link, or null — including when they switched it off. */
export async function publicHost(sql, token) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(token ?? ''))) return null;
  const [row] = await sql`
    SELECT username, display_name, nickname, position, department, office_public, office_approval
    FROM users
    WHERE office_token = ${token} AND active = true AND suspended = false`;
  if (!row || !row.office_public) return null;
  return row;
}

/**
 * What the public page is allowed to know.
 *
 * `taken` without the reason: that the host is busy is something a visitor
 * must be told, since offering a time that will be refused wastes their
 * afternoon. WHY the host is busy is nobody else's business.
 */
export async function publicSlots(sql, host, fromOn, toOn) {
  const slots = await freeSlots(sql, host, fromOn, toOn);
  return slots.map((s) => ({ on: s.on, at: s.at, to: s.to, place: s.place, taken: s.taken }));
}

/** Turns the public page on or off, and issues or retires its address. */
export async function setOfficePublic(sql, me, body, json, url) {
  const target = requestedTarget(url, body, me.username);
  if (!(await canActSchedule(sql, me, target))) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  if (target !== me.username) {
    const [targetRow] = await sql`SELECT username FROM users WHERE username = ${target} AND active = true AND suspended = false`;
    if (!targetRow) return json({ error: 'NO_SUCH_USER' }, 404);
  }

  const hasApprovalField = body.officeApproval !== undefined || body.office_approval !== undefined;
  if (hasApprovalField) {
    const approval = Boolean(body.officeApproval ?? body.office_approval);
    await sql`UPDATE users SET office_approval = ${approval}, updated_at = now() WHERE username = ${target}`;
  }

  const shouldTogglePublic = body.public !== undefined || body.reissue === true || !hasApprovalField;
  if (shouldTogglePublic) {
    const on = body.public !== false;
    if (!on) {
      await sql`UPDATE users SET office_public = false WHERE username = ${target}`;
    } else {
      const [row] = await sql`SELECT office_token FROM users WHERE username = ${target}`;
      /**
       * A new address is only minted when there is none, or when the person asks
       * for one. Pressing the switch off and on again is not asking: somebody
       * who did that would otherwise silently break every link they had sent.
       */
      const token = (!row?.office_token || body.reissue === true) ? newOfficeToken() : row.office_token;
      await sql`UPDATE users SET office_public = true, office_token = ${token} WHERE username = ${target}`;
    }
  }

  const [fresh] = await sql`SELECT office_public, office_token, office_approval FROM users WHERE username = ${target}`;
  const isPub = Boolean(fresh?.office_public);
  return json({
    ok: true,
    username: target,
    public: isPub,
    token: isPub ? (fresh.office_token || null) : null,
    officeApproval: Boolean(fresh?.office_approval),
  });
}

const GUEST_NAME_MAX = 120;

/**
 * A booking by somebody with no account.
 *
 * Written once, for the host, with the guest's name and email on the row —
 * there is no second row because there is no second account. `guest_token`
 * is what the link in their confirmation email carries, so they can call it
 * off without signing in to anything.
 */
export async function bookAsGuest(sql, host, { name, email, on, at, note }) {
  const slot = (await freeSlots(sql, host.username, on, on)).find((s) => s.at === at);
  if (!slot) return { ok: false, error: 'NOT_OFFERED' };
  /**
   * A visitor may not book over the top of something.
   *
   * A colleague can — they can see that the clash is a lecture and decide it
   * matters less than this. Somebody outside the committee cannot see what
   * they would be pushing in front of, so they are not offered the choice.
   */
  if (slot.taken) return { ok: false, error: 'SLOT_TAKEN' };

  let requiresApproval = host.office_approval;
  if (requiresApproval === undefined) {
    const [row] = await sql`SELECT office_approval FROM users WHERE username = ${host.username}`;
    requiresApproval = Boolean(row?.office_approval);
  }

  if (requiresApproval) {
    const id = newId('br');
    const cancelToken = newOfficeToken();
    const title = 'นัดหมาย · ' + name;
    const place = slot.place || '';
    const [reqRow] = await sql`
      INSERT INTO booking_requests
        (id, host, requester, guest_name, guest_email, guest_note, "on", at, to_time, title, place, status, cancel_token)
      VALUES
        (${id}, ${host.username}, '', ${name}, ${email}, ${note || ''},
         ${on}, ${slot.at}, ${slot.to}, ${title}, ${place}, 'pending', ${cancelToken})
      RETURNING *`;

    await notifyDeskWithAssistants(sql, host.username, '', {
      title: `คำขอนัดหมายใหม่ · ${on} ${slot.at}–${slot.to}`,
      body: `${name} (${email}) ขอจองเวลา Office hour ของคุณ${note ? ' — ' + clean(note, 200) : ''}`,
      url: '/#/desk',
      category: 'desk',
    });

    const [formatted] = await formatBookingRequests(sql, [reqRow]);
    return {
      ok: true,
      pending: true,
      status: 'pending',
      id,
      request: formatted,
      cancelToken,
      guestToken: cancelToken,
      slot: { on, at: slot.at, to: slot.to, place },
    };
  }

  const bookingId = newId('bk');
  const guestToken = newOfficeToken();
  const id = newId('ap');
  await sql`
    INSERT INTO appointments
      (id, owner, kind, title, note, place, starts_at, ends_at, booking_id, created_by,
       guest_name, guest_email, guest_token)
    VALUES (${id}, ${host.username}, 'booking', ${'นัดหมาย · ' + name}, ${note || ''}, ${slot.place},
            ${toStamp(on, slot.at)}::timestamptz, ${toStamp(on, slot.to)}::timestamptz,
            ${bookingId}, ${host.username}, ${name}, ${email}, ${guestToken})`;

  /**
   * Two visitors pressing the same slot at once. The second one is told it
   * went, rather than both being told it is theirs.
   */
  const [{ n }] = await sql`
    SELECT count(DISTINCT booking_id)::int AS n FROM appointments
    WHERE owner = ${host.username} AND kind = 'booking'
      AND starts_at < ${toStamp(on, slot.to)}::timestamptz
      AND ends_at > ${toStamp(on, slot.at)}::timestamptz`;
  if (n > 1) {
    await sql`DELETE FROM appointments WHERE booking_id = ${bookingId}`;
    return { ok: false, error: 'SLOT_TAKEN' };
  }

  try {
    if (await isLinked(sql, host.username)) {
      await putEvent(sql, host.username, { kind: 'appt', id, title: 'นัดหมาย · ' + name,
        on, at: slot.at, to: slot.to, place: slot.place, note: note || '' });
    }
  } catch { /* the page still has it */ }

  return { ok: true, id, bookingId, guestToken, slot: { on, at: slot.at, to: slot.to, place: slot.place } };
}

/** The guest's own cancel link. Tells the host, and takes both sides down. */
export async function cancelAsGuest(sql, guestToken) {
  const tok = clean(guestToken, 64);
  if (!tok) return { ok: false, error: 'NO_SUCH_APPOINTMENT' };

  const [reqRow] = await sql`SELECT * FROM booking_requests WHERE cancel_token = ${tok}`;
  if (reqRow) {
    if (reqRow.status === 'pending') {
      const [cancelled] = await sql`
        UPDATE booking_requests SET status = 'cancelled', decided_at = now()
        WHERE id = ${reqRow.id} AND status = 'pending'
        RETURNING id`;
      if (!cancelled) return { ok: false, error: 'NO_SUCH_APPOINTMENT' };
      const who = reqRow.guest_name || reqRow.requester || 'ผู้จอง';
      await notifyDeskWithAssistants(sql, reqRow.host, reqRow.requester || '', {
        title: `ยกเลิกคำขอนัดหมาย · ${reqRow.on} ${reqRow.at}`,
        body: `${who} ยกเลิกคำขอนัดหมายนี้แล้ว`,
        url: '/#/desk',
        category: 'desk',
      });
      return { ok: true, on: reqRow.on, at: reqRow.at, status: 'cancelled' };
    }

    if (reqRow.status === 'approved') {
      await sql`UPDATE booking_requests SET status = 'cancelled', decided_at = COALESCE(decided_at, now()) WHERE id = ${reqRow.id}`;
      if (reqRow.appointment_id) {
        const [appt] = await sql`SELECT * FROM appointments WHERE id = ${reqRow.appointment_id}`;
        if (appt) {
          const rows = appt.booking_id
            ? await sql`DELETE FROM appointments WHERE booking_id = ${appt.booking_id} RETURNING *`
            : await sql`DELETE FROM appointments WHERE id = ${appt.id} RETURNING *`;
          for (const r of rows) {
            try { if (await isLinked(sql, r.owner)) await dropEvent(sql, r.owner, 'appt', r.id); }
            catch { /* best effort */ }
          }
        }
      }
      const title = `ยกเลิกนัดหมาย · ${reqRow.on} ${reqRow.at}`;
      const body = `${reqRow.guest_name || reqRow.requester || 'ผู้จอง'} ยกเลิกนัดหมายนี้แล้ว`;
      await tellOwner(sql, reqRow.host, title, body);
      await ccScheduleAssistants(sql, reqRow.host, reqRow.requester || '', { title, body, url: '/#/schedule' });
      return { ok: true, on: reqRow.on, at: reqRow.at, status: 'cancelled' };
    }

    return { ok: false, error: 'NO_SUCH_APPOINTMENT' };
  }

  const [row] = await sql`SELECT * FROM appointments WHERE guest_token = ${tok}`;
  if (!row) return { ok: false, error: 'NO_SUCH_APPOINTMENT' };
  await sql`DELETE FROM appointments WHERE id = ${row.id}`;
  try { if (await isLinked(sql, row.owner)) await dropEvent(sql, row.owner, 'appt', row.id); }
  catch { /* best effort */ }
  const when = fromStamp(row.starts_at);
  const title = `ยกเลิกนัดหมาย · ${when.on} ${when.at}`;
  const body = `${row.guest_name || 'ผู้จอง'} ยกเลิกนัดหมายนี้แล้ว`;
  await tellOwner(sql, row.owner, title, body);
  await ccScheduleAssistants(sql, row.owner, '', { title, body, url: '/#/schedule' });
  return { ok: true, on: when.on, at: when.at, status: 'cancelled' };
}

/** The bell, for something nobody in the committee did. */
export async function tellOwner(sql, username, title, body) {
  const { loud, quiet } = await sortRecipients(sql, [username], { category: 'event' });
  const to = loud.concat(quiet);
  if (!to.length) return;
  const id = newId('n');
  await sql`INSERT INTO notifications (id, username, kind, title, body) VALUES (${id}, ${username}, 'booking', ${title}, ${body})`;
  if (loud.length) {
    try { await sendToMany(sql, loud, () => ({ id, title, body, level: 'normal', tag: `booking-${id}`, url: '/#/schedule' })); }
    catch { /* the bell still has it */ }
  }
}

export { GUEST_PURPOSE, GUEST_NAME_MAX };
