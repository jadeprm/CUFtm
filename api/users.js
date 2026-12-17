import { getSql, json, noDatabase, hasDatabase, requestUrl, forgetOrg, refreshDriveToken } from '../lib/db.js';
import {
  currentUser, canManageAccounts, cannotActOn, ACCESS, newToken,
  departmentsByUser, departmentsOf, setDepartments, normaliseAccess, ACCESS_ORDER,
} from '../lib/auth.js';
import {
  isDepartment, expandAccess, departmentByKey, matchUnit, DEPARTMENT_KEYS,
  DEPARTMENTS, unitsOf, makeDepartmentKey,
} from '../lib/departments.js';
import {
  CIRCLES, CIRCLE_KEYS, isCircle, inCircle, circleByKey, isMadeGroup,
  makeCircleKey, pinnedState,
} from '../lib/circles.js';
import { renameUser, USERNAME_SHAPE, usernameRetired, retireUsername } from '../lib/rename.js';
import { unlinkDrive } from '../lib/googlecal.js';
import { driveStatus, setStoredDriveToken } from '../lib/drive.js';
import { archiveGraceDays, sweepToDrive } from '../lib/docarchive.js';
import { oversight, setOversight } from '../lib/ordinary.js';
import {
  availabilityOf, setAvailability, addBlock, removeBlock, checkClashes,
} from '../lib/availstore.js';
import { accessSet, canSeeTask } from '../lib/scope.js';
import { spaceIdsFor } from '../lib/spaces.js';
import { assembleMeetings } from '../lib/meetingstore.js';
import { canSeeMeeting } from '../lib/meeting.js';
import { isSecretary } from '../lib/approval.js';
import { assembled as assembledTasks } from './tasks.js';
import { assembledEvents, canSeeEvent } from './events.js';
import { withNode } from '../lib/http.js';
import {
  APPROVER_ACCESS, approveRegistration, rejectRegistration, sendInvite, cannotDecide, cleanEmail, EMAIL_SHAPE,
} from '../lib/signup.js';
import { prefsOf, setPref } from '../lib/notifyprefs.js';
import {
  ASSISTANT_SCOPES, DEFAULT_SCOPES, canAssistPrincipal, resolveActAs,
  listAssistantsForPrincipal, listAllAssistantLinks, upsertAssistantLink,
  removeAssistantLink, principalsOf,
} from '../lib/assistants.js';

/**
 * People: the directory everyone can see, the profile each person owns, and
 * the account controls only admins and co-admins get.
 *
 *   GET   /api/users                   directory (everyone signed in)
 *   PATCH /api/users?do=me             my own profile
 *   PATCH /api/users?do=manage         admin / co-admin acting on someone
 *   POST  /api/users?do=sync           re-read the Google Sheet
 */

const MAX_AVATAR = 200_000; // ~200 KB of data URL; the page downsizes before sending
const MAX_TAGS = 20;        // a filter row of forty labels is not a filter row

/**
 * How a set of department grants should read in the sheet's Department column.
 *
 * Thai labels, because that is what the column already contains and what Jade
 * reads — and every one of them is a spelling `parseDepartmentList` knows, so
 * what this writes comes back meaning the same thing on the next sync.
 */
const sheetDepartments = (keys, all) =>
  all ? ['All'] : keys.map((key) => departmentByKey(key)?.th || key);

/**
 * Which circles somebody is in, worked out once here.
 *
 * The page used to recompute this from the access ladder, which was right
 * while a circle was nothing but the ladder. It no longer is: an admin can
 * put somebody in or keep them out, and a group the committee invented
 * derives nothing at all. One answer, from the side that owns the rule.
 */
const circlesOf = (u) => CIRCLE_KEYS.filter((key) => inCircle({
  username: u.username, access: u.access, active: u.active, suspended: u.suspended,
}, key));

/**
 * Who may read a member's email: admins and co-admins for everybody, and an
 * editor for the people in the departments they look after. Everyone else
 * gets the verified flag only.
 */
const mayReadEmail = (viewer, u, grants) => {
  if (!viewer) return false;
  if (viewer.access === 'admin' || viewer.access === 'coadmin') return true;
  if (viewer.access !== 'editor') return false;
  const mine = accessSet(viewer);
  const theirs = (grants[u.username] || u.departments || []).concat(u.department ? [u.department] : []);
  return theirs.some((d) => mine.has(d));
};

/**
 * Every account, as the shared directory sees them.
 *
 * One place, because what is left OUT of the SELECT is the point: `avatar` is
 * 13 KB of base64 per person and `password_hash` has no business on a wire at
 * all. `avatar_v` is ten characters that change when the picture does, which
 * is what /api/users?do=avatar is cached against.
 */
async function everybody(sql) {
  const raw = await sql`
    SELECT to_jsonb(u) - 'avatar' - 'password_hash' - 'password_salt' AS u,
           left(md5(u.avatar), 10) AS avatar_v,
           (u.password_hash IS NOT NULL AND u.password_hash <> '') AS has_password
    FROM users u ORDER BY u.active DESC, u.display_name`;
  return raw.map((r) => ({
    ...(typeof r.u === 'string' ? JSON.parse(r.u) : r.u),
    avatar_v: r.avatar_v || null,
    has_password: Boolean(r.has_password),
  }));
}

/**
 * One person's profile picture, cached hard by the browser.
 *
 * Served on its own so the directory does not have to carry four hundred of
 * them. The ten-character version is in the URL and the ETag, and the picture
 * at a given version never changes, so a browser asks for each face once and
 * then stops asking.
 */
/**
 * Validates and sniffs a base64 raster avatar (`png`, `jpeg`, `webp`, `gif`).
 *
 * Explicitly rejects `image/svg+xml` and any non-raster payload by inspecting
 * binary magic bytes rather than trusting the client-supplied MIME header,
 * preventing stored same-origin XSS when an avatar URL is opened directly.
 */
function parseRasterAvatar(dataUrl) {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
  if (!match) return null;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length < 4) return null;
  const isPng = buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp = buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP';
  const isGif = buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a');
  const mime = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : isWebp ? 'image/webp' : isGif ? 'image/gif' : null;
  if (!mime) return null;
  return { mime, buffer: buf };
}

async function avatarImage(sql, username) {
  const who = String(username || '').slice(0, 64);
  const [row] = await sql`
    SELECT avatar, left(md5(avatar), 10) AS v FROM users
    WHERE username = ${who} AND avatar IS NOT NULL`;
  const parsed = parseRasterAvatar(row?.avatar);
  if (!parsed) return json({ error: 'NO_AVATAR' }, 404);
  const tag = `"${row.v}"`;
  const headers = {
    'content-type': parsed.mime,
    'cache-control': 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    etag: tag,
  };
  return new Response(parsed.buffer, { status: 200, headers });
}

const directoryRow = (u, grants = {}, viewer = null) => ({
  email: mayReadEmail(viewer, u, grants) ? (u.email || null) : undefined,
  username: u.username,
  nickname: u.nickname,
  displayName: u.display_name || u.sheet_name || u.username,
  // The name that goes on a letter, as opposed to the one on a task board.
  fullName: u.full_name || null,
  position: u.position,
  access: u.access,
  department: u.department,
  departments: grants[u.username] || u.departments || [],
  circles: circlesOf(u),
  allDepartments: Boolean(u.all_departments),
  deptsPinned: Boolean(u.depts_pinned),
  accessPinned: Boolean(u.access_pinned),
  isHead: u.is_head,
  unit: u.unit || null,
  // Ten characters that change when the picture does, not the picture — see
  // avatarImage below and the note in lib/auth.js on why.
  avatarV: u.avatar_v || null,
  active: u.active,
  suspended: u.suspended,
  hasPassword: Boolean(u.has_password ?? u.password_hash),
  // Whether they have proved an email — never the address itself.
  emailVerified: Boolean(u.email_verified_at),
  // An invitation is out and has not been used or run out yet.
  invitePending: Boolean(u.setup_code_hash && u.setup_code_expires && new Date(u.setup_code_expires) > new Date()),
  resetAllowed: u.reset_allowed,
  resetAllowedBy: u.reset_allowed_by,
  officeApproval: Boolean(u.office_approval),
  // Deliberately no calendar_token here: this row is visible to every
  // signed-in person, and that token grants read access to someone's tasks.
});

/**
 * Whether `me` may be told what a clashing booking is, by the rules the task,
 * event and meeting lists use. Each kind is loaded only if a clash of that
 * kind turned up, and once per request.
 */
function clashVisibility(sql, me, roster) {
  const loaded = {};
  const load = (kind) => (loaded[kind] ||= (async () => {
    if (kind === 'task') {
      if (me.spaceIds === undefined) me.spaceIds = await spaceIdsFor(sql, me);
      return new Map((await assembledTasks(sql)).map((t) => [t.id, t]));
    }
    if (kind === 'event') return new Map((await assembledEvents(sql)).map((e) => [e.id, e]));
    if (kind === 'meeting') {
      return new Map((await assembleMeetings(sql, roster)).map((m) => [m.id, m]));
    }
    return new Map();
  })());
  return async (kind, id) => {
    const item = (await load(kind)).get(id);
    if (!item) return false;
    if (kind === 'task') return canSeeTask(me, item);
    if (kind === 'event') return canSeeEvent(me, item);
    if (kind === 'meeting') return canSeeMeeting(me, item, item.people, { isSecretary: isSecretary(me) });
    return false;
  };
}

async function handler(request) {
  if (!hasDatabase) return noDatabase();

  const { sql, ready } = getSql();
  await ready;

  const me = await currentUser(request, sql);
  if (!me) return json({ error: 'NOT_SIGNED_IN' }, 401);

  const url = requestUrl(request);
  const action = url.searchParams.get('do');

  // ---- การประชุมสามัญ: which Pres Team member looks after which ฝ่าย -----
  if (action === 'pres-team' && request.method === 'GET') {
    return json({ pairs: await oversight(sql) });
  }
  if (action === 'pres-team' && (request.method === 'PUT' || request.method === 'POST')) {
    if (me.access !== 'admin' && me.access !== 'coadmin') return json({ error: 'ADMINS_ONLY' }, 403);
    const body = await request.json().catch(() => ({}));
    const out = await setOversight(sql, body.pairs);
    if (out.error) return json(out, 400);
    return json(out);
  }

  /**
   * When people are free, and who is already spoken for.
   *
   * Rides on this endpoint rather than a file of its own because Vercel counts
   * every file under api/ as a Serverless Function and the Hobby plan allows
   * twelve, which are all in use. The work is in lib/availstore.js and the
   * rules it applies are in lib/availability.js.
   */
  if (action === 'free' || action === 'block' || action === 'clashes') {
    if (action === 'free' && request.method === 'GET') {
      const who = String(
        url.searchParams.get('target') || url.searchParams.get('for') || url.searchParams.get('username') || '',
      ).trim() || me.username;
      return json(await availabilityOf(sql, who, {
        forSelf: who === me.username || canAssistPrincipal(me, who, 'schedule'),
      }));
    }
    if (action === 'free' && request.method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const targetParam = String(url.searchParams.get('target') || url.searchParams.get('for') || '').trim();
      if (targetParam && !body.username && !body.target && !body.for && !body.onBehalfOf) {
        body.username = targetParam;
      }
      return setAvailability(sql, me, body, { json });
    }
    if (action === 'block' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const targetParam = String(url.searchParams.get('target') || url.searchParams.get('for') || '').trim();
      if (targetParam && !body.username && !body.target && !body.for && !body.onBehalfOf) {
        body.username = targetParam;
      }
      return addBlock(sql, me, body, { json });
    }
    if (action === 'block' && request.method === 'DELETE') {
      return removeBlock(sql, me, url.searchParams.get('id'), { json });
    }
    if (action === 'clashes' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const targetParam = String(
        url.searchParams.get('target') || url.searchParams.get('for') ||
        body.onBehalfOf || body.target || body.for || '',
      ).trim();
      let actor = me;
      if (targetParam && targetParam !== me.username) {
        const matchedScope = ['schedule', 'tasks', 'meetings'].find((sc) =>
          canAssistPrincipal(me, targetParam, sc),
        );
        const resolved = await resolveActAs(sql, me, targetParam, matchedScope || 'schedule');
        if (!resolved.ok) return json({ error: resolved.error }, resolved.status);
        actor = resolved.effectiveUser;
      }
      const roster = await sql`SELECT username, display_name, access FROM users`;
      return checkClashes(sql, actor, body, {
        json,
        people: roster.map((p) => ({ ...p, displayName: p.display_name })),
        // What the clash may NAME is decided for the person asking — not for
        // whoever they act as — by the same rules each list uses.
        viewer: me,
        maySee: clashVisibility(sql, me, roster),
      });
    }
  }

  /**
   * Assistant links: who assists whom, and with what scopes.
   *
   *   GET           ?do=assistants                 my assistants & principals I assist
   *   GET           ?do=assistants&all=1           admin/coadmin: all links
   *   GET           ?do=assistants&principal=X     principal, admin/coadmin, or active assistant (read-only)
   *   POST / PATCH  ?do=assistants                 upsert link
   *   DELETE        ?do=assistants                 remove link
   */
  /**
   * Who may set a chair's secretary:
   *   - admin: for anybody;
   *   - co-admin: for anybody except an Admin or another co-admin (making
   *     somebody their secretary would hand over that person's desk);
   *   - editor (ประธานฝ่าย) and above: for themselves only.
   * Removing your own secretary is always allowed.
   */
  const secretaryBlock = (principalUser, removing = false) => {
    if (principalUser.username === me.username) {
      if (removing) return null;
      return [ACCESS.ADMIN, ACCESS.COADMIN, ACCESS.EDITOR].includes(me.access)
        ? null : 'ONLY_EDITORS_SET_SECRETARY';
    }
    if (me.access === ACCESS.ADMIN) return null;
    if (me.access === ACCESS.COADMIN) {
      // Same line cannotActOn draws: a co-admin acts on editors only. Making
      // somebody another co-admin's all-scope secretary hands over that
      // co-admin's desk just as surely as doing it to the admin would.
      if (principalUser.access === ACCESS.ADMIN) return 'COADMIN_CANNOT_TOUCH_ADMIN';
      if (principalUser.access === ACCESS.COADMIN) return 'COADMIN_CANNOT_TOUCH_COADMIN';
      return null;
    }
    return 'EDITORS_CANNOT_MANAGE_ACCOUNTS';
  };

  if (action === 'assistants') {
    if (request.method === 'GET') {
      const showAll = url.searchParams.get('all');
      if (showAll === '1' || showAll === 'true') {
        if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
        return json({
          ok: true,
          links: await listAllAssistantLinks(sql),
          assistants: await listAssistantsForPrincipal(sql, me.username),
          assisting: me.assisting || [],
          scopes: ASSISTANT_SCOPES,
          defaults: DEFAULT_SCOPES,
        });
      }
      const askedPrincipal = String(url.searchParams.get('principal') || '').trim();
      if (askedPrincipal) {
        const isSelf = askedPrincipal.toLowerCase() === me.username.toLowerCase();
        const isAssisting = (me.assisting || []).some(
          (a) => a.active !== false && a.principal.toLowerCase() === askedPrincipal.toLowerCase(),
        );
        if (!isSelf && !canManageAccounts(me) && !isAssisting) {
          return json({ error: 'FORBIDDEN' }, 403);
        }
        const [principalUser] = await sql`
          SELECT username FROM users WHERE lower(username) = ${askedPrincipal.toLowerCase()}`;
        if (!principalUser) return json({ error: 'USER_NOT_FOUND' }, 404);
        const target = principalUser.username;
        return json({
          ok: true,
          principal: target,
          assistants: await listAssistantsForPrincipal(sql, target),
          assisting: target === me.username ? (me.assisting || []) : await principalsOf(sql, target),
          readOnly: target !== me.username && !canManageAccounts(me),
          scopes: ASSISTANT_SCOPES,
          defaults: DEFAULT_SCOPES,
        });
      }
      return json({
        ok: true,
        assistants: await listAssistantsForPrincipal(sql, me.username),
        assisting: me.assisting || [],
        scopes: ASSISTANT_SCOPES,
        defaults: DEFAULT_SCOPES,
      });
    }

    if (request.method === 'POST' || request.method === 'PATCH') {
      const body = await request.json().catch(() => ({}));
      const principalInput = String(body.principal ?? '').trim() || me.username;
      const assistantInput = String(body.assistant ?? '').trim();

      let principalUser = null;
      if (principalInput.toLowerCase() !== me.username.toLowerCase()) {
        if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
        [principalUser] = await sql`
          SELECT * FROM users WHERE lower(username) = ${principalInput.toLowerCase()}`;
        if (!principalUser) return json({ error: 'USER_NOT_FOUND' }, 404);
      } else {
        [principalUser] = await sql`SELECT * FROM users WHERE username = ${me.username}`;
        if (!principalUser) return json({ error: 'USER_NOT_FOUND' }, 404);
      }
      {
        const blocked = secretaryBlock(principalUser);
        if (blocked) return json({ error: blocked }, 403);
      }

      if (!assistantInput) return json({ error: 'ASSISTANT_REQUIRED' }, 400);
      const [assistantUser] = await sql`
        SELECT * FROM users WHERE lower(username) = ${assistantInput.toLowerCase()}`;
      if (!assistantUser) return json({ error: 'USER_NOT_FOUND' }, 404);
      if (principalUser.username === assistantUser.username) {
        return json({ error: 'SELF_ASSISTANT' }, 400);
      }

      const link = await upsertAssistantLink(sql, {
        principal: principalUser.username,
        assistant: assistantUser.username,
        roleLabel: body.roleLabel,
        scopes: body.scopes,
        active: body.active,
        note: body.note,
        actor: me.username,
      });
      const assistants = await listAssistantsForPrincipal(sql, principalUser.username);
      return json({
        ok: true,
        link,
        principal: principalUser.username,
        assistants,
        assisting: me.assisting || [],
      });
    }

    if (request.method === 'DELETE') {
      const body = await request.json().catch(() => ({}));
      const principalInput = String(url.searchParams.get('principal') ?? body.principal ?? '').trim() || me.username;
      const assistantInput = String(url.searchParams.get('assistant') ?? body.assistant ?? '').trim();

      let principalUser = null;
      if (principalInput.toLowerCase() !== me.username.toLowerCase()) {
        if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
        [principalUser] = await sql`
          SELECT * FROM users WHERE lower(username) = ${principalInput.toLowerCase()}`;
        if (!principalUser) return json({ error: 'USER_NOT_FOUND' }, 404);
        const blocked = secretaryBlock(principalUser, true);
        if (blocked) return json({ error: blocked }, 403);
      } else {
        principalUser = me;
      }

      if (!assistantInput) return json({ error: 'ASSISTANT_REQUIRED' }, 400);
      const [assistantUser] = await sql`
        SELECT username FROM users WHERE lower(username) = ${assistantInput.toLowerCase()}`;
      if (!assistantUser) return json({ error: 'USER_NOT_FOUND' }, 404);

      const removed = await removeAssistantLink(sql, principalUser.username, assistantUser.username);
      const assistants = await listAssistantsForPrincipal(sql, principalUser.username);
      return json({
        ok: true,
        removed,
        principal: principalUser.username,
        assistants,
        assisting: me.assisting || [],
      });
    }

    return json({ error: 'METHOD' }, 405);
  }

  /**
   * Why notifications are or are not arriving.
   *
   * Built because "notifications don't work" was impossible to answer from
   * inside the app. Three different failures look identical from a phone:
   * nothing is calling the hourly endpoint, nothing is due, or nobody has
   * switched notifications on. This says which.
   */
  /**
   * What this person wants to be told about — lib/notifyprefs.js.
   *
   *   GET  ?do=notify            every category, filled in, plus overrides
   *   POST ?do=notify  { scope, id?, level }   level null = back to default
   *
   * Only ever one's own: nobody sets another person's notifications.
   */
  if (action === 'notify') {
    if (request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const problem = await setPref(sql, me.username, {
        scope: String(body.scope || ''), id: body.id, level: body.level ?? null,
      });
      if (problem) return json({ error: problem }, 400);
    }
    return json(await prefsOf(sql, me.username));
  }

  if (request.method === 'GET' && action === 'avatar') {
    return avatarImage(sql, url.searchParams.get('user'));
  }

  if (request.method === 'GET' && action === 'health') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);

    const [lastCron] = await sql`SELECT value FROM meta WHERE key = 'last_cron'`;
    const [{ subs }] = await sql`SELECT count(*)::int AS subs FROM push_subscriptions`;
    const [{ people }] = await sql`
      SELECT count(DISTINCT username)::int AS people FROM push_subscriptions`;
    const [{ lines }] = await sql`SELECT count(*)::int AS lines FROM line_links`;
    const [{ failing }] = await sql`
      SELECT count(*)::int AS failing FROM push_subscriptions WHERE last_error IS NOT NULL`;

    /**
     * What the next run would actually send. A list of deadlines with nothing
     * in the reminder window is the most common answer of all, and the least
     * obvious one.
     */
    const soon = await sql`
      SELECT t.id, t.title, t.due_date,
             (t.due_date - (now() AT TIME ZONE 'Asia/Bangkok')::date) AS days,
             (SELECT count(*)::int FROM task_people p WHERE p.task_id = t.id) AS people
      FROM tasks t
      WHERE t.due_date IS NOT NULL AND t.status <> 'done'
      ORDER BY t.due_date
      LIMIT 40`;

    const due = soon.map((row) => {
      const days = Number(row.days);
      const kind = days === 7 ? '7d' : days === 3 ? '3d' : days === 1 ? '24h'
        : days === 0 ? 'due' : days < 0 ? 'overdue' : null;
      return { id: row.id, title: row.title, days, people: row.people, remindsToday: kind };
    });

    /**
     * What LINE has cost this month.
     *
     * The plans are bought a month at a time and the limit is a hard stop, so
     * this has to be visible before it is reached rather than afterwards. The
     * free tier is about 300 a month and the Basic plan about 15,000 — the
     * page compares against whichever is configured.
     */
    /**
     * The start of the Bangkok month, as an actual instant.
     *
     * Truncating now() in Bangkok gives a timestamp with no zone attached, and
     * comparing one of those against a TIMESTAMPTZ makes Postgres read it in
     * the SERVER's zone, which is UTC. The boundary landed seven hours late, so
     * for the first seven hours of every Bangkok month this counter read zero
     * and messages sent in that window were never counted against the quota —
     * undercounting a hard limit, which is the dangerous direction. The second
     * AT TIME ZONE turns it back into an instant, so both sides of the
     * comparison mean the same thing.
     */
    const [charges] = await sql`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE kind = 'digest')::int AS digests,
             count(*) FILTER (WHERE kind = 'document')::int AS documents
      FROM line_charges
      WHERE sent_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Bangkok')
                        AT TIME ZONE 'Asia/Bangkok')`;
    const [{ optedIn }] = await sql`
      SELECT count(*)::int AS "optedIn" FROM line_links WHERE digest = true`;

    /**
     * Where the PDFs actually are.
     *
     * Every uploaded document sits in the database while it is being signed,
     * because that is the only place a half-finished document can safely live.
     * Google Drive is what empties it again: the nightly run copies a finished
     * document out, waits a few days, checks Drive still holds it, and only
     * then deletes the copy here. With Drive unconfigured that second half
     * never happens and the database grows forever — which is invisible until
     * a storage bill arrives, so it is stated here instead.
     */
    await refreshDriveToken(sql);
    const drive = driveStatus();
    const [pdf] = await sql`
      SELECT coalesce(sum(byte_size), 0)::bigint AS bytes,
             count(*)::int AS files,
             count(DISTINCT doc_id)::int AS docs
      FROM doc_files`;
    /**
     * Meeting papers held here rather than in Drive.
     *
     * Same story as the documents above and worth its own line, because the
     * cause is different: a document sits here because it is mid-signature and
     * leaves on its own, whereas an attachment is only here because Drive was
     * unconfigured or refused it at the moment somebody uploaded it, and
     * nothing comes back later to move it. A number growing here means files
     * that will stay until somebody does something about them.
     */
    const [papers] = await sql`
      SELECT coalesce(sum(byte_size) FILTER (WHERE bytes IS NOT NULL), 0)::bigint AS bytes,
             count(*) FILTER (WHERE bytes IS NOT NULL)::int AS here,
             count(*) FILTER (WHERE drive_url IS NOT NULL)::int AS "inDrive",
             count(*) FILTER (WHERE drive_file_id IS NOT NULL AND drive_public = FALSE)::int AS "notYetPublic",
             count(*) FILTER (WHERE link_url <> '')::int AS links
      FROM meeting_files`;

    const [flow] = await sql`
      SELECT count(*) FILTER (WHERE (sent_at IS NOT NULL OR stage IN ('secretary', 'done', 'sent'))
                                AND drive_file_id IS NULL)::int AS waiting,
             count(*) FILTER (WHERE drive_file_id IS NOT NULL)::int AS archived,
             count(*) FILTER (WHERE drive_file_id IS NOT NULL
                                AND EXISTS (SELECT 1 FROM doc_files f
                                            WHERE f.doc_id = documents.id))::int AS notYetPurged,
             count(*) FILTER (WHERE drive_file_id IS NOT NULL AND drive_public = FALSE)::int AS "notYetPublic"
      FROM documents`;

    const [driveSweep] = await sql`SELECT value FROM meta WHERE key = 'drive_last_sweep'`;

    return json({
      driveConfigured: drive.configured,
      driveHasClient: drive.hasClient,
      driveHasRefreshToken: drive.hasRefreshToken,
      // Connected by the button rather than pinned in the environment, and
      // when — so the page can offer to connect, or to disconnect.
      driveByButton: drive.byButton,
      driveLinkedAt: (await sql`SELECT value FROM meta WHERE key = 'drive_linked_at'`)[0]?.value || null,
      // Connecting, reconnecting and disconnecting the archive decide whose
      // Google account holds the committee's papers: the admin's call alone.
      // Moving what is waiting into it is routine and stays with co-admins.
      driveMayConnect: me.access === ACCESS.ADMIN,
      driveMaySweep: canManageAccounts(me),
      driveFolder: drive.folder,
      drivePinnedFolder: drive.pinnedFolder,
      archiveGraceDays: archiveGraceDays(),
      driveLastSweep: (() => {
        try { return JSON.parse(driveSweep?.value || 'null'); } catch { return null; }
      })(),
      pdfBytes: Number(pdf?.bytes || 0),
      pdfFiles: Number(pdf?.files || 0),
      pdfDocs: Number(pdf?.docs || 0),
      paperBytes: Number(papers?.bytes || 0),
      papersHere: Number(papers?.here || 0),
      papersInDrive: Number(papers?.inDrive || 0),
      paperLinks: Number(papers?.links || 0),
      docsWaitingToArchive: Number(flow?.waiting || 0),
      docsArchived: Number(flow?.archived || 0),
      docsNotYetPurged: Number(flow?.notYetPurged || 0),
      driveNotPublic: Number(flow?.notYetPublic || 0) + Number(papers?.notYetPublic || 0),
      lineCharged: charges,
      lineDigestOptIn: optedIn,
      lineQuota: Number(process.env.LINE_MONTHLY_QUOTA || 300),
      lastCron: lastCron?.value || null,
      cronSecured: Boolean(process.env.CRON_SECRET),
      pushSubscriptions: subs,
      pushPeople: people,
      pushFailing: failing,
      lineConfigured: Boolean(process.env.LINE_CHANNEL_ACCESS_TOKEN && process.env.LINE_CHANNEL_SECRET),
      lineLinked: lines,
      dueSoon: due,
      remindingToday: due.filter((d) => d.remindsToday).length,
    });
  }

  // ---- directory ---------------------------------------------------------
  // `?do=org` is the one other GET on this endpoint, and it is answered
  // further down; without this it would be swallowed by the directory.
  if (request.method === 'GET' && !['org', 'groups', 'tags', 'registrations', 'avatar', 'assistants', 'pres-team'].includes(action)) {
    const rows = await everybody(sql);
    const grants = await departmentsByUser(sql);
    return json({
      users: rows.map((u) => directoryRow(u, grants, me)),
      canManage: canManageAccounts(me),
      canSetAccess: me.access === ACCESS.ADMIN,
    });
  }

  // ---- my own profile ----------------------------------------------------
  if (request.method === 'PATCH' && action === 'me') {
    const body = await request.json().catch(() => ({}));
    const targetFor = String(
      url.searchParams.get('target') || url.searchParams.get('for') ||
      body.target || body.for || body.onBehalfOf || '',
    ).trim();
    if (targetFor && targetFor !== me.username) {
      const resolved = await resolveActAs(sql, me, targetFor, 'schedule');
      if (!resolved.ok) return json({ error: resolved.error }, resolved.status);
      if (body.officeApproval === undefined && body.office_approval === undefined) {
        return json({ error: 'NOTHING_TO_DO' }, 400);
      }
      const officeApproval = Boolean(body.officeApproval ?? body.office_approval);
      await sql`
        UPDATE users SET office_approval = ${officeApproval}, updated_at = now()
        WHERE username = ${resolved.principal}`;
      return json({ ok: true, username: resolved.principal, officeApproval });
    }

    const patch = {};

    /**
     * Their own full name — firstname lastname, as it goes on a document.
     *
     * Theirs to set, not an admin's: a name is the one field nobody else
     * should be correcting on somebody's behalf.
     */
    if (body.fullName !== undefined) {
      const full = String(body.fullName ?? '').trim().slice(0, 120);
      await sql`UPDATE users SET full_name = ${full || null}, updated_at = now()
                WHERE username = ${me.username}`;
    }

    if (body.displayName !== undefined) {
      const name = String(body.displayName).trim().slice(0, 80);
      if (!name) return json({ error: 'NAME_REQUIRED' }, 400);
      patch.displayName = name;
    }

    if (body.avatar !== undefined) {
      const avatar = body.avatar === null ? null : String(body.avatar);
      if (avatar && avatar.length > MAX_AVATAR) return json({ error: 'IMAGE_TOO_BIG' }, 400);
      if (avatar && !parseRasterAvatar(avatar)) return json({ error: 'BAD_IMAGE' }, 400);
      patch.avatar = avatar;
    }

    if (body.lang !== undefined) {
      patch.lang = body.lang === 'en' ? 'en' : 'th';
    }

    if (body.theme !== undefined) {
      patch.theme = ['light', 'dark', 'system'].includes(body.theme) ? body.theme : 'system';
    }

    if (body.officeApproval !== undefined || body.office_approval !== undefined) {
      patch.officeApproval = Boolean(body.officeApproval ?? body.office_approval);
    }

    /**
     * Username is the key the sheet, sessions and every task assignment hang
     * off, so it is not editable here. The sheet owns it: change it there and
     * the sync follows. Saying so beats silently ignoring the field.
     */
    if (body.username !== undefined && body.username !== me.username) {
      return json({ error: 'USERNAME_FROM_SHEET' }, 400);
    }

    await sql`
      UPDATE users SET
        display_name    = COALESCE(${patch.displayName ?? null}, display_name),
        avatar          = CASE WHEN ${patch.avatar !== undefined} THEN ${patch.avatar ?? null} ELSE avatar END,
        lang            = COALESCE(${patch.lang ?? null}, lang),
        theme           = COALESCE(${patch.theme ?? null}, theme),
        office_approval = CASE WHEN ${patch.officeApproval !== undefined} THEN ${Boolean(patch.officeApproval)} ELSE office_approval END,
        updated_at      = now()
      WHERE username = ${me.username}`;

    const [fresh] = await sql`
      SELECT *, left(md5(avatar), 10) AS avatar_v FROM users WHERE username = ${me.username}`;
    fresh.departments = await departmentsOf(sql, me.username);
    return json({
      user: {
        ...directoryRow(fresh),
        theme: fresh.theme,
        calendarToken: fresh.calendar_token || null,
        officeApproval: Boolean(fresh.office_approval),
      },
    });
  }

  // ---- account management ------------------------------------------------
  if (request.method === 'PATCH' && action === 'manage') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);

    const body = await request.json().catch(() => ({}));
    const targetName = String(body.username ?? '').trim();
    const [target] = await sql`SELECT * FROM users WHERE lower(username) = ${targetName.toLowerCase()}`;

    const blocked = cannotActOn(me, target);
    if (blocked) return json({ error: blocked }, blocked === 'NO_SUCH_USER' ? 404 : 403);

    /**
     * An address the owner has proved is theirs to change, not an admin's.
     * Replacing it here would leave the account with no proved address, and
     * the next reset link would go wherever the admin had pointed it. Checked
     * before anything is written, so a refused request changes nothing.
     */
    const provedEmail = target.email_verified_at ? cleanEmail(target.email) : '';
    if (provedEmail && body.email !== undefined && cleanEmail(body.email) !== provedEmail) {
      return json({ error: 'EMAIL_MUST_MATCH_VERIFIED' }, 400);
    }

    const sets = [];
    let invite = null;

    // Authorise (or cancel) a password reset. The person then sets a new one
    // themselves — nobody, including an admin, ever sees or types their password.
    if (body.allowReset !== undefined) {
      const allow = Boolean(body.allowReset);
      await sql`
        UPDATE users SET reset_allowed = ${allow},
                         reset_allowed_by = ${allow ? me.username : null},
                         updated_at = now()
        WHERE username = ${target.username}`;
      if (allow) await sql`DELETE FROM sessions WHERE username = ${target.username}`;
      // With an address on file the person is mailed a link to choose the
      // new password; without one they ask through the sign-in page and wait
      // for approval.
      if (allow && target.email) invite = await sendInvite(sql, target.username, { by: me.display_name || me.username });
      if (!allow) {
        await sql`UPDATE users SET setup_code_hash = NULL, setup_code_expires = NULL WHERE username = ${target.username}`;
      }
      sets.push(allow ? 'reset authorised' : 'reset cancelled');
    }

    /**
     * (Re)sending the invitation to somebody who still has to set a password
     * — never set one, or has a reset unlocked — optionally to a new address.
     */
    if (body.sendInvite && body.allowReset === undefined) {
      if (target.password_hash && !target.reset_allowed) return json({ error: 'HAS_PASSWORD' }, 400);
      invite = await sendInvite(sql, target.username, {
        email: body.email !== undefined ? body.email : undefined, by: me.display_name || me.username,
      });
      if (!invite.ok) return json({ error: invite.error }, invite.error === 'EMAIL_TAKEN' ? 409 : 400);
      sets.push('invitation sent');
    }

    /**
     * Profile details, for admins and co-admins to correct on anybody they may
     * act on (the same people cannotActOn lets them manage). The person's own
     * page edits the same fields for themselves.
     *
     * An email set here is stored UNVERIFIED: the owner proves it with a code
     * before it counts, so an admin can fix a typo but cannot take over an
     * account by pointing it at an inbox of their own — password reset only
     * ever goes to a verified address.
     */
    {
      const text = (v, n) => String(v ?? '').trim().slice(0, n);
      const fields = {};
      if (body.displayName !== undefined) {
        fields.display_name = text(body.displayName, 80);
        if (!fields.display_name) return json({ error: 'DISPLAY_NAME_REQUIRED' }, 400);
      }
      if (body.fullName !== undefined) fields.full_name = text(body.fullName, 120) || null;
      if (body.nickname !== undefined) fields.nickname = text(body.nickname, 60);
      if (body.position !== undefined) fields.position = text(body.position, 120);
      if (body.isHead !== undefined) fields.is_head = Boolean(body.isHead);
      if (body.officeApproval !== undefined || body.office_approval !== undefined) {
        fields.office_approval = Boolean(body.officeApproval ?? body.office_approval);
      }
      if (body.removeAvatar) fields.avatar = null;
      for (const [col, val] of Object.entries(fields)) {
        await sql.query(`UPDATE users SET ${col} = $1, updated_at = now() WHERE username = $2`, [val, target.username]);
      }
      if (Object.keys(fields).length) sets.push('profile details');

      // The proved address, sent back unchanged, stays proved.
      if (body.email !== undefined && !(provedEmail && cleanEmail(body.email) === provedEmail)) {
        const email = String(body.email ?? '').trim().toLowerCase().slice(0, 200);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'BAD_EMAIL' }, 400);
        if (email) {
          const [taken] = await sql`SELECT 1 AS x FROM users WHERE lower(email) = ${email}
            AND email_verified_at IS NOT NULL AND username <> ${target.username}`;
          if (taken) return json({ error: 'EMAIL_TAKEN' }, 409);
        }
        await sql`UPDATE users SET email = ${email || null}, email_verified_at = NULL, updated_at = now()
                  WHERE username = ${target.username}`;
        sets.push('email (unverified)');
      }
    }

    if (body.suspended !== undefined) {
      const suspended = Boolean(body.suspended);
      if (suspended) {
        /**
         * Suspending the last working admin locks everybody out of the
         * admin page just as surely as demoting them would, so the same
         * guard applies, and inside the same statement: the admin rows are
         * locked first, so two admins suspending each other at once cannot
         * both see the other as still there.
         */
        const done = await sql`
          WITH admins AS (
            SELECT username FROM users
            WHERE access = 'admin' AND active = true AND suspended = false
            ORDER BY username FOR UPDATE)
          UPDATE users SET suspended = true, updated_at = now()
          WHERE username = ${target.username}
            AND (access <> 'admin' OR active = false OR suspended = true
                 OR (SELECT count(*) FROM admins WHERE username <> ${target.username}) > 0)
          RETURNING username`;
        if (!done.length) return json({ error: 'LAST_ADMIN' }, 400);
      } else {
        await sql`UPDATE users SET suspended = false, updated_at = now()
                  WHERE username = ${target.username}`;
      }
      if (suspended) await sql`DELETE FROM sessions WHERE username = ${target.username}`;
      sets.push(suspended ? 'suspended' : 'restored');
    }

    /**
     * Department access — the whole set, replaced in one call.
     *
     * Adding, removing and clearing are all "send the list you want", which
     * means two admins editing the same person cannot end up with a half-
     * applied change, and there is no separate delete endpoint to get wrong.
     *
     * `allDepartments` is the "every department, including ones added later"
     * switch; it is stored as a flag rather than as a row per department so a
     * new department does not have to be granted to the directors by hand.
     */
    /**
     * Whichever of access level and departments this request changed is
     * written back to the sheet once, at the end, rather than twice here: one
     * call to Google instead of two, and no window where the sheet holds a
     * half-applied change.
     */
    let sheetPlan = null;

    if (body.departments !== undefined || body.allDepartments !== undefined) {
      const wanted = Array.isArray(body.departments)
        ? [...new Set(body.departments.map((d) => String(d)))]
        : await departmentsOf(sql, target.username);

      const bad = wanted.filter((d) => !isDepartment(d));
      if (bad.length) return json({ error: 'BAD_DEPARTMENT', departments: bad }, 400);

      const all =
        body.allDepartments === undefined
          ? Boolean(target.all_departments)
          : Boolean(body.allDepartments);

      await sql`UPDATE users SET all_departments = ${all}, updated_at = now()
                WHERE username = ${target.username}`;
      await setDepartments(sql, target.username, expandAccess(wanted));

      sheetPlan = { ...(sheetPlan || {}), departments: sheetDepartments(wanted, all) };
      sets.push(all ? 'access: all departments' : `access: ${wanted.length} department(s)`);
    }

    /**
     * Hands the person back to the sheet.
     *
     * The next sync then rewrites their departments from the Department
     * column. Offered because an override with no way out would mean one
     * mistaken click permanently detaches someone from the roster.
     */
    if (body.followSheet) {
      await sql`UPDATE users SET depts_pinned = false, access_pinned = false, updated_at = now()
                WHERE username = ${target.username}`;
      sets.push('following the sheet again');
    }

    /** The home teamspace — where this person's new tasks land by default. */
    if (body.department !== undefined) {
      const dept = body.department === null ? null : String(body.department);
      if (dept !== null && !isDepartment(dept)) return json({ error: 'BAD_DEPARTMENT' }, 400);

      // Read the grants back rather than trusting the ones this request came
      // in with: the block above may just have changed them.
      const [{ all_departments: nowAll }] =
        await sql`SELECT all_departments FROM users WHERE username = ${target.username}`;
      const allowed = expandAccess(await departmentsOf(sql, target.username));
      if (dept !== null && !allowed.includes(dept) && !nowAll) {
        return json({ error: 'HOME_NOT_GRANTED' }, 400);
      }
      await sql`UPDATE users SET department = ${dept}, updated_at = now()
                WHERE username = ${target.username}`;
      sets.push('home teamspace set');
    }

    /**
     * The section inside a department.
     *
     * Only a name the org chart lists for one of the departments this person
     * has been granted is accepted. A free-text box would fill the roster with
     * three spellings of เวที within a week, and a unit editor's whole scope
     * hangs off this value matching the people in their section exactly.
     */
    if (body.unit !== undefined) {
      const unit = body.unit === null || body.unit === '' ? null : String(body.unit).slice(0, 80);

      if (unit !== null) {
        const granted = Boolean(target.all_departments)
          ? DEPARTMENT_KEYS
          : expandAccess(await departmentsOf(sql, target.username));
        const known = granted.some((key) => matchUnit(key, unit) === unit);
        if (!known) return json({ error: 'UNIT_NOT_IN_DEPARTMENT', unit }, 400);
      }

      await sql`UPDATE users SET unit = ${unit}, updated_at = now() WHERE username = ${target.username}`;
      sheetPlan = { ...(sheetPlan || {}), unit: unit || '' };
      sets.push(unit ? `unit: ${unit}` : 'unit cleared');
    }

    if (body.isHead !== undefined) {
      await sql`UPDATE users SET is_head = ${Boolean(body.isHead)}, updated_at = now()
                WHERE username = ${target.username}`;
      sets.push('head flag set');
    }

    /**
     * Access level, changed here and pushed back to the Google Sheet.
     *
     * The sheet stays the master list — this writes to it rather than working
     * around it, so the next sync reads back the same answer instead of
     * quietly restoring the old one.
     */
    if (body.access !== undefined) {
      const wanted = String(body.access);
      if (!Object.values(ACCESS).includes(wanted)) return json({ error: 'BAD_ACCESS' }, 400);

      /**
       * Only a full admin may set access. A co-admin can act on editors, and
       * if that included the access level they could promote an editor to
       * admin and act through them — the exact power the co-admin rule exists
       * to withhold.
       */
      if (me.access !== ACCESS.ADMIN) return json({ error: 'ONLY_ADMIN_SETS_ACCESS' }, 403);

      /**
       * There must always be someone left who can manage accounts. Without
       * this, one careless demotion locks everybody out of the admin page with
       * no way back in from inside the app.
       */
      /**
       * The check is part of the UPDATE, with the admin rows locked first,
       * rather than a count read beforehand: two admins demoting each other
       * at the same moment would otherwise both read "two admins" and both
       * go ahead.
       */
      const done = await sql`
        WITH admins AS (
          SELECT username FROM users
          WHERE access = 'admin' AND active = true AND suspended = false
          ORDER BY username FOR UPDATE)
        UPDATE users SET access = ${wanted}, updated_at = now()
        WHERE username = ${target.username}
          AND (access <> 'admin' OR ${wanted} = 'admin' OR active = false OR suspended = true
               OR (SELECT count(*) FROM admins WHERE username <> ${target.username}) > 0)
        RETURNING username`;
      if (!done.length) return json({ error: 'LAST_ADMIN' }, 400);

      sheetPlan = { ...(sheetPlan || {}), access: wanted };
      sets.push(`access level: ${wanted}`);
    }

    if (!sets.length) return json({ error: 'NOTHING_TO_DO' }, 400);

    /**
     * The member database is this app's own; nothing is written anywhere
     * else. What was set here is marked as set here, so the one-off sheet
     * import (lib/sheet.js) can never overwrite it.
     */
    const sheetResult = null;
    if (sheetPlan?.access !== undefined) {
      await sql`UPDATE users SET access_pinned = true WHERE username = ${target.username}`;
    }
    if (sheetPlan?.departments !== undefined) {
      await sql`UPDATE users SET depts_pinned = true WHERE username = ${target.username}`;
    }

    const [fresh] = await sql`SELECT * FROM users WHERE username = ${target.username}`;
    fresh.departments = await departmentsOf(sql, target.username);
    return json({ user: directoryRow(fresh, {}, me), did: sets, sheet: sheetResult, invite });
  }

  /**
   * Removing an account for good.
   *
   * Only for somebody already out of the committee — off the sheet, or
   * suspended. Deleting a working account would be a mistake with no undo, and
   * an active member is removed by taking them off the sheet, which is where
   * membership is decided.
   *
   * What goes: the account, its password, its sessions, its notifications, its
   * LINE link, its devices, and its department grants. What stays: everything
   * the committee needs — the tasks and events they made, the documents they
   * sent and the signatures already on them. A record with a hole where a name
   * used to be is worse than one that mentions somebody who has left.
   */
  if (request.method === 'DELETE' && action === 'user') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);

    const name = url.searchParams.get('username') || '';
    const [target] = await sql`SELECT * FROM users WHERE lower(username) = ${name.toLowerCase()}`;

    const blocked = cannotActOn(me, target);
    if (blocked) return json({ error: blocked }, blocked === 'NO_SUCH_USER' ? 404 : 403);
    if (target.username === me.username) return json({ error: 'CANNOT_DELETE_YOURSELF' }, 400);
    if (target.active && !target.suspended) return json({ error: 'ONLY_INACTIVE_OR_SUSPENDED' }, 400);

    /**
     * Their work is handed to the person doing the removing rather than
     * deleted with them — a task cascade would take the committee's work with
     * the account, which is never what "remove this person" means.
     */
    const kept = { tasks: 0, events: 0, documents: 0 };
    const tasks = await sql`
      UPDATE tasks SET created_by = ${me.username}, updated_at = now()
      WHERE created_by = ${target.username} RETURNING id`;
    kept.tasks = tasks.length;
    const events = await sql`
      UPDATE events SET created_by = ${me.username}, updated_at = now()
      WHERE created_by = ${target.username} RETURNING id`;
    kept.events = events.length;
    const docs = await sql`
      SELECT count(*)::int AS n FROM documents WHERE created_by = ${target.username}`;
    kept.documents = docs[0].n;
    await sql`UPDATE documents SET created_by = ${me.username} WHERE created_by = ${target.username}`;

    /**
     * The name is retired before anything else goes. Signing steps, meeting
     * seats and the like keep naming the person (that is the record), and
     * nothing must ever let somebody else answer to that name: they would
     * inherit the pending signatures and every right that came with it.
     */
    await retireUsername(sql, target.username, me.username);

    // Everything that is only about them, gone before the row itself.
    // The standing powers too: nobody signs for, or as the delegate of, an
    // account that no longer exists, and an oversight seat is not a record.
    await sql`DELETE FROM signature_delegates
              WHERE owner = ${target.username} OR delegate = ${target.username}`;
    await sql`DELETE FROM pres_oversight WHERE username = ${target.username}`;
    await sql`DELETE FROM task_people WHERE username = ${target.username}`;
    await sql`DELETE FROM event_people WHERE username = ${target.username}`;
    await sql`DELETE FROM reminders_sent WHERE username = ${target.username}`;
    await sql`DELETE FROM notifications WHERE username = ${target.username}`;
    await sql`DELETE FROM users WHERE username = ${target.username}`;

    const rows = await everybody(sql);
    const grants = await departmentsByUser(sql);
    return json({
      ok: true,
      removed: target.username,
      kept,
      users: rows.map((u) => directoryRow(u, grants, me)),
    });
  }

  /**
   * Issues (or replaces) this person's calendar feed token.
   *
   * Calling it again invalidates the old URL, which is the fix if a feed link
   * ever gets shared further than intended.
   */
  if (request.method === 'POST' && action === 'calendar-token') {
    const token = newToken();
    await sql`UPDATE users SET calendar_token = ${token}, updated_at = now()
              WHERE username = ${me.username}`;
    return json({ calendarToken: token });
  }

  // ---- add somebody the sheet does not have yet --------------------------
  /**
   * Creating an account without going through the roster sheet.
   *
   * The sheet is still the roster of record, and the ordinary path is to add
   * a row there and sync. But a sheet round trip is minutes at best and a
   * conversation at worst, and the committee gains people in the middle of a
   * week — so an admin can put somebody in now and let the sheet catch up.
   *
   * No password is set here. The person claims the account the same way
   * everybody else does, which is what keeps the rule that no admin ever
   * knows or types somebody else's password.
   */
  if (request.method === 'POST' && action === 'add') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
    const body = await request.json().catch(() => ({}));

    const username = String(body.username ?? '').trim().slice(0, 64);
    if (!/^[A-Za-z0-9_.-]{3,64}$/.test(username)) return json({ error: 'BAD_USERNAME' }, 400);
    const [clash] = await sql`SELECT username FROM users WHERE lower(username) = ${username.toLowerCase()}`;
    if (clash) return json({ error: 'USERNAME_TAKEN', username: clash.username }, 409);
    if (await usernameRetired(sql, username)) return json({ error: 'USERNAME_RETIRED' }, 409);

    const nickname = String(body.nickname ?? '').trim().slice(0, 60);
    if (!nickname) return json({ error: 'NICKNAME_REQUIRED' }, 400);
    // The address the invitation goes to: the new member sets their own
    // password from the link, so nobody approves them a second time.
    const email = cleanEmail(body.email);
    if (!EMAIL_SHAPE.test(email)) return json({ error: email ? 'BAD_EMAIL' : 'ACCOUNT_EMAIL_REQUIRED' }, 400);
    const [mailClash] = await sql`
      SELECT 1 AS x FROM users WHERE lower(email) = ${email} AND email_verified_at IS NOT NULL`;
    if (mailClash) return json({ error: 'EMAIL_TAKEN' }, 409);
    const displayName = String(body.displayName ?? '').trim().slice(0, 120) || nickname;
    const position = String(body.position ?? '').trim().slice(0, 120);

    /**
     * Only an admin hands out admin. The same rule the manage route applies
     * when changing somebody's level — creating a person at that level would
     * otherwise be the way round it.
     */
    const access = normaliseAccess(body.access);
    if (access === ACCESS.ADMIN && me.access !== ACCESS.ADMIN) {
      return json({ error: 'ONLY_ADMIN_SETS_ACCESS' }, 403);
    }
    if (ACCESS_ORDER.indexOf(access) >= ACCESS_ORDER.indexOf(ACCESS.COADMIN)
        && me.access !== ACCESS.ADMIN) {
      return json({ error: 'ONLY_ADMIN_SETS_ACCESS' }, 403);
    }

    const all = Boolean(body.allDepartments);
    const asked = Array.isArray(body.departments) ? body.departments.map(String) : [];
    const bad = asked.filter((key) => !isDepartment(key));
    if (bad.length) return json({ error: 'BAD_DEPARTMENT', departments: bad }, 400);
    const departments = all ? [] : expandAccess(asked);

    const home = String(body.department ?? '').trim() || departments[0] || null;
    if (home && !isDepartment(home)) return json({ error: 'BAD_DEPARTMENT', departments: [home] }, 400);
    // A home department somebody can work in — the same rule the manage route
    // applies, so the admin page cannot create what it would then refuse.
    if (home && !all && !departments.includes(home)) departments.push(home);

    const unit = body.unit ? matchUnit(home, body.unit) : null;
    if (body.unit && !unit) return json({ error: 'UNIT_NOT_IN_DEPARTMENT', unit: String(body.unit) }, 400);

    await sql`
      INSERT INTO users (username, nickname, sheet_name, display_name, position, access,
                         department, all_departments, unit, is_head, active, off_sheet,
                         access_pinned, depts_pinned)
      VALUES (${username}, ${nickname}, ${displayName}, ${displayName}, ${position}, ${access},
              ${home}, ${all}, ${unit}, ${Boolean(body.isHead)}, true, true, true, true)`;
    if (!all) await setDepartments(sql, username, departments);
    const invite = await sendInvite(sql, username, { email, by: me.display_name || me.username });

    const rows = await everybody(sql);
    const grants = await departmentsByUser(sql);
    return json({
      ok: true, username, invite,
      users: rows.map((u) => directoryRow(u, grants, me)),
    }, 201);
  }

  // ---- people asking to join ------------------------------------------------
  /**
   * The queue a newcomer lands in once their email is proved. Whoever the
   * applicant named — and any admin or co-admin — can decide; the first
   * decision settles it, so it never needs more than one person.
   */
  if (action === 'registrations' || action === 'registration-decide') {
    if (!APPROVER_ACCESS.includes(me.access)) return json({ error: 'NOT_AN_APPROVER' }, 403);
    const rank = me.access === ACCESS.ADMIN || me.access === ACCESS.COADMIN;

    if (request.method === 'GET') {
      const rows = await sql`
        SELECT r.id, r.username, r.nickname, r.full_name, r.position, r.department, r.unit, r.email,
               r.approvers, r.created_at, r.claim_of, u.access AS claim_access
        FROM registrations r LEFT JOIN users u ON u.username = r.claim_of
        WHERE r.status = 'pending' ORDER BY r.created_at`;
      return json({
        requests: rows
          .filter((r) => rank || r.approvers.includes(me.username))
          // Only what this person may actually decide: the same rule as POST.
          .filter((r) => !cannotDecide(me, r, r.claim_access ? { access: r.claim_access } : null))
          .map((r) => ({
            id: r.id, username: r.username, nickname: r.nickname, fullName: r.full_name,
            position: r.position, department: r.department, unit: r.unit, email: r.email,
            approvers: r.approvers, createdAt: r.created_at, claim: Boolean(r.claim_of),
          })),
      });
    }

    if (request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id ?? '');
      const [reg] = await sql`
        SELECT approvers, email, claim_of FROM registrations WHERE id = ${id} AND status = 'pending'`;
      if (!reg) return json({ error: 'NO_SUCH_REGISTRATION' }, 404);
      if (!rank && !reg.approvers.includes(me.username)) return json({ error: 'NOT_AN_APPROVER' }, 403);
      /**
       * A claim sets the password of an account that already exists, so who
       * decides it depends on that account too: nobody approves their own,
       * and an admin or co-admin account is an admin's call alone.
       */
      const [claimed] = reg.claim_of
        ? await sql`SELECT username, access FROM users WHERE username = ${reg.claim_of}`
        : [null];
      const refused = cannotDecide(me, reg, claimed || null);
      if (refused) return json({ error: refused }, 403);
      const out = body.approve
        ? await approveRegistration(sql, id, { by: me.username, access: 'inner' })
        : await rejectRegistration(sql, id, { by: me.username, reason: body.reason });
      if (out.error) {
        const code = { USERNAME_TAKEN: 409, EMAIL_MUST_MATCH_VERIFIED: 409, HAS_PASSWORD: 409 }[out.error] || 404;
        return json({ error: out.error }, code);
      }
      return json({ ok: true, username: out.username || null });
    }
  }

  // ---- the org chart -----------------------------------------------------
  /**
   * Departments and the หน่วย inside them, editable without a deployment.
   *
   * What the admin page may change is deliberately narrow: labels, which
   * ฝ่าย a new one sits under, the list of หน่วย, and whether something is
   * still in use. Keys are never editable and nothing is ever deleted,
   * because a key is written on tasks, grants, meetings and documents, and a
   * chart that can orphan those is worse than one that needs a deployment.
   */
  if (action === 'org') {
    if (request.method === 'GET') {
      return json({
        departments: DEPARTMENTS.map((d) => ({
          key: d.key, th: d.th, en: d.en, parent: d.parent || null,
          units: unitsOf(d.key), added: Boolean(d.added),
        })),
        hidden: (await sql`SELECT key FROM org_departments WHERE hidden ORDER BY key`)
          .map((r) => r.key),
        mayEdit: canManageAccounts(me),
      });
    }

    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
    const body = await request.json().catch(() => ({}));

    // --- a ฝ่าย ----------------------------------------------------------
    if (body.kind === 'department') {
      const th = String(body.th ?? '').trim().slice(0, 80);
      const en = String(body.en ?? '').trim().slice(0, 80);

      if (request.method === 'POST') {
        if (!th && !en) return json({ error: 'NAME_REQUIRED' }, 400);
        const parent = body.parent ? String(body.parent) : null;
        if (parent && !isDepartment(parent)) return json({ error: 'BAD_DEPARTMENT', departments: [parent] }, 400);
        /**
         * Keys of ฝ่าย that are put away count as taken. They are gone from
         * the live chart but still written on everything that ever pointed
         * at them, so handing the same key to a new one would quietly merge
         * the two.
         */
        const alreadyUsed = (await sql`SELECT key FROM org_departments`).map((r) => r.key);
        const key = makeDepartmentKey(en, th, alreadyUsed);
        await sql`
          INSERT INTO org_departments (key, th, en, parent, sort, added_by)
          VALUES (${key}, ${th || en}, ${en || th}, ${parent},
                  ${DEPARTMENTS.length}, ${me.username})`;
        forgetOrg();
        return json({ ok: true, key }, 201);
      }

      if (request.method === 'PATCH') {
        const key = String(body.key ?? '');
        if (!isDepartment(key) && !(await sql`SELECT 1 FROM org_departments WHERE key = ${key}`).length) {
          return json({ error: 'NO_SUCH_DEPARTMENT' }, 404);
        }
        const current = departmentByKey(key);
        const hidden = body.hidden === undefined ? null : Boolean(body.hidden);
        await sql`
          INSERT INTO org_departments (key, th, en, parent, hidden, added_by)
          VALUES (${key}, ${th || current?.th || key}, ${en || current?.en || key},
                  ${body.parent === undefined ? (current?.parent || null) : (body.parent || null)},
                  ${hidden ?? false}, ${me.username})
          ON CONFLICT (key) DO UPDATE SET
            th     = COALESCE(${th || null}, org_departments.th),
            en     = COALESCE(${en || null}, org_departments.en),
            parent = ${body.parent === undefined ? null : (body.parent || null)},
            hidden = COALESCE(${hidden}, org_departments.hidden),
            updated_at = now()`;
        forgetOrg();
        return json({ ok: true, key });
      }
    }

    // --- a หน่วย ---------------------------------------------------------
    if (body.kind === 'unit') {
      const department = String(body.department ?? '');
      if (!isDepartment(department)) return json({ error: 'BAD_DEPARTMENT', departments: [department] }, 400);
      const name = String(body.name ?? '').trim().slice(0, 80);
      if (!name) return json({ error: 'NAME_REQUIRED' }, 400);

      if (request.method === 'POST') {
        if (matchUnit(department, name)) return json({ error: 'UNIT_ALREADY_THERE', unit: name }, 409);
        await sql`
          INSERT INTO org_units (department, name, sort, added_by)
          VALUES (${department}, ${name}, ${unitsOf(department).length}, ${me.username})
          ON CONFLICT (department, name) DO UPDATE SET hidden = false`;
        forgetOrg();
        return json({ ok: true, department, name }, 201);
      }

      if (request.method === 'DELETE') {
        /**
         * Putting a หน่วย away, not deleting it. People already filed under
         * it keep the label — the admin page says so — because clearing it
         * would quietly lose the only record of which section they were in.
         */
        await sql`
          INSERT INTO org_units (department, name, hidden, added_by)
          VALUES (${department}, ${name}, true, ${me.username})
          ON CONFLICT (department, name) DO UPDATE SET hidden = true`;
        forgetOrg();
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM users
                                  WHERE department = ${department} AND unit = ${name}`;
        return json({ ok: true, stillFiledHere: n });
      }
    }

    return json({ error: 'BAD_KIND' }, 400);
  }


  // ---- circles: the committee's groups, and who is in them ---------------
  /**
   * Four of these were born with the app and are questions asked of the
   * roster — "who is at least an editor right now". That is a good first
   * answer and was treated as the only one, which left two things
   * unsayable: the ผู้ช่วยประธาน who sits on the board without the access
   * level to match, and any group the committee invents that the ladder
   * knows nothing about. Both are answerable here now.
   */
  if (action === 'groups') {
    if (request.method === 'GET') {
      const rows = await sql`SELECT username, access, active, suspended FROM users
                             ORDER BY active DESC, display_name`;
      return json({
        circles: CIRCLES.map((c) => ({
          key: c.key, th: c.th, en: c.en, note: c.note, floor: c.floor || null,
          made: Boolean(c.made), selfJoin: c.made ? c.selfJoin !== false : false,
          members: rows.filter((u) => inCircle(u, c.key)).map((u) => u.username),
          // Who was put in or kept out by hand, so the admin page can show
          // which of its members are there by rule and which by decision.
          pinnedIn: rows.filter((u) => pinnedState(c.key, u.username) === 'in').map((u) => u.username),
          pinnedOut: rows.filter((u) => pinnedState(c.key, u.username) === 'out').map((u) => u.username),
        })),
        mayEdit: canManageAccounts(me),
      });
    }

    const body = await request.json().catch(() => ({}));

    // --- a group the committee invented -----------------------------------
    if (body.kind === 'group') {
      if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
      const th = String(body.th ?? '').trim().slice(0, 60);
      const en = String(body.en ?? '').trim().slice(0, 60);
      const note = String(body.note ?? '').trim().slice(0, 200);
      const selfJoin = body.selfJoin === undefined ? true : Boolean(body.selfJoin);

      if (request.method === 'POST') {
        if (!th && !en) return json({ error: 'NAME_REQUIRED' }, 400);
        const taken = (await sql`SELECT key FROM circle_groups`).map((r) => r.key);
        const key = makeCircleKey(en, th, taken);
        await sql`
          INSERT INTO circle_groups (key, th, en, note, self_join, sort, added_by)
          VALUES (${key}, ${th || en}, ${en || th}, ${note}, ${selfJoin},
                  ${CIRCLES.length}, ${me.username})`;
        forgetOrg();
        return json({ ok: true, key }, 201);
      }

      if (request.method === 'PATCH') {
        const key = String(body.key ?? '');
        /**
         * Only groups made here can be changed. The four built-in circles
         * are described in lib/circles.js and referred to by name all over
         * the app; renaming คณะทำงานหลัก from a form would leave the code
         * and the committee talking about different things.
         */
        if (!isMadeGroup(key)) return json({ error: 'NOT_A_MADE_GROUP' }, 400);
        const hidden = body.hidden === undefined ? null : Boolean(body.hidden);
        await sql`
          UPDATE circle_groups SET
            th        = COALESCE(${th || null}, th),
            en        = COALESCE(${en || null}, en),
            note      = COALESCE(${body.note === undefined ? null : note}, note),
            self_join = COALESCE(${body.selfJoin === undefined ? null : selfJoin}, self_join),
            hidden    = COALESCE(${hidden}, hidden)
          WHERE key = ${key}`;
        forgetOrg();
        return json({ ok: true, key });
      }
    }

    // --- who is in one ----------------------------------------------------
    if (body.kind === 'member') {
      const circle = String(body.circle ?? '');
      if (!isCircle(circle)) return json({ error: 'NO_SUCH_CIRCLE' }, 404);

      const asked = String(body.username ?? '').trim();
      const self = !asked || asked === me.username;
      const username = self ? me.username : asked;

      /**
       * Somebody may walk into a group that is open, and out of one they
       * walked into. Everything else — another person, a closed group, or
       * any of the four built-in circles — is an admin's to decide, because
       * คณะกรรมการบริหาร is not a thing one joins by saying so.
       */
      if (!canManageAccounts(me)) {
        if (!self) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
        const group = circleByKey(circle);
        if (!group?.made || group.selfJoin === false) return json({ error: 'GROUP_NOT_OPEN' }, 403);
      }

      if (request.method === 'POST') {
        const [target] = await sql`SELECT username FROM users WHERE username = ${username}`;
        if (!target) return json({ error: 'NO_SUCH_USER' }, 404);
        const state = body.state === 'out' ? 'out' : 'in';
        if (state === 'out' && isMadeGroup(circle)) {
          // Nothing derives membership of a made group, so "kept out" of one
          // would be a row that says exactly what no row already says.
          return json({ error: 'NOTHING_TO_KEEP_OUT_OF' }, 400);
        }
        await sql`
          INSERT INTO circle_people (circle, username, state, by_self, set_by)
          VALUES (${circle}, ${username}, ${state}, ${self && !canManageAccounts(me)}, ${me.username})
          ON CONFLICT (circle, username) DO UPDATE SET
            state = EXCLUDED.state, set_by = EXCLUDED.set_by, set_at = now()`;
        forgetOrg();
        return json({ ok: true, circle, username, state });
      }

      if (request.method === 'DELETE') {
        /**
         * Taking the decision away, not replacing it with the opposite one.
         * For a derived circle that hands the person back to the ladder; for
         * a made group it takes them out of it.
         */
        await sql`DELETE FROM circle_people WHERE circle = ${circle} AND username = ${username}`;
        forgetOrg();
        return json({ ok: true, circle, username });
      }
    }

    return json({ error: 'BAD_KIND' }, 400);
  }

  // ---- my own labels -----------------------------------------------------
  /**
   * Tags somebody keeps for their own work, seen by nobody else.
   *
   * Not a second department system and deliberately not shareable: a ฝ่าย
   * says who you answer to, "รอของ" says something only to the person who
   * wrote it. Shared labels would need agreeing on, which is the thing
   * people reach for a private label to avoid.
   */
  if (action === 'tags') {
    if (request.method === 'GET') {
      const tags = await sql`SELECT name, colour FROM user_tags
                             WHERE username = ${me.username} ORDER BY sort, name`;
      return json({ tags });
    }

    const body = await request.json().catch(() => ({}));

    if (request.method === 'POST') {
      const name = String(body.name ?? '').trim().slice(0, 40);
      if (!name) return json({ error: 'NAME_REQUIRED' }, 400);
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM user_tags WHERE username = ${me.username}`;
      // A cap, because a filter row of forty labels is not a filter row.
      if (n >= MAX_TAGS) return json({ error: 'TOO_MANY_TAGS', limit: MAX_TAGS }, 400);
      const colour = String(body.colour ?? '').trim().slice(0, 16);
      await sql`
        INSERT INTO user_tags (username, name, colour, sort)
        VALUES (${me.username}, ${name}, ${colour}, ${n})
        ON CONFLICT (username, name) DO UPDATE SET colour = EXCLUDED.colour`;
      const tags = await sql`SELECT name, colour FROM user_tags
                             WHERE username = ${me.username} ORDER BY sort, name`;
      return json({ ok: true, tags }, 201);
    }

    if (request.method === 'DELETE') {
      const name = url.searchParams.get('name') || '';
      // The rows on tasks go with it, by the foreign key — a label nobody
      // can see is not worth keeping on anybody's work.
      await sql`DELETE FROM user_tags WHERE username = ${me.username} AND name = ${name}`;
      const tags = await sql`SELECT name, colour FROM user_tags
                             WHERE username = ${me.username} ORDER BY sort, name`;
      return json({ ok: true, tags });
    }
  }


  // ---- disconnecting the Drive archive ----------------------------------
  /**
   * The files already in Drive stay there; this forgets the token and tells
   * Google to drop the grant, so the app stops appearing in that account's
   * list of connected apps.
   */
  /**
   * "Move everything to Drive now", for the admin who is tired of waiting
   * for the hour — and the only way to see at once why something will not go.
   */
  if (request.method === 'POST' && action === 'drive-sweep') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
    await refreshDriveToken(sql);
    if (!driveStatus().configured) return json({ error: 'DRIVE_NOT_CONFIGURED' }, 409);
    const { documents, meetingFiles, ...out } = await sweepToDrive(sql, { budgetMs: 20_000 });
    return json({ ok: true, ...out });
  }

  if (request.method === 'POST' && action === 'drive-unlink') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
    if (me.access !== ACCESS.ADMIN) return json({ error: 'ONLY_ADMIN_LINKS_DRIVE' }, 403);
    await unlinkDrive(sql);
    setStoredDriveToken(null);
    forgetOrg();
    return json({ ok: true });
  }

  // ---- correcting a username --------------------------------------------
  /**
   * A username is the key about sixty columns hang off — every assignment,
   * signature, invitation and notification — so the only way to fix a typo
   * used to be to delete the account and make another, which throws all of
   * that away. "Mochi_HeadOrganizer" for somebody called Moji is not worth
   * losing a term of work over.
   *
   * The move itself is in lib/rename.js. What belongs here is who may ask
   * for it, what counts as a valid new name, and the one thing the server
   * cannot fix by itself: the roster sheet.
   */
  if (request.method === 'POST' && action === 'rename') {
    if (!canManageAccounts(me)) return json({ error: 'EDITORS_CANNOT_MANAGE_ACCOUNTS' }, 403);
    const body = await request.json().catch(() => ({}));

    const from = String(body.username ?? '').trim();
    const to = String(body.newUsername ?? '').trim();
    const [target] = await sql`SELECT * FROM users WHERE username = ${from}`;

    const blocked = cannotActOn(me, target);
    if (blocked) return json({ error: blocked }, blocked === 'NO_SUCH_USER' ? 404 : 403);
    if (!USERNAME_SHAPE.test(to)) return json({ error: 'BAD_USERNAME' }, 400);
    if (to === from) return json({ error: 'NOTHING_TO_DO' }, 400);

    /**
     * Case-insensitively unique, except against themselves — correcting
     * `jade_pres` to `Jade_Pres` is a rename like any other and must not be
     * refused for clashing with the row it is renaming.
     */
    const [clash] = await sql`
      SELECT username FROM users
      WHERE lower(username) = ${to.toLowerCase()} AND username <> ${from}`;
    if (clash) return json({ error: 'USERNAME_TAKEN', username: clash.username }, 409);
    // A deleted account's name stays retired; changing only the case of a
    // live account's own name is not taking anybody else's.
    if (to.toLowerCase() !== from.toLowerCase() && await usernameRetired(sql, to)) {
      return json({ error: 'USERNAME_RETIRED' }, 409);
    }

    const result = await renameUser(sql, from, to);

    const rows = await everybody(sql);
    const grants = await departmentsByUser(sql);
    return json({
      ok: true,
      from,
      to,
      // Which tables moved and how far, because a rename that silently
      // touched nothing looks exactly like one that worked.
      moved: result.moved,
      columnsChecked: result.columnsChecked,
      // Renaming yourself leaves the page holding the old name.
      itWasMe: from === me.username,
      users: rows.map((u) => directoryRow(u, grants, me)),
    });
  }

  return json({ error: 'UNKNOWN_ACTION' }, 400);
}

/** Vercel's Node runtime calls this with (req, res); the adapter bridges it. */
export default withNode(handler);
