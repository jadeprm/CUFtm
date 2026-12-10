import { getSql } from '../lib/db.js';
import { spaceIdsFor, ownedSpaceIdsFor } from '../lib/spaces.js';
import { currentUser } from '../lib/auth.js';
import { withNode } from '../lib/http.js';
import { assembled } from './tasks.js';
import { assembledEvents, canSeeEvent } from './events.js';
import {
  lineConfigured, verifySignature, reply, text, newLinkCode,
  installRichMenu, removeRichMenu, taskLink, pageLink, botProfile,
  siteUrl, webhookEndpoint, webhookTest, setWebhookEndpoint } from '../lib/line.js';
import { RICH_MENU_PNG_BASE64, RICH_MENU_VERSION } from '../lib/richmenu-image.js';
import {
  readCommand, parseTaskLine, todayIso, addDays,
  sayTask, sayEvent, sayDate, matchPerson, HELP, MENU, MARK, PRIORITY_TH, STATUS_TH,
  canSeeTask, canSetStatus, canDeleteTask, canPostTo,
} from '../lib/linecmd.js';
import {
  ask, answer, nextStep, FIRST_STEP, isCancel,
  MENU_ADD, MENU_VIEW, MENU_MANAGE,
} from '../lib/lineflow.js';
import { canSeeDocument, canAct, pendingStep, progressOf, ROLE_TH } from '../lib/approval.js';
import { approveDocument, rejectDocument } from './documents.js';
import { flex, listBubble, documentBubble, TASK_STEPS } from '../lib/lineflex.js';
import {
  taskCard, eventCard, meetingCard, briefCard,
  deskSummaryBubble, chairScheduleBubble, fitCarousel,
} from '../lib/linecards.js';
import { assembleMeetings } from '../lib/meetingstore.js';
import { canSeeMeeting, canReply as meetingOpenForReplies } from '../lib/meeting.js';
import { isSecretary } from '../lib/approval.js';
import { newDraft, applyTap, applyText, draftMessage } from '../lib/linedraft.js';
import {
  ASSISTANT_SCOPES, shapeAssistingRows, assistingPrincipals,
  actsForOrSelf, canAssistPrincipal, scopeForPrincipal, notifyAssistantsOf,
} from '../lib/assistants.js';
import { expandAccess } from '../lib/departments.js';
import { googleEvents, linkStatus, googleConfigured } from '../lib/googlecal.js';
import { sortRecipients } from '../lib/notifyprefs.js';
import { sendToMany } from '../lib/push.js';

/**
 * The LINE Official Account.
 *
 *   POST /api/line              the webhook LINE calls (signed; never a browser)
 *   POST /api/line?do=code      issue a linking code for the signed-in person
 *   GET  /api/line?do=status    is my LINE linked, and is the digest on
 *   DELETE /api/line?do=link    unlink, from the website side
 *   POST /api/line?do=webhook   admins: ask LINE whether it can reach us
 *
 * Every reply the bot sends is a REPLY, never a push, so conversation is free
 * however much anybody uses it. The only charged messages this app ever sends
 * are the daily digests in api/cron.js.
 */

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const CODE_MINUTES = 15;
const LIST_LIMIT = 10;

async function handler(request) {
  const url = new URL(request.url, 'https://placeholder.local');
  const action = url.searchParams.get('do') || '';
  const { sql, ready } = getSql();
  await ready;

  if (request.method === 'POST' && !action) return webhook(request, sql);

  const me = await currentUser(request, sql);
  if (!me) return json({ error: 'NOT_SIGNED_IN' }, 401);

  if (request.method === 'GET' && action === 'status') {
    const rows = await sql`
      SELECT line_user_id, display_name, digest, linked_at
      FROM line_links WHERE username = ${me.username}`;
    const [menu] = await sql`SELECT value FROM meta WHERE key = 'line_richmenu'`;
    const [menuVersion] = await sql`SELECT value FROM meta WHERE key = 'line_richmenu_version'`;
    return json({
      configured: lineConfigured(),
      linked: rows.length > 0,
      displayName: rows[0]?.display_name || null,
      digest: rows[0]?.digest === true,
      linkedAt: rows[0]?.linked_at || null,
      canManageMenu: me.access === 'admin' || me.access === 'coadmin',
      menuInstalled: Boolean(menu?.value),
      menuOutdated: Boolean(menu?.value) && menuVersion?.value !== RICH_MENU_VERSION,
      // Who to add as a friend, for the guide — null when LINE is not set up.
      oa: await botProfile(),
    });
  }

  if (request.method === 'POST' && action === 'code') {
    if (!lineConfigured()) return json({ error: 'LINE_NOT_SET_UP' }, 400);
    // One live code per person: asking again replaces the old one rather than
    // leaving a trail of codes that all still work.
    await sql`DELETE FROM line_codes WHERE username = ${me.username} OR expires_at < now()`;
    const code = newLinkCode();
    const expires = new Date(Date.now() + CODE_MINUTES * 60 * 1000).toISOString();
    await sql`INSERT INTO line_codes (code, username, expires_at)
              VALUES (${code}, ${me.username}, ${expires})`;
    return json({ code, expiresAt: expires, minutes: CODE_MINUTES });
  }

  /**
   * Installing the three-button menu. Admins only: it changes what every
   * member of the committee sees at the bottom of their chat.
   */
  if (action === 'richmenu') {
    if (me.access !== 'admin' && me.access !== 'coadmin') {
      return json({ error: 'NOT_ALLOWED' }, 403);
    }
    if (!lineConfigured()) return json({ error: 'LINE_NOT_SET_UP' }, 400);

    if (request.method === 'DELETE') {
      const [row] = await sql`SELECT value FROM meta WHERE key = 'line_richmenu'`;
      await removeRichMenu(row?.value || null);
      await sql`DELETE FROM meta WHERE key IN ('line_richmenu', 'line_richmenu_version')`;
      return json({ ok: true, installed: false });
    }

    if (request.method === 'POST') {
      try {
        const png = Buffer.from(RICH_MENU_PNG_BASE64, 'base64');
        // Replace rather than stack: installing twice would otherwise leave an
        // orphaned menu behind on the account every time.
        const [old] = await sql`SELECT value FROM meta WHERE key = 'line_richmenu'`;
        if (old?.value) await removeRichMenu(old.value).catch(() => {});
        const id = await installRichMenu(png);
        await sql`INSERT INTO meta (key, value) VALUES ('line_richmenu', ${id})
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        await sql`INSERT INTO meta (key, value) VALUES ('line_richmenu_version', ${RICH_MENU_VERSION})
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        return json({ ok: true, installed: true, richMenuId: id });
      } catch (error) {
        return json({ error: 'LINE_REFUSED', message: String(error?.message || error).slice(0, 300) }, 502);
      }
    }
  }

  if (request.method === 'DELETE' && action === 'link') {
    await sql`DELETE FROM line_links WHERE username = ${me.username}`;
    return json({ ok: true, linked: false });
  }

  if (request.method === 'PATCH' && action === 'digest') {
    const body = await request.json().catch(() => ({}));
    const on = body.digest !== false;
    await sql`UPDATE line_links SET digest = ${on} WHERE username = ${me.username}`;
    return json({ ok: true, digest: on });
  }

  /**
   * "Why is the bot not answering?", asked of LINE itself.
   *
   * Everything this returns is a fact from one of the two ends, never a
   * guess: what URL the channel has stored and whether the switch is on,
   * what happened when LINE called it a second ago, and when this app last
   * saw a delivery arrive or turned one away. Between them those pin the
   * fault to the switch, the URL, or the channel secret.
   */
  if (action === 'webhook') {
    if (me.access !== 'admin' && me.access !== 'coadmin') {
      return json({ error: 'NOT_ALLOWED' }, 403);
    }
    if (!lineConfigured()) return json({ error: 'LINE_NOT_SET_UP' }, 400);
    const site = siteUrl();
    const expected = site ? `${site}/api/line` : null;

    if (request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      // Pointing the channel at this deployment. Deliberately a separate
      // press: it changes the committee's LINE channel, not this app.
      if (body.set === true) {
        if (!expected) return json({ error: 'NO_SITE_URL' }, 400);
        const done = await setWebhookEndpoint(expected);
        if (done.error) return json(done, 502);
      }
    }

    const [okRow] = await sql`SELECT value FROM meta WHERE key = 'line_hook_ok'`;
    const [badRow] = await sql`SELECT value FROM meta WHERE key = 'line_hook_bad'`;
    const info = await webhookEndpoint();
    const test = info.error ? null : await webhookTest(info.endpoint || expected || '');
    return json({
      expected,
      endpoint: info.endpoint ?? null,
      active: info.active ?? null,
      matches: Boolean(expected && info.endpoint &&
        info.endpoint.replace(/\/+$/, '') === expected.replace(/\/+$/, '')),
      test,
      lastOk: okRow?.value || null,
      lastBad: badRow?.value || null,
      error: info.error || null,
      // LINE's own words when it refused the question itself, so an admin is
      // not left with "something went wrong" on the one page that exists to
      // say what went wrong.
      message: info.message || null,
    });
  }

  return json({ error: 'UNKNOWN_ACTION' }, 400);
}

// ---------------------------------------------------------------------------
// The webhook
// ---------------------------------------------------------------------------

async function webhook(request, sql) {
  const raw = await request.text();
  const signature = request.headers.get('x-line-signature');

  /**
   * Refuse anything unsigned, before reading a single field out of the body.
   *
   * This URL is public and its address is guessable. Without this check, a
   * stranger could post a fake "message" event and the bot would happily
   * create, change or delete the committee's tasks for them.
   */
  if (!lineConfigured() || !verifySignature(raw, signature)) {
    /**
     * Write down that this happened, because it is the one fact nobody can
     * see from either side.
     *
     * Notifications keep arriving while nothing can come in — they go out on
     * the access token, and only the channel SECRET verifies what comes back.
     * So a wrong secret looks exactly like a bot that is "ignoring messages":
     * every delivery reaches this line and is turned away. Recorded here, the
     * settings page can say which of the two it is instead of guessing.
     */
    await noteDelivery(sql, signature ? 'badsig' : 'unsigned').catch(() => {});
    return json({ error: 'BAD_SIGNATURE' }, 403);
  }
  await noteDelivery(sql, 'ok').catch(() => {});

  let payload = {};
  try { payload = JSON.parse(raw); } catch { return json({ ok: true }); }

  for (const event of payload.events || []) {
    try {
      await handleEvent(sql, event);
    } catch (error) {
      // One person's broken message must not stop everyone else's being
      // answered, and LINE retries a non-200 — which would replay the lot.
      console.error('[line] event failed:', String(error?.message || error).slice(0, 300));
      /**
       * And never silence. Whatever went wrong, the person gets an answer
       * that says so and offers the way forward, rather than a chat that
       * looks as though the bot is off.
       */
      if (event.replyToken) {
        await reply(event.replyToken, text(
          'ขออภัยค่ะ ตอนนี้ตอบคำสั่งนี้ไม่ได้ ลองอีกครั้ง หรือเปิดบนเว็บ' +
          (pageLink('work') ? `\n${pageLink('work')}` : ''), MENU)).catch(() => {});
      }
    }
  }
  await refreshMenu(sql);
  return json({ ok: true });
}

/**
 * Brings the menu everybody sees up to date by itself.
 *
 * Once an admin has installed the menu, a new version of the app with a new
 * picture (the meetings and events buttons, say) should not wait for somebody
 * to remember to press "reinstall". The first message after a deploy swaps it,
 * after that message has been answered. The version is written first, so two
 * messages arriving together cannot both start a swap.
 */
async function refreshMenu(sql) {
  try {
    const [menu] = await sql`SELECT value FROM meta WHERE key = 'line_richmenu'`;
    if (!menu?.value) return;   // never installed: leave the account as it is
    // A swap LINE refused is tried again, but not on every message.
    const [state] = await sql`SELECT value FROM meta WHERE key = 'line_richmenu_version'`;
    const failedAt = /^failed:(\d+)$/.exec(state?.value || '');
    if (failedAt && Date.now() - Number(failedAt[1]) < 3600e3) return;
    const claimed = await sql`
      INSERT INTO meta (key, value) VALUES ('line_richmenu_version', ${RICH_MENU_VERSION})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      WHERE meta.value IS DISTINCT FROM EXCLUDED.value
      RETURNING key`;
    // A row back means the stored version was missing or different — exactly
    // when to swap. installRichMenu also makes the new one everybody's default.
    if (!claimed.length) return;
    const id = await installRichMenu(Buffer.from(RICH_MENU_PNG_BASE64, 'base64'));
    await sql`UPDATE meta SET value = ${id} WHERE key = 'line_richmenu'`;
    // The old menu itself, now unused.
    if (menu.value !== id) {
      await fetch(`https://api.line.me/v2/bot/richmenu/${menu.value}`, {
        method: 'DELETE', headers: { authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` },
      }).catch(() => {});
    }
  } catch (error) {
    console.error('[line] menu refresh failed:', String(error?.message || error).slice(0, 300));
    await sql`UPDATE meta SET value = ${`failed:${Date.now()}`} WHERE key = 'line_richmenu_version'`.catch(() => {});
  }
}

/**
 * The last time LINE reached this app, and the last time it was turned away.
 * Two rows in `meta`, written on the way past — no table, no cleanup.
 */
async function noteDelivery(sql, how) {
  const key = how === 'ok' ? 'line_hook_ok' : 'line_hook_bad';
  const value = how === 'ok' ? new Date().toISOString() : `${new Date().toISOString()} ${how}`;
  await sql`INSERT INTO meta (key, value) VALUES (${key}, ${value})
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

async function handleEvent(sql, event) {
  if (event.type === 'unfollow') {
    // They blocked or deleted the account; the binding is meaningless now.
    await sql`DELETE FROM line_links WHERE line_user_id = ${event.source?.userId || ''}`;
    return;
  }

  const lineUserId = event.source?.userId;
  const token = event.replyToken;
  if (!token || !lineUserId) return;

  if (event.type === 'follow') {
    const [known] = await sql`SELECT username FROM line_links WHERE line_user_id = ${lineUserId}`;
    return reply(token, text(known ? backAgain(known.username) : WELCOME, known ? MENU : []));
  }

  /**
   * A button on a card.
   *
   * Postbacks rather than message actions, so tapping อนุมัติ does not write
   * a command into the person's own chat history as if they had typed it.
   * The data is turned into the same command string a typist would send, so
   * there is one path through the code whichever way somebody acts.
   */
  const isPostback = event.type === 'postback';
  if (!isPostback && (event.type !== 'message' || event.message?.type !== 'text')) return;

  const body = isPostback
    ? fromPostback(event.postback?.data, event.postback?.params)
    : String(event.message.text || '').trim();
  if (!body) return;
  const [link] = await sql`
    SELECT l.*, u.display_name FROM line_links l
    JOIN users u ON u.username = l.username
    WHERE l.line_user_id = ${lineUserId}`;

  if (!link) return reply(token, await tryLinking(sql, lineUserId, body, event));

  await sql`UPDATE line_links SET last_seen_at = now() WHERE line_user_id = ${lineUserId}`;

  const me = await personFor(sql, link.username);
  if (!me) {
    await sql`DELETE FROM line_links WHERE line_user_id = ${lineUserId}`;
    return reply(token, text('บัญชีนี้ถูกปิดหรือถูกลบไปแล้ว จึงเลิกเชื่อมต่อให้อัตโนมัติ'));
  }

  /**
   * A conversation in progress takes priority over everything else.
   *
   * Someone half-way through adding a task who types "งาน" means it as the
   * answer to the question they were just asked, not as a command. The only
   * words that break out are the ones that end the conversation, which the
   * flow handles itself.
   */
  /**
   * A rich-menu button always means what it says, even half-way through
   * something else: the menu is how people get out of a conversation they
   * have lost track of. It drops whatever was in progress and runs the button.
   */
  if (body.startsWith('#menu ')) {
    await clearFlow(sql, lineUserId);
    return reply(token, await run(sql, me, lineUserId, body.slice(6)));
  }

  if (isPostback && (body.startsWith('#brief-decide ') || body.startsWith('#desk '))) {
    return reply(token, await run(sql, me, lineUserId, body));
  }

  const flow = await activeFlow(sql, lineUserId);
  if (flow) return reply(token, await step(sql, me, lineUserId, flow, body));

  return reply(token, await run(sql, me, lineUserId, body));
}

/**
 * "doc:approve:doc_abc" → "อนุมัติ doc_abc".
 *
 * Rejecting is the exception: it needs a reason, and a button cannot carry one
 * somebody has not written yet, so the button asks for it instead of doing it.
 */
function fromPostback(data, params = {}) {
  const raw = String(data || '');
  const [kind, verb, id, extra] = raw.split(':');
  /** The rich menu: the button's own word, run as if typed. */
  if (kind === 'menu' && verb) return `#menu ${raw.slice(5)}`;
  /**
   * A row on the draft card. The date and time pickers send what was picked
   * in params, not in data, so it is folded in here.
   */
  if (kind === 'draft' && verb) {
    const picked = params?.date || params?.time || raw.split(':').slice(2).join(':');
    return `#draft ${verb}${picked ? ' ' + picked : ''}`;
  }
  /** เลื่อนกำหนด on a task card: LINE's own calendar, then the new date. */
  if (kind === 'task' && verb === 'due' && id && params?.date) return `#task-due ${id} ${params.date}`;
  /**
   * Buttons on task, event, meeting, desk, and brief cards. They become '#…'
   * commands — a form nobody types by accident — and go through the same
   * permission checks as everything else; the button is a convenience, never an authorisation.
   */
  if (kind === 'task' && verb === 'status' && id && extra) return `#task-status ${id} ${extra}`;
  if (kind === 'task' && verb === 'pick' && id) return `#task-pick ${id}`;
  if (kind === 'meeting' && verb === 'reply' && id && extra) return `#meeting-reply ${id} ${extra}`;
  if (kind === 'brief' && verb === 'decide' && id) {
    const optId = raw.split(':').slice(3).join(':');
    return `#brief-decide ${id}${optId ? ' ' + optId : ''}`;
  }
  if (kind === 'desk' && verb) {
    const arg = raw.split(':').slice(2).join(':');
    return `#desk ${verb}${arg ? ' ' + arg : ''}`;
  }
  if (kind === 'open' && verb && id) return `#open ${verb} ${id}`;
  if (kind !== 'doc' || !id) return '';
  if (verb === 'approve') return `อนุมัติ ${id}`;
  if (verb === 'reject') return `ขอเหตุผล ${id}`;
  if (verb === 'open') return `เอกสาร ${id}`;
  return '';
}

/**
 * A status change from LINE, kept in step with the web's: done_at is stamped
 * on arriving at done and cleared on leaving it, so the dashboards that count
 * finished work agree whichever way the task was moved.
 */
async function setTaskStatus(sql, id, status) {
  await sql`
    UPDATE tasks SET
      done_at = CASE
        WHEN ${status === 'done'} THEN (CASE WHEN status = 'done' THEN COALESCE(done_at, now()) ELSE now() END)
        WHEN status = 'done' THEN NULL
        ELSE done_at END,
      status = ${status},
      updated_at = now()
    WHERE id = ${id}`;
}

const WELCOME = [
  'สวัสดีค่ะ นี่คือบอทติดตามงานจุฬาฯแฟร์',
  '',
  'บัญชี LINE นี้ยังไม่ได้ผูกกับใคร',
  'เปิดเว็บ → โปรไฟล์ → เชื่อมต่อ LINE',
  'แล้วพิมพ์รหัส 6 หลักที่เห็นมาที่นี่',
].join('\n');

const backAgain = (username) => `ยินดีต้อนรับกลับค่ะ เชื่อมต่อกับบัญชี ${username} อยู่แล้ว\nพิมพ์ "ช่วยเหลือ" เพื่อดูคำสั่ง`;

/**
 * Someone the bot does not recognise.
 *
 * The only thing an unlinked person can do is present a code, so this is the
 * whole of their conversation. The code is consumed on use, a wrong one says
 * nothing about whether it exists, and one LINE account gets LINK_MAX_TRIES
 * tries an hour — six characters are too few to leave open to guessing. Every
 * try counts, a right one included, so linking a code of your own (and
 * unlinking again) never buys more guesses; the try is written before it is
 * counted, so a burst of simultaneous messages cannot all slip under the
 * limit. Tries live in ext_rate_limits, which the hourly cron already trims.
 */
const LINK_MAX_TRIES = 10;

async function tryLinking(sql, lineUserId, body, event) {
  const command = readCommand(body);
  if (command.name !== 'code') return text(WELCOME);

  const bucketKey = `line:${String(lineUserId || '').slice(0, 59)}`;
  await sql`INSERT INTO ext_rate_limits (ip, bucket) VALUES (${bucketKey}, 'line-link')`;
  const [{ tries }] = await sql`
    SELECT count(*)::int AS tries FROM ext_rate_limits
    WHERE ip = ${bucketKey} AND bucket = 'line-link' AND hit_at > now() - interval '1 hour'`;
  if (tries > LINK_MAX_TRIES) {
    return text('ใส่รหัสผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่\nขอรหัสใหม่ได้ที่ เว็บ → โปรไฟล์ → เชื่อมต่อ LINE');
  }

  await sql`DELETE FROM line_codes WHERE expires_at < now()`;
  const [found] = await sql`
    SELECT username FROM line_codes WHERE code = ${command.rest} AND expires_at > now()`;
  if (!found) {
    return text('รหัสไม่ถูกต้องหรือหมดอายุแล้ว\nขอรหัสใหม่ได้ที่ เว็บ → โปรไฟล์ → เชื่อมต่อ LINE');
  }
  await sql`DELETE FROM line_codes WHERE code = ${command.rest}`;

  /**
   * One LINE account per person, in both directions.
   *
   * The primary key already stops one LINE account speaking for two people.
   * This is the other way round: linking a new account replaces the old one,
   * so somebody who changes phone or re-links does not end up on the list
   * twice — which would double every message they are sent, and every message
   * is charged.
   */
  await sql`DELETE FROM line_links WHERE username = ${found.username} AND line_user_id <> ${lineUserId}`;
  await sql`
    INSERT INTO line_links (line_user_id, username, display_name, last_seen_at)
    VALUES (${lineUserId}, ${found.username}, ${''}, now())
    ON CONFLICT (line_user_id) DO UPDATE
      SET username = EXCLUDED.username, last_seen_at = now()`;

  const [person] = await sql`SELECT display_name FROM users WHERE username = ${found.username}`;
  return text([
    `เชื่อมต่อเรียบร้อยค่ะ — ${person?.display_name || found.username}`,
    '',
    'สั่งงานผ่านแชตนี้ได้เลย และจะได้รับแจ้งเตือนเมื่อมีเอกสารถึงคิวของคุณ',
    'อยากได้สรุปงานทุกเช้าด้วย พิมพ์ "เปิดแจ้งเตือน"',
    'พิมพ์ "ช่วยเหลือ" เพื่อดูคำสั่งทั้งหมด',
  ].join('\n'), MENU);
}

/**
 * The signed-in person, in the shape the permission rules expect.
 * Accepts either a username or a LINE userId (`line_links.line_user_id`).
 */
async function personFor(sql, usernameOrLineId) {
  if (!usernameOrLineId) return null;
  const [row] = await sql`
    SELECT u.*,
           COALESCE((SELECT json_agg(d.department)
                     FROM user_departments d WHERE d.username = u.username), '[]') AS depts,
           COALESCE((
             SELECT json_agg(json_build_object(
               'principal', ua.principal,
               'roleLabel', ua.role_label,
               'scopes', ua.scopes,
               'active', ua.active,
               'note', ua.note,
               'principalName', COALESCE(NULLIF(p.display_name, ''), NULLIF(p.sheet_name, ''), NULLIF(p.nickname, ''), p.username),
               'principalRole', p.position,
               'principalDept', p.department,
               'principalDepartment', p.department,
               'principalRawDepts', COALESCE((SELECT json_agg(pd.department) FROM user_departments pd WHERE pd.username = p.username), '[]'::json),
               'officeApproval', p.office_approval
             ) ORDER BY p.display_name, ua.principal)
             FROM user_assistants ua
             JOIN users p ON p.username = ua.principal
             WHERE ua.assistant = u.username
               AND ua.active = TRUE
               AND p.active = TRUE
               AND p.suspended = FALSE
           ), '[]') AS assisting_raw
    FROM users u
    WHERE u.username = ${usernameOrLineId} AND u.active = true AND u.suspended = false`;
  if (!row) {
    const [linked] = await sql`
      SELECT username FROM line_links WHERE line_user_id = ${usernameOrLineId} LIMIT 1`;
    if (linked?.username && linked.username !== usernameOrLineId) {
      return personFor(sql, linked.username);
    }
    return null;
  }
  row.departments = Array.isArray(row.depts)
    ? row.depts
    : (() => { try { return JSON.parse(row.depts); } catch { return []; } })();
  row.allDepartments = row.all_departments;
  delete row.depts;
  row.assisting = shapeAssistingRows(row.assisting_raw);
  delete row.assisting_raw;
  row.office_approval = Boolean(row.office_approval);
  row.officeApproval = Boolean(row.office_approval);
  // Spaces widen what a person can see — the same rule as the web page.
  row.spaceIds = await spaceIdsFor(sql, row);
  row.ownedSpaceIds = await ownedSpaceIdsFor(sql, row);
  return row;
}

// ---------------------------------------------------------------------------
// Running one command
// ---------------------------------------------------------------------------

async function run(sql, me, lineUserId, body) {
  const command = readCommand(body);
  const today = todayIso();
  const typed = String(body || '').trim();

  // The three rich-menu buttons, and the sub-menus they open.
  if (MENU_ADD.includes(typed)) return startAdd(sql, me, lineUserId);
  if (MENU_VIEW.includes(typed)) {
    return text('ตรวจสอบงาน — ต้องการดูอะไรคะ\nแตะปุ่มด้านล่าง หรือพิมพ์รหัส เช่น T0042 / M0005',
      ['งานของฉัน', 'ความคืบหน้า', 'วันนี้', 'สัปดาห์นี้', 'เลยกำหนด', 'ประชุม', 'กิจกรรม', 'เอกสาร', 'จบ']);
  }
  if (MENU_MANAGE.includes(typed)) return startManage(sql, me, lineUserId, today);
  /**
   * A bare code, typed or pasted on its own — "T0042" or "B0001".
   *
   * Nobody is going to type "หา T0042" when the code is already the whole
   * message, and a code is distinctive enough that it cannot be mistaken for
   * anything else somebody might say.
   */
  if (/^B\d{3,6}$/i.test(typed)) return showBriefCode(sql, me, typed);
  if (/^[TEM]\d{3,6}$/i.test(typed)) return showOne(sql, me, lineUserId, typed, today);
  /**
   * A number on its own — "2" — means the second line of the list just shown.
   * People answer a numbered list with a number; saying "ไม่เข้าใจ" to that,
   * as it used to, was the bot being obtuse.
   */
  if (/^\d{1,2}$/.test(typed)) return showOne(sql, me, lineUserId, typed, today);

  // Card buttons — see fromPostback.
  if (typed.startsWith('#')) return cardAction(sql, me, lineUserId, typed, today);

  if (['จบ', 'จบการทำงาน', 'ปิดเมนู', 'done', 'exit'].includes(typed.toLowerCase())) {
    await sql`DELETE FROM line_flows WHERE line_user_id = ${lineUserId}`;
    return text('เรียบร้อยค่ะ 👋\nกดปุ่มด้านล่างจอเมื่อต้องการเริ่มใหม่', []);
  }

  switch (command.name) {
    case 'help':
      return text(HELP, MENU);

    case 'whoami':
      return text([
        `${me.display_name || me.username} (${me.username})`,
        `สิทธิ์: ${me.access}`,
        `ฝ่าย: ${(me.departments || []).join(', ') || '—'}`,
      ].join('\n'), MENU);

    case 'desk':
      return showDesk(sql, me, command.rest, today);

    case 'chairschedule':
      return showChairSchedule(sql, me, command.rest, today);

    case 'briefs':
      return showBriefs(sql, me, command.rest);

    case 'mine':
      return listTasks(sql, me, lineUserId, today, {
        title: 'งานของฉันที่ยังไม่เสร็จ',
        where: (t) => (t.assignees || []).includes(me.username) && t.status !== 'done',
      });

    case 'today':
      return listTasks(sql, me, lineUserId, today, {
        title: 'ครบกำหนดวันนี้',
        where: (t) => t.status !== 'done' && t.dueDate === today,
        alsoEvents: (e) => e.startsOn === today,
      });

    case 'week':
      return listTasks(sql, me, lineUserId, today, {
        title: 'ครบกำหนดใน 7 วัน',
        where: (t) => t.status !== 'done' && t.dueDate && t.dueDate >= today
          && t.dueDate <= addDays(today, 7),
        alsoEvents: (e) => e.startsOn >= today && e.startsOn <= addDays(today, 7),
      });

    case 'overdue':
      return listTasks(sql, me, lineUserId, today, {
        title: 'งานที่เลยกำหนดแล้ว',
        where: (t) => t.status !== 'done' && t.dueDate && t.dueDate < today,
      });

    case 'events':
      return listEvents(sql, me, lineUserId, today);

    case 'meetings':
      return listMeetings(sql, me, lineUserId, today);

    case 'progress':
      return myProgress(sql, me, lineUserId, today);

    case 'detail':
      return showOne(sql, me, lineUserId, command.rest, today);

    case 'docs':       return listDocs(sql, me, lineUserId, { mine: true });
    case 'docsAll':    return listDocs(sql, me, lineUserId, { mine: false });
    case 'docOpen':    return openDoc(sql, me, lineUserId, command.rest);
    case 'docApprove': return approveFromLine(sql, me, lineUserId, command.rest);
    case 'docReject':  return rejectFromLine(sql, me, lineUserId, command.rest);
    case 'docAskWhy':  return askWhy(sql, me, lineUserId, command.rest);

    case 'search': {
      // The short code counts as a search term, because a code is exactly what
      // somebody pastes into a chat when they mean one particular task.
      const q = command.rest.toLowerCase();
      return listTasks(sql, me, lineUserId, today, {
        title: `ผลการค้นหา "${command.rest}"`,
        where: (t) => (t.code || '').toLowerCase() === q ||
          t.title.toLowerCase().includes(q) ||
          (t.description || '').toLowerCase().includes(q),
        alsoEvents: (e) => (e.code || '').toLowerCase() === q ||
          e.title.toLowerCase().includes(q),
      });
    }

    case 'addTask':   return addTask(sql, me, command.rest, today);
    case 'addEvent':  return addEvent(sql, me, command.rest, today);
    case 'setStatus': return setStatus(sql, me, lineUserId, command, today);
    case 'delete':    return removeTask(sql, me, lineUserId, command.rest);

    /**
     * The morning digest was switched off for everybody (sendDigests in
     * api/cron.js). The preference is still written down, so that turning the
     * feature back on would restore each person's own answer rather than
     * opting the whole committee in — but the reply says plainly that nothing
     * is being sent, instead of promising a message that will not come.
     */
    case 'digestOn':
    case 'digestOff': {
      const on = command.name === 'digestOn';
      await sql`UPDATE line_links SET digest = ${on} WHERE line_user_id = ${lineUserId}`;
      return text('ตอนนี้ปิดสรุปงานรายเช้าทั้งระบบแล้วค่ะ ไม่มีการส่งอัตโนมัติ\n' +
        'พิมพ์ "งานของฉัน" เมื่อไหร่ก็ได้ เพื่อดูงานที่ต้องทำ', MENU);
    }

    case 'unlink':
      await sql`DELETE FROM line_links WHERE line_user_id = ${lineUserId}`;
      return text('เลิกเชื่อมต่อแล้วค่ะ หากต้องการใช้อีกครั้ง ขอรหัสใหม่ได้ที่ เว็บ → โปรไฟล์');

    case 'code':
      return text('บัญชีนี้เชื่อมต่ออยู่แล้วค่ะ พิมพ์ "ช่วยเหลือ" เพื่อดูคำสั่ง', MENU);

    default:
      return text(`ไม่เข้าใจคำสั่ง "${body.slice(0, 60)}"\n\n${HELP}`, MENU);
  }
}

/**
 * Remembers what was just shown, so "เสร็จ 3" means the third line.
 *
 * Replaced wholesale each time a list goes out — the numbers on screen are
 * always the newest ones, and an old number can never act on a task the person
 * is no longer looking at.
 */
async function remember(sql, lineUserId, rows) {
  await sql`DELETE FROM line_recent WHERE line_user_id = ${lineUserId}`;
  if (!rows.length) return;
  await sql`
    INSERT INTO line_recent (line_user_id, position, kind, ref_id)
    SELECT ${lineUserId}, p, k, r
    FROM unnest(${rows.map((_, i) => i + 1)}::int[],
                ${rows.map((x) => x.kind)}::text[],
                ${rows.map((x) => x.id)}::text[]) AS t(p, k, r)`;
}

async function recall(sql, lineUserId, position) {
  const [row] = await sql`
    SELECT kind, ref_id FROM line_recent
    WHERE line_user_id = ${lineUserId} AND position = ${position}`;
  return row || null;
}

async function listTasks(sql, me, lineUserId, today, opts) {
  const all = (await assembled(sql)).filter((t) => canSeeTask(me, t));
  const found = all.filter(opts.where).sort(byUrgency(today));

  let events = [];
  if (opts.alsoEvents) {
    events = (await assembledEvents(sql))
      .filter((e) => canSeeEvent(me, e))
      .filter(opts.alsoEvents)
      .sort((a, b) => (a.startsOn < b.startsOn ? -1 : 1));
  }

  if (!found.length && !events.length) {
    return text(`${opts.title}\n\nไม่มีรายการค่ะ 🎉`, MENU);
  }

  const shown = found.slice(0, LIST_LIMIT);
  const shownEvents = events.slice(0, 5);

  await remember(sql, lineUserId, [
    ...shown.map((t) => ({ kind: 'task', id: t.id })),
    ...shownEvents.map((e) => ({ kind: 'event', id: e.id })),
  ]);

  /**
   * One row per task rather than one paragraph per task: the marker, the
   * title and the deadline line up, so ten of them can be scanned instead of
   * read, and a late one is red before anybody has read a word.
   */
  const rows = shown.map((t, i) => ({
    number: i + 1,
    data: `open:task:${t.id}`,
    title: `${MARK[t.status] || '○'} ${t.title}`,
    state: !t.dueDate ? null
      : t.dueDate < today ? 'overdue'
      : t.dueDate === today ? 'today' : null,
    meta: [
      sayDate(t.dueDate, today) + (t.dueTime ? ` ${t.dueTime} น.` : ''),
      PRIORITY_TH[t.priority] || null,
      t.status !== 'todo' ? STATUS_TH[t.status] : null,
    ].filter(Boolean).join(' · '),
  })).concat(shownEvents.map((e, i) => ({
    number: shown.length + i + 1,
    data: `open:event:${e.id}`,
    title: `◆ ${e.title}`,
    meta: [
      sayDate(e.startsOn, today) + (!e.allDay && e.startsAt ? ` ${e.startsAt} น.` : ''),
      e.place || null,
    ].filter(Boolean).join(' · '),
  })));

  const more = found.length > shown.length ? `แสดง ${shown.length} จาก ${found.length} งาน · ` : '';

  return flex(`${opts.title} (${found.length})`, listBubble({
    title: opts.title,
    subtitle: `${more}แตะรายการเพื่อดูความคืบหน้า · พิมพ์ "เสร็จ <เลข>" เพื่อปิดงาน`,
    rows,
    link: pageLink('work'),
    linkLabel: 'ดูทั้งหมดบนเว็บ',
  }), MENU);
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

const DOC_STAGE_TH = {
  approving: 'กำลังรออนุมัติ',
  secretary: 'รอเลขาฯ ส่ง',
  done: 'อนุมัติครบแล้ว',
  sent: 'ส่งแล้ว',
  rejected: 'ถูกตีกลับ',
};

/** Everything about one document this person is allowed to know. */
async function docsFor(sql, me) {
  const docs = await sql`SELECT * FROM documents ORDER BY updated_at DESC LIMIT 100`;
  const steps = await sql`SELECT * FROM doc_steps ORDER BY doc_id, position`;
  const byDoc = new Map();
  for (const s of steps) {
    if (!byDoc.has(s.doc_id)) byDoc.set(s.doc_id, []);
    byDoc.get(s.doc_id).push(s);
  }
  return docs
    .map((doc) => ({ doc, steps: byDoc.get(doc.id) || [] }))
    .filter(({ doc, steps: mine }) => canSeeDocument(me, doc, mine));
}

const shortWhen = (value) => {
  if (!value) return '';
  const iso = typeof value === 'string' ? value : new Date(value).toISOString();
  return `${sayDate(iso.slice(0, 10))} ${iso.slice(11, 16)} น.`;
};

/**
 * The document list.
 *
 * Two versions of the same thing: what is waiting on ME, and the status of
 * everything I am entitled to watch. The second is what a secretary, an
 * admin or the person who sent a letter actually wants — "where has my
 * document got to" was previously a question only the website could answer.
 */
async function listDocs(sql, me, lineUserId, { mine }) {
  const all = await docsFor(sql, me);
  const names = await nameMap(sql);

  const chosen = mine
    ? all.filter(({ doc, steps }) => canAct(me, doc, steps))
    : all;

  if (!chosen.length) {
    return flex(mine ? 'ไม่มีเอกสารรอคุณ' : 'ยังไม่มีเอกสาร', listBubble({
      title: mine ? 'เอกสารที่รอคุณ' : 'สถานะเอกสาร',
      subtitle: mine ? 'ตอนนี้ไม่มีเอกสารที่รอคุณลงนามค่ะ' : 'ยังไม่มีเอกสารในระบบค่ะ',
      rows: [],
      link: pageLink('docs'),
    }), mine ? ['เอกสารทั้งหมด', ...MENU] : MENU);
  }

  const shown = chosen.slice(0, LIST_LIMIT);
  await remember(sql, lineUserId, shown.map(({ doc }) => ({ kind: 'doc', id: doc.id })));

  const rows = shown.map(({ doc, steps }, i) => {
    const step = pendingStep(steps);
    const waiting = step ? names[step.username] || step.username : null;
    return {
      number: i + 1,
      title: doc.title,
      state: doc.stage === 'rejected' ? 'rejected'
        : doc.stage === 'sent' ? 'sent'
        : canAct(me, doc, steps) ? 'today' : 'doing',
      meta: [
        DOC_STAGE_TH[doc.stage] || doc.stage,
        canAct(me, doc, steps) ? '← ถึงคิวของคุณ' : (waiting ? `รอ ${waiting}` : null),
      ].filter(Boolean).join(' · '),
    };
  });

  return flex(mine ? 'เอกสารที่รอคุณ' : 'สถานะเอกสาร', listBubble({
    title: mine ? 'เอกสารที่รอคุณ' : 'สถานะเอกสาร',
    subtitle: chosen.length > shown.length
      ? `แสดง ${shown.length} จาก ${chosen.length} ฉบับ · พิมพ์ "เอกสาร <เลข>" เพื่อดูรายละเอียด`
      : 'พิมพ์ "เอกสาร <เลข>" เพื่อดูรายละเอียด',
    rows,
    link: pageLink('docs'),
  }), [mine ? 'เอกสารทั้งหมด' : 'เอกสาร', ...MENU]);
}

/** One document, with its progress and whatever this person may do next. */
async function openDoc(sql, me, lineUserId, rest) {
  const found = await resolveDoc(sql, me, lineUserId, rest);
  if (found.error) return text(found.error, MENU);

  const { doc, steps } = found;
  const names = await nameMap(sql);
  const link = pageLink('docs');
  const mayAct = canAct(me, doc, steps);

  return flex(`${doc.title} — ${DOC_STAGE_TH[doc.stage] || doc.stage}`, documentBubble({
    title: doc.title,
    stage: doc.stage,
    stageLabel: DOC_STAGE_TH[doc.stage] || doc.stage,
    priority: doc.priority,
    recipient: doc.recipient,
    uploader: names[doc.created_by] || doc.created_by,
    steps: progressOf(doc, steps).map((p) => ({
      label: p.label,
      who: p.username ? names[p.username] || p.username : '',
      when: shortWhen(p.at),
      state: p.state === 'done' ? 'approved' : p.state,
      current: p.state === 'waiting' && p.username === (pendingStep(steps) || {}).username,
      comment: p.comment,
    })),
    actions: mayAct ? [
      { label: 'อนุมัติ', style: 'primary', colour: '#C8306F',
        data: `doc:approve:${doc.id}`, say: 'อนุมัติเอกสารนี้' },
      { label: 'ตีกลับ', style: 'secondary',
        data: `doc:reject:${doc.id}`, say: 'ขอตีกลับเอกสารนี้' },
    ] : [],
    link: link ? `${link.replace(/#\/docs$/, '')}#/d/${doc.id}` : null,
  }), mayAct ? ['เอกสาร', 'เอกสารทั้งหมด', 'จบ'] : ['เอกสาร', 'เอกสารทั้งหมด', ...MENU]);
}

/**
 * Turns "2" — or a document id straight from a button — into a document.
 *
 * The numbers come from the list this person was last shown, which is why a
 * stale number cannot act on somebody else's document: the list was built
 * from what they are allowed to see in the first place.
 */
async function resolveDoc(sql, me, lineUserId, rest) {
  const raw = String(rest || '').trim();
  // A button sends the id, and a reason may follow it — "doc_abc แก้วันที่" —
  // so this reads the id off the front rather than expecting it alone.
  let id = raw.match(/^doc_[a-z0-9]+/i)?.[0] || null;

  if (!id) {
    const position = Number(raw.match(/^\d{1,2}/)?.[0]);
    if (!position) return { error: 'พิมพ์เลขที่เห็นในรายการด้วยค่ะ เช่น "เอกสาร 2"' };
    const row = await recall(sql, lineUserId, position);
    if (!row || row.kind !== 'doc') {
      return { error: `ไม่พบเอกสารหมายเลข ${position} ในรายการล่าสุด\nพิมพ์ "เอกสาร" เพื่อดูรายการใหม่` };
    }
    id = row.ref_id;
  }

  const [doc] = await sql`SELECT * FROM documents WHERE id = ${id}`;
  if (!doc) return { error: 'เอกสารนี้ถูกลบไปแล้วค่ะ' };
  const steps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;
  if (!canSeeDocument(me, doc, steps)) return { error: 'คุณไม่มีสิทธิ์ดูเอกสารนี้ค่ะ' };
  return { doc, steps };
}

const DOC_ERROR_TH = {
  NOT_YOUR_TURN: 'ยังไม่ถึงคิวของคุณค่ะ',
  NO_SIGNATURE: 'ต้องบันทึกลายเซ็นก่อนค่ะ — เปิดเว็บ → โปรไฟล์ → ลายเซ็น',
  REASON_REQUIRED: 'ต้องใส่เหตุผลด้วยค่ะ เช่น "ตีกลับ 2 แก้วันที่ก่อน"',
  NO_SUCH_DOCUMENT: 'ไม่พบเอกสารนี้ค่ะ',
  REJECTED_FILE_REMOVED: 'เอกสารนี้ถูกตีกลับและลบไฟล์ไปแล้วค่ะ',
};

/**
 * Signing from the chat.
 *
 * Hands straight to the website's own approve — same permission checks, same
 * stamping of the PDF, same notifications to everyone downstream. A signature
 * given on a phone is the same act as one given in a browser, so it must not
 * be a second implementation that can drift.
 */
async function approveFromLine(sql, me, lineUserId, rest) {
  const found = await resolveDoc(sql, me, lineUserId, rest);
  if (found.error) return text(found.error, MENU);

  const result = await (await approveDocument(sql, me, found.doc.id)).json();
  if (result.error) return text(DOC_ERROR_TH[result.error] || `ทำรายการไม่สำเร็จ (${result.error})`, MENU);

  return openDoc(sql, me, lineUserId, found.doc.id);
}

async function rejectFromLine(sql, me, lineUserId, rest) {
  const raw = String(rest || '').trim();
  const comment = raw.replace(/^(doc_[a-z0-9]+|\d{1,2})\s*/i, '').trim();
  if (!comment) {
    return text('ตีกลับต้องมีเหตุผลค่ะ เพื่อให้คนส่งรู้ว่าต้องแก้อะไร\nเช่น "ตีกลับ 2 แก้วันที่ก่อน"', MENU);
  }

  const found = await resolveDoc(sql, me, lineUserId, raw);
  if (found.error) return text(found.error, MENU);

  const result = await (await rejectDocument(sql, me, found.doc.id, comment)).json();
  if (result.error) return text(DOC_ERROR_TH[result.error] || `ทำรายการไม่สำเร็จ (${result.error})`, MENU);

  return text(`ตีกลับเรียบร้อยค่ะ\n${found.doc.title}\nเหตุผล: ${comment}\n\nระบบแจ้งผู้ส่งและเลขาฯ แล้ว`, MENU);
}

/** The ตีกลับ button: ask for the reason, then come back and do it. */
async function askWhy(sql, me, lineUserId, rest) {
  const found = await resolveDoc(sql, me, lineUserId, rest);
  if (found.error) return text(found.error, MENU);
  if (!canAct(me, found.doc, found.steps)) return text(DOC_ERROR_TH.NOT_YOUR_TURN, MENU);

  await saveFlow(sql, lineUserId, 'rejectDoc', 'reason', { docId: found.doc.id });
  return text(
    `ตีกลับ: ${found.doc.title}\n\nพิมพ์เหตุผลที่ต้องแก้ค่ะ ระบบจะส่งให้ผู้ส่งและเลขาฯ พร้อมกัน`,
    ['ยกเลิก']);
}

/** username → the name people actually call each other. */
async function nameMap(sql) {
  const rows = await sql`SELECT username, nickname, display_name FROM users`;
  const out = {};
  for (const r of rows) out[r.username] = r.nickname || r.display_name || r.username;
  return out;
}

async function listEvents(sql, me, lineUserId, today) {
  const found = (await assembledEvents(sql))
    .filter((e) => canSeeEvent(me, e))
    .filter((e) => (e.endsOn || e.startsOn) >= today)
    .sort((a, b) => (a.startsOn < b.startsOn ? -1 : 1))
    .slice(0, LIST_LIMIT);

  if (!found.length) return text('กิจกรรมที่กำลังจะถึง\n\nยังไม่มีค่ะ', MENU);

  // One card per event, swiped through — not a block of text with the dates
  // buried in it.
  const names = await nameMap(sql);
  await remember(sql, lineUserId, found.map((e) => ({ kind: 'event', id: e.id })));
  const { bubbles } = fitCarousel(found.map((e) =>
    eventCard(e, { today, names, link: pageLink('calendar') })));
  return flex(`กิจกรรมที่กำลังจะถึง (${found.length})`, bubbles, MENU);
}

// ---------------------------------------------------------------------------
// Cards: one task, event or meeting in full
// ---------------------------------------------------------------------------

/**
 * One thing, as its full card — by list number ("ดู 3"), by code ("T0042",
 * "E0007", "M0003") or by id (a tapped row).
 */
async function showOne(sql, me, lineUserId, ref, today) {
  const raw = String(ref || '').trim();
  let kind = null;
  let id = null;
  let code = null;

  if (/^\d{1,2}$/.test(raw)) {
    const found = await recall(sql, lineUserId, Number(raw));
    if (!found) return text(`ไม่พบรายการที่ ${raw} ค่ะ\nพิมพ์ "งาน" "ประชุม" หรือ "กิจกรรม" เพื่อดูรายการก่อน`, MENU);
    if (found.kind === 'doc') return openDoc(sql, me, lineUserId, raw);
    kind = found.kind; id = found.ref_id;
  } else if (/^[TEM]\d{3,6}$/i.test(raw)) {
    code = raw.toUpperCase();
    kind = { T: 'task', E: 'event', M: 'meeting' }[code[0]];
  } else {
    const m = raw.match(/^(task|event|meeting)\s+(\S+)$/);
    if (m) { kind = m[1]; id = m[2]; }
  }
  if (!kind) return text('ไม่เข้าใจว่าต้องการดูอะไรค่ะ\nลองพิมพ์ "ดู 3" หรือรหัส เช่น T0042', MENU);

  const names = await nameMap(sql);
  if (kind === 'task') {
    const task = (await assembled(sql)).find((t) => (id ? t.id === id : (t.code || '').toUpperCase() === code));
    if (!task || !canSeeTask(me, task)) return text(`ไม่พบงาน ${code || ''} ค่ะ`.trim(), MENU);
    return flex(`${task.code || ''} ${task.title} — ${STATUS_TH[task.status] || ''}`.trim(),
      taskCard(task, { today, names, canMove: canSetStatus(me, task), link: taskLink(task.id), me: me.username }), MENU);
  }
  if (kind === 'event') {
    const e = (await assembledEvents(sql)).find((x) => (id ? x.id === id : (x.code || '').toUpperCase() === code));
    if (!e || !canSeeEvent(me, e)) return text(`ไม่พบกิจกรรม ${code || ''} ค่ะ`.trim(), MENU);
    return flex(e.title, eventCard(e, { today, names, link: pageLink('calendar') }), MENU);
  }
  const { meeting, invited } = await findMeeting(sql, me, (m) => (id ? m.id === id : (m.code || '').toUpperCase() === code));
  if (!meeting) return text(`ไม่พบการประชุม ${code || ''} ค่ะ`.trim(), MENU);
  return flex(meeting.title, meetingCard(meeting, {
    today, me: me.username, canReply: invited && meetingOpenForReplies(rowOf(meeting)), link: pageLink('work'),
  }), MENU);
}

/** A meeting the person may see, with whether they are on its guest list. */
async function findMeeting(sql, me, match) {
  const roster = await sql`SELECT * FROM users`;
  const all = await assembleMeetings(sql, roster);
  const meeting = all.find(match);
  if (!meeting) return { meeting: null, invited: false };
  const secretary = isSecretary(me);
  if (!canSeeMeeting(me, meeting, meeting.people, { isSecretary: secretary })) return { meeting: null, invited: false };
  return { meeting, invited: meeting.people.some((p) => p.username === me.username) };
}

/** canReply reads the database's field names; the assembled meeting uses the page's. */
const rowOf = (m) => ({ status: m.status, meets_on: m.meetsOn, meets_at: m.meetsAt });

/**
 * "ความคืบหน้า" — every open task of mine as a card with its tracker, most
 * urgent first. The question this answers is the one people message each
 * other in the group to ask, and a swipe through cards answers it in seconds.
 */
async function myProgress(sql, me, lineUserId, today) {
  const mine = (await assembled(sql))
    .filter((t) => canSeeTask(me, t))
    // The tasks I am doing, and after them the ones I was asked to follow —
    // "how is it going" is exactly what a viewer is there to ask.
    .filter((t) => ((t.assignees || []).includes(me.username) || (t.viewers || []).includes(me.username)) &&
      t.status !== 'done')
    .sort((a, b) => {
      const aw = (a.assignees || []).includes(me.username) ? 0 : 1;
      const bw = (b.assignees || []).includes(me.username) ? 0 : 1;
      return aw - bw || byUrgency(today)(a, b);
    });
  if (!mine.length) return text('ไม่มีงานค้างของคุณค่ะ 🎉', MENU);

  const names = await nameMap(sql);
  await remember(sql, lineUserId, mine.slice(0, 10).map((t) => ({ kind: 'task', id: t.id })));
  const { bubbles, dropped } = fitCarousel(mine.map((t) =>
    taskCard(t, { today, names, canMove: canSetStatus(me, t), link: taskLink(t.id), me: me.username })));
  const left = mine.length - bubbles.length;
  const out = [flex(`ความคืบหน้างานของฉัน (${mine.length})`, bubbles, left ? null : MENU)];
  if (left) out.push(text(`แสดง ${bubbles.length} จาก ${mine.length} งาน · ดูทั้งหมดบนเว็บ ${pageLink('work') || ''}`.trim(), MENU));
  void dropped;
  return out;
}

/** "ประชุม" — the meetings ahead that I am invited to, as cards. */
async function listMeetings(sql, me, lineUserId, today) {
  const roster = await sql`SELECT * FROM users`;
  const secretary = isSecretary(me);
  const all = (await assembleMeetings(sql, roster))
    .filter((m) => m.status === 'planned' && m.meetsOn >= today)
    .filter((m) => canSeeMeeting(me, m, m.people, { isSecretary: secretary }))
    // Mine first: an invitation is something to answer; a meeting I can see
    // because I run the committee is only something to know about.
    .sort((a, b) => {
      const ai = a.people.some((p) => p.username === me.username) ? 0 : 1;
      const bi = b.people.some((p) => p.username === me.username) ? 0 : 1;
      if (ai !== bi) return ai - bi;
      return (a.meetsOn + (a.meetsAt || '')) < (b.meetsOn + (b.meetsAt || '')) ? -1 : 1;
    })
    .slice(0, 10);
  if (!all.length) return text('ไม่มีการประชุมที่กำลังจะถึงค่ะ', MENU);
  await remember(sql, lineUserId, all.map((m) => ({ kind: 'meeting', id: m.id })));
  const { bubbles } = fitCarousel(all.map((m) => meetingCard(m, {
    today, me: me.username,
    canReply: m.people.some((p) => p.username === me.username) && meetingOpenForReplies(rowOf(m)),
    link: pageLink('work'),
  })));
  return flex(`การประชุมที่กำลังจะถึง (${all.length})`, bubbles, MENU);
}

/** What a button on a card asked for — see fromPostback. */
async function cardAction(sql, me, lineUserId, typed, today) {
  const parts = typed.slice(1).split(/\s+/);
  const [verb, a, b] = parts;
  const restAfterA = parts.slice(2).join(' ').trim();

  if (verb === 'open') return showOne(sql, me, lineUserId, `${a} ${b}`, today);

  if (verb === 'brief-decide') return decideBriefFromLine(sql, me, a, restAfterA);

  if (verb === 'desk') {
    if (a === 'overview') return showDesk(sql, me, restAfterA, today);
    if (a === 'schedule') return showChairSchedule(sql, me, restAfterA, today);
    if (a === 'briefs') return showBriefs(sql, me, restAfterA);
  }

  if (verb === 'task-status') {
    const task = (await assembled(sql)).find((t) => t.id === a);
    if (!task || !canSeeTask(me, task)) return text('ไม่พบงานนี้แล้วค่ะ', MENU);
    if (!canSetStatus(me, task)) {
      return text(`ไม่มีสิทธิ์เปลี่ยนสถานะงาน "${task.title}" ค่ะ\nเปลี่ยนได้เฉพาะผู้ที่ถูกแท็ก ผู้สร้างงาน และแอดมิน`, MENU);
    }
    if (!TASK_STEPS.some((s) => s.key === b)) return text('ไม่รู้จักสถานะนี้ค่ะ', MENU);
    await setTaskStatus(sql, task.id, b);
    // The card comes back with the tracker moved on — the reply IS the proof
    // that it worked, rather than a line of text saying so.
    const fresh = (await assembled(sql)).find((t) => t.id === task.id);
    const names = await nameMap(sql);
    return flex(`${task.title} → ${STATUS_TH[b]}`,
      taskCard(fresh, { today, names, canMove: true, link: taskLink(fresh.id), me: me.username }), MENU);
  }

  /** เลื่อนกำหนด: the date LINE's calendar returned for this task. */
  if (verb === 'task-due') {
    const task = (await assembled(sql)).find((t) => t.id === a);
    if (!task || !canSeeTask(me, task)) return text('ไม่พบงานนี้แล้วค่ะ', MENU);
    if (!canSetStatus(me, task)) return text(`ไม่มีสิทธิ์เลื่อนกำหนดงาน "${task.title}" ค่ะ`, MENU);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b || '')) return text('ไม่เข้าใจวันที่ค่ะ', MENU);
    await sql`UPDATE tasks SET due_date = ${b}, updated_at = now() WHERE id = ${task.id}`;
    const fresh = (await assembled(sql)).find((t) => t.id === task.id);
    const names = await nameMap(sql);
    return flex(`${task.title} → กำหนดส่ง ${sayDate(b, today)}`,
      taskCard(fresh, { today, names, canMove: true, link: taskLink(fresh.id), me: me.username }), MENU);
  }

  /** A button on a draft card that is no longer open (saved, cancelled or a day old). */
  if (verb === 'draft') {
    return text('การ์ดร่างนี้ปิดไปแล้วค่ะ กด "เพิ่มงาน" เพื่อเริ่มใหม่', MENU);
  }

  if (verb === 'task-pick') {
    const task = (await assembled(sql)).find((t) => t.id === a);
    if (!task || !canSeeTask(me, task) || !canSetStatus(me, task)) return text('เปลี่ยนสถานะงานนี้ไม่ได้ค่ะ', MENU);
    return flex(`เปลี่ยนสถานะ: ${task.title}`, listBubble({
      title: 'เปลี่ยนสถานะเป็น…',
      subtitle: task.title,
      rows: TASK_STEPS.map((s, i) => ({
        number: i + 1,
        title: (s.key === task.status ? '● ' : '○ ') + s.label + (s.key === task.status ? ' (ตอนนี้)' : ''),
        data: s.key === task.status ? null : `task:status:${task.id}:${s.key}`,
        say: s.key === task.status ? null : `${task.title} → ${s.label}`,
      })),
    }), MENU);
  }

  if (verb === 'meeting-reply') {
    if (!['accepted', 'declined'].includes(b)) return text('ไม่เข้าใจคำตอบค่ะ', MENU);
    const { meeting, invited } = await findMeeting(sql, me, (m) => m.id === a);
    if (!meeting || !invited) return text('ไม่พบคำเชิญนี้ค่ะ', MENU);
    if (!meetingOpenForReplies(rowOf(meeting))) return text('การประชุมนี้เริ่มไปแล้ว ตอบไม่ได้แล้วค่ะ', MENU);
    await sql`UPDATE meeting_people SET reply = ${b}, replied_at = now()
              WHERE meeting_id = ${meeting.id} AND username = ${me.username}`;
    const again = (await findMeeting(sql, me, (m) => m.id === a)).meeting;
    return flex(b === 'accepted' ? 'ตอบรับแล้ว' : 'ตอบว่าไม่เข้าร่วมแล้ว', meetingCard(again, {
      today, me: me.username, canReply: true, link: pageLink('work'),
    }), MENU);
  }

  return text('ไม่เข้าใจคำสั่งค่ะ', MENU);
}

// ---------------------------------------------------------------------------
// Chair's Desk, Schedule & Decision Briefs (#/desk in LINE)
// ---------------------------------------------------------------------------

const EXEC_ROLE_RE = /(?:exec|director|deputy|head|president|chair|ประธาน|รองประธาน|ผู้ช่วยประธาน|หัวหน้าฝ่าย)/i;

const deskDisplayName = (u) => u?.display_name || u?.sheet_name || u?.nickname || u?.username || '';

function hasPrincipalRole(user) {
  if (!user) return false;
  if (user.access === 'admin' || user.access === 'coadmin') return true;
  if (Boolean(user.is_head || user.isHead)) return true;
  return EXEC_ROLE_RE.test(String(user.position || ''));
}

function deskToIsoDate(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0'),
  ].join('-');
}

function deskFromStamp(ts) {
  if (!ts) return { on: null, at: null };
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return { on: null, at: null };
  const t = new Date(d.getTime() + 7 * 3600000).toISOString();
  return { on: t.slice(0, 10), at: t.slice(11, 16) };
}

const deskToStamp = (on, at) => `${on}T${at}:00+07:00`;

function deskMeetingEndMs(row) {
  const on = deskToIsoDate(row.meets_on);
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

function parseBriefArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function formatLineBrief(row, names = {}) {
  return {
    id: row.id,
    code: row.code || null,
    principal: row.principal,
    principalName: names[row.principal] || row.principal,
    submittedBy: row.submitted_by,
    submittedByName: names[row.submitted_by] || row.submitted_by,
    dept: row.dept || '',
    title: row.title,
    summary: row.summary || '',
    background: row.background || '',
    options: parseBriefArray(row.options),
    recommendation: row.recommendation || '',
    urgency: row.urgency || 'normal',
    due: row.due || '',
    status: row.status || 'triage',
    triagedBy: row.triaged_by || '',
    triagedAt: row.triaged_at || null,
    triageNote: row.triage_note || '',
    chosenOption: row.chosen_option || '',
    decisionNote: row.decision_note || '',
    decidedAt: row.decided_at || null,
    taskId: row.task_id || '',
    docId: row.doc_id || '',
    meetingId: row.meeting_id || '',
    links: parseBriefArray(row.links),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function resolvePrincipalArg(sql, me, rawArg, scope) {
  const q = String(rawArg || '').trim().replace(/^@+/, '');
  if (!q) return { ok: true, principal: null };

  const users = await sql`
    SELECT username, display_name, sheet_name, nickname, position, department
    FROM users
    WHERE active = true AND suspended = false`;
  const ql = q.toLowerCase();
  const found =
    users.find((u) => [u.username, u.nickname, u.display_name, u.sheet_name]
      .filter(Boolean).some((v) => String(v).trim().toLowerCase() === ql))
    || matchPerson(q, users)
    || users.find((u) => [u.username, u.nickname, u.display_name, u.sheet_name]
      .filter(Boolean).some((v) => String(v).toLowerCase().includes(ql)))
    || null;

  if (!found) {
    return { ok: false, message: `ไม่พบรายชื่อผู้บริหาร "${q}" ค่ะ` };
  }
  if (!actsForOrSelf(me, found.username, scope)) {
    const label = deskDisplayName(found);
    if (scope === 'schedule') {
      return { ok: false, message: `ขออภัยค่ะ คุณไม่มีสิทธิ์ดูตารางของ ${label} ค่ะ` };
    }
    if (scope === 'briefs') {
      return { ok: false, message: `ขออภัยค่ะ คุณไม่มีสิทธิ์ดูบรีฟรอตัดสินใจของ ${label} ค่ะ` };
    }
    return { ok: false, message: `ขออภัยค่ะ คุณไม่มีสิทธิ์เข้าถึงโต๊ะประธานของ ${label} ค่ะ` };
  }
  return { ok: true, principal: found.username };
}

async function showDesk(sql, me, arg, today) {
  let principal;
  if (arg && String(arg).trim()) {
    const res = await resolvePrincipalArg(sql, me, arg, null);
    if (!res.ok) return text(res.message, MENU);
    principal = res.principal;
  } else {
    principal = assistingPrincipals(me)[0] || me.username;
  }

  const isSelf = principal === me.username;
  if (!isSelf && !canAssistPrincipal(me, principal, null)) {
    return text('ขออภัยค่ะ คุณไม่มีสิทธิ์เข้าถึงโต๊ะประธานของท่านนี้ค่ะ', MENU);
  }

  const [pRow] = await sql`
    SELECT username, display_name, sheet_name, nickname, position, access,
           department, is_head, all_departments, office_approval
    FROM users
    WHERE username = ${principal} AND active = TRUE AND suspended = FALSE`;
  if (!pRow) return text('ไม่พบข้อมูลผู้บริหารค่ะ', MENU);

  const scopes = isSelf
    ? Object.fromEntries(ASSISTANT_SCOPES.map((k) => [k, true]))
    : scopeForPrincipal(me, principal);
  const plus2 = addDays(today, 2);
  const plus14 = addDays(today, 14);
  const minus4 = addDays(today, -4);

  let bookingRequests = [];
  let todayAppointments = [];
  if (scopes.schedule) {
    const brRows = await sql`
      SELECT id, host, requester, guest_name, "on", at, to_time, title, place, status
      FROM booking_requests
      WHERE host = ${principal} AND status = 'pending'
      ORDER BY "on" ASC, at ASC, created_at ASC`;
    const apptRows = await sql`
      SELECT id, owner, kind, title, place, starts_at, ends_at, with_user, guest_name
      FROM appointments
      WHERE owner = ${principal}
        AND ends_at >= ${deskToStamp(today, '00:00')}::timestamptz
        AND starts_at <= GREATEST(now() + interval '48 hours', ${deskToStamp(plus2, '00:00')}::timestamptz)
      ORDER BY starts_at ASC`;
    bookingRequests = brRows.map((r) => ({
      id: r.id, host: r.host, on: r.on, at: r.at, toTime: r.to_time, title: r.title, place: r.place || '',
    }));
    todayAppointments = apptRows.map((r) => {
      const s = deskFromStamp(r.starts_at);
      const e = deskFromStamp(r.ends_at);
      return {
        id: r.id, kind: r.kind, on: s.on, at: s.at, toTime: e.at, to: e.at,
        title: r.title, place: r.place || '',
      };
    });
  }

  let pendingDocs = [];
  if (scopes.documents) {
    const docRows = await sql`
      WITH current_step AS (
        SELECT DISTINCT ON (s.doc_id)
               s.doc_id, s.position, s.role, s.username, s.state
        FROM doc_steps s
        JOIN documents d ON d.id = s.doc_id
        WHERE s.state IN ('waiting', 'active')
          AND d.stage NOT IN ('rejected', 'sent', 'done')
        ORDER BY s.doc_id, s.position ASC
      )
      SELECT d.id, d.doc_code, d.doc_number, d.title, d.stage, d.priority,
             cs.role AS step_role
      FROM current_step cs
      JOIN documents d ON d.id = cs.doc_id
      WHERE cs.username = ${principal}
      ORDER BY d.updated_at DESC, d.created_at DESC`;
    pendingDocs = docRows.map((r) => ({
      id: r.id,
      code: r.doc_code || r.doc_number || null,
      title: r.title,
      stage: r.stage,
      stepRole: r.step_role || '',
      stepLabel: ROLE_TH[r.step_role] || r.step_role || '',
    }));
  }

  let briefs = [];
  if (scopes.briefs) {
    const briefRows = await sql`
      SELECT * FROM decision_briefs
      WHERE principal = ${principal} AND status <> 'decided'
      ORDER BY
        CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        NULLIF(due, '') ASC NULLS LAST,
        created_at DESC`;
    const names = await nameMap(sql);
    briefs = briefRows.map((b) => formatLineBrief(b, names));
  }

  const canViewTasks = Boolean(scopes.tasks || scopes.viewAll);
  let overdueTasks = [];
  if (canViewTasks) {
    const deptRows = await sql`SELECT department FROM user_departments WHERE username = ${principal}`;
    const rawDepts = deptRows.map((r) => r.department);
    if (pRow.department) rawDepts.push(pRow.department);
    const pDepts = expandAccess(rawDepts);
    const taskRows = pDepts.length
      ? await sql`
          SELECT DISTINCT t.id, t.code, t.title, t.status, t.due_date
          FROM tasks t
          WHERE t.status <> 'done' AND t.due_date IS NOT NULL AND t.due_date < ${today}::date
            AND (
              t.created_by = ${principal}
              OR t.on_behalf_of = ${principal}
              OR t.department = ANY(${pDepts}::text[])
              OR EXISTS (SELECT 1 FROM task_people tp WHERE tp.task_id = t.id AND tp.username = ${principal})
              OR EXISTS (SELECT 1 FROM task_viewers tv WHERE tv.task_id = t.id AND tv.username = ${principal})
              OR EXISTS (SELECT 1 FROM task_departments td WHERE td.task_id = t.id AND td.department = ANY(${pDepts}::text[]))
            )`
      : await sql`
          SELECT DISTINCT t.id, t.code, t.title, t.status, t.due_date
          FROM tasks t
          WHERE t.status <> 'done' AND t.due_date IS NOT NULL AND t.due_date < ${today}::date
            AND (
              t.created_by = ${principal}
              OR t.on_behalf_of = ${principal}
              OR EXISTS (SELECT 1 FROM task_people tp WHERE tp.task_id = t.id AND tp.username = ${principal})
              OR EXISTS (SELECT 1 FROM task_viewers tv WHERE tv.task_id = t.id AND tv.username = ${principal})
            )`;
    overdueTasks = taskRows;
  }

  let upcomingMeetings = [];
  let meetingsNeedingSummary = [];
  if (scopes.meetings) {
    const mtgRows = await sql`
      SELECT m.id, m.code, m.title, m.meets_on, m.meets_at, m.ends_at, m.place, m.status,
             mcn.summary_sent_at
      FROM meetings m
      LEFT JOIN meeting_chair_notes mcn
        ON mcn.meeting_id = m.id AND mcn.principal = ${principal}
      WHERE m.status <> 'cancelled'
        AND m.meets_on BETWEEN ${minus4}::date AND ${plus14}::date
        AND (
          m.created_by = ${principal}
          OR m.on_behalf_of = ${principal}
          OR EXISTS (
            SELECT 1 FROM meeting_people mp
            WHERE mp.meeting_id = m.id AND mp.username = ${principal} AND mp.reply <> 'declined'
          )
        )
      ORDER BY m.meets_on ASC, m.meets_at ASC NULLS LAST`;
    const nowMs = Date.now();
    const cutoff72hMs = nowMs - 72 * 3600 * 1000;
    const minus3 = addDays(today, -3);
    for (const m of mtgRows) {
      const on = deskToIsoDate(m.meets_on);
      const endMs = deskMeetingEndMs(m);
      if (m.status === 'planned' && on >= today && on <= plus14 && (endMs === null || endMs > nowMs)) {
        upcomingMeetings.push({
          id: m.id, code: m.code, title: m.title, meetsOn: on, meetsAt: m.meets_at || null, place: m.place || '',
        });
      }
      if (!m.summary_sent_at) {
        const endedRecently = m.status === 'held'
          ? (on >= minus3 && on <= today) || (endMs !== null && endMs >= cutoff72hMs && endMs <= nowMs)
          : (endMs !== null && endMs <= nowMs && endMs >= cutoff72hMs);
        if (endedRecently) {
          meetingsNeedingSummary.push({ id: m.id, code: m.code, title: m.title, meetsOn: on });
        }
      }
    }
  }

  const isAssistingAnyone = assistingPrincipals(me).length > 0;
  const hasPending = Boolean(
    bookingRequests.length || todayAppointments.length || pendingDocs.length
    || briefs.length || overdueTasks.length || upcomingMeetings.length
    || meetingsNeedingSummary.length,
  );
  if (isSelf && !isAssistingAnyone && !hasPrincipalRole(me) && !hasPending) {
    const [{ hasAssistants }] = await sql`
      SELECT EXISTS (
        SELECT 1 FROM user_assistants WHERE principal = ${me.username} AND active = TRUE
      ) AS "hasAssistants"`;
    if (!hasAssistants) {
      return text('ตอนนี้คุณยังไม่ได้เป็นผู้ช่วยของประธานท่านใด และไม่มีรายการค้างบนโต๊ะประธานค่ะ', MENU);
    }
  }

  const pName = deskDisplayName(pRow);
  const overview = {
    principal: {
      username: pRow.username,
      name: pName,
      role: pRow.position || '',
      dept: pRow.department || null,
      department: pRow.department || null,
      officeApproval: Boolean(pRow.office_approval),
    },
    date: today,
    isSelf,
    scopes,
    bookingRequests,
    todayAppointments,
    pendingDocs,
    briefs,
    overdueTasks,
    upcomingMeetings,
    meetingsNeedingSummary,
    kpis: {
      pendingApprovalsCount: scopes.documents ? pendingDocs.length : 0,
      urgentBriefsCount: scopes.briefs
        ? briefs.filter((b) => b.status !== 'decided' && b.urgency === 'urgent').length
        : 0,
      overdueTasksCount: canViewTasks ? overdueTasks.length : 0,
      pendingBookingsCount: scopes.schedule ? bookingRequests.length : 0,
    },
  };

  return flex(`โต๊ะประธาน · ${pName} ค่ะ`, deskSummaryBubble(overview, siteUrl()), MENU);
}

async function showChairSchedule(sql, me, arg, today) {
  let principal;
  if (arg && String(arg).trim()) {
    const res = await resolvePrincipalArg(sql, me, arg, 'schedule');
    if (!res.ok) return text(res.message, MENU);
    principal = res.principal;
  } else {
    principal = assistingPrincipals(me, 'schedule')[0] || me.username;
  }

  const isActingFor = principal !== me.username;
  if (isActingFor && !canAssistPrincipal(me, principal, 'schedule')) {
    return text('ขออภัยค่ะ คุณไม่มีสิทธิ์ดูตารางของท่านนี้ค่ะ', MENU);
  }

  const [pRow] = await sql`
    SELECT username, display_name, sheet_name, nickname, position, department
    FROM users
    WHERE username = ${principal} AND active = TRUE AND suspended = FALSE`;
  if (!pRow) return text('ไม่พบข้อมูลผู้บริหารค่ะ', MENU);

  const scope = isActingFor ? scopeForPrincipal(me, principal) : null;
  const seeGoogleTitles = !isActingFor || Boolean(scope?.seeGoogleTitles);

  const apptRows = await sql`
    SELECT id, kind, title, place, starts_at, ends_at
    FROM appointments
    WHERE owner = ${principal}
      AND ends_at >= ${deskToStamp(today, '00:00')}::timestamptz
      AND starts_at < ${deskToStamp(addDays(today, 1), '00:00')}::timestamptz
    ORDER BY starts_at ASC`;
  const appointments = apptRows.map((r) => {
    const s = deskFromStamp(r.starts_at);
    const e = deskFromStamp(r.ends_at);
    return {
      id: r.id,
      kind: r.kind,
      title: r.title,
      place: r.place || '',
      on: s.on,
      at: s.at,
      to: e.at,
      toTime: e.at,
    };
  });

  const plus7 = addDays(today, 7);
  const mtgRows = await sql`
    SELECT m.id, m.code, m.title, m.meets_on, m.meets_at, m.ends_at, m.place, m.status
    FROM meetings m
    WHERE m.status <> 'cancelled'
      AND m.meets_on BETWEEN ${today}::date AND ${plus7}::date
      AND (
        m.created_by = ${principal}
        OR m.on_behalf_of = ${principal}
        OR EXISTS (
          SELECT 1 FROM meeting_people mp
          WHERE mp.meeting_id = m.id AND mp.username = ${principal} AND mp.reply <> 'declined'
        )
      )
    ORDER BY m.meets_on ASC, m.meets_at ASC NULLS LAST`;

  const todayMeetings = [];
  const upcomingMeetings = [];
  for (const m of mtgRows) {
    const on = deskToIsoDate(m.meets_on);
    const shaped = {
      id: m.id,
      code: m.code || null,
      title: m.title,
      meetsOn: on,
      meetsAt: m.meets_at || null,
      endsAt: m.ends_at || null,
      place: m.place || '',
    };
    if (on === today) todayMeetings.push(shaped);
    else if (m.status === 'planned') upcomingMeetings.push(shaped);
  }

  let googleList = [];
  try {
    const status = await linkStatus(sql, principal);
    if (status.linked && googleConfigured()) {
      const got = await googleEvents(sql, principal, today, today, { titles: seeGoogleTitles });
      googleList = (isActingFor && !seeGoogleTitles)
        ? (got.events || []).map((ev) => ({
            on: ev.on,
            at: ev.at,
            toOn: ev.toOn,
            to: ev.to,
            title: 'ไม่ว่าง (Google Calendar)',
          }))
        : (got.events || []);
    }
  } catch { /* unreachable Google Calendar does not fail the reply */ }

  const pName = deskDisplayName(pRow);
  const card = chairScheduleBubble({
    principal: {
      username: pRow.username,
      name: pName,
      role: pRow.position || '',
      dept: pRow.department || null,
    },
    date: today,
    seeGoogleTitles,
    appointments,
    meetings: todayMeetings,
    upcomingMeetings,
    googleEvents: googleList,
  }, siteUrl());

  return flex(`ตารางวันนี้ · ${pName} ค่ะ`, card, MENU);
}

async function showBriefs(sql, me, arg) {
  let targets;
  if (arg && String(arg).trim()) {
    const res = await resolvePrincipalArg(sql, me, arg, 'briefs');
    if (!res.ok) return text(res.message, MENU);
    targets = [res.principal];
  } else {
    targets = [...new Set([me.username, ...assistingPrincipals(me, 'briefs')])];
  }

  const rows = await sql`
    SELECT * FROM decision_briefs
    WHERE principal = ANY(${targets}::text[])
      AND status IN ('triage', 'ready')
    ORDER BY
      CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
      CASE status WHEN 'ready' THEN 0 ELSE 1 END,
      NULLIF(due, '') ASC NULLS LAST,
      created_at DESC
    LIMIT 10`;

  if (!rows.length) {
    return text('ตอนนี้ไม่มี Decision Brief ที่รอตัดสินใจค่ะ', MENU);
  }

  const names = await nameMap(sql);
  const baseUrl = siteUrl();
  const cards = rows.map((row) => briefCard(formatLineBrief(row, names), {
    isPrincipal: me.username === row.principal,
    baseUrl,
  }));
  const { bubbles } = fitCarousel(cards);
  return flex(`Decision Brief รอตัดสินใจ (${rows.length}) ค่ะ`, bubbles, MENU);
}

async function showBriefCode(sql, me, codeRaw) {
  const code = String(codeRaw || '').trim().toUpperCase();
  const [row] = await sql`SELECT * FROM decision_briefs WHERE upper(code) = ${code} LIMIT 1`;
  if (!row) return text(`ไม่พบ Decision Brief ${code} ค่ะ`, MENU);
  const allowed = me.username === row.principal
    || me.username === row.submitted_by
    || canAssistPrincipal(me, row.principal, 'briefs');
  if (!allowed) {
    return text('ขออภัยค่ะ คุณไม่มีสิทธิ์ดู Decision Brief นี้ค่ะ', MENU);
  }
  const names = await nameMap(sql);
  const b = formatLineBrief(row, names);
  return flex(`${b.code || ''} ${b.title}`.trim(), briefCard(b, {
    isPrincipal: me.username === b.principal,
    baseUrl: siteUrl(),
  }), MENU);
}

async function decideBriefFromLine(sql, me, briefId, optId) {
  if (!briefId) return text('ไม่พบ Decision Brief ที่ระบุค่ะ', MENU);
  const [brief] = await sql`SELECT * FROM decision_briefs WHERE id = ${briefId}`;
  if (!brief) return text('ไม่พบ Decision Brief นี้แล้วค่ะ', MENU);

  // STRICT PRINCIPAL-ONLY CHECK: zero DB updates if actor is not brief.principal.
  if (me.username !== brief.principal) {
    return text('ขออภัยค่ะ เฉพาะเจ้าของเรื่อง (ประธาน) เท่านั้นที่สามารถกดตัดสินใจได้ค่ะ', MENU);
  }
  if (brief.status === 'decided') {
    return text(`เรื่อง "${brief.title}" (${brief.code || brief.id}) ได้ตัดสินใจไปแล้วค่ะ`, MENU);
  }

  const options = parseBriefArray(brief.options);
  const matched = options.find((o) => String(o?.id || '') === optId);
  if (options.length && !matched) {
    return text('ไม่พบตัวเลือกที่ระบุใน Decision Brief นี้ค่ะ', MENU);
  }
  const chosenOption = optId || matched?.id || '';
  const chosenLabel = matched?.label || chosenOption || 'ยืนยัน';

  const [updated] = await sql`
    UPDATE decision_briefs
    SET status        = 'decided',
        chosen_option = ${chosenOption},
        decided_at    = now(),
        updated_at    = now()
    WHERE id = ${brief.id} AND status <> 'decided'
    RETURNING *`;
  if (!updated) {
    return text(`เรื่อง "${brief.title}" (${brief.code || brief.id}) ได้ตัดสินใจไปแล้วค่ะ`, MENU);
  }

  const assistants = await notifyAssistantsOf(sql, brief.principal, 'briefs');
  const notifyTargets = [...new Set([brief.submitted_by, ...assistants].filter((u) => u && u !== me.username))];
  if (notifyTargets.length) {
    const { loud, quiet } = await sortRecipients(sql, notifyTargets, {
      category: 'desk', scope: 'brief', id: brief.id,
    });
    const to = loud.concat(quiet);
    if (to.length) {
      const pName = me.display_name || me.nickname || me.username;
      const codePrefix = updated.code ? ` (${updated.code})` : '';
      const notifTitle = `ตัดสินใจแล้ว${codePrefix}: ${updated.title}`;
      const notifBody = `${pName} · เลือก: ${chosenLabel}`;
      const idFor = {};
      for (const u of to) {
        idFor[u] = `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      }
      await sql`
        INSERT INTO notifications (id, username, task_id, kind, title, body)
        SELECT i, u, ${null}, ${'desk'}, ${notifTitle}, ${notifBody}
        FROM unnest(${to.map((u) => idFor[u])}::text[], ${to}::text[]) AS t(i, u)`;
      if (loud.length) {
        try {
          await sendToMany(sql, loud, (u) => ({
            id: idFor[u],
            title: notifTitle,
            body: notifBody,
            level: 'normal',
            tag: `brief-${brief.id}`,
            url: '/#/desk',
          }));
        } catch (err) {
          console.error('[line] brief decide push failed:', String(err?.message || err).slice(0, 200));
        }
      }
    }
  }

  const names = await nameMap(sql);
  const formatted = formatLineBrief(updated, names);
  const card = briefCard(formatted, { isPrincipal: true, baseUrl: siteUrl() });
  const confirmMsg = `บันทึกการตัดสินใจเรื่อง "${formatted.title}" (${formatted.code || formatted.id}) เรียบร้อยแล้วค่ะ\nมติที่เลือก: ${chosenLabel} ค่ะ`;
  return [
    flex(`ตัดสินใจแล้ว: ${formatted.title}`, card),
    text(confirmMsg, MENU),
  ];
}

/** Most urgent first, the same order the website shows. */
const byUrgency = (today) => (a, b) => {
  const late = (t) => (t.dueDate && t.dueDate < today ? 0 : 1);
  if (late(a) !== late(b)) return late(a) - late(b);
  if ((a.dueDate || '9999') !== (b.dueDate || '9999')) {
    return (a.dueDate || '9999') < (b.dueDate || '9999') ? -1 : 1;
  }
  const rank = { highest: 0, high: 1, medium: 2, low: 3 };
  return (rank[a.priority] ?? 2) - (rank[b.priority] ?? 2);
};

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

async function addTask(sql, me, body, today) {
  const people = await sql`SELECT username, display_name, nickname FROM users WHERE active = true`;
  const parsed = parseTaskLine(body, people, today);

  if (!parsed.title) {
    return text('ยังไม่ได้ใส่ชื่องานค่ะ\n\nตัวอย่าง:\nเพิ่มงาน ติดต่อสถานที่ 20/11 18:00 @กุ๊งกิ๊ง #เนื้อหา !ด่วน');
  }

  // Filing follows the same rule as the website: your own teamspace unless you
  // name one you are allowed to post to.
  let department = me.department || null;
  const named = parsed.departments[0];
  if (named) {
    if (!canPostTo(me, named.key)) {
      return text(`ไม่มีสิทธิ์สร้างงานในฝ่าย ${named.key} ค่ะ`);
    }
    department = named.key;
  }

  const id = `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const assignees = parsed.assignees.length ? parsed.assignees : [me.username];

  await sql`
    INSERT INTO tasks (id, code, title, description, due_date, due_time, status, priority,
                       department, created_by, notify)
    VALUES (${id}, 'T' || code_pad(nextval('task_code_seq')),
            ${parsed.title.slice(0, 200)}, ${''},
            ${parsed.dueDate}, ${parsed.dueTime}, 'todo',
            ${parsed.priority || 'medium'}, ${department}, ${me.username}, ${'7d,24h,due'})`;

  await sql`
    INSERT INTO task_people (task_id, username)
    SELECT ${id}, u FROM unnest(${assignees}::text[]) AS u ON CONFLICT DO NOTHING`;

  if (parsed.departments.length) {
    await sql`
      INSERT INTO task_departments (task_id, department, scope)
      SELECT ${id}, d, s
      FROM unnest(${parsed.departments.map((d) => d.key)}::text[],
                  ${parsed.departments.map((d) => d.scope)}::text[]) AS t(d, s)
      ON CONFLICT DO NOTHING`;
  }

  const lines = [`สร้างงานแล้ว: ${parsed.title}`];
  lines.push(`กำหนดส่ง: ${sayDate(parsed.dueDate, today)}${parsed.dueTime ? ` ${parsed.dueTime} น.` : ''}`);
  lines.push(`ผู้รับผิดชอบ: ${assignees.join(', ')}`);
  if (department) lines.push(`ฝ่าย: ${department}`);
  // Anything not understood is said out loud rather than dropped in silence.
  if (parsed.unknownPeople.length) lines.push(`⚠ ไม่พบชื่อ: ${parsed.unknownPeople.join(', ')}`);
  if (parsed.unknownDepts.length) lines.push(`⚠ ไม่พบฝ่าย: ${parsed.unknownDepts.join(', ')}`);
  if (!parsed.dueDate) lines.push('⚠ ยังไม่ได้ใส่วันครบกำหนด');

  return text(lines.join('\n'), MENU);
}

async function addEvent(sql, me, body, today) {
  const people = await sql`SELECT username, display_name, nickname FROM users WHERE active = true`;
  const parsed = parseTaskLine(body, people, today);

  if (!parsed.title) return text('ยังไม่ได้ใส่ชื่อกิจกรรมค่ะ\n\nตัวอย่าง:\nเพิ่มกิจกรรม ซ้อมใหญ่ 20/11 14:00');
  if (!parsed.dueDate) return text('กิจกรรมต้องมีวันที่ค่ะ\n\nตัวอย่าง:\nเพิ่มกิจกรรม ซ้อมใหญ่ 20/11 14:00');

  const id = `e_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await sql`
    INSERT INTO events (id, code, title, description, starts_on, starts_at, ends_on, ends_at,
                        all_day, place, department, colour, notify, created_by)
    VALUES (${id}, 'E' || code_pad(nextval('event_code_seq')),
            ${parsed.title.slice(0, 200)}, ${''},
            ${parsed.dueDate}, ${parsed.dueTime}, ${null}, ${null},
            ${!parsed.dueTime}, ${''}, ${me.department || null}, 'plum',
            ${'7d,24h,due'}, ${me.username})`;

  if (parsed.assignees.length) {
    await sql`
      INSERT INTO event_people (event_id, username)
      SELECT ${id}, u FROM unnest(${parsed.assignees}::text[]) AS u ON CONFLICT DO NOTHING`;
  }

  return text([
    `สร้างกิจกรรมแล้ว: ${parsed.title}`,
    `วันที่: ${sayDate(parsed.dueDate, today)}${parsed.dueTime ? ` ${parsed.dueTime} น.` : ' (ทั้งวัน)'}`,
  ].join('\n'), MENU);
}

async function setStatus(sql, me, lineUserId, command, today) {
  const position = Number(command.rest);
  const found = await recall(sql, lineUserId, position);
  if (!found || found.kind !== 'task') {
    return text(`ไม่พบงานลำดับที่ ${position} ค่ะ\nพิมพ์ "งาน" เพื่อดูรายการก่อน`, MENU);
  }

  const task = (await assembled(sql)).find((t) => t.id === found.ref_id);
  if (!task || !canSeeTask(me, task)) return text('ไม่พบงานนี้แล้วค่ะ', MENU);
  if (!canSetStatus(me, task)) {
    return text(`ไม่มีสิทธิ์เปลี่ยนสถานะงาน "${task.title}" ค่ะ\nเปลี่ยนได้เฉพาะผู้ที่ถูกแท็ก ผู้สร้างงาน และแอดมิน`);
  }

  await setTaskStatus(sql, task.id, command.status);
  const label = { todo: 'ยังไม่เริ่ม', doing: 'กำลังทำ', review: 'รอตรวจ', feedback: 'ตรวจแล้ว', done: 'เสร็จแล้ว' };
  return text(`${task.title}\n→ ${label[command.status]}`, MENU);
}

async function removeTask(sql, me, lineUserId, rest) {
  const confirmed = /ยืนยัน|confirm/i.test(rest);
  const position = Number(String(rest).replace(/[^\d]/g, ''));
  const found = await recall(sql, lineUserId, position);
  if (!found) return text(`ไม่พบลำดับที่ ${position} ค่ะ\nพิมพ์ "งาน" เพื่อดูรายการก่อน`, MENU);

  if (found.kind === 'event') {
    const event = (await assembledEvents(sql)).find((e) => e.id === found.ref_id);
    if (!event) return text('ไม่พบกิจกรรมนี้แล้วค่ะ', MENU);
    if (event.createdBy !== me.username && me.access !== 'admin' && me.access !== 'coadmin') {
      return text('ลบได้เฉพาะผู้สร้างกิจกรรมและแอดมินค่ะ');
    }
    if (!confirmed) return text(`จะลบกิจกรรม "${event.title}" ใช่ไหมคะ\nพิมพ์: ลบ ${position} ยืนยัน`);
    await sql`DELETE FROM events WHERE id = ${event.id}`;
    return text(`ลบกิจกรรม "${event.title}" แล้วค่ะ`, MENU);
  }

  const task = (await assembled(sql)).find((t) => t.id === found.ref_id);
  if (!task || !canSeeTask(me, task)) return text('ไม่พบงานนี้แล้วค่ะ', MENU);
  if (!canDeleteTask(me, task)) {
    return text(`ไม่มีสิทธิ์ลบงาน "${task.title}" ค่ะ\nลบได้เฉพาะผู้สร้างงานและแอดมิน`);
  }

  /**
   * Deleting is the one thing a typo cannot be taken back from, so it always
   * costs a second message. Both are replies, so asking is free.
   */
  if (!confirmed) {
    return text(`จะลบงาน "${task.title}" ใช่ไหมคะ\nพิมพ์: ลบ ${position} ยืนยัน`);
  }
  await sql`DELETE FROM tasks WHERE id = ${task.id}`;
  return text(`ลบงาน "${task.title}" แล้วค่ะ`, MENU);
}


// ---------------------------------------------------------------------------
// The guided flows
// ---------------------------------------------------------------------------

/** A conversation is abandoned after a day rather than waiting forever. */
async function activeFlow(sql, lineUserId) {
  await sql`DELETE FROM line_flows WHERE updated_at < now() - interval '1 day'`;
  const [row] = await sql`SELECT * FROM line_flows WHERE line_user_id = ${lineUserId}`;
  if (!row) return null;
  let draft = {};
  try { draft = JSON.parse(row.draft); } catch { draft = {}; }
  return { flow: row.flow, step: row.step, draft };
}

const saveFlow = (sql, lineUserId, flow, step, draft) => sql`
  INSERT INTO line_flows (line_user_id, flow, step, draft, updated_at)
  VALUES (${lineUserId}, ${flow}, ${step}, ${JSON.stringify(draft)}, now())
  ON CONFLICT (line_user_id) DO UPDATE
    SET flow = EXCLUDED.flow, step = EXCLUDED.step,
        draft = EXCLUDED.draft, updated_at = now()`;

const clearFlow = (sql, lineUserId) =>
  sql`DELETE FROM line_flows WHERE line_user_id = ${lineUserId}`;

/** Everyone the asker could put on a task. */
const roster = (sql) => sql`
  SELECT u.username, u.display_name, u.nickname, u.department,
         COALESCE((SELECT json_agg(d.department) FROM user_departments d
                   WHERE d.username = u.username), '[]') AS depts
  FROM users u WHERE u.active = true AND u.suspended = false
  ORDER BY u.display_name`;

const asPeople = (rows) => rows.map((r) => ({
  ...r,
  departments: Array.isArray(r.depts)
    ? r.depts
    : (() => { try { return JSON.parse(r.depts); } catch { return []; } })(),
}));

/**
 * Adding a task starts with one question, the name. Everything else arrives
 * already filled in on the draft card that comes back, and is changed by
 * tapping (see lib/linedraft.js).
 */
async function startAdd(sql, me, lineUserId, title = '') {
  const draft = newDraft(me, todayIso());
  if (title) {
    draft.title = title.slice(0, 200);
    await saveFlow(sql, lineUserId, 'draft', 'card', draft);
    const people = asPeople(await roster(sql));
    return draftMessage({ draft, view: 'card' }, { me, people, today: todayIso() });
  }
  await saveFlow(sql, lineUserId, 'draft', 'title', draft);
  return text('เพิ่มงาน — พิมพ์ชื่องานส่งมาได้เลยค่ะ\nเช่น ทำโปสเตอร์รับสมัครสตาฟ\n\nส่วนอื่น (กำหนดส่ง คนรับผิดชอบ ฝ่าย) จะเติมให้ก่อน แล้วแตะแก้บนการ์ดได้ค่ะ', ['ยกเลิก']);
}

/** One tap or one message while a draft card is open. */
async function draftStep(sql, me, lineUserId, state, body) {
  const today = todayIso();
  const people = asPeople(await roster(sql));
  const context = { me, people, today };
  let result;
  if (body.startsWith('#draft ')) {
    const [, verb, ...rest] = body.split(' ');
    result = applyTap(state.draft, verb, rest.join(' '), context);
  } else if (body.startsWith('#')) {
    // A button on some other card: do that, and keep the draft where it is.
    return run(sql, me, lineUserId, body);
  } else {
    result = applyText(state.draft, body, context);
  }
  if (result.cancel) {
    await clearFlow(sql, lineUserId);
    return text('ยกเลิกแล้วค่ะ ไม่ได้บันทึกอะไร\nกดปุ่มด้านล่างจอเมื่อต้องการเริ่มใหม่', []);
  }
  if (!result.draft.title) {
    await saveFlow(sql, lineUserId, 'draft', 'title', result.draft);
    return text('ยังไม่มีชื่องานค่ะ พิมพ์ชื่องานส่งมาก่อนนะคะ', ['ยกเลิก']);
  }
  if (result.save) return saveDraft(sql, me, lineUserId, result.draft, people);
  await saveFlow(sql, lineUserId, 'draft', 'card', result.draft);
  return draftMessage(result, context);
}

/**
 * One turn of a guided conversation.
 *
 * Reads the answer, decides where to go, saves, and asks the next question.
 * The flow row is written before the reply is built, so a person who answers
 * twice quickly cannot end up two questions apart from what the bot thinks.
 */
async function step(sql, me, lineUserId, state, body) {
  const people = asPeople(await roster(sql));
  const context = { me, people };

  if (state.flow === 'manage') return manageStep(sql, me, lineUserId, state, body);
  if (state.flow === 'draft') return draftStep(sql, me, lineUserId, state, body);

  /**
   * Waiting for the reason behind a ตีกลับ.
   *
   * The button cannot carry a reason nobody has written yet, so it asks for
   * one and this is where the answer lands. The reason is not optional
   * anywhere in this app: a document that comes back without one sends its
   * author hunting for somebody to ask.
   */
  if (state.flow === 'rejectDoc') {
    if (isCancel(body)) {
      await clearFlow(sql, lineUserId);
      return text('ยกเลิกแล้วค่ะ เอกสารยังอยู่ที่เดิม', MENU);
    }
    await clearFlow(sql, lineUserId);
    return rejectFromLine(sql, me, lineUserId, `${state.draft.docId} ${body}`);
  }

  const result = answer(state.step, state.draft, body, context);

  if (result.cancel) {
    await clearFlow(sql, lineUserId);
    return text('ยกเลิกแล้วค่ะ ไม่ได้บันทึกอะไร\nกดปุ่มด้านล่างจอเมื่อต้องการเริ่มใหม่', []);
  }

  if (result.restart) {
    await saveFlow(sql, lineUserId, 'add', FIRST_STEP, {});
    const q = ask(FIRST_STEP, {}, context);
    return text(q.text, q.labels);
  }

  if (result.save) return saveDraft(sql, me, lineUserId, state.draft, people);

  if (result.stay) {
    const draft = result.draft || state.draft;
    await saveFlow(sql, lineUserId, 'add', state.step, draft);
    const q = ask(state.step, draft, context);
    return text((result.note ? `${result.note}\n\n` : '') + q.text, q.labels);
  }

  const draft = result.draft;
  const to = nextStep(state.step, draft, context);
  await saveFlow(sql, lineUserId, 'add', to, draft);
  const q = ask(to, draft, context);
  return text(q.text, q.labels);
}

/** Writes the finished task, using exactly the same rules as the website. */
async function saveDraft(sql, me, lineUserId, draft, people) {
  if (!draft.title) {
    await clearFlow(sql, lineUserId);
    return text('ไม่มีชื่องาน จึงบันทึกไม่ได้ค่ะ', []);
  }

  const department = draft.department || me.department || null;
  if (department && !canPostTo(me, department)) {
    await clearFlow(sql, lineUserId);
    return text(`ไม่มีสิทธิ์สร้างงานในฝ่ายนี้ค่ะ`, []);
  }

  const id = `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const notify = draft.notify === undefined ? '7d,24h,due' : draft.notify;

  await sql`
    INSERT INTO tasks (id, code, title, description, due_date, due_time, status, priority,
                       department, unit, created_by, notify)
    VALUES (${id}, 'T' || code_pad(nextval('task_code_seq')),
            ${draft.title.slice(0, 200)}, ${draft.description || ''},
            ${draft.dueDate || null}, ${draft.dueTime || null},
            ${draft.status || 'todo'}, ${draft.priority || 'medium'},
            ${department}, ${draft.unit || null}, ${me.username}, ${notify})`;

  // Named people, plus everyone the department tag reaches.
  const set = new Set(draft.assignees || []);
  if (draft.scope && draft.scope !== 'none' && draft.department) {
    const found = draft.scope === 'heads'
      ? await sql`SELECT u.username FROM users u JOIN user_departments x ON x.username = u.username
                  WHERE x.department = ${draft.department} AND u.is_head = true AND u.active = true`
      : draft.scope === 'members'
        ? await sql`SELECT u.username FROM users u JOIN user_departments x ON x.username = u.username
                    WHERE x.department = ${draft.department} AND u.is_head = false AND u.active = true`
        : await sql`SELECT u.username FROM users u JOIN user_departments x ON x.username = u.username
                    WHERE x.department = ${draft.department} AND u.active = true`;
    for (const row of found) set.add(row.username);
    await sql`INSERT INTO task_departments (task_id, department, scope)
              VALUES (${id}, ${draft.department}, ${draft.scope}) ON CONFLICT DO NOTHING`;
  }
  if (!set.size) set.add(me.username);

  const names = [...set];
  await sql`INSERT INTO task_people (task_id, username)
            SELECT ${id}, u FROM unnest(${names}::text[]) AS u ON CONFLICT DO NOTHING`;

  await clearFlow(sql, lineUserId);

  const who = (draft.assignees || []).map((u) => {
    const p = people.find((x) => x.username === u);
    return p ? (p.nickname || p.display_name || u) : u;
  });
  const link = taskLink(id);
  return text([
    'บันทึกงานแล้วค่ะ',
    '',
    draft.title,
    draft.dueDate ? `กำหนดส่ง ${sayDate(draft.dueDate)}${draft.dueTime ? ` ${draft.dueTime} น.` : ''}` : 'ไม่มีกำหนดส่ง',
    `แจ้งเตือน ${names.length} คน`,
    who.length ? `ผู้รับผิดชอบ: ${who.join(', ')}` : '',
    link ? '' : null,
    link ? 'เพิ่มงานย่อยหรือแนบไฟล์ได้ที่' : null,
    link,
  ].filter((x) => x !== null && x !== '').join('\n'), ['เพิ่มงานอีก', 'ตรวจสอบงาน', 'จบ']);
}

/**
 * Managing: show the list, pick a number, then choose what to do to it.
 *
 * Two steps rather than one so nobody has to remember a number from an earlier
 * message, and so the task being changed is named back before it changes.
 */
async function startManage(sql, me, lineUserId, today) {
  const all = (await assembled(sql)).filter((t) => canSeeTask(me, t));
  const mine = all
    .filter((t) => (t.assignees || []).includes(me.username) || t.createdBy === me.username)
    .filter((t) => t.status !== 'done')
    .sort(byUrgency(today))
    .slice(0, 9);

  if (!mine.length) {
    await clearFlow(sql, lineUserId);
    return text('ไม่มีงานที่ต้องจัดการค่ะ 🎉', ['เพิ่มงาน', 'ตรวจสอบงาน', 'จบ']);
  }

  await remember(sql, lineUserId, mine.map((t) => ({ kind: 'task', id: t.id })));
  await saveFlow(sql, lineUserId, 'manage', 'pick', {});
  /**
   * A list card whose rows send their own number — the conversation is
   * waiting for "3", and tapping the third row says exactly that.
   */
  return flex('จัดการงาน — เลือกงานที่ต้องการแก้', listBubble({
    title: 'จัดการงาน',
    subtitle: 'เลือกงานที่ต้องการแก้ — แตะรายการ หรือพิมพ์เลข',
    rows: mine.map((t, i) => ({
      number: i + 1,
      say: String(i + 1),
      title: `${MARK[t.status] || '○'} ${t.title}`,
      state: t.dueDate && t.dueDate < today ? 'overdue' : t.dueDate === today ? 'today' : null,
      meta: [sayDate(t.dueDate, today) + (t.dueTime ? ` ${t.dueTime} น.` : ''),
        STATUS_TH[t.status], PRIORITY_TH[t.priority] || null].filter(Boolean).join(' · '),
    })),
  }), [...mine.map((_, i) => String(i + 1)), 'จบ']);
}

async function manageStep(sql, me, lineUserId, state, body) {
  const typed = String(body || '').trim();
  const today = todayIso();

  if (isCancel(typed)) {
    await clearFlow(sql, lineUserId);
    return text('ปิดเมนูจัดการงานแล้วค่ะ', []);
  }

  if (state.step === 'pick') {
    const position = Number(typed.replace(/[^\d]/g, ''));
    const found = position ? await recall(sql, lineUserId, position) : null;
    if (!found) return text('กรุณากดเลือกหมายเลขงานจากปุ่มด้านล่างค่ะ', ['จบ']);

    const task = (await assembled(sql)).find((t) => t.id === found.ref_id);
    if (!task) {
      await clearFlow(sql, lineUserId);
      return text('ไม่พบงานนี้แล้วค่ะ', ['จบ']);
    }

    await saveFlow(sql, lineUserId, 'manage', 'act', { id: task.id, position });
    const labels = [];
    if (canSetStatus(me, task)) labels.push('เสร็จแล้ว', 'กำลังทำ', 'รอตรวจ');
    if (canDeleteTask(me, task)) labels.push('ลบงานนี้');
    labels.push('เลือกงานอื่น', 'จบ');
    /**
     * The chat is good at status and bad at everything else. Rather than
     * building a clumsy half-version of sub-tasks and attachments here, the
     * reply says what the website does better and links straight to this task.
     */
    const link = taskLink(task.id);
    return text([
      task.title,
      `กำหนดส่ง ${sayDate(task.dueDate, today)}${task.dueTime ? ` ${task.dueTime} น.` : ''}`,
      (task.parts || []).length ? `งานย่อย ${task.parts.filter((p) => p.done).length}/${task.parts.length}` : '',
      (task.links || []).length ? `ไฟล์งาน ${task.links.length}` : '',
      '',
      labels.length > 2 ? 'ต้องการทำอะไรกับงานนี้คะ' : 'ไม่มีสิทธิ์แก้งานนี้ค่ะ',
      link ? '' : null,
      link ? 'แก้รายละเอียด งานย่อย หรือแนบไฟล์ ทำบนเว็บได้ที่' : null,
      link,
    ].filter((x) => x !== null && x !== '').join('\n'), labels);
  }

  // state.step === 'act'
  if (typed === 'เลือกงานอื่น') return startManage(sql, me, lineUserId, today);

  const task = (await assembled(sql)).find((t) => t.id === state.draft.id);
  if (!task) {
    await clearFlow(sql, lineUserId);
    return text('ไม่พบงานนี้แล้วค่ะ', ['จบ']);
  }

  const statusFor = { 'เสร็จแล้ว': 'done', 'กำลังทำ': 'doing', 'รอตรวจ': 'review' }[typed];
  if (statusFor) {
    if (!canSetStatus(me, task)) return text('ไม่มีสิทธิ์เปลี่ยนสถานะงานนี้ค่ะ', ['จบ']);
    await setTaskStatus(sql, task.id, statusFor);
    await clearFlow(sql, lineUserId);
    const done = taskLink(task.id);
    return text([`${task.title}`, `→ ${typed}`, done ? '' : null, done].filter(Boolean).join('\n'),
      ['จัดการงาน', 'ตรวจสอบงาน', 'จบ']);
  }

  if (typed === 'ลบงานนี้') {
    if (!canDeleteTask(me, task)) return text('ไม่มีสิทธิ์ลบงานนี้ค่ะ', ['จบ']);
    await saveFlow(sql, lineUserId, 'manage', 'confirmDelete', state.draft);
    return text(`จะลบงาน "${task.title}" ใช่ไหมคะ\nลบแล้วกู้คืนไม่ได้`, ['ยืนยันลบ', 'ไม่ลบ', 'จบ']);
  }

  if (state.step === 'confirmDelete') {
    if (typed === 'ยืนยันลบ') {
      if (!canDeleteTask(me, task)) return text('ไม่มีสิทธิ์ลบงานนี้ค่ะ', ['จบ']);
      await sql`DELETE FROM tasks WHERE id = ${task.id}`;
      await clearFlow(sql, lineUserId);
      return text(`ลบงาน "${task.title}" แล้วค่ะ`, ['จัดการงาน', 'จบ']);
    }
    await clearFlow(sql, lineUserId);
    return text('ไม่ได้ลบค่ะ', ['จัดการงาน', 'จบ']);
  }

  return text('กรุณากดเลือกจากปุ่มด้านล่างค่ะ', ['เลือกงานอื่น', 'จบ']);
}

export default withNode(handler);
export { personFor, run };
