import { DEPARTMENTS } from './departments.js';
import { canPostTo } from './feed.js';
import { parseDate, parseTime, sayDate, matchPerson } from './linecmd.js';
import { addDays } from './schedule.js';
import { CANCEL } from './lineflow.js';
import {
  INK, FAINT, LINE_GREY, PAPER, SHEET, ACCENT, PRIORITY_TH,
  line, box, memoRow, paperHeader, bubble, flex,
} from './lineflex.js';

/**
 * Adding a task in LINE, as one card instead of eleven questions.
 *
 * The old way asked one thing at a time and every answer went into the chat
 * as a message: a task took about twenty bubbles. Here the person types one
 * thing, the name of the task, and gets back a draft already filled in with
 * sensible answers (due in a week, theirs, their own ฝ่าย, ordinary priority,
 * the usual reminders). Each line of the card is a button: the date opens
 * LINE's own calendar, people and departments open a short list to tap, and
 * priority is four boxes in a row. "สร้างงาน" saves it. Every tap is a
 * postback, so the chat stays clean, and the card comes back redrawn.
 *
 * Typed text still works while a draft is open: a name toggles that person,
 * a date sets the due date, a time sets the time, ยกเลิก ends it, and anything
 * else becomes the description. Pure functions only, so all of it is tested
 * without LINE.
 */

export const NOTIFY_PRESETS = [
  { value: '7d,24h,due', label: '7 วัน + 1 วัน + วันครบกำหนด' },
  { value: 'created,7d,24h,due', label: 'ครบทุกแบบ' },
  { value: 'due', label: 'เฉพาะวันครบกำหนด' },
  { value: '', label: 'ไม่ต้องแจ้งเตือน' },
];
const PRIORITIES = ['low', 'medium', 'high', 'highest'];
const PRIO_SHORT = { low: 'ต่ำ', medium: 'ปกติ', high: 'ด่วน', highest: 'ด่วนมาก' };
const PEOPLE_PER_PAGE = 8;

export const draftData = (verb, value = '') => `draft:${verb}${value === '' ? '' : ':' + value}`;

/** A fresh draft with the answers most tasks want. */
export function newDraft(me, today) {
  return {
    title: '',
    description: '',
    dueDate: addDays(today, 7),
    dueTime: '',
    assignees: [me.username],
    priority: 'medium',
    status: 'todo',
    department: me.department || null,
    scope: 'none',
    notify: NOTIFY_PRESETS[0].value,
  };
}

const deptName = (key) => (DEPARTMENTS.find((d) => d.key === key) || {}).th || key || '—';
const personName = (people, u) => {
  const p = people.find((x) => x.username === u);
  return p ? (p.nickname || p.display_name || u) : u;
};
const notifyLabel = (value) => (NOTIFY_PRESETS.find((p) => p.value === value) || { label: value }).label;

/** One tappable line: label at left, value, and a chevron. */
const row = (label, value, action, { strong = false } = {}) => box('horizontal', [
  line(label, { size: 'xs', color: FAINT, flex: 3, wrap: false }),
  line(value, { size: 'sm', flex: 7, weight: strong ? 'bold' : 'regular' }),
  line('แก้', { size: 'xxs', color: ACCENT, flex: 0, align: 'end', wrap: false }),
], {
  paddingTop: '10px', paddingBottom: '10px', spacing: 'sm', alignItems: 'center', action,
});

const rule = () => ({ type: 'separator', color: LINE_GREY });

/** The draft, drawn. */
export function draftBubble(draft, { people = [], today, note = '' }) {
  const due = draft.dueDate ? sayDate(draft.dueDate, today) : 'ไม่มีกำหนด';
  const who = (draft.assignees || []).map((u) => personName(people, u));

  const prioRow = box('vertical', [
    line('ความด่วน', { size: 'xs', color: FAINT }),
    box('horizontal', PRIORITIES.map((k) => box('vertical', [
      line(PRIO_SHORT[k], {
        size: 'xs', align: 'center', wrap: false,
        weight: draft.priority === k ? 'bold' : 'regular',
        color: draft.priority === k ? PAPER : INK,
      }),
    ], {
      flex: 1, cornerRadius: '4px', paddingTop: '6px', paddingBottom: '6px',
      backgroundColor: draft.priority === k ? (k === 'high' || k === 'highest' ? '#A24600' : INK) : SHEET,
      borderWidth: '1px', borderColor: draft.priority === k ? (k === 'high' || k === 'highest' ? '#A24600' : INK) : LINE_GREY,
      action: { type: 'postback', label: PRIO_SHORT[k], data: draftData('prio', k) },
    })), { spacing: 'sm', margin: 'sm' }),
  ], { paddingTop: '10px', paddingBottom: '10px' });

  const body = box('vertical', [
    row('กำหนดส่ง', due, {
      type: 'datetimepicker', label: 'เลือกวัน', data: draftData('due'), mode: 'date',
      ...(draft.dueDate ? { initial: draft.dueDate } : {}),
    }, { strong: true }),
    rule(),
    row('เวลา', draft.dueTime ? `${draft.dueTime} น.` : 'ไม่ระบุ', {
      type: 'datetimepicker', label: 'เลือกเวลา', data: draftData('time'), mode: 'time',
      ...(draft.dueTime ? { initial: draft.dueTime } : {}),
    }),
    rule(),
    row('ผู้รับผิดชอบ', who.length ? who.join(', ') : 'ยังไม่มี',
      { type: 'postback', label: 'เลือกคน', data: draftData('people', 0) }),
    rule(),
    row('ฝ่าย', draft.department ? deptName(draft.department) : 'ไม่ระบุ',
      { type: 'postback', label: 'เลือกฝ่าย', data: draftData('dept') }),
    rule(),
    prioRow,
    rule(),
    row('แจ้งเตือน', notifyLabel(draft.notify),
      { type: 'postback', label: 'เปลี่ยน', data: draftData('notify') }),
    rule(),
    box('vertical', [
      line('รายละเอียด', { size: 'xs', color: FAINT }),
      line(draft.description || 'พิมพ์ข้อความส่งมาได้เลย จะใส่เป็นรายละเอียดให้ค่ะ',
        { size: 'sm', color: draft.description ? INK : FAINT, margin: 'xs' }),
    ], { paddingTop: '10px' }),
  ], { paddingAll: '14px', paddingTop: '4px', spacing: 'none' });

  const header = paperHeader(
    memoRow(['ร่างงานใหม่', draft.department ? deptName(draft.department) : null]),
    draft.title || 'งานใหม่',
    [note
      ? line(note, { size: 'xs', color: INK, weight: 'bold', margin: 'xs' })
      : line('แตะแต่ละบรรทัดเพื่อแก้ แล้วกด สร้างงาน', { size: 'xs', color: FAINT, margin: 'xs' })],
  );

  const footer = box('vertical', [
    { type: 'button', style: 'primary', height: 'sm', color: ACCENT,
      action: { type: 'postback', label: 'สร้างงาน', data: draftData('save'), displayText: 'สร้างงาน' } },
    { type: 'button', style: 'link', height: 'sm', color: FAINT,
      action: { type: 'postback', label: 'ยกเลิก', data: draftData('cancel'), displayText: 'ยกเลิก' } },
  ], { paddingAll: '8px', spacing: 'xs' });

  return bubble(header, body, footer);
}

/** The people list: those in my ฝ่าย first, then everyone, a page at a time. */
export function peopleOrder(people, me) {
  const mine = new Set([me.department, ...(me.departments || [])].filter(Boolean));
  const near = [];
  const far = [];
  for (const u of people) {
    if (u.username === me.username) continue;
    ((u.departments || []).some((d) => mine.has(d)) ? near : far).push(u);
  }
  return [people.find((u) => u.username === me.username), ...near, ...far].filter(Boolean);
}

export function peopleBubble(draft, { people = [], me, page = 0 }) {
  const ordered = peopleOrder(people, me);
  const pages = Math.max(1, Math.ceil(ordered.length / PEOPLE_PER_PAGE));
  const at = Math.min(Math.max(0, page), pages - 1);
  const slice = ordered.slice(at * PEOPLE_PER_PAGE, at * PEOPLE_PER_PAGE + PEOPLE_PER_PAGE);
  const chosen = new Set(draft.assignees || []);

  const rows = [];
  slice.forEach((u, i) => {
    if (i) rows.push(rule());
    const on = chosen.has(u.username);
    rows.push(box('horizontal', [
      box('vertical', [line(on ? '✓' : ' ', { size: 'xs', color: PAPER, align: 'center', weight: 'bold', wrap: false })], {
        width: '20px', height: '20px', cornerRadius: '4px', flex: 0, justifyContent: 'center',
        backgroundColor: on ? ACCENT : PAPER, borderWidth: '1px', borderColor: on ? ACCENT : '#8A847D',
      }),
      box('vertical', [
        line(u.nickname || u.display_name || u.username, { size: 'sm', weight: on ? 'bold' : 'regular', wrap: false }),
        ...(u.display_name && u.nickname ? [line(u.display_name, { size: 'xxs', color: FAINT, wrap: false })] : []),
      ], { flex: 1 }),
    ], {
      spacing: 'md', alignItems: 'center', paddingTop: '9px', paddingBottom: '9px',
      action: { type: 'postback', label: 'เลือก', data: draftData('who', `${at}:${u.username}`) },
    }));
  });

  const header = paperHeader(
    memoRow(['เลือกผู้รับผิดชอบ', `หน้า ${at + 1}/${pages}`]),
    draft.title || 'งานใหม่',
    [line(`เลือกแล้ว ${chosen.size} คน · พิมพ์ชื่อเพื่อค้นหาก็ได้ค่ะ`, { size: 'xs', color: FAINT, margin: 'xs' })],
  );
  const body = box('vertical', rows.length ? rows : [line('ไม่มีรายชื่อค่ะ', { color: FAINT })],
    { paddingAll: '14px', paddingTop: '4px' });
  const buttonsRow = [
    { type: 'button', style: 'primary', height: 'sm', color: ACCENT,
      action: { type: 'postback', label: 'เลือกเสร็จแล้ว', data: draftData('show') } },
  ];
  if (pages > 1) {
    buttonsRow.push({ type: 'button', style: 'secondary', height: 'sm',
      action: { type: 'postback', label: at + 1 < pages ? 'คนอื่น ๆ' : 'กลับหน้าแรก',
        data: draftData('people', at + 1 < pages ? at + 1 : 0) } });
  }
  return bubble(header, body, box('vertical', buttonsRow, { paddingAll: '8px', spacing: 'xs' }));
}

/** The departments this person may file work under. */
export function deptBubble(draft, { me }) {
  const allowed = DEPARTMENTS.filter((d) => canPostTo(me, d.key)).slice(0, 14);
  const rows = [];
  allowed.forEach((d, i) => {
    if (i) rows.push(rule());
    const on = draft.department === d.key;
    rows.push(box('horizontal', [
      line(d.th, { size: 'sm', weight: on ? 'bold' : 'regular', flex: 1 }),
      ...(on ? [line('เลือกอยู่', { size: 'xxs', color: ACCENT, flex: 0, wrap: false })] : []),
    ], {
      paddingTop: '9px', paddingBottom: '9px', alignItems: 'center',
      action: { type: 'postback', label: 'เลือก', data: draftData('dept', d.key) },
    }));
  });
  const header = paperHeader(memoRow(['เลือกฝ่าย']), draft.title || 'งานใหม่');
  const body = box('vertical', rows.length ? rows : [line('ไม่มีฝ่ายที่สร้างงานได้ค่ะ', { color: FAINT })],
    { paddingAll: '14px', paddingTop: '4px' });
  const footer = box('vertical', [{ type: 'button', style: 'secondary', height: 'sm',
    action: { type: 'postback', label: 'กลับไปที่ร่าง', data: draftData('show') } }], { paddingAll: '8px' });
  return bubble(header, body, footer);
}

/**
 * One tap on the card. `arg` is the postback's value, or the date/time LINE's
 * picker returned. Returns the new draft and what to show next.
 */
export function applyTap(draft, verb, arg, { me, people = [] }) {
  const d = { ...draft, assignees: (draft.assignees || []).slice() };
  switch (verb) {
    case 'due':
      if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) d.dueDate = arg;
      return { draft: d, view: 'card' };
    case 'time':
      if (/^\d{2}:\d{2}$/.test(arg)) d.dueTime = arg;
      return { draft: d, view: 'card' };
    case 'prio':
      if (PRIORITIES.includes(arg)) d.priority = arg;
      return { draft: d, view: 'card' };
    case 'notify': {
      const at = NOTIFY_PRESETS.findIndex((p) => p.value === d.notify);
      d.notify = NOTIFY_PRESETS[(at + 1) % NOTIFY_PRESETS.length].value;
      return { draft: d, view: 'card' };
    }
    case 'people':
      return { draft: d, view: 'people', page: Number(arg) || 0 };
    case 'who': {
      const [page, username] = String(arg).split(/:(.*)/s);
      if (people.some((p) => p.username === username)) {
        const i = d.assignees.indexOf(username);
        if (i >= 0) d.assignees.splice(i, 1); else d.assignees.push(username);
      }
      return { draft: d, view: 'people', page: Number(page) || 0 };
    }
    case 'dept':
      if (!arg) return { draft: d, view: 'dept' };
      if (DEPARTMENTS.some((x) => x.key === arg) && canPostTo(me, arg)) d.department = arg;
      return { draft: d, view: 'card' };
    case 'show':
      return { draft: d, view: 'card' };
    case 'save':
      return { draft: d, save: true };
    case 'cancel':
      return { draft: d, cancel: true };
    default:
      return { draft: d, view: 'card' };
  }
}

/** Something typed while a draft is open. */
export function applyText(draft, input, { people = [], today }) {
  const typed = String(input || '').trim();
  const d = { ...draft, assignees: (draft.assignees || []).slice() };
  if (CANCEL.includes(typed.toLowerCase())) return { draft: d, cancel: true };
  if (!d.title) {
    d.title = typed.slice(0, 200);
    return { draft: d, view: 'card' };
  }
  if (typed === 'สร้างงาน' || typed === 'บันทึก') return { draft: d, save: true };
  const date = typed.length <= 20 ? parseDate(typed, today) : null;
  if (date) { d.dueDate = date; return { draft: d, view: 'card', note: 'ตั้งกำหนดส่งแล้วค่ะ' }; }
  const time = typed.length <= 8 ? parseTime(typed) : null;
  if (time) { d.dueTime = time; return { draft: d, view: 'card', note: 'ตั้งเวลาแล้วค่ะ' }; }
  const person = typed.length <= 40 ? matchPerson(typed.replace(/^@/, ''), people) : null;
  if (person) {
    const i = d.assignees.indexOf(person.username);
    if (i >= 0) d.assignees.splice(i, 1); else d.assignees.push(person.username);
    return { draft: d, view: 'card', note: `${i >= 0 ? 'เอาออก' : 'เพิ่ม'} ${person.nickname || person.display_name || person.username} แล้วค่ะ` };
  }
  d.description = (d.description ? d.description + '\n' : '') + typed.slice(0, 2000);
  return { draft: d, view: 'card', note: 'ใส่เป็นรายละเอียดแล้วค่ะ' };
}

/** The message for a view: the card, the people list or the department list. */
export function draftMessage(result, context) {
  const { draft } = result;
  if (result.view === 'people') {
    return flex(`เลือกผู้รับผิดชอบ: ${draft.title}`, peopleBubble(draft, { ...context, page: result.page || 0 }), ['ยกเลิก']);
  }
  if (result.view === 'dept') return flex(`เลือกฝ่าย: ${draft.title}`, deptBubble(draft, context), ['ยกเลิก']);
  return flex(`ร่างงาน: ${draft.title}${result.note ? ' · ' + result.note : ''}`,
    draftBubble(draft, { ...context, note: result.note || '' }), ['สร้างงาน', 'ยกเลิก']);
}

export { PRIORITY_TH };
