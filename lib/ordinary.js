/**
 * การประชุมสามัญ — the regular committee meeting, whose agenda is proposed by
 * the people attending it and approved by the Pres Team.
 *
 * The cycle, in Bangkok time, counted back from the meeting:
 *
 *   proposals close   the last Tuesday before the meeting, 23:59
 *   review closes     the Wednesday after that, 23:59
 *
 * A proposal by somebody attending goes in as `pending`, and the member of
 * the Pres Team who looks after the proposer's ฝ่าย is told. They approve it
 * (it joins the agenda everybody sees) or turn it down with a reason; either
 * way the proposer is told. Whatever is still undecided when review closes
 * is marked `expired` by the hourly run, and the proposer is told that too —
 * silence is not an answer anybody can plan around.
 *
 * Who looks after which ฝ่าย is a table (pres_oversight), set on the
 * สมาชิกและฝ่าย page. It is seeded once with the committee's arrangement;
 * after that it is whatever the admins make it. A proposal from a ฝ่าย that
 * nobody looks after goes to the admins.
 */
import { DEPARTMENTS } from './departments.js';

export const MEETING_KINDS = ['normal', 'ordinary'];
export const REVIEW_STATES = ['approved', 'pending', 'rejected', 'expired'];

// ---------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------

const dayOfWeek = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay(); // 0 = Sunday
const shift = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** The last Tuesday strictly before the meeting, and the Wednesday after it. */
export function ordinaryDeadlines(meetsOn) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(meetsOn || ''))) return null;
  const back = ((dayOfWeek(meetsOn) - 2 + 7) % 7) || 7;
  const proposeBy = shift(meetsOn, -back);
  const reviewBy = shift(proposeBy, 1);
  return {
    proposeBy,
    reviewBy,
    // The end of each day, as instants: 23:59:59 in Bangkok.
    proposeUntil: new Date(`${proposeBy}T23:59:59+07:00`).toISOString(),
    reviewUntil: new Date(`${reviewBy}T23:59:59+07:00`).toISOString(),
  };
}

export const proposalsOpen = (meetsOn, now = new Date()) => {
  const d = ordinaryDeadlines(meetsOn);
  return Boolean(d) && now.getTime() <= new Date(d.proposeUntil).getTime();
};
export const reviewOpen = (meetsOn, now = new Date()) => {
  const d = ordinaryDeadlines(meetsOn);
  return Boolean(d) && now.getTime() <= new Date(d.reviewUntil).getTime();
};

// ---------------------------------------------------------------------------
// Who looks after which ฝ่าย
// ---------------------------------------------------------------------------

/**
 * The committee's arrangement as it was given, by person and by ฝ่าย. A person
 * is found by username first and nickname second; a ฝ่าย by key, or by a
 * pattern on its key and names for the ones an admin added (Merch, ISD).
 */
const SEED = [
  { usernames: ['Jade_Pres'], nicknames: ['เจตน์'], depts: ['finance', 'sponsor', /merch(?!ant)/i, /\bisd\b/i, 'secretariat', 'content'] },
  { usernames: ['Gorn_VP'], nicknames: ['กร'], depts: ['content'] },
  { usernames: ['Totti_HeadOp'], nicknames: ['ต๊อดติ'], depts: ['oper1', 'oper2', 'oper3'] },
  { usernames: ['Kaew_VP'], nicknames: ['แก้ว'], depts: ['marketing', 'legal', 'hr', 'merchant', 'pr'] },
];

function matchDepts(want) {
  if (typeof want === 'string') return DEPARTMENTS.some((d) => d.key === want) ? [want] : [];
  return DEPARTMENTS.filter((d) => [d.key, d.en, d.th].some((x) => x && want.test(String(x)))).map((d) => d.key);
}

async function seedOnce(sql) {
  const [done] = await sql`SELECT 1 FROM meta WHERE key = 'pres_oversight_seeded'`;
  if (done) return;
  const users = await sql`SELECT username, nickname FROM users WHERE active = true`;
  for (const row of SEED) {
    const u = users.find((x) => row.usernames.includes(x.username))
      || users.find((x) => row.nicknames.includes(String(x.nickname || '').trim()));
    if (!u) continue;
    const keys = [...new Set(row.depts.flatMap(matchDepts))];
    for (const k of keys) {
      await sql`INSERT INTO pres_oversight (username, department) VALUES (${u.username}, ${k}) ON CONFLICT DO NOTHING`;
    }
  }
  await sql`INSERT INTO meta (key, value) VALUES ('pres_oversight_seeded', ${new Date().toISOString()})
            ON CONFLICT (key) DO NOTHING`;
}

/** [{ username, department }], seeded the first time anybody asks. */
export async function oversight(sql) {
  await seedOnce(sql);
  return sql`SELECT username, department FROM pres_oversight ORDER BY department, username`;
}

/** Replaces the whole arrangement with what the admin page sent. */
export async function setOversight(sql, pairs) {
  const known = new Set(DEPARTMENTS.map((d) => d.key));
  const users = new Set((await sql`SELECT username FROM users WHERE active = true`).map((r) => r.username));
  const clean = [];
  for (const p of Array.isArray(pairs) ? pairs : []) {
    const u = String(p?.username || '').trim();
    const d = String(p?.department || '').trim();
    if (!users.has(u)) return { error: 'NO_SUCH_USER', username: u };
    if (!known.has(d)) return { error: 'BAD_DEPARTMENT', department: d };
    if (!clean.some((x) => x.username === u && x.department === d)) clean.push({ username: u, department: d });
  }
  await seedOnce(sql); // so a later first read cannot put the defaults back
  await sql`DELETE FROM pres_oversight`;
  for (const p of clean) {
    await sql`INSERT INTO pres_oversight (username, department) VALUES (${p.username}, ${p.department})`;
  }
  return { ok: true, pairs: clean };
}

/**
 * Who reviews a proposal from this ฝ่าย: whoever looks after it, else the
 * admins. Never the proposer themselves, unless there is nobody else at all.
 */
export async function reviewersFor(sql, department, proposer) {
  const map = await oversight(sql);
  const admins = (await sql`SELECT username FROM users WHERE access = 'admin' AND active = true AND suspended = false`)
    .map((r) => r.username);
  return reviewersFrom(map, admins, department, proposer);
}

/** The same answer from a map already in hand, for a listing of many items. */
export function reviewersFrom(map, admins, department, proposer) {
  let who = (map || []).filter((p) => p.department === department).map((p) => p.username);
  if (!who.length) who = [...(admins || [])];
  const others = who.filter((u) => u !== proposer);
  return others.length ? others : who;
}

/**
 * May this person decide this proposal? The reviewers of its ฝ่าย while
 * review is open; admins and co-admins at any time.
 */
export function mayReview(user, item, reviewers, meetsOn, now = new Date()) {
  if (!user || !item) return false;
  if (user.access === 'admin' || user.access === 'coadmin') return true;
  if (!reviewers.includes(user.username)) return false;
  if (item.proposed_by === user.username || item.proposedBy === user.username) return false;
  return reviewOpen(meetsOn, now);
}
