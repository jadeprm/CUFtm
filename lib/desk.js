import { randomBytes } from 'node:crypto';
import { json, requestUrl } from './db.js';
import { toWebRequest, sendWebResponse } from './http.js';
import {
  ASSISTANT_SCOPES, actsForOrSelf, canAssistPrincipal, scopeForPrincipal,
  assistingPrincipals, principalsOf, notifyAssistantsOf, assistantsOf,
} from './assistants.js';
import { DEPARTMENTS, departmentByKey, expandAccess, isDepartment } from './departments.js';
import { safeUrl } from './scope.js';
import { ROLE_TH } from './approval.js';
import { sortRecipients } from './notifyprefs.js';
import { sendToMany } from './push.js';

/**
 * Executive Desk Cockpit (#/desk), Decision Briefs (B0001), & Weekly Chair Summary.
 *
 * Rides on /api/notifications?do=desk-* because Vercel Hobby allows twelve
 * serverless functions and all twelve are spoken for.
 */

const TZ = 'Asia/Bangkok';
const URGENCIES = ['low', 'normal', 'high', 'urgent'];
const URGENCY_LABEL_TH = {
  low: 'ต่ำ',
  normal: 'ปกติ',
  high: 'สูง',
  urgent: 'ด่วนที่สุด',
};
const BRIEF_STATUSES = ['triage', 'ready', 'routed_back', 'decided'];
const EXEC_ROLE_RE = /(?:exec|director|deputy|head|president|chair|ประธาน|รองประธาน|ผู้ช่วยประธาน|หัวหน้าฝ่าย)/i;
const SECRETARY_ROLE_RE = /(?:เลขา|secretary|assistant\s+to|executive\s+assistant)/i;

const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const cleanLines = (v, max = 2000) =>
  String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, max);
const cleanDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '').trim()) ? String(v).trim() : null);
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;

const displayNameOf = (u) => u?.display_name || u?.displayName || u?.sheet_name || u?.nickname || u?.username || '';

function asArray(value) {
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

function todayInBangkok(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);
}

function toIsoDate(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return [
    value.getFullYear(),
    String(value.getMonth() + 1).padStart(2, '0'),
    String(value.getDate()).padStart(2, '0'),
  ].join('-');
}

function fromStamp(ts) {
  if (!ts) return { on: null, at: null };
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return { on: null, at: null };
  const t = new Date(d.getTime() + 7 * 3600000).toISOString();
  return { on: t.slice(0, 10), at: t.slice(11, 16) };
}

const toStamp = (on, at) => `${on}T${at}:00+07:00`;

function allTrueScopes() {
  return Object.fromEntries(ASSISTANT_SCOPES.map((k) => [k, true]));
}

function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  let idx = 1;
  for (const item of raw.slice(0, 15)) {
    if (typeof item === 'string') {
      const label = clean(item, 300);
      if (!label) continue;
      out.push({ id: `opt_${idx++}`, label, pros: '', cons: '' });
    } else if (item && typeof item === 'object') {
      const label = clean(item.label ?? item.title ?? item.text ?? item.name, 300);
      if (!label) continue;
      const id = clean(item.id, 40) || `opt_${idx}`;
      idx += 1;
      out.push({
        id,
        label,
        pros: clean(item.pros, 600),
        cons: clean(item.cons, 600),
      });
    }
  }
  return out;
}

function normalizeLinks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 15)) {
    const rawUrl = typeof item === 'string' ? item : item?.url;
    const url = safeUrl(rawUrl);
    if (!url) continue;
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { host = ''; }
    const label = typeof item === 'string' ? host : (clean(item?.label ?? item?.title, 120) || host);
    out.push({ url, label });
  }
  return out;
}

async function namesForUsernames(sql, usernames = []) {
  const list = [...new Set(usernames.filter(Boolean))];
  const map = new Map();
  if (!list.length) return map;
  const rows = await sql`
    SELECT username, display_name, sheet_name, nickname
    FROM users
    WHERE username = ANY(${list}::text[])`;
  for (const r of rows) {
    map.set(r.username, displayNameOf(r));
  }
  return map;
}

function formatBrief(row, nameMap = new Map()) {
  return {
    id: row.id,
    code: row.code || null,
    principal: row.principal,
    principalName: nameMap.get(row.principal) || row.principal,
    submittedBy: row.submitted_by,
    submittedByName: nameMap.get(row.submitted_by) || row.submitted_by,
    dept: row.dept || '',
    title: row.title,
    summary: row.summary || '',
    background: row.background || '',
    options: asArray(row.options),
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
    links: asArray(row.links),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function sendDeskNotification(sql, recipients, {
  actor = '',
  title,
  body,
  level = 'normal',
  category = 'desk',
  scope = null,
  itemId = null,
  taskId = null,
  kind = 'desk',
  tag = 'desk',
  url = '/#/desk',
  allowSelf = false,
} = {}) {
  const list = [...new Set((recipients || []).filter((u) => u && (allowSelf || u !== actor)))];
  if (!list.length) return { notified: 0, pushed: 0 };

  const { loud, quiet } = await sortRecipients(sql, list, { category, scope, id: itemId });
  const targets = loud.concat(quiet);
  if (!targets.length) return { notified: 0, pushed: 0 };

  const idFor = {};
  for (const u of targets) idFor[u] = newId('n');

  const safeTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const safeBody = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const safeLevel = level === 'urgent' ? 'urgent' : 'normal';

  await sql`
    INSERT INTO notifications (id, username, task_id, kind, title, body, level)
    SELECT i, u, ${taskId}, ${kind}, ${safeTitle}, ${safeBody}, ${safeLevel}
    FROM unnest(${targets.map((u) => idFor[u])}::text[], ${targets}::text[]) AS t(i, u)`;

  let pushed = 0;
  if (loud.length) {
    try {
      const res = await sendToMany(sql, loud, (username) => ({
        id: idFor[username],
        ...(taskId ? { taskId } : {}),
        title: safeTitle,
        body: safeBody,
        level: safeLevel,
        tag,
        url,
      }));
      pushed = res?.sent || 0;
    } catch (err) {
      console.error('[desk] push failed:', String(err?.message || err).slice(0, 200));
    }
  }
  return { notified: targets.length, pushed };
}

function hasPrincipalRole(user) {
  if (!user) return false;
  if (user.access === 'admin' || user.access === 'coadmin') return true;
  if (Boolean(user.is_head || user.isHead)) return true;
  const pos = String(user.position || '');
  if (SECRETARY_ROLE_RE.test(pos)) return false;
  return EXEC_ROLE_RE.test(pos);
}

async function computeTargets(sql, user) {
  const assisted = await principalsOf(sql, user.username);
  const [selfFlags] = await sql`
    SELECT
      EXISTS (SELECT 1 FROM user_assistants WHERE principal = ${user.username} AND active = TRUE) AS has_assistants,
      EXISTS (SELECT 1 FROM decision_briefs WHERE principal = ${user.username} AND status <> 'decided') AS has_briefs,
      EXISTS (SELECT 1 FROM booking_requests WHERE host = ${user.username} AND status = 'pending') AS has_bookings,
      EXISTS (
        SELECT 1 FROM (
          SELECT DISTINCT ON (s.doc_id) s.username
          FROM doc_steps s
          JOIN documents d ON d.id = s.doc_id
          WHERE s.state IN ('waiting', 'active')
            AND d.stage NOT IN ('rejected', 'sent', 'done')
          ORDER BY s.doc_id, s.position ASC
        ) cs
        WHERE cs.username = ${user.username}
      ) AS has_docs`;

  const selfEligible = hasPrincipalRole(user)
    || Boolean(selfFlags?.has_assistants || selfFlags?.has_briefs || selfFlags?.has_bookings || selfFlags?.has_docs);

  const targets = [];
  if (selfEligible) {
    targets.push({
      username: user.username,
      name: displayNameOf(user),
      role: user.position || '',
      dept: user.department || null,
      department: user.department || null,
      officeApproval: Boolean(user.office_approval ?? user.officeApproval),
      isSelf: true,
      scopes: allTrueScopes(),
      roleLabel: user.position || '',
    });
  }
  for (const p of assisted) {
    if (p.principal === user.username) continue;
    targets.push({
      username: p.principal,
      name: p.name,
      role: p.role || '',
      dept: p.dept || null,
      department: p.department || null,
      officeApproval: Boolean(p.officeApproval),
      isSelf: false,
      scopes: p.scopes,
      roleLabel: p.roleLabel || '',
    });
  }
  return targets;
}

async function resolveDefaultPrincipal(sql, user, url, body = {}) {
  const explicit = clean(
    url.searchParams.get('for') || url.searchParams.get('principal') || body.for || body.principal,
    64,
  );
  if (explicit) return explicit;
  const targets = await computeTargets(sql, user);
  if (targets.length) return targets[0].username;
  const firstAssisted = assistingPrincipals(user)[0];
  return firstAssisted || user.username;
}

async function loadPrincipalDepts(sql, pRow) {
  const rows = await sql`SELECT department FROM user_departments WHERE username = ${pRow.username}`;
  const raw = rows.map((r) => r.department);
  if (pRow.department) raw.push(pRow.department);
  return expandAccess(raw);
}

async function queryPendingDocs(sql, principal) {
  return sql`
    WITH current_step AS (
      SELECT DISTINCT ON (s.doc_id)
             s.doc_id, s.id AS step_id, s.position, s.role, s.username, s.state
      FROM doc_steps s
      JOIN documents d ON d.id = s.doc_id
      WHERE s.state IN ('waiting', 'active')
        AND d.stage NOT IN ('rejected', 'sent', 'done')
      ORDER BY s.doc_id, s.position ASC
    )
    SELECT d.id, d.doc_code, d.doc_number, d.title, d.stage, d.priority, d.department,
           d.created_by, d.on_behalf_of, d.prechecked_by, d.prechecked_at, d.precheck_note,
           d.updated_at, d.created_at,
           cs.role AS step_role, cs.state AS step_state, cs.position AS step_position
    FROM current_step cs
    JOIN documents d ON d.id = cs.doc_id
    WHERE cs.username = ${principal}
    ORDER BY d.updated_at DESC, d.created_at DESC`;
}

function formatPendingDoc(r) {
  return {
    id: r.id,
    code: r.doc_code || r.doc_number || null,
    title: r.title,
    stage: r.stage,
    priority: r.priority || 'medium',
    department: r.department || null,
    uploader: r.created_by,
    createdBy: r.created_by,
    onBehalfOf: r.on_behalf_of || '',
    precheckedBy: r.prechecked_by || '',
    precheckedAt: r.prechecked_at || null,
    precheckNote: r.precheck_note || '',
    stepLabel: ROLE_TH[r.step_role] || r.step_role || '',
    stepRole: r.step_role || '',
    updatedAt: r.updated_at,
  };
}

async function queryTasksForPrincipal(sql, principal, pDepts, wantViewAll) {
  let rows;
  if (wantViewAll) {
    rows = await sql`
      SELECT t.id, t.code, t.title, t.status, t.priority, t.department,
             t.due_date, t.due_time, t.created_by, t.on_behalf_of, t.done_at, t.updated_at
      FROM tasks t`;
  } else if (pDepts.length) {
    rows = await sql`
      SELECT DISTINCT t.id, t.code, t.title, t.status, t.priority, t.department,
             t.due_date, t.due_time, t.created_by, t.on_behalf_of, t.done_at, t.updated_at
      FROM tasks t
      WHERE t.created_by = ${principal}
         OR t.on_behalf_of = ${principal}
         OR t.department = ANY(${pDepts}::text[])
         OR EXISTS (SELECT 1 FROM task_people tp WHERE tp.task_id = t.id AND tp.username = ${principal})
         OR EXISTS (SELECT 1 FROM task_viewers tv WHERE tv.task_id = t.id AND tv.username = ${principal})
         OR EXISTS (SELECT 1 FROM task_departments td WHERE td.task_id = t.id AND td.department = ANY(${pDepts}::text[]))`;
  } else {
    rows = await sql`
      SELECT DISTINCT t.id, t.code, t.title, t.status, t.priority, t.department,
             t.due_date, t.due_time, t.created_by, t.on_behalf_of, t.done_at, t.updated_at
      FROM tasks t
      WHERE t.created_by = ${principal}
         OR t.on_behalf_of = ${principal}
         OR EXISTS (SELECT 1 FROM task_people tp WHERE tp.task_id = t.id AND tp.username = ${principal})
         OR EXISTS (SELECT 1 FROM task_viewers tv WHERE tv.task_id = t.id AND tv.username = ${principal})`;
  }

  const ids = rows.map((r) => r.id);
  const assigneesByTask = new Map();
  if (ids.length) {
    const tpRows = await sql`
      SELECT task_id, username FROM task_people
      WHERE task_id = ANY(${ids}::text[])
      ORDER BY username`;
    for (const r of tpRows) {
      if (!assigneesByTask.has(r.task_id)) assigneesByTask.set(r.task_id, []);
      assigneesByTask.get(r.task_id).push(r.username);
    }
  }

  return rows.map((r) => ({
    ...r,
    assignees: assigneesByTask.get(r.id) || [],
  }));
}

function formatDeskTask(t, today) {
  const due = toIsoDate(t.due_date);
  return {
    id: t.id,
    code: t.code || null,
    title: t.title,
    status: t.status,
    priority: t.priority || 'medium',
    department: t.department || null,
    dueDate: due,
    dueTime: t.due_time || null,
    createdBy: t.created_by,
    onBehalfOf: t.on_behalf_of || '',
    assignees: t.assignees || [],
    daysOverdue: t.status !== 'done' && due && due < today ? daysBetween(due, today) : 0,
    daysLeft: t.status !== 'done' && due && due >= today ? daysBetween(today, due) : null,
  };
}

function meetingEndMs(row) {
  const on = toIsoDate(row.meets_on);
  if (!on) return null;
  if (row.ends_at && /^\d{2}:\d{2}$/.test(String(row.ends_at))) {
    return Date.parse(`${on}T${row.ends_at}:00+07:00`);
  }
  if (row.meets_at && /^\d{2}:\d{2}$/.test(String(row.meets_at))) {
    return Date.parse(`${on}T${row.meets_at}:00+07:00`) + 3600 * 1000;
  }
  return Date.parse(`${on}T23:59:59+07:00`);
}

function formatMeetingRow(m) {
  return {
    id: m.id,
    code: m.code || null,
    title: m.title,
    meetsOn: toIsoDate(m.meets_on),
    meetsAt: m.meets_at || null,
    endsAt: m.ends_at || null,
    place: m.place || '',
    joinUrl: m.join_url || '',
    department: m.department || null,
    status: m.status,
    createdBy: m.created_by,
    onBehalfOf: m.on_behalf_of || '',
    hasPrepNote: Boolean(m.prep_note),
    hasSummaryNote: Boolean(m.summary_note),
    summarySentAt: m.summary_sent_at || null,
  };
}

// ---------------------------------------------------------------------------
// Endpoint handlers
// ---------------------------------------------------------------------------

async function getTargets(sql, user) {
  const targets = await computeTargets(sql, user);
  const principalRows = await sql`
    SELECT u.username, u.display_name, u.sheet_name, u.nickname, u.position,
           u.access, u.department, u.is_head
    FROM users u
    WHERE u.active = TRUE AND u.suspended = FALSE
      AND (
        u.access IN ('admin', 'coadmin')
        OR u.is_head = TRUE
        OR (
          u.position ~* '(exec|director|deputy|head|president|chair|ประธาน|รองประธาน|หัวหน้าฝ่าย)'
          AND u.position !~* '(เลขา|secretary|assistant\s+to|executive\s+assistant)'
        )
        OR EXISTS (SELECT 1 FROM user_assistants ua WHERE ua.principal = u.username AND ua.active = TRUE)
      )
    ORDER BY
      CASE u.access WHEN 'admin' THEN 0 WHEN 'coadmin' THEN 1 ELSE 2 END,
      u.is_head DESC,
      u.display_name ASC,
      u.username ASC`;

  const principals = principalRows.map((r) => ({
    username: r.username,
    name: displayNameOf(r),
    role: r.position || '',
    dept: r.department || null,
    department: r.department || null,
    isHead: Boolean(r.is_head),
  }));

  return json({
    ok: true,
    targets,
    canSubmitBrief: true,
    principals,
  });
}

async function getOverview(sql, user, url) {
  const principal = await resolveDefaultPrincipal(sql, user, url);
  const isSelf = user.username === principal;
  if (!isSelf && !canAssistPrincipal(user, principal, null)) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }

  const [pRow] = await sql`
    SELECT username, display_name, sheet_name, nickname, position, access,
           department, is_head, all_departments, office_approval, active, suspended
    FROM users
    WHERE username = ${principal} AND active = TRUE AND suspended = FALSE`;
  if (!pRow) return json({ error: 'USER_NOT_FOUND' }, 404);

  const scopes = isSelf ? allTrueScopes() : scopeForPrincipal(user, principal);
  const [gLink] = await sql`SELECT 1 AS linked FROM google_links WHERE username = ${principal}`;
  const today = todayInBangkok();
  const plus2 = addDays(today, 2);
  const plus7 = addDays(today, 7);
  const plus14 = addDays(today, 14);
  const minus4 = addDays(today, -4);
  const wantViewAll = url.searchParams.get('viewAll') === '1' && (isSelf || Boolean(scopes?.viewAll));

  let bookingRequests = [];
  let todayAppointments = [];
  if (scopes.schedule) {
    const brRows = await sql`
      SELECT id, host, requester, guest_name, guest_email, guest_note,
             "on", at, to_time, title, place, status, created_at
      FROM booking_requests
      WHERE host = ${principal} AND status = 'pending'
      ORDER BY "on" ASC, at ASC, created_at ASC`;

    const apptRows = await sql`
      SELECT id, owner, kind, title, note, place, starts_at, ends_at,
             with_user, booking_id, created_by, guest_name, guest_email
      FROM appointments
      WHERE owner = ${principal}
        AND ends_at >= ${toStamp(today, '00:00')}::timestamptz
        AND starts_at <= GREATEST(now() + interval '48 hours', ${toStamp(plus2, '00:00')}::timestamptz)
      ORDER BY starts_at ASC`;

    const reqNames = await namesForUsernames(sql, [
      ...brRows.map((r) => r.requester),
      ...apptRows.map((r) => r.with_user),
    ]);

    bookingRequests = brRows.map((r) => ({
      id: r.id,
      host: r.host,
      requester: r.requester || '',
      requesterName: r.requester ? (reqNames.get(r.requester) || r.requester) : (r.guest_name || ''),
      guestName: r.guest_name || '',
      guestEmail: r.guest_email || '',
      guestNote: r.guest_note || '',
      on: r.on,
      at: r.at,
      toTime: r.to_time,
      to: r.to_time,
      title: r.title,
      place: r.place || '',
      status: r.status,
      createdAt: r.created_at,
    }));

    todayAppointments = apptRows.map((r) => {
      const s = fromStamp(r.starts_at);
      const e = fromStamp(r.ends_at);
      return {
        id: r.id,
        kind: r.kind,
        on: s.on,
        at: s.at,
        toTime: e.at,
        to: e.at,
        toOn: e.on,
        title: r.title,
        note: r.note || '',
        place: r.place || '',
        host: r.owner,
        requester: r.with_user || r.guest_name || '',
        requesterName: r.with_user ? (reqNames.get(r.with_user) || r.with_user) : (r.guest_name || ''),
        with: r.with_user || null,
        guestName: r.guest_name || '',
        bookingId: r.booking_id || null,
      };
    });
  }

  let pendingDocs = [];
  if (scopes.documents) {
    const docRows = await queryPendingDocs(sql, principal);
    pendingDocs = docRows.map(formatPendingDoc);
  }

  let briefs = [];
  if (scopes.briefs) {
    const briefRows = await sql`
      SELECT * FROM decision_briefs
      WHERE principal = ${principal}
        AND status <> 'decided'
      ORDER BY
        CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        NULLIF(due, '') ASC NULLS LAST,
        created_at DESC`;
    const nameMap = await namesForUsernames(sql, [
      principal,
      ...briefRows.map((b) => b.submitted_by),
    ]);
    briefs = briefRows.map((b) => formatBrief(b, nameMap));
  }

  const canViewTasks = Boolean(scopes.tasks || scopes.viewAll);
  let overdueTasks = [];
  let dueSoonTasks = [];
  let taskCounts = null;
  if (canViewTasks) {
    const pDepts = wantViewAll ? [] : await loadPrincipalDepts(sql, pRow);
    const taskRows = await queryTasksForPrincipal(sql, principal, pDepts, wantViewAll);
    const prioRank = { highest: 0, high: 1, medium: 2, low: 3 };
    const byDuePrio = (a, b) => {
      const da = a.dueDate || '9999-99-99';
      const db = b.dueDate || '9999-99-99';
      if (da !== db) return da < db ? -1 : 1;
      return (prioRank[a.priority] ?? 2) - (prioRank[b.priority] ?? 2);
    };
    const shaped = taskRows.map((t) => formatDeskTask(t, today));
    overdueTasks = shaped.filter((t) => t.status !== 'done' && t.dueDate && t.dueDate < today).sort(byDuePrio);
    dueSoonTasks = shaped.filter((t) => t.status !== 'done' && t.dueDate && t.dueDate >= today && t.dueDate <= plus7).sort(byDuePrio);
    taskCounts = {
      total: shaped.length,
      open: shaped.filter((t) => t.status !== 'done').length,
      done: shaped.filter((t) => t.status === 'done').length,
      overdue: overdueTasks.length,
      dueSoon: dueSoonTasks.length,
      todo: shaped.filter((t) => t.status === 'todo').length,
      doing: shaped.filter((t) => t.status === 'doing').length,
      review: shaped.filter((t) => t.status === 'review').length,
      feedback: shaped.filter((t) => t.status === 'feedback').length,
    };
  }

  let upcomingMeetings = [];
  let meetingsNeedingSummary = [];
  if (scopes.meetings) {
    const mtgRows = await sql`
      SELECT m.id, m.code, m.title, m.meets_on, m.meets_at, m.ends_at, m.place,
             m.join_url, m.department, m.status, m.created_by, m.on_behalf_of,
             mcn.prep_note, mcn.summary_note, mcn.summary_sent_at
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
      ORDER BY m.meets_on ASC, m.meets_at ASC NULLS LAST, m.created_at ASC`;

    const nowMs = Date.now();
    const cutoff72hMs = nowMs - 72 * 3600 * 1000;
    const minus3 = addDays(today, -3);

    for (const m of mtgRows) {
      const on = toIsoDate(m.meets_on);
      const endMs = meetingEndMs(m);
      if (m.status === 'planned' && on >= today && on <= plus14 && (endMs === null || endMs > nowMs)) {
        upcomingMeetings.push(formatMeetingRow(m));
      }
      if (!m.summary_sent_at) {
        const endedRecently = m.status === 'held'
          ? (on >= minus3 && on <= today) || (endMs !== null && endMs >= cutoff72hMs && endMs <= nowMs)
          : (endMs !== null && endMs <= nowMs && endMs >= cutoff72hMs);
        if (endedRecently) {
          meetingsNeedingSummary.push(formatMeetingRow(m));
        }
      }
    }
  }

  return json({
    ok: true,
    principal: {
      username: pRow.username,
      name: displayNameOf(pRow),
      role: pRow.position || '',
      dept: pRow.department || null,
      department: pRow.department || null,
      officeApproval: Boolean(pRow.office_approval),
      googleLinked: Boolean(gLink),
    },
    isSelf,
    scopes,
    bookingRequests,
    todayAppointments,
    pendingDocs,
    briefs,
    overdueTasks,
    dueSoonTasks,
    taskCounts,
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
  });
}

async function getBriefs(sql, user, url) {
  const mine = url.searchParams.get('mine') === '1' || url.searchParams.get('mine') === 'true';
  const statusFilter = clean(url.searchParams.get('status'), 32);
  const validStatus = BRIEF_STATUSES.includes(statusFilter) ? statusFilter : null;

  let rows;
  if (mine) {
    rows = validStatus
      ? await sql`
          SELECT * FROM decision_briefs
          WHERE submitted_by = ${user.username} AND status = ${validStatus}
          ORDER BY
            CASE WHEN status = 'decided' THEN 1 ELSE 0 END,
            CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
            NULLIF(due, '') ASC NULLS LAST,
            created_at DESC`
      : await sql`
          SELECT * FROM decision_briefs
          WHERE submitted_by = ${user.username}
          ORDER BY
            CASE WHEN status = 'decided' THEN 1 ELSE 0 END,
            CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
            NULLIF(due, '') ASC NULLS LAST,
            created_at DESC`;
  } else {
    const explicit = clean(url.searchParams.get('for') || url.searchParams.get('principal'), 64);
    const principal = explicit || assistingPrincipals(user, 'briefs')[0] || user.username;
    if (user.username !== principal && !canAssistPrincipal(user, principal, 'briefs')) {
      return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
    }
    rows = validStatus
      ? await sql`
          SELECT * FROM decision_briefs
          WHERE principal = ${principal} AND status = ${validStatus}
          ORDER BY
            CASE WHEN status = 'decided' THEN 1 ELSE 0 END,
            CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
            NULLIF(due, '') ASC NULLS LAST,
            created_at DESC`
      : await sql`
          SELECT * FROM decision_briefs
          WHERE principal = ${principal}
          ORDER BY
            CASE WHEN status = 'decided' THEN 1 ELSE 0 END,
            CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
            NULLIF(due, '') ASC NULLS LAST,
            created_at DESC`;
  }

  const nameMap = await namesForUsernames(sql, [
    ...rows.map((r) => r.principal),
    ...rows.map((r) => r.submitted_by),
  ]);
  return json({
    ok: true,
    briefs: rows.map((r) => formatBrief(r, nameMap)),
  });
}

async function createBrief(sql, user, request) {
  const body = await request.json().catch(() => ({}));
  const principalAsk = clean(body.principal, 64);
  const [pRow] = principalAsk
    ? await sql`
        SELECT username, display_name, sheet_name, nickname
        FROM users
        WHERE lower(username) = ${principalAsk.toLowerCase()}
          AND active = TRUE AND suspended = FALSE
        LIMIT 1`
    : [];
  if (!pRow) return json({ error: 'USER_NOT_FOUND' }, 404);

  const title = clean(body.title, 240);
  if (!title) return json({ error: 'TITLE_REQUIRED' }, 400);

  const principal = pRow.username;
  const dept = isDepartment(body.dept) ? body.dept : (clean(body.dept, 40) || user.department || '');
  const summary = cleanLines(body.summary, 2000);
  const background = cleanLines(body.background, 4000);
  const options = normalizeOptions(body.options);
  const recommendation = cleanLines(body.recommendation, 1500);
  const rawUrgency = String(body.urgency ?? '').trim().toLowerCase();
  const urgency = URGENCIES.includes(rawUrgency) ? rawUrgency : 'normal';
  const due = cleanDate(body.due) || clean(body.due, 40);
  const docId = clean(body.docId, 64);
  const meetingId = clean(body.meetingId, 64);
  const links = normalizeLinks(body.links);

  /**
   * Triage is the secretary's tool, not a toll gate. A brief goes straight to
   * "ready" when nobody would triage it anyway: written by the principal, by
   * one of their secretaries, or for a principal with no secretary on briefs.
   * Only a brief from somebody else, to a principal with a secretary, waits
   * in triage — and even then the principal may decide it without waiting.
   * There is no flag a submitter can set to skip the secretary: that gate is
   * the principal's, not the sender's.
   */
  const triagers = await assistantsOf(sql, principal, 'briefs');
  const triageNotify = await notifyAssistantsOf(sql, principal, 'briefs');
  const skipTriage = principal === user.username
    || actsForOrSelf(user, principal, 'briefs')
    || !triagers.length;
  const firstStatus = skipTriage ? 'ready' : 'triage';

  const id = `brf_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const [{ n }] = await sql`SELECT nextval('decision_brief_code_seq') AS n`;
  const code = 'B' + String(n).padStart(4, '0');

  const [created] = await sql`
    INSERT INTO decision_briefs (
      id, code, principal, submitted_by, dept, title, summary, background,
      options, recommendation, urgency, due, status, doc_id, meeting_id, links
    )
    VALUES (
      ${id}, ${code}, ${principal}, ${user.username}, ${dept}, ${title},
      ${summary}, ${background}, ${JSON.stringify(options)}::jsonb,
      ${recommendation}, ${urgency}, ${due}, ${firstStatus}, ${docId}, ${meetingId},
      ${JSON.stringify(links)}::jsonb
    )
    RETURNING *`;

  let notifyTargets = skipTriage
    ? (principal !== user.username ? [principal] : [])
    : triageNotify.filter((u) => u !== user.username);
  if (!notifyTargets.length && principal !== user.username) {
    notifyTargets = [principal];
  }

  const submitterName = displayNameOf(user);
  const pName = displayNameOf(pRow);
  await sendDeskNotification(sql, notifyTargets, {
    actor: user.username,
    title: `${urgency === 'urgent' ? '[ด่วนที่สุด] ' : ''}Decision Brief ใหม่ (${code}) สำหรับ ${pName}`,
    body: `${submitterName}: ${title}`,
    level: urgency === 'urgent' ? 'urgent' : 'normal',
    category: 'desk',
    scope: 'brief',
    itemId: id,
    tag: `brief-${id}`,
    url: '/#/desk',
  });

  const nameMap = await namesForUsernames(sql, [principal, user.username]);
  return json({ ok: true, brief: formatBrief(created, nameMap) }, 201);
}

async function patchBrief(sql, user, request, url) {
  const body = await request.json().catch(() => ({}));
  const id = clean(body.id || url.searchParams.get('id'), 64);
  if (!id) return json({ error: 'ID_REQUIRED' }, 400);

  const [brief] = await sql`SELECT * FROM decision_briefs WHERE id = ${id}`;
  if (!brief) return json({ error: 'BRIEF_NOT_FOUND' }, 404);

  const isTriager = actsForOrSelf(user, brief.principal, 'briefs');
  const isSubmitter = brief.submitted_by === user.username;
  if (!isTriager && (!isSubmitter || brief.status === 'decided')) {
    return json({ error: 'FORBIDDEN' }, 403);
  }
  if (body.status === 'decided' || body.action === 'decide' || body.action === 'decided') {
    return json({ error: 'ONLY_PRINCIPAL_CAN_DECIDE' }, 403);
  }
  if (brief.status === 'decided') {
    return json({ error: 'ALREADY_DECIDED' }, 409);
  }

  const act = clean(body.action, 32);
  if ((act === 'ready' || act === 'route_back') && !isTriager) {
    return json({ error: 'FORBIDDEN_TRIAGE' }, 403);
  }

  let nextTitle = brief.title;
  if (body.title !== undefined) {
    nextTitle = clean(body.title, 240);
    if (!nextTitle) return json({ error: 'TITLE_REQUIRED' }, 400);
  }
  const nextDept = body.dept !== undefined
    ? (isDepartment(body.dept) ? body.dept : clean(body.dept, 40))
    : brief.dept;
  const nextSummary = body.summary !== undefined ? cleanLines(body.summary, 2000) : brief.summary;
  const nextBackground = body.background !== undefined ? cleanLines(body.background, 4000) : brief.background;
  const nextOptions = body.options !== undefined ? normalizeOptions(body.options) : asArray(brief.options);
  const nextRecommendation = body.recommendation !== undefined
    ? cleanLines(body.recommendation, 1500)
    : brief.recommendation;
  const rawUrg = body.urgency !== undefined ? String(body.urgency ?? '').trim().toLowerCase() : null;
  const nextUrgency = rawUrg !== null
    ? (URGENCIES.includes(rawUrg) ? rawUrg : brief.urgency)
    : brief.urgency;
  const nextDue = body.due !== undefined ? (cleanDate(body.due) || clean(body.due, 40)) : brief.due;
  const nextDocId = body.docId !== undefined ? clean(body.docId, 64) : brief.doc_id;
  const nextMeetingId = body.meetingId !== undefined ? clean(body.meetingId, 64) : brief.meeting_id;
  const nextLinks = body.links !== undefined ? normalizeLinks(body.links) : asArray(brief.links);

  const hasContentEdit = [
    'title', 'dept', 'summary', 'background', 'options',
    'recommendation', 'urgency', 'due', 'docId', 'meetingId', 'links',
  ].some((k) => body[k] !== undefined);

  let nextStatus = brief.status;
  let nextTriagedBy = brief.triaged_by;
  let nextTriagedAt = brief.triaged_at;
  let nextTriageNote = brief.triage_note;

  if (act === 'ready') {
    nextStatus = 'ready';
    nextTriagedBy = user.username;
    nextTriagedAt = new Date().toISOString();
    if (body.triageNote !== undefined) nextTriageNote = cleanLines(body.triageNote, 1000);
  } else if (act === 'route_back') {
    nextStatus = 'routed_back';
    nextTriagedBy = user.username;
    nextTriagedAt = new Date().toISOString();
    if (body.triageNote !== undefined) nextTriageNote = cleanLines(body.triageNote, 1000);
  } else if (act === 'resubmit' || (brief.status === 'routed_back' && isSubmitter && hasContentEdit)) {
    nextStatus = 'triage';
  }

  const [updated] = await sql`
    UPDATE decision_briefs
    SET dept           = ${nextDept},
        title          = ${nextTitle},
        summary        = ${nextSummary},
        background     = ${nextBackground},
        options        = ${JSON.stringify(nextOptions)}::jsonb,
        recommendation = ${nextRecommendation},
        urgency        = ${nextUrgency},
        due            = ${nextDue},
        doc_id         = ${nextDocId},
        meeting_id     = ${nextMeetingId},
        links          = ${JSON.stringify(nextLinks)}::jsonb,
        status         = ${nextStatus},
        triaged_by     = ${nextTriagedBy},
        triaged_at     = ${nextTriagedAt},
        triage_note    = ${nextTriageNote},
        updated_at     = now()
    WHERE id = ${brief.id}
    RETURNING *`;

  const actorName = displayNameOf(user);
  if (act === 'ready' && brief.principal !== user.username) {
    const urgPrefix = nextUrgency === 'urgent' ? '[ด่วนที่สุด] ' : (nextUrgency === 'high' ? '[ด่วน] ' : '');
    await sendDeskNotification(sql, [brief.principal], {
      actor: user.username,
      title: `${urgPrefix}พร้อมตัดสินใจ (${updated.code || ''}): ${nextTitle}`,
      body: `${actorName} คัดกรองเรื่องนี้พร้อมให้ตัดสินใจแล้ว${nextTriageNote ? ' — ' + nextTriageNote : ''}`,
      level: nextUrgency === 'urgent' ? 'urgent' : 'normal',
      category: 'desk',
      scope: 'brief',
      itemId: brief.id,
      tag: `brief-${brief.id}`,
      url: '/#/desk',
    });
  } else if (act === 'route_back' && brief.submitted_by !== user.username) {
    await sendDeskNotification(sql, [brief.submitted_by], {
      actor: user.username,
      title: `ส่งกลับแก้ไข (${updated.code || ''}): ${nextTitle}`,
      body: `${actorName} ส่งกลับเพื่อแก้ไขเพิ่มเติม${nextTriageNote ? ' — ' + nextTriageNote : ''}`,
      level: 'normal',
      category: 'desk',
      scope: 'brief',
      itemId: brief.id,
      tag: `brief-${brief.id}`,
      url: '/#/desk',
    });
  } else if (nextStatus === 'triage' && brief.status === 'routed_back') {
    let targets = (await notifyAssistantsOf(sql, brief.principal, 'briefs'))
      .filter((u) => u !== user.username);
    if (!targets.length && brief.principal !== user.username) targets = [brief.principal];
    await sendDeskNotification(sql, targets, {
      actor: user.username,
      title: `ส่งเรื่องแก้ไขใหม่ (${updated.code || ''}): ${nextTitle}`,
      body: `${actorName} แก้ไขและส่งเรื่องกลับมาคัดกรองอีกครั้ง`,
      level: nextUrgency === 'urgent' ? 'urgent' : 'normal',
      category: 'desk',
      scope: 'brief',
      itemId: brief.id,
      tag: `brief-${brief.id}`,
      url: '/#/desk',
    });
  }

  const nameMap = await namesForUsernames(sql, [updated.principal, updated.submitted_by]);
  return json({ ok: true, brief: formatBrief(updated, nameMap) });
}

async function resolveBriefTaskAssignee(sql, brief, explicitAssignee) {
  const cleanAssignee = clean(explicitAssignee, 64);
  if (cleanAssignee) {
    const [aRow] = await sql`
      SELECT username FROM users
      WHERE lower(username) = ${cleanAssignee.toLowerCase()} AND active = TRUE AND suspended = FALSE
      LIMIT 1`;
    if (!aRow) return { error: 'USER_NOT_FOUND', status: 404 };
    return { assignee: aRow.username };
  }
  if (brief.submitted_by) {
    const [sRow] = await sql`
      SELECT username FROM users
      WHERE username = ${brief.submitted_by} AND active = TRUE AND suspended = FALSE
      LIMIT 1`;
    return { assignee: sRow ? sRow.username : '' };
  }
  return { assignee: '' };
}

async function createTaskFromBrief(sql, user, brief, {
  title, assignee, dept, due,
} = {}) {
  const resolved = await resolveBriefTaskAssignee(sql, brief, assignee);
  if (resolved.error) return resolved;
  const cleanAssignee = resolved.assignee;

  const taskId = newId('t');
  const taskTitle = clean(title, 200) || brief.title;
  const taskDept = isDepartment(dept)
    ? dept
    : (isDepartment(brief.dept) ? brief.dept : (user.department || null));
  const taskDue = cleanDate(String(due ?? '').slice(0, 10)) || cleanDate(String(brief.due ?? '').slice(0, 10)) || null;
  const taskPriority = brief.urgency === 'urgent'
    ? 'highest'
    : brief.urgency === 'high'
      ? 'high'
      : brief.urgency === 'low'
        ? 'low'
        : 'medium';
  const descParts = [
    brief.code ? `จาก Decision Brief ${brief.code}` : '',
    brief.summary || '',
    brief.chosen_option ? `มติที่เลือก: ${brief.chosen_option}` : '',
    brief.decision_note ? `หมายเหตุมติ: ${brief.decision_note}` : '',
  ].filter(Boolean);
  const taskDesc = descParts.join('\n').slice(0, 4000);

  const [taskRow] = await sql`
    INSERT INTO tasks (
      id, code, title, description, due_date, status, priority,
      department, created_by, on_behalf_of, notify
    )
    VALUES (
      ${taskId}, 'T' || code_pad(nextval('task_code_seq')),
      ${taskTitle}, ${taskDesc}, ${taskDue}, 'todo', ${taskPriority},
      ${taskDept}, ${user.username}, ${brief.principal}, 'created,7d,3d,24h,due'
    )
    RETURNING *`;

  const assignees = [];
  const viewers = [];
  if (cleanAssignee) {
    await sql`
      INSERT INTO task_people (task_id, username, via)
      VALUES (${taskId}, ${cleanAssignee}, 'named')
      ON CONFLICT DO NOTHING`;
    assignees.push(cleanAssignee);
  }
  if (brief.principal && brief.principal !== cleanAssignee) {
    await sql`
      INSERT INTO task_viewers (task_id, username, added_by)
      VALUES (${taskId}, ${brief.principal}, ${user.username})
      ON CONFLICT DO NOTHING`;
    viewers.push(brief.principal);
  }

  const linkId = newId('l');
  const linkLabel = (brief.code ? `${brief.code} · ${brief.title}` : brief.title).slice(0, 120);
  await sql`
    INSERT INTO task_links (id, task_id, part_id, url, label, kind, added_by)
    VALUES (${linkId}, ${taskId}, NULL, '#/desk', ${linkLabel}, 'desk', ${user.username})`;

  return {
    task: {
      id: taskRow.id,
      code: taskRow.code || null,
      title: taskRow.title,
      description: taskRow.description,
      dueDate: toIsoDate(taskRow.due_date),
      dueTime: taskRow.due_time || null,
      status: taskRow.status,
      priority: taskRow.priority || 'medium',
      department: taskRow.department || null,
      createdBy: taskRow.created_by,
      onBehalfOf: taskRow.on_behalf_of || '',
      assignees,
      viewers,
      links: [{ id: linkId, url: '#/desk', label: linkLabel, kind: 'desk', addedBy: user.username }],
      createdAt: taskRow.created_at,
      updatedAt: taskRow.updated_at,
    },
  };
}

async function decideBrief(sql, user, request) {
  const body = await request.json().catch(() => ({}));
  const id = clean(body.id, 64);
  if (!id) return json({ error: 'ID_REQUIRED' }, 400);

  const [brief] = await sql`SELECT * FROM decision_briefs WHERE id = ${id}`;
  if (!brief) return json({ error: 'BRIEF_NOT_FOUND' }, 404);

  // STRICT PRINCIPAL LOCK: ONLY the brief's principal may decide.
  if (user.username !== brief.principal) {
    return json({ error: 'ONLY_PRINCIPAL_CAN_DECIDE' }, 403);
  }
  if (brief.status === 'decided') {
    return json({ error: 'ALREADY_DECIDED' }, 409);
  }

  let preResolvedAssignee;
  if (body.createFollowUpTask === true) {
    const check = await resolveBriefTaskAssignee(sql, brief, body.taskAssignee);
    if (check.error) return json({ error: check.error }, check.status || 400);
    preResolvedAssignee = check.assignee;
  }

  const chosenOption = clean(body.chosenOption, 300);
  const decisionNote = cleanLines(body.decisionNote, 2000);

  const [decided] = await sql`
    UPDATE decision_briefs
    SET status        = 'decided',
        chosen_option = ${chosenOption},
        decision_note = ${decisionNote},
        decided_at    = now(),
        updated_at    = now()
    WHERE id = ${brief.id}
    RETURNING *`;

  let createdTask = null;
  let finalBrief = decided;
  if (body.createFollowUpTask === true) {
    const made = await createTaskFromBrief(sql, user, decided, {
      title: body.taskTitle || decided.title,
      assignee: preResolvedAssignee,
      dept: body.taskDept || decided.dept,
      due: body.taskDue || decided.due,
    });
    if (made.error) {
      return json({ error: made.error }, made.status || 400);
    }
    createdTask = made.task;
    const [linked] = await sql`
      UPDATE decision_briefs
      SET task_id = ${createdTask.id}, updated_at = now()
      WHERE id = ${brief.id}
      RETURNING *`;
    finalBrief = linked;

    if (createdTask.assignees.length) {
      await sendDeskNotification(sql, createdTask.assignees, {
        actor: user.username,
        title: `งานใหม่จากมติ (${finalBrief.code || ''}): ${createdTask.title}`,
        body: `${displayNameOf(user)} มอบหมายงานต่อเนื่องให้คุณ`,
        category: 'task_named',
        scope: 'task',
        itemId: createdTask.id,
        taskId: createdTask.id,
        kind: 'created',
        tag: `task-${createdTask.id}`,
        url: '/#/work',
      });
    }
  }

  const assistants = await notifyAssistantsOf(sql, brief.principal, 'briefs');
  const notifyList = [brief.submitted_by, ...assistants];
  const pName = displayNameOf(user);
  await sendDeskNotification(sql, notifyList, {
    actor: user.username,
    title: `ตัดสินใจแล้ว (${finalBrief.code || ''}): ${finalBrief.title}`,
    body: `${pName}${chosenOption ? ' · เลือก: ' + chosenOption : ''}${decisionNote ? ' — ' + decisionNote : ''}`,
    level: 'normal',
    category: 'desk',
    scope: 'brief',
    itemId: finalBrief.id,
    tag: `brief-${finalBrief.id}`,
    url: '/#/desk',
  });

  const nameMap = await namesForUsernames(sql, [finalBrief.principal, finalBrief.submitted_by]);
  return json({
    ok: true,
    brief: formatBrief(finalBrief, nameMap),
    ...(createdTask ? { task: createdTask } : {}),
  });
}

async function briefToTask(sql, user, request) {
  const body = await request.json().catch(() => ({}));
  const id = clean(body.id, 64);
  if (!id) return json({ error: 'ID_REQUIRED' }, 400);

  const [brief] = await sql`SELECT * FROM decision_briefs WHERE id = ${id}`;
  if (!brief) return json({ error: 'BRIEF_NOT_FOUND' }, 404);

  if (!actsForOrSelf(user, brief.principal, 'briefs')) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }

  const made = await createTaskFromBrief(sql, user, brief, {
    title: body.title,
    assignee: body.assignee,
    dept: body.dept,
    due: body.due,
  });
  if (made.error) {
    return json({ error: made.error }, made.status || 400);
  }

  const [updated] = await sql`
    UPDATE decision_briefs
    SET task_id = ${made.task.id}, updated_at = now()
    WHERE id = ${brief.id}
    RETURNING *`;

  if (made.task.assignees.length) {
    await sendDeskNotification(sql, made.task.assignees, {
      actor: user.username,
      title: `งานใหม่ (${made.task.code || ''}): ${made.task.title}`,
      body: `${displayNameOf(user)} สร้างงานจาก Decision Brief ${updated.code || ''}`,
      category: 'task_named',
      scope: 'task',
      itemId: made.task.id,
      taskId: made.task.id,
      kind: 'created',
      tag: `task-${made.task.id}`,
      url: '/#/work',
    });
  }

  const nameMap = await namesForUsernames(sql, [updated.principal, updated.submitted_by]);
  return json({
    ok: true,
    task: made.task,
    brief: formatBrief(updated, nameMap),
  });
}

async function buildWeeklySummary(sql, user, principal, wantViewAllAsked, customNote = '') {
  const isSelf = user.username === principal;
  if (!isSelf && !canAssistPrincipal(user, principal, 'tasks') && !canAssistPrincipal(user, principal, 'viewAll')) {
    return { error: 'FORBIDDEN_ACT_AS', status: 403 };
  }

  const [pRow] = await sql`
    SELECT username, display_name, sheet_name, nickname, position, department, all_departments, active, suspended
    FROM users
    WHERE username = ${principal} AND active = TRUE AND suspended = FALSE`;
  if (!pRow) return { error: 'USER_NOT_FOUND', status: 404 };

  const scopes = isSelf ? allTrueScopes() : scopeForPrincipal(user, principal);
  const wantViewAll = Boolean(wantViewAllAsked) && (isSelf || Boolean(scopes?.viewAll));
  const today = todayInBangkok();
  const plus7 = addDays(today, 7);
  const minus7 = addDays(today, -7);

  const pDepts = wantViewAll ? [] : await loadPrincipalDepts(sql, pRow);
  const taskRows = await queryTasksForPrincipal(sql, principal, pDepts, wantViewAll);
  const prioRank = { highest: 0, high: 1, medium: 2, low: 3 };
  const byDuePrio = (a, b) => {
    const da = a.dueDate || '9999-99-99';
    const db = b.dueDate || '9999-99-99';
    if (da !== db) return da < db ? -1 : 1;
    return (prioRank[a.priority] ?? 2) - (prioRank[b.priority] ?? 2);
  };

  const shapedTasks = taskRows.map((t) => {
    const f = formatDeskTask(t, today);
    const doneOn = t.status === 'done' ? fromStamp(t.done_at || t.updated_at).on : null;
    return { ...f, doneOn };
  });

  const openTasks = shapedTasks.filter((t) => t.status !== 'done');
  const overdueTasks = openTasks.filter((t) => t.dueDate && t.dueDate < today).sort(byDuePrio);
  const dueSoonTasks = openTasks.filter((t) => t.dueDate && t.dueDate >= today && t.dueDate <= plus7).sort(byDuePrio);
  const doneRecentTasks = shapedTasks.filter((t) => t.status === 'done' && t.doneOn && t.doneOn >= minus7 && t.doneOn <= today);

  const deptBuckets = new Map();
  const ensureDept = (key) => {
    const k = key || 'other';
    if (!deptBuckets.has(k)) {
      const info = key ? departmentByKey(key) : null;
      deptBuckets.set(k, {
        key: k,
        label: info ? info.th : (key || 'ไม่ระบุฝ่าย'),
        open: 0,
        overdue: 0,
        dueSoon: 0,
        doneRecent: 0,
        total: 0,
      });
    }
    return deptBuckets.get(k);
  };
  for (const t of shapedTasks) {
    const b = ensureDept(t.department);
    b.total += 1;
    if (t.status !== 'done') {
      b.open += 1;
      if (t.dueDate && t.dueDate < today) b.overdue += 1;
      else if (t.dueDate && t.dueDate <= plus7) b.dueSoon += 1;
    } else if (t.doneOn && t.doneOn >= minus7 && t.doneOn <= today) {
      b.doneRecent += 1;
    }
  }
  const orderIndex = new Map(DEPARTMENTS.map((d, i) => [d.key, i]));
  const byDepartment = [...deptBuckets.values()].sort((a, b) =>
    (b.overdue - a.overdue)
    || (b.open - a.open)
    || ((orderIndex.get(a.key) ?? 999) - (orderIndex.get(b.key) ?? 999))
    || a.key.localeCompare(b.key),
  );

  let upcomingMeetings = [];
  if (scopes.meetings) {
    const mtgRows = await sql`
      SELECT m.id, m.code, m.title, m.meets_on, m.meets_at, m.ends_at, m.place,
             m.join_url, m.department, m.status, m.created_by, m.on_behalf_of
      FROM meetings m
      WHERE m.status = 'planned'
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
    upcomingMeetings = mtgRows.map((m) => formatMeetingRow(m));
  }

  const pendingDocs = scopes.documents ? (await queryPendingDocs(sql, principal)).map(formatPendingDoc) : [];
  let pendingBriefs = [];
  if (scopes.briefs) {
    const bRows = await sql`
      SELECT id, code, title, urgency, status, due
      FROM decision_briefs
      WHERE principal = ${principal} AND status <> 'decided'
      ORDER BY
        CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        NULLIF(due, '') ASC NULLS LAST,
        created_at DESC`;
    pendingBriefs = bRows;
  }
  let pendingBookingsCount = 0;
  if (scopes.schedule) {
    const [{ n }] = await sql`
      SELECT count(*)::int AS n FROM booking_requests
      WHERE host = ${principal} AND status = 'pending'`;
    pendingBookingsCount = n || 0;
  }

  const urgentBriefsCount = pendingBriefs.filter((b) => b.urgency === 'urgent').length;
  const pName = displayNameOf(pRow);

  const summary = {
    principal: {
      username: pRow.username,
      name: pName,
      role: pRow.position || '',
      dept: pRow.department || null,
    },
    period: { from: minus7, today, to: plus7 },
    viewAll: wantViewAll,
    counts: {
      open: openTasks.length,
      overdue: overdueTasks.length,
      dueWithin7Days: dueSoonTasks.length,
      doneLast7Days: doneRecentTasks.length,
      upcomingMeetings: upcomingMeetings.length,
      pendingDocs: pendingDocs.length,
      pendingBriefs: pendingBriefs.length,
      urgentBriefs: urgentBriefsCount,
      pendingBookings: pendingBookingsCount,
    },
    openCount: openTasks.length,
    overdueTasks: overdueTasks.slice(0, 30),
    dueSoonTasks: dueSoonTasks.slice(0, 30),
    doneRecentTasks: doneRecentTasks.slice(0, 30),
    byDepartment,
    upcomingMeetings,
    pendingDocsCount: pendingDocs.length,
    pendingBriefsCount: pendingBriefs.length,
    pendingBookingsCount,
  };

  const lines = [
    `📋 สรุปผู้บริหารประจำสัปดาห์ — ${pName} (${today})${wantViewAll ? ' [ภาพรวมทุกฝ่าย]' : ''}`,
  ];
  if (customNote) lines.push(`หมายเหตุ: ${customNote}`);
  lines.push('');
  lines.push(`ภาพรวมงาน:`);
  lines.push(`• งานค้างทั้งหมด: ${openTasks.length} งาน`);
  lines.push(`• เลยกำหนด: ${overdueTasks.length} งาน`);
  lines.push(`• ครบกำหนดใน 7 วัน: ${dueSoonTasks.length} งาน`);
  lines.push(`• เสร็จแล้วใน 7 วันที่ผ่านมา: ${doneRecentTasks.length} งาน`);

  if (overdueTasks.length) {
    lines.push('');
    lines.push(`⚠️ งานเลยกำหนด (${overdueTasks.length}):`);
    for (const t of overdueTasks.slice(0, 5)) {
      lines.push(`- ${t.code ? `[${t.code}] ` : ''}${t.title} (กำหนด ${t.dueDate})`);
    }
    if (overdueTasks.length > 5) lines.push(`  …และอีก ${overdueTasks.length - 5} งาน`);
  }

  if (dueSoonTasks.length) {
    lines.push('');
    lines.push(`📅 งานครบกำหนดภายใน 7 วัน (${dueSoonTasks.length}):`);
    for (const t of dueSoonTasks.slice(0, 5)) {
      lines.push(`- ${t.code ? `[${t.code}] ` : ''}${t.title} (กำหนด ${t.dueDate})`);
    }
    if (dueSoonTasks.length > 5) lines.push(`  …และอีก ${dueSoonTasks.length - 5} งาน`);
  }

  if (byDepartment.length) {
    lines.push('');
    lines.push('สรุปรายฝ่าย:');
    for (const d of byDepartment.slice(0, 10)) {
      lines.push(`• ${d.label}: ค้าง ${d.open} | เลยกำหนด ${d.overdue} | เสร็จ 7 วัน ${d.doneRecent}`);
    }
  }

  lines.push('');
  lines.push('คิวงานบนโต๊ะ:');
  lines.push(`• เอกสารรอพิจารณา/ลงนาม: ${pendingDocs.length} ฉบับ`);
  lines.push(`• Decision Briefs รอตัดสินใจ: ${pendingBriefs.length} เรื่อง${urgentBriefsCount ? ` (ด่วนที่สุด ${urgentBriefsCount})` : ''}`);
  lines.push(`• คำขอนัดหมายรออนุมัติ: ${pendingBookingsCount} รายการ`);
  lines.push(`• การประชุมใน 7 วันข้างหน้า: ${upcomingMeetings.length} นัด`);

  if (upcomingMeetings.length) {
    for (const m of upcomingMeetings.slice(0, 5)) {
      const timeStr = m.meetsAt ? ` ${m.meetsAt} น.` : '';
      const placeStr = m.place ? ` (${m.place})` : '';
      lines.push(`  - ${m.meetsOn}${timeStr} · ${m.title}${placeStr}`);
    }
  }

  return { ok: true, summary, lineText: lines.join('\n') };
}

async function getWeekly(sql, user, url) {
  const principal = await resolveDefaultPrincipal(sql, user, url);
  const wantViewAll = url.searchParams.get('viewAll') === '1';
  const res = await buildWeeklySummary(sql, user, principal, wantViewAll);
  if (res.error) return json({ error: res.error }, res.status);
  return json({ ok: true, summary: res.summary, lineText: res.lineText });
}

async function sendWeekly(sql, user, request, url) {
  const body = await request.json().catch(() => ({}));
  const principal = await resolveDefaultPrincipal(sql, user, url, body);
  const wantViewAll = url.searchParams.get('viewAll') === '1' || body.viewAll === true;
  const customNote = cleanLines(body.note, 500);
  const res = await buildWeeklySummary(sql, user, principal, wantViewAll, customNote);
  if (res.error) return json({ error: res.error }, res.status);

  const c = res.summary.counts;
  const notifTitle = `สรุปงานประจำสัปดาห์ · ค้าง ${c.open} (เลยกำหนด ${c.overdue})`;
  const notifBody = [
    customNote,
    `เอกสารรอ ${c.pendingDocs} · Briefs ${c.pendingBriefs} · นัดหมายรอ ${c.pendingBookings} · ประชุม ${c.upcomingMeetings}`,
  ].filter(Boolean).join(' — ');

  await sendDeskNotification(sql, [principal], {
    actor: user.username,
    allowSelf: true,
    title: notifTitle,
    body: notifBody,
    level: 'normal',
    category: 'desk',
    tag: `desk-weekly-${principal}-${res.summary.period.today}`,
    url: '/#/desk',
  });

  return json({ ok: true, summary: res.summary, lineText: res.lineText });
}

async function routeDesk(request, action, sql, user) {
  if (!user || !user.username) return json({ error: 'NOT_SIGNED_IN' }, 401);

  const url = requestUrl(request);
  const method = (request.method || 'GET').toUpperCase();

  if (action === 'desk-targets') {
    if (method !== 'GET') return json({ error: 'METHOD' }, 405);
    return getTargets(sql, user);
  }
  if (action === 'desk-overview') {
    if (method !== 'GET') return json({ error: 'METHOD' }, 405);
    return getOverview(sql, user, url);
  }
  if (action === 'desk-briefs') {
    if (method !== 'GET') return json({ error: 'METHOD' }, 405);
    return getBriefs(sql, user, url);
  }
  if (action === 'desk-brief') {
    if (method === 'POST') return createBrief(sql, user, request);
    if (method === 'PATCH') return patchBrief(sql, user, request, url);
    return json({ error: 'METHOD' }, 405);
  }
  if (action === 'desk-decide') {
    if (method !== 'POST') return json({ error: 'METHOD' }, 405);
    return decideBrief(sql, user, request);
  }
  if (action === 'desk-brief-to-task') {
    if (method !== 'POST') return json({ error: 'METHOD' }, 405);
    return briefToTask(sql, user, request);
  }
  if (action === 'desk-weekly') {
    if (method !== 'GET') return json({ error: 'METHOD' }, 405);
    return getWeekly(sql, user, url);
  }
  if (action === 'desk-weekly-send') {
    if (method !== 'POST') return json({ error: 'METHOD' }, 405);
    return sendWeekly(sql, user, request, url);
  }

  return json({ error: 'UNKNOWN_ACTION', action }, 400);
}

/**
 * Handles `/api/notifications?do=desk-*`.
 * Supports both `(request, action, sql, me)` (matching `mailRequest` in
 * `api/notifications.js`) and `(req, res, sql, user, action)`.
 */
export async function handleDesk(req, resOrAction, sql, user, maybeAction) {
  let request = req;
  let action = '';
  let nodeRes = null;

  if (typeof resOrAction === 'string') {
    action = resOrAction;
  } else {
    nodeRes = resOrAction && typeof resOrAction.setHeader === 'function' ? resOrAction : null;
    if (req && typeof req.json !== 'function') {
      request = toWebRequest(req);
    }
    action = typeof maybeAction === 'string'
      ? maybeAction
      : (requestUrl(request).searchParams.get('do') || '');
  }

  const response = await routeDesk(request, action, sql, user);
  if (nodeRes) {
    await sendWebResponse(nodeRes, response);
    return undefined;
  }
  return response;
}
