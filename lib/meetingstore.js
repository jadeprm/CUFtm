/**
 * Meetings, against the database.
 *
 * Lives beside the endpoint rather than inside it for a blunt reason: Vercel
 * makes every file under api/ its own Serverless Function and the Hobby plan
 * allows twelve, which are all spoken for. Meetings ride along on
 * /api/events?do=… and the code that does the work sits here, where it can be
 * read without scrolling past the calendar.
 *
 * Everything to do with rules — who may do what, the standard agenda, the
 * running order — is in lib/meeting.js and tested without a database.
 */
import {
  MEETING_STATUS, isMeetingStatus, isReply, startingAgenda, inOrder, agendaLength,
  canCreateMeeting, canEditMeeting, canSeeMeeting, canProposeItem, canRemoveItem,
  canReply, replyCounts, readGuests,
  canAttach, canRemoveAttachment, readAttachType, ATTACH_TYPES,
} from './meeting.js';
import { expandPeople, isCircle, describeCircle, CIRCLE_KEYS } from './circles.js';
import { googleCalendarUrlForMeeting } from './ics.js';
import { archiveFile, driveConfigured, makePublic } from './drive.js';
import { refreshDriveToken } from './db.js';
import { applyPrecedence, clearPrecedence, precedenceOver } from './availstore.js';
import { sortRecipients } from './notifyprefs.js';
import { sendToMany } from './push.js';
import {
  canAssistPrincipal, actsForOrSelf, normalizeScopes, notifyAssistantsOf,
} from './assistants.js';
import { isDepartment } from './departments.js';
import {
  MEETING_KINDS, ordinaryDeadlines, proposalsOpen, reviewersFor, mayReview, oversight, reviewersFrom,
} from './ordinary.js';

/**
 * The reminders a meeting may send, before it starts.
 *
 * Three days and a day are counted in whole days; an hour is counted from the
 * clock, which is why a meeting with no time set can only use the day ones.
 */
export const MEETING_NOTIFY = ['3d', '1d', '1h'];
const cleanNotify = (value, fallback = '1d,1h') => (Array.isArray(value)
  ? value.filter((k) => MEETING_NOTIFY.includes(k)).join(',')
  : fallback);

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const cleanDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null);
const cleanTime = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v ?? '')) ? String(v) : null);
const newId = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * A link somebody typed, or nothing.
 *
 * Only http and https: a `javascript:` link in a meeting invitation would run
 * in the browser of everybody who was invited, which is as bad as it sounds.
 */
function cleanUrl(value) {
  const raw = clean(value, 500);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch { return ''; }
}

const toIsoDate = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0')].join('-');
};

/** The circle keys stored on a meeting row, ignoring anything unrecognised. */
const readCircles = (value) => String(value || '').split(',').filter(isCircle);

/**
 * The one circle worth putting on a card.
 *
 * The four nest, so picking คณะทำงานหลัก means คณะกรรมการบริหาร is fully
 * covered too and both get stored. The widest is the one that describes the
 * invitation; the others are implied by it.
 */
const widestCircle = (keys = []) =>
  keys.slice().sort((a, b) => CIRCLE_KEYS.indexOf(a) - CIRCLE_KEYS.indexOf(b)).pop() || null;

/** Every meeting, with its people and its agenda, shaped for the page. */
export async function assembleMeetings(sql, people = [], { withProposals = false } = {}) {
  const rows = await sql`SELECT * FROM meetings ORDER BY meets_on DESC, meets_at NULLS FIRST`;
  if (!rows.length) return [];

  const invited = await sql`SELECT * FROM meeting_people`;
  const agenda = await sql`SELECT * FROM meeting_agenda`;
  const guests = await sql`SELECT * FROM meeting_guests ORDER BY added_at`;
  // What somebody decided takes precedence over each meeting.
  const beaten = await precedenceOver(sql, 'meeting');
  /**
   * Everything about the papers except the papers.
   *
   * `bytes` is deliberately left out of this query. It is the only BYTEA column
   * anything here reads in bulk, and pulling a meeting's attachments into every
   * listing would move megabytes out of Neon each time somebody opened the work
   * page — which is both slow and, on a plan billed for data transfer, paid for.
   * The download route fetches one row's bytes when somebody actually asks.
   */
  const files = await sql`
    SELECT id, meeting_id, agenda_id, name, mime, byte_size, drive_url, link_url,
           added_by, added_at, (bytes IS NOT NULL) AS stored_here
    FROM meeting_files ORDER BY added_at`;

  const by = new Map();
  for (const m of rows) by.set(m.id, { people: [], agenda: [], guests: [], files: [] });
  for (const p of invited) by.get(p.meeting_id)?.people.push(p);
  for (const a of agenda) by.get(a.meeting_id)?.agenda.push(a);
  for (const g of guests) by.get(g.meeting_id)?.guests.push(g);
  for (const f of files) by.get(f.meeting_id)?.files.push(f);

  return rows.map((m) => {
    const mine = by.get(m.id) || { people: [], agenda: [], guests: [], files: [] };
    const kind = MEETING_KINDS.includes(m.kind) ? m.kind : 'normal';
    const deadlines = kind === 'ordinary' ? ordinaryDeadlines(toIsoDate(m.meets_on)) : null;
    const stateOf = (a) => {
      const st = a.review_state || 'approved';
      // Still undecided once review has closed is expired, whether or not the
      // hourly run has got round to writing it down yet.
      if (st === 'pending' && deadlines && Date.now() > new Date(deadlines.reviewUntil).getTime()) return 'expired';
      return st;
    };
    // Only what was approved is numbered; a proposal is not วาระ 4.3 until
    // somebody has said it is.
    const items = inOrder(mine.agenda.filter((a) => stateOf(a) === 'approved'));
    const proposals = mine.agenda.filter((a) => stateOf(a) !== 'approved')
      .sort((a, b) => String(a.proposed_at || a.created_at || '').localeCompare(String(b.proposed_at || b.created_at || '')))
      .map((a) => ({ ...a, number: '', depth: a.parent_id ? 1 : 0, parentId: a.parent_id || null, hasChildren: false }));
    const meetsAt = m.meets_at || null;
    return {
      id: m.id,
      outrankedBy: beaten[m.id] || [],
      code: m.code || null,
      title: m.title,
      kind,
      deadlines,
      note: m.note || '',
      meetsOn: toIsoDate(m.meets_on),
      meetsAt,
      endsAt: m.ends_at || null,
      place: m.place || '',
      joinUrl: m.join_url || '',
      agendaUrl: m.agenda_url || '',
      minutesUrl: m.minutes_url || '',
      department: m.department || null,
      spaceId: m.space_id || null,
      seriesId: m.series_id || null,
      repeatRule: m.repeat_rule || null,
      status: m.status,
      // An empty string is a meeting that has asked for no reminders at all,
      // which is different from one that has never been asked.
      notify: String(m.notify ?? '1d,1h').split(',').filter(Boolean),
      createdBy: m.created_by,
      onBehalfOf: m.on_behalf_of || null,
      createdAt: m.created_at,
      people: mine.people.map((p) => ({
        username: p.username,
        reply: isReply(p.reply) ? p.reply : 'invited',
        repliedAt: p.replied_at,
        repliedBy: p.replied_by || '',
      })),
      // The label the invitation was actually sent under, when the guest list
      // happens to be exactly one of the committee's circles.
      // What the invitation was written as, when it was written as a circle.
      // The stored rule wins over guessing from the names, because the guess
      // stops being true the moment one person declines or a new name joins.
      circles: readCircles(m.circles),
      circle: widestCircle(readCircles(m.circles))
        || describeCircle(mine.people.map((p) => p.username), people),
      counts: replyCounts(mine.people),
      agenda: (withProposals ? items.concat(proposals) : items).map((a) => ({
        id: a.id, slot: a.slot, number: a.number, depth: a.depth || 0,
        parentId: a.parentId || null, hasChildren: Boolean(a.hasChildren),
        title: a.title, detail: a.detail || '',
        minutes: Number(a.minutes) || 0, priority: a.priority || 'medium',
        kind: a.kind || 'item', proposedBy: a.proposed_by,
        reviewState: stateOf(a),
        reviewDept: a.review_dept || null,
        reviewedBy: a.reviewed_by || null,
        reviewedAt: a.reviewed_at || null,
        reviewNote: a.review_note || '',
        proposedAt: a.proposed_at || null,
      })),
      length: agendaLength(items, meetsAt),
      // People with no account here, invited by email through Google.
      guests: mine.guests.map((g) => ({ email: g.email, name: g.name || '', addedBy: g.added_by })),
      /**
       * The papers. `where` is what the page needs to decide what to show:
       * a Drive copy and a pasted link both open in a new tab, a file still in
       * the database is fetched back through this app.
       */
      files: mine.files.map((f) => ({
        id: f.id,
        name: f.name,
        mime: f.mime || '',
        kind: ATTACH_TYPES[f.mime] || (f.link_url ? 'link' : 'file'),
        size: Number(f.byte_size) || 0,
        url: f.link_url || f.drive_url || null,
        where: f.link_url ? 'link' : (f.drive_url ? 'drive' : (f.stored_here ? 'here' : 'gone')),
        addedBy: f.added_by,
        addedAt: f.added_at,
        // Which วาระ this is for, or null for the meeting as a whole.
        agendaId: f.agenda_id || null,
      })),
    };
  }).map((m) => ({
    // Built here rather than on the page so the one-click link and the
    // subscribed feed can never describe the same meeting differently.
    ...m,
    googleUrl: googleCalendarUrlForMeeting(m),
  }));
}

/** Write the guest list, keeping the answers of everybody still on it. */
/**
 * Telling people about a meeting.
 *
 * Invitations, changes and cancellations go out here and now; the reminders
 * before a meeting are api/cron.js's job. Everything goes through
 * sortRecipients, so somebody who has turned ประชุม down to the bell gets the
 * bell and no buzz, and somebody who has turned it off gets neither.
 *
 * The bell row is written before the push is attempted, so a push service
 * being slow costs a lock-screen alert and nothing else.
 */
async function tellAbout(sql, meeting, usernames, { actor, title, body, level = 'normal' }) {
  const base = [...new Set((usernames || []).filter(Boolean))];
  if (!base.length) return 0;

  // Also CC active meetings-scoped assistants who have notifications enabled,
  // matching notifyAssistantsOf(sql, u, 'meetings') in a single round trip.
  const assistantRows = await sql`
    SELECT ua.assistant, ua.scopes
    FROM user_assistants ua
    JOIN users u ON u.username = ua.assistant
    WHERE ua.principal = ANY(${base})
      AND ua.active = TRUE
      AND u.active = TRUE
      AND u.suspended = FALSE`;
  const assistantTargets = assistantRows
    .filter((r) => {
      const sc = normalizeScopes(r.scopes);
      return Boolean(sc.notify) && Boolean(sc.meetings);
    })
    .map((r) => r.assistant);

  const to = [...new Set([...base, ...assistantTargets].filter((u) => u && u !== actor))];
  if (!to.length) return 0;
  const { loud, quiet } = await sortRecipients(sql, to, {
    category: 'meeting', scope: 'meeting', id: meeting.id,
  });
  const targets = loud.concat(quiet);
  if (!targets.length) return 0;

  const idFor = {};
  for (const u of targets) idFor[u] = newId('n');
  /**
   * The bell row is always 'normal'; `level` only raises the PUSH.
   *
   * An urgent row opens a dialog over whatever the person is doing the moment
   * they next load the page — that is for an urgent announcement somebody
   * chose to send, not for a meeting being moved. A cancellation is worth a
   * buzz on the lock screen and a line in the bell, not a door in the face.
   */
  await sql`
    INSERT INTO notifications (id, username, kind, title, body)
    SELECT i, u, ${'meeting'}, ${title}, ${body}
    FROM unnest(${targets.map((u) => idFor[u])}::text[], ${targets}::text[]) AS t(i, u)`;

  if (loud.length) {
    try {
      await sendToMany(sql, loud, (username) => ({
        id: idFor[username], title, body, level,
        tag: `meeting-${meeting.id}`, url: '/#/work',
      }));
    } catch (error) {
      console.error('[meetings] push failed', error);
    }
  }
  return targets.length;
}

/** "15 ต.ค. 2569 · 18:30 น. · ห้องประชุม 3" — a meeting in one line. */
function whenLine(row) {
  const on = toIsoDate(row.meets_on);
  const at = row.meets_at ? ` · ${row.meets_at} น.` : '';
  const place = row.place ? ` · ${row.place}` : '';
  return `${on}${at}${place}`;
}

async function writeInvites(sql, meetingId, usernames, organiser, onBehalfOf = null) {
  const wanted = [...new Set([organiser, onBehalfOf, ...usernames].filter(Boolean))];
  await sql`DELETE FROM meeting_people
            WHERE meeting_id = ${meetingId} AND username <> ALL(${wanted})`;
  if (wanted.length) {
    await sql`
      INSERT INTO meeting_people (meeting_id, username)
      SELECT ${meetingId}, u FROM unnest(${wanted}::text[]) AS u
      ON CONFLICT DO NOTHING`;
  }
  // Calling a meeting is itself an acceptance; nobody invites themselves and
  // then wonders whether they are going.
  await sql`UPDATE meeting_people SET reply = 'accepted', replied_at = now()
            WHERE meeting_id = ${meetingId} AND username = ${organiser} AND reply = 'invited'`;
  return wanted;
}

/**
 * Guests, written as given.
 *
 * Returns what was refused so the page can say which address it could not
 * read — a guest list that quietly lost a name is how somebody turns up to a
 * meeting their อาจารย์ was never told about.
 */
async function writeGuests(sql, meetingId, value, by) {
  const { emails, rejected } = readGuests(value);
  await sql`DELETE FROM meeting_guests WHERE meeting_id = ${meetingId}
            AND email <> ALL(${emails})`;
  for (const email of emails) {
    await sql`
      INSERT INTO meeting_guests (meeting_id, email, added_by)
      VALUES (${meetingId}, ${email}, ${by})
      ON CONFLICT (meeting_id, email) DO NOTHING`;
  }
  return { emails, rejected };
}

/**
 * The circles the invitation was written as, kept so it can be re-applied.
 *
 * The page sends both: the names it has expanded for the organiser to look at,
 * and the circles those names came from. Only the circles survive as a rule.
 */
function circlesFrom(body) {
  const picked = Array.isArray(body.circles)
    ? body.circles.map((c) => clean(c, 24)).filter(isCircle) : [];
  return [...new Set(picked)].join(',');
}

/** Who was asked: a mix of names and circles, resolved to names. */
function guestsFrom(body, people) {
  const usernames = Array.isArray(body.people)
    ? body.people.map((p) => clean(p, 64)).filter(Boolean) : [];
  const circles = Array.isArray(body.circles)
    ? body.circles.map((c) => clean(c, 24)).filter(isCircle) : [];
  return expandPeople({ usernames, circles, people });
}

import { claimOnce } from './once.js';

export async function createMeeting(sql, me, body, { people, isSecretary, json }) {
  const rawBehalf = clean(body.onBehalfOf ?? body.for, 64);
  const onBehalfOf = rawBehalf && rawBehalf !== me.username ? rawBehalf : null;
  if (onBehalfOf && !canAssistPrincipal(me, onBehalfOf, 'meetings')) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }
  if (!canCreateMeeting(me, onBehalfOf || { isSecretary })) {
    return json({ error: 'CANNOT_CALL_MEETING' }, 403);
  }
  const title = clean(body.title, 200);
  if (!title) return json({ error: 'TITLE_REQUIRED' }, 400);
  const meetsOn = cleanDate(body.meetsOn);
  if (!meetsOn) return json({ error: 'DATE_REQUIRED' }, 400);
  if (!await claimOnce(sql, me.username, 'meeting', body)) return json({ error: 'DUPLICATE_REQUEST' }, 409);

  /**
   * One meeting, or a series of them.
   *
   * A repeating meeting is written out as one row per occurrence, each with
   * its own agenda and replies, sharing a series_id. That is what lets the
   * committee move next Tuesday's without touching the rest, and it keeps
   * every other part of the app — the calendar, LINE, reminders — reading
   * ordinary meetings.
   */
  const repeat = readRepeat(body.repeat, meetsOn);
  if (repeat.error) return json({ error: repeat.error }, 400);
  const spaceId = clean(body.spaceId, 64) || null;
  const dates = repeat.dates;
  const seriesId = dates.length > 1 ? newId('ms') : null;
  const made = await insertOneMeeting(sql, me, body, { title, meetsOn, people, seriesId,
    rule: seriesId ? repeat.rule : null, spaceId, onBehalfOf });
  const ids = [made.id];
  if (dates.length > 1) ids.push(...await copyMeeting(sql, made.id, dates.slice(1)));
  return json({ ok: true, id: made.id, ids, seriesId, onBehalfOf, guestsRejected: made.guestResult.rejected }, 201);
}

/**
 * The rest of a series, copied from its first meeting in four statements.
 *
 * Writing each occurrence the long way is a dozen round trips apiece — over
 * fifty-odd weeks that is long enough for the request to time out. So the
 * first one is written properly and the others are copied from it set-wise:
 * the meetings, the invitations (with the organiser's acceptance), the agenda
 * with its headings re-pointed, and the email guests.
 */
async function copyMeeting(sql, firstId, dates) {
  const ids = dates.map(() => newId('mt'));
  await sql`
    INSERT INTO meetings (id, code, title, note, meets_on, meets_at, ends_at, place, join_url,
                          agenda_url, minutes_url, department, created_by, on_behalf_of, series_id, repeat_rule,
                          space_id, notify, circles, kind)
    SELECT x.id, 'M' || code_pad(nextval('meeting_code_seq')), m.title, m.note, x.d::date,
           m.meets_at, m.ends_at, m.place, m.join_url, m.agenda_url, '', m.department, m.created_by, m.on_behalf_of,
           m.series_id, m.repeat_rule, m.space_id, m.notify, m.circles, m.kind
    FROM unnest(${ids}::text[], ${dates}::text[]) WITH ORDINALITY AS x(id, d, n)
    CROSS JOIN meetings m WHERE m.id = ${firstId}
    ORDER BY x.n`;
  await sql`
    INSERT INTO meeting_people (meeting_id, username, reply, replied_at)
    SELECT x.id, p.username, CASE WHEN p.reply = 'accepted' AND p.username = m.created_by THEN 'accepted' ELSE 'invited' END,
           CASE WHEN p.username = m.created_by THEN p.replied_at ELSE NULL END
    FROM unnest(${ids}::text[]) AS x(id)
    CROSS JOIN meeting_people p JOIN meetings m ON m.id = p.meeting_id
    WHERE p.meeting_id = ${firstId}`;
  await sql`
    INSERT INTO meeting_agenda (id, meeting_id, slot, title, detail, minutes, priority, kind, proposed_by, parent_id)
    SELECT a.id || '_' || substr(x.id, 4), x.id, a.slot, a.title, a.detail, a.minutes, a.priority, a.kind,
           a.proposed_by, CASE WHEN a.parent_id IS NULL THEN NULL ELSE a.parent_id || '_' || substr(x.id, 4) END
    FROM unnest(${ids}::text[]) AS x(id)
    CROSS JOIN meeting_agenda a WHERE a.meeting_id = ${firstId}
      AND COALESCE(a.review_state, 'approved') = 'approved'`;
  await sql`
    INSERT INTO meeting_guests (meeting_id, email, name, added_by)
    SELECT x.id, g.email, g.name, g.added_by
    FROM unnest(${ids}::text[]) AS x(id)
    CROSS JOIN meeting_guests g WHERE g.meeting_id = ${firstId}`;
  return ids;
}

/**
 * The dates a repeat rule produces, starting from (and including) the first.
 *
 *   { freq: 'daily' | 'weekdays' | 'weekly' | 'biweekly' | 'monthly',
 *     count?: 2–52, until?: 'YYYY-MM-DD' }
 *
 * Capped at 52 occurrences and a year ahead — beyond that it is a standing
 * arrangement, not a meeting, and a typo in `until` should not write a
 * thousand rows. Monthly keeps the day of the month, landing on the last day
 * for months that are too short (31 January → 28 February → 31 March).
 */
export const REPEAT_FREQS = ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly'];
export function readRepeat(raw, first) {
  if (!raw || !raw.freq || raw.freq === 'none') return { dates: [first], rule: null };
  const freq = String(raw.freq);
  if (!REPEAT_FREQS.includes(freq)) return { error: 'BAD_REPEAT' };
  const MAX = 52;
  const count = raw.count ? Math.max(1, Math.min(MAX, Math.round(Number(raw.count) || 0))) : null;
  const until = cleanDate(raw.until);
  if (!count && !until) return { error: 'REPEAT_NEEDS_END' };
  if (until && until < first) return { error: 'REPEAT_ENDS_BEFORE_IT_STARTS' };
  const yearOut = shiftDays(first, 366);
  const stop = until && until < yearOut ? until : yearOut;

  const out = [];
  const start = new Date(first + 'T00:00:00Z');
  const day = start.getUTCDate();
  for (let i = 0; out.length < (count || MAX) && i < 800; i += 1) {
    let d;
    if (freq === 'monthly') {
      const y = start.getUTCFullYear();
      const m = start.getUTCMonth() + i;
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      d = new Date(Date.UTC(y, m, Math.min(day, last)));
    } else {
      const step = freq === 'weekly' ? 7 : freq === 'biweekly' ? 14 : 1;
      d = new Date(start.getTime() + i * step * 86400000);
      if (freq === 'weekdays' && (d.getUTCDay() === 0 || d.getUTCDay() === 6)) continue;
    }
    const iso = d.toISOString().slice(0, 10);
    if (iso > stop) break;
    out.push(iso);
  }
  if (!out.length) out.push(first);
  return { dates: out, rule: freq };
}
function shiftDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);

async function insertOneMeeting(sql, me, body, { title, meetsOn, people, seriesId, rule, spaceId, onBehalfOf = null }) {
  const id = newId('mt');
  const principalRow = onBehalfOf ? (people || []).find((p) => p.username === onBehalfOf) : null;
  const department = clean(body.department, 32)
    || (onBehalfOf ? (principalRow?.department || null) : (me.department || null));
  await sql`
    INSERT INTO meetings (id, code, title, note, meets_on, meets_at, ends_at, place,
                          join_url, agenda_url, minutes_url, department, created_by, on_behalf_of,
                          series_id, repeat_rule, space_id, notify, circles, kind)
    VALUES (${id}, 'M' || code_pad(nextval('meeting_code_seq')),
            ${title}, ${clean(body.note, 4000)}, ${meetsOn},
            ${cleanTime(body.meetsAt)}, ${cleanTime(body.endsAt)},
            ${clean(body.place, 200)}, ${cleanUrl(body.joinUrl)},
            ${cleanUrl(body.agendaUrl)}, ${''},
            ${department}, ${me.username}, ${onBehalfOf},
            ${seriesId}, ${rule}, ${spaceId}, ${cleanNotify(body.notify)}, ${circlesFrom(body)},
            ${MEETING_KINDS.includes(body.kind) ? body.kind : 'normal'})`;

  await writeInvites(sql, id, guestsFrom(body, people), me.username, onBehalfOf);
  const guestResult = body.guests === undefined
    ? { emails: [], rejected: [] }
    : await writeGuests(sql, id, body.guests, me.username);

  /**
   * The committee's five วาระ, when asked for.
   *
   * Offered rather than imposed — a working session of three people does not
   * need เรื่องสืบเนื่อง — so a blank agenda is equally valid and is what any
   * value other than 'standard' produces.
   */
  /**
   * The agenda the organiser actually typed, or the template they picked.
   *
   * A hand-built list wins, because deciding what a meeting is FOR happens at
   * the same moment as deciding when it is — the page lets the five standard
   * วาระ be loaded and then edited before anything is saved, and what arrives
   * here is the result of that rather than a template name.
   */
  const typed = Array.isArray(body.agenda)
    ? body.agenda
      .map((x, i) => ({
        slot: i + 1,
        title: clean(x && x.title, 300),
        minutes: Math.max(0, Math.min(600, Math.round(Number(x && x.minutes) || 0))),
        kind: clean(x && x.kind, 20) || 'item',
        // Which of the five headings this sits under, by its position in the
        // list the page sent. Headings themselves carry nothing.
        under: Number.isFinite(Number(x && x.under)) ? Number(x.under) : null,
        heading: Boolean(x && x.heading),
      }))
      .filter((x) => x.title)
    : [];
  const agenda = typed.length
    ? typed
    : startingAgenda(body.template, body.lang).map((x) => ({ ...x, heading: true, under: null }));

  /**
   * Headings first, so a sub-item has something to point at.
   *
   * `under` is an index into the heading list rather than an id, because the
   * page is describing an agenda that does not exist yet and has no ids to
   * refer to.
   */
  const headingIds = [];
  const headings = agenda.filter((x) => x.heading);
  for (const item of headings) headingIds.push(newId('ag'));
  if (headings.length) {
    await sql`
      INSERT INTO meeting_agenda (id, meeting_id, slot, title, minutes, kind, proposed_by)
      SELECT i, ${id}, sl, ti, 0, ki, ${me.username}
      FROM unnest(${headingIds}::text[], ${headings.map((x) => x.slot)}::int[],
                  ${headings.map((x) => x.title)}::text[], ${headings.map((x) => x.kind)}::text[])
           AS t(i, sl, ti, ki)`;
  }
  let loose = headingIds.length;
  const rest = [];
  for (const item of agenda.filter((x) => !x.heading)) {
    const parent = item.under !== null && headingIds[item.under] ? headingIds[item.under] : null;
    loose += parent ? 0 : 1;
    rest.push({ id: newId('ag'), slot: parent ? item.slot : loose, title: item.title,
      minutes: item.minutes, kind: item.kind, parent });
  }
  if (rest.length) {
    await sql`
      INSERT INTO meeting_agenda (id, meeting_id, slot, title, minutes, kind, proposed_by, parent_id)
      SELECT i, ${id}, sl, ti, mi, ki, ${me.username}, NULLIF(pa, '')
      FROM unnest(${rest.map((x) => x.id)}::text[], ${rest.map((x) => x.slot)}::int[],
                  ${rest.map((x) => x.title)}::text[], ${rest.map((x) => x.minutes)}::int[],
                  ${rest.map((x) => x.kind)}::text[], ${rest.map((x) => x.parent || '')}::text[])
           AS t(i, sl, ti, mi, ki, pa)`;
  }

  /**
   * "I know it clashes, and this meeting is the one that counts."
   *
   * Whose booking the organiser may outrank is worked out here rather than
   * taken from the request — the page computed it to draw the warning, and
   * letting the browser decide it would let anybody walk over the director's
   * calendar by posting a flag.
   */
  if (body.prioritise && cleanTime(body.meetsAt)) {
    const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${id}`;
    await applyPrecedence(sql, me, {
      kind: 'meeting', itemId: id, roster: people,
      when: { on: meetsOn, at: cleanTime(body.meetsAt), to: cleanTime(body.endsAt) },
      people: invited.map((r) => r.username),
    });
  }

  /**
   * The invitation itself.
   *
   * Sent from the one occurrence being written, so a weekly series announces
   * the first meeting rather than buzzing everybody fifty-two times — see
   * createMeeting, which only calls this for the first date.
   */
  const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${id}`;
  const [made] = await sql`SELECT * FROM meetings WHERE id = ${id}`;
  const viaNote = onBehalfOf
    ? `${me.display_name || me.username} นัดประชุมแทน ${principalRow?.display_name || onBehalfOf}`
    : `${me.display_name || me.username} นัดประชุม`;
  await tellAbout(sql, { id }, invited.map((r) => r.username), {
    actor: me.username,
    title: `เชิญประชุม: ${title}`,
    body: `${viaNote} · ${whenLine(made || { meets_on: meetsOn })}`,
  });

  return { id, guestResult };
}

/**
 * Changing a meeting that is part of a series.
 *
 * `scope: 'following'` applies the same change to this occurrence and every
 * later one. A new date moves them all by the same number of days, so
 * "every Tuesday" becomes "every Wednesday" rather than all landing on one
 * day. Everything else ('one', or no scope) changes just this occurrence —
 * which stays in the series, so it can still be cancelled with the rest.
 */
export async function updateMeeting(sql, me, body, kit) {
  const { json } = kit;
  const id = clean(body.id, 64);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${id}`;
  if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);
  if (body.scope !== 'following' || !row.series_id) return updateOneMeeting(sql, me, body, kit, row);

  const from = toIsoDate(row.meets_on);
  const later = await sql`SELECT * FROM meetings WHERE series_id = ${row.series_id}
                          AND meets_on >= ${from} ORDER BY meets_on`;
  const shift = body.meetsOn !== undefined && cleanDate(body.meetsOn)
    ? daysBetween(from, cleanDate(body.meetsOn)) : 0;
  let last = null;
  for (const m of later) {
    const own = { ...body, id: m.id };
    if (body.meetsOn !== undefined) own.meetsOn = shiftDays(toIsoDate(m.meets_on), shift);
    last = await updateOneMeeting(sql, me, own, kit, m);
    if (last.status >= 400) return last;
  }
  return json({ ok: true, id, updated: later.length });
}

async function updateOneMeeting(sql, me, body, { people, isSecretary, json }, row) {
  const id = row.id;
  if (!canEditMeeting(me, row, { isSecretary })) return json({ error: 'NOT_MY_MEETING' }, 403);

  const meetsOn = body.meetsOn === undefined ? null : cleanDate(body.meetsOn);
  if (body.meetsOn !== undefined && !meetsOn) return json({ error: 'DATE_REQUIRED' }, 400);

  const status = isMeetingStatus(body.status) ? body.status : null;

  await sql`
    UPDATE meetings SET
      title       = COALESCE(${body.title === undefined ? null : clean(body.title, 200)}, title),
      note        = COALESCE(${body.note === undefined ? null : clean(body.note, 4000)}, note),
      meets_on    = COALESCE(${meetsOn}::date, meets_on),
      meets_at    = ${body.meetsAt === undefined ? row.meets_at : cleanTime(body.meetsAt)},
      ends_at     = ${body.endsAt === undefined ? row.ends_at : cleanTime(body.endsAt)},
      place       = COALESCE(${body.place === undefined ? null : clean(body.place, 200)}, place),
      join_url    = ${body.joinUrl === undefined ? row.join_url : cleanUrl(body.joinUrl)},
      agenda_url  = ${body.agendaUrl === undefined ? row.agenda_url : cleanUrl(body.agendaUrl)},
      minutes_url = ${body.minutesUrl === undefined ? row.minutes_url : cleanUrl(body.minutesUrl)},
      status      = COALESCE(${status}, status),
      notify      = ${body.notify === undefined ? row.notify : cleanNotify(body.notify, row.notify)},
      space_id    = ${body.spaceId === undefined ? row.space_id : (clean(body.spaceId, 64) || null)},
      circles     = ${body.circles === undefined ? (row.circles || '') : circlesFrom(body)},
      kind        = ${MEETING_KINDS.includes(body.kind) ? body.kind : (row.kind || 'normal')},
      updated_at  = now()
    WHERE id = ${id}`;

  const before = (await sql`SELECT username FROM meeting_people WHERE meeting_id = ${id}`)
    .map((r) => r.username);
  if (body.people !== undefined || body.circles !== undefined) {
    await writeInvites(sql, id, guestsFrom(body, people), row.created_by, row.on_behalf_of);
  }
  const guestResult = body.guests === undefined
    ? { emails: [], rejected: [] }
    : await writeGuests(sql, id, body.guests, me.username);

  /**
   * A meeting that has moved no longer outranks what it used to.
   *
   * The decision was about one afternoon; once the meeting is on another day
   * the note would be telling somebody to skip the wrong thing.
   */
  const movedOn = meetsOn && meetsOn !== toIsoDate(row.meets_on);
  const movedAt = body.meetsAt !== undefined && cleanTime(body.meetsAt) !== row.meets_at;
  if (movedOn || movedAt || body.prioritise) await clearPrecedence(sql, 'meeting', id);

  if (body.prioritise) {
    const [fresh] = await sql`SELECT meets_on, meets_at, ends_at FROM meetings WHERE id = ${id}`;
    const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${id}`;
    if (fresh?.meets_at) {
      await applyPrecedence(sql, me, {
        kind: 'meeting', itemId: id, roster: people,
        when: { on: toIsoDate(fresh.meets_on), at: fresh.meets_at, to: fresh.ends_at },
        people: invited.map((r) => r.username),
      });
    }
  }

  /**
   * Saying what changed, to the people it changes things for.
   *
   * Only the four facts somebody plans their afternoon around — the day, the
   * time, where it is, and whether it is still happening. Editing the note or
   * tidying the agenda buzzes nobody; neither does a change that moves
   * nothing, which is what saving the form without touching those fields is.
   */
  const [after] = await sql`SELECT * FROM meetings WHERE id = ${id}`;
  const now = (await sql`SELECT username FROM meeting_people WHERE meeting_id = ${id}`)
    .map((r) => r.username);

  const cancelled = status === 'cancelled' && row.status !== 'cancelled';
  const moved = [];
  if (toIsoDate(after.meets_on) !== toIsoDate(row.meets_on)) moved.push('วัน');
  if ((after.meets_at || '') !== (row.meets_at || '')) moved.push('เวลา');
  if ((after.place || '') !== (row.place || '')) moved.push('สถานที่');

  if (cancelled) {
    await tellAbout(sql, { id }, now, {
      actor: me.username,
      title: `ยกเลิกประชุม: ${after.title}`,
      body: `${me.display_name || me.username} ยกเลิกการประชุมนี้ · เดิม ${whenLine(row)}`,
      level: 'urgent',
    });
  } else if (moved.length) {
    await tellAbout(sql, { id }, now, {
      actor: me.username,
      title: `เปลี่ยน${moved.join('/')}ประชุม: ${after.title}`,
      body: `${whenLine(row)} → ${whenLine(after)}`,
    });
  }

  // Somebody added to a meeting that already existed is being invited to it.
  const added = now.filter((u) => !before.includes(u));
  if (added.length && !cancelled) {
    await tellAbout(sql, { id }, added, {
      actor: me.username,
      title: `เชิญประชุม: ${after.title}`,
      body: `${me.display_name || me.username} เพิ่มคุณเข้าประชุม · ${whenLine(after)}`,
    });
  }

  return json({ ok: true, id, guestsRejected: guestResult.rejected });
}

export async function removeMeeting(sql, me, id, { isSecretary, json }, scope = 'one') {
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${clean(id, 64)}`;
  if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);
  if (!canEditMeeting(me, row, { isSecretary })) return json({ error: 'NOT_MY_MEETING' }, 403);
  const targets = scope === 'following' && row.series_id
    ? await sql`SELECT id FROM meetings WHERE series_id = ${row.series_id} AND meets_on >= ${toIsoDate(row.meets_on)}`
    : [{ id: row.id }];
  for (const t of targets) {
    // Told before the row goes, because afterwards there is nobody to tell:
    // meeting_people is removed with it.
    const [full] = await sql`SELECT * FROM meetings WHERE id = ${t.id}`;
    const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${t.id}`;
    if (full) {
      const notifyTargets = [...new Set([...invited.map((r) => r.username), full.on_behalf_of].filter(Boolean))];
      await tellAbout(sql, { id: t.id }, notifyTargets, {
        actor: me.username,
        title: `ยกเลิกประชุม: ${full.title}`,
        body: `${me.display_name || me.username} ยกเลิกการประชุมนี้ · เดิม ${whenLine(full)}`,
        level: 'urgent',
      });
    }
    await sql`DELETE FROM meetings WHERE id = ${t.id}`;
    await clearPrecedence(sql, 'meeting', t.id);
  }
  return json({ ok: true, deleted: row.id, removed: targets.map((t) => t.id) });
}

/**
 * Proposing an agenda item.
 *
 * Open to anybody invited, which is the point of it — the people who have to
 * sit through the meeting are the ones who know what it needs to cover. The
 * slot they ask for is a preference, not a promise: the running order is
 * renumbered from one every time it is read, so an item asking for position 3
 * on a two-item agenda lands at the end rather than leaving a hole.
 */
export async function addAgendaItem(sql, me, body, { json, isSecretary = false }) {
  const meetingId = clean(body.meetingId, 64);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${meetingId}`;
  if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);

  const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${meetingId}`;
  if (!canProposeItem(me, invited, row)) return json({ error: 'NOT_INVITED' }, 403);
  if (row.status !== 'planned') return json({ error: 'MEETING_IS_OVER' }, 400);

  /**
   * การประชุมสามัญ: somebody attending proposes, the Pres Team decides.
   *
   * Whoever runs the meeting still adds straight onto the agenda. Everybody
   * else's item goes in as a proposal, and only until Tuesday night.
   */
  const ordinary = row.kind === 'ordinary' && !canEditMeeting(me, row, { isSecretary });
  if (ordinary && !proposalsOpen(toIsoDate(row.meets_on))) {
    return json({ error: 'PROPOSALS_CLOSED', deadlines: ordinaryDeadlines(toIsoDate(row.meets_on)) }, 400);
  }

  const title = clean(body.title, 300);
  if (!title) return json({ error: 'TITLE_REQUIRED' }, 400);

  /**
   * How long it will take, said by the person proposing it.
   *
   * No default. A made-up ten minutes against every item produces a total
   * nobody chose, which is worse than useless when the point of the total is
   * to show an agenda that will not fit in the meeting.
   */
  const minutes = Math.round(Number(body.minutes));
  if (!Number.isFinite(minutes) || minutes <= 0) return json({ error: 'MINUTES_REQUIRED' }, 400);
  if (minutes > 600) return json({ error: 'MINUTES_TOO_LONG' }, 400);

  /**
   * Which standing วาระ it belongs under.
   *
   * Once a meeting uses the committee's five headings, a proposal is a item
   * beneath one of them — 4.2, not a sixth วาระ. Inventing วาระที่ 6 would be
   * wrong in the minutes, so an agenda that HAS headings requires one.
   */
  /**
   * A heading, not merely a top-level row.
   *
   * `kind` is what separates the committee's five standing วาระ from an
   * ordinary item: the headings come from the template and carry their own
   * kind, everything else is 'item'. Asking only whether a row sits at the top
   * would make the FIRST item somebody typed onto a blank agenda into a
   * heading that every later item had to be filed under.
   */
  const heads = await sql`
    SELECT id FROM meeting_agenda
    WHERE meeting_id = ${meetingId} AND parent_id IS NULL AND kind <> 'item'
    ORDER BY slot`;
  const parentId = clean(body.parentId, 64) || null;
  if (parentId && !heads.some((x) => x.id === parentId)) {
    return json({ error: 'NO_SUCH_AGENDA_HEADING' }, 400);
  }
  if (!parentId && heads.length) return json({ error: 'PICK_AN_AGENDA_HEADING' }, 400);

  const [{ next }] = await sql`
    SELECT COALESCE(max(slot), 0) + 1 AS next FROM meeting_agenda
    WHERE meeting_id = ${meetingId}
      AND parent_id IS NOT DISTINCT FROM ${parentId}`;
  const slot = Number(body.slot) > 0 ? Math.round(Number(body.slot)) : Number(next);

  const id = newId('ag');
  const reviewDept = ordinary ? (me.department || null) : null;
  await sql`
    INSERT INTO meeting_agenda (id, meeting_id, slot, title, detail, minutes, priority, proposed_by, parent_id,
                                review_state, review_dept, proposed_at)
    VALUES (${id}, ${meetingId}, ${slot}, ${title}, ${clean(body.detail, 2000)},
            ${minutes},
            ${['low', 'medium', 'high', 'highest'].includes(body.priority) ? body.priority : 'medium'},
            ${me.username}, ${parentId},
            ${ordinary ? 'pending' : 'approved'}, ${reviewDept}, now())`;
  if (!ordinary) return json({ ok: true, id }, 201);

  const reviewers = await reviewersFor(sql, reviewDept, me.username);
  const d = ordinaryDeadlines(toIsoDate(row.meets_on));
  await tellAbout(sql, row, reviewers, {
    actor: me.username,
    title: `วาระเสนอรออนุมัติ · ${row.title}`,
    body: `${me.nickname || me.username} เสนอ "${title}" — ตัดสินได้ถึง ${thaiDay(d.reviewBy)} 23:59 น.`,
  }).catch((e) => console.error('[ordinary] tell reviewers', e));
  return json({ ok: true, id, reviewState: 'pending', reviewers }, 201);
}

const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const THAI_DAYS = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
function thaiDay(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  return `วัน${THAI_DAYS[d.getUTCDay()]}ที่ ${d.getUTCDate()} ${THAI_MONTHS[d.getUTCMonth()]}`;
}

/**
 * The Pres Team's answer to a proposal: approve it onto the agenda, or turn
 * it down with a reason. Either way the proposer hears about it.
 */
export async function reviewAgendaItem(sql, me, body, { json }) {
  const [item] = await sql`SELECT * FROM meeting_agenda WHERE id = ${clean(body.id, 64)}`;
  if (!item) return json({ error: 'NO_SUCH_ITEM' }, 404);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${item.meeting_id}`;
  if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);
  const meetsOn = toIsoDate(row.meets_on);
  const admin = me.access === 'admin' || me.access === 'coadmin';
  const state = item.review_state || 'approved';
  if (state !== 'pending' && !(admin && state === 'expired')) return json({ error: 'ALREADY_DECIDED' }, 409);

  const reviewers = await reviewersFor(sql, item.review_dept, item.proposed_by);
  if (!mayReview(me, item, reviewers, meetsOn)) {
    return json({ error: reviewers.includes(me.username) ? 'REVIEW_CLOSED' : 'NOT_REVIEWER' }, 403);
  }
  const approve = body.approve === true || body.decision === 'approve';
  const note = clean(body.note, 500);
  if (!approve && !note) return json({ error: 'REASON_REQUIRED' }, 400);

  const [done] = await sql`
    UPDATE meeting_agenda SET review_state = ${approve ? 'approved' : 'rejected'},
           reviewed_by = ${me.username}, reviewed_at = now(), review_note = ${note}
    WHERE id = ${item.id} AND review_state = ${state}
    RETURNING id`;
  if (!done) return json({ error: 'ALREADY_DECIDED' }, 409);

  await tellAbout(sql, row, [item.proposed_by], {
    actor: me.username,
    title: approve ? `วาระที่เสนอผ่านแล้ว · ${row.title}` : `วาระที่เสนอไม่ผ่าน · ${row.title}`,
    body: approve
      ? `"${item.title}" ได้รับอนุมัติเข้าระเบียบวาระการประชุม${note ? ` — ${note}` : ''}`
      : `"${item.title}" ไม่ผ่านการพิจารณา — ${note}`,
  }).catch((e) => console.error('[ordinary] tell proposer', e));
  return json({ ok: true, reviewState: approve ? 'approved' : 'rejected' });
}

/**
 * Proposals nobody decided by Wednesday night. Run hourly from api/cron.js;
 * each is marked once (the UPDATE … WHERE pending makes it so) and its
 * proposer told.
 */
export async function expireAgendaProposals(sql, now = new Date()) {
  const rows = await sql`
    SELECT a.id, a.title, a.proposed_by, m.id AS meeting_id, m.title AS meeting_title, m.meets_on
    FROM meeting_agenda a JOIN meetings m ON m.id = a.meeting_id
    WHERE a.review_state = 'pending'`;
  let expired = 0;
  for (const r of rows) {
    const d = ordinaryDeadlines(toIsoDate(r.meets_on));
    if (!d || now.getTime() <= new Date(d.reviewUntil).getTime()) continue;
    const [hit] = await sql`
      UPDATE meeting_agenda SET review_state = 'expired', reviewed_at = now()
      WHERE id = ${r.id} AND review_state = 'pending' RETURNING id`;
    if (!hit) continue;
    expired += 1;
    await tellAbout(sql, { id: r.meeting_id }, [r.proposed_by], {
      actor: null,
      title: `วาระที่เสนอไม่ผ่าน · ${r.meeting_title}`,
      body: `"${r.title}" ไม่ได้รับการพิจารณาภายในวันพุธ 23:59 น. จึงไม่ได้เข้าระเบียบวาระ`,
    }).catch((e) => console.error('[ordinary] tell expired', e));
  }
  return { expired };
}

/**
 * What one person may see of each meeting's proposals: the proposer, the
 * reviewers of that ฝ่าย, and whoever runs the meeting. Everybody else sees
 * the approved agenda only.
 */
export async function proposalLens(sql) {
  const map = await oversight(sql);
  const admins = (await sql`SELECT username FROM users WHERE access = 'admin' AND active = true AND suspended = false`)
    .map((r) => r.username);
  return (me, meeting, mayEdit) => {
    const agenda = [];
    for (const a of meeting.agenda || []) {
      if (a.reviewState === 'approved') { agenda.push(a); continue; }
      const reviewers = reviewersFrom(map, admins, a.reviewDept, a.proposedBy);
      const review = mayReview(me, a, reviewers, meeting.meetsOn);
      if (!(mayEdit || review || a.proposedBy === me.username || reviewers.includes(me.username))) continue;
      agenda.push({ ...a, reviewers, mayReview: review && (a.reviewState === 'pending'
        || (a.reviewState === 'expired' && (me.access === 'admin' || me.access === 'coadmin'))) });
    }
    return { ...meeting, agenda };
  };
}

export async function editAgendaItem(sql, me, body, { isSecretary, json }) {
  const [item] = await sql`SELECT * FROM meeting_agenda WHERE id = ${clean(body.id, 64)}`;
  if (!item) return json({ error: 'NO_SUCH_ITEM' }, 404);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${item.meeting_id}`;

  /**
   * Your own item, or the organiser's to reorder.
   *
   * The organiser may move and drop items because somebody has to keep the
   * agenda to a length that fits the room booking — but they may not rewrite
   * the wording of somebody else's proposal into something it was not.
   */
  const proposer = item.proposed_by;
  const mine = proposer === me.username || Boolean(proposer && canAssistPrincipal(me, proposer, 'meetings'));
  const runs = canEditMeeting(me, row, { isSecretary });
  if (!mine && !runs) return json({ error: 'NOT_YOUR_ITEM' }, 403);
  if (!mine && (body.title !== undefined || body.detail !== undefined)) {
    return json({ error: 'CANNOT_REWORD_OTHERS' }, 403);
  }

  /**
   * การประชุมสามัญ: what the Pres Team decided on is what stays.
   *
   * Once a proposal has been reviewed, rewording or moving it would put
   * something on the agenda that nobody approved — so from then on only
   * whoever runs the meeting may touch it. While it is still pending the
   * proposer may tidy it, but only until proposals close.
   */
  if (row?.kind === 'ordinary' && !runs) {
    const state = item.review_state || 'approved';
    if (state !== 'pending') return json({ error: 'ITEM_ALREADY_REVIEWED' }, 403);
    const meetsOn = toIsoDate(row.meets_on);
    if (!proposalsOpen(meetsOn)) {
      return json({ error: 'PROPOSALS_CLOSED', deadlines: ordinaryDeadlines(meetsOn) }, 400);
    }
  }

  /**
   * Moving an item lands it exactly where it was put.
   *
   * The running order breaks ties on age, which is right for a NEW proposal —
   * two people asking for slot 3 should not fight over it — but wrong for an
   * explicit move: dragging an item to position 2 and watching it settle at 3
   * is the kind of thing that makes people stop trusting a page. So everything
   * from the target position down is pushed along first, leaving the slot the
   * item was moved to genuinely empty.
   */
  let movedTo = null;
  if (body.slot !== undefined) {
    /**
     * Moving an item lands it exactly where it was put.
     *
     * Nudging everything below the target along looks right and is not: the
     * item being moved is still in the list, so "move to 2" could leave it at
     * 1, and the nudge crossed into other headings because slots are numbered
     * within a วาระ, not across the agenda. So the item is taken out of its
     * siblings, put back at the position asked for, and the whole short list
     * renumbered from one.
     */
    const want = Math.max(1, Math.round(Number(body.slot) || 1));
    const siblings = await sql`
      SELECT id FROM meeting_agenda
      WHERE meeting_id = ${item.meeting_id}
        AND parent_id IS NOT DISTINCT FROM ${item.parent_id}
        AND id <> ${item.id}
      ORDER BY slot, created_at`;

    const order = siblings.map((x) => x.id);
    order.splice(Math.min(want - 1, order.length), 0, item.id);
    for (let i = 0; i < order.length; i += 1) {
      await sql`UPDATE meeting_agenda SET slot = ${i + 1} WHERE id = ${order[i]}`;
    }
    movedTo = order.indexOf(item.id) + 1;
  }

  await sql`
    UPDATE meeting_agenda SET
      title    = COALESCE(${body.title === undefined ? null : clean(body.title, 300)}, title),
      detail   = COALESCE(${body.detail === undefined ? null : clean(body.detail, 2000)}, detail),
      slot     = COALESCE(${movedTo}, slot),
      minutes  = COALESCE(${body.minutes === undefined ? null : Math.max(0, Math.min(600, Math.round(Number(body.minutes) || 0)))}, minutes),
      priority = COALESCE(${['low', 'medium', 'high', 'highest'].includes(body.priority) ? body.priority : null}, priority)
    WHERE id = ${item.id}`;
  return json({ ok: true, id: item.id });
}

export async function removeAgendaItem(sql, me, id, { isSecretary, json }) {
  const [item] = await sql`SELECT * FROM meeting_agenda WHERE id = ${clean(id, 64)}`;
  if (!item) return json({ error: 'NO_SUCH_ITEM' }, 404);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${item.meeting_id}`;
  if (!canRemoveItem(me, row, item, { isSecretary })) return json({ error: 'NOT_YOUR_ITEM' }, 403);
  await sql`DELETE FROM meeting_agenda WHERE id = ${item.id}`;
  return json({ ok: true, deleted: item.id });
}

// ---------------------------------------------------------------------------
// Papers attached to a meeting
// ---------------------------------------------------------------------------

/**
 * Three megabytes, for the same reason the documents side uses it.
 *
 * The file travels base64-encoded, which inflates it by a third, and the
 * platform refuses a request body over about 4.5 MB. Saying so here, with the
 * limit in the answer, beats a request that dies halfway with no explanation.
 */
const MAX_ATTACHMENT = 3 * 1024 * 1024;

function fromBase64(value, limit) {
  const raw = String(value || '').replace(/^data:[^,]*,/, '');
  if (!raw) return { error: 'EMPTY_FILE' };
  let buffer;
  try { buffer = Buffer.from(raw, 'base64'); } catch { return { error: 'BAD_FILE' }; }
  if (!buffer.length) return { error: 'EMPTY_FILE' };
  if (buffer.length > limit) return { error: 'FILE_TOO_BIG', size: buffer.length, limit };
  return { buffer };
}

/**
 * Attaching a paper to a meeting — a file, or a link to one.
 *
 * A link is written straight down and costs nothing, which is the right answer
 * whenever the document already lives in Drive or a shared folder. A file has
 * to be put somewhere, and where it goes depends on whether the archive account
 * is configured: Drive when it is, and the bytes are then dropped from the
 * database in the same breath rather than kept as a second copy nobody reads.
 * Neon is the fallback, because a committee that has not finished setting up
 * Drive should still be able to attach the agenda to its own meeting.
 */
export async function addAttachment(sql, me, body, { isSecretary, json }) {
  const meetingId = clean(body.meetingId, 64);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${meetingId}`;
  if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);

  const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${meetingId}`;
  // The organiser counts even before the invitations are written, which is the
  // order a meeting is actually created in.
  if (!canAttach(me, invited, row) && !canEditMeeting(me, row, { isSecretary })) {
    return json({ error: 'NOT_INVITED' }, 403);
  }

  /**
   * Which วาระ this paper is for, or none.
   *
   * Checked against THIS meeting's agenda rather than taken on trust: an id
   * from another meeting would file the paper where nobody could see it, and
   * the symptom — "I attached it and it vanished" — is miserable to chase.
   * Anything missing or unrecognised falls back to the meeting as a whole,
   * which is the old behaviour and the safe one.
   */
  const askedAgenda = clean(body.agendaId, 64);
  let agendaId = null;
  if (askedAgenda) {
    const [item] = await sql`
      SELECT id FROM meeting_agenda WHERE id = ${askedAgenda} AND meeting_id = ${meetingId}`;
    if (!item) return json({ error: 'NO_SUCH_AGENDA_ITEM' }, 400);
    agendaId = item.id;
  }

  const id = newId('mf');
  const link = cleanUrl(body.linkUrl);

  if (link) {
    // A link's name is for reading, so it falls back to the host rather than to
    // the whole URL — "drive.google.com" in a list beats 180 characters of it.
    let host = '';
    try { host = new URL(link).hostname.replace(/^www\./, ''); } catch { host = ''; }
    const name = clean(body.name, 200) || host || link.slice(0, 80);
    await sql`
      INSERT INTO meeting_files (id, meeting_id, agenda_id, name, link_url, added_by)
      VALUES (${id}, ${meetingId}, ${agendaId}, ${name}, ${link}, ${me.username})`;
    return json({ ok: true, id, where: 'link', agendaId }, 201);
  }

  if (body.file === undefined) return json({ error: 'NOTHING_TO_ATTACH' }, 400);

  const got = fromBase64(body.file, MAX_ATTACHMENT);
  if (got.error) return json({ error: got.error, limit: got.limit, size: got.size }, 400);

  const name = clean(body.name, 200) || 'attachment';
  const mime = readAttachType(body.mime, name);
  if (!mime) return json({ error: 'FILE_TYPE_NOT_ALLOWED' }, 400);

  await sql`
    INSERT INTO meeting_files (id, meeting_id, agenda_id, name, mime, byte_size, bytes, added_by)
    VALUES (${id}, ${meetingId}, ${agendaId}, ${name}, ${mime}, ${got.buffer.length},
            ${got.buffer}, ${me.username})`;

  /**
   * Straight on to Drive, if there is a Drive to go to.
   *
   * Done after the insert rather than instead of it, so a Drive that is down
   * loses nobody's file — the row exists either way, and a failed upload just
   * means the bytes stay here. An upload that succeeds clears them immediately:
   * unlike a document, which is still being signed and needs a local copy, a
   * meeting paper is finished the moment it arrives.
   */
  if (driveConfigured()) {
    const fileMeta = {
      name,
      mime,
      description: `${row.code || ''} ${row.title || ''}`.trim(),
    };
    let sent = await archiveFile(got.buffer, fileMeta);
    if (!sent.ok && sent.reason === 'DRIVE_TOKEN_EXPIRED' && await refreshDriveToken(sql)) {
      sent = await archiveFile(got.buffer, fileMeta);
    }
    if (sent.ok) {
      await sql`
        UPDATE meeting_files
        SET drive_file_id = ${sent.id}, drive_url = ${sent.url}, drive_public = ${Boolean(sent.public)}, bytes = NULL
        WHERE id = ${id}`;
      return json({ ok: true, id, where: 'drive', url: sent.url, agendaId }, 201);
    }
    // Named rather than swallowed: "the file is attached but the archive did
    // not take it" is a thing she would want to know while it is still true.
    return json({ ok: true, id, where: 'here', driveProblem: sent.reason, agendaId }, 201);
  }

  return json({ ok: true, id, where: 'here', agendaId }, 201);
}

/**
 * Moving a paper to a different วาระ, or back to the meeting as a whole.
 *
 * Needed as much as the choice at upload time: a committee that has been
 * attaching everything to the meeting has a list to sort out, and the
 * alternative is detaching and re-uploading — which for a file held here
 * means losing it and finding it again, and for a Drive copy means a second
 * copy in the archive.
 *
 * `agendaId: null` or an empty string puts it back on the meeting.
 */
export async function moveAttachment(sql, me, body, { isSecretary, json }) {
  const [file] = await sql`SELECT * FROM meeting_files WHERE id = ${clean(body.id, 64)}`;
  if (!file) return json({ error: 'NO_SUCH_FILE' }, 404);

  const [row] = await sql`SELECT * FROM meetings WHERE id = ${file.meeting_id}`;
  /**
   * The same people who may take a paper off may move it: whoever attached
   * it, and whoever runs the meeting. Filing is a lighter act than removing,
   * so nothing stricter is warranted — and anything looser would let one
   * invitee quietly reshuffle another's papers.
   */
  if (!canRemoveAttachment(me, row, file, { isSecretary })) {
    return json({ error: 'NOT_YOUR_FILE' }, 403);
  }

  const asked = clean(body.agendaId, 64);
  let agendaId = null;
  if (asked) {
    const [item] = await sql`
      SELECT id FROM meeting_agenda WHERE id = ${asked} AND meeting_id = ${file.meeting_id}`;
    if (!item) return json({ error: 'NO_SUCH_AGENDA_ITEM' }, 400);
    agendaId = item.id;
  }

  await sql`UPDATE meeting_files SET agenda_id = ${agendaId} WHERE id = ${file.id}`;
  return json({ ok: true, id: file.id, agendaId });
}

export async function removeAttachment(sql, me, id, { isSecretary, json }) {
  const [file] = await sql`SELECT * FROM meeting_files WHERE id = ${clean(id, 64)}`;
  if (!file) return json({ error: 'NO_SUCH_FILE' }, 404);
  const [row] = await sql`SELECT * FROM meetings WHERE id = ${file.meeting_id}`;
  if (!canRemoveAttachment(me, row, file, { isSecretary })) {
    return json({ error: 'NOT_YOUR_FILE' }, 403);
  }

  /**
   * The row goes; the copy in Drive stays.
   *
   * Deliberate. Detaching a paper from a meeting is a tidying-up action people
   * take without much thought, and it must not quietly destroy the committee's
   * only copy of a document. The archive is a record; this list is a pointer
   * into it.
   */
  await sql`DELETE FROM meeting_files WHERE id = ${file.id}`;
  return json({ ok: true, deleted: file.id, keptInDrive: Boolean(file.drive_url) });
}

/**
 * Handing one attachment back.
 *
 * Only for files still held here — a Drive copy and a pasted link are both
 * opened directly by the page. `content-disposition: attachment` and a
 * nosniff header are not decoration: these are bytes somebody else uploaded,
 * and the one thing that must never happen is the browser deciding to render
 * one as a page on this origin.
 */
export async function downloadAttachment(sql, me, id, { isSecretary, json }) {
  const [file] = await sql`SELECT * FROM meeting_files WHERE id = ${clean(id, 64)}`;
  if (!file) return json({ error: 'NO_SUCH_FILE' }, 404);

  const [row] = await sql`SELECT * FROM meetings WHERE id = ${file.meeting_id}`;
  if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);
  const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${row.id}`;
  if (!canSeeMeeting(me, row, invited, { isSecretary })) return json({ error: 'NOT_ALLOWED' }, 403);

  if (file.link_url) return json({ error: 'IS_A_LINK', url: file.link_url }, 400);
  if (!file.bytes && file.drive_url) {
    if (file.drive_file_id && !file.drive_public && driveConfigured()) {
      const pub = await makePublic(file.drive_file_id).catch(() => ({ ok: false }));
      if (pub.ok) await sql`UPDATE meeting_files SET drive_public = TRUE WHERE id = ${file.id}`.catch(() => {});
    }
    return json({ error: 'IN_DRIVE', url: file.drive_url }, 410);
  }

  const buffer = Buffer.isBuffer(file.bytes) ? file.bytes : Buffer.from(file.bytes || []);
  if (!buffer.length) return json({ error: 'NO_FILE' }, 404);

  return new Response(buffer, {
    status: 200,
    headers: {
      'content-type': file.mime || 'application/octet-stream',
      'content-length': String(buffer.length),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name || 'attachment')}`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    },
  });
}

/**
 * Answering an invitation — to a meeting, a task, or an event.
 *
 * One function for all three because the rule is the same in each case and
 * writing it three times is how the three drift apart. A reply may be changed
 * as often as somebody likes right up until the meeting starts, because plans
 * change and a stale yes is worse than a late no.
 */
/**
 * Re-apply every standing invitation to the meetings still ahead.
 *
 * Called after a roster sync, which is the only moment the answer can change:
 * somebody joins the committee, somebody is promoted into หัวหน้าทั้งหมด,
 * somebody's account is closed. Meetings already held are left alone — adding
 * a name to last week's attendance would be a lie — and nobody is ever removed
 * here, because a person taken off a circle may still have been at the meeting
 * and may already have replied.
 *
 * Returns how many invitations it added, which the sync report shows.
 */
export async function topUpStandingInvites(sql, people = []) {
  const rows = await sql`
    SELECT id, circles FROM meetings
    WHERE circles IS NOT NULL AND circles <> ''
      AND status = 'planned' AND meets_on >= CURRENT_DATE`;
  if (!rows.length) return 0;

  const ids = [];
  const names = [];
  for (const row of rows) {
    const keys = readCircles(row.circles);
    if (!keys.length) continue;
    for (const username of expandPeople({ circles: keys, people })) {
      ids.push(row.id);
      names.push(username);
    }
  }
  if (!ids.length) return 0;

  const added = await sql`
    INSERT INTO meeting_people (meeting_id, username)
    SELECT x.id, x.u FROM unnest(${ids}::text[], ${names}::text[]) AS x(id, u)
    ON CONFLICT DO NOTHING
    RETURNING username`;
  return added.length;
}

/**
 * Whether a standing circle on this meeting covers one person.
 *
 * The top-up runs on a roster sync, not on every request, so between the two
 * there is a window where somebody is inside the circle and not yet on the
 * list. Rather than leave them staring at NOT_INVITED, the reply route asks
 * this and writes the row itself.
 */
async function standingInvite(sql, row, me) {
  const keys = readCircles(row.circles);
  if (!keys.length) return false;
  const [person] = await sql`SELECT username, access, active, suspended
                             FROM users WHERE username = ${me.username}`;
  if (!person) return false;
  return expandPeople({ circles: keys, people: [person] }).length > 0;
}

export async function replyToInvitation(sql, me, body, { json, forTarget = '' }) {
  const reply = clean(body.reply, 16);
  if (!isReply(reply) || reply === 'invited') return json({ error: 'BAD_REPLY' }, 400);

  const kind = clean(body.kind, 16);
  if (kind === 'meeting') {
    const target = clean(body.onBehalfOf || body.for || forTarget, 64) || me.username;
    if (target !== me.username && !canAssistPrincipal(me, target, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }

    const [row] = await sql`SELECT * FROM meetings WHERE id = ${clean(body.id, 64)}`;
    if (!row) return json({ error: 'NO_SUCH_MEETING' }, 404);
    const [mine] = await sql`SELECT 1 FROM meeting_people
                             WHERE meeting_id = ${row.id} AND username = ${target}`;
    if (!mine && !await standingInvite(sql, row, { username: target })) return json({ error: 'NOT_INVITED' }, 403);
    // Checked before anyone is added: a reply refused as too late must not
    // still put a standing invitee onto the list.
    if (!canReply(row)) return json({ error: 'TOO_LATE_TO_REPLY' }, 400);
    if (!mine) {
      await sql`INSERT INTO meeting_people (meeting_id, username)
                VALUES (${row.id}, ${target}) ON CONFLICT DO NOTHING`;
    }

    const repliedBy = target !== me.username ? me.username : '';
    await sql`UPDATE meeting_people SET reply = ${reply}, replied_at = now(), replied_by = ${repliedBy}
              WHERE meeting_id = ${row.id} AND username = ${target}`;
    return json({ ok: true, reply, username: target, repliedBy });
  }

  if (kind === 'task') {
    const [mine] = await sql`SELECT 1 FROM task_people
                             WHERE task_id = ${clean(body.id, 64)} AND username = ${me.username}`;
    if (!mine) return json({ error: 'NOT_INVITED' }, 403);
    await sql`UPDATE task_people SET reply = ${reply}, replied_at = now()
              WHERE task_id = ${clean(body.id, 64)} AND username = ${me.username}`;
    return json({ ok: true, reply });
  }

  if (kind === 'event') {
    const [mine] = await sql`SELECT 1 FROM event_people
                             WHERE event_id = ${clean(body.id, 64)} AND username = ${me.username}`;
    if (!mine) return json({ error: 'NOT_INVITED' }, 403);
    await sql`UPDATE event_people SET reply = ${reply}, replied_at = now()
              WHERE event_id = ${clean(body.id, 64)} AND username = ${me.username}`;
    return json({ ok: true, reply });
  }

  return json({ error: 'BAD_KIND' }, 400);
}

// ---------------------------------------------------------------------------
// Private Chair Prep & Summary Notes (?do=mtgnote)
// ---------------------------------------------------------------------------

function shapeChairNote(meetingId, principal, row) {
  return {
    meetingId,
    principal,
    prepNote: row?.prep_note || '',
    summaryNote: row?.summary_note || '',
    summarySentAt: row?.summary_sent_at || null,
    updatedBy: row?.updated_by || '',
    updatedAt: row?.updated_at || null,
  };
}

/**
 * STRICT PRIVACY INVARIANT:
 * Only `principal` themselves or an active personal assistant of `principal`
 * with `scopes.meetings === true` may view or edit `(meeting_id, principal)`
 * chair notes. Admins, co-admins, central secretariat, other attendees, and
 * the meeting creator (unless they are `principal` or `principal`'s assistant)
 * receive 403 FORBIDDEN_CHAIR_NOTE.
 */
/**
 * The meeting, if this person may see it — null otherwise, so a meeting they
 * cannot see answers exactly like one that does not exist.
 */
async function visibleMeeting(sql, me, meetingId, isSecretary) {
  const [meeting] = await sql`SELECT * FROM meetings WHERE id = ${meetingId}`;
  if (!meeting) return null;
  const invited = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${meeting.id}`;
  return canSeeMeeting(me, meeting, invited, { isSecretary }) ? meeting : null;
}

export async function handleChairNote(sql, me, request, url, { json, isSecretary = false }) {
  const method = request.method;
  if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) {
    return json({ error: 'METHOD' }, 405);
  }

  const body = method === 'GET' ? {} : await request.json().catch(() => ({}));
  const meetingId = clean(
    method === 'GET'
      ? (url.searchParams.get('id') || url.searchParams.get('meetingId'))
      : (body.meetingId || body.id || url.searchParams.get('id') || url.searchParams.get('meetingId')),
    64,
  );
  if (!meetingId) return json({ error: 'ID_REQUIRED' }, 400);

  const requested = clean(
    method === 'GET'
      ? (url.searchParams.get('principal') || url.searchParams.get('for'))
      : (body.principal || body.for || url.searchParams.get('principal') || url.searchParams.get('for')),
    64,
  );
  if (requested && !actsForOrSelf(me, requested, 'meetings')) {
    return json({ error: 'FORBIDDEN_CHAIR_NOTE' }, 403);
  }

  const meeting = await visibleMeeting(sql, me, meetingId, isSecretary);
  if (!meeting) return json({ error: 'NO_SUCH_MEETING' }, 404);

  const principal = requested
    || (meeting.on_behalf_of && canAssistPrincipal(me, meeting.on_behalf_of, 'meetings')
      ? meeting.on_behalf_of
      : me.username);
  if (!actsForOrSelf(me, principal, 'meetings')) {
    return json({ error: 'FORBIDDEN_CHAIR_NOTE' }, 403);
  }

  if (method === 'GET') {
    const [row] = await sql`
      SELECT * FROM meeting_chair_notes
      WHERE meeting_id = ${meeting.id} AND principal = ${principal}`;
    return json({ ok: true, note: shapeChairNote(meeting.id, principal, row) });
  }

  const [existing] = await sql`
    SELECT * FROM meeting_chair_notes
    WHERE meeting_id = ${meeting.id} AND principal = ${principal}`;
  const prepNote = body.prepNote !== undefined ? clean(body.prepNote, 10000) : (existing?.prep_note || '');
  const summaryNote = body.summaryNote !== undefined ? clean(body.summaryNote, 10000) : (existing?.summary_note || '');
  const markSent = body.markSummarySent === true;

  const [saved] = await sql`
    INSERT INTO meeting_chair_notes (
      meeting_id, principal, prep_note, summary_note, summary_sent_at, updated_by, updated_at
    )
    VALUES (
      ${meeting.id}, ${principal}, ${prepNote}, ${summaryNote},
      ${markSent ? new Date() : null}, ${me.username}, now()
    )
    ON CONFLICT (meeting_id, principal) DO UPDATE SET
      prep_note       = EXCLUDED.prep_note,
      summary_note    = EXCLUDED.summary_note,
      summary_sent_at = CASE WHEN ${markSent} THEN COALESCE(meeting_chair_notes.summary_sent_at, now())
                             ELSE meeting_chair_notes.summary_sent_at END,
      updated_by      = EXCLUDED.updated_by,
      updated_at      = now()
    RETURNING *`;
  return json({ ok: true, note: shapeChairNote(meeting.id, principal, saved) });
}

// ---------------------------------------------------------------------------
// Action Items & 1-Click Task Conversion (?do=mtgaction, ?do=mtgaction-convert)
// ---------------------------------------------------------------------------

const shapeActionItem = (r) => ({
  id: r.id,
  meetingId: r.meeting_id,
  principal: r.principal,
  title: r.title,
  owner: r.owner || '',
  dept: r.dept || '',
  due: r.due || '',
  taskId: r.task_id || '',
  done: Boolean(r.done),
  createdBy: r.created_by || '',
  createdAt: r.created_at,
});

export async function handleActionItems(sql, me, request, url, { json, isSecretary = false }) {
  const method = request.method;
  if (method === 'GET') {
    const meetingId = clean(url.searchParams.get('id') || url.searchParams.get('meetingId'), 64);
    if (!meetingId) return json({ error: 'ID_REQUIRED' }, 400);
    const requested = clean(url.searchParams.get('principal') || url.searchParams.get('for'), 64);
    if (requested && !actsForOrSelf(me, requested, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }
    const meeting = await visibleMeeting(sql, me, meetingId, isSecretary);
    if (!meeting) return json({ error: 'NO_SUCH_MEETING' }, 404);
    const principal = requested
      || (meeting.on_behalf_of && canAssistPrincipal(me, meeting.on_behalf_of, 'meetings')
        ? meeting.on_behalf_of
        : me.username);
    if (!actsForOrSelf(me, principal, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }
    const rows = await sql`
      SELECT * FROM meeting_action_items
      WHERE meeting_id = ${meeting.id} AND principal = ${principal}
      ORDER BY created_at ASC, id ASC`;
    return json({ ok: true, items: rows.map(shapeActionItem) });
  }

  if (method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const meetingId = clean(
      body.meetingId || body.id || url.searchParams.get('id') || url.searchParams.get('meetingId'),
      64,
    );
    if (!meetingId) return json({ error: 'ID_REQUIRED' }, 400);
    const requested = clean(
      body.principal || body.for || url.searchParams.get('principal') || url.searchParams.get('for'),
      64,
    );
    if (requested && !actsForOrSelf(me, requested, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }
    const meeting = await visibleMeeting(sql, me, meetingId, isSecretary);
    if (!meeting) return json({ error: 'NO_SUCH_MEETING' }, 404);
    const principal = requested
      || (meeting.on_behalf_of && canAssistPrincipal(me, meeting.on_behalf_of, 'meetings')
        ? meeting.on_behalf_of
        : me.username);
    if (!actsForOrSelf(me, principal, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }

    const title = clean(body.title, 200);
    if (!title) return json({ error: 'TITLE_REQUIRED' }, 400);
    const owner = clean(body.owner, 64);
    const dept = clean(body.dept ?? body.department, 32);
    const due = cleanDate(body.due) || clean(body.due, 32);
    const id = newId('ma');

    const [saved] = await sql`
      INSERT INTO meeting_action_items (id, meeting_id, principal, title, owner, dept, due, created_by)
      VALUES (${id}, ${meeting.id}, ${principal}, ${title}, ${owner}, ${dept}, ${due}, ${me.username})
      RETURNING *`;
    return json({ ok: true, item: shapeActionItem(saved) }, 201);
  }

  if (method === 'PATCH' || method === 'PUT') {
    const body = await request.json().catch(() => ({}));
    const id = clean(body.id || url.searchParams.get('id'), 64);
    if (!id) return json({ error: 'ID_REQUIRED' }, 400);
    const [existing] = await sql`SELECT * FROM meeting_action_items WHERE id = ${id}`;
    if (!existing) return json({ error: 'NO_SUCH_ACTION_ITEM' }, 404);
    if (!actsForOrSelf(me, existing.principal, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }

    const nextTitle = body.title !== undefined ? clean(body.title, 200) : existing.title;
    if (!nextTitle) return json({ error: 'TITLE_REQUIRED' }, 400);
    const nextOwner = body.owner !== undefined ? clean(body.owner, 64) : existing.owner;
    const nextDept = (body.dept !== undefined || body.department !== undefined)
      ? clean(body.dept ?? body.department, 32)
      : existing.dept;
    const nextDue = body.due !== undefined ? (cleanDate(body.due) || clean(body.due, 32)) : existing.due;
    const nextDone = body.done !== undefined ? Boolean(body.done) : Boolean(existing.done);

    const [updated] = await sql`
      UPDATE meeting_action_items SET
        title = ${nextTitle},
        owner = ${nextOwner},
        dept  = ${nextDept},
        due   = ${nextDue},
        done  = ${nextDone}
      WHERE id = ${id}
      RETURNING *`;
    return json({ ok: true, item: shapeActionItem(updated) });
  }

  if (method === 'DELETE') {
    const body = await request.json().catch(() => ({}));
    const id = clean(url.searchParams.get('id') || body.id, 64);
    if (!id) return json({ error: 'ID_REQUIRED' }, 400);
    const [existing] = await sql`SELECT * FROM meeting_action_items WHERE id = ${id}`;
    if (!existing) return json({ error: 'NO_SUCH_ACTION_ITEM' }, 404);
    if (!actsForOrSelf(me, existing.principal, 'meetings')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }
    await sql`DELETE FROM meeting_action_items WHERE id = ${id}`;
    return json({ ok: true, deleted: id });
  }

  return json({ error: 'METHOD' }, 405);
}

export async function convertActionItem(sql, me, body, { json, isSecretary = false }) {
  const id = clean(body.id, 64);
  if (!id) return json({ error: 'ID_REQUIRED' }, 400);
  const [item] = await sql`SELECT * FROM meeting_action_items WHERE id = ${id}`;
  if (!item) return json({ error: 'NO_SUCH_ACTION_ITEM' }, 404);
  if (!actsForOrSelf(me, item.principal, 'meetings')) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }

  if (item.task_id) {
    const [existingTask] = await sql`SELECT id FROM tasks WHERE id = ${item.task_id}`;
    if (existingTask) {
      return json({ error: 'ALREADY_CONVERTED', taskId: item.task_id }, 409);
    }
  }

  const meeting = await visibleMeeting(sql, me, item.meeting_id, isSecretary);
  if (!meeting) return json({ error: 'NO_SUCH_MEETING' }, 404);
  const [principalRow] = await sql`SELECT username, department FROM users WHERE username = ${item.principal}`;

  const rawOwner = clean(body.owner || body.assignee || item.owner, 64);
  let assignee = item.principal;
  if (rawOwner) {
    const [who] = await sql`
      SELECT username FROM users WHERE lower(username) = ${rawOwner.toLowerCase()} AND active = true LIMIT 1`;
    assignee = who ? who.username : rawOwner;
  }

  const rawDept = clean(body.dept ?? body.department ?? item.dept, 32);
  const department = (rawDept && isDepartment(rawDept) ? rawDept : null)
    || meeting.department
    || principalRow?.department
    || null;
  const dueDate = cleanDate(body.due ?? item.due);
  const taskId = newId('t');
  const title = clean(item.title, 200);
  const description = meeting.code
    ? `จากมติการประชุม ${meeting.code}: ${meeting.title}`
    : `จากมติการประชุม: ${meeting.title}`;

  const [taskRow] = await sql`
    INSERT INTO tasks (
      id, code, title, description, due_date, due_time, status, priority,
      department, unit, created_by, on_behalf_of, notify, start_date, space_id
    )
    VALUES (
      ${taskId}, 'T' || code_pad(nextval('task_code_seq')),
      ${title}, ${description}, ${dueDate}, ${null},
      ${'todo'}, ${'medium'}, ${department}, ${null},
      ${me.username}, ${item.principal}, ${'created,7d,24h,due'}, ${null}, ${meeting.space_id || null}
    )
    RETURNING *`;

  await sql`
    INSERT INTO task_people (task_id, username, via)
    VALUES (${taskId}, ${assignee}, 'named')
    ON CONFLICT DO NOTHING`;

  if (assignee !== item.principal) {
    await sql`
      INSERT INTO task_viewers (task_id, username, added_by)
      VALUES (${taskId}, ${item.principal}, ${me.username})
      ON CONFLICT DO NOTHING`;
  }

  const linkId = newId('l');
  const linkUrl = `#/events/m_${meeting.id}`;
  const linkLabel = clean(meeting.code ? `${meeting.code} · ${meeting.title}` : meeting.title, 120);
  await sql`
    INSERT INTO task_links (id, task_id, part_id, url, label, kind, added_by)
    VALUES (${linkId}, ${taskId}, ${null}, ${linkUrl}, ${linkLabel}, ${'meeting'}, ${me.username})`;

  const [updatedItem] = await sql`
    UPDATE meeting_action_items SET task_id = ${taskId} WHERE id = ${item.id} RETURNING *`;

  const recipients = [...new Set([assignee, ...(await notifyAssistantsOf(sql, assignee, 'tasks'))])]
    .filter((u) => u && u !== me.username);
  if (recipients.length) {
    const { loud, quiet } = await sortRecipients(sql, recipients, {
      category: 'task_named', scope: 'task', id: taskId,
    });
    const targets = loud.concat(quiet);
    if (targets.length) {
      const idFor = {};
      for (const u of targets) idFor[u] = newId('n');
      const notifBody = `${me.display_name || me.username} มอบหมายงานจากมติการประชุม`;
      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        SELECT i, u, ${taskId}, ${'created'}, ${title}, ${notifBody}
        FROM unnest(${targets.map((u) => idFor[u])}::text[], ${targets}::text[]) AS t(i, u)`;
      if (loud.length) {
        try {
          await sendToMany(sql, loud, (username) => ({
            id: idFor[username],
            taskId,
            title,
            body: notifBody,
            level: 'normal',
            tag: `task-${taskId}`,
          }));
        } catch (error) {
          console.error('[meetings] action convert push failed', error);
        }
      }
    }
  }

  const task = {
    id: taskRow.id,
    code: taskRow.code || null,
    title: taskRow.title,
    description: taskRow.description || '',
    dueDate: toIsoDate(taskRow.due_date),
    dueTime: taskRow.due_time || null,
    startDate: toIsoDate(taskRow.start_date),
    doneAt: taskRow.done_at || null,
    spaceId: taskRow.space_id || null,
    status: taskRow.status,
    priority: taskRow.priority || 'medium',
    department: taskRow.department || null,
    unit: taskRow.unit || null,
    createdBy: taskRow.created_by,
    onBehalfOf: taskRow.on_behalf_of || null,
    notify: String(taskRow.notify || '').split(',').filter(Boolean),
    createdAt: taskRow.created_at,
    updatedAt: taskRow.updated_at,
    assignees: [assignee],
    viewers: assignee !== item.principal ? [item.principal] : [],
    links: [{
      id: linkId,
      partId: null,
      url: linkUrl,
      label: linkLabel,
      kind: 'meeting',
      addedBy: me.username,
    }],
  };

  return json({ ok: true, item: shapeActionItem(updatedItem), task });
}

export { canSeeMeeting, canEditMeeting, MEETING_STATUS };
