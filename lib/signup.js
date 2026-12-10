import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { sendMail, mailConfigured } from './mail.js';
import { siteUrl } from './line.js';
import { hashPassword, passwordProblem, setDepartments, newToken, sessionExpiry, cannotActOn, ACCESS, takeThrottle } from './auth.js';
import { USERNAME_SHAPE, usernameRetired } from './rename.js';
import { isDepartment, matchUnit, departmentByKey } from './departments.js';

/**
 * Proving an email address, and joining without an admin typing you in.
 *
 * Codes are six digits, valid ten minutes, five tries each, and only a salted
 * hash is stored. Asking for a new one is limited per person and per address.
 */

const TTL_MIN = 10;
const MAX_TRIES = 5;
const COOLDOWN_S = 45;
const PER_HOUR = 6;
const MAX_OPEN_REGISTRATIONS = 300;
/** Sign-ups that start (and mail a code) from one address per hour. Generous: campus NAT. */
const REGISTER_PER_IP_HOUR = 30;
/** An unverified sign-up is dropped after this; its code lasted ten minutes anyway. */
const UNVERIFIED_TTL = '1 hour';
/** A verified request nobody decided on expires after this, so the open cap cannot fill up. */
const PENDING_TTL = '7 days';

export const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const cleanEmail = (v) => String(v ?? '').trim().toLowerCase().slice(0, 200);
const newId = (p) => `${p}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
const digest = (salt, code) => createHash('sha256').update(`${salt}:${code}`).digest('hex');

/** People who may approve a newcomer: editors and above. */
export const APPROVER_ACCESS = ['editor', 'coadmin', 'admin'];

export async function issueCode(sql, { purpose, subject, email }) {
  const [recent] = await sql`
    SELECT max(created_at) AS last,
           count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour
    FROM email_otps WHERE purpose = ${purpose} AND (subject = ${subject} OR lower(email) = ${email})`;
  if (recent?.last && Date.now() - new Date(recent.last).getTime() < COOLDOWN_S * 1000) {
    return { ok: false, error: 'CODE_TOO_SOON', wait: COOLDOWN_S };
  }
  if ((recent?.hour || 0) >= PER_HOUR) return { ok: false, error: 'CODE_LIMIT' };

  const code = String(randomInt(0, 1000000)).padStart(6, '0');
  const salt = randomBytes(8).toString('hex');
  const id = newId('otp');

  /**
   * The row is written BEFORE the mail goes out, and the cooldown is checked
   * again by the insert itself. Two clicks (or two tabs) landing together both
   * pass the check above; this is what makes only one of them send.
   */
  const slot = Math.floor(Date.now() / (COOLDOWN_S * 1000));
  const claimed = await sql`
    INSERT INTO email_otps (id, purpose, subject, email, code_hash, salt, expires_at, slot)
    VALUES (${id}, ${purpose}, ${subject}, ${email}, ${digest(salt, code)}, ${salt},
            now() + (${TTL_MIN} || ' minutes')::interval, ${slot})
    ON CONFLICT (purpose, subject, slot) DO NOTHING
    RETURNING id`;
  if (!claimed.length) return { ok: false, error: 'CODE_TOO_SOON', wait: COOLDOWN_S };

  const sent = await sendMail({
    to: email,
    subject: 'รหัสยืนยันอีเมล CUFTM / CUFTM verification code',
    text: `รหัสยืนยันของคุณคือ ${code}\nใช้ได้ ${TTL_MIN} นาที ถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร\n\n` +
          `Your verification code is ${code}\nIt works for ${TTL_MIN} minutes. If you did not ask for it, ignore this email.\n`,
  });
  if (!sent.ok) {
    await sql`DELETE FROM email_otps WHERE id = ${id}`;
    return { ok: false, error: sent.error };
  }
  return { ok: true };
}

/** Checks the newest unused code for this subject. */
export async function checkCode(sql, { purpose, subject, email, code }) {
  const [row] = await sql`
    SELECT * FROM email_otps
    WHERE purpose = ${purpose} AND subject = ${subject} AND lower(email) = ${email} AND used_at IS NULL
    ORDER BY created_at DESC LIMIT 1`;
  if (!row || new Date(row.expires_at) < new Date()) return { ok: false, error: 'CODE_EXPIRED' };
  if (row.attempts >= MAX_TRIES) return { ok: false, error: 'CODE_LOCKED' };

  /**
   * The try is taken before the code is compared, in one statement that also
   * checks the limit. Reading `attempts` above and writing it back separately
   * let a burst of parallel guesses all see "under five" — so this, not the
   * read, is what decides whether a guess is looked at. (Guessing across
   * many fresh codes is limited per client address in api/auth.js rather
   * than per subject here: a per-subject daily cap would let anybody lock a
   * stranger out of their own password reset.)
   */
  const [turn] = await sql`
    UPDATE email_otps SET attempts = attempts + 1
    WHERE id = ${row.id} AND attempts < ${MAX_TRIES} AND used_at IS NULL AND expires_at > now()
    RETURNING attempts`;
  if (!turn) return { ok: false, error: 'CODE_LOCKED' };
  const want = Buffer.from(row.code_hash, 'hex');
  const got = Buffer.from(digest(row.salt, String(code ?? '').trim()), 'hex');
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, error: 'CODE_WRONG' };
  // Used once: of two right answers landing together, only one gets the row.
  const used = await sql`UPDATE email_otps SET used_at = now() WHERE id = ${row.id} AND used_at IS NULL RETURNING id`;
  if (!used.length) return { ok: false, error: 'CODE_EXPIRED' };
  return { ok: true };
}

/** Binds a verified email to an existing account, if nobody else holds it. */
export async function bindEmail(sql, username, email) {
  const [taken] = await sql`
    SELECT username FROM users
    WHERE lower(email) = ${email} AND email_verified_at IS NOT NULL AND username <> ${username}`;
  if (taken) return { ok: false, error: 'EMAIL_TAKEN' };
  await sql`UPDATE users SET email = ${email}, email_verified_at = now(), updated_at = now()
            WHERE username = ${username}`;
  return { ok: true };
}

const ROLE_SHAPE = /เลขา|ผู้ช่วย|secretar|assistant|deputy/i;

/**
 * Who answers for a ฝ่าย, found from the roster rather than typed in: the
 * editors-and-above whose home is that department and who are either its head
 * or its secretary / assistant by ตำแหน่ง. Admins and co-admins can always
 * decide too, so a department with nobody listed is never stuck.
 */
export async function approversFor(sql, department) {
  const rows = await sql`
    SELECT username, display_name, nickname, position, is_head FROM users
    WHERE active = true AND suspended = false AND access = ANY(${APPROVER_ACCESS})
      AND department = ${department}
    ORDER BY is_head DESC, display_name`;
  return rows.filter((r) => r.is_head || ROLE_SHAPE.test(r.position || ''));
}

/**
 * Sign-ups nobody finished, and requests nobody decided, stop holding a place.
 *
 * Without this an unverified row lived for ever: three hundred of them (made
 * from one mailbox with +tags, or with any addresses at all) answered every
 * later sign-up and claim with REGISTRATION_BUSY, and held their usernames.
 * The cron runs it hourly and every sign-up runs it first, so the cap heals
 * itself between cron runs too.
 */
export async function expireStaleRegistrations(sql) {
  const dropped = await sql`
    DELETE FROM registrations
    WHERE status = 'unverified' AND created_at < now() - ${UNVERIFIED_TTL}::interval
    RETURNING id`;
  const expired = await sql`
    UPDATE registrations SET status = 'expired', decided_at = now(), reason = 'expired',
                             password_hash = '', password_salt = ''
    WHERE status = 'pending' AND created_at < now() - ${PENDING_TTL}::interval
    RETURNING id`;
  if (expired.length) {
    // The approvers' bell entries for them are done with.
    await sql`
      UPDATE notifications SET read_at = now()
      WHERE read_at IS NULL
        AND id LIKE ANY(${expired.map((r) => 'n\\_' + r.id.replace(/[\\_%]/g, '\\$&') + '\\_%')}::text[])`;
  }
  return { dropped: dropped.length, expired: expired.length };
}

export async function startRegistration(sql, body, { ip = '' } = {}) {
  const username = String(body.username ?? '').trim();
  if (!USERNAME_SHAPE.test(username)) return { status: 400, error: 'BAD_USERNAME' };
  const problem = passwordProblem(body.password);
  if (problem) return { status: 400, error: problem };
  const email = cleanEmail(body.email);
  if (!EMAIL_SHAPE.test(email)) return { status: 400, error: 'BAD_EMAIL' };
  const nickname = String(body.nickname ?? '').trim().slice(0, 60);
  const fullName = String(body.fullName ?? '').trim().slice(0, 120);
  const position = String(body.position ?? '').trim().slice(0, 120);
  if (!nickname || !fullName || !position) return { status: 400, error: 'MISSING_FIELDS' };
  const department = String(body.department ?? '').trim();
  if (!isDepartment(department)) return { status: 400, error: 'BAD_DEPARTMENT' };
  const unit = body.unit ? matchUnit(department, body.unit) : null;
  if (body.unit && !unit) return { status: 400, error: 'UNIT_NOT_IN_DEPARTMENT' };

  await expireStaleRegistrations(sql);
  /**
   * Per address, counted once the form is well formed (a typo costs nothing)
   * but before the taken-username / taken-email answers and before anything
   * is mailed: one address cannot fill the open cap, make the site mail
   * strangers, or probe which addresses are members.
   */
  if (ip) {
    const rate = await takeThrottle(sql, `register:ip:${ip}`, { limit: REGISTER_PER_IP_HOUR, windowMin: 60 });
    if (!rate.allowed) return { status: 429, error: 'TOO_MANY_REQUESTS', retryAfter: rate.retryAfter };
  }
  const [clash] = await sql`
    SELECT 1 AS x FROM users WHERE lower(username) = ${username.toLowerCase()}
    UNION ALL SELECT 1 FROM registrations
      WHERE lower(username) = ${username.toLowerCase()} AND status IN ('unverified', 'pending')`;
  if (clash) return { status: 409, error: 'USERNAME_TAKEN' };
  if (await usernameRetired(sql, username)) return { status: 409, error: 'USERNAME_RETIRED' };
  const [mailClash] = await sql`
    SELECT 1 AS x FROM users WHERE lower(email) = ${email} AND email_verified_at IS NOT NULL`;
  if (mailClash) return { status: 409, error: 'EMAIL_TAKEN' };

  const [{ open }] = await sql`SELECT count(*)::int AS open FROM registrations WHERE status IN ('unverified', 'pending')`;
  if (open >= MAX_OPEN_REGISTRATIONS) return { status: 429, error: 'REGISTRATION_BUSY' };

  const [{ users }] = await sql`SELECT count(*)::int AS users FROM users`;
  const firstRun = users === 0;

  // Found from the chart, not typed: the head, secretary and assistant of that ฝ่าย.
  const approvers = firstRun ? [] : (await approversFor(sql, department)).map((r) => r.username);

  const { hash, salt } = await hashPassword(String(body.password));
  const id = newId('reg');
  // With no mail provider and no members at all, the very first person has no
  // other way in — see api/auth.js. Everyone after them verifies by email.
  if (firstRun && !mailConfigured()) {
    await sql`INSERT INTO registrations (id, username, nickname, full_name, position, department, unit,
                email, password_hash, password_salt, approvers, status)
              VALUES (${id}, ${username}, ${nickname}, ${fullName}, ${position}, ${department}, ${unit},
                ${email}, ${hash}, ${salt}, ${approvers}, 'pending')`;
    const made = await approveRegistration(sql, id, { by: null, access: 'admin', verified: false, firstRun: true });
    if (made.error === 'NOT_FIRST_RUN') {
      // Somebody else became the admin a moment ago; from here on it is the
      // normal way in, which needs mail.
      await sql`DELETE FROM registrations WHERE id = ${id}`;
      return { status: 503, error: 'MAIL_NOT_CONFIGURED' };
    }
    return { status: 201, ok: true, firstRun: true, ...made };
  }

  const sent = await issueCode(sql, { purpose: 'register', subject: id, email });
  if (!sent.ok) {
    return { status: sent.error === 'MAIL_NOT_CONFIGURED' ? 503 : 429, error: sent.error, wait: sent.wait };
  }
  await sql`INSERT INTO registrations (id, username, nickname, full_name, position, department, unit,
              email, password_hash, password_salt, approvers, status)
            VALUES (${id}, ${username}, ${nickname}, ${fullName}, ${position}, ${department}, ${unit},
              ${email}, ${hash}, ${salt}, ${approvers}, 'unverified')`;
  return { status: 201, ok: true, id, firstRun };
}

export async function resendRegistrationCode(sql, id) {
  const [reg] = await sql`SELECT * FROM registrations WHERE id = ${id} AND status = 'unverified'`;
  if (!reg) return { status: 404, error: 'NO_SUCH_REGISTRATION' };
  const sent = await issueCode(sql, { purpose: 'register', subject: id, email: reg.email });
  if (!sent.ok) return { status: sent.error === 'MAIL_NOT_CONFIGURED' ? 503 : 429, error: sent.error, wait: sent.wait };
  return { status: 200, ok: true };
}

export async function verifyRegistration(sql, id, code) {
  const [reg] = await sql`SELECT * FROM registrations WHERE id = ${id} AND status = 'unverified'`;
  if (!reg) return { status: 404, error: 'NO_SUCH_REGISTRATION' };
  const res = await checkCode(sql, { purpose: 'register', subject: id, email: reg.email, code });
  if (!res.ok) return { status: 400, error: res.error };
  await sql`UPDATE registrations SET status = 'pending' WHERE id = ${id} AND status = 'unverified'`;

  // The first person into an empty system has nobody to ask: they become the admin.
  // Only one can: whoever loses that race waits for approval like everybody else.
  const [{ users }] = await sql`SELECT count(*)::int AS users FROM users`;
  if (users === 0) {
    const made = await approveRegistration(sql, id, { by: null, access: 'admin', verified: true, firstRun: true });
    if (!made.error) return { status: 200, ok: true, firstRun: true, ...made };
    if (made.error !== 'NOT_FIRST_RUN') return { status: 409, error: made.error };
  }

  // Tell the approvers, in the bell. Everyone who can decide is told.
  const [claimed] = reg.claim_of ? await sql`SELECT access FROM users WHERE username = ${reg.claim_of}` : [];
  const ranks = claimed && claimDeciders(claimed.access) === 'admin' ? ['admin'] : ['admin', 'coadmin'];
  const admins = await sql`
    SELECT username FROM users WHERE active = true AND suspended = false AND access = ANY(${ranks})`;
  const targets = [...new Set([...reg.approvers, ...admins.map((r) => r.username)])];
  if (targets.length) {
    const title = reg.claim_of
      ? `ขอเปิดใช้บัญชี: ${reg.nickname} (${reg.username})`
      : `ขอสมัครเข้าระบบ: ${reg.nickname} (${reg.username})`;
    const body = `${reg.full_name} · ${reg.position} · ${departmentByKey(reg.department)?.th || reg.department}`
      + ` — เปิดหน้า "คำขอสมัคร" เพื่ออนุมัติ`;
    await sql`
      INSERT INTO notifications (id, username, task_id, kind, title, body)
      SELECT 'n_' || ${id} || '_' || u, u, NULL, 'announce', ${title}, ${body}
      FROM unnest(${targets}::text[]) AS t(u)
      ON CONFLICT DO NOTHING`;
  }
  return { status: 200, ok: true };
}

/** Creates the account from a registration. The email counts as verified. */
export async function approveRegistration(sql, id, { by, access = 'inner', verified = true, firstRun = false }) {
  const [reg] = await sql`SELECT * FROM registrations WHERE id = ${id} AND status = 'pending'`;
  if (!reg) return { error: 'NO_SUCH_REGISTRATION' };
  if (reg.claim_of) return approveClaim(sql, reg, { by });
  const [clash] = await sql`SELECT 1 AS x FROM users WHERE lower(username) = ${reg.username.toLowerCase()}`;
  if (clash) return { error: 'USERNAME_TAKEN' };
  // Retired after this request was made (lib/rename.js): still not to be reused.
  if (await usernameRetired(sql, reg.username)) return { error: 'USERNAME_RETIRED' };

  const name = reg.nickname || reg.full_name;
  const insertUser = sql`
    INSERT INTO users (username, nickname, sheet_name, display_name, full_name, position, access,
                       department, all_departments, unit, is_head, active, off_sheet,
                       access_pinned, depts_pinned, password_hash, password_salt,
                       email, email_verified_at)
    SELECT ${reg.username}, ${reg.nickname}, ${name}, ${name}, ${reg.full_name}, ${reg.position}, ${access},
           ${reg.department}, ${access === 'admin'}, ${reg.unit}, false, true, true,
           true, true, ${reg.password_hash}, ${reg.password_salt},
           ${reg.email}, ${verified ? new Date().toISOString() : null}::timestamptz
    WHERE ${!firstRun} OR NOT EXISTS (SELECT 1 FROM users)
    RETURNING username`;
  if (firstRun) {
    /**
     * "Nobody is here yet, so you are the admin" — decided once. Two sign-ups
     * landing together on an empty system both counted zero users; both
     * became admin. The insert now runs in a transaction behind one advisory
     * lock, and its NOT EXISTS is evaluated after the lock is held (a new
     * statement, so a fresh snapshot): the second one sees the first admin
     * and inserts nothing.
     */
    const [, made] = await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(hashtext('cuftm:first-admin'))`,
      insertUser,
    ]);
    if (!made.length) return { error: 'NOT_FIRST_RUN' };
  } else {
    await insertUser;
  }
  if (access !== 'admin') await setDepartments(sql, reg.username, [reg.department]);
  await sql`UPDATE registrations SET status = 'approved', decided_by = ${by}, decided_at = now(),
            password_hash = '', password_salt = '' WHERE id = ${id}`;
  if (by) {
    await sql`UPDATE notifications SET read_at = now() WHERE id LIKE ${'n\\_' + id + '\\_%'}`;
    await sendMail({
      to: reg.email,
      subject: 'บัญชี CUFTM ของคุณได้รับอนุมัติแล้ว / Your CUFTM account is approved',
      text: `บัญชี ${reg.username} ได้รับอนุมัติแล้ว เข้าสู่ระบบได้ที่ task.chulafair.com\n\n` +
            `Your account ${reg.username} is approved. Sign in at task.chulafair.com\n`,
    });
  }
  return { ok: true, username: reg.username };
}

export async function rejectRegistration(sql, id, { by, reason }) {
  const [reg] = await sql`SELECT * FROM registrations WHERE id = ${id} AND status = 'pending'`;
  if (!reg) return { error: 'NO_SUCH_REGISTRATION' };
  await sql`UPDATE registrations SET status = 'rejected', decided_by = ${by}, decided_at = now(),
            reason = ${String(reason ?? '').slice(0, 300)}, password_hash = '', password_salt = ''
            WHERE id = ${id}`;
  await sql`UPDATE notifications SET read_at = now() WHERE id LIKE ${'n\\_' + id + '\\_%'}`;
  await sendMail({
    to: reg.email,
    subject: 'คำขอสมัคร CUFTM ไม่ได้รับการอนุมัติ / CUFTM request not approved',
    text: `คำขอสมัครของ ${reg.username} ไม่ได้รับการอนุมัติ${reason ? `: ${reason}` : ''}\n` +
          `Your request for ${reg.username} was not approved${reason ? `: ${reason}` : ''}\n`,
  });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Accounts that exist but have no password yet
// ---------------------------------------------------------------------------
/**
 * Two ways in for an account an admin made, or that the roster sheet read in.
 *
 * 1. An invitation. When an admin adds somebody with an address, the address
 *    gets a link; opening it and choosing a password is the whole of it. The
 *    admin who added them already decided they belong, so nobody approves it
 *    again, and the link itself proves the address.
 * 2. A claim. Somebody with no invitation (the sheet read them in, or the
 *    link is lost) enters their username, an address and a password, proves
 *    the address with a code, and then waits — exactly like a new sign-up —
 *    for their ฝ่าย's head or secretary, or an admin or co-admin, to approve.
 *
 * Knowing a username is never enough on its own any more.
 */
const INVITE_DAYS = 14;
const tokenDigest = (token) => createHash('sha256').update(String(token)).digest('hex');
const needsPassword = (u) => !u.password_hash || u.reset_allowed;
/** True when the account has a proved address and `address` is a different one. */
const provedAddressBlocks = (u, address) =>
  Boolean(u.email_verified_at && cleanEmail(u.email) && cleanEmail(address) !== cleanEmail(u.email));

export async function sendInvite(sql, username, { email, by } = {}) {
  const [u] = await sql`SELECT * FROM users WHERE username = ${username}`;
  if (!u) return { ok: false, error: 'NO_SUCH_USER' };
  if (!needsPassword(u)) return { ok: false, error: 'HAS_PASSWORD' };
  const address = cleanEmail(email ?? u.email);
  if (!EMAIL_SHAPE.test(address)) return { ok: false, error: 'BAD_EMAIL' };
  /**
   * An invitation sets the password and counts its address as proved, so it
   * is as good as the account. Once the owner has proved an address, the link
   * only ever goes there: otherwise an admin (or anyone holding an admin's
   * session) could unlock a reset, point the link at an inbox of their own and
   * walk in. A different address is the owner's to prove, from their own page
   * or through a claim that somebody approves.
   */
  if (provedAddressBlocks(u, address)) return { ok: false, error: 'EMAIL_MUST_MATCH_VERIFIED' };
  const [taken] = await sql`
    SELECT 1 AS x FROM users WHERE lower(email) = ${address}
      AND email_verified_at IS NOT NULL AND username <> ${username}`;
  if (taken) return { ok: false, error: 'EMAIL_TAKEN' };
  if (!mailConfigured()) return { ok: false, error: 'MAIL_NOT_CONFIGURED' };

  const token = randomBytes(24).toString('base64url');
  await sql`
    UPDATE users SET email = ${address},
                     email_verified_at = CASE WHEN lower(coalesce(email, '')) = ${address} THEN email_verified_at ELSE NULL END,
                     setup_code_hash = ${tokenDigest(token)},
                     setup_code_expires = now() + (${INVITE_DAYS} || ' days')::interval,
                     updated_at = now()
    WHERE username = ${username}`;
  const base = siteUrl() || 'https://task.chulafair.com';
  const link = `${base}/#/invite/${token}`;
  const name = u.nickname || u.display_name || u.username;
  const sent = await sendMail({
    to: address,
    subject: 'คำเชิญเข้าใช้ CUFTM / Your CUFTM invitation',
    text: `สวัสดี ${name}\n\n${by ? `${by} ` : ''}เพิ่มคุณเข้าระบบติดตามงานจุฬาฯแฟร์ (CUFTM) แล้ว\n` +
          `ชื่อผู้ใช้ของคุณ: ${u.username}\n\nเปิดลิงก์นี้เพื่อตั้งรหัสผ่าน (ใช้ได้ ${INVITE_DAYS} วัน ครั้งเดียว):\n${link}\n\n` +
          `ถ้าคุณไม่รู้จักระบบนี้ ไม่ต้องทำอะไร\n\n` +
          `You have been added to CUFTM. Username: ${u.username}\nSet your password here (works once, for ${INVITE_DAYS} days):\n${link}\n`,
  });
  if (!sent.ok) return { ok: false, error: sent.error || 'MAIL_FAILED' };
  return { ok: true, email: address };
}

async function userByInvite(sql, token) {
  const t = String(token ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(t)) return null;
  const [u] = await sql`
    SELECT * FROM users
    WHERE setup_code_hash = ${tokenDigest(t)} AND setup_code_expires > now()
      AND active = true AND suspended = false`;
  return u && needsPassword(u) ? u : null;
}

export async function inviteInfo(sql, token) {
  const u = await userByInvite(sql, token);
  if (!u) return { status: 404, error: 'INVITE_EXPIRED' };
  return { status: 200, username: u.username, displayName: u.display_name || u.sheet_name || u.username };
}

export async function acceptInvite(sql, token, password) {
  const problem = passwordProblem(password);
  if (problem) return { status: 400, error: problem };
  const u = await userByInvite(sql, token);
  if (!u) return { status: 404, error: 'INVITE_EXPIRED' };
  const { hash, salt } = await hashPassword(String(password));
  await sql`
    UPDATE users SET password_hash = ${hash}, password_salt = ${salt},
                     reset_allowed = false, reset_allowed_by = NULL,
                     email_verified_at = coalesce(email_verified_at, now()),
                     setup_code_hash = NULL, setup_code_expires = NULL, updated_at = now()
    WHERE username = ${u.username}`;
  await sql`DELETE FROM sessions WHERE username = ${u.username}`;
  await sql`UPDATE registrations SET status = 'rejected', reason = 'invite accepted', decided_at = now(),
              password_hash = '', password_salt = ''
            WHERE claim_of = ${u.username} AND status IN ('unverified', 'pending')`;
  const token2 = newToken();
  await sql`INSERT INTO sessions (token, username, expires_at) VALUES (${token2}, ${u.username}, ${sessionExpiry()})`;
  return { status: 200, ok: true, username: u.username, session: token2 };
}

/** Step one of a claim: everything but the approval. Mails a code. */
export async function startClaim(sql, user, body) {
  const email = cleanEmail(body.email);
  if (!EMAIL_SHAPE.test(email)) return { status: 400, error: email ? 'BAD_EMAIL' : 'ACCOUNT_EMAIL_REQUIRED' };
  /**
   * Approving a claim sets the password and makes its address the proved one,
   * so on an account whose owner already proved an address it must be that
   * address — the same rule as an invitation (see sendInvite). Otherwise an
   * unlocked reset plus a claim from a second inbox would hand the account to
   * whoever approves it.
   */
  if (provedAddressBlocks(user, email)) return { status: 400, error: 'EMAIL_MUST_MATCH_VERIFIED' };
  const [mailClash] = await sql`
    SELECT 1 AS x FROM users WHERE lower(email) = ${email}
      AND email_verified_at IS NOT NULL AND username <> ${user.username}`;
  if (mailClash) return { status: 409, error: 'EMAIL_TAKEN' };
  if (!mailConfigured()) return { status: 503, error: 'MAIL_NOT_CONFIGURED' };

  // One open claim per account: a new attempt replaces an unfinished one.
  await sql`DELETE FROM registrations WHERE claim_of = ${user.username} AND status = 'unverified'`;
  const [{ open }] = await sql`SELECT count(*)::int AS open FROM registrations WHERE status IN ('unverified', 'pending')`;
  if (open >= MAX_OPEN_REGISTRATIONS) return { status: 429, error: 'REGISTRATION_BUSY' };

  /**
   * Who is asked. Never the account itself, never anybody whose own address
   * is the one being proved (they would be approving themselves), and for an
   * editor's, co-admin's or admin's account nobody from the ฝ่าย at all: a
   * head or secretary must not be able to hand themselves an account at or
   * above their own level. Admins (and, where they may decide, co-admins) are
   * told regardless (see verifyRegistration); cannotDecide is what actually
   * enforces this when somebody decides.
   */
  const sameAddress = new Set((await sql`
    SELECT username FROM users WHERE lower(email) = ${email}`).map((r) => r.username));
  const approvers = user.department && claimDeciders(user.access) === 'department'
    ? (await approversFor(sql, user.department)).map((r) => r.username)
      .filter((n) => n !== user.username && !sameAddress.has(n))
    : [];
  const { hash, salt } = await hashPassword(String(body.password));
  const id = newId('reg');
  const sent = await issueCode(sql, { purpose: 'register', subject: id, email });
  if (!sent.ok) {
    return { status: sent.error === 'MAIL_NOT_CONFIGURED' ? 503 : 429, error: sent.error, wait: sent.wait };
  }
  await sql`
    INSERT INTO registrations (id, username, nickname, full_name, position, department, unit,
                               email, password_hash, password_salt, approvers, status, claim_of)
    VALUES (${id}, ${user.username}, ${user.nickname || user.display_name || ''}, ${user.full_name || user.display_name || ''},
            ${user.position || ''}, ${user.department}, ${user.unit}, ${email}, ${hash}, ${salt},
            ${approvers}, 'unverified', ${user.username})`;
  return { status: 201, ok: true, id, claim: true };
}

const RANKED = [ACCESS.ADMIN, ACCESS.COADMIN];

/**
 * Why `me` may not decide this request, or null if they may. `claimed` is the
 * account a claim is for (null for a new sign-up).
 *
 * - Nobody decides their own request: not the account being claimed, and not
 *   anybody whose own address is the one the applicant proved.
 * - A claim on an admin or co-admin account is for an admin alone. The ฝ่าย's
 *   head or secretary is asked about their own members, and an approval here
 *   sets the password of whatever account it names, so letting them decide
 *   would let an editor give themselves an admin account.
 * - A claim on an editor's account (a head, a secretary) is for an admin or
 *   co-admin: the ฝ่าย's other head or secretary is their peer, and could
 *   otherwise hand themselves a colleague's account.
 * - Admins and co-admins otherwise decide exactly what cannotActOn lets them
 *   manage.
 */
export function cannotDecide(me, reg, claimed) {
  const mine = cleanEmail(me.email);
  if (mine && cleanEmail(reg.email) === mine) return 'OWN_REQUEST';
  if (!reg.claim_of) return null;
  if (String(reg.claim_of).toLowerCase() === String(me.username).toLowerCase()) return 'OWN_REQUEST';
  if (!claimed) return null;
  if (RANKED.includes(claimed.access) && me.access !== ACCESS.ADMIN) return 'CLAIM_NEEDS_ADMIN';
  if (RANKED.includes(me.access)) return cannotActOn(me, claimed);
  if (APPROVER_ACCESS.includes(claimed.access)) return 'CLAIM_NEEDS_MANAGER';
  return null;
}

/** Whose say a claim on this account needs: only admins, admins and co-admins, or the ฝ่าย too. */
const claimDeciders = (access) => (RANKED.includes(access) ? 'admin'
  : APPROVER_ACCESS.includes(access) ? 'managers' : 'department');

async function approveClaim(sql, reg, { by }) {
  const [u] = await sql`SELECT * FROM users WHERE username = ${reg.claim_of}`;
  if (!u) return { error: 'NO_SUCH_REGISTRATION' };
  // Checked again here: the owner may have proved an address since the claim began.
  if (provedAddressBlocks(u, reg.email)) return { error: 'EMAIL_MUST_MATCH_VERIFIED' };
  if (!needsPassword(u)) {
    await sql`UPDATE registrations SET status = 'rejected', reason = 'already has a password',
                decided_by = ${by}, decided_at = now(), password_hash = '', password_salt = '' WHERE id = ${reg.id}`;
    return { error: 'HAS_PASSWORD' };
  }
  await sql`
    UPDATE users SET password_hash = ${reg.password_hash}, password_salt = ${reg.password_salt},
                     email = ${reg.email}, email_verified_at = now(),
                     reset_allowed = false, reset_allowed_by = NULL,
                     setup_code_hash = NULL, setup_code_expires = NULL, updated_at = now()
    WHERE username = ${u.username}`;
  await sql`DELETE FROM sessions WHERE username = ${u.username}`;
  await sql`UPDATE registrations SET status = 'approved', decided_by = ${by}, decided_at = now(),
            password_hash = '', password_salt = '' WHERE id = ${reg.id}`;
  await sql`UPDATE notifications SET read_at = now() WHERE id LIKE ${'n\\_' + reg.id + '\\_%'}`;
  await sendMail({
    to: reg.email,
    subject: 'บัญชี CUFTM ของคุณพร้อมใช้แล้ว / Your CUFTM account is ready',
    text: `บัญชี ${u.username} ได้รับอนุมัติแล้ว เข้าสู่ระบบด้วยรหัสผ่านที่คุณตั้งไว้ได้ที่ task.chulafair.com\n\n` +
          `Your account ${u.username} is approved. Sign in with the password you chose at task.chulafair.com\n`,
  });
  return { ok: true, username: u.username };
}
