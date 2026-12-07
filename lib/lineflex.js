/**
 * LINE messages people can actually read on a phone.
 *
 * Everything the bot said used to be one block of plain text. On a 5-inch
 * screen, a list of ten tasks written that way is a wall — nothing stands out,
 * the deadline and the title run together, and acting on item 3 means counting
 * lines. Flex messages let a message have the shape of what it describes: a
 * document gets a progress bar and its steps, a task list gets one row per
 * task with the urgent ones coloured.
 *
 * Kept as plain builders with no network and no database, so every layout here
 * can be checked in a test rather than by looking at a phone.
 *
 * Two rules the whole file follows. Colours carry meaning and are never the
 * only carrier — the same state is always in words too, because a third of
 * people cannot rely on a red/green distinction and a screenshot in a group
 * chat loses it anyway. And nothing is truncated to make a layout fit: LINE's
 * own limits are respected by sending fewer rows, not shorter ones.
 */

/**
 * The committee's office, in Flex: white paper, ink text, hairline rules, one
 * Chula pink for the action, and status printed as a dot beside a word — the
 * same world as the website (see DESIGN.md). No coloured header bands.
 */
const INK = '#1B1917';
const FAINT = '#69635D';
const LINE_GREY = '#E2DED8';
const PAPER = '#FFFFFF';
const SHEET = '#F8F6F3';
const ACCENT = '#C8306F';
const RAIL = '#33121F';

/** State colours, as print inks, in the same order the work moves. */
export const STATE_COLOUR = {
  waiting: '#6E6973',
  doing: '#2A5DB0',
  approving: '#A86400',
  secretary: '#2A5DB0',
  done: '#1B7A4C',
  sent: '#1B7A4C',
  rejected: '#B3261E',
  overdue: '#B3261E',
  today: '#A24600',
};

const PRIORITY_COLOUR = {
  highest: '#B3261E',
  high: '#A24600',
  medium: FAINT,
  low: FAINT,
};

const PRIORITY_TH = {
  highest: 'ด่วนที่สุด', high: 'ด่วน', medium: 'ปานกลาง', low: 'ไม่เร่ง',
};

const clip = (value, max) => String(value ?? '').slice(0, max);

/** LINE rejects an empty text node outright, so nothing here may render one. */
const line = (value, extra = {}) => ({
  type: 'text', text: clip(value, 300) || ' ', size: 'sm', color: INK, wrap: true, ...extra,
});

const separator = () => ({ type: 'separator', color: LINE_GREY, margin: 'md' });

/** A status: a small round dot in its ink, then the word. */
const dot = (colour, size = '8px') => ({
  type: 'box', layout: 'vertical', contents: [{ type: 'filler' }],
  width: size, height: size, cornerRadius: '4px', backgroundColor: colour, flex: 0,
});
const statusLine = (label, colour, extra = {}) => ({
  type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center',
  contents: [dot(colour), line(label, { size: 'sm', weight: 'bold', flex: 0, wrap: false })], ...extra,
});

/**
 * The memo row a บันทึกข้อความ opens with: number · unit · date, small and
 * grey, above the title. Empty parts are dropped.
 */
const memoRow = (left, right) => ({
  type: 'box', layout: 'horizontal', spacing: 'sm',
  contents: [
    line(left.filter(Boolean).join('  ·  ') || ' ', { size: 'xxs', color: FAINT, flex: 1, wrap: false }),
    ...(right ? [line(right, { size: 'xxs', color: FAINT, align: 'end', flex: 0, wrap: false })] : []),
  ],
});

/**
 * The rubber stamp: a double-ruled box with the word, for a record that is
 * finished (เสร็จแล้ว, ลงนามแล้ว). Flex cannot rotate, so it is drawn square.
 */
export const stamp = (word, colour = STATE_COLOUR.done) => ({
  type: 'box', layout: 'vertical', flex: 0,
  borderWidth: '2px', borderColor: colour, cornerRadius: '4px', paddingAll: '2px',
  contents: [{
    type: 'box', layout: 'vertical', borderWidth: '1px', borderColor: colour, cornerRadius: '2px',
    paddingStart: '10px', paddingEnd: '10px', paddingTop: '2px', paddingBottom: '2px',
    contents: [line(word, { size: 'sm', weight: 'bold', color: colour, wrap: false, align: 'center' })],
  }],
});

/** A white header: memo row, title, then whatever sits under it. */
const paperHeader = (memo, title, under = []) => ({
  type: 'box', layout: 'vertical', paddingAll: '14px', paddingBottom: '12px', spacing: 'none',
  backgroundColor: PAPER,
  contents: [memo, line(title, { weight: 'bold', size: 'lg', margin: 'sm' }), ...under],
});

/**
 * A three-part progress bar, like the one on the fault-reporting apps people
 * here already use: filled for what has happened, pale for what has not, with
 * the stage names underneath so the picture is never the only thing saying
 * where a document is.
 */
export function progressBar(stages, colour) {
  return {
    type: 'box',
    layout: 'vertical',
    margin: 'md',
    contents: [
      {
        type: 'box',
        layout: 'horizontal',
        spacing: 'xs',
        contents: stages.map((s) => ({
          type: 'box',
          layout: 'vertical',
          height: '6px',
          backgroundColor: s.done ? colour : LINE_GREY,
          cornerRadius: '3px',
          contents: [{ type: 'filler' }],
        })),
      },
      {
        type: 'box',
        layout: 'horizontal',
        margin: 'sm',
        contents: stages.map((s, i) => ({
          type: 'text',
          text: clip(s.label, 20),
          size: 'xxs',
          color: s.current ? colour : FAINT,
          weight: s.current ? 'bold' : 'regular',
          align: i === 0 ? 'start' : i === stages.length - 1 ? 'end' : 'center',
          wrap: false,
        })),
      },
    ],
  };
}

/**
 * One document, in full: where it is, who has it, what each person did and
 * when, and the buttons for whatever this reader is allowed to do next.
 */
export function documentBubble({
  title, stage, stageLabel, priority, recipient, uploader, steps = [],
  link, actions = [], number = null,
}) {
  const colour = STATE_COLOUR[stage] || STATE_COLOUR.waiting;

  const header = paperHeader(
    memoRow(['เอกสาร', number ? `ที่ ${number}` : null],
      priority && priority !== 'medium' ? (PRIORITY_TH[priority] || priority) : null),
    title,
    [{
      type: 'box', layout: 'horizontal', margin: 'md', alignItems: 'center',
      contents: [
        statusLine(stageLabel, colour, { flex: 1 }),
        ...(stage === 'sent' || stage === 'done' ? [stamp(stage === 'sent' ? 'ลงนามแล้ว' : 'อนุมัติแล้ว')] : []),
      ],
    }],
  );

  const body = {
    type: 'box',
    layout: 'vertical',
    paddingAll: '12px',
    spacing: 'sm',
    contents: [
      progressBar([
        { label: 'ส่งเรื่อง', done: true },
        { label: 'ลงนาม', done: stage !== 'rejected', current: stage === 'approving' },
        { label: 'ส่งให้ผู้รับ', done: stage === 'sent', current: stage === 'secretary' },
      ], colour),
      separator(),
    ],
  };

  if (recipient) body.contents.push(field('ถึง', recipient));
  if (uploader) body.contents.push(field('ผู้ส่ง', uploader));

  /**
   * The steps, each with its own dot. Whoever the document is waiting on is
   * the one fact a person opens this message for, so their row is bold and
   * everything already done is greyed — the eye lands on the live one.
   */
  if (steps.length) {
    body.contents.push(separator());
    for (const step of steps) {
      const stepColour = step.state === 'approved' ? STATE_COLOUR.done
        : step.state === 'rejected' ? STATE_COLOUR.rejected
        : step.current ? colour : FAINT;

      body.contents.push({
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        margin: 'sm',
        contents: [
          { type: 'box', layout: 'vertical', flex: 0, paddingTop: '6px',
            contents: [dot(step.state === 'approved' || step.state === 'rejected' || step.current ? stepColour : LINE_GREY)] },
          {
            type: 'box',
            layout: 'vertical',
            contents: [
              line(step.label + (step.who ? ` · ${step.who}` : ''),
                { size: 'sm', weight: step.current ? 'bold' : 'regular', color: stepColour }),
              ...(step.when ? [line(step.when, { size: 'xxs', color: FAINT })] : []),
              ...(step.comment ? [line(`“${step.comment}”`, { size: 'xxs', color: FAINT })] : []),
            ],
          },
        ],
      });
    }
  }

  return bubble(header, body, buttons(actions, link));
}

const field = (label, value) => ({
  type: 'box',
  layout: 'baseline',
  spacing: 'sm',
  contents: [
    line(label, { flex: 2, color: FAINT, size: 'xs' }),
    line(value, { flex: 5, size: 'sm' }),
  ],
});

/**
 * A list — of tasks, of documents, of anything with a state and a date.
 *
 * One row each, with the marker and the date on the same line as the title, so
 * ten of them can be taken in at a glance instead of read.
 */
export function listBubble({
  title, subtitle, rows = [], link, linkLabel, actions = [], empty = 'ไม่มีรายการค่ะ',
}) {
  const header = {
    type: 'box',
    layout: 'vertical',
    paddingAll: '14px',
    paddingBottom: '10px',
    backgroundColor: PAPER,
    contents: [
      line(title, { weight: 'bold', size: 'md' }),
      ...(subtitle ? [line(subtitle, { size: 'xs', color: FAINT, margin: 'xs' })] : []),
    ],
  };

  const body = {
    type: 'box',
    layout: 'vertical',
    paddingAll: '12px',
    spacing: 'sm',
    contents: rows.length
      ? rows.map((row, i) => ({
          type: 'box',
          layout: 'vertical',
          spacing: 'none',
          margin: i ? 'md' : 'none',
          /**
           * A row is a button when it has somewhere to go: tapping a task in
           * the list opens its full card, instead of the person having to
           * type "ดู 3". `say` rows send a plain message — used inside a
           * conversation that is waiting for a number — and `data` rows a
           * postback, which keeps the chat history free of commands.
           */
          ...(row.data ? { action: { type: 'postback', label: 'ดู', data: clip(row.data, 300), displayText: row.say || undefined } }
            : row.say ? { action: { type: 'message', label: 'ดู', text: clip(row.say, 300) } } : {}),
          contents: [
            {
              type: 'box',
              layout: 'baseline',
              spacing: 'sm',
              contents: [
                line(`${row.number ?? i + 1}.`, { flex: 0, color: FAINT, size: 'xs', wrap: false }),
                line(row.title, { flex: 5, size: 'sm', weight: 'bold' }),
                ...(row.data || row.say ? [line('›', { flex: 0, color: FAINT, size: 'sm' })] : []),
              ],
            },
            ...(row.meta
              ? [line(row.meta, {
                  size: 'xxs',
                  color: row.state ? (STATE_COLOUR[row.state] || FAINT) : FAINT,
                  margin: 'xs',
                })]
              : []),
          ],
        }))
      : [line(empty, { color: FAINT })],
  };

  // A card that is only an announcement — a notification, say — has its whole
  // message in the header, and a body saying "nothing here" would be a lie.
  const hasBody = rows.length || empty !== null;
  return bubble(header, hasBody ? body : null, buttons(actions, link, linkLabel));
}

// ---------------------------------------------------------------------------
// Cards for one task, one event, one meeting
// ---------------------------------------------------------------------------

/** The five statuses a task moves through, with their colours. */
export const TASK_STEPS = [
  { key: 'todo', label: 'ยังไม่เริ่ม', short: 'รับงาน', colour: '#6E6973' },
  { key: 'doing', label: 'กำลังทำ', short: 'กำลังทำ', colour: '#2A5DB0' },
  { key: 'review', label: 'รอตรวจ', short: 'รอตรวจ', colour: '#A86400' },
  { key: 'feedback', label: 'ตรวจแล้ว', short: 'ตรวจแล้ว', colour: '#6F45C0' },
  { key: 'done', label: 'เสร็จแล้ว', short: 'เสร็จ', colour: '#1B7A4C' },
];

/** The next step forward from each status, as the button that takes it. */
export const NEXT_STEP = {
  todo: { to: 'doing', label: 'เริ่มทำ' },
  doing: { to: 'review', label: 'ส่งตรวจ' },
  review: { to: 'feedback', label: 'ตรวจแล้ว' },
  feedback: { to: 'done', label: 'ปิดงาน' },
};

const box = (layout, contents, extra = {}) => ({ type: 'box', layout, contents, ...extra });
const CLEAR = '#FFFFFF00';
const filler = () => ({ type: 'filler' });

/**
 * A bar filled to a percentage.
 *
 * Real proportions, not three fixed segments: "2 of 7 sub-tasks done" draws
 * 29% of the bar. The number is always written beside it, so the bar is never
 * the only thing saying how far along something is.
 */
export function percentBar(percent, colour, height = '8px') {
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  // Nothing done is an empty track, not a 0%-wide box LINE may refuse.
  const fill = pct
    ? [box('vertical', [filler()], {
        width: `${Math.max(pct, 4)}%`, height, backgroundColor: colour, cornerRadius: '4px',
      })]
    : [filler()];
  return box('vertical', fill, { height, backgroundColor: LINE_GREY, cornerRadius: '4px', margin: 'sm' });
}

/**
 * The status tracker, the way Traffy Fondue draws a report's progress: a dot
 * for every stage joined by a line, everything up to now filled in, the stage
 * it is at drawn as a ring, and the name of each stage underneath its dot.
 *
 * Built as five equal columns — each one a dot with half a line either side —
 * so every label sits exactly under its own dot whatever the width of the
 * phone. A row of dots and lines with labels in a separate row drifts apart.
 */
export function stepTracker(status) {
  const at = Math.max(0, TASK_STEPS.findIndex((s) => s.key === status));
  const colour = TASK_STEPS[at].colour;
  return box('horizontal', TASK_STEPS.map((step, i) => {
    const reached = i <= at;
    const current = i === at;
    // LINE takes colours as hex only — "transparent" gets the whole message
    // refused — so the outer half-lines are a fully transparent hex instead.
    const lineLeft = i === 0 ? CLEAR : (i <= at ? colour : LINE_GREY);
    const lineRight = i === TASK_STEPS.length - 1 ? CLEAR : (i < at ? colour : LINE_GREY);
    const dot = box('vertical', [
      line(reached && !current ? '✓' : ' ', {
        size: 'xxs', color: PAPER, align: 'center', weight: 'bold', wrap: false,
      }),
    ], {
      width: '20px', height: '20px', cornerRadius: '10px', justifyContent: 'center', alignItems: 'center',
      backgroundColor: current ? PAPER : (reached ? colour : LINE_GREY),
      ...(current ? { borderWidth: '4px', borderColor: colour } : {}),
      flex: 0,
    });
    return box('vertical', [
      box('horizontal', [
        box('vertical', [filler()], { height: '3px', backgroundColor: lineLeft, flex: 1 }),
        dot,
        box('vertical', [filler()], { height: '3px', backgroundColor: lineRight, flex: 1 }),
      ], { alignItems: 'center', height: '20px' }),
      line(step.short, {
        size: 'xxs', align: 'center', wrap: false, margin: 'sm',
        color: current ? colour : (reached ? INK : FAINT), weight: current ? 'bold' : 'regular',
      }),
    ], { flex: 1 });
  }), { margin: 'md' });
}

/** A small rounded label — status, priority, overdue. */
const pill = (text, colour) => box('vertical', [
  line(text, { size: 'xxs', weight: 'bold', color: colour, wrap: false, align: 'center' }),
], {
  backgroundColor: PAPER, borderWidth: '1px', borderColor: colour, cornerRadius: '4px',
  paddingStart: '7px', paddingEnd: '7px', paddingTop: '1px', paddingBottom: '1px', flex: 0,
});

const sectionTitle = (text) => line(text, { size: 'xs', color: FAINT, weight: 'bold', margin: 'lg' });

/**
 * One task, in full — what somebody gets when they ask about a task.
 *
 * Header: the status as a colour, the code, the title. Then the tracker, so
 * "where is it" is answered before a word is read; then how far along the
 * sub-tasks are as a bar with a count; then the facts; then a button for the
 * next step, offered only to somebody allowed to take it.
 *
 * `due` is the deadline already worded ("พรุ่งนี้ 18:00 น."), and `dueState`
 * one of overdue/today/null, worked out by the caller who knows what day it
 * is — a builder that read the clock could not be tested.
 */
const ROLE_TH = {
  named: 'คุณรับผิดชอบ',
  part: 'คุณรับผิดชอบงานย่อย',
  dept: 'ได้รับผ่านฝ่าย',
  watch: 'ติดตามอยู่ · ดูอย่างเดียว',
};

export function taskBubble({
  code, title, status, priority, due, dueState, overdueBy = 0,
  people = [], morePeople = 0, department, unit, description,
  parts = { done: 0, total: 0 }, files = 0, createdBy, updated,
  link, canMove = false, id, viewers = 0, role = null, dueDate = null,
}) {
  const step = TASK_STEPS.find((s) => s.key === status) || TASK_STEPS[0];
  const at = TASK_STEPS.indexOf(step);
  const percent = Math.round((at / (TASK_STEPS.length - 1)) * 100);

  const header = paperHeader(
    memoRow([code ? `ที่ ${code}` : 'งาน', department]),
    title,
    [
      box('horizontal', [
        statusLine(step.label, step.colour, { flex: 1 }),
        ...(status === 'done' ? [stamp('เสร็จแล้ว')] : []),
      ], { margin: 'md', alignItems: 'center' }),
      ...((priority && priority !== 'medium') || dueState === 'overdue' || ROLE_TH[role] ? [box('horizontal', [
        // What this task is to the person reading it: theirs, their
        // department's, or one they only follow.
        ...(ROLE_TH[role] ? [pill(ROLE_TH[role], FAINT, true)] : []),
        ...(priority && priority !== 'medium'
          ? [pill(PRIORITY_TH[priority] || priority, PRIORITY_COLOUR[priority] || INK, true)] : []),
        ...(dueState === 'overdue'
          ? [pill(`เลยกำหนด ${overdueBy} วัน`, STATE_COLOUR.overdue, true)] : []),
        filler(),
      ], { spacing: 'sm', margin: 'md' })] : []),
    ],
  );

  const body = box('vertical', [
    box('horizontal', [
      line('ความคืบหน้า', { size: 'xs', color: FAINT, weight: 'bold', flex: 1 }),
      line(`${percent}%`, { size: 'sm', color: step.colour, weight: 'bold', align: 'end', flex: 0 }),
    ]),
    stepTracker(status),
  ], { paddingAll: '14px', spacing: 'sm' });

  // Sub-tasks: a real proportion, with the count beside it.
  if (parts.total) {
    const partsPct = (parts.done / parts.total) * 100;
    body.contents.push(separator());
    body.contents.push(box('horizontal', [
      line('งานย่อย', { size: 'xs', color: FAINT, weight: 'bold', flex: 1 }),
      line(`${parts.done}/${parts.total} เสร็จ`, { size: 'xs', color: INK, align: 'end', flex: 0, weight: 'bold' }),
    ], { margin: 'md' }));
    body.contents.push(percentBar(partsPct, STATE_COLOUR.done));
  }

  body.contents.push(separator());
  const facts = [];
  if (due) {
    facts.push(field('กำหนดส่ง', due));
    if (dueState) {
      facts[facts.length - 1].contents[1].color = STATE_COLOUR[dueState] || INK;
      facts[facts.length - 1].contents[1].weight = 'bold';
    }
  }
  if (people.length) facts.push(field('ผู้รับผิดชอบ', people.join(', ') + (morePeople ? ` และอีก ${morePeople} คน` : '')));
  if (department) facts.push(field('ฝ่าย', department + (unit ? ` · ${unit}` : '')));
  if (viewers) facts.push(field('ผู้ติดตาม', `${viewers} คน`));
  if (files) facts.push(field('ไฟล์งาน', `${files} ไฟล์`));
  if (createdBy) facts.push(field('มอบหมายโดย', createdBy));
  if (updated) facts.push(field('อัปเดตล่าสุด', updated));
  facts.forEach((f, i) => { if (i) f.margin = 'sm'; body.contents.push(f); });
  if (!facts.length) body.contents.push(line('ยังไม่มีรายละเอียด', { size: 'xs', color: FAINT }));
  else body.contents[body.contents.length - facts.length].margin = 'md';

  if (description) {
    body.contents.push(sectionTitle('รายละเอียด'));
    body.contents.push(line(clip(description, 280) + (description.length > 280 ? '…' : ''), { size: 'sm', margin: 'xs' }));
  }

  const next = NEXT_STEP[status];
  const actions = canMove && next && id ? [{
    label: next.label, data: `task:status:${id}:${next.to}`, style: 'primary',
    colour: ACCENT,
    say: `${title} → ${(TASK_STEPS.find((s) => s.key === next.to) || {}).label}`,
  }] : [];
  // เลื่อนกำหนด opens LINE's own calendar: a date is tapped, never typed.
  if (canMove && id && status !== 'done') {
    actions.push({ label: 'เลื่อนกำหนด', data: `task:due:${id}`, picker: 'date', initial: dueDate });
  }
  if (canMove && id && status !== 'todo') {
    actions.push({ label: 'เปลี่ยนสถานะ…', data: `task:pick:${id}`, say: 'เปลี่ยนสถานะ' });
  }
  return bubble(header, body, buttons(actions, link, 'เปิดบนเว็บ'));
}

/**
 * The date as a calendar leaf: the day big, the month small above it — the
 * way a date reads on a wall calendar, which is the first thing anybody wants
 * from an event.
 */
const leaf = (day, month, colour) => box('vertical', [
  box('vertical', [line(month, { size: 'xxs', color: PAPER, align: 'center', weight: 'bold', wrap: false })],
    { backgroundColor: colour, paddingTop: '2px', paddingBottom: '2px' }),
  line(day, { size: 'xl', color: INK, align: 'center', weight: 'bold', wrap: false, margin: 'xs' }),
], {
  width: '56px', backgroundColor: PAPER, cornerRadius: '6px', borderWidth: '1px', borderColor: LINE_GREY,
  paddingBottom: '6px', flex: 0,
});

/**
 * One event: the date as a leaf, when and where, who for, and what it is.
 *
 * Button labels stay within LINE's 20 characters — "เพิ่มลง Google Calendar"
 * is 23, and one label over the limit gets the entire card refused, not just
 * that button shortened.
 */
export function eventBubble({
  code, title, colour = ACCENT, day, month, when, place, audience, description,
  untilLabel, link, calendarLink,
}) {
  const header = box('horizontal', [
    leaf(day, month, colour),
    box('vertical', [
      line('กิจกรรม' + (code ? ` · ${code}` : ''), { size: 'xxs', color: FAINT, weight: 'bold' }),
      line(title, { size: 'md', weight: 'bold', margin: 'xs' }),
      ...(untilLabel ? [line(untilLabel, { size: 'xs', color: colour, weight: 'bold', margin: 'xs' })] : []),
    ], { flex: 1, justifyContent: 'center' }),
  ], { paddingAll: '14px', spacing: 'lg', backgroundColor: PAPER });

  const body = box('vertical', [
    field('เวลา', when),
    ...(place ? [Object.assign(field('สถานที่', place), { margin: 'sm' })] : []),
    ...(audience ? [Object.assign(field('สำหรับ', audience), { margin: 'sm' })] : []),
    ...(description ? [sectionTitle('รายละเอียด'),
      line(clip(description, 280) + (description.length > 280 ? '…' : ''), { size: 'sm', margin: 'xs' })] : []),
  ], { paddingAll: '14px', spacing: 'none', borderColor: colour });

  const footer = buttons([], link, 'เปิดบนเว็บ');
  if (calendarLink && footer) {
    footer.contents.unshift({
      type: 'button', style: 'secondary', height: 'sm',
      action: { type: 'uri', label: 'ลง Google Calendar', uri: calendarLink },
    });
  }
  return bubble(header, body, footer);
}

const MEET = RAIL;

/**
 * One meeting: when and where, how to join, what is on the agenda, and who
 * has said they are coming — drawn as one bar split by answer, with the
 * numbers written under it — and, for somebody invited, the two buttons to
 * answer with.
 */
export function meetingBubble({
  code, title, day, month, when, place, joinUrl, untilLabel,
  agenda = [], agendaMore = 0, length,
  counts = { accepted: 0, declined: 0, invited: 0, total: 0 }, myReply, canReply = false,
  note, id, link, calendarLink,
}) {
  const header = box('horizontal', [
    leaf(day, month, MEET),
    box('vertical', [
      line('การประชุม' + (code ? ` · ที่ ${code}` : ''), { size: 'xxs', color: FAINT, weight: 'bold' }),
      line(title, { size: 'md', weight: 'bold', margin: 'xs' }),
      ...(untilLabel ? [line(untilLabel, { size: 'xs', color: ACCENT, weight: 'bold', margin: 'xs' })] : []),
    ], { flex: 1, justifyContent: 'center' }),
  ], { paddingAll: '14px', spacing: 'lg', backgroundColor: PAPER });

  const body = box('vertical', [
    field('เวลา', when + (length ? ` · ${length}` : '')),
    ...(place ? [Object.assign(field('สถานที่', place), { margin: 'sm' })] : []),
  ], { paddingAll: '14px', spacing: 'none' });

  if (counts.total) {
    const part = (n, colour) => (n ? [box('vertical', [filler()], {
      flex: n, height: '8px', backgroundColor: colour,
    })] : []);
    body.contents.push(sectionTitle('ผู้เข้าร่วม'));
    body.contents.push(box('horizontal', [
      ...part(counts.accepted, STATE_COLOUR.done),
      ...part(counts.invited, LINE_GREY),
      ...part(counts.declined, STATE_COLOUR.rejected),
    ], { cornerRadius: '4px', margin: 'sm', spacing: 'none' }));
    body.contents.push(line(
      `มา ${counts.accepted}  ·  ยังไม่ตอบ ${counts.invited}  ·  ไม่มา ${counts.declined}`,
      { size: 'xxs', color: FAINT, margin: 'sm' }));
  }

  if (agenda.length) {
    body.contents.push(sectionTitle('ระเบียบวาระ'));
    for (const item of agenda) {
      body.contents.push(box('baseline', [
        line(item.number, { size: 'xs', color: item.depth ? FAINT : MEET, weight: 'bold', flex: 0 }),
        line(item.title, { size: item.depth ? 'xs' : 'sm', flex: 1, weight: item.depth ? 'regular' : 'bold' }),
        ...(item.minutes ? [line(`${item.minutes}′`, { size: 'xxs', color: FAINT, flex: 0 })] : []),
      ], { spacing: 'sm', margin: 'sm', ...(item.depth ? { paddingStart: '14px' } : {}) }));
    }
    if (agendaMore) body.contents.push(line(`และอีก ${agendaMore} เรื่อง`, { size: 'xxs', color: FAINT, margin: 'sm' }));
  }

  if (note) {
    body.contents.push(sectionTitle('รายละเอียด'));
    body.contents.push(line(clip(note, 240) + (note.length > 240 ? '…' : ''), { size: 'sm', margin: 'xs' }));
  }

  if (myReply) {
    const said = myReply === 'accepted' ? ['คุณตอบรับแล้ว', STATE_COLOUR.done]
      : myReply === 'declined' ? ['คุณตอบว่าไม่เข้าร่วม', STATE_COLOUR.rejected]
      : ['คุณยังไม่ได้ตอบ', STATE_COLOUR.today];
    body.contents.push(separator());
    body.contents.push(line(said[0], { size: 'sm', weight: 'bold', color: said[1], margin: 'md' }));
  }

  const actions = [];
  if (canReply && id && myReply !== 'accepted') {
    actions.push({ label: 'เข้าร่วม', data: `meeting:reply:${id}:accepted`, style: 'primary', colour: ACCENT, say: 'เข้าร่วม' });
  }
  if (canReply && id && myReply !== 'declined') {
    actions.push({ label: 'ไม่เข้าร่วม', data: `meeting:reply:${id}:declined`, say: 'ไม่เข้าร่วม' });
  }
  const footer = buttons(actions, link, 'เปิดบนเว็บ') || box('vertical', [], { paddingAll: '8px', spacing: 'xs' });
  if (joinUrl) {
    footer.contents.unshift({ type: 'button', style: 'secondary', height: 'sm',
      action: { type: 'uri', label: 'เข้าประชุมออนไลน์', uri: joinUrl } });
  }
  if (calendarLink) {
    footer.contents.push({ type: 'button', style: 'link', height: 'sm',
      action: { type: 'uri', label: 'ลง Google Calendar', uri: calendarLink } });
  }
  return bubble(header, body, footer.contents.length ? footer : null);
}

function bubble(header, body, footer) {
  const out = { type: 'bubble', size: 'mega', header };
  if (body) out.body = body;
  if (footer) out.footer = footer;
  // A hairline under the header and above the buttons, like a ruled form.
  out.styles = {
    header: { backgroundColor: PAPER },
    ...(body ? { body: { separator: true, separatorColor: LINE_GREY } } : {}),
    ...(footer ? { footer: { separator: true, separatorColor: LINE_GREY } } : {}),
  };
  return out;
}

const clipLabel = (value, max = 20) => {
  const s = String(value ?? '').trim();
  if (!s) return 'เปิด';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const safeSectionUri = (baseUrl, hashPath) => {
  const raw = String(baseUrl || '').trim();
  if (!raw || !/^(https?:\/\/|line:\/\/|tel:)/i.test(raw)) return null;
  if (raw.includes('#/')) return raw.length <= 1000 ? raw : null;
  const target = `${raw.replace(/\/+$/, '')}/${hashPath.replace(/^\/+/, '')}`;
  return target.length <= 1000 ? target : null;
};

/**
 * The buttons.
 *
 * A postback rather than a message action, so tapping อนุมัติ does not fill
 * the person's own chat history with commands they never typed. The web link
 * is always last and always present when there is one: everything the chat
 * cannot do — attachments, sub-tasks, reading the PDF — lives there.
 */
function buttons(actions, link, linkLabel = 'เปิดบนเว็บ', { maxActions = 3 } = {}) {
  const items = actions.slice(0, maxActions).map((a) => ({
    type: 'button',
    style: a.style || 'secondary',
    height: 'sm',
    color: a.colour || (a.style === 'primary' ? ACCENT : undefined),
    action: a.picker
      ? { type: 'datetimepicker', label: clipLabel(a.label, 20), data: clip(a.data, 300), mode: a.picker,
        ...(a.initial && /^\d{4}-\d{2}-\d{2}$/.test(a.initial) ? { initial: a.initial } : {}) }
      : { type: 'postback', label: clipLabel(a.label, 20), data: clip(a.data, 300), displayText: a.say },
  }));

  if (link) {
    items.push({
      type: 'button',
      style: 'link',
      height: 'sm',
      action: { type: 'uri', label: clipLabel(linkLabel, 20), uri: link },
    });
  }
  if (!items.length) return null;

  return { type: 'box', layout: 'vertical', spacing: 'xs', paddingAll: '8px', contents: items };
}

/**
 * One Decision Brief (B0001): urgency, summary, options with pros/cons, and
 * recommendation. Decision postback buttons appear ONLY for the principal while
 * the brief is not yet decided.
 */
export function briefBubble({
  id,
  code,
  title,
  dept = null,
  submitter = '',
  principal = '',
  summary = '',
  background = '',
  urgency = 'normal',
  urgencyLabel = 'ปกติ',
  urgencyColour = FAINT,
  status = 'triage',
  statusLabel = 'รอคัดกรอง',
  statusColour = STATE_COLOUR.approving,
  due = '',
  options = [],
  recommendation = '',
  chosenOptionLabel = '',
  decisionNote = '',
  triageNote = '',
  isPrincipal = false,
  link = null,
}) {
  const header = paperHeader(
    memoRow([code ? `ที่ ${code}` : 'บรีฟ', dept], urgencyLabel),
    title || 'Decision Brief',
    [
      box('horizontal', [
        statusLine(statusLabel, statusColour, { flex: 1 }),
        ...(status === 'decided' ? [stamp('ตัดสินใจแล้ว')] : []),
      ], { margin: 'md', alignItems: 'center' }),
      box('horizontal', [
        pill(urgencyLabel, urgencyColour),
        ...(due ? [pill(`กำหนด ${clip(due, 24)}`, FAINT)] : []),
        filler(),
      ], { spacing: 'sm', margin: 'md' }),
    ],
  );

  const facts = [];
  if (submitter) facts.push(field('เสนอโดย', submitter));
  if (dept) facts.push(field('ฝ่าย', dept));
  if (principal) facts.push(field('ถึง', principal));
  if (due) facts.push(field('กำหนด', due));

  const bodyContents = [];
  facts.forEach((f, i) => {
    if (i) f.margin = 'sm';
    bodyContents.push(f);
  });

  const mainSummary = summary || background;
  if (mainSummary) {
    if (bodyContents.length) bodyContents.push(separator());
    bodyContents.push(sectionTitle('สรุปเรื่อง'));
    bodyContents.push(line(
      clip(mainSummary, 280) + (mainSummary.length > 280 ? '…' : ''),
      { size: 'sm', margin: 'xs' },
    ));
  }

  if (options.length) {
    if (bodyContents.length) bodyContents.push(separator());
    bodyContents.push(sectionTitle('ทางเลือก'));
    options.slice(0, 4).forEach((opt, idx) => {
      bodyContents.push(line(`${idx + 1}. ${opt.label}`, {
        size: 'sm', weight: 'bold', margin: idx ? 'md' : 'xs',
      }));
      if (opt.pros) {
        bodyContents.push(line(`ข้อดี: ${clip(opt.pros, 160)}`, {
          size: 'xs', color: STATE_COLOUR.done, margin: 'xs',
        }));
      }
      if (opt.cons) {
        bodyContents.push(line(`ข้อเสีย: ${clip(opt.cons, 160)}`, {
          size: 'xs', color: STATE_COLOUR.rejected, margin: 'xs',
        }));
      }
    });
  }

  if (recommendation) {
    bodyContents.push(sectionTitle('ข้อเสนอแนะ'));
    bodyContents.push(line(clip(recommendation, 220), { size: 'sm', margin: 'xs' }));
  }

  if (status === 'decided' && (chosenOptionLabel || decisionNote)) {
    bodyContents.push(separator());
    if (chosenOptionLabel) {
      const f = field('มติที่เลือก', chosenOptionLabel);
      f.contents[1].color = STATE_COLOUR.done;
      f.contents[1].weight = 'bold';
      bodyContents.push(f);
    }
    if (decisionNote) {
      const f = field('หมายเหตุ', decisionNote);
      f.margin = 'sm';
      bodyContents.push(f);
    }
  } else if (triageNote) {
    bodyContents.push(separator());
    bodyContents.push(field('หมายเหตุเลขา', triageNote));
  }

  if (!bodyContents.length) {
    bodyContents.push(line('ยังไม่มีรายละเอียดเพิ่มเติมค่ะ', { size: 'xs', color: FAINT }));
  }

  const body = box('vertical', bodyContents, { paddingAll: '14px', spacing: 'xs' });

  const actions = (Boolean(isPrincipal) && status !== 'decided' && id)
    ? options.slice(0, 4).map((opt, idx) => ({
        label: clipLabel(`เลือก ${idx + 1}: ${opt.label}`, 20),
        data: `brief:decide:${id}:${opt.id}`,
        style: idx === 0 ? 'primary' : 'secondary',
        colour: idx === 0 ? ACCENT : undefined,
        say: clip(`ตัดสินใจเลือก ${opt.label}`, 280),
      }))
    : [];

  return bubble(header, body, buttons(actions, link, 'เปิดโต๊ะประธาน', { maxActions: 4 }));
}

const kpiTile = (label, count, colour) => box('vertical', [
  line(String(count), { size: 'xl', weight: 'bold', color: colour, wrap: false }),
  line(label, { size: 'xxs', color: FAINT, margin: 'xs', wrap: false }),
], {
  flex: 1,
  backgroundColor: SHEET,
  borderWidth: '1px',
  borderColor: LINE_GREY,
  cornerRadius: '6px',
  paddingAll: '10px',
});

/**
 * Executive Desk summary card (`โต๊ะประธาน`), fitCarousel compatible.
 */
export function deskSummaryBubble(overview = {}, baseUrl = null) {
  const p = overview.principal || {};
  const pUsername = typeof p === 'string' ? p : (p.username || overview.principalUsername || '');
  const pName = typeof p === 'string' ? p : (p.name || p.displayName || pUsername || 'ผู้บริหาร');
  const pDept = typeof p === 'object' ? (overview.deptLabel || p.deptLabel || p.dept || p.department || null) : null;

  const bookingRequests = Array.isArray(overview.bookingRequests) ? overview.bookingRequests : [];
  const todayAppointments = Array.isArray(overview.todayAppointments) ? overview.todayAppointments : [];
  const pendingDocs = Array.isArray(overview.pendingDocs) ? overview.pendingDocs : [];
  const briefs = Array.isArray(overview.briefs) ? overview.briefs : [];
  const overdueTasks = Array.isArray(overview.overdueTasks) ? overview.overdueTasks : [];
  const upcomingMeetings = Array.isArray(overview.upcomingMeetings) ? overview.upcomingMeetings : [];
  const meetingsNeedingSummary = Array.isArray(overview.meetingsNeedingSummary) ? overview.meetingsNeedingSummary : [];

  const kpis = overview.kpis || {};
  const pendingApprovalsCount = Number(kpis.pendingApprovalsCount ?? pendingDocs.length) || 0;
  const urgentBriefsCount = Number(
    kpis.urgentBriefsCount ?? briefs.filter((b) => b.status !== 'decided' && b.urgency === 'urgent').length,
  ) || 0;
  const overdueTasksCount = Number(kpis.overdueTasksCount ?? overdueTasks.length) || 0;
  const pendingBookingsCount = Number(kpis.pendingBookingsCount ?? bookingRequests.length) || 0;
  const totalOpen = pendingApprovalsCount + briefs.length + overdueTasksCount + pendingBookingsCount;

  const statusText = urgentBriefsCount > 0
    ? `มีบรีฟด่วนที่สุด ${urgentBriefsCount} เรื่องค่ะ`
    : totalOpen > 0
      ? 'มีรายการรอดำเนินการค่ะ'
      : 'ไม่มีรายการค้างค่ะ';
  const statusCol = urgentBriefsCount > 0
    ? STATE_COLOUR.overdue
    : totalOpen > 0 ? STATE_COLOUR.doing : STATE_COLOUR.done;

  const header = paperHeader(
    memoRow(['โต๊ะประธาน', pDept], overview.dateLabel || null),
    pName,
    [statusLine(statusText, statusCol, { margin: 'md' })],
  );

  const bodyContents = [
    box('horizontal', [
      kpiTile('เอกสารรอ', pendingApprovalsCount, pendingApprovalsCount > 0 ? STATE_COLOUR.approving : FAINT),
      kpiTile(
        urgentBriefsCount ? `บรีฟ (ด่วน ${urgentBriefsCount})` : 'บรีฟรอตัดสินใจ',
        briefs.length,
        urgentBriefsCount > 0 ? STATE_COLOUR.overdue : (briefs.length > 0 ? STATE_COLOUR.doing : FAINT),
      ),
    ], { spacing: 'sm' }),
    box('horizontal', [
      kpiTile('งานเลยกำหนด', overdueTasksCount, overdueTasksCount > 0 ? STATE_COLOUR.overdue : STATE_COLOUR.done),
      kpiTile('คำขอนัดหมาย', pendingBookingsCount, pendingBookingsCount > 0 ? STATE_COLOUR.doing : FAINT),
    ], { spacing: 'sm', margin: 'sm' }),
  ];

  if (briefs.length) {
    bodyContents.push(separator());
    bodyContents.push(sectionTitle('บรีฟรอตัดสินใจ'));
    briefs.slice(0, 3).forEach((b, i) => {
      const urgCol = b.urgency === 'urgent' ? STATE_COLOUR.overdue
        : b.urgency === 'high' ? STATE_COLOUR.today : STATE_COLOUR.doing;
      const prefix = b.code ? `${b.code} · ` : '';
      bodyContents.push(box('horizontal', [
        box('vertical', [dot(urgCol)], { flex: 0, paddingTop: '6px' }),
        line(`${prefix}${b.title}`, { size: 'xs', flex: 1 }),
      ], { spacing: 'sm', margin: i ? 'xs' : 'sm' }));
    });
  }

  if (pendingDocs.length) {
    bodyContents.push(separator());
    bodyContents.push(sectionTitle('เอกสารรอดำเนินการ'));
    pendingDocs.slice(0, 3).forEach((d, i) => {
      bodyContents.push(box('horizontal', [
        box('vertical', [dot(STATE_COLOUR.approving)], { flex: 0, paddingTop: '6px' }),
        line(`${d.title}${d.stepLabel ? ` (${d.stepLabel})` : ''}`, { size: 'xs', flex: 1 }),
      ], { spacing: 'sm', margin: i ? 'xs' : 'sm' }));
    });
  }

  if (todayAppointments.length || upcomingMeetings.length) {
    bodyContents.push(separator());
    bodyContents.push(sectionTitle('นัดหมายและการประชุม'));
    todayAppointments.slice(0, 2).forEach((a, i) => {
      const atStr = a.at ? `${a.at} น. · ` : '';
      bodyContents.push(line(`${atStr}${a.title}`, { size: 'xs', color: INK, margin: i ? 'xs' : 'sm' }));
    });
    upcomingMeetings.slice(0, 2).forEach((m, i) => {
      const atStr = m.meetsAt ? `${m.meetsAt} น. · ` : '';
      bodyContents.push(line(`${m.meetsOn || ''} ${atStr}${m.title}`.trim(), {
        size: 'xs', color: INK, margin: (i || todayAppointments.length) ? 'xs' : 'sm',
      }));
    });
  }

  if (meetingsNeedingSummary.length) {
    bodyContents.push(separator());
    bodyContents.push(line(
      `รอส่งสรุปการประชุม ${meetingsNeedingSummary.length} นัดค่ะ`,
      { size: 'xs', weight: 'bold', color: STATE_COLOUR.today, margin: 'sm' },
    ));
  }

  if (!briefs.length && !pendingDocs.length && !todayAppointments.length && !upcomingMeetings.length && !meetingsNeedingSummary.length) {
    bodyContents.push(separator());
    bodyContents.push(line('ไม่มีรายการเร่งด่วนค้างบนโต๊ะประธานค่ะ', { size: 'xs', color: FAINT, margin: 'sm' }));
  }

  const body = box('vertical', bodyContents, { paddingAll: '14px', spacing: 'xs' });
  const link = safeSectionUri(baseUrl, '#/desk');
  const actions = [
    {
      label: 'ดูบรีฟรอตัดสินใจ',
      data: pUsername ? `desk:briefs:${pUsername}` : 'menu:รอตัดสินใจ',
      style: 'primary',
      colour: ACCENT,
      say: 'รอตัดสินใจ',
    },
    {
      label: 'ดูตารางวันนี้',
      data: pUsername ? `desk:schedule:${pUsername}` : 'menu:ตารางประธาน',
      style: 'secondary',
      say: 'ตารางประธาน',
    },
  ];
  return bubble(header, body, buttons(actions, link, 'เปิดโต๊ะประธาน'));
}

/**
 * Chair daily schedule card (`ตารางประธาน`), respecting seeGoogleTitles masking.
 */
export function chairScheduleBubble(scheduleData = {}, baseUrl = null) {
  const p = scheduleData.principal || {};
  const pUsername = typeof p === 'string' ? p : (p.username || scheduleData.principalUsername || '');
  const pName = typeof p === 'string' ? p : (p.name || p.displayName || pUsername || 'ผู้บริหาร');
  const pDept = typeof p === 'object' ? (scheduleData.deptLabel || p.deptLabel || p.dept || p.department || null) : null;
  const dateLabel = scheduleData.dateLabel || scheduleData.date || 'วันนี้';
  const seeGoogleTitles = scheduleData.seeGoogleTitles === true;

  const appointments = Array.isArray(scheduleData.appointments) ? scheduleData.appointments : [];
  const meetings = Array.isArray(scheduleData.meetings) ? scheduleData.meetings : [];
  const upcomingMeetings = Array.isArray(scheduleData.upcomingMeetings) ? scheduleData.upcomingMeetings : [];
  const googleEvents = Array.isArray(scheduleData.googleEvents) ? scheduleData.googleEvents : [];

  const items = [];
  for (const a of appointments) {
    const timeLabel = a.at ? `${a.at}${a.to || a.toTime ? `–${a.to || a.toTime}` : ''} น.` : 'ทั้งวัน';
    items.push({
      sortKey: a.at || '99:99',
      timeLabel,
      kindLabel: 'นัดหมาย',
      colour: STATE_COLOUR.approving,
      title: a.title || 'นัดหมาย',
      place: a.place || '',
    });
  }
  for (const m of meetings) {
    const timeLabel = m.meetsAt ? `${m.meetsAt}${m.endsAt ? `–${m.endsAt}` : ''} น.` : 'ทั้งวัน';
    items.push({
      sortKey: m.meetsAt || '99:99',
      timeLabel,
      kindLabel: m.code ? `ประชุม ${m.code}` : 'ประชุม',
      colour: STATE_COLOUR.doing,
      title: m.title || 'การประชุม',
      place: m.place || '',
    });
  }
  for (const g of googleEvents) {
    const timeLabel = g.at ? `${g.at}${g.to ? `–${g.to}` : ''} น.` : 'ทั้งวัน';
    items.push({
      sortKey: g.at || '99:99',
      timeLabel,
      kindLabel: 'Google',
      colour: STATE_COLOUR.waiting,
      title: seeGoogleTitles ? (g.title || 'Google Calendar') : 'ไม่ว่าง (Google Calendar)',
      place: seeGoogleTitles ? (g.place || '') : '',
    });
  }
  items.sort((a, b) => String(a.sortKey).localeCompare(String(b.sortKey)));

  const counts = [
    `นัดหมาย ${appointments.length}`,
    `ประชุม ${meetings.length}`,
    googleEvents.length ? `Google ${googleEvents.length}` : null,
  ].filter(Boolean).join('  ·  ');

  const header = paperHeader(
    memoRow(['ตารางประธาน', pDept], dateLabel),
    `ตารางวันนี้ · ${pName}`,
    [statusLine(counts, items.length ? STATE_COLOUR.doing : STATE_COLOUR.done, { margin: 'md' })],
  );

  const bodyContents = [];
  if (items.length) {
    items.slice(0, 10).forEach((item, idx) => {
      bodyContents.push(box('horizontal', [
        box('vertical', [dot(item.colour)], { flex: 0, paddingTop: '6px' }),
        box('vertical', [
          line(`${item.timeLabel}  ·  ${item.kindLabel}`, { size: 'xxs', color: item.colour, weight: 'bold' }),
          line(item.title, { size: 'sm', weight: 'bold', margin: 'xs' }),
          ...(item.place ? [line(item.place, { size: 'xxs', color: FAINT, margin: 'xs' })] : []),
        ], { flex: 1 }),
      ], { spacing: 'sm', margin: idx ? 'md' : 'none' }));
    });
    if (items.length > 10) {
      bodyContents.push(line(`และอีก ${items.length - 10} รายการค่ะ`, { size: 'xxs', color: FAINT, margin: 'md' }));
    }
  } else {
    bodyContents.push(line('วันนี้ยังไม่มีนัดหมายหรือการประชุมค่ะ', { size: 'sm', color: FAINT }));
  }

  if (upcomingMeetings.length) {
    bodyContents.push(separator());
    bodyContents.push(sectionTitle('การประชุมที่กำลังจะถึง'));
    upcomingMeetings.slice(0, 3).forEach((m, idx) => {
      const when = [m.meetsOnLabel || m.meetsOn, m.meetsAt ? `${m.meetsAt} น.` : null].filter(Boolean).join(' ');
      bodyContents.push(line(`${when ? `${when} · ` : ''}${m.title}`, {
        size: 'xs', color: INK, margin: idx ? 'xs' : 'sm',
      }));
    });
  }

  const body = box('vertical', bodyContents, { paddingAll: '14px', spacing: 'xs' });
  const link = safeSectionUri(baseUrl, '#/schedule');
  const actions = [
    {
      label: 'ดูโต๊ะประธาน',
      data: pUsername ? `desk:overview:${pUsername}` : 'menu:โต๊ะประธาน',
      style: 'primary',
      colour: ACCENT,
      say: 'โต๊ะประธาน',
    },
    {
      label: 'ดูบรีฟรอตัดสินใจ',
      data: pUsername ? `desk:briefs:${pUsername}` : 'menu:รอตัดสินใจ',
      style: 'secondary',
      say: 'รอตัดสินใจ',
    },
  ];
  return bubble(header, body, buttons(actions, link, 'เปิดตารางบนเว็บ'));
}

/** Wraps one bubble, or several, as a message LINE will accept. */
export function flex(altText, contents, labels) {
  const list = Array.isArray(contents) ? contents.slice(0, 10) : [contents];
  const message = {
    type: 'flex',
    altText: clip(altText, 400) || 'งานจุฬาฯแฟร์',
    contents: list.length === 1 ? list[0] : { type: 'carousel', contents: list },
  };
  if (labels && labels.length) {
    message.quickReply = {
      items: labels.slice(0, 13).map((label) => ({
        type: 'action',
        action: { type: 'message', label: clip(label, 20), text: label },
      })),
    };
  }
  return message;
}

export { PRIORITY_TH, PRIORITY_COLOUR, INK, FAINT, LINE_GREY, PAPER, SHEET, ACCENT, RAIL, dot, statusLine, memoRow, paperHeader, pill, line, box, separator, buttons, bubble };
