import { createHash, timingSafeEqual } from 'node:crypto';
import { sortRecipients } from '../lib/notifyprefs.js';
import { getSql, json, noDatabase, hasDatabase, requestUrl, toBuffer } from '../lib/db.js';
import { sendToUser, unreadCount } from '../lib/push.js';
import { assembledEvents, audienceOf } from './events.js';
import { withNode } from '../lib/http.js';
import { lineConfigured, push, pageLink } from '../lib/line.js';
import { flex, listBubble } from '../lib/lineflex.js';
import { sayDate, MARK, PRIORITY_TH, MENU as LINE_MENU } from '../lib/linecmd.js';
import { sweepToDrive } from '../lib/docarchive.js';
import { expireAgendaProposals } from '../lib/meetingstore.js';
import { expireStaleRegistrations } from '../lib/signup.js';
import { syncAllGoogleTasks } from '../lib/googletasks.js';
import { issueExternalInvite } from './documents.js';
import { pendingStep } from '../lib/approval.js';
import { notifyAssistantsOf, normalizeScopes } from '../lib/assistants.js';


/**
 * The reminder run. Vercel's own scheduler calls this at the top of every
 * hour — see `crons` in vercel.json, and README, "Hourly reminders".
 *
 * It used to be poked by cron-job.org, because the free plan allowed a
 * schedule only once a day. That arrangement failed silently on 20 October
 * 2026 and nobody noticed for a month: no deadline reminders, no daily
 * digest, no documents moved to Drive. Vercel's scheduler sends the secret
 * itself and logs every invocation beside the rest of the app, so the next
 * failure is visible in the place somebody is already looking.
 *
 * Reminders are decided on *calendar days in Bangkok*, not on an exact number
 * of hours. That matters: an hourly poke can arrive late, or not at all if the
 * pinger has a hiccup, and an exact-hours rule would silently skip that
 * reminder forever. Day-based rules still fire on the next run that happens,
 * and `reminders_sent` guarantees each person hears about each thing once.
 */

const TZ = 'Asia/Bangkok';

/** Today's calendar date in Bangkok, as YYYY-MM-DD. */
function todayInBangkok(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function hourInBangkok(now = new Date()) {
  return Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(now),
  );
}

const daysBetween = (fromIso, toIso) =>
  Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);

const toIsoDate = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0'),
  ].join('-');
};

/**
 * The reminder ladder.
 *
 * It used to be 7 days, 1 day, and the day itself — and nothing else, ever.
 * A task due in four days got silence, and a task that went past its deadline
 * got silence too, which is exactly the moment somebody needs telling. Three
 * days and an overdue notice close both gaps.
 */
const MESSAGES = {
  '7d': { th: 'ครบกำหนดในอีก 7 วัน', en: 'Due in 7 days' },
  '3d': { th: 'ครบกำหนดในอีก 3 วัน', en: 'Due in 3 days' },
  '24h': { th: 'ครบกำหนดพรุ่งนี้', en: 'Due tomorrow' },
  due: { th: 'ครบกำหนดวันนี้', en: 'Due today' },
  overdue: { th: 'เลยกำหนดแล้ว', en: 'Now overdue' },
};

/** An event is not due — it happens. The wording follows. */
/**
 * Every reminder window an event can be in.
 *
 * '3d' was missing while the code that picks a window could produce it, so an
 * event exactly three days away threw a TypeError — and because that happened
 * inside the one loop the whole hourly run shares, it took every other
 * reminder down with it. Nobody got anything that hour, for any task, and the
 * only sign was a failed cron nobody was watching.
 */
/** The three windows before a meeting. */
const MEETING_MESSAGES = {
  '3d': { th: 'ประชุมอีก 3 วัน', en: 'Meeting in 3 days' },
  '1d': { th: 'ประชุมพรุ่งนี้', en: 'Meeting tomorrow' },
  '1h': { th: 'ประชุมอีก 1 ชั่วโมง', en: 'Meeting in an hour' },
};

const EVENT_MESSAGES = {
  '7d': { th: 'อีก 7 วัน', en: 'In 7 days' },
  '3d': { th: 'อีก 3 วัน', en: 'In 3 days' },
  '24h': { th: 'พรุ่งนี้', en: 'Tomorrow' },
  due: { th: 'วันนี้', en: 'Today' },
};

async function handler(request) {
  if (!hasDatabase) return noDatabase();

  /**
   * If a secret is configured it must match, so the endpoint can't be hammered.
   *
   * Two ways in, because two things call this. Vercel's scheduler sends
   * `Authorization: Bearer <CRON_SECRET>` by itself, which is the way that
   * keeps the secret out of any URL. `?key=` stays for a hand-run from a
   * browser and for anything older still pointed at it.
   */
  const secret = process.env.CRON_SECRET || '';
  const isProd = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
  if (!secret && isProd) {
    return json({ error: 'CRON_SECRET_MISSING' }, 503);
  }
  if (secret) {
    const url = requestUrl(request);
    const auth = request.headers.get('authorization') || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const given = bearer || url.searchParams.get('key') || '';
    const digest = (s) => createHash('sha256').update(String(s)).digest();
    if (!given || !timingSafeEqual(digest(given), digest(secret))) {
      return json({ error: 'BAD_KEY' }, 401);
    }
  }

  const { sql, ready } = getSql();
  await ready;

  const today = todayInBangkok();
  const hour = hourInBangkok();
  const created = [];
  // Collected as we go and pushed at the end, so a slow or unreachable push
  // service can never stop a reminder being written to the bell.
  const toPush = [];

  const tasks = await sql`
    SELECT * FROM tasks
    WHERE due_date IS NOT NULL AND status <> 'done'`;

  for (const task of tasks) {
    const due = toIsoDate(task.due_date);
    if (!due) continue;

    const days = daysBetween(today, due);
    const wants = String(task.notify || '').split(',');

    let kind = null;
    if (days === 7) kind = '7d';
    else if (days === 3) kind = '3d';
    else if (days === 1) kind = '24h';
    else if (days === 0) kind = 'due';
    else if (days < 0) kind = 'overdue';
    if (!kind) continue;

    /**
     * A task that has gone past its deadline is told once, on the first run
     * after the day turns, and then left alone. Nagging every hour about the
     * same late task would train people to ignore the bell, which costs more
     * than the late task does.
     *
     * It is also not opt-out: somebody who switched off the advance warnings
     * still needs to know when they have missed something.
     */
    if (kind !== 'overdue' && !wants.includes(kind)) continue;

    /**
     * A task due today at a set time waits until that hour before its final
     * reminder — otherwise a 6 pm deadline pings people at 1 am.
     * With no time set, it goes out from 8 am.
     */
    if (kind === 'due') {
      const dueHour = task.due_time ? Number(String(task.due_time).slice(0, 2)) : 8;
      if (hour < dueHour) continue;
    }

    const people = await sql`SELECT username FROM task_people WHERE task_id = ${task.id}`;
    // Each person's own setting for reminders, or for this one task.
    const heard = await sortRecipients(sql, people.map((p) => p.username),
      { category: 'task_reminder', scope: 'task', id: task.id });

    for (const { username } of people) {
      const [already] = await sql`
        SELECT 1 FROM reminders_sent
        WHERE task_id = ${task.id} AND username = ${username} AND kind = ${kind}`;
      if (already) continue;

      /**
       * Switched off means nothing — except that a missed deadline still
       * lands in the bell, quietly. Somebody who silenced the countdown has
       * not asked to be kept from finding out they are late.
       */
      const silenced = heard.off.includes(username);
      if (silenced && kind !== 'overdue') {
        await sql`INSERT INTO reminders_sent (task_id, username, kind)
                  VALUES (${task.id}, ${username}, ${kind}) ON CONFLICT DO NOTHING`;
        continue;
      }

      const when = task.due_time ? `${due} ${task.due_time}` : due;
      const id = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        VALUES (${id}, ${username}, ${task.id}, ${kind}, ${task.title},
                ${`${MESSAGES[kind].th} / ${MESSAGES[kind].en} — ${when}`})`;
      await sql`
        INSERT INTO reminders_sent (task_id, username, kind)
        VALUES (${task.id}, ${username}, ${kind}) ON CONFLICT DO NOTHING`;

      created.push({ task: task.id, username, kind });
      if (heard.loud.includes(username)) toPush.push({
        username,
        id,
        taskId: task.id,
        title: task.title,
        when,
        kind,
        // A deadline that has arrived, or has been missed, is worth
        // interrupting someone for; a reminder a week out is not.
        level: kind === 'due' || kind === 'overdue' ? 'urgent' : 'normal',
      });
    }
  }

  /**
   * Now the phones. Each person's own language is used, because a committee
   * member who set the app to English should not get Thai on their lock screen.
   */
  let pushed = 0;
  for (const item of toPush) {
    const [person] = await sql`SELECT lang FROM users WHERE username = ${item.username}`;
    const lang = person?.lang === 'en' ? 'en' : 'th';
    const result = await sendToUser(sql, item.username, {
      id: item.id,
      taskId: item.taskId,
      title: item.title,
      body: `${MESSAGES[item.kind][lang]} — ${item.when}`,
      level: item.level,
      lang,
      tag: `task-${item.taskId}`,
      unread: await unreadCount(sql, item.username),
    });
    pushed += result.sent;
  }

  /**
   * Events, the same way.
   *
   * They share reminders_sent with tasks — an event id is distinctive enough
   * that the two can never collide — so an event reminds each person once and
   * then stays quiet, exactly like a deadline does.
   */
  const events = await sql`SELECT * FROM events WHERE starts_on >= ${today}::date - 1`;
  const allEvents = await assembledEvents(sql);
  let eventNotices = 0;

  for (const row of events) {
    const event = allEvents.find((e) => e.id === row.id);
    if (!event) continue;

    const days = daysBetween(today, event.startsOn);
    let kind = null;
    if (days === 7) kind = '7d';
    else if (days === 3) kind = '3d';
    else if (days === 1) kind = '24h';
    else if (days === 0) kind = 'due';
    // An event that has happened is not late, it is over — no overdue notice.
    if (!kind || !event.notify.includes(kind)) continue;
    // Belt as well as braces: a window with no wording is skipped rather than
    // allowed to take the rest of the run down with it.
    if (!EVENT_MESSAGES[kind]) continue;

    // A timed event on the day itself waits for a civilised hour rather than
    // waking people at 1am about something at 6pm.
    if (kind === 'due' && hour < 7) continue;

    const when = event.allDay
      ? event.startsOn
      : `${event.startsOn} ${event.startsAt || ''}`.trim();

    const audience = await audienceOf(sql, event);
    const heard = await sortRecipients(sql, audience, { category: 'event', scope: 'event', id: event.id });
    for (const username of audience) {
      const [already] = await sql`
        SELECT 1 FROM reminders_sent
        WHERE task_id = ${event.id} AND username = ${username} AND kind = ${kind}`;
      if (already) continue;
      if (heard.off.includes(username)) {
        await sql`INSERT INTO reminders_sent (task_id, username, kind)
                  VALUES (${event.id}, ${username}, ${kind}) ON CONFLICT DO NOTHING`;
        continue;
      }

      const [person] = await sql`SELECT lang FROM users WHERE username = ${username}`;
      const lang = person?.lang === 'en' ? 'en' : 'th';
      const line = `${EVENT_MESSAGES[kind][lang]} \u00b7 ${when}` +
        (event.place ? ` \u00b7 ${event.place}` : '');

      const id = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        VALUES (${id}, ${username}, ${null}, ${'event'}, ${event.title}, ${line})`;
      await sql`
        INSERT INTO reminders_sent (task_id, username, kind)
        VALUES (${event.id}, ${username}, ${kind}) ON CONFLICT DO NOTHING`;

      eventNotices++;
      if (!heard.loud.includes(username)) continue;   // the bell only
      const result = await sendToUser(sql, username, {
        id,
        title: event.title,
        body: line,
        level: kind === 'due' ? 'urgent' : 'normal',
        lang,
        tag: `event-${event.id}`,
        unread: await unreadCount(sql, username),
      });
      pushed += result.sent;
    }
  }

  /**
   * Meetings.
   *
   * Three windows: three days before, the day before, and an hour before.
   * The first two are counted in whole days like everything else here; the
   * last is counted off the clock, which is the one thing meetings have that
   * events do not — "อีก 1 ชั่วโมง" for a meeting with no time on it would be
   * a lie, so a meeting without a time can only use the day windows.
   *
   * reminders_sent is shared with tasks and events; a meeting id is
   * distinctive enough that the three can never collide.
   */
  const meetingRows = await sql`
    SELECT * FROM meetings
    WHERE status <> 'cancelled' AND meets_on >= ${today}::date AND meets_on <= ${today}::date + 3`;
  let meetingNotices = 0;

  for (const meeting of meetingRows) {
    const on = toIsoDate(meeting.meets_on);
    // An empty string means "none, please" — `|| '1d,1h'` would read that as
    // "nothing set" and remind everybody anyway.
    const wants = String(meeting.notify ?? '1d,1h').split(',').filter(Boolean);
    const days = daysBetween(today, on);

    let kind = null;
    if (days === 3) kind = '3d';
    else if (days === 1) kind = '1d';
    else if (days === 0 && meeting.meets_at) {
      // The hour before, in whole hours: this runs hourly, so "an hour before"
      // means the run that lands in the hour before it starts.
      const startsIn = Number(String(meeting.meets_at).slice(0, 2)) - hour;
      if (startsIn === 1) kind = '1h';
    }
    if (!kind || !wants.includes(kind)) continue;
    /**
     * A day-before notice at 2am helps nobody; it waits for the morning.
     *
     * CRON_QUIET_HOURS=off lifts it, which is how the tests check the day
     * windows at whatever hour they happen to run — the alternative was a
     * suite that passed in the afternoon and failed after midnight.
     */
    if (kind !== '1h' && hour < 7 &&
        String(process.env.CRON_QUIET_HOURS || '').toLowerCase() !== 'off') continue;
    if (!MEETING_MESSAGES[kind]) continue;

    const invited = await sql`SELECT username, reply FROM meeting_people WHERE meeting_id = ${meeting.id}`;
    const audience = invited.map((r) => r.username);
    if (!audience.length) continue;
    const heard = await sortRecipients(sql, audience, {
      category: 'meeting', scope: 'meeting', id: meeting.id,
    });

    for (const username of audience) {
      const [already] = await sql`
        SELECT 1 FROM reminders_sent
        WHERE task_id = ${meeting.id} AND username = ${username} AND kind = ${kind}`;
      if (already) continue;
      if (heard.off.includes(username)) {
        await sql`INSERT INTO reminders_sent (task_id, username, kind)
                  VALUES (${meeting.id}, ${username}, ${kind}) ON CONFLICT DO NOTHING`;
        continue;
      }

      const [person] = await sql`SELECT lang FROM users WHERE username = ${username}`;
      const lang = person?.lang === 'en' ? 'en' : 'th';
      const when = `${on}${meeting.meets_at ? ` ${meeting.meets_at} \u0e19.` : ''}`;
      const line = `${MEETING_MESSAGES[kind][lang]} \u00b7 ${when}` +
        (meeting.place ? ` \u00b7 ${meeting.place}` : '');

      const id = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        VALUES (${id}, ${username}, ${null}, ${'meeting'}, ${meeting.title}, ${line})`;
      await sql`
        INSERT INTO reminders_sent (task_id, username, kind)
        VALUES (${meeting.id}, ${username}, ${kind}) ON CONFLICT DO NOTHING`;

      meetingNotices++;
      if (!heard.loud.includes(username)) continue;   // the bell only
      const result = await sendToUser(sql, username, {
        id,
        title: meeting.title,
        body: line,
        level: kind === '1h' ? 'urgent' : 'normal',
        lang,
        tag: `meeting-${meeting.id}`,
        unread: await unreadCount(sql, username),
      });
      pushed += result.sent;
    }

    // CC active `meetings`-scoped assistants for non-declined principals (deduped via reminders_sent).
    const audienceSet = new Set(audience);
    const declinedSet = new Set(invited.filter((r) => r.reply === 'declined').map((r) => r.username));
    const ccSources = [...new Set([
      ...invited.filter((r) => r.reply !== 'declined').map((r) => r.username),
      ...(meeting.on_behalf_of && !declinedSet.has(meeting.on_behalf_of) ? [meeting.on_behalf_of] : []),
    ])];
    const ccMap = new Map();
    for (const principalUsername of ccSources) {
      const assistants = await notifyAssistantsOf(sql, principalUsername, 'meetings');
      for (const assistant of assistants) {
        if (audienceSet.has(assistant)) continue;
        if (!ccMap.has(assistant)) ccMap.set(assistant, new Set());
        ccMap.get(assistant).add(principalUsername);
      }
    }
    const ccAssistants = [...ccMap.keys()];
    if (ccAssistants.length) {
      const ccKind = `${kind}-cc`;
      const pUsernames = [...new Set([...ccMap.values()].flatMap((s) => [...s]))];
      const pRows = pUsernames.length
        ? await sql`SELECT username, display_name, nickname FROM users WHERE username = ANY(${pUsernames}::text[])`
        : [];
      const pNameByUser = new Map(pRows.map((u) => [u.username, u.display_name || u.nickname || u.username]));
      const heardCc = await sortRecipients(sql, ccAssistants, {
        category: 'meeting', scope: 'meeting', id: meeting.id,
      });

      for (const assistant of ccAssistants) {
        const [alreadyCc] = await sql`
          SELECT 1 FROM reminders_sent
          WHERE task_id = ${meeting.id} AND username = ${assistant} AND kind IN (${kind}, ${ccKind})
          LIMIT 1`;
        if (alreadyCc) continue;
        if (heardCc.off.includes(assistant)) {
          await sql`INSERT INTO reminders_sent (task_id, username, kind)
                    VALUES (${meeting.id}, ${assistant}, ${ccKind}) ON CONFLICT DO NOTHING`;
          continue;
        }

        const [person] = await sql`SELECT lang FROM users WHERE username = ${assistant}`;
        const lang = person?.lang === 'en' ? 'en' : 'th';
        const pNames = [...ccMap.get(assistant)].map((u) => pNameByUser.get(u) || u).join(', ');
        const ccPrefix = lang === 'en' ? `For ${pNames}` : `สำหรับ ${pNames}`;
        const when = `${on}${meeting.meets_at ? ` ${meeting.meets_at} \u0e19.` : ''}`;
        const line = `${ccPrefix} \u00b7 ${MEETING_MESSAGES[kind][lang]} \u00b7 ${when}` +
          (meeting.place ? ` \u00b7 ${meeting.place}` : '');

        const id = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        await sql`
          INSERT INTO notifications (id, username, task_id, kind, title, body)
          VALUES (${id}, ${assistant}, ${null}, ${'meeting'}, ${meeting.title}, ${line})`;
        await sql`
          INSERT INTO reminders_sent (task_id, username, kind)
          VALUES (${meeting.id}, ${assistant}, ${ccKind}) ON CONFLICT DO NOTHING`;

        meetingNotices++;
        if (!heardCc.loud.includes(assistant)) continue;
        const result = await sendToUser(sql, assistant, {
          id,
          title: meeting.title,
          body: line,
          level: kind === '1h' ? 'urgent' : 'normal',
          lang,
          tag: `meeting-${meeting.id}`,
          url: '/#/work',
          unread: await unreadCount(sql, assistant),
        });
        pushed += result.sent;
      }
    }
  }

  /**
   * 1h Principal Appointment Reminder: upcoming appointments starting within
   * the next ~1-2 hours (Bangkok timezone), notifying host + active `schedule`
   * assistants via Bell + Web Push (`desk` category), idempotent per appointment.
   */
  const apptRes = await sendAppointmentReminders(sql);
  const appointmentReminders = apptRes.notices;
  pushed += apptRes.pushed;

  /**
   * 18h Post-Meeting Summary SLA Reminder: meetings ended 18h-72h ago where
   * executive/head/principal participants (or organizers with active meetings
   * assistants) have no `summary_sent_at` in `meeting_chair_notes`.
   */
  const slaRes = await sendPostMeetingSummarySlaReminders(sql, today);
  const summarySlaReminders = slaRes.notices;
  pushed += slaRes.pushed;

  /**
   * The LINE digest — the only message this app ever pays for.
   *
   * One message per person, addressed to that person's own LINE account,
   * listing only their own work. Never a broadcast: a broadcast would go to
   * everyone who ever added the account, would tell people about work that is
   * not theirs, and would cost the same per recipient anyway.
   */
  const digest = await sendDigests(sql, today);

  // Catch-up archive for any finished documents or meeting papers still held
  // in Postgres (new uploads and completed signatures already archive immediately).
  // Recorded in meta (drive_last_sweep) so the admin page can say why
  // nothing moved, not just that nothing did.
  const sweep = await sweepToDrive(sql, { budgetMs: 15_000 });
  const archive = sweep.documents;
  const paperArchive = sweep.meetingFiles;

  // Keep the roster current, and tidy up expired sessions while we're here.
  const roster = null; // members live in this app's database only
  await sql`DELETE FROM sessions WHERE expires_at < now()`;

  /**
   * A record that this run happened.
   *
   * Without it, "notifications are not arriving" is unanswerable from inside
   * the app — nobody can tell the difference between nothing being due and
   * nothing ever calling this endpoint. The admin page reads it and says which
   * it is.
   */
  let googleTasks = { users: 0, pushed: 0, pulled: 0 };
  try {
    googleTasks = await syncAllGoogleTasks(sql);
  } catch (err) {
    console.error('[cron] google tasks sync failed:', err?.message || err);
  }

  // Clean up any abandoned chunked PDF uploads older than 24 hours & old external rate limit logs.
  await sql`DELETE FROM doc_upload_parts WHERE created_at < now() - interval '24 hours'`.catch(() => {});
  await sql`DELETE FROM ext_rate_limits WHERE hit_at < now() - interval '1 hour'`.catch(() => {});
  // Sign-in / sign-up counters past any window, and codes long since dead.
  await sql`DELETE FROM auth_throttle WHERE window_start < now() - interval '1 day'`.catch(() => {});
  await sql`DELETE FROM email_otps WHERE created_at < now() - interval '2 days'`.catch(() => {});
  // No longer written (auth_throttle replaced it); whatever was left goes.
  await sql`DELETE FROM login_attempts WHERE attempted_at < now() - interval '1 day'`.catch(() => {});
  // Unverified sign-ups older than an hour, and requests nobody decided in a week (SEC-7).
  const registrations = await expireStaleRegistrations(sql).catch((err) => ({
    error: String(err?.message || err).slice(0, 120),
  }));

  // External signers: send 1 reminder after 3 days, and expire tokens past 14 days (D5).
  const externalSigners = await sweepExternalSigners(sql).catch((err) => ({
    error: String(err?.message || err).slice(0, 120),
  }));

  // การประชุมสามัญ: proposals nobody decided by Wednesday night.
  const agendaProposals = await expireAgendaProposals(sql).catch((err) => ({
    error: String(err?.message || err).slice(0, 120),
  }));

  await sql`
    INSERT INTO meta (key, value) VALUES ('last_cron', ${new Date().toISOString()})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;

  return json({
    ok: true,
    today,
    hour,
    remindersCreated: created.length,
    created,
    eventNotices,
    meetingNotices,
    appointmentReminders,
    summarySlaReminders,
    pushesSent: pushed,
    line: digest,
    archive,
    paperArchive,
    roster,
    googleTasks,
    externalSigners,
    registrations,
    agendaProposals,
    secured: Boolean(secret),
    // Which scheduler this run came from, so a glance at the answer says
    // whether Vercel's own cron is the thing calling it.
    by: request.headers.get('x-vercel-cron-schedule') ? 'vercel-cron' : 'manual',
    ...(secret ? {} : { warning: 'Set CRON_SECRET in Vercel; its scheduler then signs every run.' }),
  });
}

const EXEC_ROLE_RE = /(?:exec|director|deputy|head|president|chair|ประธาน|รองประธาน|ผู้ช่วยประธาน|หัวหน้าฝ่าย)/i;

function hasPrincipalRole(user) {
  if (!user) return false;
  if (user.access === 'admin' || user.access === 'coadmin') return true;
  if (Boolean(user.is_head)) return true;
  return EXEC_ROLE_RE.test(String(user.position || ''));
}

function formatBangkokStamp(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return { on: '', at: '' };
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  return {
    on: `${parts.year}-${parts.month}-${parts.day}`,
    at: `${parts.hour}:${parts.minute}`,
  };
}

function meetingEndMs(row) {
  const on = toIsoDate(row.meets_on);
  if (!on) return null;
  const norm = (t) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
    return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
  };
  const endsAt = norm(row.ends_at);
  if (endsAt) return Date.parse(`${on}T${endsAt}:00+07:00`);
  const meetsAt = norm(row.meets_at);
  if (meetsAt) return Date.parse(`${on}T${meetsAt}:00+07:00`) + 3600 * 1000;
  return Date.parse(`${on}T23:59:59+07:00`);
}

async function sendAppointmentReminders(sql) {
  const appts = await sql`
    SELECT a.id, a.owner, a.kind, a.title, a.place, a.starts_at, a.ends_at, a.with_user, a.booking_id,
           u.display_name AS owner_display_name, u.nickname AS owner_nickname
    FROM appointments a
    JOIN users u ON u.username = a.owner
    WHERE u.active = TRUE
      AND u.suspended = FALSE
      AND a.starts_at > now()
      AND a.starts_at <= now() + interval '2 hours'
    ORDER BY a.starts_at ASC`;

  let notices = 0;
  let pushed = 0;

  for (const appt of appts) {
    const hostLabel = appt.owner_display_name || appt.owner_nickname || appt.owner;
    const assistants = (await notifyAssistantsOf(sql, appt.owner, 'schedule'))
      .filter((u) => u !== appt.owner && !(appt.booking_id && appt.with_user === u));
    const targets = [...new Set([appt.owner, ...assistants])];
    const heard = await sortRecipients(sql, targets, { category: 'desk' });
    const when = formatBangkokStamp(appt.starts_at);
    const placePart = appt.place ? ` \u00b7 ${appt.place}` : '';

    for (const username of targets) {
      const [already] = await sql`
        SELECT 1 FROM reminders_sent
        WHERE task_id = ${appt.id} AND username = ${username} AND kind = 'appt-1h'`;
      if (already) continue;
      if (heard.off.includes(username)) {
        await sql`INSERT INTO reminders_sent (task_id, username, kind)
                  VALUES (${appt.id}, ${username}, 'appt-1h') ON CONFLICT DO NOTHING`;
        continue;
      }

      const [person] = await sql`SELECT lang FROM users WHERE username = ${username}`;
      const lang = person?.lang === 'en' ? 'en' : 'th';
      const isHost = username === appt.owner;
      const title = isHost
        ? (lang === 'en' ? `Upcoming appointment: ${appt.title}` : `เตือนนัดหมาย: ${appt.title}`)
        : (lang === 'en' ? `Appointment (${hostLabel}): ${appt.title}` : `เตือนนัดหมาย (${hostLabel}): ${appt.title}`);
      const body = isHost
        ? (lang === 'en'
            ? `Starts around ${when.on} ${when.at}${placePart}`
            : `อีก ~1–2 ชม. · ${when.on} ${when.at} น.${placePart}`)
        : (lang === 'en'
            ? `${hostLabel}'s appointment at ${when.on} ${when.at}${placePart}`
            : `นัดหมายของ ${hostLabel} · ${when.on} ${when.at} น.${placePart}`);

      const id = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        VALUES (${id}, ${username}, ${null}, ${'booking'}, ${title}, ${body})`;
      await sql`
        INSERT INTO reminders_sent (task_id, username, kind)
        VALUES (${appt.id}, ${username}, 'appt-1h') ON CONFLICT DO NOTHING`;

      notices++;
      if (!heard.loud.includes(username)) continue;
      const result = await sendToUser(sql, username, {
        id,
        title,
        body,
        level: 'urgent',
        lang,
        tag: `appt-${appt.id}`,
        url: '/#/desk',
        unread: await unreadCount(sql, username),
      });
      pushed += result.sent;
    }
  }
  return { notices, pushed };
}

async function sendPostMeetingSummarySlaReminders(sql, today) {
  const recentMeetings = await sql`
    SELECT * FROM meetings
    WHERE status <> 'cancelled'
      AND meets_on >= ${addDaysIso(today, -4)}::date
      AND meets_on <= ${today}::date`;

  const nowMs = Date.now();
  const minAgeMs = 18 * 3600 * 1000;
  const maxAgeMs = 72 * 3600 * 1000;

  let notices = 0;
  let pushed = 0;

  for (const m of recentMeetings) {
    const endMs = meetingEndMs(m);
    if (endMs === null) continue;
    const ageMs = nowMs - endMs;
    if (ageMs < minAgeMs || ageMs > maxAgeMs) continue;

    const people = await sql`SELECT username, reply FROM meeting_people WHERE meeting_id = ${m.id}`;
    const declinedSet = new Set(people.filter((r) => r.reply === 'declined').map((r) => r.username));
    const nonDeclinedSet = new Set(people.filter((r) => r.reply !== 'declined').map((r) => r.username));
    const candidates = [...new Set([
      ...nonDeclinedSet,
      ...(m.created_by && !declinedSet.has(m.created_by) ? [m.created_by] : []),
      ...(m.on_behalf_of && !declinedSet.has(m.on_behalf_of) ? [m.on_behalf_of] : []),
    ].filter(Boolean))];
    if (!candidates.length) continue;

    const candidateUsers = await sql`
      SELECT username, display_name, nickname, position, access, is_head, lang
      FROM users
      WHERE username = ANY(${candidates}::text[])
        AND active = TRUE
        AND suspended = FALSE`;
    if (!candidateUsers.length) continue;

    const notes = await sql`
      SELECT principal, summary_sent_at
      FROM meeting_chair_notes
      WHERE meeting_id = ${m.id}`;
    const sentPrincipals = new Set(notes.filter((r) => r.summary_sent_at).map((r) => r.principal));

    const uaRows = await sql`
      SELECT ua.principal, ua.assistant, ua.scopes
      FROM user_assistants ua
      JOIN users a ON a.username = ua.assistant
      WHERE ua.principal = ANY(${candidateUsers.map((u) => u.username)}::text[])
        AND ua.active = TRUE
        AND a.active = TRUE
        AND a.suspended = FALSE`;

    const recipientPrincipals = new Map();
    for (const u of candidateUsers) {
      if (sentPrincipals.has(u.username)) continue;
      const myMeetingsAssistants = uaRows.filter(
        (r) => r.principal === u.username && Boolean(normalizeScopes(r.scopes).meetings),
      );
      const hasMeetingsAssistant = myMeetingsAssistants.length > 0;
      const qualifies = u.username === m.on_behalf_of || hasMeetingsAssistant || hasPrincipalRole(u);
      if (!qualifies) continue;

      const targets = hasMeetingsAssistant
        ? myMeetingsAssistants
            .filter((r) => Boolean(normalizeScopes(r.scopes).notify))
            .map((r) => r.assistant)
        : [u.username];

      for (const recipient of targets) {
        if (!recipientPrincipals.has(recipient)) recipientPrincipals.set(recipient, []);
        recipientPrincipals.get(recipient).push(u);
      }
    }

    const recipients = [...recipientPrincipals.keys()];
    if (!recipients.length) continue;

    const heard = await sortRecipients(sql, recipients, {
      category: 'desk', scope: 'meeting', id: m.id,
    });

    for (const recipient of recipients) {
      const [already] = await sql`
        SELECT 1 FROM reminders_sent
        WHERE task_id = ${m.id} AND username = ${recipient} AND kind = 'summary-sla'`;
      if (already) continue;
      if (heard.off.includes(recipient)) {
        await sql`INSERT INTO reminders_sent (task_id, username, kind)
                  VALUES (${m.id}, ${recipient}, 'summary-sla') ON CONFLICT DO NOTHING`;
        continue;
      }

      const [person] = await sql`SELECT lang FROM users WHERE username = ${recipient}`;
      const lang = person?.lang === 'en' ? 'en' : 'th';
      const principals = recipientPrincipals.get(recipient) || [];
      const principalNames = principals
        .filter((p) => p.username !== recipient)
        .map((p) => p.display_name || p.nickname || p.username);
      const forClause = principalNames.length
        ? (lang === 'en' ? ` (${principalNames.join(', ')})` : ` (สำหรับ ${principalNames.join(', ')})`)
        : '';

      const title = lang === 'en'
        ? `Post-meeting summary due: ${m.title}`
        : `เตือนส่งสรุปการประชุม: ${m.title}`;
      const body = lang === 'en'
        ? `Ended over 18h ago without an executive summary sent${forClause}. Please record and send it on Chair's Desk.`
        : `การประชุมจบเกิน 18 ชม. แล้วยังไม่ได้บันทึก/ส่งสรุปผู้บริหาร${forClause} · กรุณาดำเนินการที่โต๊ะประธานค่ะ`;

      const id = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        VALUES (${id}, ${recipient}, ${null}, ${'meeting'}, ${title}, ${body})`;
      await sql`
        INSERT INTO reminders_sent (task_id, username, kind)
        VALUES (${m.id}, ${recipient}, 'summary-sla') ON CONFLICT DO NOTHING`;

      notices++;
      if (!heard.loud.includes(recipient)) continue;
      const result = await sendToUser(sql, recipient, {
        id,
        title,
        body,
        level: 'normal',
        lang,
        tag: `summary-sla-${m.id}`,
        url: '/#/desk',
        unread: await unreadCount(sql, recipient),
      });
      pushed += result.sent;
    }
  }
  return { notices, pushed };
}

// Document & meeting-paper Drive archiving now lives in lib/docarchive.js
// so immediate uploads (on sign/send/attach) and hourly catch-up share one path.

/**
 * Everyone who has connected LINE and left the digest switched on, gets one
 * message, once, on any day they have something to do.
 *
 * Three rules keep this affordable and welcome. Nothing is sent to somebody
 * with an empty list — silence is the correct message when there is nothing
 * due. Everything that person has is gathered into ONE message rather than one
 * per task. And a row in line_digests_sent means a retried cron, or a second
 * ping in the same hour, cannot send the same person a second copy.
 */
async function sendDigests(sql, today) {
  if (!lineConfigured()) return { skipped: 'not configured' };

  /**
   * Switched off, 15 October 2026, at Jade's request.
   *
   * It was the only message this app ever paid LINE for, and between the
   * reminders in the bell, the push notifications and the bot answering
   * "งานของฉัน" on demand, a message pushed at everybody every morning was
   * one channel too many. The code stays because the decision might not:
   * setting LINE_DIGEST=on brings it back exactly as it was, and nobody's
   * saved preference was thrown away in the meantime.
   */
  if (String(process.env.LINE_DIGEST || '').toLowerCase() !== 'on') {
    return { skipped: 'turned off' };
  }

  // Only in the morning, once. The hour is Bangkok time, like everything else.
  const hour = hourInBangkok();
  const wanted = Number(process.env.LINE_DIGEST_HOUR || 8);
  if (hour !== wanted) return { skipped: `not ${wanted}:00 in Bangkok (now ${hour})` };

  const links = await sql`
    SELECT l.line_user_id, l.username
    FROM line_links l
    JOIN users u ON u.username = l.username
    WHERE l.digest = true AND u.active = true AND u.suspended = false
      AND NOT EXISTS (
        SELECT 1 FROM line_digests_sent d
        WHERE d.username = l.username AND d.on_day = ${today}::date)`;
  if (!links.length) return { sent: 0, considered: 0 };

  const soon = addDaysIso(today, 7);
  const names = links.map((l) => l.username);

  // Two queries for the whole committee rather than two per person.
  const tasks = await sql`
    SELECT t.id, t.title, t.due_date, t.due_time, t.status, t.priority, p.username
    FROM tasks t JOIN task_people p ON p.task_id = t.id
    WHERE p.username = ANY(${names}) AND t.status <> 'done'
      AND t.due_date IS NOT NULL AND t.due_date <= ${soon}::date
    ORDER BY t.due_date, t.due_time NULLS LAST`;

  const events = await sql`
    SELECT e.id, e.title, e.starts_on, e.starts_at, e.all_day, e.place, p.username
    FROM events e JOIN event_people p ON p.event_id = e.id
    WHERE p.username = ANY(${names})
      AND e.starts_on >= ${today}::date AND e.starts_on <= ${soon}::date
    ORDER BY e.starts_on, e.starts_at NULLS FIRST`;

  /**
   * Anything a person switched off for that one task or event stays out of
   * their morning summary too — a muted task that still turned up on LINE
   * every morning would not be muted.
   */
  const muted = await sql`
    SELECT username, scope, item_id FROM notify_prefs
    WHERE username = ANY(${names}) AND level = 'off' AND scope IN ('task', 'event')`;
  const isMuted = (username, scope, id) =>
    muted.some((m) => m.username === username && m.scope === scope && m.item_id === id);
  const mine = (rows, username, scope) => rows.filter((r) => r.username === username && !isMuted(username, scope, r.id));

  let sent = 0;
  const errors = [];
  for (const link of links) {
    const theirTasks = mine(tasks, link.username, 'task');
    const theirEvents = mine(events, link.username, 'event');
    if (!theirTasks.length && !theirEvents.length) continue;   // say nothing

    const card = digestCard(theirTasks, theirEvents, today);
    try {
      await push(link.line_user_id, card);
      await sql`INSERT INTO line_digests_sent (username, on_day)
                VALUES (${link.username}, ${today}::date)
                ON CONFLICT DO NOTHING`;
      await sql`INSERT INTO line_charges (username, kind) VALUES (${link.username}, 'digest')`;
      sent++;
    } catch (error) {
      const message = String(error?.message || error).slice(0, 200);
      errors.push({ username: link.username, message });
      console.error('[line digest]', link.username, message);
      /**
       * 403 means they blocked the account or the binding is dead. Keeping the
       * row would mean failing again every morning forever, so it goes.
       */
      if (error?.statusCode === 403) {
        await sql`DELETE FROM line_links WHERE line_user_id = ${link.line_user_id}`;
      }
    }
  }
  return { sent, considered: links.length, errors: errors.slice(0, 3) };
}

/**
 * The morning digest, as a card.
 *
 * This is the one message everybody gets every day, so it is the one worth
 * making readable: late work first and in red, then today, then the week, each
 * as its own row rather than as another line in a paragraph. The count in the
 * subtitle is what people actually read on the lock screen.
 */
function digestCard(tasks, events, today) {
  const overdue = tasks.filter((t) => toIsoDate(t.due_date) < today);
  const dueToday = tasks.filter((t) => toIsoDate(t.due_date) === today);
  const ahead = tasks.filter((t) => toIsoDate(t.due_date) > today);

  const rows = [];
  let n = 0;

  const block = (heading, list, state) => {
    for (const t of list.slice(0, 8)) {
      n += 1;
      rows.push({
        number: n,
        title: `${MARK[t.status] || '\u25cb'} ${t.title}`,
        state,
        meta: [
          heading,
          sayDate(toIsoDate(t.due_date), today) + (t.due_time ? ` ${t.due_time} \u0e19.` : ''),
          PRIORITY_TH[t.priority] || null,
        ].filter(Boolean).join(' \u00b7 '),
      });
    }
  };

  block('เลยกำหนดแล้ว', overdue, 'overdue');
  block('ครบกำหนดวันนี้', dueToday, 'today');
  block('ใน 7 วันข้างหน้า', ahead, null);

  for (const e of events.slice(0, 5)) {
    n += 1;
    rows.push({
      number: n,
      title: `\u25c6 ${e.title}`,
      meta: [
        sayDate(toIsoDate(e.starts_on), today) +
          (!e.all_day && e.starts_at ? ` ${e.starts_at} \u0e19.` : ''),
        e.place || null,
      ].filter(Boolean).join(' \u00b7 '),
    });
  }

  const counts = [
    overdue.length ? `เลยกำหนด ${overdue.length}` : null,
    dueToday.length ? `วันนี้ ${dueToday.length}` : null,
    ahead.length ? `สัปดาห์นี้ ${ahead.length}` : null,
    events.length ? `กิจกรรม ${events.length}` : null,
  ].filter(Boolean).join(' \u00b7 ');

  return flex(`สรุปงานของคุณวันนี้ — ${counts}`, listBubble({
    title: 'สรุปงานของคุณวันนี้',
    subtitle: counts + ' \u00b7 พิมพ์ "ปิดแจ้งเตือน" เพื่อหยุดสรุปนี้',
    rows,
    link: pageLink('work'),
    linkLabel: 'เปิดบนเว็บ',
  }), LINE_MENU);
}

const addDaysIso = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * External signer housekeeping:
 *  1) Expire waiting tokens whose 14-day window has passed, logging `expired`
 *     and alerting the document owner in the bell.
 *  2) Send one reminder email when a currently-waiting external signer has not
 *     acted after 3 days (i.e. <= 11 days left on a 14-day token).
 */
async function sweepExternalSigners(sql) {
  const expired = [];
  const reminded = [];

  const overdue = await sql`
    SELECT s.*, d.title, d.created_by
      FROM doc_steps s
      JOIN documents d ON d.id = s.doc_id
     WHERE s.role = 'external' AND s.state = 'waiting'
       AND s.token_hash IS NOT NULL
       AND s.token_expires_at IS NOT NULL
       AND s.token_expires_at <= now()
       AND d.stage = 'approving'`;

  for (const row of overdue) {
    await sql`UPDATE doc_steps SET token_hash = NULL WHERE id = ${row.id}`;
    await sql`
      INSERT INTO doc_events (id, doc_id, kind, username, detail, actor)
      VALUES (${'ev_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)},
              ${row.doc_id}, 'expired', NULL,
              ${`ลิงก์ลงนามของ ${row.ext_name || row.ext_email} หมดอายุแล้ว`}, 'system')`;
    if (row.created_by) {
      await sql`
        INSERT INTO notifications (id, username, kind, title, body, task_id)
        VALUES (${'nt_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)},
                ${row.created_by}, 'doc',
                ${`ลิงก์ลงนามหมดอายุ: ${row.title}`},
                ${`${row.ext_name || row.ext_email} ยังไม่ได้ลงนามภายใน 14 วัน สามารถกดส่งอีเมลอีกครั้งได้ในหน้าเอกสาร`},
                ${row.doc_id})`;
    }
    expired.push(row.id);
  }

  const dueReminder = await sql`
    SELECT s.*, d.id AS d_id, d.title, d.note, d.department, d.doc_number, d.created_by
      FROM doc_steps s
      JOIN documents d ON d.id = s.doc_id
     WHERE s.role = 'external' AND s.state = 'waiting'
       AND s.token_hash IS NOT NULL
       AND s.ext_reminded_at IS NULL
       AND s.token_expires_at > now()
       AND s.token_expires_at <= now() + interval '11 days'
       AND d.stage = 'approving'`;

  for (const row of dueReminder) {
    const allSteps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${row.doc_id} ORDER BY position`;
    if (pendingStep(allSteps)?.id !== row.id) continue;
    const [uploader] = await sql`SELECT * FROM users WHERE username = ${row.created_by}`;
    await issueExternalInvite(sql, { ...row, id: row.d_id }, row, uploader, { isReminder: true });
    reminded.push(row.id);
  }

  return { expired, reminded };
}

/** Vercel's Node runtime calls this with (req, res); the adapter bridges it. */
export default withNode(handler);
