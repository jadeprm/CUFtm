import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { emailEnforced } from './mail.js';
import { shapeAssistingRows, shapeAssistantRows } from './assistants.js';

const scrypt = promisify(scryptCb);

/**
 * Passwords and sessions.
 *
 * Scope note, stated plainly: this is sensible authentication for an internal
 * club tool — salted scrypt, no plaintext anywhere, HttpOnly cookies. It is not
 * bank-grade, and there is no two-factor; sign-in, sign-up and reset codes are
 * rate limited per account and per address (auth_throttle), and no more. Nobody should reuse a password here that protects anything important.
 */

const SCRYPT_KEYLEN = 64;
const SESSION_DAYS = 30;
const LOGIN_WINDOW_MIN = 15;
const LOGIN_MAX_FAILURES = 10;
/**
 * One network address may get this many wrong passwords per window, across
 * every username. Generous on purpose: a whole campus can sit behind one NAT
 * address, and this is here to stop password spraying, not people.
 */
const LOGIN_IP_MAX_FAILURES = 50;

/**
 * The client's address, read the way the rest of the app reads it (see
 * api/documents.js): the first hop of x-forwarded-for, else x-real-ip. Vercel
 * sets both itself. Empty when neither is present — then there is no
 * per-address limit, which only happens off Vercel (local development and the
 * test harness).
 */
export function clientIp(request) {
  const fwd = request?.headers?.get?.('x-forwarded-for') || '';
  if (fwd) return fwd.split(',')[0].trim().slice(0, 64);
  return String(request?.headers?.get?.('x-real-ip') || '').trim().slice(0, 64);
}

/**
 * Counts one hit against `key` and says whether it is still within `limit`
 * for a fixed window of `windowMin` minutes.
 *
 * The count and the check are one statement on one row (an upsert), so a
 * burst of parallel requests cannot all read "under the limit" before any of
 * them writes: each gets its own number back, and only the first `limit` are
 * allowed. A refused hit is still counted, which is harmless — the window
 * does not move.
 */
export async function takeThrottle(sql, key, { limit, windowMin }) {
  const [row] = await sql`
    INSERT INTO auth_throttle AS t (key, window_start, hits) VALUES (${key}, now(), 1)
    ON CONFLICT (key) DO UPDATE SET
      hits = CASE WHEN t.window_start <= now() - (${windowMin} || ' minutes')::interval
                  THEN 1 ELSE t.hits + 1 END,
      window_start = CASE WHEN t.window_start <= now() - (${windowMin} || ' minutes')::interval
                          THEN now() ELSE t.window_start END
    RETURNING hits,
      ceil(extract(epoch FROM t.window_start + (${windowMin} || ' minutes')::interval - now()))::int AS wait`;
  const hits = Number(row?.hits || 0);
  if (hits <= limit) return { allowed: true, retryAfter: 0 };
  return { allowed: false, retryAfter: Math.max(1, Number(row?.wait || 1)) };
}

/** Gives back one hit, for a request that turned out not to count. */
async function returnThrottle(sql, key) {
  await sql`UPDATE auth_throttle SET hits = GREATEST(hits - 1, 0) WHERE key = ${key}`;
}

const loginUserKey = (key) => `login:user:${key}`;
const loginIpKey = (ip) => `login:ip:${ip}`;

/**
 * Brute-force protection for password logins, taken BEFORE the password is
 * checked.
 *
 * Every attempt is counted up front — per account (LOGIN_MAX_FAILURES per
 * LOGIN_WINDOW_MIN minutes) and per client address (LOGIN_IP_MAX_FAILURES) —
 * so requests still in flight count too, and thirty parallel guesses get ten
 * evaluated, not thirty. A correct password then clears the account's count
 * and gives the address its hit back (loginSucceeded), so what is left is
 * exactly the failures.
 */
export async function beginLoginAttempt(sql, username, ip = '') {
  const key = String(username || '').trim().toLowerCase();
  if (ip) {
    const byIp = await takeThrottle(sql, loginIpKey(ip), { limit: LOGIN_IP_MAX_FAILURES, windowMin: LOGIN_WINDOW_MIN });
    if (!byIp.allowed) return byIp;
  }
  if (!key) return { allowed: true, retryAfter: 0 };
  const byUser = await takeThrottle(sql, loginUserKey(key), { limit: LOGIN_MAX_FAILURES, windowMin: LOGIN_WINDOW_MIN });
  // Refused before any password was looked at: the address gets its hit back.
  if (!byUser.allowed && ip) await returnThrottle(sql, loginIpKey(ip));
  return byUser;
}

/** Nothing was checked after all (e.g. a reset is pending): both hits go back. */
export async function cancelLoginAttempt(sql, username, ip = '') {
  const key = String(username || '').trim().toLowerCase();
  if (key) await returnThrottle(sql, loginUserKey(key));
  if (ip) await returnThrottle(sql, loginIpKey(ip));
}

/** The right password: the account starts afresh, and the address keeps only its failures. */
export async function loginSucceeded(sql, username, ip = '') {
  await clearFailedLogins(sql, username);
  if (ip) await returnThrottle(sql, loginIpKey(ip));
}

export async function clearFailedLogins(sql, username) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return;
  await sql`DELETE FROM auth_throttle WHERE key = ${loginUserKey(key)}`;
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN);
  return { hash: derived.toString('hex'), salt };
}

export async function verifyPassword(password, hash, salt) {
  if (!hash || !salt) return false;
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN);
  const stored = Buffer.from(hash, 'hex');
  // Lengths must match before timingSafeEqual, which throws otherwise.
  if (stored.length !== derived.length) return false;
  return timingSafeEqual(stored, derived);
}

/** Rejects the passwords people actually pick when nothing stops them. */
export function passwordProblem(password) {
  const value = String(password ?? '');
  if (value.length < 8) return 'TOO_SHORT';
  if (!/[a-zA-Z฀-๿]/.test(value)) return 'NEEDS_LETTER';
  if (!/[0-9]/.test(value)) return 'NEEDS_NUMBER';
  if (/^(password|12345678|11111111|qwertyui)/i.test(value)) return 'TOO_COMMON';
  return null;
}

export const newToken = () => randomBytes(32).toString('hex');

export function sessionCookie(token, { clear = false } = {}) {
  const parts = [
    `fair_session=${clear ? '' : token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Secure',
    clear ? 'Max-Age=0' : `Max-Age=${SESSION_DAYS * 24 * 60 * 60}`,
  ];
  return parts.join('; ');
}

export const sessionExpiry = () =>
  new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();

function readCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

/**
 * Resolves the signed-in user, or null.
 *
 * Joins straight through to `users` so a suspended or removed account stops
 * working immediately, rather than staying valid until its cookie expires.
 */
export async function currentUser(request, sql, { allowUnverified = false } = {}) {
  const token = readCookie(request, 'fair_session');
  if (!token) return null;

  /**
   * One query, not two. This runs on every single request, so the department
   * grants are gathered in the same round trip rather than in a follow-up —
   * the difference is small per request and constant across all of them.
   */
  /**
   * The profile picture is deliberately NOT fetched here.
   *
   * It is a base64 data URL in a TEXT column — about 13 KB — and this query
   * runs on every request, so a single page load was dragging ten copies of
   * it out of the database for no reader at all. That, plus the same column
   * for all four hundred people in the directory, was most of the 4.5 GB of
   * egress Neon billed in November. What is kept is `avatar_v`, ten
   * characters that change when the picture does, which is enough to build a
   * cache-busting URL to /api/users?do=avatar.
   *
   * password_hash goes the same way: nothing downstream reads it off `me`,
   * and a hash that never leaves the database cannot leak from a log.
   */
  const [raw] = await sql`
    SELECT to_jsonb(u) - 'avatar' - 'password_hash' AS u,
           left(md5(u.avatar), 10) AS avatar_v,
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
           ), '[]') AS assisting_raw,
           COALESCE((
             SELECT json_agg(json_build_object(
               'principal', ua.principal,
               'assistant', ua.assistant,
               'name', COALESCE(NULLIF(a.display_name, ''), NULLIF(a.sheet_name, ''), NULLIF(a.nickname, ''), a.username),
               'assistantName', COALESCE(NULLIF(a.display_name, ''), NULLIF(a.sheet_name, ''), NULLIF(a.nickname, ''), a.username),
               'assistantRole', a.position,
               'assistantDept', a.department,
               'assistantAvatarV', left(md5(a.avatar), 10),
               'userActive', (a.active AND NOT a.suspended),
               'roleLabel', ua.role_label,
               'scopes', ua.scopes,
               'active', ua.active,
               'note', ua.note,
               'createdBy', ua.created_by,
               'createdAt', ua.created_at,
               'updatedAt', ua.updated_at
             ) ORDER BY ua.active DESC, a.display_name, ua.assistant)
             FROM user_assistants ua
             JOIN users a ON a.username = ua.assistant
             WHERE ua.principal = u.username
           ), '[]') AS assistants_raw
    FROM sessions s
    JOIN users u ON u.username = s.username
    WHERE s.token = ${token}
      AND s.expires_at > now()
      AND u.active = true
      AND u.suspended = false
  `;
  if (!raw) return null;
  const inner = typeof raw.u === 'string' ? JSON.parse(raw.u) : raw.u;
  const row = { ...inner, avatar_v: raw.avatar_v || null, depts: raw.depts };

  row.departments = Array.isArray(row.depts)
    ? row.depts
    : (() => { try { return JSON.parse(row.depts); } catch { return []; } })();
  delete row.depts;

  row.assisting = shapeAssistingRows(raw.assisting_raw);
  row.assistants = shapeAssistantRows(raw.assistants_raw);
  row.office_approval = Boolean(row.office_approval);
  row.officeApproval = Boolean(row.office_approval);

  /**
   * Everybody must have proved an email address, once mail can be sent.
   * Until they have, only the sign-in endpoint sees them (it passes
   * allowUnverified, to show the "add your email" step); every other
   * endpoint treats them as signed out, so the rule is enforced here and
   * not left to the page.
   */
  if (!allowUnverified && emailEnforced() && !row.email_verified_at) return null;
  return row;
}

/** The departments one person has been granted, as plain keys. */
export async function departmentsOf(sql, username) {
  const rows = await sql`
    SELECT department FROM user_departments WHERE username = ${username}`;
  return rows.map((r) => r.department);
}

/** The same thing for everybody at once: { username: [keys] }. */
export async function departmentsByUser(sql) {
  const rows = await sql`SELECT username, department FROM user_departments`;
  const out = {};
  for (const r of rows) (out[r.username] ||= []).push(r.department);
  return out;
}

/**
 * Replaces a person's department grants.
 *
 * Written as delete-then-insert so the caller sends the list it wants and gets
 * exactly that — adding, removing and clearing are all the same call, and
 * there is no way to end up with a leftover grant nobody asked for.
 */
export async function setDepartments(sql, username, keys) {
  await sql`DELETE FROM user_departments WHERE username = ${username}`;
  for (const key of keys) {
    await sql`INSERT INTO user_departments (username, department)
              VALUES (${username}, ${key}) ON CONFLICT DO NOTHING`;
  }
  // The home teamspace must stay one of the granted departments, otherwise a
  // person would keep filing tasks into a place they can no longer see.
  const [row] = await sql`SELECT department FROM users WHERE username = ${username}`;
  const home = keys.includes(row?.department) ? row.department : (keys[0] ?? null);
  await sql`UPDATE users SET department = ${home}, updated_at = now()
            WHERE username = ${username}`;
  return home;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

/**
 * The five levels, from most to least.
 *
 *   admin      runs the fair; can do anything, including changing access
 *   coadmin    the same, except over admins and other co-admins
 *   editor     creates and edits work anywhere they have a department
 *   unitlead   a section head: creates and assigns inside their own unit,
 *              and sees their whole department
 *   inner      a member: sees their department, updates the work given to
 *              them, and creates nothing
 *
 * The bottom two were added because the committee is growing past heads-only.
 * A unit head answers to a department head and runs one section; a staff
 * member answers to a unit head and does the work. Giving both of them the
 * full Editor level meant anybody could assign anybody, which stops being
 * workable past about twenty people.
 */
export const ACCESS = {
  ADMIN: 'admin',
  COADMIN: 'coadmin',
  EDITOR: 'editor',
  UNITLEAD: 'unitlead',
  INNER: 'inner',
};

/** Weakest first, so one level can be compared with another. */
export const ACCESS_ORDER = [ACCESS.INNER, ACCESS.UNITLEAD, ACCESS.EDITOR, ACCESS.COADMIN, ACCESS.ADMIN];
export const rankOfAccess = (value) => ACCESS_ORDER.indexOf(value);

/**
 * The Access column is typed by people, so it is read forgivingly and in both
 * languages. Anything unrecognised becomes Editor, which is what the sheet
 * has always meant by a blank cell.
 */
export const normaliseAccess = (value) => {
  const v = String(value || '').toLowerCase().replace(/[\s_-]/g, '');
  if (v === 'admin') return ACCESS.ADMIN;
  if (v === 'coadmin') return ACCESS.COADMIN;
  if (['uniteditor', 'unitlead', 'unithead', 'หัวหน้าหน่วย', 'หัวหน้าหน่วยย่อย'].includes(v)) {
    return ACCESS.UNITLEAD;
  }
  if (['inner', 'member', 'staff', 'สมาชิก', 'สมาชิกฝ่าย'].includes(v)) return ACCESS.INNER;
  return ACCESS.EDITOR;
};

export const canManageAccounts = (user) =>
  user?.access === ACCESS.ADMIN || user?.access === ACCESS.COADMIN;

/**
 * The rule that makes co-admins meaningfully weaker than admins:
 * a co-admin may act on editors only. Admins and other co-admins are off
 * limits — they cannot promote, demote, suspend, or authorise a password reset
 * for them, and cannot act on themselves through this path either.
 *
 * Returns null when allowed, or a reason code when not.
 */
export function cannotActOn(actor, target) {
  if (!actor) return 'NOT_SIGNED_IN';
  if (!target) return 'NO_SUCH_USER';

  if (actor.access === ACCESS.ADMIN) return null;

  if (actor.access === ACCESS.COADMIN) {
    if (target.access === ACCESS.ADMIN) return 'COADMIN_CANNOT_TOUCH_ADMIN';
    if (target.access === ACCESS.COADMIN) return 'COADMIN_CANNOT_TOUCH_COADMIN';
    return null;
  }

  return 'EDITORS_CANNOT_MANAGE_ACCOUNTS';
}

/**
 * Who may create work at all: anybody with an account.
 *
 * This read "everyone except a member, whose whole definition is that they
 * do the work rather than hand it out", and that definition turned out to
 * describe nobody on this committee. A สมาชิกฝ่าย who notices the posters
 * have not been ordered writes it down; the alternative is messaging
 * somebody senior to type it for them, which is how a tracker becomes a
 * thing people work around rather than in.
 *
 * It is the same conclusion the meeting rule reached two days earlier, for
 * the same reason, and this is the last place the old shape survived.
 */
export const canEditTasks = (user) => Boolean(user);

/**
 * Minting a short link is the one thing still held back, and on purpose.
 *
 * It used to share canEditTasks because the answer happened to match. It no
 * longer does: writing down a job is private to the committee, while a
 * short link is a public address on chulafair.com that goes on a poster.
 * Publishing under the committee's name is a different question from
 * organising its work, and it kept the old answer rather than being opened
 * by a change that was about something else.
 */
export const canMakeShortLink = (user) => Boolean(user) && user.access !== ACCESS.INNER;

/**
 * Whether this person may put THAT work on THOSE people.
 *
 * Anybody who may create work may put it on anybody. Jade asked for this
 * directly, and the reason is the shape of the committee rather than a dislike
 * of rules: the fair runs across departments constantly — เนื้อหา needs one
 * person from สถานที่ for an afternoon, เลขานุการ needs a signature from a
 * head who reports to nobody they do — and the old rule made a unit head
 * unable to ask for any of it without going through somebody more senior.
 *
 * What stops this becoming a free-for-all is not a permission any more but
 * visibility: whoever is appointed gets an invitation they can accept or
 * decline, and the person doing the appointing is shown first whether that
 * person is even free — see lib/availability.js.
 *
 * A member used to get nothing here, as a second lock on the door
 * `canEditTasks` already held shut. Both are open now: being able to write
 * down a job and not being able to say whose it is would be a worse rule
 * than either of the two it replaced.
 *
 * `people` is kept in the signature. Every caller already has the roster, and
 * the next rule that needs to ask something about the people being appointed —
 * most likely "are any of them inactive" — should not have to thread it back
 * through four call sites.
 *
 * Returns null when allowed, or a reason code when not.
 */
export function cannotAssign(user, usernames, people = []) {
  if (!user) return 'NOT_SIGNED_IN';
  return null;
}
