/**
 * Calendars in and out as .csv — a person's own, and a ฝ่าย's.
 *
 *   GET  /api/calendar?do=csv-export&from=&to=          my appointments, plus what is tagged to me
 *   POST /api/calendar?do=csv-import  { csv, dryRun }    rows become my appointments
 *   GET  /api/events?do=dept-export&department=&from=&to=
 *   POST /api/events?do=dept-import   { department, csv, dryRun }
 *
 * A .csv because that is what Excel, Google Sheets and every other calendar
 * open and save without anybody installing anything. The files carry a BOM
 * so Excel reads the Thai as Thai, and a header row whose cells say both the
 * Thai and the key in brackets — "ชื่อ (title)" — so a person can read it
 * and the import can match it. Headers are matched on the key, on the Thai,
 * or on a handful of obvious aliases, in any order; columns it does not know
 * are ignored rather than refused.
 *
 * Dates may be 2026-12-31, 31/12/2026 or 31/12/2569 (พ.ศ.), because all three
 * turn up in the sheets people already keep. Times may be 9:00, 09:00 or 9.00.
 *
 * Importing the same file twice does not double the calendar: a row whose
 * title, date and start time are already there is counted as "มีอยู่แล้ว" and
 * left alone.
 */
import { isDepartment, DEPARTMENTS } from './departments.js';
import { toStamp, fromStamp, addDays } from './schedule.js';

export const MAX_IMPORT_ROWS = 300;
const BOM = '﻿';

export const PERSONAL_COLUMNS = [
  ['title', 'ชื่อ'],
  ['date', 'วันที่'],
  ['start', 'เวลาเริ่ม'],
  ['end', 'เวลาสิ้นสุด'],
  ['place', 'สถานที่'],
  ['note', 'รายละเอียด'],
  ['kind', 'ประเภท'],
  ['source', 'มาจาก'],
];

export const DEPT_COLUMNS = [
  ['title', 'ชื่อ'],
  ['date', 'วันที่'],
  ['start', 'เวลาเริ่ม'],
  ['end_date', 'ถึงวันที่'],
  ['end', 'เวลาสิ้นสุด'],
  ['place', 'สถานที่'],
  ['description', 'รายละเอียด'],
  ['tag_people', 'แท็กคน'],
  ['tag_departments', 'แท็กฝ่าย'],
];

const ALIASES = {
  title: ['title', 'name', 'subject', 'ชื่อ', 'ชื่อกิจกรรม', 'หัวข้อ', 'เรื่อง'],
  date: ['date', 'start_date', 'startdate', 'start date', 'วันที่', 'วันที่เริ่ม', 'วัน'],
  start: ['start', 'start_time', 'starttime', 'start time', 'from', 'เวลาเริ่ม', 'เริ่ม', 'เวลา'],
  end_date: ['end_date', 'enddate', 'end date', 'ถึงวันที่', 'วันที่สิ้นสุด', 'วันสิ้นสุด'],
  end: ['end', 'end_time', 'endtime', 'end time', 'to', 'เวลาสิ้นสุด', 'ถึง', 'สิ้นสุด', 'เวลาเลิก'],
  place: ['place', 'location', 'where', 'สถานที่', 'ที่'],
  note: ['note', 'notes', 'description', 'รายละเอียด', 'หมายเหตุ'],
  description: ['description', 'note', 'notes', 'details', 'รายละเอียด', 'หมายเหตุ'],
  kind: ['kind', 'type', 'ประเภท'],
  source: ['source', 'มาจาก', 'แหล่ง'],
  tag_people: ['tag_people', 'people', 'tags', 'แท็กคน', 'คน', 'ผู้เกี่ยวข้อง'],
  tag_departments: ['tag_departments', 'departments', 'แท็กฝ่าย', 'ฝ่าย'],
};

const norm = (s) => String(s ?? '').replace(BOM, '').trim().toLowerCase().replace(/\s+/g, ' ');

/** RFC 4180, give or take: quotes, doubled quotes, commas and newlines inside quotes, CRLF. */
export function parseCsv(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === ',') { row.push(cell); cell = ''; continue; }
    if (c === '\r') continue;
    if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

/**
 * A cell Excel or Sheets would run as a formula.
 *
 * Titles and descriptions are typed by other people and land in this file, so
 * a title like =HYPERLINK("http://…","คลิก") must not become a live formula on
 * the machine of whoever opens the export. Such a cell goes out with a leading
 * apostrophe — the spreadsheet's own "this is text" mark — and the importer
 * takes exactly that apostrophe off again (unFormula), so exporting and
 * re-importing gives back what was typed. Cells that already begin with
 * apostrophes before one of these characters get one more, so a title that
 * really starts with ' survives the round trip too.
 */
const FORMULA_START = /^'*[=+\-@\t\r]/;
export const unFormula = (v) => String(v ?? '').replace(/^'(?='*[=+\-@\t\r])/, '');

const quote = (v) => {
  let s = String(v ?? '');
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** Rows to a .csv string, BOM first so Excel opens the Thai correctly. */
export function toCsv(rows) {
  return BOM + rows.map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n';
}
export const headerRow = (columns) => columns.map(([key, th]) => `${th} (${key})`);

/** Which column each known key is in. */
function mapHeader(header, columns) {
  const at = {};
  header.forEach((cell, i) => {
    const raw = norm(cell);
    const inBrackets = /\(([^)]+)\)\s*$/.exec(raw);
    const candidates = [inBrackets ? inBrackets[1].trim() : null, raw.replace(/\s*\([^)]*\)\s*$/, ''), raw]
      .filter(Boolean);
    for (const [key] of columns) {
      if (at[key] !== undefined) continue;
      if (candidates.some((c) => c === key || (ALIASES[key] || []).includes(c))) { at[key] = i; break; }
    }
  });
  return at;
}

/** 2026-12-31, 31/12/2026, 31/12/2569, 31-12-26 → 2026-12-31, or null. */
export function readDate(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  let y; let m; let d;
  let hit = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (hit) { [, y, m, d] = hit; } else {
    hit = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
    if (!hit) return null;
    [, d, m, y] = hit;
    if (y.length === 2) y = String(2000 + Number(y));
  }
  let year = Number(y);
  if (year > 2400) year -= 543;          // พ.ศ.
  const month = Number(m);
  const day = Number(d);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const back = new Date(`${iso}T00:00:00Z`);
  if (back.getUTCDate() !== day) return null;  // 31/02
  return iso;
}

/** 9:00, 09:00, 9.00, 0900 → 09:00, or null. Empty → ''. */
export function readTime(v) {
  const s = String(v ?? '').trim().replace(/\s*น\.?$/, '');
  if (!s) return '';
  const hit = /^(\d{1,2})(?:[:.](\d{2}))?$/.exec(s) || /^(\d{2})(\d{2})$/.exec(s);
  if (!hit) return null;
  const h = Number(hit[1]);
  const m = Number(hit[2] || 0);
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const splitList = (v) => String(v ?? '').split(/[;,|\n]/).map((x) => x.trim()).filter(Boolean);

/** Reads a file into { rows: [{ line, values }], error } against these columns. */
function readFile(csv, columns, required) {
  const text = String(csv ?? '');
  if (!text.trim()) return { error: 'CSV_EMPTY' };
  if (text.length > 1_000_000) return { error: 'CSV_TOO_BIG' };
  const all = parseCsv(text);
  if (all.length < 2) return { error: 'CSV_NO_ROWS' };
  const at = mapHeader(all[0], columns);
  const missing = required.filter((k) => at[k] === undefined);
  if (missing.length) return { error: 'CSV_BAD_HEADER', missing };
  const body = all.slice(1);
  if (body.length > MAX_IMPORT_ROWS) return { error: 'CSV_TOO_MANY_ROWS', max: MAX_IMPORT_ROWS };
  return {
    rows: body.map((cells, i) => {
      const values = {};
      for (const [key] of columns) values[key] = at[key] === undefined ? '' : unFormula(String(cells[at[key]] ?? '').trim());
      return { line: i + 2, values };
    }),
  };
}

// ---------------------------------------------------------------------------
// The personal calendar
// ---------------------------------------------------------------------------

const PERSONAL_KIND = { personal: 'personal', 'ส่วนตัว': 'personal', 'นัดส่วนตัว': 'personal', focus: 'focus', 'โฟกัส': 'focus' };

export function personalTemplate() {
  return toCsv([
    headerRow(PERSONAL_COLUMNS),
    ['ประชุมกับอาจารย์ที่ปรึกษา', '2026-12-15', '10:00', '11:00', 'ห้อง 301', 'เตรียมเอกสาร', 'personal', ''],
    ['เขียนรายงาน', '16/12/2569', '13.00', '15.00', '', '', 'focus', ''],
  ]);
}

/** My appointments, and the dated things tagged to me, as one file. */
export async function exportPersonal(sql, me, { fromOn, toOn, events = [] }) {
  const rows = await sql`
    SELECT * FROM appointments
     WHERE owner = ${me.username}
       AND starts_at < ${toStamp(addDays(toOn, 1), '00:00')}::timestamptz
       AND ends_at   > ${toStamp(fromOn, '00:00')}::timestamptz
     ORDER BY starts_at`;
  const out = [headerRow(PERSONAL_COLUMNS)];
  for (const r of rows) {
    const s = fromStamp(r.starts_at);
    const e = fromStamp(r.ends_at);
    out.push([r.title, s.on, s.at, e.at, r.place || '', r.note || '', r.kind === 'focus' ? 'focus' : 'personal',
      r.kind === 'booking' ? 'booking' : 'personal']);
  }
  for (const ev of events) {
    if ((ev.endsOn || ev.startsOn) < fromOn || ev.startsOn > toOn) continue;
    out.push([ev.title, ev.startsOn, ev.allDay ? '' : (ev.startsAt || ''), ev.allDay ? '' : (ev.endsAt || ''),
      ev.place || '', ev.description || '', 'event',
      ev.deptCal ? `dept:${ev.deptCal}` : `event:${ev.code || ev.id}`]);
  }
  return toCsv(out);
}

export async function importPersonal(sql, me, { csv, dryRun }) {
  const file = readFile(csv, PERSONAL_COLUMNS, ['title', 'date']);
  if (file.error) return { status: 400, body: { error: file.error, missing: file.missing, max: file.max } };

  const results = [];
  const toAdd = [];
  for (const { line, values } of file.rows) {
    const source = values.source.toLowerCase();
    // Rows that came out of a ฝ่าย calendar or an event are someone else's;
    // re-importing an export must not turn them into private copies.
    if (source && source !== 'personal' && source !== 'booking') {
      results.push({ line, title: values.title, status: 'skipped', reason: 'NOT_PERSONAL' });
      continue;
    }
    const title = values.title.slice(0, 200);
    const on = readDate(values.date);
    const at = readTime(values.start);
    const to = readTime(values.end);
    let reason = null;
    if (!title) reason = 'TITLE_REQUIRED';
    else if (!on) reason = 'BAD_DATE';
    else if (!at || !to) reason = 'BAD_TIME';
    else if (minutes(to) <= minutes(at)) reason = 'ENDS_BEFORE_IT_STARTS';
    if (reason) { results.push({ line, title, status: 'error', reason }); continue; }
    const kind = PERSONAL_KIND[values.kind.toLowerCase()] || 'personal';
    const [dup] = await sql`
      SELECT 1 FROM appointments WHERE owner = ${me.username} AND title = ${title}
         AND starts_at = ${toStamp(on, at)}::timestamptz LIMIT 1`;
    if (dup || toAdd.some((x) => x.title === title && x.on === on && x.at === at)) {
      results.push({ line, title, status: 'exists' });
      continue;
    }
    toAdd.push({ line, title, on, at, to, kind, place: values.place.slice(0, 200), note: values.note.slice(0, 2000) });
    results.push({ line, title, status: 'ok', on, at, to });
  }

  if (!dryRun && toAdd.length) {
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM appointments WHERE owner = ${me.username} AND ends_at > now()`;
    if (n + toAdd.length > 1000) return { status: 400, body: { error: 'TOO_MANY_APPOINTMENTS' } };
    for (const a of toAdd) {
      const id = `ap_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await sql`
        INSERT INTO appointments (id, owner, kind, title, note, place, starts_at, ends_at, created_by)
        VALUES (${id}, ${me.username}, ${a.kind}, ${a.title}, ${a.note}, ${a.place},
                ${toStamp(a.on, a.at)}::timestamptz, ${toStamp(a.on, a.to)}::timestamptz, ${me.username})`;
    }
  }
  return { status: 200, body: summary(results, dryRun) };
}

function summary(results, dryRun) {
  return {
    ok: true,
    dryRun: Boolean(dryRun),
    added: results.filter((r) => r.status === 'ok').length,
    exists: results.filter((r) => r.status === 'exists').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    errors: results.filter((r) => r.status === 'error').length,
    rows: results,
  };
}

// ---------------------------------------------------------------------------
// A ฝ่าย's calendar
// ---------------------------------------------------------------------------

export function deptTemplate(department) {
  const other = DEPARTMENTS.find((d) => d.key !== department)?.key || '';
  return toCsv([
    headerRow(DEPT_COLUMNS),
    ['ประชุมฝ่ายประจำสัปดาห์', '2026-12-14', '18:00', '', '19:30', 'ห้องประชุม 2', 'ทุกคนในฝ่าย', '', department || ''],
    ['ซ้อมใหญ่ร่วมกับฝ่ายอื่น', '20/12/2569', '', '21/12/2569', '', 'ลานจุฬาฯ', 'ทั้งวัน', '', `${department || ''};${other}`],
    ['นัดตรวจงานกับประธานฝ่าย', '2026-12-18', '10:00', '', '11:00', '', 'แท็กเป็นรายคนด้วยชื่อผู้ใช้', 'username1;username2', ''],
  ]);
}

export function exportDept(department, events, { fromOn, toOn }) {
  const out = [headerRow(DEPT_COLUMNS)];
  for (const ev of events) {
    if (ev.deptCal !== department) continue;
    if ((ev.endsOn || ev.startsOn) < fromOn || ev.startsOn > toOn) continue;
    out.push([
      ev.title, ev.startsOn, ev.allDay ? '' : (ev.startsAt || ''),
      ev.endsOn && ev.endsOn !== ev.startsOn ? ev.endsOn : '',
      ev.allDay ? '' : (ev.endsAt || ''),
      ev.place || '', ev.description || '',
      (ev.people || []).join(';'), (ev.departments || []).join(';'),
    ]);
  }
  return toCsv(out);
}

/**
 * Rows become entries on that ฝ่าย's calendar. `roster` is every active
 * person, so a tag can name somebody by username, nickname or display name.
 */
export async function importDept(sql, me, { department, csv, dryRun, roster, insert }) {
  if (!isDepartment(department)) return { status: 400, body: { error: 'BAD_DEPARTMENT' } };
  const file = readFile(csv, DEPT_COLUMNS, ['title', 'date']);
  if (file.error) return { status: 400, body: { error: file.error, missing: file.missing, max: file.max } };

  const byName = new Map();
  for (const u of roster) {
    for (const k of [u.username, u.nickname, u.display_name, u.full_name]) {
      if (k && !byName.has(norm(k))) byName.set(norm(k), u.username);
    }
  }
  const deptByName = new Map();
  for (const d of DEPARTMENTS) for (const k of [d.key, d.th, d.en]) if (k) deptByName.set(norm(k), d.key);
  deptByName.set('ทั้งฝ่าย', department);

  const results = [];
  const toAdd = [];
  for (const { line, values } of file.rows) {
    const title = values.title.slice(0, 200);
    const on = readDate(values.date);
    const endOn = values.end_date ? readDate(values.end_date) : null;
    const at = readTime(values.start);
    const to = readTime(values.end);
    let reason = null;
    if (!title) reason = 'TITLE_REQUIRED';
    else if (!on) reason = 'BAD_DATE';
    else if (values.end_date && !endOn) reason = 'BAD_DATE';
    else if (endOn && endOn < on) reason = 'ENDS_BEFORE_START';
    else if (at === null || to === null) reason = 'BAD_TIME';
    else if (at && to && (!endOn || endOn === on) && minutes(to) <= minutes(at)) reason = 'ENDS_BEFORE_IT_STARTS';

    const people = [];
    const unknownPeople = [];
    for (const p of splitList(values.tag_people)) {
      const u = byName.get(norm(p).replace(/^@/, ''));
      if (u) { if (!people.includes(u)) people.push(u); } else unknownPeople.push(p);
    }
    const departments = [];
    const unknownDepts = [];
    for (const d of splitList(values.tag_departments)) {
      const k = deptByName.get(norm(d));
      if (k) { if (!departments.includes(k)) departments.push(k); } else unknownDepts.push(d);
    }
    if (!reason && unknownPeople.length) reason = 'UNKNOWN_PEOPLE';
    if (!reason && unknownDepts.length) reason = 'UNKNOWN_DEPARTMENTS';
    if (reason) {
      results.push({ line, title, status: 'error', reason,
        ...(unknownPeople.length ? { unknownPeople } : {}), ...(unknownDepts.length ? { unknownDepts } : {}) });
      continue;
    }

    const allDay = !at;
    const [dup] = await sql`
      SELECT 1 FROM events WHERE dept_cal = ${department} AND title = ${title} AND starts_on = ${on}::date
         AND coalesce(starts_at, '') = ${allDay ? '' : at} LIMIT 1`;
    if (dup || toAdd.some((x) => x.title === title && x.on === on && x.at === at)) {
      results.push({ line, title, status: 'exists' });
      continue;
    }
    toAdd.push({ title, on, endOn: endOn && endOn !== on ? endOn : null, at, to, allDay,
      place: values.place.slice(0, 200), description: values.description.slice(0, 4000), people, departments });
    results.push({ line, title, status: 'ok', on, at, people, departments });
  }

  if (!dryRun) for (const a of toAdd) await insert(a);
  return { status: 200, body: summary(results, dryRun) };
}
