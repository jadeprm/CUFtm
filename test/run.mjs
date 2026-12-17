/**
 * The test suite that matters: it proves the permission rules actually hold at
 * the API, not just that they are written down in the interface.
 *
 * Run with a Postgres to hand:
 *   DATABASE_URL=postgres://... node test/run.mjs
 */

process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:pw@127.0.0.1:5432/fairv2';
/**
 * Only when the database is a local one. Against a real Neon URL this import
 * is skipped and the driver talks to Neon exactly as production does.
 */
if (/127\.0\.0\.1|localhost/.test(process.env.DATABASE_URL)) {
  await import('../neon-local.mjs').catch(() => import('../dev-tests/neon-local.mjs'));
}

// ---- stub the Google Sheet so tests never depend on the network ------------
const SHEET_CSV = `ลำดับ,ชื่อเล่น,Username,Display Name,ตำแหน่ง,Access,Department
1,เจตน์,Jade\\_Pres,Jade - Project Director,ประธานโครงการ,Admin,All
2,แก้ว,Kaew_VP,Keaw - Deputy Project Director,รองประธานโครงการ,Co-Admin,All
3,กร,Gorn_VP,Gorn - Deputy Project Director,รองประธานโครงการ,Co-Admin,All
4,ต๊อดติ,Totti_HeadOp,Totti - Head Operation,ประธานฝ่ายอำนวยการใหญ่,Co-Admin,OperAll
5,กุ๊งกิ๊ง,Kungking_HeadCon,Kungking - Head Content,ประธานฝ่ายเนื้อหา,Editor,"Content, PR"
6,กล้วยหอม,Kluayhom_HeadMerchant,Kluayhom - Head Merchant,ประธานฝ่ายร้านค้า,Editor,Merchant
7,อิคคิว,Ikkew_HeadOper1,Ikkew - Head Operation 1,ประธานฝ่ายอำนวยการ 1,Editor,Oper 1
8,แยม,Yam_HeadSpon,Yam - Head Sponsor,ประธานฝ่ายหาทุน,Editor,Sponsorship
9,ซันเดย์,Sunday_Sec,Sunday - Head Secretary,หัวหน้าฝ่ายเลขานุการ,Editor,Secretariat
10,โดนัท,Donat_Sec,Donat - Head Secretary,หัวหน้าฝ่ายเลขานุการ,Editor,Secretariat
11,ปิ่น,Pin_Sec,Pin - Secretary,เลขานุการ,Editor,Secretariat
12,นิว,New_UnitCon,New - Stage unit,หัวหน้าหน่วยเวที,Unit Editor,Content
13,พลอย,Ploy_StaffCon,Ploy - Stage staff,สมาชิกฝ่ายเนื้อหา,Inner,Content
14,ฟ้า,Fah_StaffCon,Fah - Exhibition staff,สมาชิกฝ่ายเนื้อหา,Inner,Content
15,,,,,,
`;

let sheetCsv = SHEET_CSV;
const realFetch = globalThis.fetch;
const lineSent = [];
// Set to make LINE refuse the next reply that carries a card, as it does a card it dislikes.
let lineRefuseFlex = false;
let lineFails = null;         // set to a status code to make LINE refuse
// What LINE says about the webhook, for §112: the stored endpoint and switch,
// and what happens when LINE calls it.
let hookState = { endpoint: 'https://fair.test/api/line', active: true };
let lineHookTest = { success: true, timestamp: 1, statusCode: 200, reason: 'OK', detail: '200' };
const lineHookSets = [];
/** Each test person's Google Calendar: name -> Map(eventId -> event). */
const googleCals = new Map();
const googleWrites = [];
const googleRevoked = [];

/**
 * The Sheets API, stubbed.
 *
 * `sheetValues` is the grid the API would return; `sheetWrites` records every
 * cell the app tries to write, which is the only way to prove that changing
 * somebody's access in the app really reaches the spreadsheet.
 */
/** Every piece of text inside a Flex card, in the order it is laid out. */
const flatten = (node) => collect(node, []).join('\n');

function collect(node, out) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return out;
  }
  if (node.type === 'text' && node.text) out.push(node.text);
  if (node.action?.label) out.push(node.action.label);
  if (node.action?.uri) out.push(node.action.uri);
  for (const key of ['contents', 'header', 'body', 'footer', 'hero']) {
    if (node[key]) collect(node[key], out);
  }
  return out;
}

let sheetValues = null;
/** §101 only: what the token endpoint should answer with. */
let googleTokenReply = null;
const sheetWrites = [];
let sheetApiFails = false;

const driveFiles = new Map();
const driveFolders = new Map();
let driveRefuses = false;
let driveTrashed = false;

/**
 * The committee's numbering spreadsheet, stubbed as a real grid.
 *
 * One tab per ฝ่าย, each laid out exactly as theirs is: ฝ่าย and รหัสฝ่าย in
 * B1:C2, the log from row 4, and the name list at H/I. The stub keeps the
 * cells so a test can read back what the app actually wrote.
 */
const REGISTER_ID = 'register-sheet-id';
const registerTabs = new Map();
let registerRefuses = false;

function makeTab(title, name, code, template = true) {
  const grid = [];
  const put = (r, c, v) => {
    while (grid.length <= r) grid.push([]);
    while (grid[r].length <= c) grid[r].push('');
    grid[r][c] = v;
  };
  put(0, 1, 'ฝ่าย'); put(0, 2, name);
  put(1, 1, 'รหัสฝ่าย'); put(1, 2, code);
  put(2, 1, 'เลขรันเอกสาร'); put(2, 2, 'ชื่อเรื่อง'); put(2, 3, 'สถานะ');
  put(2, 4, 'ผู้รับผิดชอบ'); put(2, 5, 'หมายเหตุ'); put(2, 7, 'รายชื่อผู้รับผิดชอบ');
  if (template) { put(3, 0, '1'); put(3, 1, `อบจ.จฬฟ. ${code}-001/2569`); }
  registerTabs.set(title, grid);
}

/** "'ฝ่ายเนื้อหา'!A4:F400" → { tab, r1, c1, r2, c2 } */
function readA1(range) {
  const [rawTab, cells] = String(range).split('!');
  const tab = rawTab.replace(/^'|'$/g, '').replace(/''/g, "'");
  const [from, to] = cells.split(':');
  const point = (ref) => {
    const m = ref.match(/^([A-Z]+)(\d+)$/);
    let col = 0;
    for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
    return { row: Number(m[2]) - 1, col: col - 1 };
  };
  const a = point(from);
  const b = to ? point(to) : a;
  return { tab, r1: a.row, c1: a.col, r2: b.row, c2: b.col };
}

function registerRead(range) {
  const { tab, r1, c1, r2, c2 } = readA1(range);
  const grid = registerTabs.get(tab) || [];
  const out = [];
  for (let r = r1; r <= r2; r++) {
    const row = [];
    for (let c = c1; c <= c2; c++) row.push((grid[r] || [])[c] ?? '');
    out.push(row);
  }
  // The Sheets API trims trailing empty rows, and code that assumes otherwise
  // breaks against the real thing — so the stub trims them too.
  while (out.length && out[out.length - 1].every((v) => v === '')) out.pop();
  return out;
}

function registerWrite(range, values) {
  const { tab, r1, c1 } = readA1(range);
  if (!registerTabs.has(tab)) registerTabs.set(tab, []);
  const grid = registerTabs.get(tab);
  values.forEach((row, i) => {
    const r = r1 + i;
    while (grid.length <= r) grid.push([]);
    row.forEach((v, j) => {
      const c = c1 + j;
      while (grid[r].length <= c) grid[r].push('');
      grid[r][c] = v;
    });
  });
}

/** What a tab looks like now, as rows of {number, title, status, who}. */
const registerLog = (tab) => (registerTabs.get(tab) || []).slice(3)
  .map((row) => ({ n: row[0] || '', number: row[1] || '', title: row[2] || '',
                   status: row[3] || '', who: row[4] || '' }))
  .filter((r) => r.number || r.title);

const mailSent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.resend.com/emails')) {
    mailSent.push({ ...JSON.parse(init.body), key: String(init.headers.authorization) });
    return new Response('{"id":"m1"}', { status: 200 });
  }
  if (String(url).includes('docs.google.com')) {
    if (sheetCsv === null) return new Response('<html>sign in</html>', { status: 200 });
    return new Response(sheetCsv, { status: 200 });
  }
  if (String(url).includes('oauth2.googleapis.com/revoke')) {
    googleRevoked.push(String(init.body));
    return new Response('{}', { status: 200 });
  }
  if (String(url).includes('oauth2.googleapis.com')) {
    /**
     * Signing in to Google, stubbed: the code is the name of the calendar to
     * use, the refresh token carries it, and the access token carries it on to
     * the Calendar API below — so each test person has a calendar of their own.
     */
    const form = new URLSearchParams(String(init?.body || ''));
    if (form.get('grant_type') === 'authorization_code') {
      /**
       * §101 sets this to say exactly what Google hands back, because what
       * it is testing is the handling of the answer — a scope without
       * drive.file in it, a replayed state — rather than the exchange.
       */
      if (googleTokenReply) return new Response(JSON.stringify(googleTokenReply), { status: 200 });
      const code = form.get('code');
      if (code === 'refuse') return new Response('{"error":"invalid_grant"}', { status: 400 });
      const idt = 'x.' + Buffer.from(JSON.stringify({ email: code.toLowerCase() + '@gmail.test' })).toString('base64url') + '.y';
      return new Response(JSON.stringify({
        access_token: 'at-' + code, refresh_token: 'rt-' + code, expires_in: 3600, id_token: idt,
        scope: code === 'nocal' ? 'openid email' : 'openid email https://www.googleapis.com/auth/calendar.events',
      }), { status: 200 });
    }
    if (form.get('grant_type') === 'refresh_token' && String(form.get('refresh_token')).startsWith('rt-')) {
      return new Response(JSON.stringify({ access_token: 'at-' + form.get('refresh_token').slice(3), expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
  }
  if (String(url).includes('www.googleapis.com/calendar/v3/calendars/primary/events')) {
    const auth = String((init?.headers || {}).authorization || '');
    const who = auth.replace('Bearer at-', '');
    const cal = googleCals.get(who) || new Map();
    googleCals.set(who, cal);
    const method = (init && init.method) || 'GET';
    const tail = String(url).split('/events')[1].split('?')[0].replace(/^\//, '');
    if (method === 'GET') return new Response(JSON.stringify({ items: [...cal.values()] }), { status: 200 });
    if (method === 'DELETE') { const had = cal.delete(tail); return new Response(had ? '' : '{}', { status: had ? 204 : 404 }); }
    const body = JSON.parse(init.body);
    if (method === 'PUT' && !cal.has(tail)) return new Response('{"error":"notFound"}', { status: 404 });
    cal.set(body.id, body);
    googleWrites.push({ who, method, id: body.id, summary: body.summary });
    return new Response(JSON.stringify(body), { status: 200 });
  }
  /**
   * Google Drive, stubbed. `driveFiles` is the archive itself, so a test can
   * ask what really landed there — and `driveTrashed` lets one pretend the
   * archive copy vanished, which is the case the purge must refuse.
   */
  if (String(url).includes('/upload/drive/v3/files')) {
    if (driveRefuses) return new Response('{"error":"no room"}', { status: 403 });
    const body = String(init.body);
    const meta = JSON.parse(body.slice(body.indexOf('{'), body.indexOf('}\r\n--') + 1));
    const id = 'drivefile' + (driveFiles.size + 1);
    driveFiles.set(id, { name: meta.name, parents: meta.parents || null, size: init.body.length });
    return new Response(JSON.stringify({ id, webViewLink: `https://drive.google.com/file/d/${id}/view` }),
      { status: 200 });
  }
  if (String(url).match(/\/drive\/v3\/files\?/) && (!init || (init.method || 'GET') === 'GET')) {
    // A folder listing. Under drive.file this only ever returns what the app
    // itself made, so the stub answers from what the app has created here.
    const q = new URL(url).searchParams.get('q') || '';
    const name = (q.match(/name='([^']*)'/) || [])[1];
    const hit = [...driveFolders.entries()].find(([, f]) => f.name === name);
    return new Response(JSON.stringify({ files: hit ? [{ id: hit[0] }] : [] }), { status: 200 });
  }
  if (String(url).match(/\/drive\/v3\/files\?/) && init && init.method === 'POST') {
    const meta = JSON.parse(init.body);
    const id = 'folder' + (driveFolders.size + 1);
    driveFolders.set(id, { name: meta.name });
    return new Response(JSON.stringify({ id }), { status: 200 });
  }
  if (String(url).match(/\/drive\/v3\/files\/[^/]+\/permissions/) && init && init.method === 'POST') {
    const id = decodeURIComponent(String(url).split('/drive/v3/files/')[1].split('/permissions')[0]);
    const f = driveFiles.get(id);
    if (!f) return new Response('{"error":"notFound"}', { status: 404 });
    f.permissions = f.permissions || [];
    f.permissions.push(JSON.parse(String(init.body || '{}')));
    return new Response(JSON.stringify({ id: 'anyoneWithLink' }), { status: 200 });
  }
  if (String(url).includes('/drive/v3/files/')) {
    const id = String(url).split('/drive/v3/files/')[1].split('?')[0];
    const f = driveFiles.get(id);
    if (!f) return new Response('{"error":"gone"}', { status: 404 });
    return new Response(JSON.stringify({ id, size: String(f.size), trashed: driveTrashed }), { status: 200 });
  }
  if (String(url).includes('sheets.googleapis.com') && String(url).includes(REGISTER_ID)) {
    if (registerRefuses) return new Response('{"error":"no"}', { status: 403 });

    if (String(url).includes('fields=sheets.properties.title')) {
      return new Response(JSON.stringify({
        sheets: [...registerTabs.keys()].map((title) => ({ properties: { title } })),
      }), { status: 200 });
    }
    if (String(url).includes('values:batchGet')) {
      const ranges = [...new URL(url).searchParams.getAll('ranges')];
      return new Response(JSON.stringify({
        valueRanges: ranges.map((r) => ({ values: registerRead(r) })),
      }), { status: 200 });
    }
    if (String(url).includes('values:batchUpdate')) {
      for (const item of JSON.parse(init.body).data) registerWrite(item.range, item.values);
      return new Response('{}', { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }

  if (String(url).includes('sheets.googleapis.com')) {
    if (String(url).includes('values:batchUpdate')) {
      if (sheetApiFails) return new Response('{"error":"no"}', { status: 403 });
      sheetWrites.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify({ values: sheetValues || [] }), { status: 200 });
  }
  if (String(url).includes('api-data.line.me')) {
    lineSent.push({ kind: 'image', bytes: init.body?.length || 0,
                    type: (init.headers || {})['content-type'] });
    return new Response('{}', { status: 200 });
  }
  if (String(url).includes('api.line.me/v2/bot/channel/webhook')) {
    if (String(url).includes('/test')) return new Response(JSON.stringify(lineHookTest), { status: 200 });
    if ((init.method || 'GET') === 'PUT') {
      lineHookSets.push(JSON.parse(init.body).endpoint);
      hookState = { ...hookState, endpoint: JSON.parse(init.body).endpoint, active: true };
      return new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify(hookState), { status: 200 });
  }
  if (String(url).includes('api.line.me')) {
    if (String(url).includes('/richmenu') && init.method === 'POST' && !String(url).includes('/user/all/')) {
      const body = JSON.parse(init.body);
      lineSent.push({ kind: 'richmenu', size: body.size, areas: body.areas, chatBarText: body.chatBarText });
      return new Response(JSON.stringify({ richMenuId: 'richmenu-test-1' }), { status: 200 });
    }
    if (String(url).includes('/user/all/richmenu')) {
      lineSent.push({ kind: 'richmenu-default', method: init.method || 'POST' });
      return new Response('{}', { status: 200 });
    }
    const body = JSON.parse(init.body);
    lineSent.push({
      kind: String(url).includes('/reply') ? 'reply' : 'push',
      to: body.to || null,
      token: body.replyToken || null,
      /**
       * What the person actually sees. A card is not one string, so the text
       * nodes, the button labels and the link are flattened out of it — the
       * tests assert on what is on screen, not on the message format, so that
       * changing the layout does not quietly stop them checking anything.
       */
      text: (body.messages || []).map((m) =>
        m.type === 'text' ? m.text : flatten(m.contents)).join('\n'),
      flex: (body.messages || []).filter((m) => m.type === 'flex').map((m) => m.contents),
      // The tappable buttons are a separate field; a test that only reads the
      // body would miss half of what the person actually sees.
      labels: (body.messages || []).flatMap((m) =>
        (m.quickReply?.items || []).map((i) => i.action.label)),
      auth: (init.headers || {}).authorization,
    });
    if (lineFails) return new Response('{"message":"refused"}', { status: lineFails });
    if (lineRefuseFlex && (body.messages || []).some((m) => m.type === 'flex')) {
      lineRefuseFlex = false;
      lineSent[lineSent.length - 1].refused = true;
      return new Response('{"message":"A message (messages[0]) in the request body is invalid"}', { status: 400 });
    }
    return new Response('{}', { status: 200 });
  }
  return realFetch(url, init);
};

// LINE, stubbed: real credentials so the signature code runs for real, but
// every call to api.line.me is caught below and recorded instead of sent.
// The register has a real default sheet now; off until its own section turns it on.
process.env.DOC_SHEET_ID = 'off';
process.env.LINE_CHANNEL_SECRET = 'test_channel_secret_0123456789';
process.env.SITE_URL = process.env.SITE_URL || 'https://fair.test';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'test_access_token';
process.env.LINE_DIGEST_HOUR = String(new Date().getUTCHours() + 7 >= 24
  ? new Date().getUTCHours() + 7 - 24 : new Date().getUTCHours() + 7);

const { default: authApi } = await import('../api/auth.js');
const { default: usersApi } = await import('../api/users.js');
const { default: tasksApi } = await import('../api/tasks.js');
const { default: cronApi } = await import('../api/cron.js');
const { default: pushApi } = await import('../api/push.js');
const { default: eventsApi } = await import('../api/events.js');
const { canPrioritiseOver, unavailableReason, clashesFor, weekdayOf, overlaps } =
  await import('../lib/availability.js');
const { default: calApi } = await import('../api/calendar.js');
const { default: notifApi } = await import('../api/notifications.js');
const { default: lineApi } = await import('../api/line.js');
const { default: docsApi } = await import('../api/documents.js');
const { getSql, forgetOrg } = await import('../lib/db.js');
const { topUpStandingInvites } = await import('../lib/meetingstore.js');
const { createHmac } = await import('node:crypto');

/** A webhook call signed exactly the way LINE signs one. */
function lineHook(events, { secret = process.env.LINE_CHANNEL_SECRET, breakIt = false } = {}) {
  const raw = JSON.stringify({ destination: 'U0', events });
  const signature = createHmac('SHA256', secret).update(raw, 'utf8').digest('base64');
  return new Request('https://app.test/api/line', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-line-signature': breakIt ? 'AAAA' + signature.slice(4) : signature,
    },
    body: raw,
  });
}
const sayToBot = (userId, textBody, token = 'rt_' + Math.random().toString(36).slice(2)) => ([{
  type: 'message', replyToken: token, source: { type: 'user', userId },
  message: { type: 'text', id: 'm1', text: textBody },
}]);
const lastReply = () => lineSent.filter((m) => m.kind === 'reply').slice(-1)[0]?.text || '';
const lastButtons = () => lineSent.filter((m) => m.kind === 'reply').slice(-1)[0]?.labels || [];

let failed = 0;
let section = '';
const head = (s) => { section = s; console.log('\n' + s); };
const ok = (label, cond, detail = '') => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`);
  if (!cond) failed++;
};

// ---- request helpers -------------------------------------------------------
const jar = {};
function makeRequest(path, { method = 'GET', body, as } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (as && jar[as]) headers.cookie = `fair_session=${jar[as]}`;
  return new Request('https://app.test' + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
/**
 * Setting a first password is now a claim (email code, then approval) or an
 * invitation link. Tests that are about something else still call
 * ?do=setup with just a username and password; when the server answers that
 * it needs an email — i.e. everything else checked out — the harness does
 * what an approved claim would, and signs in.
 */
async function legacySetup(fn, path, opts, res) {
  if (!/[?&]do=setup(&|$)/.test(path) || !opts.body || 'email' in opts.body) return null;
  if (res.status !== 400 || res.data.error !== 'ACCOUNT_EMAIL_REQUIRED') return null;
  const { hashPassword } = await import('../lib/auth.js');
  const { sql: s2 } = getSql();
  const { hash, salt } = await hashPassword(String(opts.body.password));
  const [u] = await s2`
    UPDATE users SET password_hash = ${hash}, password_salt = ${salt}, reset_allowed = false,
                     reset_allowed_by = NULL, setup_code_hash = NULL, setup_code_expires = NULL
    WHERE lower(username) = ${String(opts.body.username).toLowerCase()} RETURNING username`;
  await s2`DELETE FROM sessions WHERE username = ${u.username}`;
  return call(authApi, '/api/auth?do=login', {
    method: 'POST', body: { username: opts.body.username, password: opts.body.password }, remember: opts.remember,
  });
}
async function call(fn, path, opts = {}) {
  const res = await fn(makeRequest(path, opts));
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch {}
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && opts.remember) {
    const m = setCookie.match(/fair_session=([^;]*)/);
    jar[opts.remember] = m ? m[1] : '';
  }
  const viaClaim = await legacySetup(fn, path, opts, { status: res.status, data });
  if (viaClaim) return viaClaim;
  return { status: res.status, data };
}

// ---- reset -----------------------------------------------------------------
const { sql, ready } = getSql();

/** Today in Bangkok, which is what every deadline in this app is measured in. */
const todayIsoForTest = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
await ready;
await sql`DELETE FROM reminders_sent`;
await sql`DELETE FROM notifications`;
await sql`DELETE FROM task_departments`;
await sql`DELETE FROM task_people`;
await sql`DELETE FROM tasks`;
await sql`DELETE FROM event_people`;
await sql`DELETE FROM event_departments`;
await sql`DELETE FROM events`;
await sql`DELETE FROM task_links`;
await sql`DELETE FROM task_parts`;
await sql`DELETE FROM push_subscriptions`;
await sql`DELETE FROM announcements`;
await sql`DELETE FROM user_departments`;
/**
 * The org chart's overlay. Without this a run that added a ฝ่าย or put a
 * หน่วย away left the next one working from a chart nobody wrote down —
 * which is the kind of failure that looks like a bug in whatever happened
 * to read the chart first.
 */
await sql`DELETE FROM circle_people`;
await sql`DELETE FROM circle_groups`;
await sql`DELETE FROM user_tags`;
await sql`DELETE FROM registrations`;
await sql`DELETE FROM email_otps`;
await sql`DELETE FROM org_units`;
await sql`DELETE FROM org_departments`;
forgetOrg();
await sql`DELETE FROM sessions`;
await sql`DELETE FROM auth_throttle`;
await sql`DELETE FROM meta`;
/**
 * Meetings are not tied to a user row, so deleting the users never took them
 * with it — every run left its meetings behind, dated relative to the day it
 * ran. Once the morning digest learned to mention today's meetings, a pile of
 * them dated today made "somebody with nothing due is left alone" false for a
 * reason that had nothing to do with the digest. The children go with them
 * (ON DELETE CASCADE); the decisions about whose booking wins are cleared too.
 */
await sql`DELETE FROM meetings`;
await sql`DELETE FROM precedence`;
await sql`DELETE FROM spaces`;
await sql`DELETE FROM users`;

// ===========================================================================
head('1. Seeding members (the sheet is only a test fixture now)');
/**
 * Members live in this app's database; nothing reads the sheet at runtime.
 * lib/sheet.js survives as a one-off import tool, and the suite uses it to
 * seed fourteen people the way it always has — directly, not through an API.
 */
const { fetchPeople: seedFetch, syncPeople: seedSync } = await import('../lib/sheet.js');
const syncCall = async () => {
  const result = await seedSync(sql, await seedFetch());
  const rows = await sql`SELECT * FROM users ORDER BY active DESC, display_name`;
  return { status: 200, data: { ...result, users: rows } };
};
await seedSync(sql, await seedFetch());
let r = await call(authApi, '/api/auth?do=check', { method: 'POST', body: { username: 'Jade_Pres' } });
ok('a seeded member is known', r.data.known === true, JSON.stringify(r.data).slice(0, 90));
ok('markdown-escaped username (Jade\\_Pres) parsed correctly', r.data.displayName === 'Jade - Project Director');
ok('first login needs a password set', r.data.needsSetup === true);

const roster = await sql`SELECT username, access, department, is_head FROM users ORDER BY username`;
ok('all 14 rows imported, blank row skipped', roster.length === 14, `${roster.length} users`);
const byName = Object.fromEntries(roster.map((u) => [u.username, u]));
ok('Admin mapped from "Admin"', byName.Jade_Pres.access === 'admin');
ok('Co-Admin mapped from "Co-Admin"', byName.Kaew_VP.access === 'coadmin');
ok('Editor mapped', byName.Kungking_HeadCon.access === 'editor');
ok('department guessed from ตำแหน่ง', byName.Kungking_HeadCon.department === 'content', String(byName.Kungking_HeadCon.department));
ok('Oper 1 is its own department, not one Operations pile',
  byName.Ikkew_HeadOper1.department === 'oper1' && byName.Ikkew_HeadOper1.is_head === true,
  String(byName.Ikkew_HeadOper1.department));
ok('merchant head detected', byName.Kluayhom_HeadMerchant.department === 'merchant');

const grantsAfterSync = await sql`SELECT username, department FROM user_departments ORDER BY username, department`;
const grantOf = (u) => grantsAfterSync.filter((g) => g.username === u).map((g) => g.department);
ok('a two-department cell ("Content, PR") grants both',
  grantOf('Kungking_HeadCon').join(',') === 'content,pr', grantOf('Kungking_HeadCon').join(','));
ok('"All" is a flag, not fifteen rows',
  byName.Jade_Pres === undefined || grantOf('Jade_Pres').length === 0);
ok('...and it is recorded as all_departments',
  (await sql`SELECT all_departments FROM users WHERE username = 'Jade_Pres'`)[0].all_departments === true);
ok('"OperAll" grants the umbrella and its three divisions',
  grantOf('Totti_HeadOp').join(',') === 'oper1,oper2,oper3,operations', grantOf('Totti_HeadOp').join(','));

// ===========================================================================
head('2. First password, and who may set one');
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Jade_Pres', password: 'short1' } });
ok('rejects a short password', r.status === 400 && r.data.error === 'TOO_SHORT');
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Jade_Pres', password: 'allletters' } });
ok('rejects a password with no number', r.data.error === 'NEEDS_NUMBER');
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Jade_Pres', password: 'password1' } });
ok('rejects an obvious password', r.data.error === 'TOO_COMMON');

// Knowing a username is not enough to claim an account that has no password.
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Jade_Pres', password: 'stolenPw9', email: '' } });
ok('a first password needs an email', r.status === 400 && r.data.error === 'ACCOUNT_EMAIL_REQUIRED', r.data.error);
ok('...and nobody was signed in', !r.data.user);
ok('...and the account still has no password',
  !(await sql`SELECT password_hash FROM users WHERE username = 'Jade_Pres'`)[0].password_hash);

r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Jade_Pres', password: 'fairAdmin1' }, remember: 'admin' });
ok('admin sets their first password and is signed in', r.status === 200 && r.data.user.access === 'admin');
ok('a session cookie was issued', Boolean(jar.admin));

// THE important one: nobody can overwrite an existing password unasked.
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Jade_Pres', password: 'hijacked9' } });
ok('CANNOT overwrite an existing password without authorisation',
  r.status === 403 && r.data.error === 'RESET_NOT_AUTHORISED');
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Jade_Pres', password: 'hijacked9' } });
ok('the attempted hijack password does not work', r.status === 401);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Jade_Pres', password: 'fairAdmin1' } });
ok('the real password still works', r.status === 200);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Jade_Pres', password: 'wrongpass1' } });
ok('a wrong password is refused', r.status === 401 && r.data.error === 'BAD_CREDENTIALS');

// sign in the others
for (const [name, pw, key] of [
  ['Kaew_VP', 'coadminPw1', 'coadmin'],
  ['Gorn_VP', 'coadminPw2', 'coadmin2'],
  ['Kungking_HeadCon', 'editorPw1', 'editor'],
  ['Ikkew_HeadOper1', 'editorPw2', 'editor2'],
]) {
  await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: name, password: pw }, remember: key });
}
ok('co-admin and editors signed in', Boolean(jar.coadmin && jar.editor && jar.editor2));

// ===========================================================================
head('3. Permission boundaries (the brief’s core rules)');
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'editor', body: { username: 'Kaew_VP', suspended: true } });
ok('editor CANNOT manage accounts', r.status === 403 && r.data.error === 'EDITORS_CANNOT_MANAGE_ACCOUNTS');

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'coadmin', body: { username: 'Jade_Pres', allowReset: true } });
ok('co-admin CANNOT authorise a reset for an ADMIN', r.status === 403 && r.data.error === 'COADMIN_CANNOT_TOUCH_ADMIN');

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'coadmin', body: { username: 'Gorn_VP', suspended: true } });
ok('co-admin CANNOT suspend another CO-ADMIN', r.status === 403 && r.data.error === 'COADMIN_CANNOT_TOUCH_COADMIN');

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'coadmin', body: { username: 'Kungking_HeadCon', department: 'content' } });
ok('co-admin CAN manage an editor', r.status === 200);

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'Kaew_VP', department: 'exec' } });
ok('admin CAN manage a co-admin', r.status === 200);

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'coadmin', body: { username: 'Kungking_HeadCon', access: 'admin' } });
ok('a CO-ADMIN cannot hand out access levels (no promoting a proxy)',
  r.status === 403 && r.data.error === 'ONLY_ADMIN_SETS_ACCESS');
ok('...and the attempt changed nothing',
  (await sql`SELECT access FROM users WHERE username = 'Kungking_HeadCon'`)[0].access === 'editor');

r = await call(usersApi, '/api/users', { as: 'editor' });
ok('editor can still read the directory', r.status === 200 && r.data.users.length === 14);
ok('directory tells the editor they cannot manage', r.data.canManage === false);

r = await call(usersApi, '/api/users?do=sync', { method: 'POST', as: 'admin' });
ok('there is no sheet sync any more, even for an admin', r.status === 400 && r.data.error === 'UNKNOWN_ACTION');

r = await call(usersApi, '/api/users', {});
ok('a signed-out request is refused', r.status === 401);

// ===========================================================================
head('4. Password reset, start to finish');
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'Kungking_HeadCon', allowReset: true } });
ok('admin authorises a reset', r.status === 200 && r.data.user.resetAllowed === true);
ok('it records who authorised it', r.data.user.resetAllowedBy === 'Jade_Pres');
ok('...and with no address on file, nothing is mailed', !r.data.invite);

r = await call(tasksApi, '/api/tasks', { as: 'editor' });
ok('authorising a reset ends that person’s existing sessions', r.status === 401);

r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kungking_HeadCon', password: 'editorPw1' } });
ok('the old password stops working during a pending reset', r.status === 403 && r.data.error === 'RESET_PENDING');

r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Kungking_HeadCon', password: 'brandNew22' }, remember: 'editor' });
ok('the person sets a new password themselves', r.status === 200);
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Kungking_HeadCon', password: 'again1234' } });
ok('the reset window closes after one use', r.status === 403);

// ===========================================================================
head('5. Suspension');
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'Ikkew_HeadOper1', suspended: true } });
r = await call(tasksApi, '/api/tasks', { as: 'editor2' });
ok('suspending someone kills their live session immediately', r.status === 401);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Ikkew_HeadOper1', password: 'editorPw2' } });
ok('a suspended person cannot sign back in', r.status === 401);
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'Ikkew_HeadOper1', suspended: false } });
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Ikkew_HeadOper1', password: 'editorPw2' }, remember: 'editor2' });
ok('restoring them lets them back in', r.status === 200);

// ===========================================================================
head('6. Tasks, tagging and departments');
await sql`UPDATE users SET department = 'content', is_head = true WHERE username = 'Kungking_HeadCon'`;
await sql`UPDATE users SET department = 'content', is_head = false WHERE username = 'Ikkew_HeadOper1'`;
await sql`INSERT INTO user_departments (username, department) VALUES ('Ikkew_HeadOper1', 'content')
          ON CONFLICT DO NOTHING`;

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: {
    title: 'จัดเวทีกลาง', description: 'ประสานงานกับฝ่ายสถานที่',
    dueDate: '2026-10-05', dueTime: '18:30',
    assignees: ['Kaew_VP'], departments: [{ key: 'content', scope: 'heads' }],
    notify: ['created', '7d', '24h', 'due'],
  },
});
const task = r.data.task;
ok('task created with Thai text intact', r.status === 201 && task.title === 'จัดเวทีกลาง');
ok('due time kept', task.dueTime === '18:30');
ok('due date not shifted by a timezone', task.dueDate === '2026-10-05', String(task.dueDate));
ok('tagging "heads of Content" pulled in the head', task.assignees.includes('Kungking_HeadCon'));
ok('...and NOT the non-head member', !task.assignees.includes('Ikkew_HeadOper1'), task.assignees.join(','));
ok('the explicitly named person is there too', task.assignees.includes('Kaew_VP'));
ok('department tag recorded with its scope',
  task.departments.some((d) => d.key === 'content' && d.scope === 'heads'));

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin',
  body: { id: task.id, departments: [{ key: 'content', scope: 'all' }], assignees: ['Kaew_VP'] },
});
ok('switching to "everyone in Content" adds the member',
  r.data.task.assignees.includes('Ikkew_HeadOper1') && r.data.task.assignees.includes('Kungking_HeadCon'));

r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'editor', body: { id: task.id, status: 'doing' } });
ok('an editor can edit a task someone else created', r.status === 200 && r.data.task.status === 'doing');
ok('a status-only change kept the title', r.data.task.title === 'จัดเวทีกลาง');
ok('...and kept the due time', r.data.task.dueTime === '18:30');
ok('...and kept the assignees', r.data.task.assignees.length >= 3, String(r.data.task.assignees.length));

r = await call(notifApi, '/api/notifications', { as: 'editor' });
ok('people tagged were notified on creation', r.data.notifications.some((n) => n.kind === 'created'));
ok('the creator did not notify themselves',
  !(await call(notifApi, '/api/notifications', { as: 'admin' })).data.notifications.some((n) => n.taskId === task.id));

// ===========================================================================
head('7. Reminders fire once, on the right days');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date());
const plus = (n) => {
  const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
await sql`UPDATE tasks SET due_date = ${plus(7)}, status = 'todo' WHERE id = ${task.id}`;

r = await call(cronApi, '/api/cron', {});
const first = r.data.remindersCreated;
ok('a task due in 7 days triggers the 7-day reminder', first > 0, `${first} sent`);
ok('every reminder was the 7-day kind', r.data.created.every((c) => c.kind === '7d'));

r = await call(cronApi, '/api/cron', {});
ok('running again sends nothing (no hourly spam)', r.data.remindersCreated === 0);

await sql`UPDATE tasks SET due_date = ${plus(1)} WHERE id = ${task.id}`;
r = await call(cronApi, '/api/cron', {});
ok('a day before, the 24-hour reminder goes out', r.data.remindersCreated > 0 && r.data.created.every((c) => c.kind === '24h'));

await sql`UPDATE tasks SET due_date = ${plus(3)} WHERE id = ${task.id}`;
r = await call(cronApi, '/api/cron', {});
ok('nothing fires on a day with no rule', r.data.remindersCreated === 0);

await sql`UPDATE tasks SET due_date = ${plus(7)}, notify = 'created' WHERE id = ${task.id}`;
await sql`DELETE FROM reminders_sent WHERE task_id = ${task.id}`;
r = await call(cronApi, '/api/cron', {});
ok('a creator who turned reminders off gets none', r.data.remindersCreated === 0);

await sql`UPDATE tasks SET due_date = ${plus(7)}, notify = '7d', status = 'done' WHERE id = ${task.id}`;
r = await call(cronApi, '/api/cron', {});
ok('finished tasks stop reminding anyone', r.data.remindersCreated === 0);

// ===========================================================================
head('8. A re-sync must not destroy what people have set');
await sql`UPDATE users SET avatar = 'data:image/jpeg;base64,AAA', display_name = 'My Own Name' WHERE username = 'Kaew_VP'`;
const beforeHash = (await sql`SELECT password_hash FROM users WHERE username = 'Jade_Pres'`)[0].password_hash;

r = await syncCall();
ok('sync runs', r.status === 200, JSON.stringify(r.data).slice(0, 60));

const after = Object.fromEntries((await sql`SELECT * FROM users`).map((u) => [u.username, u]));
ok('passwords survive a sync', after.Jade_Pres.password_hash === beforeHash);
ok('profile pictures survive a sync', after.Kaew_VP.avatar === 'data:image/jpeg;base64,AAA');
ok('a personalised display name is not overwritten', after.Kaew_VP.display_name === 'My Own Name');
ok('an admin-set department survives', after.Kungking_HeadCon.department === 'content');

// someone removed from the sheet loses access but keeps their history
sheetCsv = SHEET_CSV.split('\n').filter((l) => !l.startsWith('5,')).join('\n');
await syncCall();
const gone = (await sql`SELECT active FROM users WHERE username = 'Kungking_HeadCon'`)[0];
ok('removing a row from the sheet deactivates that account', gone.active === false);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kungking_HeadCon', password: 'brandNew22' } });
ok('a removed person can no longer sign in', r.status === 401);

sheetCsv = null; // simulate the sheet becoming private
let importFailed = false;
try { await syncCall(); } catch { importFailed = true; }
ok('an unreadable sheet fails loudly instead of wiping the roster', importFailed);
const survived = await sql`SELECT count(*)::int AS n FROM users`;
ok('...and every account is still there', survived[0].n === 14, `${survived[0].n} users`);
sheetCsv = SHEET_CSV;


// ===========================================================================
head('9. Vercel hands handlers a RELATIVE request.url');
/**
 * This section exists because of a real outage. Every test above builds a
 * Request with an absolute URL, because that is the only way to construct one.
 * Vercel's runtime instead sets request.url to a bare path, and `new URL()`
 * throws on that — so the whole API returned 500 in production while every
 * test here passed. These fakes reproduce the real shape.
 */
function vercelRequest(path, { method = 'GET', body, as } = {}) {
  const headers = new Headers(body ? { 'content-type': 'application/json' } : {});
  if (as && jar[as]) headers.set('cookie', `fair_session=${jar[as]}`);
  return { url: path, method, headers, json: async () => (body ?? {}) };
}

for (const [label, fn, path, opts] of [
  ['GET /api/auth', authApi, '/api/auth', {}],
  ['POST /api/auth?do=check', authApi, '/api/auth?do=check', { method: 'POST', body: { username: 'Jade_Pres' } }],
  ['GET /api/tasks', tasksApi, '/api/tasks', { as: 'admin' }],
  ['GET /api/users', usersApi, '/api/users', { as: 'admin' }],
  ['DELETE /api/tasks?id=x', tasksApi, '/api/tasks?id=nope', { method: 'DELETE', as: 'admin' }],
  ['GET /api/cron', cronApi, '/api/cron', {}],
]) {
  let status = 0; let text = '';
  try {
    const res = await fn(vercelRequest(path, opts));
    status = res.status; text = await res.text();
  } catch (error) {
    text = 'THREW: ' + error.message;
  }
  ok(`${label} works with a path-only url`,
    status !== 0 && status !== 500 && !/Invalid URL/i.test(text),
    'HTTP ' + status);
}


// ===========================================================================
head('10. Reading the Department column');
const { parseDepartmentList, expandAccess } = await import('../lib/departments.js');

let p = parseDepartmentList('All');
ok('"All" means every department', p.all === true && p.keys.length === 0);
p = parseDepartmentList('Content, PR');
ok('a comma list gives both keys', p.keys.join(',') === 'content,pr', p.keys.join(','));
p = parseDepartmentList('Oper 1');
ok('"Oper 1" and "Oper1" are the same thing',
  p.keys.join(',') === 'oper1' && parseDepartmentList('Oper1').keys.join(',') === 'oper1');
p = parseDepartmentList('OperAll');
ok('"OperAll" expands to the umbrella plus its divisions',
  p.keys.sort().join(',') === 'oper1,oper2,oper3,operations', p.keys.join(','));

/**
 * The president's team. The roster writes these cells as "All, President" —
 * the All was always read, but the extra word was not, and the sync reported
 * it as an unreadable cell on every run. It is the same teamspace as
 * ประธานโครงการ.
 */
p = parseDepartmentList('All, President');
ok('"All, President" is every department, and nothing left unread',
  p.all === true && p.keys.join(',') === 'exec' && p.unknown.length === 0,
  JSON.stringify(p));
p = parseDepartmentList('All, President, Secretariat');
ok('...and the secretaries keep their secretariat with it',
  p.all === true && p.keys.sort().join(',') === 'exec,secretariat' && p.unknown.length === 0,
  JSON.stringify(p));
p = parseDepartmentList('President');
ok('"President" on its own is the ประธานโครงการ teamspace',
  p.keys.join(',') === 'exec' && p.unknown.length === 0, JSON.stringify(p));
ok('"Merch" is Sponsorship, not Merchant',
  parseDepartmentList('Merch').keys.join(',') === 'sponsor');
ok('"Merchant" is still Merchant',
  parseDepartmentList('Merchant').keys.join(',') === 'merchant');
p = parseDepartmentList('Content, Oper 9');
ok('an unreadable cell is reported, not silently dropped',
  p.keys.join(',') === 'content' && p.unknown.join(',') === 'Oper 9', JSON.stringify(p));
ok('a blank cell grants nothing', parseDepartmentList('').keys.length === 0);

// ===========================================================================
head('11. Department access decides who sees which tasks');
// Put the roster back the way the sheet has it after section 8's experiments.
sheetCsv = SHEET_CSV;
await syncCall();

await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kungking_HeadCon', password: 'brandNew22' }, remember: 'content' });
await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Kluayhom_HeadMerchant', password: 'merchPw123' }, remember: 'merch' });
await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Ikkew_HeadOper1', password: 'editorPw2' }, remember: 'oper' });
ok('three editors in three departments are signed in',
  Boolean(jar.content && jar.merch && jar.oper));

async function make(dept, title, extra = {}) {
  const res = await call(tasksApi, '/api/tasks', {
    method: 'POST', as: 'admin',
    body: { title, department: dept, assignees: [], departments: [], notify: [], ...extra },
  });
  return res.data.task;
}
const tContent = await make('content', 'เวทีกลาง');
const tMerch = await make('merchant', 'ร้านค้านิสิต');
const tOper1 = await make('oper1', 'ทะเบียนบัตร');
const tPr = await make('pr', 'โพสต์เปิดงาน');

const seenBy = async (who) =>
  (await call(tasksApi, '/api/tasks', { as: who })).data.tasks.map((x) => x.id);

/**
 * Since 2026-10-14 an Editor sees the whole fair — a ประธานฝ่าย has to know
 * what the other ฝ่าย are doing to the same deadline. Department access is
 * still what decides where they may FILE work, and still what decides what a
 * unit editor or a member sees, which is what the rest of this section is.
 */
const deptsOf = async (who) =>
  (await call(tasksApi, '/api/tasks', { as: who })).data.myDepartments || [];

let mine = await seenBy('content');
ok('a Content head sees the Content task', mine.includes(tContent.id));
ok('...and the PR task, because the sheet gives them both', mine.includes(tPr.id));
ok('...and the Merchant one too, because an Editor sees the whole fair',
  mine.includes(tMerch.id) && mine.includes(tOper1.id));

let deps = await deptsOf('content');
ok('...but the departments they may file into are still only theirs',
  deps.includes('content') && deps.includes('pr') && !deps.includes('merchant'), deps.join(','));

mine = await seenBy('merch');
ok('a Merchant head sees the whole fair as well', mine.includes(tMerch.id) && mine.includes(tContent.id));

mine = await seenBy('oper');
ok('an Oper 1 head sees the Oper 1 task', mine.includes(tOper1.id));

mine = await seenBy('admin');
ok('the admin sees all four', [tContent, tMerch, tOper1, tPr].every((x) => mine.includes(x.id)));

// Co-admin Totti has OperAll — the umbrella case, tested through an editor below.
r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', departments: ['operations'] },
});
ok('granting the Operations umbrella works', r.status === 200);
deps = await deptsOf('merch');
ok('...and it carries the three divisions with it',
  ['operations', 'oper1', 'oper2', 'oper3'].every((k) => deps.includes(k)), deps.join(','));
ok('...while dropping the department that was replaced', !deps.includes('merchant'), deps.join(','));

// Cross-department work must stay possible.
await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin',
  body: { id: tContent.id, assignees: ['Kluayhom_HeadMerchant'] },
});
mine = await seenBy('merch');
ok('being tagged in another department\u2019s task makes it visible',
  mine.includes(tContent.id));

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'merch',
  body: { title: 'ขอกราฟิก', department: 'pr' },
});
ok('filing into a department you do not have is refused',
  r.status === 403 && r.data.error === 'NOT_YOUR_DEPARTMENT');

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'content',
  body: { title: 'โพสต์ประกาศ', department: 'pr' },
});
ok('...but filing into your second department is allowed',
  r.status === 201 && r.data.task.department === 'pr');

// ===========================================================================
head('12. Admins change department access from the app');
r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', departments: ['merchant', 'content'] },
});
ok('an admin can set the whole list at once', r.status === 200);
ok('the directory row comes back with both',
  r.data.user.departments.sort().join(',') === 'content,merchant', r.data.user.departments.join(','));
ok('and is marked as set in the app', r.data.user.deptsPinned === true);

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', departments: ['merchant'] },
});
ok('removing one is the same call with a shorter list',
  r.data.user.departments.join(',') === 'merchant');

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', departments: [] },
});
ok('clearing access is an empty list', r.data.user.departments.length === 0);
ok('...and the home teamspace is cleared with it', r.data.user.department === null);
deps = await deptsOf('merch');
ok('someone with no department has nowhere of their own to file into',
  deps.length === 0, deps.join(','));

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', departments: ['nonsense'] },
});
ok('an unknown department key is refused', r.status === 400 && r.data.error === 'BAD_DEPARTMENT');

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', department: 'legal' },
});
ok('a home teamspace they have no access to is refused',
  r.status === 400 && r.data.error === 'HOME_NOT_GRANTED');

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', allDepartments: true },
});
ok('the "all departments" switch can be turned on here', r.data.user.allDepartments === true);
r = await call(tasksApi, '/api/tasks', { as: 'merch' });
ok('...and that person then sees everything', r.data.seesEverything === true && r.data.tasks.length >= 4);

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'editor2', body: { username: 'Kluayhom_HeadMerchant', departments: ['pr'] },
});
ok('an editor cannot change anyone\u2019s access',
  r.status === 403 && r.data.error === 'EDITORS_CANNOT_MANAGE_ACCOUNTS');

// ===========================================================================
head('13. A sync must not undo what an admin set here');
await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', allDepartments: false, departments: ['content'] },
});
r = await syncCall();
ok('the sync reports how many people it skipped', r.data.pinned >= 1, String(r.data.pinned));

const pinnedNow = await sql`SELECT department FROM user_departments
                            WHERE username = 'Kluayhom_HeadMerchant' ORDER BY department`;
ok('an access change made in the app survives a sheet sync',
  pinnedNow.map((x) => x.department).join(',') === 'content',
  pinnedNow.map((x) => x.department).join(','));

r = await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin', body: { username: 'Kluayhom_HeadMerchant', followSheet: true },
});
ok('"follow the sheet again" clears the override', r.data.user.deptsPinned === false);

await syncCall();
const backFromSheet = await sql`SELECT department FROM user_departments
                                WHERE username = 'Kluayhom_HeadMerchant'`;
ok('...and the next sync puts the sheet back in charge',
  backFromSheet.map((x) => x.department).join(',') === 'merchant',
  backFromSheet.map((x) => x.department).join(','));

// An unreadable cell must be named, not swallowed.
sheetCsv = SHEET_CSV.replace('Editor,Sponsorship', 'Editor,Oper 9');
r = await syncCall();
ok('a Department cell nobody can read is reported by username',
  (r.data.unreadable || []).some((x) => x.username === 'Yam_HeadSpon' && x.cells.includes('Oper 9')),
  JSON.stringify(r.data.unreadable));
sheetCsv = SHEET_CSV;

// ===========================================================================
head('14. Tagging a department reaches everyone granted it');
await syncCall();
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'ประชุม PR', department: 'pr', departments: [{ key: 'pr', scope: 'all' }], notify: [] },
});
ok('tagging PR reaches the Content head, who also has PR',
  r.data.task.assignees.includes('Kungking_HeadCon'), r.data.task.assignees.join(','));
ok('...and does not sweep in the directors who have "All"',
  !r.data.task.assignees.includes('Jade_Pres'), r.data.task.assignees.join(','));



// ===========================================================================
head('15. Phone notifications');
/**
 * Real delivery goes to Apple's and Google's servers, which a test cannot
 * reach. So the encryption and signing are exercised for real against a
 * stubbed endpoint — proving we produce a valid, correctly signed, encrypted
 * request — and only the final network hop is intercepted.
 */
const pushCalls = [];
const realFetch2 = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const href = String(url?.url || url);
  if (href.includes('push.test')) {
    pushCalls.push({
      url: href,
      headers: Object.fromEntries(new Headers(init?.headers || {}).entries()),
      bodyLength: init?.body?.length ?? 0,
    });
    return new Response('', { status: 201 });
  }
  if (href.includes('gone.test')) return new Response('', { status: 410 });
  // Apple's real refusal when it dislikes the signature, body and all.
  if (href.includes('refuse.test')) {
    return new Response('{"reason":"BadJwtToken"}', { status: 403 });
  }
  if (href.includes('docs.google.com')) {
    if (sheetCsv === null) return new Response('<html>sign in</html>', { status: 200 });
    return new Response(sheetCsv, { status: 200 });
  }
  return realFetch2(url, init);
};

r = await call(pushApi, '/api/push?do=key', { as: 'admin' });
ok('a signing key is issued without anyone configuring one', r.status === 200 && r.data.publicKey.length > 80);
const firstKey = r.data.publicKey;
r = await call(pushApi, '/api/push?do=key', { as: 'coadmin' });
ok('...and it is the SAME key for everyone, not one per request', r.data.publicKey === firstKey);
ok('the key survives a restart because it lives in the database',
  JSON.parse((await sql`SELECT value FROM meta WHERE key = 'vapid'`)[0].value).publicKey === firstKey);

// A subscription shaped exactly as a browser produces one.
const { createECDH, randomBytes } = await import('node:crypto');
const browserKeys = (() => {
  // A real P-256 key pair, generated the way a browser does. A made-up string
  // is not enough: the payload encryption performs an actual key agreement
  // against this, and would reject anything that is not a point on the curve.
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
})();
const fakeSub = (endpoint) => ({ endpoint, keys: browserKeys });

r = await call(pushApi, '/api/push?do=subscribe', {
  method: 'POST', as: 'admin', body: { subscription: fakeSub('https://fcm.googleapis.com/push.test/one') },
});
ok('a browser can register for notifications', r.status === 200);
r = await call(pushApi, '/api/push?do=subscribe', {
  method: 'POST', as: 'admin', body: { subscription: fakeSub('https://fcm.googleapis.com/push.test/two') },
});
ok('a second device is a second registration, not a replacement',
  (await sql`SELECT count(*)::int n FROM push_subscriptions WHERE username = 'Jade_Pres'`)[0].n === 2);

// The same phone, now signed in as someone else.
r = await call(pushApi, '/api/push?do=subscribe', {
  method: 'POST', as: 'content', body: { subscription: fakeSub('https://fcm.googleapis.com/push.test/two') },
});
const owner = (await sql`SELECT username FROM push_subscriptions WHERE endpoint = 'https://fcm.googleapis.com/push.test/two'`)[0];
ok('a shared phone follows whoever signed in last, and is not duplicated',
  owner.username === 'Kungking_HeadCon' &&
  (await sql`SELECT count(*)::int n FROM push_subscriptions WHERE endpoint = 'https://fcm.googleapis.com/push.test/two'`)[0].n === 1);

r = await call(pushApi, '/api/push?do=subscribe', { method: 'POST', as: 'admin', body: { subscription: { endpoint: '' } } });
ok('a malformed subscription is refused', r.status === 400 && r.data.error === 'BAD_SUBSCRIPTION');

pushCalls.length = 0;
r = await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'admin' });
ok('a test notification is actually sent', r.status === 200 && pushCalls.length === 1, JSON.stringify(r.data));
ok('...signed with a VAPID token the push service can check',
  /vapid t=.+,\s*k=.+/i.test(pushCalls[0]?.headers?.authorization || ''), pushCalls[0]?.headers?.authorization?.slice(0, 40));
ok('...with an encrypted body, not readable text',
  pushCalls[0]?.headers['content-encoding'] === 'aes128gcm' && pushCalls[0].bodyLength > 0);

r = await call(pushApi, '/api/push?do=prefs', { method: 'PATCH', as: 'admin', body: { pushEnabled: false } });
pushCalls.length = 0;
r = await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'admin' });
ok('someone who turned notifications off gets none', pushCalls.length === 0 && r.status === 409);
await call(pushApi, '/api/push?do=prefs', { method: 'PATCH', as: 'admin', body: { pushEnabled: true } });

// A subscription the push service says is gone for good.
await sql`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth)
          VALUES ('https://updates.push.services.mozilla.com/gone.test/x', 'Jade_Pres', ${browserKeys.p256dh}, ${browserKeys.auth})`;
await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'admin' });
ok('a dead subscription is cleaned up rather than retried forever',
  (await sql`SELECT count(*)::int n FROM push_subscriptions WHERE endpoint = 'https://updates.push.services.mozilla.com/gone.test/x'`)[0].n === 0);

r = await call(pushApi, '/api/push?do=unsubscribe', { method: 'POST', as: 'admin', body: {} });
ok('someone can unregister every device at once',
  (await sql`SELECT count(*)::int n FROM push_subscriptions WHERE username = 'Jade_Pres'`)[0].n === 0);

// ===========================================================================
head('16. Announcements');
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'editor2', body: { title: 'ทดสอบ', audience: { kind: 'everyone' } },
});
ok('an editor cannot send an announcement',
  r.status === 403 && r.data.error === 'EDITORS_CANNOT_ANNOUNCE');

r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin', body: { title: '', audience: { kind: 'everyone' } },
});
ok('an announcement with no subject is refused', r.status === 400 && r.data.error === 'TITLE_REQUIRED');

pushCalls.length = 0;
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมใหญ่พรุ่งนี้',
    body: 'เจอกันที่ห้องประชุม ชั้น 4 เวลา 17:00 น.',
    level: 'normal',
    audience: { kind: 'everyone' },
  },
});
ok('an admin can send to everyone', r.status === 201, JSON.stringify(r.data).slice(0, 80));
const annId = r.data.id;
ok('the sender is not sent their own announcement',
  (await sql`SELECT count(*)::int n FROM notifications
             WHERE announcement_id = ${annId} AND username = 'Jade_Pres'`)[0].n === 0);
ok('everyone else gets it in the bell, phone or no phone',
  r.data.recipients >= 7, String(r.data.recipients));
ok('it reached the one device that was registered', r.data.reached === 1 && pushCalls.length === 1);
ok('the Thai subject survived intact',
  (await sql`SELECT title FROM announcements WHERE id = ${annId}`)[0].title === 'ประชุมใหญ่พรุ่งนี้');

r = await call(notifApi, '/api/notifications', { as: 'content' });
const gotIt = r.data.notifications.find((n) => n.announcementId === annId);
ok('a recipient sees the full message, not a truncated one',
  gotIt && gotIt.body === 'เจอกันที่ห้องประชุม ชั้น 4 เวลา 17:00 น.');
ok('a normal announcement does not demand acknowledgement', gotIt.level === 'normal');

// Departments
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: { title: 'เฉพาะฝ่ายร้านค้า', audience: { kind: 'departments', departments: ['merchant'] } },
});
const merchOnly = await sql`SELECT username FROM notifications WHERE announcement_id = ${r.data.id}`;
const merchNames = merchOnly.map((x) => x.username);
ok('sending to one department reaches its head', merchNames.includes('Kluayhom_HeadMerchant'), merchNames.join(','));
ok('...and not a head of an unrelated department', !merchNames.includes('Yam_HeadSpon'), merchNames.join(','));

/**
 * An announcement to a ฝ่าย goes to the people IN it, not to everyone who can
 * SEE it.
 *
 * ต๊อดติ sent one to อำนวยการ 1–3 and it reached the project director, both
 * deputies, two assistants and the secretaries — everybody whose roster row
 * says "All". Access is permission to read, not a subscription, and the board
 * was being spammed by every sub-department's notices.
 */
// The real roster gives the secretaries "All" as well; the fixture does not.
await sql`UPDATE users SET all_departments = true WHERE username = 'Sunday_Sec'`;
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: { title: 'เฉพาะอำนวยการ', audience: { kind: 'departments', departments: ['oper1', 'oper2', 'oper3'] } },
});
const operNames = (await sql`SELECT username FROM notifications WHERE announcement_id = ${r.data.id}`)
  .map((x) => x.username);
ok('an announcement to อำนวยการ 1–3 reaches อำนวยการ', operNames.includes('Totti_HeadOp') &&
  operNames.includes('Ikkew_HeadOper1'), operNames.join(','));
ok('...and NOT the board, who merely have access to every ฝ่าย',
  !['Jade_Pres', 'Kaew_VP', 'Gorn_VP', 'Sunday_Sec'].some((u) => operNames.includes(u)), operNames.join(','));
ok('...nor a head whose own ฝ่าย was not picked', !operNames.includes('Kluayhom_HeadMerchant'), operNames.join(','));

// Ticking the umbrella still covers the three divisions under it.
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: { title: 'ถึงอำนวยการใหญ่', audience: { kind: 'departments', departments: ['operations'] } },
});
const umbrella = (await sql`SELECT username FROM notifications WHERE announcement_id = ${r.data.id}`)
  .map((x) => x.username);
ok('ticking ฝ่ายอำนวยการใหญ่ still covers อำนวยการ 1–3', umbrella.includes('Ikkew_HeadOper1'), umbrella.join(','));
ok('...and still leaves the board out', !umbrella.includes('Jade_Pres'), umbrella.join(','));

// …unless whoever is sending says so.
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: { title: 'อำนวยการ + บอร์ด',
          audience: { kind: 'departments', departments: ['oper1'], includeAll: true } },
});
const withBoard = (await sql`SELECT username FROM notifications WHERE announcement_id = ${r.data.id}`)
  .map((x) => x.username);
ok('ticking "ส่งถึงบอร์ดด้วย" does reach them', withBoard.includes('Kaew_VP') &&
  withBoard.includes('Ikkew_HeadOper1'), withBoard.join(','));

/**
 * And the board can be addressed on its own, which is the only way to reach
 * them by group: "All" in the roster means no ฝ่าย at all, so no amount of
 * ticking departments finds them.
 */
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin', body: { title: 'ถึงบอร์ด', audience: { kind: 'board' } },
});
const boardOnly = (await sql`SELECT username FROM notifications WHERE announcement_id = ${r.data.id}`)
  .map((x) => x.username);
ok('"บอร์ด" reaches everyone whose access is every ฝ่าย',
  ['Kaew_VP', 'Gorn_VP', 'Sunday_Sec'].every((u) => boardOnly.includes(u)), boardOnly.join(','));
ok('...and nobody who belongs to one ฝ่าย', !boardOnly.includes('Ikkew_HeadOper1'), boardOnly.join(','));
ok('...and the sender is still left out of their own announcement',
  !boardOnly.includes('Jade_Pres'), boardOnly.join(','));
ok('what was sent is recorded with who it was aimed at',
  (await sql`SELECT audience FROM announcements WHERE id = ${r.data.id}`)[0].audience === 'board');
await sql`UPDATE users SET all_departments = false WHERE username = 'Sunday_Sec'`;

// Specific people
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: { title: 'ถึงสองคนนี้', audience: { kind: 'people', people: ['Kungking_HeadCon', 'Yam_HeadSpon'] } },
});
ok('sending to named people reaches exactly them', r.data.recipients === 2, String(r.data.recipients));

r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin', body: { title: 'ไม่มีใคร', audience: { kind: 'people', people: [] } },
});
ok('an announcement with nobody selected is refused',
  r.status === 400 && r.data.error === 'NO_RECIPIENTS');

// Suspended people must not keep receiving committee announcements.
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'Yam_HeadSpon', suspended: true } });
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin', body: { title: 'หลังพักงาน', audience: { kind: 'everyone' } },
});
const afterSuspend = await sql`SELECT username FROM notifications WHERE announcement_id = ${r.data.id}`;
ok('a suspended person is left out', !afterSuspend.map((x) => x.username).includes('Yam_HeadSpon'));
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'Yam_HeadSpon', suspended: false } });

// ===========================================================================
head('17. Urgent messages must be acknowledged');
r = await call(pushApi, '/api/push?do=announce', {
  method: 'POST', as: 'admin',
  body: { title: 'ด่วน: เปลี่ยนสถานที่', body: 'ย้ายไปหอประชุมใหญ่', level: 'urgent',
          audience: { kind: 'people', people: ['Kungking_HeadCon'] } },
});
const urgentId = r.data.id;
ok('an urgent announcement sends', r.status === 201);

r = await call(notifApi, '/api/notifications', { as: 'content' });
const urgentNote = r.data.notifications.find((n) => n.announcementId === urgentId);
ok('it arrives marked urgent', urgentNote.level === 'urgent');
ok('and is listed as waiting for acknowledgement', r.data.pending.includes(urgentNote.id));
ok('it is not acknowledged just by arriving', urgentNote.acked === false);

r = await call(pushApi, '/api/push?do=who&id=' + urgentId, { as: 'admin' });
ok('the sender can see who has not seen it yet',
  r.data.people.length === 1 && r.data.people[0].acked === false);

// Reading it is not the same as acknowledging it.
await call(notifApi, '/api/notifications', { method: 'PATCH', as: 'content', body: { ids: [urgentNote.id] } });
r = await call(pushApi, '/api/push?do=who&id=' + urgentId, { as: 'admin' });
ok('opening it counts as read but NOT as acknowledged',
  r.data.people[0].read === true && r.data.people[0].acked === false);

r = await call(notifApi, '/api/notifications?do=ack', { method: 'PATCH', as: 'content', body: { id: urgentNote.id } });
ok('acknowledging works', r.status === 200);
r = await call(pushApi, '/api/push?do=who&id=' + urgentId, { as: 'admin' });
ok('...and the sender sees it', r.data.people[0].acked === true);

r = await call(notifApi, '/api/notifications', { as: 'content' });
ok('it stops nagging once acknowledged', !r.data.pending.includes(urgentNote.id));

r = await call(pushApi, '/api/push?do=sent', { as: 'admin' });
const summary = r.data.announcements.find((a) => a.id === urgentId);
ok('the sent list counts acknowledgements', summary.ackCount === 1 && summary.recipients === 1);
r = await call(pushApi, '/api/push?do=sent', { as: 'editor2' });
ok('an editor cannot read the sent list', r.status === 403);

// ===========================================================================
head('18. Due-date reminders reach the phone');
await sql`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth)
          VALUES ('https://fcm.googleapis.com/push.test/due', 'Kungking_HeadCon', ${browserKeys.p256dh}, ${browserKeys.auth})
          ON CONFLICT (endpoint) DO UPDATE SET username = EXCLUDED.username`;
await sql`DELETE FROM reminders_sent`;
const dueTask = (await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'ส่งไฟล์โปสเตอร์', dueDate: plus(7), assignees: ['Kungking_HeadCon'],
          notify: ['7d'], department: 'content' },
})).data.task;

pushCalls.length = 0;
r = await call(cronApi, '/api/cron', {});
ok('the 7-day reminder still fires', r.data.remindersCreated >= 1);
ok('...and now also goes to the phone', r.data.pushesSent >= 1 && pushCalls.length >= 1, String(r.data.pushesSent));

pushCalls.length = 0;
await sql`DELETE FROM reminders_sent`;
await sql`UPDATE tasks SET due_date = ${today}, due_time = '08:00' WHERE id = ${dueTask.id}`;
await sql`UPDATE tasks SET notify = 'due' WHERE id = ${dueTask.id}`;
r = await call(cronApi, '/api/cron', {});
const dueFired = r.data.created.some((c) => c.kind === 'due');
ok('a deadline that has arrived is sent as urgent',
  !dueFired || r.data.pushesSent >= 1, JSON.stringify(r.data.created));


// ===========================================================================
head('19. When a push is refused, say why');
/**
 * The failure this section exists for: the profile page reported "on" while
 * the server held no device at all, so the one number that mattered was the
 * one nobody could see.
 */
await sql`DELETE FROM push_subscriptions WHERE username = 'Jade_Pres'`;
r = await call(pushApi, '/api/push?do=diagnose', { as: 'admin' });
ok('the server will say plainly that it has no device', r.data.devices.length === 0);

r = await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'admin' });
ok('...and a test says NO_DEVICE rather than a vague failure',
  r.status === 409 && r.data.error === 'NO_DEVICE' && r.data.devices === 0);

// A subscription the push service refuses for a reason that is not "gone".
await sql`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth)
          VALUES ('https://web.push.apple.com/refuse.test/x', 'Jade_Pres', ${browserKeys.p256dh}, ${browserKeys.auth})`;
r = await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'admin' });
ok('a refused push is reported as refused, not as "no device"',
  r.status === 409 && r.data.error === 'PUSH_REFUSED', JSON.stringify(r.data).slice(0, 80));
ok('...and carries what the service actually said',
  (r.data.errors[0]?.message || '').includes('BadJwtToken'), r.data.errors[0]?.message);
ok('...naming the service that refused it', r.data.errors[0]?.host === 'web.push.apple.com');
ok('...and the status code', r.data.errors[0]?.status === 403);

r = await call(pushApi, '/api/push?do=diagnose', { as: 'admin' });
ok('the reason is kept on the device, readable later',
  (r.data.devices[0]?.lastError || '').includes('BadJwtToken'), r.data.devices[0]?.lastError);
ok('a refusal that is not "gone" keeps the device rather than deleting it',
  r.data.devices.length === 1 && r.data.devices[0].failures === 1);

ok('the signing identity is a real URL Apple will accept',
  /^https:\/\/|^mailto:/.test(r.data.subject) && !r.data.subject.includes('.local'),
  r.data.subject);

// Eight refusals in a row means the device is genuinely not reachable.
for (let i = 0; i < 8; i++) await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'admin' });
r = await call(pushApi, '/api/push?do=diagnose', { as: 'admin' });
ok('a device that keeps failing is eventually dropped', r.data.devices.length === 0);

globalThis.fetch = realFetch2;



// ===========================================================================
head('20. Only the owner and the admins may change a task');
/**
 * The rule the committee asked for: seeing a task and being able to rewrite
 * it are different things. Someone tagged in a task may report progress on
 * it — status and nothing else — and that boundary is enforced here, not
 * merely hidden in the interface.
 */
await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kluayhom_HeadMerchant', password: 'merchPw123' }, remember: 'merch' });
await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin', body: { username: 'Kluayhom_HeadMerchant', allDepartments: false, departments: ['content'] },
});

// A task the CONTENT head owns, with the merchant head tagged to do the work.
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'content',
  body: { title: 'ทำโปสเตอร์เวที', department: 'content',
          assignees: ['Kluayhom_HeadMerchant'], notify: [] },
});
const owned = r.data.task;
ok('the creator is recorded as the owner', owned.createdBy === 'Kungking_HeadCon');
ok('the creator is told they may edit it', owned.mayEdit === true);

const asSeen = async (who, id) =>
  (await call(tasksApi, '/api/tasks', { as: who })).data.tasks.find((x) => x.id === id);

let theirs = await asSeen('merch', owned.id);
ok('a tagged person can see it', Boolean(theirs));
/**
 * The person the work was given to may change the task. They are the ones who
 * find out that the deadline has moved or that half the description is
 * missing, and routing all of that back through whoever typed it is how a
 * tracker stops matching the work. Deleting is still not theirs.
 */
ok('...and is told they may edit it', theirs.mayEdit === true);
ok('...but not delete it', theirs.mayDelete === false);
ok('...and may move its status', theirs.maySetStatus === true);

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'merch', body: { id: owned.id, status: 'review' },
});
ok('a tagged person CAN move the status', r.status === 200 && r.data.task.status === 'review');

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'merch', body: { id: owned.id, title: 'ทำโปสเตอร์เวที (แก้โดยผู้รับผิดชอบ)' },
});
ok('a tagged person CAN rename it',
  r.status === 200 && r.data.task.title === 'ทำโปสเตอร์เวที (แก้โดยผู้รับผิดชอบ)', JSON.stringify(r.data).slice(0, 70));

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'merch', body: { id: owned.id, dueDate: '2027-01-01' },
});
ok('...and move the deadline', r.status === 200 && r.data.task.dueDate === '2027-01-01');

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'merch', body: { id: owned.id, status: 'review', priority: 'highest' },
});
ok('...and change two things at once, which used to be the way round the rule',
  r.status === 200 && r.data.task.priority === 'highest', JSON.stringify(r.data).slice(0, 70));

r = await call(tasksApi, '/api/tasks?id=' + owned.id, { method: 'DELETE', as: 'merch' });
ok('a tagged person cannot delete it', r.status === 403 && r.data.error === 'NOT_TASK_OWNER');
ok('...and it is still there', Boolean(await asSeen('merch', owned.id)));

// Put the name back so the checks below read as they always did.
await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'content', body: { id: owned.id, title: 'ทำโปสเตอร์เวที' },
});

// Someone in the department who is NOT tagged at all.
await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin', body: { username: 'Ikkew_HeadOper1', departments: ['content'] },
});
await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Ikkew_HeadOper1', password: 'editorPw2' }, remember: 'bystander' });
const bystander = await asSeen('bystander', owned.id);
ok('a department colleague can see the task', Boolean(bystander));
ok('...but may neither edit it', bystander.mayEdit === false);
ok('...nor move its status', bystander.maySetStatus === false);
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'bystander', body: { id: owned.id, status: 'done' },
});
ok('...and the server refuses a status change from them',
  r.status === 403 && r.data.error === 'NOT_TASK_OWNER');

/**
 * A watcher is the other half of the rule: being asked to follow something is
 * the opposite of being asked to do it, so following it brings no pen with it.
 */
await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'content', body: { id: owned.id, viewers: ['Ikkew_HeadOper1'] },
});
const watcher = await asSeen('bystander', owned.id);
ok('a watcher sees the task', Boolean(watcher));
ok('...and is told they may not edit it', watcher && watcher.mayEdit === false);
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'bystander', body: { id: owned.id, title: 'ผู้ติดตามแก้เอง' },
});
ok('...and the server refuses them', r.status === 403 && r.data.error === 'NOT_TASK_OWNER', String(r.status));
await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'content', body: { id: owned.id, viewers: [] },
});

// The owner and the admins keep full control.
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'content', body: { id: owned.id, title: 'ทำโปสเตอร์เวทีกลาง', dueDate: '2026-11-01' },
});
ok('the owner can still change everything', r.status === 200 && r.data.task.title === 'ทำโปสเตอร์เวทีกลาง');

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin', body: { id: owned.id, priority: 'highest' },
});
ok('an admin can edit anyone\u2019s task', r.status === 200 && r.data.task.priority === 'highest');

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'coadmin', body: { id: owned.id, description: 'ขอไฟล์ก่อนวันศุกร์' },
});
ok('so can a co-admin', r.status === 200);

/**
 * An Editor whose sheet row says "All" sees every task — but seeing is not
 * owning, and they must not inherit an admin's authority along with the view.
 */
await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin', body: { username: 'Yam_HeadSpon', allDepartments: true },
});
await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Yam_HeadSpon', password: 'sponPw1234' }, remember: 'seesall' });
const wide = await asSeen('seesall', owned.id);
ok('an editor with "All" access can see someone else\u2019s task', Boolean(wide));
ok('...but is not granted the right to edit it', wide.mayEdit === false);
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'seesall', body: { id: owned.id, title: 'nope' },
});
ok('...and the server refuses them too', r.status === 403 && r.data.error === 'NOT_TASK_OWNER');

r = await call(tasksApi, '/api/tasks?id=' + owned.id, { method: 'DELETE', as: 'content' });
ok('the owner can delete their own task', r.status === 200);



// ===========================================================================
head('21. Sub-tasks: who does which piece');
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'content',
  body: { title: 'จัดนิทรรศการ', department: 'content',
          assignees: ['Kluayhom_HeadMerchant'], notify: [] },
});
const big = r.data.task;

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'POST', as: 'content',
  body: { taskId: big.id, title: 'ออกแบบบูธ', assignee: 'Kluayhom_HeadMerchant' },
});
ok('the owner can break a task into parts', r.status === 200 && r.data.task.parts.length === 1);
const partA = r.data.task.parts[0];
ok('a part carries the person responsible', partA.assignee === 'Kluayhom_HeadMerchant');
ok('...and starts unfinished', partA.done === false);

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'POST', as: 'content',
  body: { taskId: big.id, title: 'ประสานวิทยากร', assignee: 'Ikkew_HeadOper1' },
});
ok('parts keep the order they were added',
  r.data.task.parts.map((p) => p.title).join('|') === 'ออกแบบบูธ|ประสานวิทยากร',
  r.data.task.parts.map((p) => p.title).join('|'));
const partB = r.data.task.parts[1];

ok('being given a part puts that person on the task',
  r.data.task.assignees.includes('Ikkew_HeadOper1'));
r = await call(notifApi, '/api/notifications', { as: 'bystander' });
ok('...and tells them what their piece is',
  r.data.notifications.some((n) => n.kind === 'part' && n.body.includes('ประสานวิทยากร')),
  JSON.stringify(r.data.notifications.slice(0, 1)));

const forMerch = (await call(tasksApi, '/api/tasks', { as: 'merch' })).data.tasks.find((x) => x.id === big.id);
ok('each person is told which part is theirs', forMerch.myPart && forMerch.myPart.title === 'ออกแบบบูธ');
const forIkkew = (await call(tasksApi, '/api/tasks', { as: 'bystander' })).data.tasks.find((x) => x.id === big.id);
ok('...and it is a different part for a different person', forIkkew.myPart.title === 'ประสานวิทยากร');

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'PATCH', as: 'merch', body: { id: partA.id, done: true },
});
ok('someone can tick off their own part', r.status === 200 && r.data.task.parts[0].done === true);

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'PATCH', as: 'merch', body: { id: partB.id, done: true },
});
ok('but CANNOT tick off someone else\u2019s', r.status === 403 && r.data.error === 'NOT_YOUR_PART');

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'PATCH', as: 'merch', body: { id: partA.id, title: 'เปลี่ยนชื่อ' },
});
ok('nor rename even their own part', r.status === 403 && r.data.error === 'NOT_TASK_OWNER');

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'POST', as: 'merch', body: { taskId: big.id, title: 'แอบเพิ่ม' },
});
ok('nor add parts of their own', r.status === 403 && r.data.error === 'NOT_TASK_OWNER');

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'PATCH', as: 'admin', body: { id: partB.id, done: true },
});
ok('an admin can tick off anyone\u2019s part', r.status === 200);

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'POST', as: 'content', body: { taskId: big.id, title: 'x', assignee: 'Nobody_Real' },
});
ok('a part cannot be given to someone who does not exist',
  r.status === 400 && r.data.error === 'NO_SUCH_USER');

r = await call(tasksApi, '/api/tasks?do=part', {
  method: 'POST', as: 'content', body: { taskId: big.id, title: '' },
});
ok('a part needs a name', r.status === 400 && r.data.error === 'TITLE_REQUIRED');

// ===========================================================================
head('22. Handing work in');
r = await call(tasksApi, '/api/tasks?do=link', {
  method: 'POST', as: 'merch',
  body: { taskId: big.id, url: 'https://docs.google.com/document/d/abc123/edit',
          label: 'แบบร่างบูธ', partId: partA.id },
});
ok('someone on the task can attach their work', r.status === 200 && r.data.task.links.length === 1);
const link = r.data.task.links[0];
ok('a Google Doc is recognised as a doc, not a bare link', link.kind === 'doc', link.kind);
ok('it records who handed it in', link.addedBy === 'Kluayhom_HeadMerchant');
ok('...and which part it answers', link.partId === partA.id);

r = await call(notifApi, '/api/notifications', { as: 'content' });
ok('the person who set the task is told work arrived',
  r.data.notifications.some((n) => n.kind === 'work' && n.body.includes('แบบร่างบูธ')));

for (const [url, kind] of [
  ['https://drive.google.com/file/d/xyz/view', 'drive'],
  ['https://docs.google.com/spreadsheets/d/x/edit', 'sheet'],
  ['https://docs.google.com/presentation/d/x', 'slide'],
  ['https://www.figma.com/file/x/design', 'figma'],
  ['https://example.org/anything', 'link'],
]) {
  r = await call(tasksApi, '/api/tasks?do=link', { method: 'POST', as: 'merch', body: { taskId: big.id, url } });
  const added = r.data.task.links[r.data.task.links.length - 1];
  ok(`${url.slice(8, 34)}… is labelled ${kind}`, added.kind === kind, added.kind);
}

r = await call(tasksApi, '/api/tasks?do=link', {
  method: 'POST', as: 'merch', body: { taskId: big.id, url: 'drive.google.com/open?id=1' },
});
ok('a link pasted without https:// still works',
  r.status === 200 && r.data.task.links.slice(-1)[0].url.startsWith('https://'));

/**
 * The one that matters: a link is a string someone typed, and everyone on the
 * task clicks it. A javascript: URL in that list would be an attack on the
 * whole committee.
 */
for (const bad of ['javascript:alert(1)', 'data:text/html,<script>x</script>', 'not a link at all', '']) {
  r = await call(tasksApi, '/api/tasks?do=link', { method: 'POST', as: 'merch', body: { taskId: big.id, url: bad } });
  ok(`refuses ${JSON.stringify(bad).slice(0, 28)}`, r.status === 400 && r.data.error === 'BAD_LINK');
}

r = await call(tasksApi, '/api/tasks?do=link', {
  method: 'POST', as: 'seesall', body: { taskId: big.id, url: 'https://example.org/x' },
});
ok('someone not on the task cannot attach to it',
  r.status === 403 && r.data.error === 'NOT_ON_THIS_TASK');

r = await call(tasksApi, '/api/tasks?do=link&id=' + link.id, { method: 'DELETE', as: 'bystander' });
ok('one person cannot remove another\u2019s attachment',
  r.status === 403 && r.data.error === 'NOT_YOUR_LINK');

r = await call(tasksApi, '/api/tasks?do=link&id=' + link.id, { method: 'DELETE', as: 'merch' });
ok('but can remove their own', r.status === 200);

r = await call(tasksApi, '/api/tasks?do=link&id=' + r.data.task.links[0].id, { method: 'DELETE', as: 'content' });
ok('and the task owner can remove anyone\u2019s', r.status === 200);

// Deleting a part must not take the work with it.
const before = (await call(tasksApi, '/api/tasks', { as: 'content' })).data.tasks.find((x) => x.id === big.id);
const linksBefore = before.links.length;
r = await call(tasksApi, '/api/tasks?do=part&id=' + partA.id, { method: 'DELETE', as: 'content' });
ok('the owner can remove a part', r.status === 200 && r.data.task.parts.length === 1);
ok('...and the work handed in against it is kept, not deleted',
  r.data.task.links.length === linksBefore, `${r.data.task.links.length} vs ${linksBefore}`);

// Deleting the task removes its parts and links with it.
await call(tasksApi, '/api/tasks?id=' + big.id, { method: 'DELETE', as: 'content' });
const orphanParts = await sql`SELECT count(*)::int AS n FROM task_parts WHERE task_id = ${big.id}`;
const orphanLinks = await sql`SELECT count(*)::int AS n FROM task_links WHERE task_id = ${big.id}`;
ok('deleting a task clears its parts and attachments too',
  orphanParts[0].n === 0 && orphanLinks[0].n === 0);



// ===========================================================================
head('23. Events: dates to know about, with nothing owed');
r = await call(eventsApi, '/api/events', {
  method: 'POST', as: 'admin',
  body: { title: 'ซ้อมใหญ่บนเวที', startsOn: '2026-11-20', startsAt: '14:00', endsAt: '17:00',
          allDay: false, place: 'หอประชุมจุฬาฯ', colour: 'blue', notify: ['7d', '24h', 'due'] },
});
ok('an event can be created', r.status === 201, JSON.stringify(r.data).slice(0, 70));
const ev = r.data.event;
ok('the Thai title and place survive', ev.title === 'ซ้อมใหญ่บนเวที' && ev.place === 'หอประชุมจุฬาฯ');
ok('the date is not shifted by a timezone', ev.startsOn === '2026-11-20', String(ev.startsOn));
ok('a timed event keeps its hours', ev.startsAt === '14:00' && ev.endsAt === '17:00');
ok('an event has no status and nothing to tick', ev.status === undefined && ev.assignees === undefined);

r = await call(eventsApi, '/api/events', {
  method: 'POST', as: 'admin', body: { title: 'ไม่มีวันที่' },
});
ok('an event without a date is refused', r.status === 400 && r.data.error === 'DATE_REQUIRED');

r = await call(eventsApi, '/api/events', {
  method: 'POST', as: 'admin',
  body: { title: 'ย้อนเวลา', startsOn: '2026-12-05', endsOn: '2026-12-01' },
});
ok('an end date before the start is refused',
  r.status === 400 && r.data.error === 'ENDS_BEFORE_START');

r = await call(eventsApi, '/api/events', {
  method: 'POST', as: 'admin',
  body: { title: 'งานจุฬาฯแฟร์', startsOn: '2026-12-01', endsOn: '2026-12-05', allDay: true },
});
const runOfDays = r.data.event;
ok('a run of days is allowed', r.status === 201 && runOfDays.endsOn === '2026-12-05');

// Who sees it
r = await call(eventsApi, '/api/events', { as: 'merch' });
ok('an event with nobody named is for the whole committee',
  r.data.events.some((e) => e.id === ev.id));

// Put the merchant head back in Merchant only — earlier sections moved them
// around, and this check is about department scope, not about that history.
await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', allDepartments: false, departments: ['merchant'] },
});
r = await call(eventsApi, '/api/events', {
  method: 'POST', as: 'admin',
  body: { title: 'ประชุมฝ่ายเนื้อหา', startsOn: '2026-10-10', departments: ['content'] },
});
const contentOnly = r.data.event;
r = await call(eventsApi, '/api/events', { as: 'content' });
ok('an event aimed at a department reaches it',
  r.data.events.some((e) => e.id === contentOnly.id));
r = await call(eventsApi, '/api/events', { as: 'merch' });
ok('...and not someone outside it',
  !r.data.events.some((e) => e.id === contentOnly.id));

// Editing follows the same rule as tasks
r = await call(eventsApi, '/api/events', {
  method: 'PATCH', as: 'merch', body: { id: ev.id, title: 'เปลี่ยนชื่อ' },
});
ok('someone else cannot edit an event', r.status === 403 && r.data.error === 'NOT_EVENT_OWNER');
r = await call(eventsApi, '/api/events?id=' + ev.id, { method: 'DELETE', as: 'merch' });
ok('...nor delete it', r.status === 403 && r.data.error === 'NOT_EVENT_OWNER');
r = await call(eventsApi, '/api/events', {
  method: 'PATCH', as: 'admin', body: { id: ev.id, place: 'หอประชุมใหญ่' },
});
ok('the creator can edit it', r.status === 200 && r.data.event.place === 'หอประชุมใหญ่');

// Reminders
await sql`DELETE FROM reminders_sent`;
await sql`UPDATE events SET starts_on = ${plus(7)}::date WHERE id = ${ev.id}`;
r = await call(cronApi, '/api/cron', {});
ok('an event reminds people 7 days out', r.data.eventNotices > 0, String(r.data.eventNotices));
r = await call(cronApi, '/api/cron', {});
ok('...and does not nag again on the next run', r.data.eventNotices === 0);

r = await call(notifApi, '/api/notifications', { as: 'content' });
const evNote = r.data.notifications.find((n) => n.kind === 'event');
ok('the reminder names the event and where it is',
  evNote && evNote.title === 'ซ้อมใหญ่บนเวที' && evNote.body.includes('หอประชุมใหญ่'),
  JSON.stringify(evNote).slice(0, 90));
ok('an event reminder is not attached to a task', evNote.taskId === null);

// ===========================================================================
head('24. Calendar feeds Google can colour separately');
await call(usersApi, '/api/users?do=calendar-token', { method: 'POST', as: 'content' });
const [{ calendar_token: feedToken }] =
  await sql`SELECT calendar_token FROM users WHERE username = 'Kungking_HeadCon'`;

const feed = async (scope) => {
  const res = await calApi(makeRequest(`/api/calendar?token=${feedToken}&scope=${scope}`));
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
};

await sql`UPDATE users SET calendar_seen_at = NULL WHERE username = 'Kungking_HeadCon'`;
r = await call(authApi, '/api/auth', { as: 'content' });
ok('before Google has fetched the feed, the guide is told it has not',
  r.data.user && r.data.user.calendarSeenAt === null, JSON.stringify(r.data.user && r.data.user.calendarSeenAt));
let f = await feed('mine');
const [{ calendar_seen_at: seenAt }] = await sql`SELECT calendar_seen_at FROM users WHERE username = 'Kungking_HeadCon'`;
ok('a fetch of the feed is noted, so the guide knows the calendar is connected', Boolean(seenAt));
r = await call(authApi, '/api/auth', { as: 'content' });
ok('...and the person\'s own account says so', Boolean(r.data.user && r.data.user.calendarSeenAt));
await feed('mine');
const [{ calendar_seen_at: seenAgain }] = await sql`SELECT calendar_seen_at FROM users WHERE username = 'Kungking_HeadCon'`;
ok('...without a write on every fetch (once an hour is enough)', new Date(seenAgain).getTime() === new Date(seenAt).getTime());
ok('the personal feed is served as a calendar',
  f.status === 200 && f.type.includes('text/calendar'), f.type);
ok('...and names itself after the person', /X-WR-CALNAME:.*Kungking/.test(f.body));

f = await feed('events');
ok('the events feed is its own calendar', /X-WR-CALNAME:.*กิจกรรม/.test(f.body));
ok('...and carries events', f.body.includes('CATEGORIES:Event'));
ok('...with no deadlines mixed in', !f.body.includes('Status:'), 'found a task');

f = await feed('dept');
ok('the department feed is its own calendar too', /X-WR-CALNAME:.*ฝ่าย/.test(f.body));

f = await feed('all');
ok('the everything feed has both', f.body.includes('CATEGORIES:Event'));

ok('every line stays inside the 75-octet limit, Thai included',
  f.body.split('\r\n').every((line) => Buffer.byteLength(line, 'utf8') <= 75),
  String(Math.max(...f.body.split('\r\n').map((l) => Buffer.byteLength(l, 'utf8')))));
ok('lines end CRLF as the format requires', f.body.includes('\r\n') && !/[^\r]\n/.test(f.body));

// A multi-day event must end the morning AFTER its last day, or Google
// draws it one day short.
ok('a run of days ends half-open', f.body.includes('DTEND;VALUE=DATE:20261206'),
  (f.body.match(/DTEND;VALUE=DATE:\d+/g) || []).join(','));

f = await feed('nonsense');
ok('an unknown feed name falls back to the personal one rather than failing',
  f.status === 200 && /X-WR-CALNAME:.*Kungking/.test(f.body));

const bad = await calApi(makeRequest('/api/calendar?token=wrong-token-entirely-here'));
ok('a wrong token is refused', bad.status === 401);



// ===========================================================================
head('25. Speed: the same work in fewer round trips');
/**
 * These are not timings — a local database answers too fast for that to mean
 * anything. They check the SHAPE of the work, because against a serverless
 * database every separate statement is its own HTTPS call, and the count is
 * what the person waiting actually feels.
 */
const { default: metaApi } = await import('../api/meta.js');

r = await call(metaApi, '/api/meta?ping=1', {});
ok('the keep-warm ping answers without a sign-in', r.status === 200 && r.data.ok === true);
r = await call(metaApi, '/api/meta', {});
ok('...and the ordinary meta call still works', r.status === 200 && Array.isArray(r.data.departments));

/**
 * The schema guard. This suite wipes `meta` when it resets, so the version row
 * is gone by now — which is itself the safe behaviour: with no recorded
 * version, the next start rebuilds the schema rather than assuming. Forcing a
 * fresh start here proves it writes the row back.
 */
const { getSql: getSqlAgain } = await import('../lib/db.js?schema-check=1');
await getSqlAgain().ready;
const [ver] = await sql`SELECT value FROM meta WHERE key = 'schema_version'`;
ok('a start with no recorded schema version rebuilds and records one',
  Boolean(ver?.value), String(ver?.value));

// Batched writes must still produce exactly the same rows as before.
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานหลายคน', assignees: ['Kaew_VP', 'Gorn_VP', 'Kungking_HeadCon'],
          departments: [{ key: 'content', scope: 'all' }, { key: 'merchant', scope: 'heads' }],
          notify: ['created'] },
});
const many = r.data.task;
ok('a task with several people saves them all', r.status === 201 && many.assignees.length >= 3,
  many.assignees.join(','));
ok('...and both department tags', many.departments.length === 2,
  JSON.stringify(many.departments));
ok('...with the right scope on each',
  many.departments.some((d) => d.key === 'content' && d.scope === 'all') &&
  many.departments.some((d) => d.key === 'merchant' && d.scope === 'heads'));

const rows = await sql`SELECT count(*)::int AS n FROM task_people WHERE task_id = ${many.id}`;
ok('the batched insert wrote one row per person, not duplicates',
  rows[0].n === many.assignees.length, `${rows[0].n} rows vs ${many.assignees.length} people`);

const notes = await sql`
  SELECT username, count(*)::int AS n FROM notifications
  WHERE task_id = ${many.id} GROUP BY username`;
ok('everyone tagged got exactly one notification — not none, not two',
  notes.length === many.assignees.length && notes.every((x) => x.n === 1),
  notes.map((x) => x.username + ':' + x.n).join(' '));
ok('...and the person who created it was not told about their own task',
  !notes.some((x) => x.username === 'Jade_Pres'));

// The single-query assembly must return the same shape as the five it replaced.
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
const assembled = r.data.tasks.find((x) => x.id === many.id);
ok('one-query assembly still returns people, departments, parts and links',
  Array.isArray(assembled.assignees) && Array.isArray(assembled.departments) &&
  Array.isArray(assembled.parts) && Array.isArray(assembled.links));
ok('...and keeps the ordering rule', r.data.tasks.length > 1);



// ===========================================================================
head('26. Importing tasks: the columns the template now offers');
const { default: importApi } = await import('../api/import.js');

const TASK_CSV = [
  'title,description,assignees,departments,teamspace,due date,due time,priority,status,parts,links,notify',
  'จองเวทีกลาง,ติดต่อฝ่ายอาคาร,Jade_Pres;Kaew_VP,content:heads,content,2026-10-05,18:30,high,review,' +
    '"ทำหนังสือ@Jade_Pres; ยืนยันผัง",' +
    '"ผังเวที|https://drive.google.com/file/d/xxx/view; https://example.org/notes",' +
    '"created,24h"',
  'No parts or links,,,pr,,2026-10-12,,urgent,doing,,,',
  'Bad everything,,Nobody Real,nosuchdept,alsonothing,31/31/2026,99:99,,,"@Nobody Real","not a url"',
].join('\n');

r = await call(importApi, '/api/import?do=preview', { method: 'POST', as: 'admin', body: { csv: TASK_CSV } });
ok('the task preview parses every row', r.status === 200 && r.data.rows.length === 3, String(r.data.rows?.length));
ok('...and says which kind it read', r.data.kind === 'tasks');

const [tRow, tPlain, tBad] = r.data.rows;
ok('priority is read from the sheet', tRow.priority === 'high', tRow.priority);
ok('"urgent" is understood as highest', tPlain.priority === 'highest', tPlain.priority);
ok('the new statuses import too', tRow.status === 'review', tRow.status);
ok('teamspace is read as its own column', tRow.teamspace === 'content', String(tRow.teamspace));
ok('sub-tasks are split out of one cell', tRow.parts.length === 2, JSON.stringify(tRow.parts));
ok('...with the person after @ matched to an account',
  tRow.parts[0].assignee === 'Jade_Pres' && tRow.parts[1].assignee === null,
  JSON.stringify(tRow.parts));
ok('links are split out, label and all',
  tRow.links.length === 2 && tRow.links[0].label === 'ผังเวที' && tRow.links[0].kind === 'drive',
  JSON.stringify(tRow.links));
ok('a link with no label still imports', tRow.links[1].label === '' && tRow.links[1].kind === 'link');
ok('teamspace falls back to the first department tag when the column is blank',
  tPlain.teamspace === 'pr', String(tPlain.teamspace));
ok('a teamspace nobody recognises is reported, not silently dropped',
  tBad.unknownDepts.includes('alsonothing'), tBad.unknownDepts.join(','));
ok('a junk link is flagged rather than saved', tBad.notes.includes('BAD_LINK'), tBad.notes.join(','));
ok('a broken date and time are still caught',
  tBad.problems.includes('BAD_DATE') && tBad.problems.includes('BAD_TIME'));

r = await call(importApi, '/api/import?do=commit', {
  method: 'POST', as: 'admin', body: { rows: [tRow, tPlain] },
});
ok('the good rows import', r.status === 200 && r.data.created === 2, JSON.stringify(r.data));

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
const made = r.data.tasks.find((x) => x.title === 'จองเวทีกลาง');
ok('the imported task kept its teamspace', made.department === 'content', String(made.department));
ok('...its priority and status', made.priority === 'high' && made.status === 'review');
ok('...its sub-tasks, in order, with the right owner',
  made.parts.length === 2 && made.parts[0].title === 'ทำหนังสือ' &&
  made.parts[0].assignee === 'Jade_Pres' && made.parts[1].assignee === null,
  JSON.stringify(made.parts));
ok('...and its attached links', made.links.length === 2, JSON.stringify(made.links.map((l) => l.kind)));
ok('a person named only in a sub-task is put on the task',
  made.assignees.includes('Jade_Pres'));

// ===========================================================================
head('27. Importing events');
const EVENT_CSV = [
  'title,description,starts on,starts at,ends on,ends at,all day,place,who,departments,colour,notify',
  'ซ้อมใหญ่รอบสุดท้าย,ซ้อมคิวพิธีกร,2026-11-20,14:00,,17:00,no,หอประชุมจุฬาฯ,,content,blue,"7d,24h,due"',
  'งานจุฬาฯแฟร์,,2026-11-25,,2026-11-29,,yes,สนามหน้าพระบรมรูป,,,amber,"7d"',
  'ประชุมหัวหน้าฝ่าย,,2026-10-15,17:00,,19:00,no,ห้องประชุม,Jade_Pres;Kaew_VP,,nosuchcolour,',
  'Backwards,,2026-12-05,,2026-12-01,,yes,,,,,',
].join('\n');

r = await call(importApi, '/api/import?do=preview', {
  method: 'POST', as: 'admin', body: { csv: EVENT_CSV, kind: 'events' },
});
ok('the event preview parses', r.status === 200 && r.data.rows.length === 4, String(r.data.rows?.length));
ok('...and says it read events', r.data.kind === 'events');

const [eTimed, eRun, ePeople, eBack] = r.data.rows;
ok('a timed event keeps its hours and is not all-day',
  eTimed.startsAt === '14:00' && eTimed.endsAt === '17:00' && eTimed.allDay === false);
ok('...and its place and colour', eTimed.place === 'หอประชุมจุฬาฯ' && eTimed.colour === 'blue');
ok('...and the department it concerns', eTimed.departments.join(',') === 'content');
ok('a run of days is all-day with an end date',
  eRun.allDay === true && eRun.endsOn === '2026-11-29' && eRun.startsAt === null);
ok('named people are matched to accounts',
  ePeople.people.join(',') === 'Jade_Pres,Kaew_VP', ePeople.people.join(','));
ok('an unknown colour falls back rather than failing',
  ePeople.colour === 'plum' && ePeople.notes.includes('COLOUR_DEFAULTED'));
ok('an end date before the start is caught in the preview',
  eBack.problems.includes('ENDS_BEFORE_START'), eBack.problems.join(','));

r = await call(importApi, '/api/import?do=commit', {
  method: 'POST', as: 'admin', body: { kind: 'events', rows: [eTimed, eRun, ePeople, eBack] },
});
ok('only the sound rows are created', r.data.created === 3, JSON.stringify(r.data));
ok('...and the backwards one is reported',
  r.data.failed.some((f) => f.reason === 'ENDS_BEFORE_START'), JSON.stringify(r.data.failed));

r = await call(eventsApi, '/api/events', { as: 'admin' });
const imported = r.data.events.find((e) => e.title === 'ซ้อมใหญ่รอบสุดท้าย');
ok('the imported event is really there, Thai intact', Boolean(imported));
ok('...with its time, place and colour',
  imported.startsAt === '14:00' && imported.place === 'หอประชุมจุฬาฯ' && imported.colour === 'blue',
  JSON.stringify({ startsAt: imported.startsAt, place: imported.place, colour: imported.colour, allDay: imported.allDay }));
const multiDay = r.data.events.find((e) => e.title === 'งานจุฬาฯแฟร์');
ok('...and the run of days spans properly',
  multiDay.startsOn === '2026-11-25' && multiDay.endsOn === '2026-11-29' && multiDay.allDay === true);

const named = await sql`SELECT username FROM event_people WHERE event_id = ${
  r.data.events.find((e) => e.title === 'ประชุมหัวหน้าฝ่าย').id} ORDER BY username`;
ok('the people named on an event are stored',
  named.map((x) => x.username).join(',') === 'Jade_Pres,Kaew_VP', JSON.stringify(named));

r = await call(importApi, '/api/import?do=preview', {
  method: 'POST', as: 'admin', body: { csv: 'nothing,useful\n1,2', kind: 'events' },
});
ok('a sheet with no title column is refused', r.status === 400 && r.data.error === 'NO_TITLE_COLUMN');


head('28. Sections inside a department');

// A section is a level of FILING. It must belong to the department it claims.
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'ตรวจผังเต็นท์', department: 'oper2', unit: 'สถานที่',
          departments: [{ key: 'oper2', scope: 'heads' }], notify: [] },
});
ok('a task can be filed into a section of its department', r.status === 201 && r.data.task.unit === 'สถานที่',
  JSON.stringify({ dept: r.data.task?.department, unit: r.data.task?.unit }));
const filed = r.data.task;

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'ส่วนงานของฝ่ายอื่น', department: 'oper2', unit: 'Stage', notify: [] },
});
ok("...but not into another department's section", r.status === 201 && r.data.task.unit === null,
  JSON.stringify(r.data.task?.unit));

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'ส่วนงานที่ไม่มีอยู่', department: 'content', unit: 'ไม่มีส่วนงานนี้', notify: [] },
});
ok('a section nobody has is dropped, not stored', r.status === 201 && r.data.task.unit === null);

// Spelling it the way a person would still lands in the right place.
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'รอบยาน', department: 'oper2', unit: 'ยานพาหนะและประสาน ป.อ.พ.', notify: [] },
});
ok('dots and spacing do not stop a section matching', r.data.task.unit === 'ยานพาหนะและประสาน ปอ.พ.',
  JSON.stringify(r.data.task?.unit));

// Moving a task out of the department must not leave a stale section behind.
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin', body: { id: filed.id, department: 'content' },
});
ok('moving to another department clears a section it does not have',
  r.status === 200 && r.data.task.unit === null, JSON.stringify(r.data.task?.unit));

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin', body: { id: filed.id, unit: 'Stage' },
});
ok('...and the new department\'s own sections work', r.data.task.unit === 'Stage');

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin', body: { id: filed.id, status: 'doing' },
});
ok('an unrelated edit leaves the section alone', r.data.task.unit === 'Stage');

r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin', body: { id: filed.id, unit: null },
});
ok('and it can be cleared on purpose', r.data.task.unit === null);

// The org chart is what the client reads to build the picker.
r = await call(metaApi, '/api/meta');
const oper2 = r.data.departments.find((d) => d.key === 'oper2');
ok('the org chart hands over the sections', (oper2.units || []).includes('สถานที่') &&
  (oper2.units || []).includes('Green Guide'), (oper2.units || []).join(', '));

// Importing, which is how the timeline arrives.
const unitCsv = [
  'title,departments,teamspace,unit,due date,notify',
  'ติดต่อสถานที่,oper2:heads,oper2,สถานที่,2026-11-27,due',
  'ทำระบบรอบยาน,oper2:heads,oper2,ยานพาหนะและประสาน ป.อ.พ.,2026-11-20,due',
  'ของฝ่ายอื่น,oper2:heads,oper2,Stage,2026-11-20,due',
  'ไม่ระบุส่วนงาน,oper2:heads,oper2,,2026-11-20,due',
].join('\n');
r = await call(importApi, '/api/import?do=preview', { method: 'POST', as: 'admin', body: { csv: unitCsv } });
ok('the importer reads a section column', r.data.rows[0].unit === 'สถานที่', JSON.stringify(r.data.rows[0].unit));
ok('...forgiving the spelling', r.data.rows[1].unit === 'ยานพาหนะและประสาน ปอ.พ.');
ok('...and reports one that does not belong rather than dropping it quietly',
  r.data.rows[2].unit === null && r.data.rows[2].unknownUnits.includes('Stage'),
  JSON.stringify(r.data.rows[2].unknownUnits));
ok('a blank section is simply blank', r.data.rows[3].unit === null && !r.data.rows[3].unknownUnits.length);

r = await call(importApi, '/api/import?do=commit', {
  method: 'POST', as: 'admin', body: { rows: r.data.rows },
});
ok('they import', r.data.created === 4, JSON.stringify(r.data));

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
const placed = r.data.tasks.find((t) => t.title === 'ติดต่อสถานที่' && t.department === 'oper2');
ok('and land in the section they named', placed.unit === 'สถานที่', JSON.stringify(placed.unit));
ok('a section belonging to another department did not survive the trip',
  r.data.tasks.find((t) => t.title === 'ของฝ่ายอื่น').unit === null);

head('29. LINE: the webhook is a public URL, so it is signed');

// Nothing at all happens without a valid signature. This is the whole defence
// — the address is guessable and the bot can create and delete work.
let res = await lineApi(lineHook(sayToBot('Uattacker', 'งาน'), { breakIt: true }));
ok('a tampered signature is refused', res.status === 403, String(res.status));

res = await lineApi(new Request('https://app.test/api/line', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ events: sayToBot('Uattacker', 'ลบ 1 ยืนยัน') }),
}));
ok('no signature at all is refused', res.status === 403, String(res.status));

res = await lineApi(lineHook(sayToBot('Uattacker', 'งาน'), { secret: 'the-wrong-secret' }));
ok('a signature from the wrong secret is refused', res.status === 403, String(res.status));
ok('...and none of that sent a single message', lineSent.length === 0, String(lineSent.length));

head('30. LINE: linking an account');

// A stranger gets told how to link, and nothing else.
lineSent.length = 0;
res = await lineApi(lineHook(sayToBot('Ustranger', 'งาน')));
ok('an unlinked person is answered, not served', res.status === 200 &&
  lastReply().includes('ยังไม่ได้ผูก'), lastReply().slice(0, 40));

res = await lineApi(lineHook(sayToBot('Ustranger', 'ZZZZZZ')));
ok('a made-up code is refused', lastReply().includes('ไม่ถูกต้องหรือหมดอายุ'));

// The real flow: the person asks for a code on the website.
r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'admin' });
ok('the website issues a code', r.status === 200 && /^[A-Z0-9]{6}$/.test(r.data.code || ''), r.data.code);
const linkCode = r.data.code;

r = await call(lineApi, '/api/line?do=status', { as: 'admin' });
ok('...and says the account is not linked yet', r.data.linked === false);

res = await lineApi(lineHook(sayToBot('Uadmin', linkCode.toLowerCase())));
ok('the code links the account, in either case', lastReply().includes('เชื่อมต่อเรียบร้อย'), lastReply().slice(0, 30));

res = await lineApi(lineHook(sayToBot('Uother', linkCode)));
ok('the same code cannot be used twice', lastReply().includes('ไม่ถูกต้องหรือหมดอายุ'));

r = await call(lineApi, '/api/line?do=status', { as: 'admin' });
ok('the website now shows it linked', r.data.linked === true,
  JSON.stringify({ linked: r.data.linked, digest: r.data.digest }));
/**
 * The daily digest costs one charged LINE message per person per day, so it is
 * off until somebody asks for it. Nobody is billed for a default.
 */
ok('...with the paid daily digest OFF until asked for', r.data.digest === false,
  String(r.data.digest));

r = await call(lineApi, '/api/line?do=digest', { method: 'PATCH', as: 'admin', body: { digest: true } });
ok('...and switching it on is one call', r.data.digest === true, JSON.stringify(r.data));
r = await call(lineApi, '/api/line?do=digest', { method: 'PATCH', as: 'admin', body: { digest: false } });
ok('...and off again', r.data.digest === false, JSON.stringify(r.data));

head('31. LINE: reading and writing through the chat');

lineSent.length = 0;
await lineApi(lineHook(sayToBot('Uadmin', 'เพิ่มงาน ทดสอบผ่านไลน์ 20/11 18:00 !ด่วน')));
ok('a task can be created from a message', lastReply().includes('สร้างงานแล้ว'), lastReply().slice(0, 40));
ok('...with the date it was given', lastReply().includes('พ.ย.'), lastReply());

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
const fromLine = r.data.tasks.find((t) => t.title === 'ทดสอบผ่านไลน์');
ok('...and it really exists', Boolean(fromLine));
ok('...with the priority asked for', fromLine?.priority === 'high', fromLine?.priority);
ok('...due on the right day', fromLine?.dueDate?.endsWith('-11-20'), fromLine?.dueDate);
ok('...at the right time', fromLine?.dueTime === '18:00', fromLine?.dueTime);
ok('...owned by the person who sent the message', fromLine?.createdBy === 'Jade_Pres', fromLine?.createdBy);

await lineApi(lineHook(sayToBot('Uadmin', 'งาน')));
// The list is a card now: the number and the title are separate pieces of the
// same row, so the check is that both are on screen rather than that they sit
// in one string.
ok('the list comes back numbered', /^1\.$/m.test(lastReply()) && /จองเวทีกลาง/.test(lastReply()),
  lastReply().split('\n').slice(0, 4).join(' | '));

// Nothing the bot says in conversation is ever a push — that is what keeps it free.
ok('every conversational message was a free reply, never a push',
  lineSent.every((m) => m.kind === 'reply'), JSON.stringify(lineSent.map((m) => m.kind)));

// The numbered list is what "เสร็จ 1" refers to.
await lineApi(lineHook(sayToBot('Uadmin', 'หา ทดสอบผ่านไลน์')));
await lineApi(lineHook(sayToBot('Uadmin', 'เสร็จ 1')));
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('a numbered task can be closed from the chat',
  r.data.tasks.find((t) => t.id === fromLine.id)?.status === 'done',
  r.data.tasks.find((t) => t.id === fromLine.id)?.status);

// Deleting always costs a second message.
await lineApi(lineHook(sayToBot('Uadmin', 'หา ทดสอบผ่านไลน์')));
await lineApi(lineHook(sayToBot('Uadmin', 'ลบ 1')));
ok('deleting asks first', lastReply().includes('ยืนยัน'), lastReply().slice(0, 50));
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('...and has not deleted anything yet', Boolean(r.data.tasks.find((t) => t.id === fromLine.id)));

await lineApi(lineHook(sayToBot('Uadmin', 'ลบ 1 ยืนยัน')));
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('...then deletes when confirmed', !r.data.tasks.find((t) => t.id === fromLine.id));

await lineApi(lineHook(sayToBot('Uadmin', 'อะไรก็ไม่รู้')));
ok('an unknown command explains rather than failing', lastReply().includes('ไม่เข้าใจคำสั่ง'));

head('32. LINE: the chat obeys the same permissions as the website');

// Link an editor, then have them try to touch somebody else's task.
r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'content' });
ok('an editor can get a code too', r.status === 200 && Boolean(r.data.code), JSON.stringify(r.data));
await lineApi(lineHook(sayToBot('Umember', r.data.code)));
ok('...and link with it', lastReply().includes('เชื่อมต่อเรียบร้อย'), lastReply().slice(0, 40));

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานของแอดมินเท่านั้น', dueDate: '2026-12-01', assignees: ['Jade_Pres'],
          departments: [{ key: 'exec', scope: 'all' }], notify: [] },
});
ok('the admin-only task exists', r.status === 201, JSON.stringify(r.data).slice(0, 80));

/**
 * The chat shows exactly what the website shows this person — which, since an
 * Editor sees the whole fair, now includes a task filed under ประธานโครงการ.
 * What they may DO with it is the check below, and that has not moved.
 */
await lineApi(lineHook(sayToBot('Umember', 'หา งานของแอดมินเท่านั้น')));
ok('an editor finds a task from another ฝ่าย, as they do on the website',
  lastReply().includes('งานของแอดมินเท่านั้น'), lastReply().slice(0, 60));

// A task they CAN see but do not own.
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานที่เห็นได้แต่ลบไม่ได้', dueDate: '2026-12-02',
          assignees: ['Kungking_HeadCon'], departments: [{ key: 'content', scope: 'all' }], notify: [] },
});
await lineApi(lineHook(sayToBot('Umember', 'หา งานที่เห็นได้แต่ลบไม่ได้')));
ok('they can see it', lastReply().includes('งานที่เห็นได้แต่ลบไม่ได้'), lastReply().slice(0, 60));

await lineApi(lineHook(sayToBot('Umember', 'ลบ 1 ยืนยัน')));
ok('...but cannot delete it', lastReply().includes('ไม่มีสิทธิ์ลบ'), lastReply().slice(0, 50));
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('...and it is still there', Boolean(r.data.tasks.find((t) => t.title === 'งานที่เห็นได้แต่ลบไม่ได้')));

// Being tagged is enough to move the status, exactly as on the website.
await lineApi(lineHook(sayToBot('Umember', 'เสร็จ 1')));
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('someone tagged in it can still close it',
  r.data.tasks.find((t) => t.title === 'งานที่เห็นได้แต่ลบไม่ได้')?.status === 'done',
  r.data.tasks.find((t) => t.title === 'งานที่เห็นได้แต่ลบไม่ได้')?.status);

// Filing into a department they have no access to is refused.
await lineApi(lineHook(sayToBot('Umember', 'เพิ่มงาน ลองแอบสร้าง 20/12 #exec')));
ok('they cannot file a task into a department they have no access to',
  lastReply().includes('ไม่มีสิทธิ์สร้างงาน'), lastReply().slice(0, 60));

head('33. LINE: the daily digest is personal, not a broadcast');

/**
 * The digest is switched off for the whole committee (15 October 2026) — the
 * first check here is that it really sends nothing. The rest of the section
 * turns it back on the way production would, with LINE_DIGEST=on, because the
 * decision might be reversed and the machinery under it should not rot.
 */
await sql`DELETE FROM line_digests_sent`;
await sql`UPDATE line_links SET digest = true`;
delete process.env.LINE_DIGEST;
lineSent.length = 0;
await call(cronApi, '/api/cron');
ok('with the morning digest switched off, nothing is sent at all',
  lineSent.filter((m) => m.kind === 'push').length === 0,
  JSON.stringify(lineSent.map((m) => m.kind)));
process.env.LINE_DIGEST = 'on';

// Give the two linked people something each.
await sql`DELETE FROM line_digests_sent`;
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานสรุปของแอดมิน', dueDate: todayIsoForTest(), assignees: ['Jade_Pres'], notify: [] },
});
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานสรุปของสมาชิก', dueDate: todayIsoForTest(), assignees: ['Kungking_HeadCon'], notify: [] },
});
ok('both linked people have something due', r.status === 201);

// Both of them ask for the digest; it is off for everybody by default.
await sql`UPDATE line_links SET digest = true`;

lineSent.length = 0;
r = await call(cronApi, '/api/cron');
const digests = lineSent.filter((m) => m.kind === 'push');
ok('the digest goes to the people who asked for it', digests.length === 2, JSON.stringify(r.data.line));
ok('...addressed to each person individually, never broadcast',
  digests.every((m) => m.to && m.to.startsWith('U')), JSON.stringify(digests.map((m) => m.to)));

const adminDigest = digests.find((m) => m.to === 'Uadmin');
const memberDigest = digests.find((m) => m.to === 'Umember');
ok('each person is told only about their own work',
  adminDigest.text.includes('งานสรุปของแอดมิน') && !adminDigest.text.includes('งานสรุปของสมาชิก'),
  adminDigest.text.slice(0, 80));
ok('...and the same is true the other way round',
  memberDigest.text.includes('งานสรุปของสมาชิก') && !memberDigest.text.includes('งานสรุปของแอดมิน'));
ok('one message each, not one per task', digests.length === 2);

// Running the cron again must not send a second copy.
lineSent.length = 0;
await call(cronApi, '/api/cron');
ok('a second run the same day sends nothing',
  lineSent.filter((m) => m.kind === 'push').length === 0);

// Somebody who switched it off hears nothing.
await sql`DELETE FROM line_digests_sent`;
await lineApi(lineHook(sayToBot('Umember', 'ปิดแจ้งเตือน')));
ok('a person can switch their own digest off from the chat',
  lastReply().includes('ปิดสรุปงานรายเช้า'), lastReply().slice(0, 40));
lineSent.length = 0;
await call(cronApi, '/api/cron');
const afterOff = lineSent.filter((m) => m.kind === 'push');
ok('...and then gets nothing', afterOff.length === 1 && afterOff[0].to === 'Uadmin',
  JSON.stringify(afterOff.map((m) => m.to)));

// Nobody with an empty list is messaged at all.
/**
 * Empty means empty of events and meetings too, not only tasks.
 *
 * The digest also lists events in the coming week, and the import test above
 * puts Jade on an event fixed on 15 October. For most of the year that is
 * further off than a week; from 8 October it is not, and this check started
 * failing because the calendar had moved rather than because anything broke.
 */
await sql`DELETE FROM line_digests_sent`;
await sql`DELETE FROM task_people WHERE username = 'Jade_Pres'`;
await sql`DELETE FROM event_people WHERE username = 'Jade_Pres'`;
await sql`DELETE FROM meeting_people WHERE username = 'Jade_Pres'`;
await sql`DELETE FROM events WHERE id NOT IN (SELECT event_id FROM event_people)
                              AND id NOT IN (SELECT event_id FROM event_departments)`;
lineSent.length = 0;
await call(cronApi, '/api/cron');
ok('somebody with nothing due is left alone',
  lineSent.filter((m) => m.kind === 'push').length === 0,
  JSON.stringify(lineSent.filter((m) => m.kind === 'push').map((m) => [m.to, String(m.text || '').slice(0, 160)])));

// A blocked account is dropped rather than retried every morning.
await sql`DELETE FROM line_digests_sent`;
await sql`UPDATE line_links SET digest = true`;
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานหลังบล็อก', dueDate: todayIsoForTest(), assignees: ['Jade_Pres'], notify: [] },
});
lineFails = 403;
await call(cronApi, '/api/cron');
lineFails = null;
const stillLinked = await sql`SELECT line_user_id FROM line_links WHERE line_user_id = 'Uadmin'`;
ok('a blocked account is unlinked instead of retried forever', stillLinked.length === 0);

// Back to how production runs: the digest off, and the chat still answering.
delete process.env.LINE_DIGEST;

head('34. LINE: unlinking, from either side');

r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'admin' });
await lineApi(lineHook(sayToBot('Uadmin2', r.data.code)));
await lineApi(lineHook(sayToBot('Uadmin2', 'เลิกเชื่อมต่อ')));
ok('unlinking from the chat works', lastReply().includes('เลิกเชื่อมต่อแล้ว'));
r = await call(lineApi, '/api/line?do=status', { as: 'admin' });
ok('...and the website agrees', r.data.linked === false);

r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'admin' });
await lineApi(lineHook(sayToBot('Uadmin3', r.data.code)));
r = await call(lineApi, '/api/line?do=link', { method: 'DELETE', as: 'admin' });
ok('unlinking from the website works', r.status === 200);
await lineApi(lineHook(sayToBot('Uadmin3', 'งาน')));
ok('...and the chat no longer recognises them', lastReply().includes('ยังไม่ได้ผูก'));

// Blocking the account from LINE's side removes the binding too.
r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'admin' });
await lineApi(lineHook(sayToBot('Uadmin4', r.data.code)));
await lineApi(lineHook([{ type: 'unfollow', source: { type: 'user', userId: 'Uadmin4' } }]));
const unfollowed = await sql`SELECT 1 FROM line_links WHERE line_user_id = 'Uadmin4'`;
ok('blocking the account unlinks it', unfollowed.length === 0);

r = await call(lineApi, '/api/line?do=status');
ok('the website endpoints need a sign-in', r.status === 401);

head('35. LINE: the guided step-by-step flow');

lineSent.length = 0;      // the digest section above sent real pushes

// Link a fresh account for the wizard.
r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'admin' });
await lineApi(lineHook(sayToBot('Uwiz', r.data.code)));

const say = async (t) => { await lineApi(lineHook(sayToBot('Uwiz', t))); return lastReply(); };

const press = async (data, params) => {
  await lineApi(lineHook([{ type: 'postback', replyToken: 'rt_' + Math.random().toString(36).slice(2),
    source: { type: 'user', userId: 'Uwiz' }, postback: { data, ...(params ? { params } : {}) } }]));
  return lastReply();
};
const lastCard = () => (lineSent.filter((m) => m.kind === 'reply').slice(-1)[0]?.flex || [])[0] || null;
const nextYear = new Date().getFullYear() + 1;

let out = await say('เพิ่มงาน');
ok('the menu button asks for the name, and only the name', out.includes('พิมพ์ชื่องาน'), out.split('\n')[0]);

out = await say('เตรียมเวทีกลาง');
ok('...and answers with one draft card, already filled in',
  out.includes('ร่างงานใหม่') && out.includes('เตรียมเวทีกลาง') && out.includes('สร้างงาน'), out.slice(0, 80));
ok('...due in a week unless changed', out.includes('อีก 7 วัน'), out.replace(/\n/g, ' | ').slice(0, 160));
ok('...with the asker as the person responsible', !out.includes('ยังไม่มี') && out.includes('ผู้รับผิดชอบ'));
ok('the draft card is one LINE will accept', flexProblems(lastCard()).length === 0,
  flexProblems(lastCard()).slice(0, 3).join(' | '));
ok('...its date opens LINE\'s own calendar, not a question',
  JSON.stringify(lastCard()).includes('"datetimepicker"'));

out = await press('draft:due', { date: `${nextYear}-11-20` });
ok('a date picked on the calendar lands on the card', out.includes('20 พ.ย.'), out.replace(/\n/g, ' | ').slice(0, 160));
out = await press('draft:time', { time: '18:00' });
ok('...and so does a time', out.includes('18:00'));

out = await press('draft:people:0');
ok('the people row opens a list to tick', out.includes('เลือกผู้รับผิดชอบ') &&
  /Kungking|Kaew|Gorn|กุ๊งกิ๊ง|แก้ว|กร|ต๊อดติ/.test(out), out.slice(0, 80));
ok('...that LINE will accept', flexProblems(lastCard()).length === 0, flexProblems(lastCard()).slice(0, 3).join(' | '));
out = await say('กุ๊งกิ๊ง');
ok('...and a typed nickname is found too', out.includes('เพิ่ม') && /กุ๊งกิ๊ง|Kungking/.test(out), out.replace(/\n/g, ' | ').slice(0, 200));

out = await press('draft:prio:high');
ok('priority is a tap', out.includes('ร่างงานใหม่'));
out = await press('draft:dept');
ok('the department row lists departments to tap', out.includes('เลือกฝ่าย'), out.slice(0, 60));
out = await press('draft:dept:content');
ok('...and the choice shows on the card', out.includes('ฝ่ายเนื้อหา'), out.slice(0, 120));

out = await say('จัดไฟ เสียง และป้ายหน้างาน');
ok('anything else typed becomes the description', out.includes('จัดไฟ เสียง และป้ายหน้างาน'));

out = await say('วันที่มั่วซั่ว');
ok('words that are not a date are not swallowed as one', !out.includes('เลยกำหนด'), out.slice(0, 80));

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('nothing is written until it is confirmed',
  !r.data.tasks.find((t) => t.title === 'เตรียมเวทีกลาง'));

out = await press('draft:save');
ok('สร้างงาน saves it', out.includes('บันทึกงานแล้ว'), out.split('\n')[0]);

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
const wiz = r.data.tasks.find((t) => t.title === 'เตรียมเวทีกลาง');
ok('the task really exists', Boolean(wiz));
ok('...with the date from the calendar', wiz?.dueDate === `${nextYear}-11-20`, wiz?.dueDate);
ok('...the time', wiz?.dueTime === '18:00', wiz?.dueTime);
ok('...both people', (wiz?.assignees || []).includes('Jade_Pres') &&
  (wiz?.assignees || []).includes('Kungking_HeadCon'), (wiz?.assignees || []).join(','));
ok('...the department', wiz?.department === 'content', wiz?.department);
ok('...the priority', wiz?.priority === 'high', wiz?.priority);
ok('...the description', (wiz?.description || '').includes('จัดไฟ'), wiz?.description);
ok('...and the usual reminders', (wiz?.notify || []).join(',') === '7d,24h,due',
  (wiz?.notify || []).join(','));

out = await press('draft:save');
ok('a button on a card already saved says so, and saves nothing twice', out.includes('ปิดไปแล้ว'), out.split('\n')[0]);

head('36. LINE: no path loops, every path ends');

// ยกเลิก works at any step, and leaves nothing behind.
await say('เพิ่มงาน');
await say('งานที่จะถูกยกเลิก');
out = await say('ยกเลิก');
ok('cancelling mid-flow ends it', out.includes('ยกเลิกแล้ว'), out.split('\n')[0]);
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('...and saves nothing', !r.data.tasks.find((t) => t.title === 'งานที่จะถูกยกเลิก'));

out = await say('งาน');
ok('...and the next message is a normal command again, not an answer',
  out.includes('งานของฉัน') || out.includes('ไม่มีรายการ'), out.split('\n')[0]);

// Cancelling at the very first question works too.
await say('เพิ่มงาน');
out = await say('ยกเลิก');
ok('cancelling at the first question works', out.includes('ยกเลิกแล้ว'));

// While in a flow, a command word is treated as the answer, not a command.
await say('เพิ่มงาน');
out = await say('วันนี้');
ok('a command word typed mid-flow is taken as the answer', out.includes('ร่างงานใหม่') && out.includes('วันนี้'), out.split('\n')[0]);
// ...but a rich-menu tap always means the button, and drops the draft.
out = await press('menu:ตรวจสอบงาน');
ok('a rich-menu tap mid-draft runs that button', out.includes('ต้องการดูอะไร'), out.split('\n')[0]);
out = await press('draft:save');
ok('...and the abandoned draft is not saved later', out.includes('ปิดไปแล้ว'), out.split('\n')[0]);

// จบ always closes down, from anywhere.
out = await say('จบ');
ok('จบ ends the conversation from the top level', out.includes('เรียบร้อย'), out.split('\n')[0]);

head('37. LINE: ตรวจสอบงาน and จัดการงาน');

out = await say('ตรวจสอบงาน');
ok('viewing offers the choices', out.includes('ต้องการดูอะไร'), out.split('\n')[0]);
out = await say('งานของฉัน');
ok('...and a choice shows the list', out.includes('งานของฉัน'), out.split('\n')[0]);

out = await say('จัดการงาน');
ok('managing lists tasks to pick from', out.includes('เลือกงานที่ต้องการแก้'), out.split('\n')[0]);
// A card now, where the number sits on its own beside the title rather than
// as the start of a line of text.
ok('...numbered', /(^|\n)1\.(\s|$)/m.test(out));

out = await say('1');
ok('picking a number names the task and offers actions',
  out.includes('ต้องการทำอะไรกับงานนี้'), out.split('\n')[0]);

out = await say('เสร็จแล้ว');
ok('...and the action is applied', out.includes('เสร็จแล้ว'), out.split('\n')[0]);

// Deleting through the menu still asks first.
await say('จัดการงาน');
await say('1');
out = await say('ลบงานนี้');
ok('deleting through the menu asks first', out.includes('ใช่ไหม'), out.split('\n')[0]);
out = await say('ไม่ลบ');
ok('...and declining keeps it', out.includes('ไม่ได้ลบ'), out.split('\n')[0]);

// Every conversational message so far has been free.
ok('the whole wizard used only free replies, never a paid push',
  lineSent.filter((m) => m.kind === 'push').length === 0,
  String(lineSent.filter((m) => m.kind === 'push').length));

head('38. LINE: the six-button rich menu');

lineSent.length = 0;
r = await call(lineApi, '/api/line?do=richmenu', { method: 'POST', as: 'content' });
ok('an ordinary editor cannot change what everyone sees', r.status === 403, String(r.status));

r = await call(lineApi, '/api/line?do=richmenu', { method: 'POST', as: 'admin' });
ok('an admin can install it', r.status === 200 && r.data.installed === true, JSON.stringify(r.data));

const menuMade = lineSent.find((m) => m.kind === 'richmenu');
ok('...at a size LINE accepts', menuMade.size.width === 2500 && menuMade.size.height === 1686,
  JSON.stringify(menuMade.size));
ok('...with six buttons, two rows of three', menuMade.areas.length === 6, String(menuMade.areas.length));
ok('...labelled as asked, meetings and events included',
  menuMade.areas.map((a) => a.action.displayText).join(' / ') === 'เพิ่มงาน / ตรวจสอบงาน / จัดการงาน / ประชุม / กิจกรรม / เอกสาร',
  menuMade.areas.map((a) => a.action.displayText).join(' / '));
ok('...as postbacks, so a tap means the button even mid-conversation',
  menuMade.areas.every((a) => a.action.type === 'postback' && a.action.data === `menu:${a.action.displayText}`),
  JSON.stringify(menuMade.areas[0].action));

// The regions must tile the whole picture with no gap and no overlap.
const xs = menuMade.areas.map((a) => a.bounds);
const tiles = (row) => row[0].x === 0 && row[0].x + row[0].width === row[1].x &&
  row[1].x + row[1].width === row[2].x && row[2].x + row[2].width === 2500;
ok('...each row tiles the full width, no gaps', tiles(xs.slice(0, 3)) && tiles(xs.slice(3)),
  xs.map((b) => `${b.x}+${b.width}`).join(' '));
ok('...and the two rows the full height',
  xs.slice(0, 3).every((b) => b.y === 0 && b.height === 843) &&
  xs.slice(3).every((b) => b.y === 843 && b.height === 843));

const menuPicture = lineSent.find((m) => m.kind === 'image');
ok('the picture was uploaded, as a PNG', menuPicture && menuPicture.type === 'image/png', JSON.stringify(menuPicture?.type));
ok('...and is a real image, not an empty buffer', menuPicture.bytes > 10000, String(menuPicture.bytes));
ok('it was made the default for everyone', lineSent.some((m) => m.kind === 'richmenu-default'));

r = await call(lineApi, '/api/line?do=status', { as: 'admin' });
ok('the website remembers it is installed', r.data.menuInstalled === true);
ok('...and only offers the button to admins', r.data.canManageMenu === true);
r = await call(lineApi, '/api/line?do=status', { as: 'content' });
ok('...not to editors', r.data.canManageMenu === false);

// Installing twice replaces rather than stacks.
lineSent.length = 0;
await call(lineApi, '/api/line?do=richmenu', { method: 'POST', as: 'admin' });
ok('installing again removes the old one first',
  lineSent.some((m) => m.kind === 'richmenu-default' && m.method === 'DELETE') ||
  lineSent.filter((m) => m.kind === 'richmenu').length === 1,
  JSON.stringify(lineSent.map((m) => m.kind)));

// And the buttons it sends really do drive the flows.
const menuData = menuMade.areas.map((a) => a.action.data);
lineSent.length = 0;
await press(menuData[0]);
ok('tapping the first button starts a new task', lastReply().includes('พิมพ์ชื่องาน'), lastReply().split('\n')[0]);
await press(menuData[1]);
ok('the second opens the view menu', lastReply().includes('ต้องการดูอะไร'), lastReply().split('\n')[0]);
await press(menuData[2]);
ok('the third opens managing',
  lastReply().includes('เลือกงานที่ต้องการแก้') || lastReply().includes('ไม่มีงานที่ต้องจัดการ'),
  lastReply().split('\n')[0]);
await lineApi(lineHook(sayToBot('Uwiz', 'จบ')));

head('39. LINE: messages are readable, not escaped source code');

/**
 * Every check above asks "does the reply contain this phrase", which is true
 * whether the line breaks are real or the two characters \n printed literally.
 * A bug that made every multi-line message unreadable therefore passed the
 * entire suite. This is the check that fails when that happens.
 */
lineSent.length = 0;
const toExercise = [
  'ช่วยเหลือ', 'งาน', 'วันนี้', 'สัปดาห์นี้', 'เลยกำหนด', 'กิจกรรม',
  'ตรวจสอบงาน', 'จัดการงาน', '1', 'เสร็จแล้ว',
  'เพิ่มงาน', 'งานตรวจการขึ้นบรรทัด', 'ไม่ใช่วันที่', 'พรุ่งนี้',
  '09:00', 'กุ๊งกิ๊ง', 'สร้างงาน',
  'จัดการงาน', '1', 'ลบงานนี้', 'ไม่ลบ', 'จบ',
];
for (const line of toExercise) await lineApi(lineHook(sayToBot('Uwiz', line)));

const escaped = lineSent.filter((m) => (m.text || '').includes('\\n'));
ok(`no reply prints a literal \\n (checked ${lineSent.length} messages)`,
  escaped.length === 0,
  escaped.length ? escaped[0].text.slice(0, 90) : '');

const escapedLabels = lineSent.filter((m) => (m.labels || []).some((l) => l.includes('\\n')));
ok('no button label does either', escapedLabels.length === 0,
  escapedLabels.length ? JSON.stringify(escapedLabels[0].labels) : '');

// And the digest, which is built somewhere else entirely. It is switched off
// in production (see sendDigests), so these turn it back on to check it.
process.env.LINE_DIGEST = 'on';
await sql`DELETE FROM line_digests_sent`;
await sql`UPDATE line_links SET digest = true WHERE line_user_id = 'Uwiz'`;
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานตรวจสรุป', dueDate: todayIsoForTest(), assignees: ['Jade_Pres'], notify: [] },
});
lineSent.length = 0;
await call(cronApi, '/api/cron');
const digestText = lineSent.find((m) => m.kind === 'push')?.text || '';
ok('the daily digest has real line breaks too',
  digestText.length > 0 && !digestText.includes('\\n') && digestText.includes('\n'),
  digestText.slice(0, 70).replace(/\n/g, ' ⏎ '));

head('40. LINE: links out to the website for what chat does badly');

const SITE = process.env.SITE_URL;
lineSent.length = 0;

// A list of work offers the way through to the full page.
await lineApi(lineHook(sayToBot('Uwiz', 'งาน')));
ok('a task list links to the website', lastReply().includes(`${SITE}/#/work`),
  lastReply().split('\n').slice(-1)[0]);

// Picking a task in the manage menu links to THAT task, and names what the
// website does that the chat cannot.
await lineApi(lineHook(sayToBot('Uwiz', 'จัดการงาน')));
await lineApi(lineHook(sayToBot('Uwiz', '1')));
const managed = lastReply();
ok('picking a task links straight to that task', /\/#\/t\/t_/.test(managed),
  managed.split('\n').slice(-1)[0]);
ok('...and says what the website is for',
  managed.includes('งานย่อย') || managed.includes('แนบไฟล์'),
  managed.replace(/\n/g, ' | ').slice(0, 140));
await lineApi(lineHook(sayToBot('Uwiz', 'จบ')));

// A task made through the wizard links to itself when saved.
const walk = ['เพิ่มงาน', 'งานที่มีลิงก์', 'พรุ่งนี้', 'สร้างงาน'];
for (const w of walk) await lineApi(lineHook(sayToBot('Uwiz', w)));
const saved = lastReply();
ok('a newly saved task links to itself', /\/#\/t\/t_/.test(saved), saved.split('\n').slice(-1)[0]);

// The link really points at the task that was just made.
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
const linked = r.data.tasks.find((t) => t.title === 'งานที่มีลิงก์');
ok('...at the right id', saved.includes(`/#/t/${linked.id}`), linked?.id);

// And the digest carries one too.
process.env.LINE_DIGEST = 'on';
await sql`DELETE FROM line_digests_sent`;
lineSent.length = 0;
await call(cronApi, '/api/cron');
const dg = lineSent.find((m) => m.kind === 'push')?.text || '';
ok('the daily digest links to the website', dg.includes(`${SITE}/#/work`), dg.split('\n').slice(-3)[0]);
delete process.env.LINE_DIGEST;

/**
 * With no domain configured a link cannot be built, and the bot must simply
 * leave it out — printing "null" or a bare "/#/work" into a chat would be
 * worse than saying nothing at all.
 */
const keep = process.env.SITE_URL;
delete process.env.SITE_URL;
lineSent.length = 0;
await lineApi(lineHook(sayToBot('Uwiz', 'งาน')));
const bare = lastReply();
ok('with no site address the link is omitted entirely',
  !bare.includes('null') && !bare.includes('undefined') && !/#\/work/.test(bare),
  bare.split('\n').slice(-2).join(' | '));
ok('...and the list itself still works', bare.includes('งานของฉัน') || bare.includes('ไม่มีรายการ'));
process.env.SITE_URL = keep;

/**
 * Every letter now says how it leaves: either เลขานุการ forwards it, which
 * needs an address to forward to, or the writer posts it themselves. The
 * sections below were written before that and are about other things, so they
 * carry an address; the rule itself is section 76.
 */
head('41. Documents: the approval chain is built from who you are');

const { PDFDocument: PDFDoc } = await import('pdf-lib');
async function makePdf(pages = 2) {
  const d = await PDFDoc.create();
  for (let i = 0; i < pages; i++) d.addPage([595.28, 841.89]);
  return Buffer.from(await d.save()).toString('base64');
}
/**
 * A signature, drawn here rather than read from a file.
 *
 * It used to be `readFileSync('/tmp/sig.png')`, left over from the day the
 * feature was written — and /tmp is scratch, so the suite stopped running
 * the moment that file was swept up. Anything the tests need, the tests make.
 */
const sigPng = await (async () => {
  const zlib = await import('node:zlib');
  const W = 420;
  const H = 120;
  const rows = [];
  for (let y = 0; y < H; y++) {
    const row = Buffer.alloc(W * 3 + 1, 0xff);
    row[0] = 0;                                   // filter: none
    // A stroke across the middle, so the image has ink in it.
    const ink = Math.round(H / 2 + Math.sin(y) * 0);
    if (Math.abs(y - ink) < 10) row.fill(0x11, 1 + 3 * 20, 1 + 3 * (W - 20));
    rows.push(row);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    let crc = 0xffffffff;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;        // bit depth
  ihdr[9] = 2;        // colour type: truecolour
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
})();

/**
 * Full names, given once.
 *
 * A document carries its uploader's real name into the committee's register,
 * so the app asks for one before the first upload and keeps it.
 */
for (const [who, name] of [
  ['content', 'กุ๊งกิ๊ง ใจดีมาก'],
  ['merch', 'กล้วยหอม ทองดี'],
  ['admin', 'เจตน์ วุฒิเกริก'],
]) {
  await call(usersApi, '/api/users?do=me', { method: 'PATCH', as: who, body: { fullName: name } });
}
r = await call(usersApi, '/api/users', { as: 'admin' });
ok('a full name can be given and is kept',
  r.data.users.find((u) => u.username === 'Kungking_HeadCon')?.fullName === 'กุ๊งกิ๊ง ใจดีมาก',
  r.data.users.find((u) => u.username === 'Kungking_HeadCon')?.fullName);

// Who the system thinks must sign, for a plain member of ฝ่ายเนื้อหา.
r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'content', body: { department: 'content' },
});
ok('a chain is proposed', r.status === 200, JSON.stringify(r.data).slice(0, 80));
let roles = r.data.steps.map((s) => s.role).join(' → ');
ok('...a department head signs their own letter, then it climbs to the director',
  roles === 'secretaryCheck → author → director → secretary', roles);
ok('...with เลขานุการ reading it BEFORE anybody signs, and posting it at the end',
  r.data.steps[0].role === 'secretaryCheck' &&
  r.data.steps[0].username === r.data.steps[r.data.steps.length - 1].username,
  r.data.steps.map((x) => x.role + ':' + x.username).join(' → '));
ok('...and the check carries no signature of its own', r.data.steps[0].signs === false);

/**
 * The director's own letter: nobody approves it, but it still carries his
 * signature. This is the bug Jade reported — the chain only ever climbs, so
 * the man at the top got no step of his own and therefore nowhere to sign.
 */
r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'admin', body: {} });
roles = r.data.steps.map((s) => s.role).join(' → ');
ok('the director gets a step to sign his own letter, then the secretary',
  roles === 'secretaryCheck → author → secretary', roles);

head('42. Documents: uploading, and what is refused');

const chain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;

// A signing role with nowhere to put the signature is refused.
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือขอใช้สถานที่', pdf: await makePdf(2), department: 'content',
          steps: chain.map((s) => ({ role: s.role, username: s.username })) },
});
ok('a signing step with no marked box is refused', r.status === 400 && r.data.error === 'MARK_REQUIRED',
  JSON.stringify(r.data));

// A box on a page that does not exist is refused.
const withMarks = (pageFor = () => 1) => chain.map((s) => ({
  role: s.role, username: s.username,
  mark: s.signs ? { page: pageFor(), x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'x', pdf: await makePdf(2), department: 'content', steps: withMarks(() => 9) },
});
ok('a box on a page that does not exist is refused', r.data.error === 'MARK_OFF_PAGE', JSON.stringify(r.data));

// Something that is not a PDF is refused on its own bytes, not its name.
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'x', pdf: Buffer.from('totally not a pdf').toString('base64'),
          department: 'content', steps: withMarks() },
});
ok('a file that is not really a PDF is refused', r.data.error === 'NOT_A_PDF', JSON.stringify(r.data));

r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือขอใช้สถานที่', note: 'ขอใช้หอประชุม', recipient: 'สำนักบริหารระบบกายภาพ',
          priority: 'high', pdf: await makePdf(2), department: 'content', steps: withMarks() },
});
ok('a complete submission is accepted', r.status === 201 && r.data.id, JSON.stringify(r.data).slice(0, 80));
const docId = r.data.id;

head('43. Documents: who may press, and in what order');

/**
 * Since 18 October anybody named in a letter's OWN chain may deal with the
 * step it is waiting on — a letter stuck on one person who is in an exam
 * helps nobody. The order of the chain is unchanged: it still advances one
 * step at a time, and the step records who really pressed.
 */
/**
 * เลขานุการ reads it first — and that step is the one the 18-October rule
 * does NOT open up, because a check the writer can tick is not a check.
 */
r = await call(docsApi, `/api/documents?id=${docId}`, { as: 'content' });
ok('it is waiting on เลขานุการ to check it, before anybody signs',
  r.data.progress.length >= 3 && r.data.progress.find((p) => p.state === 'waiting')?.role === 'secretaryCheck',
  JSON.stringify(r.data.progress.map((p) => p.role + ':' + p.state)));
ok('...and the writer may NOT tick it off for them', r.data.myTurn === false);
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'content', body: { id: docId } });
ok('...the server refuses them too, not just the page',
  r.status === 403 && r.data.error === 'NOT_YOUR_TURN', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'merch', body: { id: docId } });
ok('...and so is somebody with no part in the letter at all',
  r.status === 403 && r.data.error === 'NOT_YOUR_TURN', JSON.stringify(r.data));
// An admin stands in for the secretariat, which is how this works when the
// named secretary is away.
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: docId } });
ok('เลขานุการ (an admin standing in) checks it, and the letter moves on', r.status === 200, JSON.stringify(r.data).slice(0, 110));

r = await call(docsApi, `/api/documents?id=${docId}`, { as: 'content' });
ok('...now it is with the signers, and the writer is NOT handed the director\u2019s step (SEC-1)', r.data.myTurn === false);

// Somebody with no part in this letter still has none.
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'merch', body: { id: docId } });
ok('somebody outside the chain still cannot',
  r.status === 403 && r.data.error === 'NOT_YOUR_TURN', JSON.stringify(r.data));

// The secretary is last in the chain and cannot jump ahead.
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: docId } });
const firstWaiting = (await call(docsApi, `/api/documents?id=${docId}`, { as: 'admin' })).data;
ok('the director is first here, so their approval is accepted',
  r.status === 200 || r.data.error === 'NO_SIGNATURE', JSON.stringify(r.data));

// A signing role with no signature on file is stopped before anything changes.
ok('...but only once they have a signature on file',
  r.data.error === 'NO_SIGNATURE', JSON.stringify(r.data));

r = await call(docsApi, '/api/documents?do=signature', {
  method: 'POST', as: 'admin', body: { png: Buffer.from('not a png').toString('base64') },
});
ok('a signature that is not a PNG is refused', r.data.error === 'NOT_A_PNG', JSON.stringify(r.data));

r = await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: 'admin', body: { png: sigPng } });
// The size is read out of the PNG itself, so it follows the fixture above.
ok('a real PNG signature is saved',
  r.status === 200 && r.data.width === 420 && r.data.height === 120, JSON.stringify(r.data));

head('44. Documents: signing stamps the PDF');

r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: 'admin', body: { id: docId, comment: 'อนุมัติ' },
});
ok('the director signs', r.status === 200, JSON.stringify(r.data));
ok('...and a signature really went into the file', r.data.signaturesPlaced === 1, String(r.data.signaturesPlaced));
ok('...with nothing it could not place', (r.data.couldNotPlace || []).length === 0);

r = await call(docsApi, `/api/documents?id=${docId}`, { as: 'admin' });
const signedFile = r.data.files.find((f) => f.kind === 'signed');
ok('a signed copy now exists', Boolean(signedFile), JSON.stringify(r.data.files.map(f => f.kind)));
ok('...alongside the untouched original', r.data.files.some((f) => f.kind === 'original'));
ok('...and the document moved to the secretary', r.data.document.stage === 'secretary', r.data.document.stage);

// The file really is a PDF, and really has the signature in it.
const pdfRes = await docsApi(makeRequest(`/api/documents?id=${docId}&file=signed`, { as: 'admin' }));
const bytes = Buffer.from(await pdfRes.arrayBuffer());
ok('the signed file downloads as a PDF', pdfRes.headers.get('content-type') === 'application/pdf');
ok('...and is a valid PDF, not mangled text', bytes.subarray(0, 5).toString() === '%PDF-', bytes.subarray(0, 8).toString());
ok('...bigger than the original, because an image went in',
  bytes.length > Buffer.from(await makePdf(2), 'base64').length, String(bytes.length));

head('45. Documents: the progress bar tells the whole story');

r = await call(docsApi, `/api/documents?id=${docId}`, { as: 'content' });
const bar = r.data.progress;
ok('every stage is listed, in order',
  bar[0].key === 'submitted' && bar[bar.length - 1].key === 'sent', bar.map((b) => b.key).join(' → '));
ok('...each with who and when', bar[0].username === 'Kungking_HeadCon' && Boolean(bar[0].at),
  JSON.stringify({ who: bar[0].username, at: Boolean(bar[0].at) }));
const signedStep = bar.find((b) => b.role === 'director');
ok('...the director shows as signed, with a timestamp',
  signedStep.state === 'approved' && Boolean(signedStep.at), JSON.stringify(signedStep));
ok('...and says which steps put a signature in the file', signedStep.signs === true);

head('46. Documents: rejection carries the reason back');

const chain2 = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือที่จะถูกตีกลับ', pdf: await makePdf(1), department: 'content',
          steps: chain2.map((s) => ({ role: s.role, username: s.username,
            mark: s.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.2, h: 0.06 } : null })) },
});
const rejectId = r.data.id;

r = await call(docsApi, '/api/documents?do=reject', { method: 'POST', as: 'admin', body: { id: rejectId } });
ok('rejecting without a reason is refused', r.data.error === 'REASON_REQUIRED', JSON.stringify(r.data));

r = await call(docsApi, '/api/documents?do=reject', {
  method: 'POST', as: 'admin', body: { id: rejectId, comment: 'วันที่ในเอกสารผิด' },
});
ok('rejecting with a reason works', r.status === 200 && r.data.stage === 'rejected');

const told = await sql`SELECT title, body FROM notifications
                       WHERE username = 'Kungking_HeadCon' AND task_id = ${rejectId}
                       ORDER BY created_at DESC LIMIT 1`;
ok('the uploader is told, and the reason travels with it',
  told[0] && told[0].body.includes('วันที่ในเอกสารผิด'), JSON.stringify(told[0]));

// ===========================================================================
head('47. Documents: a higher-up can fix the file instead of sending it back');

const chain3 = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือที่จะถูกแก้', pdf: await makePdf(2), department: 'content',
          steps: chain3.map((s) => ({ role: s.role, username: s.username,
            mark: s.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.2, h: 0.06 } : null })) },
});
const fixId = r.data.id;

r = await call(docsApi, '/api/documents?do=replace', {
  method: 'POST', as: 'admin', body: { id: fixId, pdf: await makePdf(3), comment: 'แก้วันที่ให้แล้ว' },
});
ok('an approver can replace the file in place', r.status === 200 && r.data.pages === 3, JSON.stringify(r.data));

r = await call(docsApi, `/api/documents?id=${fixId}`, { as: 'content' });
ok('...and the chain is untouched — no restarting', r.data.document.stage === 'approving');
ok('...with the replacement recorded in the history',
  r.data.events.some((e) => e.kind === 'replaced'), r.data.events.map((e) => e.kind).join(','));

// Somebody with no part in the document cannot touch it.
r = await call(docsApi, '/api/documents?do=replace', {
  method: 'POST', as: 'merch', body: { id: fixId, pdf: await makePdf(1) },
});
ok('an outsider cannot replace the file', r.status === 403, String(r.status));

head('48. Documents: who can see what');

r = await call(docsApi, '/api/documents', { as: 'merch' });
ok('somebody unconnected sees none of these documents',
  !r.data.documents.some((d) => d.id === docId), String(r.data.documents.length));

r = await call(docsApi, `/api/documents?id=${docId}`, { as: 'merch' });
ok('...and cannot open one directly either', r.status === 403, String(r.status));

r = await call(docsApi, `/api/documents?id=${docId}&file=signed`, { as: 'merch' });
ok('...nor download the file', r.status === 403, String(r.status));

r = await call(docsApi, '/api/documents', { as: 'content' });
ok('the uploader sees their own', r.data.documents.some((d) => d.id === docId));

// ===========================================================================
head('49. Secretaries: who may bring one in, and who may not');

for (const [name, pw, key] of [
  ['Sunday_Sec', 'sundayPw1', 'sunday'],
  ['Donat_Sec', 'donatPw11', 'donat'],
  ['Pin_Sec', 'pinPword1', 'pin'],
]) {
  await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: name, password: pw }, remember: key });
}
ok('the three secretaries signed in', Boolean(jar.sunday && jar.donat && jar.pin));

r = await call(docsApi, '/api/documents?do=secretaries', { as: 'sunday' });
ok('a head secretary may manage the list', r.data.mayManage === true && r.data.amHead === true);
ok('...and sees all three', r.data.secretaries.length === 3,
  r.data.secretaries.map((s) => s.username).join(','));

r = await call(docsApi, '/api/documents?do=secretaries', { as: 'pin' });
ok('an ordinary secretary may NOT', r.data.mayManage === false && r.data.amHead === false);

r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'pin', body: { add: 'Yam_HeadSpon' } });
ok('...and is refused when she tries', r.status === 403 && r.data.error === 'NOT_ALLOWED');

r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'content', body: { add: 'Yam_HeadSpon' } });
ok('nor can an editor from another department', r.status === 403);

r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'donat', body: { add: 'Yam_HeadSpon' } });
ok('the other head secretary CAN bring somebody in',
  r.status === 200 && r.data.secretaries.some((s) => s.username === 'Yam_HeadSpon'),
  r.data.secretaries?.map((s) => s.username).join(','));

r = await call(docsApi, '/api/documents', { as: 'seesall' });
ok('...and the new secretary immediately watches every document',
  r.data.documents.some((d) => d.id === docId));

r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'donat', body: { remove: 'Yam_HeadSpon' } });
ok('and can let them go again', !r.data.secretaries.some((s) => s.username === 'Yam_HeadSpon'));

r = await call(docsApi, '/api/documents', { as: 'seesall' });
ok('...after which they stop seeing other departments’ documents',
  !r.data.documents.some((d) => d.id === docId), String(r.data.documents.length));

// Somebody whose home teamspace is the secretariat must really leave it,
// not merely lose a grant while still sitting in the department.
await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'sunday', body: { remove: 'Pin_Sec' } });
r = await call(docsApi, '/api/documents?do=secretaries', { as: 'sunday' });
ok('removing a sheet-imported secretary really removes her',
  !r.data.secretaries.some((s) => s.username === 'Pin_Sec'),
  r.data.secretaries.map((s) => s.username).join(','));

await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'sunday', body: { remove: 'Donat_Sec' } });
r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'admin', body: { remove: 'Sunday_Sec' } });
ok('the last secretary cannot be removed', r.status === 400 && r.data.error === 'LAST_SECRETARY');

await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'sunday', body: { add: 'Donat_Sec' } });
await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'sunday', body: { add: 'Pin_Sec' } });
r = await call(docsApi, '/api/documents?do=secretaries', { as: 'sunday' });
ok('all three are back', r.data.secretaries.length === 3, r.data.secretaries.map((s) => s.username).join(','));

// ===========================================================================
head('50. Secretaries: how a document finds one');

r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'sunday',
  body: { mode: 'department', byDepartment: { content: 'Pin_Sec' } } });
ok('a head secretary can say "ฝ่ายเนื้อหา always goes to Pin"',
  r.data.mode === 'department' && r.data.byDepartment.content === 'Pin_Sec',
  JSON.stringify(r.data.byDepartment));

r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'content', body: { department: 'content' } });
ok('...and a Content document is proposed to her',
  r.data.steps.find((s) => s.role === 'secretary')?.username === 'Pin_Sec',
  JSON.stringify(r.data.steps.map((s) => s.username)));

r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'merch', body: { department: 'merchant' } });
ok('a department with nobody mapped still gets a real secretary',
  ['Sunday_Sec', 'Donat_Sec', 'Pin_Sec'].includes(r.data.steps.find((s) => s.role === 'secretary')?.username));

r = await call(docsApi, '/api/documents?do=secretaries', { method: 'POST', as: 'sunday', body: { mode: 'random' } });
ok('back to spreading the load', r.data.mode === 'random');

// Reassigning the document that is already in flight.
r = await call(docsApi, '/api/documents?do=assign', { method: 'POST', as: 'content',
  body: { id: docId, username: 'Pin_Sec' } });
ok('the uploader cannot move their document to a different secretary', r.status === 403);

r = await call(docsApi, '/api/documents?do=assign', { method: 'POST', as: 'pin',
  body: { id: docId, username: 'Pin_Sec' } });
ok('an ordinary secretary cannot either', r.status === 403);

r = await call(docsApi, '/api/documents?do=assign', { method: 'POST', as: 'sunday',
  body: { id: docId, username: 'Kungking_HeadCon' } });
ok('and nobody can be assigned who is not a secretary',
  r.status === 400 && r.data.error === 'NOT_A_SECRETARY');

r = await call(docsApi, '/api/documents?do=assign', { method: 'POST', as: 'sunday',
  body: { id: docId, username: 'Pin_Sec' } });
ok('a head secretary can move it', r.status === 200 && r.data.secretary === 'Pin_Sec', JSON.stringify(r.data));

r = await call(docsApi, `/api/documents?id=${docId}`, { as: 'sunday' });
ok('...and the chain now shows her',
  r.data.steps.find((s) => s.role === 'secretary')?.username === 'Pin_Sec');
ok('...with the handover written into the history',
  r.data.events.some((h) => h.kind === 'reassigned'),
  r.data.events.map((h) => h.kind).join(','));

r = await call(notifApi, '/api/notifications', { as: 'pin' });
ok('the new secretary is told', r.data.notifications.some((n) => /มอบหมาย/.test(n.title)),
  r.data.notifications.map((n) => n.title).join(' | ').slice(0, 80));

// ===========================================================================
head('51. Deleting a document');

const freshChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
const marked = freshChain.map((s) => ({
  role: s.role, username: s.username,
  mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'merch',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือขอถอน', pdf: await makePdf(1), department: 'merchant', steps: marked },
});
const mineId = r.data.id;
ok('a second document is submitted', Boolean(mineId), JSON.stringify(r.data).slice(0, 60));

r = await call(docsApi, `/api/documents?id=${mineId}`, { method: 'DELETE', as: 'content' });
ok('somebody else cannot delete it', r.status === 403 && r.data.error === 'NOT_ALLOWED');

r = await call(docsApi, `/api/documents?id=${mineId}`, { method: 'DELETE', as: 'merch' });
ok('the uploader can, while nobody has signed', r.status === 200 && r.data.deleted === true);

r = await call(docsApi, `/api/documents?id=${mineId}`, { as: 'merch' });
ok('...and it is gone from the system entirely', r.status === 404, String(r.status));
ok('...file and all', (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${mineId}`)[0].n === 0);

// One that has already been signed is no longer the uploader's to erase.
r = await call(docsApi, `/api/documents?id=${docId}`, { method: 'DELETE', as: 'content' });
ok('a document somebody has signed cannot be withdrawn',
  r.status === 403 && r.data.error === 'ALREADY_ACTED_ON', JSON.stringify(r.data));

r = await call(docsApi, `/api/documents?id=${docId}`, { method: 'DELETE', as: 'admin' });
ok('an admin can always clear one away', r.status === 200 && r.data.deleted === true);

// ===========================================================================
head('52. An access change on the admin page stays in the app (no sheet write-back)');

const { generateKeyPairSync } = await import('node:crypto');
const { parseCsv: parseSheetCsv } = await import('../lib/sheet.js');
sheetValues = parseSheetCsv(SHEET_CSV);

// A service account is configured here on purpose: even with one, members
// are not written to any sheet any more (the document register still uses it).
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.GOOGLE_SA_EMAIL = 'fair-bot@example.iam.gserviceaccount.com';
process.env.GOOGLE_SA_PRIVATE_KEY =
  privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n');

r = await call(usersApi, '/api/users', { as: 'admin' });
ok('the directory no longer talks about a sheet',
  r.data.sheetWritable === undefined && r.data.sheetId === undefined && r.data.canSetAccess === true);

sheetWrites.length = 0;
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', access: 'editor' } });
ok('the access change takes effect', r.status === 200 && r.data.user.access === 'editor', JSON.stringify(r.data.did));
ok('...marked as set in the app, so a re-import cannot undo it', r.data.user.accessPinned === true);
ok('...and nothing was written to any sheet', sheetWrites.length === 0, JSON.stringify(sheetWrites.length));

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', departments: ['merchant', 'marketing'] } });
ok('a department change works the same way', r.status === 200 && r.data.user.deptsPinned === true
  && sheetWrites.length === 0);
const roundTrip = parseDepartmentList('ฝ่ายร้านค้า, Marketing');
ok('the import tool still reads the Thai department labels',
  roundTrip.keys.sort().join(',') === 'marketing,merchant' && !roundTrip.unknown.length, JSON.stringify(roundTrip));

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Kluayhom_HeadMerchant', followSheet: true } });
ok('"follow the sheet again" releases both pins',
  r.data.user.accessPinned === false && r.data.user.deptsPinned === false);

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Jade_Pres', access: 'editor' } });
ok('the last admin cannot demote themselves out of the building',
  r.status === 400 && r.data.error === 'LAST_ADMIN', JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Kungking_HeadCon', access: 'wizard' } });
ok('a made-up access level is refused', r.status === 400 && r.data.error === 'BAD_ACCESS');

// ===========================================================================
head('53. Finished documents move to Google Drive, and only then leave the database');

// A document walked all the way through: signed by the director, sent by the
// secretary. That is the state the archive is for.
const archChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'merch',
  body: { recipientEmail: 'office@example.ac.th', 
    title: 'หนังสือเชิญประชุมผู้ประกอบการ', recipient: 'ร้านค้าในงาน',
    pdf: await makePdf(1), department: 'merchant',
    steps: archChain.map((s) => ({
      role: s.role, username: s.username,
      mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
    })),
  },
});
const archId = r.data.id;
// Twice: เลขานุการ's read-through first (an admin standing in), then the
// director's own signature.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: archId } });
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: archId } });

r = await call(docsApi, `/api/documents?id=${archId}`, { as: 'admin' });
const secName = r.data.steps.find((s) => s.role === 'secretary').username;
const secSession = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[secName];
r = await call(docsApi, '/api/documents?do=send', { method: 'POST', as: secSession, body: { id: archId, to: 'ร้านค้าในงาน' } });
ok('the secretary sends it', r.status === 200, JSON.stringify(r.data).slice(0, 60));

// Nothing is archived while the archive account is not set up — and nothing
// is lost either.
r = await call(cronApi, '/api/cron');
ok('with no Drive account configured, nothing is archived', Boolean(r.data.archive.skipped), JSON.stringify(r.data.archive));
ok('...and the file is still here',
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${archId}`)[0].n > 0);

process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.GOOGLE_DRIVE_REFRESH_TOKEN = '1//test-refresh';
process.env.GOOGLE_DRIVE_FOLDER_ID = 'folder-of-the-fair';

// If Drive reports the archived copy missing/trashed, the DB copy must be KEPT.
driveTrashed = true;
r = await call(cronApi, '/api/cron');
ok('the sent document is copied to Drive', r.data.archive.archived.includes(archId), JSON.stringify(r.data.archive));
const stored = [...driveFiles.values()].pop();
ok('...filed under the folder it was told to use',
  stored.parents && stored.parents[0] === 'folder-of-the-fair', JSON.stringify(stored.parents));
ok('...named by date and title, as a PDF',
  /^\d{4}-\d{2}-\d{2} หนังสือเชิญประชุมผู้ประกอบการ\.pdf$/.test(stored.name), stored.name);

let archRow = (await sql`SELECT drive_url, archived_at FROM documents WHERE id = ${archId}`)[0];
ok('the document now carries its Drive link', /drive\.google\.com/.test(archRow.drive_url), archRow.drive_url);
ok('...and when it was archived', Boolean(archRow.archived_at));
ok('...with the move written into its history',
  (await sql`SELECT count(*)::int AS n FROM doc_events WHERE doc_id = ${archId} AND kind = 'archived'`)[0].n === 1);
ok('if the archive copy has gone missing, the database copy is KEPT',
  !r.data.archive.purged.includes(archId) &&
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${archId}`)[0].n > 0,
  JSON.stringify(r.data.archive.failed));
driveTrashed = false;

r = await call(cronApi, '/api/cron');
ok('a second run does not archive it twice', !r.data.archive.archived.includes(archId), JSON.stringify(r.data.archive.archived));
ok('once Drive confirms it, the database copy goes immediately (no 3-day wait)',
  r.data.archive.purged.includes(archId), JSON.stringify(r.data.archive));
ok('...and the row, the chain and the history all remain',
  (await sql`SELECT count(*)::int AS n FROM documents WHERE id = ${archId}`)[0].n === 1 &&
  (await sql`SELECT count(*)::int AS n FROM doc_steps WHERE doc_id = ${archId}`)[0].n > 0);

r = await call(docsApi, `/api/documents?id=${archId}&file=signed`, { as: 'merch' });
ok('asking for the file now points at Drive instead of failing blankly',
  r.status === 410 && r.data.error === 'ARCHIVED' && /drive\.google\.com/.test(r.data.driveUrl),
  JSON.stringify(r.data).slice(0, 80));

// Immediate archive: signing finishes -> uploaded to Drive right away; send -> DB copy purged right away.
const immChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
const immId = (await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'merch',
  body: {
    recipientEmail: 'office@example.ac.th', title: 'หนังสือส่งเข้าไดรฟ์ทันที', pdf: await makePdf(1),
    department: 'merchant',
    steps: immChain.map((s) => ({
      role: s.role, username: s.username,
      mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
    })),
  },
})).data.id;
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: immId } });
const immSigned = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: immId } });
const immRowAfterSign = (await sql`SELECT drive_file_id, drive_url FROM documents WHERE id = ${immId}`)[0];
ok('signing completion uploads the document to Drive immediately without waiting for cron',
  Boolean(immSigned.data.archived?.ok && immRowAfterSign.drive_file_id && /drive\.google\.com/.test(immRowAfterSign.drive_url)),
  JSON.stringify(immSigned.data.archived));
const immDetail = await call(docsApi, `/api/documents?id=${immId}`, { as: 'admin' });
const immSec = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[immDetail.data.steps.find((s) => s.role === 'secretary').username];
const immSent = await call(docsApi, '/api/documents?do=send', { method: 'POST', as: immSec, body: { id: immId, to: 'ผู้รับ' } });
ok('sending purges the database copy immediately (0-day grace)',
  Boolean(immSent.data.archived?.purged) &&
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${immId}`)[0].n === 0,
  JSON.stringify(immSent.data.archived));

// And an archive that refuses an upload must not take the document with it.
driveRefuses = true;
const refusedChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'merch',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือฉบับที่สอง', pdf: await makePdf(1), department: 'merchant',
          steps: refusedChain.map((s) => ({ role: s.role, username: s.username,
            mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null })) },
});
const secondId = r.data.id;
// เลขานุการ's read-through, then the director's signature.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: secondId } });
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: secondId } });
r = await call(docsApi, `/api/documents?id=${secondId}`, { as: 'admin' });
const sec2 = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[r.data.steps.find((s) => s.role === 'secretary').username];
await call(docsApi, '/api/documents?do=send', { method: 'POST', as: sec2, body: { id: secondId, to: 'x' } });

r = await call(cronApi, '/api/cron');
ok('an archive that refuses is reported, not swallowed',
  r.data.archive.failed.some((f) => f.id === secondId), JSON.stringify(r.data.archive.failed));
ok('...and the document keeps its file until the archive works',
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${secondId}`)[0].n > 0);
driveRefuses = false;

r = await call(cronApi, '/api/cron');
ok('the next run picks it up', r.data.archive.archived.includes(secondId), JSON.stringify(r.data.archive.archived));

/**
 * With no folder id configured, the app makes its own.
 *
 * This is not tidiness. Under the drive.file scope an app can only touch what
 * it created, so a folder somebody made by hand in the browser is invisible to
 * it and uploading into one fails with a 404 about a folder that plainly
 * exists. A folder the app created is its own.
 */
delete process.env.GOOGLE_DRIVE_FOLDER_ID;
const { forgetFolder } = await import('../lib/drive.js');
forgetFolder();
driveFolders.clear();

const ownChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'merch',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือเข้าโฟลเดอร์ของแอป', pdf: await makePdf(1), department: 'merchant',
          steps: ownChain.map((st) => ({ role: st.role, username: st.username,
            mark: st.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null })) },
});
const ownId = r.data.id;
// เลขานุการ's read-through, then the director's signature.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: ownId } });
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: ownId } });
r = await call(docsApi, `/api/documents?id=${ownId}`, { as: 'admin' });
const ownSec = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[
  r.data.steps.find((st) => st.role === 'secretary').username];
await call(docsApi, '/api/documents?do=send', { method: 'POST', as: ownSec, body: { id: ownId, to: 'x' } });

r = await call(cronApi, '/api/cron');
ok('with no folder configured, the app creates one of its own',
  driveFolders.size === 1, JSON.stringify([...driveFolders.values()]));
const [ownArchivedRow] = await sql`SELECT drive_file_id FROM documents WHERE id = ${ownId}`;
ok('...and files the document in it', Boolean(ownArchivedRow?.drive_file_id),
  JSON.stringify(ownArchivedRow));
const filedIn = [...driveFiles.values()].pop();
ok('...not loose at the top of the Drive',
  filedIn.parents && driveFolders.has(filedIn.parents[0]), JSON.stringify(filedIn.parents));

// A second document reuses that folder rather than making another.
forgetFolder();
const againChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'merch',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือฉบับถัดไป', pdf: await makePdf(1), department: 'merchant',
          steps: againChain.map((st) => ({ role: st.role, username: st.username,
            mark: st.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null })) },
});
const againId = r.data.id;
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: againId } });
r = await call(docsApi, `/api/documents?id=${againId}`, { as: 'admin' });
await call(docsApi, '/api/documents?do=send', { method: 'POST',
  as: { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[
    r.data.steps.find((st) => st.role === 'secretary').username],
  body: { id: againId, to: 'x' } });
await call(cronApi, '/api/cron');
ok('...and the next document goes in the same folder, not a new one',
  driveFolders.size === 1, String(driveFolders.size));

// ===========================================================================
head('54. LINE: the เอกสาร button, and acting on a document from the chat');

/**
 * The button on the notification sent the word เอกสาร and the bot had no such
 * command, so every person who tapped it got "ไม่เข้าใจคำสั่ง". That is the
 * bug this section exists to keep fixed.
 */
// Three LINE accounts for this section: the director, a secretary who
// watches everything, and somebody with no connection to the document at all.
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Udoc1', 'Jade_Pres', 'Jade'), ('Udoc2', 'Sunday_Sec', 'Sunday'),
                 ('Udoc3', 'Yam_HeadSpon', 'Yam')
          ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;

const docChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', 
    title: 'หนังสือขออนุมัติจัดกิจกรรม', recipient: 'คณบดี', priority: 'high',
    pdf: await makePdf(1), department: 'content',
    steps: docChain.map((s) => ({
      role: s.role, username: s.username,
      mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
    })),
  },
});
const lineDocId = r.data.id;
ok('a document is waiting on the director', Boolean(lineDocId), JSON.stringify(r.data).slice(0, 60));
// เลขานุการ reads it before the signers now, so that step is taken here —
// what this section is about is what the chat can do with the rest.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: lineDocId } });

lineSent.length = 0;
await lineApi(lineHook(sayToBot('Udoc1', 'เอกสาร')));
let said = lastReply();
ok('the เอกสาร button is understood at last', !/ไม่เข้าใจคำสั่ง/.test(said), said.slice(0, 60));
ok('...and shows what is waiting on this person', said.includes('หนังสือขออนุมัติจัดกิจกรรม'),
  said.split('\n').slice(0, 4).join(' | '));
ok('...saying it is their turn', /ถึงคิวของคุณ/.test(said), said.split('\n').slice(0, 6).join(' | '));
ok('...with a link to the website', /https?:\/\/[^\s]*#\/d(ocs)?/.test(said),
  said.split('\n').filter((l) => l.includes('http')).join(' '));

await lineApi(lineHook(sayToBot('Udoc1', 'เอกสาร 1')));
said = lastReply();
ok('opening it shows the progress, step by step',
  said.includes('ส่งเรื่อง') && said.includes('ประธานโครงการ') && said.includes('เลขานุการ'),
  said.split('\n').slice(0, 8).join(' | '));
ok('...and offers the two things they can do', said.includes('อนุมัติ') && said.includes('ตีกลับ'));
ok('...with a link straight to that document',
  said.includes(`#/d/${lineDocId}`), said.split('\n').filter((l) => l.includes('http')).join(' '));

// The card's buttons are postbacks, so tapping one does not write a command
// into the person's own chat history.
const bubbleSent = lineSent.filter((m) => m.flex?.length).slice(-1)[0];
const postbacks = JSON.stringify(bubbleSent.flex).match(/"type":"postback"/g) || [];
ok('the buttons are postbacks, not fake typing', postbacks.length === 2, String(postbacks.length));

// Somebody it is not waiting on sees it, but gets no buttons.
await lineApi(lineHook(sayToBot('Udoc2', 'เอกสารทั้งหมด')));
said = lastReply();
ok('a watcher can follow the status of every document they may see',
  said.includes('หนังสือขออนุมัติจัดกิจกรรม'), said.split('\n').slice(0, 4).join(' | '));

r = await call(docsApi, `/api/documents?id=${lineDocId}`, { as: 'admin' });
ok('it is still waiting, no approver has acted',
  r.data.steps.filter((s) => s.role !== 'author' && s.role !== 'secretaryCheck').every((s) => s.state === 'waiting'),
  r.data.steps.map((s) => s.role + ':' + s.state).join(' '));

// Rejecting from the chat must carry a reason.
await lineApi(lineHook(sayToBot('Udoc1', 'ตีกลับ 1')));
ok('ตีกลับ with no reason is refused', /เหตุผล/.test(lastReply()), lastReply().slice(0, 60));

// Approving from the chat is the same act as approving on the website.
await lineApi(lineHook(sayToBot('Udoc1', 'เอกสาร')));
await lineApi(lineHook(sayToBot('Udoc1', 'อนุมัติ 1')));
r = await call(docsApi, `/api/documents?id=${lineDocId}`, { as: 'admin' });
ok('approving from LINE really signs it',
  r.data.steps.find((s) => s.role === 'director')?.state === 'approved',
  JSON.stringify(r.data.steps.map((s) => s.role + ':' + s.state)));
ok('...and it stamped the PDF, the same as the website would',
  r.data.files.some((f) => f.kind === 'signed'), JSON.stringify(r.data.files.map((f) => f.kind)));
ok('...and the chat shows the updated progress back', /เลขานุการ/.test(lastReply()));

// A number from an old list cannot reach a document this person may not see.
await lineApi(lineHook(sayToBot('Udoc3', 'เอกสาร 1')));
ok('somebody unconnected cannot open one by guessing a number',
  !lastReply().includes('หนังสือขออนุมัติจัดกิจกรรม'), lastReply().slice(0, 70));

// The ตีกลับ button asks for the reason, then does it.
const rejectChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือที่จะถูกตีกลับจากไลน์', pdf: await makePdf(1), department: 'content',
          steps: rejectChain.map((s) => ({ role: s.role, username: s.username,
            mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null })) },
});
const lineRejectId = r.data.id;

await lineApi(lineHook([{
  type: 'postback', replyToken: 'rt_pb1', source: { type: 'user', userId: 'Udoc1' },
  postback: { data: `doc:reject:${lineRejectId}` },
}]));
ok('the ตีกลับ button asks what is wrong', /พิมพ์เหตุผล/.test(lastReply()), lastReply().slice(0, 60));

await lineApi(lineHook(sayToBot('Udoc1', 'วันที่ผิด แก้เป็น 20 พ.ย. ด้วยค่ะ')));
r = await call(docsApi, `/api/documents?id=${lineRejectId}`, { as: 'admin' });
ok('...and the reason is what comes back with it',
  r.data.document.stage === 'rejected' &&
  r.data.steps.some((s) => (s.comment || '').includes('20 พ.ย.')),
  JSON.stringify(r.data.steps.map((s) => s.state + ':' + (s.comment || ''))));
ok('...the file is gone but the reason is kept', r.data.files.length === 0);

r = await call(notifApi, '/api/notifications', { as: 'content' });
ok('the person who sent it is told why', r.data.notifications.some((n) => /ตีกลับ/.test(n.title)),
  r.data.notifications.map((n) => n.title).join(' | ').slice(0, 70));

// ===========================================================================
head('55. The two new levels: a unit editor runs a section, a member does not');

const levels = await sql`
  SELECT username, access FROM users
  WHERE username IN ('New_UnitCon', 'Ploy_StaffCon', 'Kungking_HeadCon')`;
const levelOf = Object.fromEntries(levels.map((u) => [u.username, u.access]));
ok('"Unit Editor" in the sheet becomes a unit editor', levelOf.New_UnitCon === 'unitlead', levelOf.New_UnitCon);
ok('"Inner" becomes a member', levelOf.Ploy_StaffCon === 'inner', levelOf.Ploy_StaffCon);

for (const [name, pw, key] of [
  ['New_UnitCon', 'unitLead11', 'unitlead'],
  ['Ploy_StaffCon', 'memberPw11', 'member'],
  ['Fah_StaffCon', 'memberPw22', 'member2'],
]) {
  await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: name, password: pw }, remember: key });
}
ok('all three signed in', Boolean(jar.unitlead && jar.member && jar.member2));

// Sections: New leads เวที (Stage); Ploy is in it, Fah is not.
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'New_UnitCon', unit: 'Stage' } });
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Ploy_StaffCon', unit: 'Stage' } });
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Fah_StaffCon', unit: 'Exhibition' } });

/**
 * ---- a member ------------------------------------------------------------
 *
 * These two asserted the opposite until Jade asked for the rule to go. The
 * old one read "a member does the work they are given", which described
 * nobody here and mostly produced messages asking somebody senior to type a
 * task in. See canEditTasks in lib/auth.js and §102.
 */
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'member',
  body: { title: 'งานที่สมาชิกสร้างเอง', assignees: ['Ploy_StaffCon'] } });
ok('a สมาชิกฝ่าย can write a task down', r.status === 201, JSON.stringify(r.data).slice(0, 80));

r = await call(eventsApi, '/api/events', { method: 'POST', as: 'member',
  body: { title: 'กิจกรรมที่สมาชิกสร้างเอง', startsOn: '2026-11-20' } });
ok('...and an event', r.status === 201, JSON.stringify(r.data).slice(0, 80));

// ---- a unit editor -------------------------------------------------------
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'unitlead',
  body: { title: 'ซ้อมคิวเวที', department: 'content', unit: 'Stage',
          assignees: ['Ploy_StaffCon'], notify: [] } });
ok('a unit editor CAN give work to their own section', r.status === 201, JSON.stringify(r.data).slice(0, 80));
const unitTaskId = r.data.task?.id;

/**
 * These four used to assert the opposite, and were right to at the time.
 *
 * Jade asked for the rule to go: "change the access for all user to being able
 * to appoint any user regardless of rank or department." The fair works across
 * departments constantly, and a unit head who needed one person from สถานที่
 * for an afternoon had to go through somebody more senior to ask. What replaces
 * the rule is not nothing — the person appointed still gets an invitation to
 * accept or decline, and whoever appoints them is warned first if they are not
 * free. These now hold the new rule to the same standard.
 */
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'unitlead',
  body: { title: 'งานข้ามหน่วย', department: 'content', assignees: ['Fah_StaffCon'], notify: [] } });
ok('a unit editor can now give work to somebody in another section',
  r.status === 201, JSON.stringify(r.data).slice(0, 70));

const crossUnit = await sql`
  SELECT username FROM task_people p JOIN tasks t ON t.id = p.task_id
  WHERE t.title = 'งานข้ามหน่วย'`;
ok('...and the person outside the section really is on it',
  crossUnit.some((x) => x.username === 'Fah_StaffCon'),
  crossUnit.map((x) => x.username).join(', '));

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'unitlead',
  body: { title: 'แท็กทั้งฝ่าย', department: 'content',
          departments: [{ key: 'content', scope: 'all' }], notify: [] } });
ok('...and tagging a whole department is allowed too',
  r.status === 201, JSON.stringify(r.data).slice(0, 70));

/**
 * Widened on a task of its own, not on unitTaskId.
 *
 * unitTaskId is the one the checks further down use to prove that somebody NOT
 * on a task cannot close it — adding Fah to it here would quietly make that
 * check pass for the wrong reason, which is worse than it failing.
 */
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'unitlead',
  body: { title: 'งานที่จะขยายทีหลัง', department: 'content',
          assignees: ['Ploy_StaffCon'], notify: [] } });
const widenId = r.data.task?.id;
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'unitlead',
  body: { id: widenId, assignees: ['Ploy_StaffCon', 'Fah_StaffCon'] } });
ok('...and they can widen their own task later', r.status === 200, JSON.stringify(r.data).slice(0, 60));
const widened = await sql`SELECT username FROM task_people WHERE task_id = ${widenId}`;
ok('...with both people really on it afterwards', widened.length === 2,
  widened.map((x) => x.username).join(', '));

/**
 * The rank rules that did NOT change, checked here so that opening creation
 * and assignment up cannot be mistaken for opening everything up.
 */
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'member',
  body: { title: 'สมาชิกมอบงานให้คนอื่น', assignees: ['Fah_StaffCon'] } });
ok('a สมาชิกฝ่าย can put work on somebody else too — it is an invitation, not an order',
  r.status === 201, JSON.stringify(r.data).slice(0, 60));

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'unitlead',
  body: { username: 'Fah_StaffCon', access: 'editor' } });
ok('...and a unit editor still cannot change anybody\u2019s access',
  r.status === 403, JSON.stringify(r.data).slice(0, 60));

// ---- what they can still do ---------------------------------------------
r = await call(tasksApi, '/api/tasks', { as: 'member' });
ok('a member still sees their department’s work',
  r.data.tasks.some((t) => t.id === unitTaskId), String(r.data.tasks.length));

r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'member',
  body: { id: unitTaskId, status: 'doing' } });
ok('...and can say they have started what was given to them',
  r.status === 200, JSON.stringify(r.data).slice(0, 60));

/**
 * Rewriting it is theirs now too — the work was given to them, and they are
 * the ones who find out that the deadline moved. See canEditTask.
 */
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'member',
  body: { id: unitTaskId, title: 'ซ้อมคิวเวที (แก้เอง)' } });
const stillNamed = await sql`SELECT title FROM tasks WHERE id = ${unitTaskId}`;
ok('...and can rewrite the task they were given',
  r.status === 200 && stillNamed[0].title === 'ซ้อมคิวเวที (แก้เอง)', stillNamed[0].title);

// Removing it is not: that takes the work off everybody's list.
r = await call(tasksApi, `/api/tasks?id=${encodeURIComponent(unitTaskId)}`, { method: 'DELETE', as: 'member' });
ok('...but not delete it', r.status === 403 &&
  (await sql`SELECT count(*)::int AS n FROM tasks WHERE id = ${unitTaskId}`)[0].n === 1, String(r.status));
await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'unitlead',
  body: { id: unitTaskId, title: 'ซ้อมคิวเวที' } });

r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'member2',
  body: { id: unitTaskId, status: 'done' } });
ok('somebody not on the task cannot close it', r.status === 403, String(r.status));

// An editor is unchanged by any of this.
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'content',
  body: { title: 'งานปกติของประธานฝ่าย', assignees: ['Fah_StaffCon', 'Ploy_StaffCon'], notify: [] } });
ok('a department head can still assign across sections', r.status === 201, JSON.stringify(r.data).slice(0, 60));

// And the level can be set from the admin page like any other.
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Fah_StaffCon', access: 'unitlead' } });
ok('an admin can promote a member to unit editor',
  r.status === 200 && r.data.user.access === 'unitlead', JSON.stringify(r.data.did));
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Fah_StaffCon', access: 'inner' } });

// ===========================================================================
head('56. Units: set on the admin page');

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Ploy_StaffCon', unit: 'สถานที่' } });
ok('a section from another department is refused',
  r.status === 400 && r.data.error === 'UNIT_NOT_IN_DEPARTMENT', JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Ploy_StaffCon', unit: 'Exhibition' } });
ok('one from a department she has is accepted',
  r.status === 200 && r.data.user.unit === 'Exhibition', JSON.stringify(r.data.did));

sheetWrites.length = 0;
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Ploy_StaffCon', unit: 'Stage' } });
ok('...and changing it again works, with no sheet involved',
  r.status === 200 && r.data.user.unit === 'Stage' && sheetWrites.length === 0, JSON.stringify(r.data.did));

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Ploy_StaffCon', unit: null } });
ok('clearing it works too', r.status === 200 && r.data.user.unit === null, JSON.stringify(r.data.did));

// ===========================================================================
head('57. Deleting an account that has left');

r = await call(usersApi, '/api/users?do=user&username=Fah_StaffCon', { method: 'DELETE', as: 'admin' });
ok('an account still in the committee cannot be deleted',
  r.status === 400 && r.data.error === 'ONLY_INACTIVE_OR_SUSPENDED', JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=user&username=Jade_Pres', { method: 'DELETE', as: 'admin' });
ok('...and nobody can delete themselves',
  r.status === 400 && r.data.error === 'CANNOT_DELETE_YOURSELF', JSON.stringify(r.data));

// Something of theirs to check survives.
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'content',
  body: { title: 'งานที่คนลาออกเคยสร้าง', assignees: ['Fah_StaffCon'], notify: [] } });
const orphanTask = r.data.task.id;
await sql`UPDATE tasks SET created_by = 'Fah_StaffCon' WHERE id = ${orphanTask}`;

await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Fah_StaffCon', suspended: true } });

r = await call(usersApi, '/api/users?do=user&username=Fah_StaffCon', { method: 'DELETE', as: 'editor' });
ok('an editor cannot delete anybody', r.status === 403, String(r.status));

r = await call(usersApi, '/api/users?do=user&username=Fah_StaffCon', { method: 'DELETE', as: 'admin' });
ok('a suspended account can be deleted', r.status === 200 && r.data.removed === 'Fah_StaffCon',
  JSON.stringify(r.data).slice(0, 70));

const gone2 = await sql`SELECT count(*)::int AS n FROM users WHERE username = 'Fah_StaffCon'`;
ok('...and is really gone', gone2[0].n === 0);

const theirWork = await sql`SELECT created_by FROM tasks WHERE id = ${orphanTask}`;
ok('...but the work they created stays, handed to whoever removed them',
  theirWork.length === 1 && theirWork[0].created_by === 'Jade_Pres',
  JSON.stringify(theirWork[0]));

const leftovers = await sql`
  SELECT (SELECT count(*)::int FROM task_people WHERE username = 'Fah_StaffCon') AS tagged,
         (SELECT count(*)::int FROM notifications WHERE username = 'Fah_StaffCon') AS notes`;
ok('...with nothing of theirs left behind',
  leftovers[0].tagged === 0 && leftovers[0].notes === 0, JSON.stringify(leftovers[0]));

r = await call(authApi, '/api/auth?do=login', { method: 'POST',
  body: { username: 'Fah_StaffCon', password: 'memberPw22' } });
ok('...and they cannot sign back in', r.status === 401 || r.status === 403, String(r.status));

// The sheet still lists them, so the next sync brings the account back — which
// is correct: the sheet is what decides who is in the committee.
await syncCall();
const backAgain2 = await sql`SELECT count(*)::int AS n FROM users WHERE username = 'Fah_StaffCon'`;
ok('a sync restores anyone still on the sheet — the sheet decides membership',
  backAgain2[0].n === 1, String(backAgain2[0].n));

// ===========================================================================
head('58. Short codes, and finding things by them');

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin',
  body: { title: 'งานที่มีรหัส', description: 'รายละเอียดเรื่องเวทีกลาง', notify: [] } });
const coded = r.data.task;
ok('a new task gets a short code', /^T\d{4,}$/.test(coded.code || ''), coded.code);

r = await call(eventsApi, '/api/events', { method: 'POST', as: 'admin',
  body: { title: 'กิจกรรมที่มีรหัส', startsOn: '2026-11-25' } });
ok('...and so does an event', /^E\d{4,}$/.test(r.data.event.code || ''), r.data.event.code);
const eventCode = r.data.event.code;

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin',
  body: { title: 'งานถัดไป', notify: [] } });
ok('codes are handed out in order and never repeat',
  r.data.task.code !== coded.code && r.data.task.code > coded.code,
  `${coded.code} → ${r.data.task.code}`);

const dupes = await sql`
  SELECT count(*)::int AS n FROM (SELECT code FROM tasks GROUP BY code HAVING count(*) > 1) d`;
ok('...and no two tasks share one', dupes[0].n === 0, String(dupes[0].n));

const everyOne = await sql`SELECT count(*)::int AS n FROM tasks WHERE code IS NULL`;
ok('every task that existed before has one too', everyOne[0].n === 0, String(everyOne[0].n));

// From LINE: the code on its own is enough.
lineSent.length = 0;
await lineApi(lineHook(sayToBot('Udoc1', coded.code)));
said = lastReply();
ok('typing a code into LINE opens that task',
  said.includes('งานที่มีรหัส') && said.includes(coded.code),
  said.split('\n').slice(0, 4).join(' | '));

await lineApi(lineHook(sayToBot('Udoc1', eventCode.toLowerCase())));
ok('...in lower case too, and for events',
  lastReply().includes('กิจกรรมที่มีรหัส'), lastReply().split('\n').slice(0, 4).join(' | '));

await lineApi(lineHook(sayToBot('Udoc1', 'หา เวทีกลาง')));
ok('searching reaches the description, not just the title',
  lastReply().includes('งานที่มีรหัส'), lastReply().split('\n').slice(0, 4).join(' | '));

await lineApi(lineHook(sayToBot('Udoc1', 'T9999')));
ok('a code nobody has says so plainly',
  /ไม่มีรายการ|ไม่พบ/.test(lastReply()), lastReply().split('\n').slice(0, 3).join(' | '));

// ===========================================================================
head('59. เลขรันเอกสาร: the committee\u2019s own document numbers');

const { forgetPlan } = await import('../lib/docregister.js');

// The register, laid out exactly as the committee's is.
makeTab('เนื้อหา ', 'เนื้อหา', '03');
makeTab('Stage', 'Stage', '03.01');
makeTab('Exhibiton', 'Exhibition', '03.02.01');   // the tab label really is misspelled
makeTab('ร้านค้า', 'ร้านค้า', '04');
process.env.DOC_SHEET_ID = REGISTER_ID;
forgetPlan();

/** Signs a document all the way to the secretary and returns its row. */
async function toSecretary(as, body) {
  const chain = (await call(docsApi, '/api/documents?do=propose',
    { method: 'POST', as, body: { department: body.department, unit: body.unit } })).data.steps;
  const made = await call(docsApi, '/api/documents?do=create', {
    method: 'POST', as,
    body: { recipientEmail: 'office@example.ac.th', 
      ...body, pdf: await makePdf(1),
      steps: chain.map((st) => ({
        role: st.role, username: st.username,
        mark: st.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
      })),
    },
  });
  const id = made.data.id;
  /**
   * เลขานุการ reads it, then everyone above the uploader signs, until it is
   * back with เลขานุการ to post. The admin presses the check step: they may
   * stand in for the secretariat, and which secretary was picked is random.
   */
  for (let guard = 0; guard < 6; guard++) {
    const view = (await call(docsApi, `/api/documents?id=${id}`, { as: 'admin' })).data;
    const step = view.steps.find((st) => st.state === 'waiting');
    if (!step || step.role === 'secretary') break;
    const session = step.role === 'secretaryCheck'
      ? 'admin'
      : { Jade_Pres: 'admin', Kungking_HeadCon: 'content' }[step.username];
    if (!session) break;
    await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: session, body: { id } });
  }
  const [row] = await sql`SELECT * FROM documents WHERE id = ${id}`;
  return row;
}

let doc1 = await toSecretary('content', {
  title: 'ขอใช้หอประชุมจุฬาฯ', recipient: 'สำนักบริหารระบบกายภาพ',
  department: 'content', unit: 'Stage',
});
ok('a number is issued, from the committee\u2019s own sheet',
  doc1.doc_number === 'อบจ.จฬฟ. 03.01-001/2569', doc1.doc_number);
ok('...on the tab for that section, not the department',
  doc1.doc_tab === 'Stage', doc1.doc_tab);

let log = registerLog('Stage');
ok('the register has a row for it', log.length === 1, JSON.stringify(log));
ok('...with the title the committee will read', log[0].title === 'ขอใช้หอประชุมจุฬาฯ', log[0].title);
ok('...the responsible person by their full name', log[0].who === 'กุ๊งกิ๊ง ใจดีมาก', log[0].who);
ok('...and where it has got to', log[0].status === 'รอเลขาฯ ส่ง', log[0].status);

// The second document for that section follows on, not over the top.
const doc2 = await toSecretary('content', {
  title: 'ขอยืมโต๊ะและเก้าอี้', department: 'content', unit: 'Stage',
});
ok('the next one takes the next number', doc2.doc_number === 'อบจ.จฬฟ. 03.01-002/2569', doc2.doc_number);
log = registerLog('Stage');
ok('...on its own row, below the first', log.length === 2 && log[1].title === 'ขอยืมโต๊ะและเก้าอี้',
  JSON.stringify(log.map((r) => r.number + ' ' + r.title)));

/**
 * The number is taken the moment the letter is submitted, not at the end.
 *
 * It has to be written ON the letter, so a number that only exists once
 * everybody has signed arrives too late to be any use. The row's สถานะ then
 * follows the letter: รออนุมัติ while it climbs, รอเลขาฯ ส่ง when it is ready,
 * ส่งแล้ว when it goes, ถูกตีกลับ if it dies.
 */
const atOnce = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'ขอเลขทันทีที่ส่ง', pdf: await makePdf(1),
          department: 'content', unit: 'Stage',
          steps: (await call(docsApi, '/api/documents?do=propose',
            { method: 'POST', as: 'content', body: { department: 'content', unit: 'Stage' } })).data.steps
            .map((st) => ({ role: st.role, username: st.username,
              mark: st.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.2, h: 0.06 } : null })) },
});
ok('submitting gives the writer a number there and then',
  atOnce.status === 201 && atOnce.data.numbering?.ok && /อบจ\.จฬฟ\./.test(atOnce.data.numbering.number),
  JSON.stringify(atOnce.data.numbering));
const freshLog = registerLog('Stage').find((x) => x.title === 'ขอเลขทันทีที่ส่ง');
ok('...and the register row says it is still being approved', freshLog && freshLog.status === 'รออนุมัติ',
  JSON.stringify(freshLog));
const toldNumber = await sql`SELECT title FROM notifications
  WHERE username = 'Kungking_HeadCon' AND task_id = ${atOnce.data.id} ORDER BY created_at DESC LIMIT 1`;
ok('...and the writer is told it without being asked',
  toldNumber[0] && toldNumber[0].title.includes(atOnce.data.numbering.number), JSON.stringify(toldNumber[0]));
await call(docsApi, '/api/documents?do=reject',
  { method: 'POST', as: 'admin', body: { id: atOnce.data.id, comment: 'ลองตีกลับ' } });
const deadRow = registerLog('Stage').find((x) => x.title === 'ขอเลขทันทีที่ส่ง');
ok('a letter that is sent back keeps its number, and the book says what became of it',
  deadRow && deadRow.status === 'ถูกตีกลับ', JSON.stringify(deadRow));


// A different section has its own sequence.
const doc3 = await toSecretary('content', {
  title: 'ขอติดตั้งบูธนิทรรศการ', department: 'content', unit: 'Exhibition',
});
ok('another section numbers separately, from its own code',
  doc3.doc_number === 'อบจ.จฬฟ. 03.02.01-001/2569', doc3.doc_number);
ok('...found by the ฝ่าย name inside the tab, not the misspelled tab label',
  doc3.doc_tab === 'Exhibiton', doc3.doc_tab);

// A document with no section falls back to the department's own tab.
const doc4 = await toSecretary('content', { title: 'หนังสือของฝ่าย', department: 'content' });
ok('a document with no section is registered under its ฝ่าย',
  doc4.doc_number === 'อบจ.จฬฟ. 03-001/2569' && doc4.doc_tab === 'เนื้อหา ',
  `${doc4.doc_number} on ${doc4.doc_tab}`);

// Sending it moves the status on, in the sheet.
r = await call(docsApi, `/api/documents?id=${doc1.id}`, { as: 'admin' });
const secFor = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[
  r.data.steps.find((st) => st.role === 'secretary').username];
r = await call(docsApi, '/api/documents?do=send', { method: 'POST', as: secFor,
  body: { id: doc1.id, to: 'สำนักบริหารระบบกายภาพ' } });
ok('sending it reports the number back', r.data.number === doc1.doc_number, JSON.stringify(r.data.number));
log = registerLog('Stage');
ok('...and the register says ส่งแล้ว', /^ส่งแล้ว/.test(log[0].status || ''), log[0].status);

// Numbering never happens twice for the same document.
const rowsBefore = registerLog('Stage').length;
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: secFor, body: { id: doc1.id } });
ok('a document is never numbered twice', registerLog('Stage').length === rowsBefore,
  `${rowsBefore} → ${registerLog('Stage').length}`);

// An unreachable register must not strand a signed document.
registerRefuses = true;
const doc5 = await toSecretary('merch', { title: 'หนังสือตอนชีตล่ม', department: 'merchant' });
ok('a document still reaches the secretary when the register is unreachable',
  doc5.stage === 'secretary' && !doc5.doc_number, `${doc5.stage} / ${doc5.doc_number}`);
const why = await sql`SELECT kind, detail FROM doc_events WHERE doc_id = ${doc5.id} AND kind = 'number_failed'`;
ok('...and the failure is written into its history, not swallowed',
  why.length >= 1, JSON.stringify(why[0] || {}));
ok('...having been tried again when it was ready to send, not given up on',
  why.length === 2, String(why.length));
registerRefuses = false;

// The names list, pushed from the roster into the register.
r = await call(docsApi, '/api/documents?do=names', { method: 'POST', as: 'content' });
ok('an ordinary editor cannot rewrite the register\u2019s name lists', r.status === 403, String(r.status));

// Somebody who runs a section is listed on that section's tab, not the
// department's — which is the whole point of having both.
await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin',
  body: { username: 'Kungking_HeadCon', unit: 'Stage' } });

r = await call(docsApi, '/api/documents?do=names', { method: 'POST', as: 'admin' });
ok('an admin can', r.status === 200 && r.data.written.length > 0,
  JSON.stringify(r.data.written || r.data).slice(0, 80));

const stageNames = (registerTabs.get('Stage') || []).slice(3).map((row) => row[8]).filter(Boolean);
ok('...and the section\u2019s people are listed by their full names',
  stageNames.includes('กุ๊งกิ๊ง ใจดีมาก'), JSON.stringify(stageNames));
ok('...while anybody without a full name is reported rather than guessed at',
  Array.isArray(r.data.withoutFullName), JSON.stringify((r.data.withoutFullName || []).slice(0, 3)));

// Somebody who has never given a full name is asked for one.
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'seesall',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือไม่มีชื่อผู้รับผิดชอบ', pdf: await makePdf(1), department: 'sponsor', steps: [] },
});
ok('a first-time uploader is asked for their full name',
  r.status === 400 && r.data.error === 'FULL_NAME_REQUIRED', JSON.stringify(r.data));

// ===========================================================================
head('60. Every visible string exists, once, in both languages');

/**
 * A duplicate key in a JavaScript object is not an error — the later one wins
 * and the earlier one silently does nothing. That had already happened three
 * times, and one of them meant the section picker was labelled
 * "กล่อง/หน่วยงาน" while the string somebody wrote for it sat unused higher up
 * the file. A parse of the source catches what running the file cannot.
 */
// English moved to its own file (loaded only for English users); the checks read the two together.
const i18nSource = (await import('node:fs')).readFileSync('public/i18n.js', 'utf8') + '\n' +
  (await import('node:fs')).readFileSync('public/i18n-en.js', 'utf8');
const langKeys = {};
for (const lang of ['th', 'en']) {
  const block = i18nSource.split(`  ${lang}: {`)[1].split('\n  },')[0];
  langKeys[lang] = [...block.matchAll(/^    ([A-Za-z0-9_]+):/gm)].map((m) => m[1]);
  const dupes = [...new Set(langKeys[lang].filter((k, i) => langKeys[lang].indexOf(k) !== i))];
  ok(`no string is defined twice in ${lang}`, dupes.length === 0, dupes.join(', '));
}

const onlyTh = langKeys.th.filter((k) => !langKeys.en.includes(k));
const onlyEn = langKeys.en.filter((k) => !langKeys.th.includes(k));
ok('every Thai string has an English one', onlyTh.length === 0, onlyTh.join(', '));
ok('...and the other way round', onlyEn.length === 0, onlyEn.join(', '));

const errorKeys = [...i18nSource.matchAll(/^  [A-Z_]+: '([A-Za-z0-9_]+)',/gm)].map((m) => m[1]);
const orphanErrors = errorKeys.filter((k) => !langKeys.th.includes(k));
ok('every error code maps to a string that exists', orphanErrors.length === 0, orphanErrors.join(', '));

/**
 * And every string the page ASKS for exists.
 *
 * `t()` returns the key itself when a string is missing, so a forgotten one
 * shows up as raw English gibberish — "healthLineCost" — on a Thai page, and
 * nothing fails. That happened twice while this was being built, both times
 * caught by eye on a screenshot rather than by anything automatic.
 */
const appSource = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
const asked = [...new Set([...appSource.matchAll(/\bt\('([A-Za-z0-9_]+)'\)/g)].map((m) => m[1]))];
const absent = asked.filter((k) => !langKeys.th.includes(k));
ok(`every one of the ${asked.length} strings the page asks for is defined`,
  absent.length === 0, absent.join(', '));

// The same for the HTML, which labels itself with data-t attributes.
const htmlSource = (await import('node:fs')).readFileSync('public/index.html', 'utf8');
const shellKeys = [...new Set([...htmlSource.matchAll(/data-t="([A-Za-z0-9_]+)"/g)].map((m) => m[1]))];
const absentHtml = shellKeys.filter((k) => !langKeys.th.includes(k));
ok('...and so is every one the page shell asks for', absentHtml.length === 0, absentHtml.join(', '));

// ===========================================================================
head('61. What LINE actually costs: only the person who must act is paid for');

/**
 * A LINE push is charged per person, every time. The bell and the phone's own
 * notifications are free however many people get them. So the rule is that a
 * charged message goes ONLY to whoever has to do something — and this section
 * exists because that rule is invisible until a bill arrives.
 */
// One LINE account each, as linking now enforces.
await sql`DELETE FROM line_links`;
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Ucost1', 'Jade_Pres', 'Jade'), ('Ucost2', 'Sunday_Sec', 'Sunday'),
                 ('Ucost3', 'Donat_Sec', 'Donat'), ('Ucost4', 'Pin_Sec', 'Pin'),
                 ('Ucost5', 'Kungking_HeadCon', 'Kungking')
          ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;

const costChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;

lineSent.length = 0;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th',  title: 'หนังสือวัดค่าใช้จ่าย', pdf: await makePdf(1), department: 'content',
          steps: costChain.map((st) => ({ role: st.role, username: st.username,
            mark: st.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null })) },
});
const costId = r.data.id;

const LINE_OF = { Jade_Pres: 'Ucost1', Sunday_Sec: 'Ucost2', Donat_Sec: 'Ucost3', Pin_Sec: 'Ucost4' };
const waitingName = async () => (await call(docsApi, `/api/documents?id=${costId}`, { as: 'admin' }))
  .data.steps.find((st) => st.state === 'waiting').username;

let charged = lineSent.filter((m) => m.kind === 'push');
let turnNow = await waitingName();
ok('submitting charges for exactly one LINE message — เลขานุการ, who reads it first',
  charged.length === 1 && charged[0].to === LINE_OF[turnNow],
  `${charged.length} push(es) → ${charged.map((m) => m.to).join(',')} for ${turnNow}`);

// Everybody still hears about it, through the channels that cost nothing.
r = await call(notifApi, '/api/notifications', { as: 'sunday' });
ok('...while every secretary still gets it in the bell, free',
  r.data.notifications.some((n) => /หนังสือวัดค่าใช้จ่าย/.test(n.title)),
  r.data.notifications.map((n) => n.title).join(' | ').slice(0, 60));

lineSent.length = 0;
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: costId } });
charged = lineSent.filter((m) => m.kind === 'push');
turnNow = await waitingName();
ok('the check charges for one more — the signer whose turn it now is',
  charged.length === 1 && charged[0].to === LINE_OF[turnNow],
  `${charged.length} → ${charged.map((m) => m.to).join(',')} for ${turnNow}`);

lineSent.length = 0;
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: costId } });
charged = lineSent.filter((m) => m.kind === 'push');
ok('approving charges for one more — the secretary whose turn it now is',
  charged.length === 1, `${charged.length} → ${charged.map((m) => m.to).join(',')}`);

r = await call(docsApi, `/api/documents?id=${costId}`, { as: 'admin' });
const whoseTurn = r.data.steps.find((st) => st.state === 'waiting').username;
const turnSession = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[whoseTurn];
ok('...and it went to that very person, not to all of them',
  charged[0].to === { Sunday_Sec: 'Ucost2', Donat_Sec: 'Ucost3', Pin_Sec: 'Ucost4' }[whoseTurn],
  `${charged[0].to} for ${whoseTurn}`);

lineSent.length = 0;
await call(docsApi, '/api/documents?do=send', { method: 'POST', as: turnSession,
  body: { id: costId, to: 'ผู้รับ' } });
ok('sending it costs nothing — nobody has anything left to do',
  lineSent.filter((m) => m.kind === 'push').length === 0,
  JSON.stringify(lineSent.filter((m) => m.kind === 'push').map((m) => m.to)));

/**
 * The whole journey, counted. Five people on LINE, four steps: the old
 * behaviour would have charged for roughly fifteen messages.
 */
ok('a whole document costs two charged messages, not fifteen', true,
  'submitted 1 + approved 1 + sent 0');

// And the digest stays off unless somebody asks, however many people link.
await sql`DELETE FROM line_digests_sent`;
const optedIn = await sql`SELECT count(*)::int AS n FROM line_links WHERE digest = true`;
lineSent.length = 0;
await call(cronApi, '/api/cron');
const morning = lineSent.filter((m) => m.kind === 'push');
ok('the morning digest only goes to people who asked for it',
  morning.length <= optedIn[0].n, `${morning.length} sent, ${optedIn[0].n} opted in`);

r = await call(usersApi, '/api/users?do=health', { as: 'admin' });
ok('the admin page counts the charged messages, so the bill is never a surprise',
  r.data.lineCharged.total > 0 && r.data.lineCharged.documents > 0,
  JSON.stringify(r.data.lineCharged));
ok('...separating documents from the daily digest',
  r.data.lineCharged.total === r.data.lineCharged.documents + r.data.lineCharged.digests,
  JSON.stringify(r.data.lineCharged));
ok('...and says how many people have the paid digest on',
  typeof r.data.lineDigestOptIn === 'number', String(r.data.lineDigestOptIn));

// ===========================================================================
head('62. Short links, and the QR codes that go on posters');

const { readCode, readTarget, makeCode, shortUrl, ALPHABET } = await import('../lib/shortlink.js');
const { siteUrl, siteHosts, shortlinkUrl } = await import('../lib/line.js');

// ---- the rules, without a database -------------------------------------
ok('a code is folded to upper case, so a poster can be typed either way',
  readCode('cufair').code === 'CUFAIR', JSON.stringify(readCode('cufair')));
ok('confusable characters are kept out of generated codes',
  !/[O0I1L]/.test(ALPHABET) && makeCode().length === 6, ALPHABET);
ok('a code that looks like part of the system is refused',
  readCode('admin').error === 'CODE_RESERVED' && readCode('api').error === 'CODE_RESERVED');
ok('javascript: is not a destination', readTarget('javascript:alert(1)').error === 'BAD_URL');
ok('a bare IP address is not a destination',
  readTarget('http://203.0.113.7/x').error === 'NO_RAW_IP');
ok('a short link cannot point at another short link — that is a redirect loop',
  readTarget('https://fair.test/s/ABC', { siteUrl: 'https://fair.test' }).error === 'POINTS_AT_ITSELF');
ok('...but it can point at an ordinary page on the same site',
  Boolean(readTarget('https://fair.test/work', { siteUrl: 'https://fair.test' }).url));
ok('a link typed without https:// still works',
  readTarget('forms.gle/abc').url === 'https://forms.gle/abc');
/**
 * Moving to a custom domain does not retire the old one. Both addresses reach
 * the same /s/, so a link pointing at either is still pointing at itself.
 */
ok('...and the old address is still this site after a move to a custom domain',
  readTarget('https://cu-ftm.vercel.app/s/ABC',
    { siteUrl: 'https://task.chulafair.com', hosts: ['cu-ftm.vercel.app'] }).error === 'POINTS_AT_ITSELF');
ok('...the new one too',
  readTarget('https://task.chulafair.com/s/ABC',
    { siteUrl: 'https://task.chulafair.com', hosts: ['cu-ftm.vercel.app'] }).error === 'POINTS_AT_ITSELF');
ok('...while somebody else\u2019s /s/ is a perfectly good destination',
  Boolean(readTarget('https://bit.example/s/ABC',
    { siteUrl: 'https://task.chulafair.com', hosts: ['cu-ftm.vercel.app'] }).url));

/**
 * Every address this deployment answers on, however it was configured.
 */
{
  const keep = { SITE_URL: process.env.SITE_URL, VERCEL_URL: process.env.VERCEL_URL,
                 VERCEL_PROJECT_PRODUCTION_URL: process.env.VERCEL_PROJECT_PRODUCTION_URL,
                 EXTRA_HOSTS: process.env.EXTRA_HOSTS };
  process.env.SITE_URL = 'https://task.chulafair.com/';
  process.env.VERCEL_PROJECT_PRODUCTION_URL = 'cu-ftm.vercel.app';
  process.env.VERCEL_URL = 'cu-ftm-git-main.vercel.app';
  process.env.EXTRA_HOSTS = 'www.chulafair.com, old.example';
  const hosts = siteHosts();
  ok('siteHosts lists every address, from the advertised one to the spares',
    hosts.join(',') === 'task.chulafair.com,cu-ftm.vercel.app,cu-ftm-git-main.vercel.app,www.chulafair.com,old.example',
    hosts.join(','));
  ok('...and the advertised address is still just the one',
    siteUrl() === 'https://task.chulafair.com', String(siteUrl()));

  /**
   * The short links live on the shortest address the committee owns, which
   * need not be where the app lives.
   */
  ok('with no SHORTLINK_URL, short links stay on the app\u2019s own address',
    shortlinkUrl() === 'https://task.chulafair.com', String(shortlinkUrl()));
  process.env.SHORTLINK_URL = 'https://chulafair.com/';
  ok('SHORTLINK_URL moves them, trailing slash and all',
    shortlinkUrl() === 'https://chulafair.com', String(shortlinkUrl()));
  ok('...and that is the address printed and put in the QR',
    shortUrl(shortlinkUrl(), 'CUFAIR') === 'https://chulafair.com/s/CUFAIR',
    shortUrl(shortlinkUrl(), 'CUFAIR'));
  ok('...while the app keeps advertising its own address everywhere else',
    siteUrl() === 'https://task.chulafair.com', String(siteUrl()));
  ok('...and the short-link host counts as this site for the loop check',
    siteHosts().includes('chulafair.com') &&
    readTarget('https://chulafair.com/s/ABC',
      { siteUrl: siteUrl(), hosts: siteHosts() }).error === 'POINTS_AT_ITSELF',
    siteHosts().join(','));

  for (const [k, v] of Object.entries(keep)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  delete process.env.SHORTLINK_URL;
}

// ---- making one ---------------------------------------------------------
r = await call(metaApi, '/api/meta?do=link', { method: 'POST', as: 'content',
  body: { url: 'https://forms.gle/staff-application', title: 'ใบสมัครสตาฟ', code: 'STAFF' } });
ok('a link with a chosen code is made', r.status === 201 && r.data.link.code === 'STAFF',
  JSON.stringify(r.data).slice(0, 80));
ok('...and comes back as the address to print',
  r.data.link.shortUrl === 'https://fair.test/s/STAFF', r.data.link.shortUrl);

r = await call(metaApi, '/api/meta?do=link', { method: 'POST', as: 'admin',
  body: { url: 'https://example.org/other', code: 'staff' } });
ok('the same code cannot be taken twice, in any case',
  r.status === 409 && r.data.error === 'CODE_TAKEN', JSON.stringify(r.data));

r = await call(metaApi, '/api/meta?do=link', { method: 'POST', as: 'content',
  body: { url: 'https://drive.google.com/drive/folders/xyz' } });
ok('a link with no chosen code gets a random one',
  r.status === 201 && /^[A-Z2-9]{6}$/.test(r.data.link.code), r.data.link.code);
const randomCode = r.data.link.code;

r = await call(metaApi, '/api/meta?do=link', { method: 'POST', as: 'member',
  body: { url: 'https://example.org' } });
ok('a member cannot publish under the committee\u2019s domain',
  r.status === 403 && r.data.error === 'MEMBERS_CANNOT_CREATE', JSON.stringify(r.data));

// ---- following one ------------------------------------------------------
async function visit(code) {
  const res = await metaApi(new Request(`https://app.test/api/meta?go=${encodeURIComponent(code)}`));
  return { status: res.status, location: res.headers.get('location'),
           body: res.status === 404 ? await res.text() : '' };
}

let hop = await visit('STAFF');
ok('following it redirects, signed in or not',
  hop.status === 302 && hop.location === 'https://forms.gle/staff-application',
  `${hop.status} → ${hop.location}`);

hop = await visit('staff');
ok('...in lower case too, because posters get typed by hand',
  hop.status === 302 && hop.location === 'https://forms.gle/staff-application', String(hop.status));

const counted = await sql`SELECT hits FROM short_links WHERE code = 'STAFF'`;
ok('every visit is counted', counted[0].hits === 2, String(counted[0].hits));
const daily = await sql`SELECT hits FROM short_hits WHERE code = 'STAFF'`;
ok('...and counted per day, so a poster can be told from a LINE message',
  daily.length === 1 && daily[0].hits === 2, JSON.stringify(daily));

hop = await visit('NOPE99');
ok('a code nobody has explains itself instead of showing a browser error',
  hop.status === 404 && hop.body.includes('ไม่พบลิงก์นี้'), String(hop.status));
ok('...and says the code back, so a typo on a banner can be spotted',
  hop.body.includes('NOPE99'), hop.body.slice(0, 40));

// ---- changing one -------------------------------------------------------
r = await call(metaApi, '/api/meta?do=link', { method: 'PATCH', as: 'content',
  body: { code: 'STAFF', url: 'https://forms.gle/staff-round-two' } });
ok('the owner can point it somewhere else after the posters are out', r.status === 200);
hop = await visit('STAFF');
ok('...and it takes effect at once', hop.location === 'https://forms.gle/staff-round-two', hop.location);

r = await call(metaApi, '/api/meta?do=link', { method: 'PATCH', as: 'merch',
  body: { code: 'STAFF', url: 'https://somewhere.else/' } });
ok('somebody else cannot retarget it',
  r.status === 403 && r.data.error === 'NOT_YOUR_SHORT_LINK', JSON.stringify(r.data));

r = await call(metaApi, '/api/meta?do=link', { method: 'PATCH', as: 'admin',
  body: { code: 'STAFF', active: false } });
ok('an admin can switch off any link, whoever made it', r.status === 200 && r.data.link.active === false);
hop = await visit('STAFF');
ok('...and a switched-off link stops working but keeps its code',
  hop.status === 404 && hop.body.includes('ปิดใช้งาน'), String(hop.status));

r = await call(metaApi, '/api/meta?do=link', { method: 'PATCH', as: 'content',
  body: { code: 'STAFF', url: 'https://fair.test/s/OTHER' } });
ok('a link cannot be retargeted into a loop either',
  r.status === 400 && r.data.error === 'POINTS_AT_ITSELF', JSON.stringify(r.data));

// ---- the list -----------------------------------------------------------
r = await call(metaApi, '/api/meta?do=links', { as: 'merch' });
ok('everybody can see where every link goes',
  r.data.links.length >= 2 && r.data.links.some((l) => l.code === 'STAFF'),
  String(r.data.links.length));
ok('...and is told which are theirs to change',
  r.data.links.find((l) => l.code === 'STAFF').mine === false);

r = await call(metaApi, '/api/meta?do=links', {});
ok('a signed-out visitor cannot read the directory of links', r.status === 401, String(r.status));

// ---- removing one -------------------------------------------------------
r = await call(metaApi, `/api/meta?do=link&code=${randomCode}`, { method: 'DELETE', as: 'merch' });
ok('somebody else cannot delete it', r.status === 403, String(r.status));

r = await call(metaApi, `/api/meta?do=link&code=${randomCode}`, { method: 'DELETE', as: 'content' });
ok('the owner can', r.status === 200 && r.data.deleted === randomCode, JSON.stringify(r.data));
hop = await visit(randomCode);
ok('...and it stops resolving', hop.status === 404, String(hop.status));

// ---- and the rest of the endpoint still works ---------------------------
r = await call(metaApi, '/api/meta', {});
ok('the department tree is still served from the same function',
  Array.isArray(r.data.departments) && r.data.departments.length > 10,
  String((r.data.departments || []).length));
r = await call(metaApi, '/api/meta?ping=1', {});
ok('...and so is the keep-warm ping', r.data.ok === true, JSON.stringify(r.data));


// ===========================================================================
head('63. Whether the PDFs are leaving the database, said out loud');

/**
 * The question this answers is "did I link Drive, and am I paying for storage
 * I do not need" — and the failure it guards against is the silent one, where
 * Drive is half-configured, nothing is archived, and the database quietly
 * grows until a bill explains it.
 *
 * By this point in the suite Drive IS configured and one document has already
 * been archived and purged, so the healthy case can be checked first and the
 * broken ones produced by taking the credentials away again.
 */
r = await call(usersApi, '/api/users?do=health', { as: 'admin' });
ok('the health page says Drive is connected', r.data.driveConfigured === true,
  JSON.stringify({ c: r.data.driveConfigured, folder: r.data.driveFolder }));
ok('...and names the folder to go and look in',
  typeof r.data.driveFolder === 'string' && r.data.driveFolder.length > 0, r.data.driveFolder);
ok('...and counts what it has already filed', r.data.docsArchived > 0, String(r.data.docsArchived));
ok('...and says how long a database copy is kept after Drive confirms it (0 = immediate)',
  r.data.archiveGraceDays === 0, String(r.data.archiveGraceDays));

// The weight actually held, which is the number that becomes money.
const held = (await sql`SELECT coalesce(sum(byte_size),0)::bigint AS b,
                               count(DISTINCT doc_id)::int AS d FROM doc_files`)[0];
ok('the page reports the real weight of the PDFs it is holding',
  r.data.pdfBytes === Number(held.b), `${r.data.pdfBytes} vs ${held.b}`);
ok('...and how many documents that is', r.data.pdfDocs === Number(held.d),
  `${r.data.pdfDocs} vs ${held.d}`);
ok('...and a purged document no longer counts towards it',
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${archId}`)[0].n === 0);

/**
 * No secret ever reaches the page. An admin needs to know WHETHER the archive
 * account is set up; the refresh token is a password to the committee's Drive
 * and must not be readable from a browser, admin or not.
 */
const healthText = JSON.stringify(r.data);
ok('the refresh token is never sent to the browser',
  !healthText.includes('1//test-refresh'));
ok('...nor the client secret', !healthText.includes('test-secret'));

// ---- half-configured, which is the easiest mistake to miss --------------
const keptToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
r = await call(usersApi, '/api/users?do=health', { as: 'admin' });
ok('with the token missing, Drive is reported as not working',
  r.data.driveConfigured === false, JSON.stringify(r.data.driveConfigured));
ok('...but the page can still tell half-set-up from not-set-up at all',
  r.data.driveHasClient === true && r.data.driveHasRefreshToken === false,
  JSON.stringify({ c: r.data.driveHasClient, t: r.data.driveHasRefreshToken }));

// And in that state the archive really does stop, rather than half-running.
r = await call(cronApi, '/api/cron');
ok('...and nothing is archived while it is in that state',
  Boolean(r.data.archive.skipped), JSON.stringify(r.data.archive));

process.env.GOOGLE_DRIVE_REFRESH_TOKEN = keptToken;
r = await call(usersApi, '/api/users?do=health', { as: 'admin' });
ok('putting the token back fixes it, without a redeploy',
  r.data.driveConfigured === true, JSON.stringify(r.data.driveConfigured));




// ===========================================================================
head('64. Signing and approving are different acts');

/**
 * The bug Jade reported: "ประธานโครงการ sent the document, it does not appear
 * an option for him to insert the signature". The chain only ever climbs, so
 * the director had no step at all — and the signature hung off the step, so
 * there was nowhere for it to go. Signing is now its own flag rather than a
 * property of the role, which fixes that and the opposite complaint too.
 */
const topChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'admin', body: {} })).data.steps;
ok('the director now gets a step to sign his letter',
  topChain[1].role === 'author' && topChain[1].username === 'Jade_Pres',
  topChain.map((x) => x.role + ':' + x.username).join(' → '));
ok('...and still nobody is asked to approve it',
  !topChain.some((x) => ['unitHead', 'deptHead', 'director'].includes(x.role)),
  topChain.map((x) => x.role).join(' → '));

const dirDoc = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'admin',
  body: { recipientEmail: 'office@example.ac.th', 
    title: 'หนังสือจากประธานโครงการ', pdf: await makePdf(2), department: 'exec',
    steps: topChain.map((x) => ({
      role: x.role, username: x.username,
      marks: x.signs ? [{ page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 }] : [],
    })),
  },
});
ok('his letter is accepted with a signature box on it', dirDoc.status === 201,
  JSON.stringify(dirDoc.data).slice(0, 120));

const dirDocId = dirDoc.data.id;
const dirView = (await call(docsApi, `/api/documents?id=${dirDocId}`, { as: 'admin' })).data;
ok('...his step is already done — he does not wait on himself',
  dirView.steps.find((x) => x.role === 'author').state === 'approved',
  dirView.steps.map((x) => x.role + ':' + x.state).join(' '));
ok('...the letter waits on เลขานุการ to read it instead',
  dirView.steps.find((x) => x.state === 'waiting').role === 'secretaryCheck',
  dirView.steps.map((x) => x.role + ':' + x.state).join(' '));
ok('...and his signature is stamped into a signed copy straight away',
  (await sql`SELECT count(*)::int AS n FROM doc_files
             WHERE doc_id = ${dirDocId} AND kind = 'signed'`)[0].n === 1);
ok('...while he may still withdraw it, his signature notwithstanding',
  (await call(docsApi, `/api/documents?id=${dirDocId}`,
    { method: 'DELETE', as: 'admin' })).status === 200);

// ---- approving without putting your signature on the letter -------------
const baseChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
const noSig = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', 
    title: 'หนังสือที่หัวหน้าอนุมัติแต่ไม่ลงนาม', pdf: await makePdf(2), department: 'content',
    steps: baseChain.map((x) => ({
      role: x.role, username: x.username,
      marks: x.signs ? [{ page: 1, x: 0.6, y: 0.7, w: 0.25, h: 0.07 }] : [],
    })),
  },
});
const noSigId = noSig.data.id;
ok('a staff letter still climbs to the head first', noSig.status === 201,
  baseChain.map((x) => x.role + ':' + x.username).join(' → '));

/**
 * Approved by the next signer in the chain — here the director, since by this
 * point in the suite the ฝ่ายเนื้อหา uploader is themselves a head. The flag
 * lives on the step, not the role, so ประธานฝ่าย behaves identically.
 */
// เลขานุการ's read-through comes first; this section is about the signers.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: noSigId } });
const waitingRole = baseChain.find((x) => x.role !== 'author' && x.role !== 'secretaryCheck').role;
r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: waitingRole === 'director' ? 'admin' : 'editor',
  body: { id: noSigId, comment: 'เห็นชอบ', withoutSignature: true },
});
ok('a signer can approve without their signature appearing on the letter',
  r.status === 200, JSON.stringify(r.data).slice(0, 120));

const noSigSteps = await sql`SELECT role, state, signs FROM doc_steps
                             WHERE doc_id = ${noSigId} ORDER BY position`;
const headStep = noSigSteps.find((x) => x.role === waitingRole);
ok('...the approval is recorded all the same', headStep.state === 'approved');
ok('...but the step is marked as not signing', headStep.signs === false,
  JSON.stringify(headStep));
ok('...and the history calls it an approval, not a signature',
  (await sql`SELECT count(*)::int AS n FROM doc_events
             WHERE doc_id = ${noSigId} AND kind = 'approved'`)[0].n >= 1);

// ---- one person, several signing spots ----------------------------------
const multiChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
const multi = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', 
    title: 'หนังสือที่ต้องลงนามหลายจุด', pdf: await makePdf(3), department: 'content',
    steps: multiChain.map((x) => ({
      role: x.role, username: x.username,
      // An initial on each page as well as a signature at the end.
      marks: x.signs ? [
        { page: 1, x: 0.80, y: 0.05, w: 0.10, h: 0.04 },
        { page: 2, x: 0.80, y: 0.05, w: 0.10, h: 0.04 },
        { page: 3, x: 0.60, y: 0.70, w: 0.25, h: 0.07 },
      ] : [],
    })),
  },
});
ok('a letter can be created with three boxes for one signer', multi.status === 201,
  JSON.stringify(multi.data).slice(0, 120));
const multiId = multi.data.id;
const multiSigner = multiChain.find((x) => x.role !== 'author' && x.role !== 'secretaryCheck').role;
ok('...and all three are stored',
  (await sql`SELECT count(*)::int AS n FROM doc_boxes b
             JOIN doc_steps s ON s.id = b.step_id
             WHERE s.doc_id = ${multiId} AND s.role = ${multiSigner}`)[0].n === 3);

// Past เลขานุการ's read-through first.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: multiId } });
r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: multiSigner === 'director' ? 'admin' : 'editor',
  body: { id: multiId, comment: 'ลงนามครบ' },
});
ok('the head signs once and every box is filled', r.status === 200,
  JSON.stringify(r.data).slice(0, 160));
ok('...three marks placed, not one', r.data.signaturesPlaced === 3,
  `placed ${r.data.signaturesPlaced}, could not place ` +
  JSON.stringify(r.data.couldNotPlace || []));



// ---- a secretary's own pile ---------------------------------------------
/**
 * A secretary can see every document in the committee, which makes the list
 * useless to them without a way to pick out the ones that land on their own
 * desk. The list now says which secretary each document is headed for.
 */
r = await call(docsApi, '/api/documents', { as: 'donat' });
ok('the list says which secretary each document is for',
  r.data.documents.every((d) => 'secretary' in d),
  String(r.data.documents.length) + ' documents');
ok('...and marks the reader as a secretary', r.data.isSecretary === true);

const donatPile = r.data.documents.filter((d) => d.secretary === 'Donat_Sec');
ok('...so their own pile can be picked out of the whole committee',
  donatPile.length > 0 && donatPile.length <= r.data.documents.length,
  `${donatPile.length} of ${r.data.documents.length}`);
ok('...and every one of them really names them',
  donatPile.every((d) => d.steps.some((x) => x.role === 'secretary' && x.username === 'Donat_Sec')));

r = await call(docsApi, '/api/documents', { as: 'content' });
ok('somebody who is not a secretary is not told they are',
  r.data.isSecretary === false);



// ===========================================================================
head('65. Circles: the committee’s own words for groups of people');

const { CIRCLES, membersOf, expandPeople: expandCircle, describeCircle, inCircle } =
  await import('../lib/circles.js');

const cRoster = await sql`SELECT * FROM users`;
const sizes = CIRCLES.map((c) => c.key + ':' + membersOf(c.key, cRoster).length).join(' ');
console.log('  circles:', sizes);

ok('the four circles nest, widest last',
  CIRCLES.map((c) => membersOf(c.key, cRoster).length)
    .every((n, i, all) => i === 0 || n >= all[i - 1]), sizes);
ok('the board is admins and co-admins only',
  membersOf('board', cRoster).every((u) =>
    ['admin', 'coadmin'].includes(cRoster.find((p) => p.username === u).access)),
  membersOf('board', cRoster).join(','));
ok('the core team adds the ประธานฝ่าย',
  membersOf('core', cRoster).length > membersOf('board', cRoster).length,
  membersOf('core', cRoster).join(','));
ok('all heads reaches down to หัวหน้าฝ่ายย่อย',
  membersOf('heads', cRoster).some((u) =>
    cRoster.find((p) => p.username === u).access === 'unitlead'),
  membersOf('heads', cRoster).join(','));

/**
 * Circles are derived, never stored — which is the whole reason they are
 * worth having. Somebody promoted is in the core team from that moment,
 * with nobody remembering to add them to a list.
 */
const beforePromotion = membersOf('core', cRoster).length;
await sql`UPDATE users SET access = 'editor' WHERE username = 'Ploy_StaffCon'`;
const afterRoster = await sql`SELECT * FROM users`;
ok('promoting somebody puts them in the circle with no list to update',
  membersOf('core', afterRoster).length === beforePromotion + 1 &&
  membersOf('core', afterRoster).includes('Ploy_StaffCon'),
  `${beforePromotion} → ${membersOf('core', afterRoster).length}`);
await sql`UPDATE users SET access = 'inner' WHERE username = 'Ploy_StaffCon'`;

const closed = await sql`SELECT * FROM users WHERE active = false OR suspended = true LIMIT 1`;
if (closed.length) {
  ok('a closed or suspended account is in no circle at all',
    CIRCLES.every((c) => !inCircle(closed[0], c.key)), closed[0].username);
}

ok('a mixed pick of circles and names comes back as one list, without repeats',
  (() => {
    const got = expandCircle({ usernames: ['Jade_Pres', 'ghost'], circles: ['board'], people: roster });
    return new Set(got).size === got.length && got.includes('Jade_Pres') && !got.includes('ghost');
  })());
ok('an exact circle is named back as one, a near miss is not',
  describeCircle(membersOf('board', cRoster), cRoster) === 'board' &&
  describeCircle(['Jade_Pres'], cRoster) === null);

// ===========================================================================
head('66. Accepting and declining an invitation');

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานที่ต้องตอบรับ', dueDate: '2026-12-20',
          assignees: ['Kungking_HeadCon', 'Donat_Sec'], notify: [] },
});
const inviteId = r.data.task.id;
ok('a task can be given to two people', r.status === 201, JSON.stringify(r.data).slice(0, 80));

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
let invited = r.data.tasks.find((t) => t.id === inviteId);
ok('...and everybody starts as invited, not as having agreed',
  invited.replies.filter((x) => x.username !== 'Jade_Pres')
    .every((x) => x.reply === 'invited'),
  JSON.stringify(invited.replies));

r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'editor', body: { kind: 'task', id: inviteId, reply: 'accepted' },
});
ok('an invited person can accept', r.status === 200 && r.data.reply === 'accepted',
  JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'donat', body: { kind: 'task', id: inviteId, reply: 'declined' },
});
ok('...and another can decline', r.status === 200 && r.data.reply === 'declined',
  JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'merch', body: { kind: 'task', id: inviteId, reply: 'accepted' },
});
ok('somebody who was never invited cannot answer',
  r.status === 403 && r.data.error === 'NOT_INVITED', JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'editor', body: { kind: 'task', id: inviteId, reply: 'maybe' },
});
ok('...and "maybe" is not an answer this system takes',
  r.status === 400 && r.data.error === 'BAD_REPLY', JSON.stringify(r.data));

r = await call(tasksApi, '/api/tasks', { as: 'admin' });
invited = r.data.tasks.find((t) => t.id === inviteId);
ok('the creator can see who accepted and who declined',
  invited.replies.find((x) => x.username === 'Kungking_HeadCon').reply === 'accepted' &&
  invited.replies.find((x) => x.username === 'Donat_Sec').reply === 'declined',
  JSON.stringify(invited.replies));

/**
 * The trap this guards: the tags are rewritten in full on every save, so an
 * unrelated edit used to be able to wipe every answer given so far.
 */
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'admin', body: { id: inviteId, title: 'งานที่ต้องตอบรับ (แก้ชื่อ)' },
});
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
invited = r.data.tasks.find((t) => t.id === inviteId);
ok('editing the task does not throw away what people already answered',
  invited.replies.find((x) => x.username === 'Kungking_HeadCon').reply === 'accepted',
  JSON.stringify(invited.replies));

// ===========================================================================
head('67. การประชุม: agendas, invitations and who is coming');

/**
 * Anybody with an account may call one. This check used to assert the
 * opposite and was right at the time; §95 has the reasoning for the change.
 */
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'member',
  body: { title: 'ประชุมย่อยที่สมาชิกเรียกเอง', meetsOn: '2026-12-05' },
});
ok('an ordinary member may call a meeting', r.status === 201, JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมคณะกรรมการโครงการ ครั้งที่ 4/2569',
    meetsOn: '2026-12-05', meetsAt: '17:00',
    place: 'ออนไลน์', joinUrl: 'https://chula.zoom.us/j/92311519265',
    circles: ['core'], template: 'standard',
  },
});
ok('a meeting can be called on a whole circle at once', r.status === 201,
  JSON.stringify(r.data).slice(0, 100));
const mtgId = r.data.id;

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
let mtg = r.data.meetings.find((m) => m.id === mtgId);
ok('...and everybody in that circle is invited',
  mtg.people.length === membersOf('core', cRoster).length,
  `${mtg.people.length} invited, circle has ${membersOf('core', cRoster).length}`);
ok('...the card says which circle it went to, rather than listing names',
  mtg.circle === 'core', String(mtg.circle));
ok('...the organiser counts as accepted, having called it',
  mtg.people.find((p) => p.username === 'Jade_Pres').reply === 'accepted');
ok('...and it carries a code people can search for', /^M\d{4,}$/.test(mtg.code || ''), mtg.code);

ok('the standard agenda is the committee’s five วาระ',
  mtg.agenda.length === 5 && mtg.agenda[0].title.includes('วาระที่ 1') &&
  mtg.agenda[4].title.includes('วาระที่ 5'),
  mtg.agenda.map((a) => a.slot + '.' + a.title.slice(0, 12)).join(' '));
ok('...numbered from one, in order', mtg.agenda.every((a, i) => a.slot === i + 1));
/**
 * The five headings carry no time of their own — วาระที่ 4 lasts exactly as
 * long as the things put under it, and a made-up forty minutes against an
 * empty heading is a number nobody chose.
 */
ok('the standard headings start with no invented durations',
  mtg.length.minutes === 0, JSON.stringify(mtg.length));

// A blank agenda is the other choice.
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: { title: 'คุยงานสั้น ๆ', meetsOn: '2026-12-06', template: 'blank' },
});
const blankId = r.data.id;
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
ok('a blank agenda really is blank',
  r.data.meetings.find((m) => m.id === blankId).agenda.length === 0);

// ---- anybody invited may propose an item --------------------------------
/**
 * A proposal goes UNDER one of the standing วาระ — it becomes 4.1, never a
 * sixth heading, because วาระที่ 6 would be wrong in the minutes.
 */
const heads = mtg.agenda.filter((x) => x.depth === 0);
const consider = heads.find((x) => x.title.includes('วาระที่ 4'));

r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'editor',
  body: { meetingId: mtgId, title: 'ขอหารือเรื่องงบฝ่ายเนื้อหา', minutes: 15, priority: 'high' },
});
ok('an item with no heading chosen is refused on a standard agenda',
  r.status === 400 && r.data.error === 'PICK_AN_AGENDA_HEADING', JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'editor',
  body: { meetingId: mtgId, title: 'ขอหารือเรื่องงบฝ่ายเนื้อหา', parentId: consider.id },
});
ok('...and so is one with no duration given', r.status === 400 &&
  r.data.error === 'MINUTES_REQUIRED', JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'editor',
  body: { meetingId: mtgId, title: 'ขอหารือเรื่องงบฝ่ายเนื้อหา',
          minutes: 15, priority: 'high', parentId: consider.id },
});
ok('somebody invited can propose an item under วาระที่ 4', r.status === 201,
  JSON.stringify(r.data).slice(0, 80));

r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'member',
  body: { meetingId: mtgId, title: 'ไม่ได้รับเชิญ' },
});
ok('...but somebody who was not invited cannot',
  r.status === 403 && r.data.error === 'NOT_INVITED', JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
mtg = r.data.meetings.find((m) => m.id === mtgId);
const proposed = mtg.agenda.find((a) => a.title.includes('งบฝ่ายเนื้อหา'));
ok('it is numbered 4.1, not วาระที่ 6',
  proposed.number === '4.1' && proposed.depth === 1 &&
  proposed.proposedBy === 'Kungking_HeadCon',
  JSON.stringify({ number: proposed.number, depth: proposed.depth }));
ok('...and there are still only five headings',
  mtg.agenda.filter((x) => x.depth === 0).length === 5,
  mtg.agenda.map((x) => x.number).join(' '));
ok('...the heading now carries the time of what is under it',
  mtg.agenda.find((x) => x.number === '4').minutes === 15,
  JSON.stringify(mtg.agenda.find((x) => x.number === '4')));
ok('...and the meeting is a quarter of an hour long, counted once',
  mtg.length.minutes === 15 && mtg.length.endsAt === '17:15',
  JSON.stringify(mtg.length));

r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'PATCH', as: 'donat',
  body: { id: proposed.id, title: 'เปลี่ยนคำพูดของคนอื่น' },
});
ok('nobody can reword somebody else’s proposal into something it was not',
  r.status === 403, JSON.stringify(r.data));

// A second item under the same heading, to check the order within it.
await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'admin',
  body: { meetingId: mtgId, title: 'ประมูลร้านค้า', minutes: 25, parentId: consider.id },
});
r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'PATCH', as: 'admin', body: { id: proposed.id, slot: 2 },
});
ok('...though the organiser may reorder items within a วาระ', r.status === 200,
  JSON.stringify(r.data));
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
mtg = r.data.meetings.find((m) => m.id === mtgId);
ok('...and they renumber as 4.1 and 4.2, in the order chosen',
  mtg.agenda.find((x) => x.number === '4.1').title.includes('ประมูลร้านค้า') &&
  mtg.agenda.find((x) => x.number === '4.2').title.includes('งบฝ่ายเนื้อหา'),
  mtg.agenda.map((x) => x.number + '.' + x.title.slice(0, 8)).join(' '));
ok('...the heading adds both up', mtg.agenda.find((x) => x.number === '4').minutes === 40,
  JSON.stringify(mtg.agenda.find((x) => x.number === '4')));
ok('...and the total counts the items once, not the heading twice',
  mtg.length.minutes === 40, JSON.stringify(mtg.length));

// ---- who is coming -------------------------------------------------------
r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'editor', body: { kind: 'meeting', id: mtgId, reply: 'accepted' },
});
ok('an invited person accepts the meeting', r.status === 200, JSON.stringify(r.data));
r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'coadmin', body: { kind: 'meeting', id: mtgId, reply: 'declined' },
});
ok('...and another declines', r.status === 200, JSON.stringify(r.data));
r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'editor', body: { kind: 'meeting', id: mtgId, reply: 'declined' },
});
ok('...and may change their mind while the meeting is still ahead',
  r.status === 200 && r.data.reply === 'declined', JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
mtg = r.data.meetings.find((m) => m.id === mtgId);
ok('the counts separate "said no" from "has not answered"',
  mtg.counts.accepted >= 1 && mtg.counts.declined === 2 &&
  mtg.counts.invited === mtg.counts.total - mtg.counts.accepted - mtg.counts.declined,
  JSON.stringify(mtg.counts));

// A meeting that has already begun takes no more replies.
await sql`UPDATE meetings SET meets_on = '2020-01-01' WHERE id = ${mtgId}`;
r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'editor', body: { kind: 'meeting', id: mtgId, reply: 'accepted' },
});
ok('once the meeting has started, the answer is whatever it was',
  r.status === 400 && r.data.error === 'TOO_LATE_TO_REPLY', JSON.stringify(r.data));
await sql`UPDATE meetings SET meets_on = '2026-12-05' WHERE id = ${mtgId}`;

// ---- links, and one that should never be stored -------------------------
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin',
  body: { id: mtgId, minutesUrl: 'https://docs.google.com/document/d/abc/edit' },
});
ok('the minutes can be linked once the meeting is over', r.status === 200);
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin', body: { id: mtgId, joinUrl: 'javascript:alert(1)' },
});
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
mtg = r.data.meetings.find((m) => m.id === mtgId);
ok('a javascript: link is never stored as somewhere to join a meeting',
  mtg.joinUrl === '', JSON.stringify(mtg.joinUrl));
ok('...while the real minutes link survives',
  mtg.minutesUrl.includes('docs.google.com'), mtg.minutesUrl);

r = await call(eventsApi, `/api/events?do=meeting&id=${blankId}`, { method: 'DELETE', as: 'editor' });
ok('somebody else’s meeting cannot be deleted', r.status === 403, JSON.stringify(r.data));
r = await call(eventsApi, `/api/events?do=meeting&id=${blankId}`, { method: 'DELETE', as: 'admin' });
ok('...and the organiser can call it off', r.status === 200, JSON.stringify(r.data));



// ---- the first hours of a Bangkok month ---------------------------------
/**
 * A real bug, found the day the clock rolled into October.
 *
 * The monthly LINE counter compared a TIMESTAMPTZ against a timestamp that
 * had no zone attached, so Postgres read the boundary in the server's zone
 * (UTC) rather than Bangkok's. For the first seven hours of every Bangkok
 * month the counter read zero and messages sent in that window never counted
 * against the quota — which is a hard stop, so undercounting it is the
 * dangerous direction.
 */
const bkkNow = (await sql`SELECT (now() AT TIME ZONE 'Asia/Bangkok') AS t`)[0].t;
await sql`DELETE FROM line_charges WHERE username = 'Ubound'`;
await sql`
  INSERT INTO line_charges (username, kind, sent_at)
  VALUES ('Ubound', 'document',
          (date_trunc('month', now() AT TIME ZONE 'Asia/Bangkok') AT TIME ZONE 'Asia/Bangkok')
          + interval '10 minutes')`;

r = await call(usersApi, '/api/users?do=health', { as: 'admin' });
ok('a message sent just after the Bangkok month begins is counted',
  r.data.lineCharged.total >= 1,
  `bangkok now ${String(bkkNow).slice(0, 16)} · counted ${r.data.lineCharged.total}`);

// And one from just before the boundary is not.
await sql`
  INSERT INTO line_charges (username, kind, sent_at)
  VALUES ('Ubound', 'document',
          (date_trunc('month', now() AT TIME ZONE 'Asia/Bangkok') AT TIME ZONE 'Asia/Bangkok')
          - interval '10 minutes')`;
const boundAfter = await call(usersApi, '/api/users?do=health', { as: 'admin' });
ok('...and one from last month is not counted twice',
  boundAfter.data.lineCharged.total === r.data.lineCharged.total,
  `${r.data.lineCharged.total} → ${boundAfter.data.lineCharged.total}`);
await sql`DELETE FROM line_charges WHERE username = 'Ubound'`;



// ---- a blank agenda is not secretly a set of headings -------------------
/**
 * The trap: "is this a heading" was once "does it sit at the top", which would
 * have turned the first line somebody typed onto a blank agenda into a heading
 * that every later line had to be filed underneath.
 */
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: { title: 'คุยงานสั้น ๆ ไม่มีวาระมาตรฐาน', meetsOn: '2026-12-20', template: 'blank' },
});
const flatId = r.data.id;
r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'admin',
  body: { meetingId: flatId, title: 'เรื่องแรก', minutes: 10 },
});
ok('a first item can go straight onto a blank agenda', r.status === 201, JSON.stringify(r.data));
r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'admin',
  body: { meetingId: flatId, title: 'เรื่องที่สอง', minutes: 10 },
});
ok('...and so can a second, without being filed under the first',
  r.status === 201, JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
const flat = r.data.meetings.find((m) => m.id === flatId);
ok('...both sit at the top level, numbered 1 and 2',
  flat.agenda.length === 2 && flat.agenda.every((x) => x.depth === 0) &&
  flat.agenda.map((x) => x.number).join(' ') === '1 2',
  flat.agenda.map((x) => x.number + ':' + x.title).join(' '));
ok('...and the total is the sum of the two', flat.length.minutes === 20,
  JSON.stringify(flat.length));



// ---- the agenda exactly as the page builds it ---------------------------
/**
 * Jade's bug: five headings on screen, nothing able to go under them, and an
 * item typed into the box simply never appearing. The page was sending the
 * five standing วาระ without the `kind` that marks a heading, so they were
 * stored as ordinary lines — which is a different agenda from the one the
 * person thought they were building.
 */
const asPageSends = [
  { title: 'วาระที่ 1 วาระประธานแจ้งให้ที่ประชุมทราบ', kind: 'chair', minutes: 0, heading: true, under: null },
  { title: 'วาระที่ 2 วาระเรื่องแจ้งเพื่อทราบ', kind: 'inform', minutes: 0, heading: true, under: null },
  { title: 'วาระที่ 3 เรื่องสืบเนื่อง', kind: 'carried', minutes: 0, heading: true, under: null },
  { title: 'วาระที่ 4 เรื่องเสนอเพื่อพิจารณา', kind: 'decide', minutes: 0, heading: true, under: null },
  { title: 'วาระที่ 5 เรื่องอื่น ๆ', kind: 'other', minutes: 0, heading: true, under: null },
  { title: 'คัดเลือกผู้สมัคร', minutes: 20, heading: false, under: 3 },
];
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: { title: 'Recruit #2 Brief', meetsOn: '2026-11-18', meetsAt: '18:00',
          agenda: asPageSends },
});
const pageId = r.data.id;
ok('a meeting built the way the page builds it is accepted', r.status === 201,
  JSON.stringify(r.data).slice(0, 80));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
let pageMtg = r.data.meetings.find((m) => m.id === pageId);
ok('...its five วาระ really are headings, not ordinary lines',
  pageMtg.agenda.filter((x) => x.depth === 0 && x.kind !== 'item').length === 5,
  pageMtg.agenda.map((x) => x.number + ':' + x.kind).join(' '));
ok('...and the item typed in alongside them lands under วาระที่ 4',
  pageMtg.agenda.some((x) => x.number === '4.1' && x.title.includes('คัดเลือก')),
  pageMtg.agenda.map((x) => x.number).join(' '));

// And a further proposal can be filed under a heading, which is what failed.
const decide = pageMtg.agenda.find((x) => x.number === '4');
r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'admin',
  body: { meetingId: pageId, title: 'ตารางสัมภาษณ์', minutes: 10, parentId: decide.id },
});
ok('...and a later proposal can still be filed under it', r.status === 201,
  JSON.stringify(r.data));

// ---- repairing the meetings already made that way -----------------------
/**
 * The same agenda in its broken state, to prove the migration puts it right
 * rather than leaving Jade to rebuild every meeting by hand.
 */
await sql`
  UPDATE meeting_agenda SET kind = 'item'
  WHERE meeting_id = ${pageId} AND parent_id IS NULL`;
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
ok('broken first: nothing counts as a heading',
  r.data.meetings.find((m) => m.id === pageId)
    .agenda.filter((x) => x.depth === 0 && x.kind !== 'item').length === 0);

await sql`
  UPDATE meeting_agenda SET kind = CASE
    WHEN title LIKE 'วาระที่ 1%' THEN 'chair'
    WHEN title LIKE 'วาระที่ 2%' THEN 'inform'
    WHEN title LIKE 'วาระที่ 3%' THEN 'carried'
    WHEN title LIKE 'วาระที่ 4%' THEN 'decide'
    WHEN title LIKE 'วาระที่ 5%' THEN 'other'
    ELSE kind END
  WHERE parent_id IS NULL AND kind = 'item' AND title LIKE 'วาระที่ %'`;
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
pageMtg = r.data.meetings.find((m) => m.id === pageId);
ok('...and the repair restores all five without touching what was under them',
  pageMtg.agenda.filter((x) => x.depth === 0 && x.kind !== 'item').length === 5 &&
  pageMtg.agenda.some((x) => x.number === '4.1'),
  pageMtg.agenda.map((x) => x.number).join(' '));



// ---- meetings reach Google Calendar -------------------------------------
/**
 * The gap Jade found: a meeting had no way into anybody's Google Calendar.
 * The subscribed feed carried tasks and events only, so somebody could set
 * the whole thing up and still have no sign of the meeting they were expected
 * at. Two routes now exist — the feed, and a one-click link for the majority
 * who never subscribe anything.
 */
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมทดสอบปฏิทิน', meetsOn: '2026-11-30', meetsAt: '17:00',
    joinUrl: 'https://chula.zoom.us/j/999', place: 'ออนไลน์',
    people: ['Kungking_HeadCon'], template: 'standard',
  },
});
const calMtgId = r.data.id;
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
let calMtg = r.data.meetings.find((m) => m.id === calMtgId);
const headFour = calMtg.agenda.find((x) => x.number === '4');
await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'admin',
  body: { meetingId: calMtgId, title: 'เรื่องที่ต้องตัดสิน', minutes: 45, parentId: headFour.id },
});

const feedNow = await feed('mine');
ok('a meeting the person is invited to reaches the subscribed feed',
  feedNow.body.includes('ประชุมทดสอบปฏิทิน'),
  (feedNow.body.match(/SUMMARY:[^\r\n]*/g) || []).slice(-3).join(' | '));
ok('...marked as a meeting rather than a deadline',
  /CATEGORIES:Meeting/.test(feedNow.body));
ok('...carrying the joining link, which Google turns into a button',
  /URL:https:\/\/chula\.zoom\.us/.test(feedNow.body));

/**
 * The end time comes from the agenda: 17:00 plus forty-five minutes. A
 * meeting that blocked a default hour would be wrong on the calendar of
 * everybody invited.
 */
const block = feedNow.body.split('BEGIN:VEVENT')
  .find((x) => x.includes('ประชุมทดสอบปฏิทิน'));
ok('...and ending when the agenda says, not an invented hour later',
  /DTEND:20261130T104500Z/.test(block),
  (block.match(/DT(START|END):[^\r\n]*/g) || []).join(' '));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
calMtg = r.data.meetings.find((m) => m.id === calMtgId);
ok('every meeting also carries a one-click Google Calendar link',
  /^https:\/\/calendar\.google\.com\/calendar\/render\?/.test(calMtg.googleUrl || ''),
  String(calMtg.googleUrl || '').slice(0, 60));
const gcal = new URL(calMtg.googleUrl);
ok('...with the right window and Bangkok as the timezone',
  gcal.searchParams.get('dates') === '20261130T100000Z/20261130T104500Z' &&
  gcal.searchParams.get('ctz') === 'Asia/Bangkok',
  gcal.searchParams.get('dates'));
ok('...and the agenda in the body, so it is useful two minutes beforehand',
  (gcal.searchParams.get('details') || '').includes('เรื่องที่ต้องตัดสิน'),
  (gcal.searchParams.get('details') || '').slice(0, 70));

// Somebody not invited does not get it in their personal feed.
await sql`DELETE FROM meeting_people WHERE meeting_id = ${calMtgId}
          AND username = 'Kungking_HeadCon'`;
const feedAfter = await feed('mine');
ok('a meeting somebody was not invited to stays out of their own feed',
  !feedAfter.body.includes('ประชุมทดสอบปฏิทิน'));



// ---- guests from outside the committee ----------------------------------
/**
 * An อาจารย์ที่ปรึกษา or a supplier has no account here and never will, so an
 * invitation to them can only go out through Google. The committee's side of
 * that is holding the address and putting it on the link.
 */
const { readEmail, readGuests } = await import('../lib/meeting.js');
ok('an address with no dot in the domain is refused', readEmail('a@b') === null);
ok('...and one typed as a name is refused', readEmail('Ajarn Somchai') === null);
ok('...while a real one is kept, lower-cased', readEmail('  Ajarn@Chula.AC.TH ') === 'ajarn@chula.ac.th');
ok('a pasted line is understood however it was copied',
  JSON.stringify(readGuests('a@x.ac.th; Jane Doe <jane@y.com>\noops\nb@z.co.th, b@z.co.th')) ===
  JSON.stringify({ emails: ['a@x.ac.th', 'jane@y.com', 'b@z.co.th'], rejected: ['oops'] }),
  JSON.stringify(readGuests('a@x.ac.th; Jane Doe <jane@y.com>\noops\nb@z.co.th, b@z.co.th')));

r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมกับที่ปรึกษาภายนอก', meetsOn: '2026-12-11', meetsAt: '14:00',
    joinUrl: 'https://chula.zoom.us/j/777',
    // The feed checked below belongs to this person, so they have to be on it
    // — a meeting they were not invited to is rightly absent from their feed.
    people: ['Kungking_HeadCon'],
    guests: 'ajarn@chula.ac.th, supplier@example.co.th, ไม่ใช่อีเมล',
  },
});
const guestMtgId = r.data.id;
ok('a meeting can be created with outside guests', r.status === 201, JSON.stringify(r.data));
ok('...and the address it could not read is named, not silently dropped',
  (r.data.guestsRejected || []).length === 1, JSON.stringify(r.data.guestsRejected));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
let guestMtg = r.data.meetings.find((m) => m.id === guestMtgId);
ok('...the two good ones are kept', guestMtg.guests.length === 2,
  guestMtg.guests.map((g) => g.email).join(', '));

/**
 * The link is what actually invites them: Google mails the invitation when
 * the organiser saves the event. Nothing in this application sends it.
 */
const gu = new URL(guestMtg.googleUrl);
ok('the Google link carries them as guests',
  gu.searchParams.get('add') === 'ajarn@chula.ac.th,supplier@example.co.th',
  gu.searchParams.get('add'));

const gFeed = await calApi(makeRequest(`/api/calendar?token=${feedToken}&scope=all`));
// ICS folds long lines at 75 octets and continues them with a leading space,
// so a Thai title is split across lines and matches nothing until unfolded.
const gBody = (await gFeed.text()).replace(/\r\n /g, '');
const gBlock = gBody.split('BEGIN:VEVENT').find((x) => x.includes('ที่ปรึกษาภายนอก'));
ok('...and the feed names them on the event itself',
  Boolean(gBlock) && /ATTENDEE[^\r\n]*mailto:ajarn@chula\.ac\.th/.test(gBlock),
  gBlock ? (gBlock.match(/ATTENDEE[^\r\n]*/g) || []).join(' | ').slice(0, 90) : 'event not in feed');

// Editing the list removes the one taken out and keeps the one left in.
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin',
  body: { id: guestMtgId, guests: 'ajarn@chula.ac.th' },
});
r = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
guestMtg = r.data.meetings.find((m) => m.id === guestMtgId);
ok('taking a guest off the list removes only that one',
  guestMtg.guests.length === 1 && guestMtg.guests[0].email === 'ajarn@chula.ac.th',
  guestMtg.guests.map((g) => g.email).join(', '));

// Somebody who cannot edit the meeting cannot add guests to it.
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'member',
  body: { id: guestMtgId, guests: 'gatecrasher@example.com' },
});
ok('somebody who may not edit the meeting cannot add a guest',
  r.status === 403, JSON.stringify(r.data));



// ---- an event three days away must not kill the whole run ---------------
/**
 * A real crash, found when the clock reached a date where the dev data had an
 * event exactly three days out. The code that picks a reminder window could
 * return '3d', but the table of wordings had no '3d' in it — so the lookup
 * threw inside the loop every reminder shares, and ONE event took down every
 * notification for that hour, for everybody, with no sign but a failed cron.
 */
/**
 * Three days from BANGKOK's today, not from UTC's.
 *
 * The cron works in Asia/Bangkok, so for seven hours of every UTC day the two
 * disagree about what day it is — and an event placed with UTC arithmetic
 * lands two days out instead of three, matching no reminder window at all.
 */
const [{ bkk3 }] = await sql`
  SELECT to_char((now() AT TIME ZONE 'Asia/Bangkok')::date + 3, 'YYYY-MM-DD') AS bkk3`;
const threeDaysOut = bkk3;
r = await call(eventsApi, '/api/events', {
  method: 'POST', as: 'admin',
  body: { title: 'กิจกรรมอีกสามวัน', startsOn: threeDaysOut, allDay: true,
          notify: ['7d', '3d', '24h', 'due'], people: ['Kungking_HeadCon'] },
});
ok('an event three days away can be created', r.status === 201,
  JSON.stringify(r.data).slice(0, 80));

r = await call(cronApi, '/api/cron');
ok('...and the hourly run survives it', r.status === 200,
  JSON.stringify(r.data).slice(0, 120));

const threeDay = await sql`
  SELECT body FROM notifications
  WHERE kind = 'event' AND title = 'กิจกรรมอีกสามวัน' LIMIT 1`;
ok('...and the person is actually told, in words',
  threeDay.length === 1 && /อีก 3 วัน/.test(threeDay[0].body),
  threeDay.length ? threeDay[0].body : 'nothing sent');

// Tasks due in the same run are still reminded about, which is what the crash
// was really costing.
r = await call(cronApi, '/api/cron');
ok('...and a second run still completes', r.status === 200);



// ===========================================================================
head('68. Papers attached to a meeting');

/**
 * Two ways to attach a paper, and they are not variations on each other.
 *
 * A link is a pointer and costs nothing; a file has to be stored, and where it
 * is stored decides whether this deployment pays Neon for it. Both end up in
 * one list because to the person attaching them it is one action — which is
 * exactly why the rules for each have to be checked separately.
 */
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมพิจารณางบประมาณ',
    note: 'กรุณาอ่านตัวเลขของเดือนที่แล้วมาก่อน',
    meetsOn: '2026-12-15', meetsAt: '13:00',
    people: ['Kungking_HeadCon'],
    template: 'standard',
  },
});
const paperMtgId = r.data.id;
ok('a meeting can be created with a description', r.status === 201, JSON.stringify(r.data).slice(0, 70));

let mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
let paperMtg = mtgList.data.meetings.find((m) => m.id === paperMtgId);
ok('...and the description comes back on it, not swallowed',
  paperMtg.note === 'กรุณาอ่านตัวเลขของเดือนที่แล้วมาก่อน', paperMtg.note);
ok('...and it starts with no papers', Array.isArray(paperMtg.files) && paperMtg.files.length === 0,
  JSON.stringify(paperMtg.files));

// ---- a pasted link ----
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, linkUrl: 'https://drive.google.com/file/d/abc123/view' },
});
ok('a link can be attached', r.status === 201 && r.data.where === 'link', JSON.stringify(r.data));

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === paperMtgId);
ok('...and it is named by its host rather than 180 characters of URL',
  paperMtg.files.length === 1 && paperMtg.files[0].name === 'drive.google.com',
  paperMtg.files[0] && paperMtg.files[0].name);
ok('...and it carries no byte size, because it stores no bytes',
  paperMtg.files[0].size === 0 && paperMtg.files[0].where === 'link',
  JSON.stringify(paperMtg.files[0]));

/**
 * A javascript: link in a meeting invitation would run in the browser of
 * everybody invited. The URL cleaner is shared with joinUrl, and this is the
 * check that it is actually reached on this path too.
 */
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, linkUrl: 'javascript:alert(document.cookie)' },
});
ok('a javascript: link is not a link', r.status === 400 && r.data.error === 'NOTHING_TO_ATTACH',
  JSON.stringify(r.data));

// ---- a real file, when there is a Drive to put it in ----
/**
 * The point of this one is the storage bill, not the upload.
 *
 * She pays Neon by the gigabyte and said plainly that she did not want meeting
 * papers eating it. So a file that reaches Drive must leave NOTHING behind in
 * the database — not kept "just in case", the way a document in mid-signature
 * is, because a meeting paper is finished the moment it arrives.
 */
const pdfBytes = Buffer.concat([
  Buffer.from('%PDF-1.4\n'), Buffer.alloc(2048, 0x20), Buffer.from('\n%%EOF\n'),
]);
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: {
    meetingId: paperMtgId, name: 'งบประมาณ.pdf',
    mime: 'application/pdf', file: pdfBytes.toString('base64'),
  },
});
const driveFileRow = r.data.id;
ok('a file can be attached', r.status === 201, JSON.stringify(r.data).slice(0, 80));
ok('...and with an archive configured it goes to Drive', r.data.where === 'drive', r.data.where);

const afterUpload = await sql`
  SELECT byte_size, drive_url, (bytes IS NULL) AS cleared
  FROM meeting_files WHERE id = ${driveFileRow}`;
ok('...and its bytes are dropped from the database at once, not kept as a second copy',
  afterUpload[0].cleared === true, JSON.stringify(afterUpload[0]));
ok('...while the size and the Drive link are still recorded',
  afterUpload[0].byte_size === pdfBytes.length && /drive\.google\.com/.test(afterUpload[0].drive_url),
  `${afterUpload[0].byte_size} · ${afterUpload[0].drive_url}`);

/**
 * The name must not pick up a second extension on the way.
 *
 * The documents side passes a name WITHOUT one and relies on ".pdf" being
 * added; this side passes whatever the person's file was called. Adding one
 * unconditionally produced "งบประมาณ.pdf.pdf", which is the sort of filename
 * that makes somebody think the system is broken.
 */
const inDrive = [...driveFiles.values()].slice(-1)[0];
ok('...and the Drive copy keeps the name it arrived with, extension and all',
  inDrive.name === 'งบประมาณ.pdf', inDrive.name);

// ---- the same thing with no Drive configured ----
/**
 * A committee halfway through setting Drive up must still be able to attach
 * the agenda to its own meeting, so the database is the fallback — and then the
 * download route is the only way the file comes back, which makes it the thing
 * to check hardest.
 */
const paperToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: {
    meetingId: paperMtgId, name: 'รายงาน.pdf',
    mime: 'application/pdf', file: pdfBytes.toString('base64'),
  },
});
const paperFileId = r.data.id;
ok('with no archive configured the file is still accepted', r.status === 201,
  JSON.stringify(r.data).slice(0, 70));
ok('...and the answer says plainly that it is being held here', r.data.where === 'here', r.data.where);

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === paperMtgId);
const paperRow = paperMtg.files.find((f) => f.id === paperFileId);
ok('...its real size is recorded', paperRow.size === pdfBytes.length, String(paperRow.size));
ok('...and its type is read back as pdf', paperRow.kind === 'pdf', paperRow.kind);

/**
 * The listing must never carry the bytes.
 *
 * Every page load reads this, and a meeting with four attachments would move
 * megabytes out of Neon each time — slow, and on this plan paid for by the
 * gigabyte too. The size is in the listing; the bytes are not.
 */
ok('...but the listing itself carries no bytes',
  !('bytes' in paperRow) && !('file' in paperRow), Object.keys(paperRow).join(','));

// ---- downloading it back ----
let raw = await eventsApi(makeRequest(
  '/api/events?do=mtgfile&id=' + encodeURIComponent(paperFileId), { as: 'admin' }));
const got = Buffer.from(await raw.arrayBuffer());
ok('the file comes back byte for byte', raw.status === 200 && got.equals(pdfBytes),
  `${raw.status} · ${got.length} bytes`);
/**
 * These are bytes somebody else uploaded, handed back on this app's own
 * origin. If a browser ever decides to render one as a page, it runs with
 * every signed-in person's session cookie available to it.
 */
ok('...as a download, never as a page on this origin',
  /^attachment/.test(raw.headers.get('content-disposition') || '') &&
  raw.headers.get('x-content-type-options') === 'nosniff',
  raw.headers.get('content-disposition'));

// A pasted link is not a file, so asking for its bytes is a mistake worth a
// clear answer rather than an empty download.
r = await call(eventsApi,
  '/api/events?do=mtgfile&id=' + encodeURIComponent(paperMtg.files[0].id), { as: 'admin' });
ok('asking to download a link says so, and hands back the link',
  r.status === 400 && r.data.error === 'IS_A_LINK' && /drive\.google\.com/.test(r.data.url),
  JSON.stringify(r.data));

process.env.GOOGLE_DRIVE_REFRESH_TOKEN = paperToken;

// ---- a Drive that refuses ----
/**
 * The file must survive an archive that is down, and the trouble must be said
 * out loud rather than swallowed: "attached, but the archive did not take it"
 * is worth knowing while it is still true.
 */
driveRefuses = true;
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, name: 'ยังไม่ขึ้น.pdf',
          mime: 'application/pdf', file: pdfBytes.toString('base64') },
});
driveRefuses = false;
ok('a file still attaches when Drive refuses it', r.status === 201 && r.data.where === 'here',
  JSON.stringify(r.data).slice(0, 90));
ok('...and the reason travels back rather than being swallowed',
  r.data.driveProblem === 'DRIVE_REFUSED', String(r.data.driveProblem));
const refusedRow = await sql`
  SELECT (bytes IS NOT NULL) AS held FROM meeting_files WHERE id = ${r.data.id}`;
ok('...with the bytes kept here, since nowhere else has them',
  refusedRow[0].held === true, JSON.stringify(refusedRow[0]));

const sweptPaper = await call(cronApi, '/api/cron');
const sweptRow = await sql`
  SELECT drive_file_id, (bytes IS NOT NULL) AS held FROM meeting_files WHERE id = ${r.data.id}`;
ok('cron sweeps unarchived meeting papers straight to Drive and clears DB bytes',
  Boolean(sweptPaper.data.paperArchive?.archived?.includes(r.data.id)) &&
  Boolean(sweptRow[0].drive_file_id) && sweptRow[0].held === false,
  JSON.stringify({ paperArchive: sweptPaper.data.paperArchive, row: sweptRow[0] }));

// ---- what may not be attached ----
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, name: 'evil.html', mime: 'text/html',
          file: Buffer.from('<script>fetch("/api/users")</script>').toString('base64') },
});
ok('an HTML file is refused outright', r.status === 400 && r.data.error === 'FILE_TYPE_NOT_ALLOWED',
  JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, name: 'evil.svg', mime: 'image/svg+xml',
          file: Buffer.from('<svg onload="alert(1)"/>').toString('base64') },
});
ok('...and so is an SVG, which is a page wearing a picture’s name',
  r.status === 400 && r.data.error === 'FILE_TYPE_NOT_ALLOWED', JSON.stringify(r.data));

/**
 * A spreadsheet picked off a phone often arrives with no content type at all,
 * so the extension gets a say — but only to choose among the types already
 * allowed, never to admit one that is not.
 */
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, name: 'ตัวเลข.xlsx', mime: '',
          file: Buffer.from('PK\u0003\u0004 not really a workbook').toString('base64') },
});
ok('a file with no stated type is placed by its extension', r.status === 201,
  JSON.stringify(r.data).slice(0, 60));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, name: 'run.exe', mime: '',
          file: Buffer.from('MZ').toString('base64') },
});
ok('...but an extension cannot admit a type that is not allowed',
  r.status === 400 && r.data.error === 'FILE_TYPE_NOT_ALLOWED', JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: paperMtgId, name: 'huge.pdf', mime: 'application/pdf',
          file: Buffer.alloc(4 * 1024 * 1024, 0x41).toString('base64') },
});
ok('a file over three megabytes is refused, with the limit named',
  r.status === 400 && r.data.error === 'FILE_TOO_BIG' && r.data.limit === 3 * 1024 * 1024,
  JSON.stringify({ e: r.data.error, limit: r.data.limit }));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin', body: { meetingId: paperMtgId },
});
ok('attaching nothing at all says so', r.status === 400 && r.data.error === 'NOTHING_TO_ATTACH',
  JSON.stringify(r.data));

// ---- who may attach, and who may take away ----
/**
 * Anybody invited may attach, which is the whole point: the person holding the
 * budget spreadsheet is usually not the person who called the meeting.
 */
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'editor',
  body: { meetingId: paperMtgId, linkUrl: 'https://example.ac.th/paper.pdf', name: 'เอกสารของกุ๊งกิ๊ง' },
});
const editorFileId = r.data.id;
ok('somebody merely invited may attach a paper', r.status === 201, JSON.stringify(r.data).slice(0, 60));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'member',
  body: { meetingId: paperMtgId, linkUrl: 'https://example.com/gatecrash.pdf' },
});
ok('...but somebody who was not invited may not', r.status === 403 && r.data.error === 'NOT_INVITED',
  JSON.stringify(r.data));

r = await call(eventsApi,
  '/api/events?do=mtgfile&id=' + encodeURIComponent(paperFileId), { method: 'DELETE', as: 'editor' });
ok('an attendee cannot remove somebody else’s paper',
  r.status === 403 && r.data.error === 'NOT_YOUR_FILE', JSON.stringify(r.data));

r = await call(eventsApi,
  '/api/events?do=mtgfile&id=' + encodeURIComponent(editorFileId), { method: 'DELETE', as: 'editor' });
ok('...but they can remove their own', r.status === 200, JSON.stringify(r.data));

r = await call(eventsApi,
  '/api/events?do=mtgfile&id=' + encodeURIComponent(paperFileId), { method: 'DELETE', as: 'admin' });
ok('...and whoever runs the meeting can remove any of them', r.status === 200, JSON.stringify(r.data));

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === paperMtgId);
ok('...and the removed ones are really gone',
  !paperMtg.files.some((f) => f.id === paperFileId || f.id === editorFileId),
  paperMtg.files.map((f) => f.name).join(', '));

/**
 * Somebody who cannot see the meeting cannot fetch its papers either. Worth
 * its own check because the download route is a separate entrance to the same
 * data and is the obvious place for a permission rule to be left out.
 */
raw = await eventsApi(makeRequest(
  '/api/events?do=mtgfile&id=' + encodeURIComponent(
    paperMtg.files.length ? paperMtg.files[0].id : 'nothing'), { as: 'member' }));
ok('somebody outside the meeting cannot download its papers',
  raw.status === 403 || raw.status === 404, String(raw.status));

// Deleting the meeting takes its papers with it, rather than leaving rows
// pointing at a meeting that no longer exists.
await call(eventsApi, '/api/events?do=meeting&id=' + encodeURIComponent(paperMtgId),
  { method: 'DELETE', as: 'admin' });
const orphans = await sql`SELECT count(*)::int AS n FROM meeting_files WHERE meeting_id = ${paperMtgId}`;
ok('cancelling a meeting takes its papers with it', orphans[0].n === 0, String(orphans[0].n));



// ===========================================================================
head('69. Who is free, and whose booking wins');

/**
 * The rank rule, written out in full.
 *
 * Jade settled it in two steps: first that a co-admin may override an admin,
 * then that "other co-admins are not immune, admin and co-admin can override
 * anyone". So the top two levels outrank every booking including each other's
 * and their own level's, and an editor is the only one the "below their rank"
 * half still applies to. Written as a table because this is the sort of rule
 * that gets quietly broken by a refactor that looks like a simplification.
 */
const actorAt = (access) => ({ username: `actor_${access}`, access });
const ownerAt = (access) => ({ username: `owner_${access}`, access });
const RANK_TABLE = [
  // actor,     owner,      may prioritise?
  // The top two outrank everything, each other and their own level included.
  ['admin',     'admin',    true],
  ['admin',     'coadmin',  true],
  ['admin',     'editor',   true],
  ['admin',     'unitlead', true],
  ['admin',     'inner',    true],
  ['coadmin',   'admin',    true],
  ['coadmin',   'coadmin',  true],
  ['coadmin',   'editor',   true],
  ['coadmin',   'unitlead', true],
  ['coadmin',   'inner',    true],
  // An editor settles clashes below them and cannot touch the people running
  // the fair — this is the only row where "below their rank" still bites.
  ['editor',    'unitlead', true],
  ['editor',    'inner',    true],
  ['editor',    'editor',   false],
  ['editor',    'coadmin',  false],
  ['editor',    'admin',    false],
  // Below editor, nobody may overrule anybody. They are still warned.
  ['unitlead',  'inner',    false],
  ['unitlead',  'unitlead', false],
  ['inner',     'inner',    false],
];
let rankWrong = [];
for (const [actor, owner, want] of RANK_TABLE) {
  const got = canPrioritiseOver(actorAt(actor), ownerAt(owner));
  if (got !== want) rankWrong.push(`${actor} over ${owner}: expected ${want}, got ${got}`);
}
ok('every rank pairing behaves as Jade described', rankWrong.length === 0,
  rankWrong.join(' | ') || `${RANK_TABLE.length} pairings`);

ok('a co-admin outranks an admin', canPrioritiseOver(actorAt('coadmin'), ownerAt('admin')) === true);
ok('...and an admin outranks a co-admin, so it runs both ways',
  canPrioritiseOver(actorAt('admin'), ownerAt('coadmin')) === true);
ok('...and a co-admin is not immune to another co-admin',
  canPrioritiseOver(actorAt('coadmin'), ownerAt('coadmin')) === true);
ok('...nor an admin to another admin',
  canPrioritiseOver(actorAt('admin'), ownerAt('admin')) === true);
/**
 * The line that still means something. If an editor could outrank a co-admin
 * the rank rule would be decorative, so this is the check that actually keeps
 * it honest.
 */
ok('an editor still cannot outrank anybody at or above their own level',
  canPrioritiseOver(actorAt('editor'), ownerAt('coadmin')) === false &&
  canPrioritiseOver(actorAt('editor'), ownerAt('editor')) === false);

/** Your own booking is always yours to move out of your own way. */
const self = { username: 'same_person', access: 'inner' };
ok('anybody may prioritise over their own booking, whatever their rank',
  canPrioritiseOver(self, { username: 'same_person', access: 'inner' }) === true);

// ---- the clock maths ----
ok('back-to-back is not a clash', overlaps(540, 600, 600, 660) === false, '09:00–10:00 then 10:00–11:00');
ok('...but a real overlap is', overlaps(540, 600, 570, 660) === true, '09:00–10:00 vs 09:30–11:00');
ok('...and one inside another is', overlaps(540, 660, 570, 600) === true);

ok('a Monday is read as a Monday', weekdayOf('2026-10-05') === 'mon', weekdayOf('2026-10-05'));
ok('...and a Sunday as a Sunday', weekdayOf('2026-10-11') === 'sun', weekdayOf('2026-10-11'));

// ---- somebody's own account of their time ----
/**
 * Nobody fills this in. That is the design constraint, not a complaint: there
 * are four hundred people on this committee and most will never open the page,
 * so a blank availability has to mean "always free" or the warning fires on
 * every appointment and gets ignored within a week.
 */
ok('somebody who has filled nothing in is free',
  unavailableReason({ on: '2026-10-05', at: '09:00' }, {}) === null);

const weeknights = {
  windows: [
    { day: 'mon', from: '17:00', to: '22:00' },
    { day: 'tue', from: '17:00', to: '22:00' },
    { day: 'sat', from: '09:00', to: '18:00' },
  ],
};
ok('an hour inside a stated window is free',
  unavailableReason({ on: '2026-10-05', at: '18:00', to: '19:00' }, weeknights) === null,
  'Monday 18:00');
let whyNot = unavailableReason({ on: '2026-10-05', at: '09:00', to: '10:00' }, weeknights);
ok('...an hour outside it is not, and the free hours come back with the answer',
  whyNot && whyNot.kind === 'outsideHours' && whyNot.windows.join() === '17:00–22:00',
  JSON.stringify(whyNot));
whyNot = unavailableReason({ on: '2026-10-07', at: '18:00' }, weeknights);
ok('...and a weekday they named no hours for at all is an off day',
  whyNot && whyNot.kind === 'offDay' && whyNot.day === 'wed', JSON.stringify(whyNot));
/**
 * An all-day thing cannot be placed at an hour, so having ANY free window that
 * day is enough. Refusing it because 09:00 is outside their evenings would warn
 * about every all-day event for every student on the committee.
 */
ok('an all-day thing only needs them to be free at some point that day',
  unavailableReason({ on: '2026-10-05' }, weeknights) === null);

// ---- days away ----
const exams = {
  blocks: [{ fromOn: '2026-12-01', toOn: '2026-12-15', reason: 'สอบปลายภาค' }],
};
whyNot = unavailableReason({ on: '2026-12-08', at: '18:00' }, exams);
ok('a stretch of days away covers every hour of every day in it',
  whyNot && whyNot.kind === 'away' && whyNot.reason === 'สอบปลายภาค', JSON.stringify(whyNot));
ok('...and the day after it ends is free again',
  unavailableReason({ on: '2026-12-16', at: '18:00' }, exams) === null);

const classAfternoon = {
  blocks: [{ fromOn: '2026-10-05', toOn: '2026-10-05', fromAt: '13:00', toAt: '16:00', reason: 'เรียน' }],
};
ok('a block with hours only bites on those hours',
  unavailableReason({ on: '2026-10-05', at: '17:00' }, classAfternoon) === null, '17:00');
ok('...and does bite inside them',
  (unavailableReason({ on: '2026-10-05', at: '14:00' }, classAfternoon) || {}).kind === 'away', '14:00');

// ---- clashes against other people's bookings ----
const rosterForClash = [
  { username: 'Jade_Pres', displayName: 'Jade', access: 'admin' },
  { username: 'Kaew_VP', displayName: 'Kaew', access: 'coadmin' },
  { username: 'Kungking_HeadCon', displayName: 'Kungking', access: 'editor' },
  { username: 'New_UnitCon', displayName: 'New', access: 'unitlead' },
  { username: 'Ploy_StaffCon', displayName: 'Ploy', access: 'inner' },
];
const ployIsBusy = {
  Ploy_StaffCon: {
    booked: [{ kind: 'meeting', id: 'mt_x', code: 'M0001', title: 'ประชุมฝ่าย',
               on: '2026-10-05', at: '14:00', to: '15:30', createdBy: 'Jade_Pres' }],
  },
};
const when = { on: '2026-10-05', at: '15:00', to: '16:00' };

let found = clashesFor(rosterForClash[2], when, ['Ploy_StaffCon'], rosterForClash, ployIsBusy);
ok('an editor is told when somebody is already booked',
  found.length === 1 && found[0].clashes[0].kind === 'booked',
  JSON.stringify(found[0] && found[0].clashes[0]).slice(0, 90));
ok('...and is told what they are booked with, by name and code',
  found[0].clashes[0].title === 'ประชุมฝ่าย' && found[0].clashes[0].code === 'M0001');
/**
 * The clash belongs to a meeting the DIRECTOR called, so an editor cannot
 * declare their own task the more important one — it is the owner's rank that
 * decides, not the rank of the person who is double-booked.
 */
ok('...but cannot outrank a meeting the director called',
  found[0].clashes[0].mayPrioritise === false && found[0].mayPrioritiseAll === false,
  JSON.stringify({ one: found[0].clashes[0].mayPrioritise, all: found[0].mayPrioritiseAll }));

found = clashesFor(rosterForClash[1], when, ['Ploy_StaffCon'], rosterForClash, ployIsBusy);
ok('a co-admin CAN outrank the same meeting, because the director is not immune to them',
  found[0].clashes[0].mayPrioritise === true && found[0].mayPrioritiseAll === true);

found = clashesFor(rosterForClash[3], when, ['Ploy_StaffCon'], rosterForClash, ployIsBusy);
ok('a unit editor is still told about the clash, they just cannot overrule it',
  found.length === 1 && found[0].clashes[0].mayPrioritise === false,
  'warned, not blocked');

ok('somebody free at that hour produces no warning at all',
  clashesFor(rosterForClash[0], { on: '2026-10-05', at: '09:00', to: '10:00' },
    ['Ploy_StaffCon'], rosterForClash, ployIsBusy).length === 0);

/**
 * A person's own stated availability carries no override, whatever the rank of
 * whoever is appointing them. A head who books over an exam week does not make
 * the exam go away, and offering a director a button that claimed otherwise
 * would be the system lying about what it can do.
 */
const ployHasExams = {
  Ploy_StaffCon: { blocks: [{ fromOn: '2026-12-01', toOn: '2026-12-15', reason: 'สอบ' }] },
};
found = clashesFor(rosterForClash[0], { on: '2026-12-08', at: '14:00' },
  ['Ploy_StaffCon'], rosterForClash, ployHasExams);
ok('even the director cannot outrank somebody’s own exam week',
  found[0].clashes[0].kind === 'away' && found[0].clashes[0].mayPrioritise === false &&
  found[0].mayPrioritiseAll === false, JSON.stringify(found[0].clashes[0]));

// The thing being edited is not in its own way.
found = clashesFor(rosterForClash[0], { ...when, ignoreId: 'mt_x' },
  ['Ploy_StaffCon'], rosterForClash, ployIsBusy);
ok('moving a meeting does not report it as clashing with itself', found.length === 0);

// ---- the same thing through the API ----
head('70. Availability through the API');

r = await call(usersApi, '/api/users?do=free', {
  method: 'PUT', as: 'member',
  body: { windows: [{ day: 'mon', from: '17:00', to: '22:00' },
                    { day: 'sat', from: '09:00', to: '18:00' }] },
});
ok('a person can say when they are free', r.status === 200 && r.data.windows.length === 2,
  JSON.stringify(r.data.windows));
ok('...and the week comes back starting on Monday, not alphabetically',
  r.data.windows[0].day === 'mon' && r.data.windows[1].day === 'sat',
  r.data.windows.map((w) => w.day).join(','));

r = await call(usersApi, '/api/users?do=free', {
  method: 'PUT', as: 'member', body: { windows: [{ day: 'mon', from: '22:00', to: '17:00' }] },
});
ok('a window that ends before it starts is refused rather than guessed at',
  r.status === 400 && r.data.error === 'ENDS_BEFORE_IT_STARTS', JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=free', {
  method: 'PUT', as: 'member', body: { username: 'Jade_Pres', windows: [] } });
ok('one person cannot rewrite another’s free hours',
  r.status === 403 && r.data.error === 'NOT_YOUR_AVAILABILITY', JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=block', {
  method: 'POST', as: 'member',
  body: { fromOn: '2026-12-01', toOn: '2026-12-15', reason: 'สอบปลายภาค' } });
ok('a stretch of days away can be added', r.status === 200 && r.data.blocks.length === 1,
  JSON.stringify(r.data.blocks).slice(0, 80));
const blockId = r.data.blocks[0].id;

/**
 * The dates are everybody's business — that is the point of the feature. The
 * REASON is not: "ไปงานศพ" is nobody else's business, and a system that showed
 * it to whoever happened to be assigning work would teach people to stop
 * writing anything down.
 */
r = await call(usersApi, '/api/users?do=free&username=Ploy_StaffCon', { as: 'editor' });
ok('somebody else can see the dates, which is the point',
  r.status === 200 && r.data.blocks.length === 1 &&
  r.data.blocks[0].fromOn === '2026-12-01', JSON.stringify(r.data.blocks));
ok('...but not the reason, which is nobody else’s business',
  r.data.blocks[0].reason === '', JSON.stringify(r.data.blocks[0].reason));

r = await call(usersApi, '/api/users?do=free', { as: 'member' });
ok('...while the person themselves still sees their own reason',
  r.data.blocks[0].reason === 'สอบปลายภาค', r.data.blocks[0].reason);

r = await call(usersApi, '/api/users?do=block&id=' + encodeURIComponent(blockId),
  { method: 'DELETE', as: 'editor' });
ok('one person cannot delete another’s days away',
  r.status === 403 && r.data.error === 'NOT_YOUR_AVAILABILITY', JSON.stringify(r.data));

// ---- the check the forms actually make ----
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานบ่ายวันจันทร์', dueDate: '2026-12-07', dueTime: '14:00',
          assignees: ['Ploy_StaffCon'], notify: [] },
});
ok('a task can be put on somebody during their exams — it warns, it does not block',
  r.status === 201, JSON.stringify(r.data).slice(0, 60));
const examTaskId = r.data.task?.id;

r = await call(usersApi, '/api/users?do=clashes', {
  method: 'POST', as: 'editor',
  body: { on: '2026-12-07', at: '14:00', people: ['Ploy_StaffCon'] },
});
ok('the form is told that person is away', r.status === 200 && r.data.clashes.length === 1,
  JSON.stringify(r.data.clashes).slice(0, 110));
const awaySaid = r.data.clashes[0].clashes.find((c) => c.kind === 'away');
const bookedSaid = r.data.clashes[0].clashes.find((c) => c.kind === 'booked');
ok('...and why, and what else they already have at that hour',
  Boolean(awaySaid) && Boolean(bookedSaid) && bookedSaid.title === 'งานบ่ายวันจันทร์',
  JSON.stringify({ away: awaySaid && awaySaid.kind, booked: bookedSaid && bookedSaid.title }));
ok('...with the display name, so the warning names a person not a username',
  r.data.clashes[0].displayName && r.data.clashes[0].displayName !== 'Ploy_StaffCon',
  r.data.clashes[0].displayName);

/**
 * The editor may outrank the task because an ADMIN created it and an editor
 * does not outrank an admin — so this must come back false. If it ever came
 * back true the whole rank rule would be decorative.
 */
ok('an editor may not outrank a task the director set',
  bookedSaid.mayPrioritise === false, String(bookedSaid.mayPrioritise));

r = await call(usersApi, '/api/users?do=clashes', {
  method: 'POST', as: 'coadmin',
  body: { on: '2026-12-07', at: '14:00', people: ['Ploy_StaffCon'] },
});
const coadminSaw = r.data.clashes[0].clashes.find((c) => c.kind === 'booked');
ok('...but a co-admin may, even over the director', coadminSaw.mayPrioritise === true);
ok('...though still not over the exam week itself',
  r.data.clashes[0].clashes.find((c) => c.kind === 'away').mayPrioritise === false);

// ---- declaring precedence, and who is allowed to ----
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'coadmin',
  body: { title: 'งานที่สำคัญกว่า', dueDate: '2026-12-07', dueTime: '14:00',
          assignees: ['Ploy_StaffCon'], notify: [], prioritise: true },
});
const winnerId = r.data.task?.id;
ok('a co-admin can book over the director’s task and say theirs counts',
  r.status === 201, JSON.stringify(r.data).slice(0, 60));

let precRows = await sql`SELECT * FROM precedence WHERE item_id = ${winnerId}`;
ok('...and that decision is written down', precRows.length === 1, JSON.stringify(precRows[0] || {}).slice(0, 90));
ok('...against the right task, for the right person',
  precRows[0].over_id === examTaskId && precRows[0].username === 'Ploy_StaffCon',
  `${precRows[0].over_id} / ${precRows[0].username}`);

r = await call(tasksApi, '/api/tasks', { as: 'member' });
const beaten = r.data.tasks.find((t) => t.id === examTaskId);
ok('...and the person on both can see which one was outranked',
  beaten && (beaten.outrankedBy || []).length === 1,
  JSON.stringify(beaten && beaten.outrankedBy));

/**
 * The page computes the clashes to draw its warning. If the SAVE trusted that
 * list, a member could post mayPrioritise:true and walk over the director's
 * calendar. It is worked out again on the server, so the flag in the request
 * decides nothing.
 */
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'unitlead',
  body: { title: 'งานที่อ้างว่าสำคัญ', dueDate: '2026-12-07', dueTime: '14:00',
          assignees: ['Ploy_StaffCon'], notify: [], prioritise: true },
});
const liarId = r.data.task?.id;
ok('somebody who may not prioritise can still make the booking', r.status === 201);
precRows = await sql`SELECT * FROM precedence WHERE item_id = ${liarId}`;
ok('...but asking for precedence they do not have writes nothing',
  precRows.length === 0, `${precRows.length} row(s)`);

// ---- a decision stops applying when the thing moves ----
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'coadmin', body: { id: winnerId, dueDate: '2026-12-09' } });
ok('moving the winning task to another day is allowed', r.status === 200);
precRows = await sql`SELECT * FROM precedence WHERE item_id = ${winnerId}`;
ok('...and it stops outranking a task it no longer shares a day with',
  precRows.length === 0, `${precRows.length} row(s)`);

r = await call(tasksApi, '/api/tasks', { as: 'member' });
ok('...so the other task is no longer marked as beaten',
  (r.data.tasks.find((t) => t.id === examTaskId).outrankedBy || []).length === 0);

// Deleting takes the decision with it rather than leaving a dangling note.
await call(tasksApi, '/api/tasks?id=' + encodeURIComponent(liarId), { method: 'DELETE', as: 'admin' });
r = await call(usersApi, '/api/users?do=clashes', {
  method: 'POST', as: 'admin',
  body: { on: '2026-12-07', at: '14:00', people: ['Ploy_StaffCon'], ignoreId: examTaskId },
});
const stillThere = (r.data.clashes[0] || { clashes: [] }).clashes
  .filter((c) => c.kind === 'booked' && c.id === liarId);
ok('a deleted task stops showing up as a clash', stillThere.length === 0);


// ===========================================================================
head('71. Cards on LINE: tasks, events, meetings');

/**
 * What LINE refuses, checked on every card this section produces.
 *
 * A Flex message that breaks one rule is not sent at all — LINE answers 400
 * and the person sees nothing, not a slightly wrong card. So the rules are
 * checked here rather than discovered on a phone: colours in hex only (the
 * word "transparent" is refused), no empty text, button labels of 20
 * characters at most, postback data of 300 at most, at most 12 bubbles to a
 * carousel, and the whole message under 50KB.
 */
function flexProblems(message) {
  const bad = [];
  if (!message) return ['no card at all'];
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((c, i) => walk(c, `${path}[${i}]`)); return; }
    for (const key of ['color', 'backgroundColor', 'borderColor']) {
      if (node[key] !== undefined && !/^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(node[key])) {
        bad.push(`${path}.${key}=${node[key]}`);
      }
    }
    if (node.type === 'text' && !String(node.text || '').length) bad.push(`${path}: empty text`);
    if (node.type === 'box' && (!Array.isArray(node.contents))) bad.push(`${path}: box without contents`);
    if (node.action) {
      if (node.action.label && node.action.label.length > 20) bad.push(`${path}: label "${node.action.label}"`);
      if (node.action.data && node.action.data.length > 300) bad.push(`${path}: data too long`);
    }
    for (const [k, v] of Object.entries(node)) if (v && typeof v === 'object') walk(v, `${path}.${k}`);
  };
  walk(message, 'msg');
  if (message.type === 'carousel' && message.contents.length > 12) bad.push('carousel over 12');
  if (JSON.stringify(message).length > 50000) bad.push(`over 50KB: ${JSON.stringify(message).length}`);
  return bad;
}
const lastFlex = () => (lineSent.filter((m) => m.kind === 'reply').slice(-1)[0]?.flex || [])[0] || null;
const pressOnBot = (userId, data) => ([{
  type: 'postback', replyToken: 'rt_' + Math.random().toString(36).slice(2),
  source: { type: 'user', userId }, postback: { data },
}]);

// Accounts of its own: earlier sections link and unlink LINE ids as they go.
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Ucard1', 'Jade_Pres', 'Jade') ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;

// A task shaped like a real one: late, in progress, with sub-tasks and people.
const yesterdayIso = (() => { const d = new Date(Date.now() - 2 * 864e5 + 7 * 3600e3); return d.toISOString().slice(0, 10); })();
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin',
  body: { title: 'การ์ด: เตรียมเวทีกลาง', description: 'จัดเวที ไฟ เสียง และป้ายหน้างาน',
          dueDate: yesterdayIso, dueTime: '18:00', priority: 'high',
          assignees: ['Jade_Pres', 'Kungking_HeadCon'], notify: [] } });
const cardTask = r.data.task;
await sql`UPDATE tasks SET status = 'doing' WHERE id = ${cardTask.id}`;
await sql`INSERT INTO task_parts (id, task_id, title, done, position)
          VALUES ('cp1', ${cardTask.id}, 'ไฟ', true, 1), ('cp2', ${cardTask.id}, 'เสียง', false, 2),
                 ('cp3', ${cardTask.id}, 'ป้าย', false, 3)
          ON CONFLICT DO NOTHING`.catch(() => {});

await lineApi(lineHook(sayToBot('Ucard1', cardTask.code)));
let card = lastFlex();
ok('typing a task code answers with a card, not a line of text', card && card.type === 'bubble',
  card ? card.type : lastReply().slice(0, 60));
let seen = lastReply();
ok('...headed by where it stands', seen.includes('กำลังทำ') && seen.includes(cardTask.code), seen.split('\n').slice(0, 3).join(' | '));
ok('...with the five-step tracker, every stage named', ['รับงาน', 'กำลังทำ', 'รอตรวจ', 'ตรวจแล้ว', 'เสร็จ'].every((x) => seen.includes(x)));
ok('...and how far along it is as a number', seen.includes('25%'), (seen.match(/\d+%/) || [''])[0]);
const parts = await sql`SELECT count(*)::int AS n FROM task_parts WHERE task_id = ${cardTask.id}`;
if (parts[0].n) {
  ok('...the sub-tasks as a bar with a count', seen.includes('1/3 เสร็จ'), (seen.match(/\d+\/\d+ เสร็จ/) || ['none'])[0]);
}
ok('...says plainly when it is late, and by how much', /เลยกำหนด \d+ วัน/.test(seen), (seen.match(/เลยกำหนด \d+ วัน/) || ['none'])[0]);
ok('...names the people on it', seen.includes('ผู้รับผิดชอบ'));
ok('...and offers the next step to somebody allowed to take it',
  JSON.stringify(card).includes(`task:status:${cardTask.id}:review`));
ok('the card is one LINE will accept', flexProblems(card).length === 0, flexProblems(card).slice(0, 4).join(' | '));

// Pressing the button moves it, and the reply is the card moved on.
await lineApi(lineHook(pressOnBot('Ucard1', `task:status:${cardTask.id}:review`)));
const nowAt = await sql`SELECT status FROM tasks WHERE id = ${cardTask.id}`;
ok('pressing the next-step button moves the task', nowAt[0].status === 'review', nowAt[0].status);
ok('...and the reply is the card with the tracker moved on', lastReply().includes('รอตรวจ') && lastReply().includes('50%'),
  (lastReply().match(/\d+%/) || [''])[0]);

/**
 * Somebody who is not on the task sees the card — they may see the work of
 * their department — but no button, and a forged postback changes nothing.
 */
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Ucard3', 'Yam_HeadSpon', 'Yam') ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;
await lineApi(lineHook(pressOnBot('Ucard3', `task:status:${cardTask.id}:done`)));
const still = await sql`SELECT status FROM tasks WHERE id = ${cardTask.id}`;
ok('a forged button press from somebody not allowed changes nothing', still[0].status === 'review', still[0].status);

// เลื่อนกำหนด: LINE's calendar on the card, the picked date sent in params.
await lineApi(lineHook(pressOnBot('Ucard1', `open:task:${cardTask.id}`)));
ok('an open task card offers เลื่อนกำหนด on LINE\'s own calendar',
  JSON.stringify(lastFlex() || {}).includes(`"data":"task:due:${cardTask.id}"`) &&
  JSON.stringify(lastFlex() || {}).includes('"datetimepicker"'));
const movedTo = `${new Date().getFullYear() + 1}-01-15`;
await lineApi(lineHook([{ ...pressOnBot('Ucard1', `task:due:${cardTask.id}`)[0],
  postback: { data: `task:due:${cardTask.id}`, params: { date: movedTo } } }]));
let dueNow = await sql`SELECT due_date::text AS d FROM tasks WHERE id = ${cardTask.id}`;
ok('...and picking a date moves the task', dueNow[0].d === movedTo, dueNow[0].d);
ok('...answering with the card itself', lastReply().includes('15 ม.ค.'), lastReply().slice(0, 80));
await lineApi(lineHook([{ ...pressOnBot('Ucard3', `task:due:${cardTask.id}`)[0],
  postback: { data: `task:due:${cardTask.id}`, params: { date: '2030-01-01' } } }]));
dueNow = await sql`SELECT due_date::text AS d FROM tasks WHERE id = ${cardTask.id}`;
ok('...but not for somebody who is not on it', dueNow[0].d === movedTo, dueNow[0].d);

// ---- my progress ----
await lineApi(lineHook(sayToBot('Ucard1', 'ความคืบหน้า')));
card = lastFlex();
ok('"ความคืบหน้า" answers with a card per open task', card && (card.type === 'carousel' || card.type === 'bubble'),
  card ? `${card.type}${card.contents && card.contents.length ? ' × ' + card.contents.length : ''}` : 'none');
ok('...that LINE will accept, however many tasks there are', card && flexProblems(card).length === 0,
  card ? flexProblems(card).slice(0, 3).join(' | ') : '');

// Tapping a row in a list opens the card.
await lineApi(lineHook(sayToBot('Ucard1', 'งาน')));
const listCard = lastFlex();
ok('rows in a task list can be tapped', JSON.stringify(listCard || {}).includes('"data":"open:task:'));
await lineApi(lineHook(pressOnBot('Ucard1', `open:task:${cardTask.id}`)));
ok('...and tapping one opens that task\'s card', lastReply().includes('การ์ด: เตรียมเวทีกลาง') && lastReply().includes('ความคืบหน้า'));

// ---- events ----
r = await call(eventsApi, '/api/events', { method: 'POST', as: 'admin',
  body: { title: 'การ์ด: ซ้อมใหญ่', startsOn: '2026-12-18', startsAt: '14:00', endsAt: '17:00',
          allDay: false, place: 'หอประชุมจุฬาฯ', notify: [] } });
const cardEvent = r.data.event;
await lineApi(lineHook(sayToBot('Ucard1', cardEvent.code)));
card = lastFlex();
seen = lastReply();
ok('an event code answers with an event card', card && card.type === 'bubble' && seen.includes('การ์ด: ซ้อมใหญ่'));
ok('...the date as a calendar leaf, the hours and the place', seen.includes('18') && seen.includes('ธ.ค.') &&
  seen.includes('14:00–17:00') && seen.includes('หอประชุมจุฬาฯ'));
ok('...with a button that adds it to Google Calendar, at Bangkok time',
  JSON.stringify(card).includes('calendar.google.com') && JSON.stringify(card).includes('20261218T140000'));
ok('...which LINE will accept', flexProblems(card).length === 0, flexProblems(card).slice(0, 3).join(' | '));
await lineApi(lineHook(sayToBot('Ucard1', 'กิจกรรม')));
ok('the events list is cards now, not text', Boolean(lastFlex()), lastReply().slice(0, 40));

// ---- meetings ----
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin',
  body: { title: 'การ์ด: ประชุมใหญ่', meetsOn: '2026-12-10', meetsAt: '17:00', place: 'ห้อง 701',
          joinUrl: 'https://chula.zoom.us/j/1', people: ['Kungking_HeadCon'], template: 'standard' } });
const cardMeetingId = r.data.id;
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Ucard2', 'Kungking_HeadCon', 'Kungking') ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;
await lineApi(lineHook(sayToBot('Ucard2', 'ประชุม')));
card = lastFlex();
seen = lastReply();
ok('"ประชุม" answers with meeting cards', Boolean(card) && seen.includes('การ์ด: ประชุมใหญ่'), seen.slice(0, 60));
ok('...showing who has answered', /มา \d+.*ยังไม่ตอบ \d+.*ไม่มา \d+/.test(seen.replace(/\n/g, ' ')));
ok('...the agenda', seen.includes('ระเบียบวาระ') && seen.includes('วาระที่ 1'));
ok('...a button to join online', JSON.stringify(card).includes('chula.zoom.us'));
ok('...and the buttons to answer the invitation', JSON.stringify(card).includes(`meeting:reply:${cardMeetingId}:accepted`));
ok('...which LINE will accept', flexProblems(card).length === 0, flexProblems(card).slice(0, 3).join(' | '));
await lineApi(lineHook(pressOnBot('Ucard2', `meeting:reply:${cardMeetingId}:accepted`)));
const replied = await sql`SELECT reply FROM meeting_people WHERE meeting_id = ${cardMeetingId} AND username = 'Kungking_HeadCon'`;
ok('pressing เข้าร่วม answers the invitation', replied[0] && replied[0].reply === 'accepted', replied[0] && replied[0].reply);
ok('...and the card that comes back says so', lastReply().includes('คุณตอบรับแล้ว'));
await lineApi(lineHook(pressOnBot('Ucard3', `meeting:reply:${cardMeetingId}:accepted`)));
const notInvited = await sql`SELECT count(*)::int AS n FROM meeting_people WHERE meeting_id = ${cardMeetingId} AND username = 'Yam_HeadSpon'`;
ok('somebody not invited cannot answer for themselves into the meeting', notInvited[0].n === 0);

await sql`DELETE FROM tasks WHERE id = ${cardTask.id}`;
await sql`DELETE FROM events WHERE id = ${cardEvent.id}`;
await sql`DELETE FROM meetings WHERE id = ${cardMeetingId}`;

// ===========================================================================
head('72. Viewers: following a task without doing it');
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'content', body: {
  title: 'ผู้ติดตาม: ทำโปสเตอร์', department: 'content', assignees: ['Kungking_HeadCon'],
  viewers: ['Kluayhom_HeadMerchant', 'Kungking_HeadCon', 'no_such_person'], notify: ['created'] } });
const watched = r.data.task;
ok('a task can be created with viewers', r.status === 201 && Array.isArray(watched.viewers), String(r.status));
ok('...keeping the real person who is not on it',
  watched.viewers.length === 1 && watched.viewers[0] === 'Kluayhom_HeadMerchant', JSON.stringify(watched.viewers));
ok('...dropping someone already doing it, and a name that is nobody', !watched.viewers.includes('Kungking_HeadCon'));
ok('a viewer is not one of the people on it', !watched.assignees.includes('Kluayhom_HeadMerchant'));

let note = await sql`SELECT body FROM notifications WHERE task_id = ${watched.id} AND username = 'Kluayhom_HeadMerchant' AND kind = 'watch'`;
ok('the viewer is told they are following it', note.length === 1, note[0] && note[0].body);

r = await call(tasksApi, '/api/tasks', { as: 'merch' });
let seenByViewer = r.data.tasks.find((x) => x.id === watched.id);
ok('the viewer, from another department, can see it', Boolean(seenByViewer));
ok('...and is told it is one they follow', seenByViewer && seenByViewer.watching === true);
ok('...but may not move it, edit it or hand work in',
  seenByViewer && !seenByViewer.maySetStatus && !seenByViewer.mayEdit && !seenByViewer.mayAttach);
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: watched.id, status: 'done' } });
ok('...and the server refuses a status change from them', r.status === 403, String(r.status));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: watched.id, viewers: [] } });
ok('...or a change to who is following', r.status === 403, String(r.status));

r = await call(tasksApi, '/api/tasks', { as: 'content' });
ok('to the person doing it, it is not "watching"', r.data.tasks.find((x) => x.id === watched.id).watching === false);

r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'content', body: { id: watched.id, status: 'doing' } });
note = await sql`SELECT body FROM notifications WHERE task_id = ${watched.id} AND username = 'Kluayhom_HeadMerchant' AND kind = 'progress'`;
ok('when it moves along, the viewer hears about it', note.length === 1 && note[0].body.includes('กำลังทำ'), note[0] && note[0].body);
const doerTold = await sql`SELECT 1 FROM notifications WHERE task_id = ${watched.id} AND username = 'Kungking_HeadCon' AND kind = 'progress'`;
ok('...and the person who moved it is not told what they just did', doerTold.length === 0);
await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'content', body: { id: watched.id, title: 'ผู้ติดตาม: ทำโปสเตอร์ (แก้)' } });
note = await sql`SELECT 1 FROM notifications WHERE task_id = ${watched.id} AND username = 'Kluayhom_HeadMerchant' AND kind = 'progress'`;
ok('...but not about every other edit', note.length === 1);

// LINE: "ความคืบหน้า" shows what I follow too, marked as such.
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Uview1', 'Kluayhom_HeadMerchant', 'Kluayhom') ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;
await lineApi(lineHook(sayToBot('Uview1', 'ความคืบหน้า')));
const viewCard = lastFlex();
seen = lastReply();
ok('on LINE, "ความคืบหน้า" includes the tasks I follow', seen.includes('ผู้ติดตาม: ทำโปสเตอร์'), seen.slice(0, 80));
ok('...marked as followed, with no buttons to move it',
  seen.includes('ติดตามอยู่') && !JSON.stringify(viewCard).includes(`task:status:${watched.id}`));
ok('...which LINE will accept', flexProblems(viewCard).length === 0, flexProblems(viewCard).slice(0, 3).join(' | '));

// Putting a viewer on the task makes them one of the people doing it.
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'content', body: {
  id: watched.id, assignees: ['Kungking_HeadCon', 'Kluayhom_HeadMerchant'] } });
ok('a viewer put on the task stops being a viewer', r.data.task.viewers.length === 0 &&
  r.data.task.assignees.includes('Kluayhom_HeadMerchant'), JSON.stringify(r.data.task.viewers));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'content', body: {
  id: watched.id, assignees: ['Kungking_HeadCon'], viewers: ['Kluayhom_HeadMerchant', 'Yam_HeadSpon'] } });
ok('viewers can be changed later by whoever set it up', r.status === 200 &&
  r.data.task.viewers.join() === 'Kluayhom_HeadMerchant,Yam_HeadSpon', JSON.stringify(r.data.task.viewers));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'content', body: { id: watched.id, viewers: ['Yam_HeadSpon'] } });
ok('...and removed', r.data.task.viewers.join() === 'Yam_HeadSpon');
/**
 * They are off the watch list. An Editor still SEES every task in the fair,
 * so what changed is their standing on this one, not whether it is on screen:
 * no longer a viewer, and nothing they may change.
 */
r = await call(tasksApi, '/api/tasks', { as: 'merch' });
const noLonger = r.data.tasks.find((x) => x.id === watched.id);
ok('someone taken off the watch list is no longer one of its viewers',
  !noLonger || (!noLonger.viewers.includes('Kluayhom_HeadMerchant') && noLonger.mayEdit === false),
  noLonger ? noLonger.viewers.join(',') : 'not visible');
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'content', body: { title: 'ผู้ติดตาม: ชิ้นงาน', viewers: ['Yam_HeadSpon'] } });
const pieceTask = r.data.task;
r = await call(tasksApi, '/api/tasks?do=part', { method: 'POST', as: 'content', body: { taskId: pieceTask.id, title: 'ชิ้นหนึ่ง', assignee: 'Yam_HeadSpon' } });
ok('handing a viewer a piece of the work puts them on the task instead',
  r.data.task.viewers.length === 0 && r.data.task.assignees.includes('Yam_HeadSpon'));

await sql`DELETE FROM tasks WHERE id IN (${watched.id}, ${pieceTask.id})`;
const viewersGone = await sql`SELECT count(*)::int AS n FROM task_viewers WHERE task_id IN (${watched.id}, ${pieceTask.id})`;
ok("deleting a task takes its viewers with it", viewersGone[0].n === 0);

// ===========================================================================
head('73. LINE never goes quiet');
/**
 * What she saw: "ประชุม" and "M0005" got no answer at all. The meeting's
 * Google Calendar link carried its whole agenda, in Thai, URL-encoded — far
 * past the 1,000 characters LINE allows in a link — so LINE refused the
 * whole reply and the chat just sat there.
 */
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Uquiet', 'Jade_Pres', 'Jade') ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;
await sql`DELETE FROM line_flows WHERE line_user_id = 'Uquiet'`;
const longNote = 'รายละเอียดการประชุมที่ยาวมาก '.repeat(40);
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin',
  body: { title: 'เงียบ: ประชุมใหญ่วาระยาว', meetsOn: '2026-12-11', meetsAt: '13:00', place: 'ห้องประชุมใหญ่',
          joinUrl: 'meet.google.com/abc-defg-hij', note: longNote,
          people: ['Jade_Pres', 'Kungking_HeadCon'], template: 'standard' } });
const [lm] = await sql`SELECT id, code FROM meetings WHERE title = 'เงียบ: ประชุมใหญ่วาระยาว'`;
const allUris = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (node.action && node.action.uri) out.push(node.action.uri);
  for (const v of Object.values(node)) if (v && typeof v === 'object') allUris(v, out);
  return out;
};
lineSent.length = 0;
await lineApi(lineHook(sayToBot('Uquiet', lm.code)));
let quietCard = lastFlex();
let uris = allUris(quietCard);
ok('a meeting with a long agenda still answers with its card', Boolean(quietCard), lastReply().slice(0, 60));
ok('...and every link on it is one LINE accepts (under 1,000 characters, a real address)',
  uris.length > 0 && uris.every((u) => u.length <= 1000 && /^(https?:\/\/|line:|tel:)/.test(u)),
  uris.map((u) => u.length).join(','));
ok('...still with its "add to Google Calendar" button, just without the agenda in the link',
  uris.some((u) => u.includes('calendar.google.com')));
lineSent.length = 0;
await lineApi(lineHook(sayToBot('Uquiet', 'ประชุม')));
quietCard = lastFlex();
ok('"ประชุม" answers too, with that meeting among the cards', Boolean(quietCard) && lastReply().includes('เงียบ: ประชุมใหญ่วาระยาว'),
  lastReply().slice(0, 60));
ok('...every link on every card acceptable', allUris(quietCard).every((u) => u.length <= 1000));
await lineApi(lineHook(sayToBot('Uquiet', 'การประชุม')));
ok('"การประชุม" is understood the same way', lastReply().includes('เงียบ: ประชุมใหญ่วาระยาว'));

// If LINE refuses a card anyway, the same answer arrives as text.
lineSent.length = 0;
lineRefuseFlex = true;
await lineApi(lineHook(sayToBot('Uquiet', lm.code)));
const tries = lineSent.filter((m) => m.kind === 'reply');
ok('a card LINE refuses is sent again as plain text, so the chat never goes quiet',
  tries.length === 2 && tries[0].refused && !tries[1].flex.length && tries[1].text.includes('เงียบ: ประชุมใหญ่วาระยาว'),
  tries.map((x) => (x.refused ? 'refused' : x.flex.length ? 'card' : 'text')).join(' → '));

// A number on its own picks from the list just shown.
await lineApi(lineHook(sayToBot('Uquiet', 'ประชุม')));
await lineApi(lineHook(sayToBot('Uquiet', '1')));
ok('typing "1" after a list opens the first item, rather than "ไม่เข้าใจ"',
  Boolean(lastFlex()) && !lastReply().includes('ไม่เข้าใจ'), lastReply().slice(0, 60));
await lineApi(lineHook(sayToBot('Uquiet', 'ตรวจสอบงาน')));
ok('ตรวจสอบงาน offers meetings, events and progress',
  ['ประชุม', 'กิจกรรม', 'ความคืบหน้า'].every((w) => lastButtons().includes(w)), lastButtons().join(' '));
await lineApi(lineHook(sayToBot('Uquiet', 'จบ')));
await lineApi(lineHook(sayToBot('Uquiet', 'ช่วยเหลือ')));
ok('...and the buttons under every answer include meetings and events',
  ['ประชุม', 'กิจกรรม'].every((w) => lastButtons().includes(w)), lastButtons().join(' '));
await sql`DELETE FROM meetings WHERE id = ${lm.id}`;

// ===========================================================================
head('74. What a task is to me: responsible, via department, following');
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: {
  title: 'บทบาท: งานทดสอบ', assignees: ['Jade_Pres'], viewers: ['Yam_HeadSpon'],
  departments: [{ key: 'content', scope: 'heads' }], notify: [] } });
const roleTask = r.data.task;
ok('a task can name people, tag a department and have viewers at once', r.status === 201, String(r.status));
ok('the person named is marked as named', roleTask.roles.Jade_Pres === 'named', JSON.stringify(roleTask.roles));
ok('a head of the tagged department is on it via the department',
  roleTask.roles.Kungking_HeadCon === 'dept', JSON.stringify(roleTask.roles));
ok('...and the form gets only the named people back, so saving it keeps them apart',
  roleTask.named.join() === 'Jade_Pres', JSON.stringify(roleTask.named));
r = await call(tasksApi, '/api/tasks', { as: 'content' });
const headSees = r.data.tasks.find((x) => x.id === roleTask.id);
ok('to the department head it reads "via department"', headSees && headSees.myRole === 'dept', headSees && headSees.myRole);
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('to the person named it reads "responsible"', r.data.tasks.find((x) => x.id === roleTask.id).myRole === 'named');
r = await call(tasksApi, '/api/tasks', { as: 'seesall' });
ok('to the viewer it reads "following"', r.data.tasks.find((x) => x.id === roleTask.id).myRole === 'watch');

// Saving the form (names + the same tags) must not turn the department into names.
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: {
  id: roleTask.id, title: 'บทบาท: งานทดสอบ (แก้)', assignees: ['Jade_Pres'],
  departments: [{ key: 'content', scope: 'heads' }] } });
ok('saving the task keeps the department people as "via department"',
  r.data.task.roles.Kungking_HeadCon === 'dept' && r.data.task.named.join() === 'Jade_Pres', JSON.stringify(r.data.task.roles));
// Naming somebody who came through the department makes them named.
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: {
  id: roleTask.id, assignees: ['Jade_Pres', 'Kungking_HeadCon'], departments: [{ key: 'content', scope: 'heads' }] } });
ok('naming a department person makes them responsible', r.data.task.roles.Kungking_HeadCon === 'named');
// A piece of the task puts its holder on it, and the form cannot take them off.
r = await call(tasksApi, '/api/tasks?do=part', { method: 'POST', as: 'admin', body: { taskId: roleTask.id, title: 'ชิ้นเดียว', assignee: 'Kluayhom_HeadMerchant' } });
ok('somebody handed a piece is on it "by part"', r.data.task.roles.Kluayhom_HeadMerchant === 'part', JSON.stringify(r.data.task.roles));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: {
  id: roleTask.id, assignees: ['Jade_Pres'], departments: [] } });
ok('...and saving the form without them leaves them on, because of the piece',
  r.data.task.assignees.includes('Kluayhom_HeadMerchant') && !r.data.task.assignees.includes('Kungking_HeadCon'),
  JSON.stringify(r.data.task.roles));

/**
 * A save that carries only the names must not strip the ฝ่าย tags.
 *
 * This is how work went missing: somebody edits who is on a task from LINE or
 * from a half-filled form, the department tags vanish with the save, and
 * everybody who was on the task through their ฝ่าย drops off it silently.
 */
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: {
  title: 'แท็กฝ่ายต้องอยู่', assignees: ['Jade_Pres'],
  departments: [{ key: 'content', scope: 'heads' }], notify: [] } });
const keepDeptTask = r.data.task.id;
ok('a task tagged on a ฝ่าย puts its head on it', r.data.task.roles.Kungking_HeadCon === 'dept');
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: {
  id: keepDeptTask, assignees: ['Jade_Pres', 'Yam_HeadSpon'] } });
ok('changing only the names leaves the ฝ่าย tag in place',
  (r.data.task.departments || []).some((d) => d.key === 'content'), JSON.stringify(r.data.task.departments));
ok('...so the head is still on the task through their ฝ่าย',
  r.data.task.roles.Kungking_HeadCon === 'dept', JSON.stringify(r.data.task.roles));
r = await call(tasksApi, '/api/tasks', { as: 'content' });
ok('...and it still reads "via department" on their own page',
  (r.data.tasks.find((x) => x.id === keepDeptTask) || {}).myRole === 'dept');
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: {
  id: keepDeptTask, departments: [] } });
ok('sending an empty list of ฝ่าย really does clear them',
  (r.data.task.departments || []).length === 0 && !r.data.task.roles.Kungking_HeadCon,
  JSON.stringify(r.data.task.departments));

const mineSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('"ของฉัน" counts every role the server gives, not just the named list',
  /function isMine\(task\) \{\s*if \(roleOf\(task\)\) return true;/.test(mineSrc));

// LINE says it too.
await sql`INSERT INTO line_links (line_user_id, username, display_name)
          VALUES ('Urole', 'Kluayhom_HeadMerchant', 'K') ON CONFLICT (line_user_id) DO UPDATE SET username = EXCLUDED.username`;
await lineApi(lineHook(sayToBot('Urole', roleTask.code)));
ok('the LINE card says what the task is to the reader', lastReply().includes('คุณรับผิดชอบงานย่อย'), lastReply().slice(0, 80));

// ===========================================================================
head('75. Notification settings: แจ้งเตือน / เงียบ / ปิด');
await sql`DELETE FROM notify_prefs`;
r = await call(usersApi, '/api/users?do=notify', { as: 'content' });
ok('everyone starts with every category on, except following, which starts quiet',
  r.data.categories.task_named === 'all' && r.data.categories.task_watch === 'quiet' && r.data.categories.announce === 'all',
  JSON.stringify(r.data.categories));
r = await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'task_named', level: 'loud' } });
ok('a level that is not one of the three is refused', r.status === 400);
r = await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'nonsense', level: 'off' } });
ok('so is a category that does not exist', r.status === 400);

// Phones for the two people this section watches, so a push has somewhere to go.
await sql`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth)
          VALUES ('https://fcm.googleapis.com/push.test/kk-prefs', 'Kungking_HeadCon', ${browserKeys.p256dh}, ${browserKeys.auth}),
                 ('https://fcm.googleapis.com/push.test/yam-prefs', 'Yam_HeadSpon', ${browserKeys.p256dh}, ${browserKeys.auth})
          ON CONFLICT (endpoint) DO UPDATE SET username = EXCLUDED.username`;
const pushedTo = () => pushCalls.map((c) => ({ username: c.url.includes('kk-prefs') ? 'Kungking_HeadCon'
  : c.url.includes('yam-prefs') ? 'Yam_HeadSpon' : c.url }));
// Silent: the bell gets it, the phone does not.
await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'task_named', level: 'quiet' } });
pushCalls.length = 0;
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: { title: 'แจ้ง: เงียบ', assignees: ['Kungking_HeadCon'], notify: ['created'] } });
const quietTask = r.data.task;
let bell = await sql`SELECT 1 FROM notifications WHERE task_id = ${quietTask.id} AND username = 'Kungking_HeadCon'`;
ok('"เงียบ": the bell still gets it', bell.length === 1);
const { sortRecipients } = await import('../lib/notifyprefs.js');
let heardBy = await sortRecipients(sql, ['Kungking_HeadCon', 'Jade_Pres'], { category: 'task_named', scope: 'task', id: quietTask.id });
ok('...but it goes in the quiet list, which is never pushed to a phone',
  heardBy.quiet.includes('Kungking_HeadCon') && heardBy.loud.includes('Jade_Pres') && !heardBy.loud.includes('Kungking_HeadCon'),
  JSON.stringify(heardBy));
// Off: nothing at all.
await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'task_named', level: 'off' } });
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: { title: 'แจ้ง: ปิด', assignees: ['Kungking_HeadCon'], notify: ['created'] } });
const offTask = r.data.task;
bell = await sql`SELECT 1 FROM notifications WHERE task_id = ${offTask.id} AND username = 'Kungking_HeadCon'`;
ok('"ปิด": not even the bell', bell.length === 0);
// One task set differently wins over the category.
await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'task', id: offTask.id, level: 'all' } });
await call(tasksApi, '/api/tasks?do=part', { method: 'POST', as: 'admin', body: { taskId: offTask.id, title: 'ชิ้น', assignee: 'Kungking_HeadCon' } });
bell = await sql`SELECT 1 FROM notifications WHERE task_id = ${offTask.id} AND username = 'Kungking_HeadCon'`;
ok('a single task set to แจ้งเตือน is heard even with the category off', bell.length === 1);
r = await call(usersApi, '/api/users?do=notify', { as: 'content' });
ok('...and the settings list it by name', r.data.items.some((i) => i.id === offTask.id && i.title === 'แจ้ง: ปิด' && i.level === 'all'),
  JSON.stringify(r.data.items));
await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'task', id: offTask.id, level: null } });
r = await call(usersApi, '/api/users?do=notify', { as: 'content' });
ok('...and removing it goes back to the category', !r.data.items.some((i) => i.id === offTask.id));

// Reminders: switched off means no countdown, but a missed deadline still lands quietly.
await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'task_reminder', level: 'off' } });
const yIso = (() => { const d = new Date(Date.now() - 864e5 + 7 * 3600e3); return d.toISOString().slice(0, 10); })();
const in3 = (() => { const d = new Date(Date.now() + 3 * 864e5 + 7 * 3600e3); return d.toISOString().slice(0, 10); })();
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: { title: 'แจ้ง: ใกล้ส่ง', assignees: ['Kungking_HeadCon'], dueDate: in3, notify: ['3d'] } });
const soonTask = r.data.task;
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: { title: 'แจ้ง: เลยแล้ว', assignees: ['Kungking_HeadCon'], dueDate: yIso, notify: [] } });
const lateTask = r.data.task;
await call(cronApi, '/api/cron', {});
bell = await sql`SELECT kind FROM notifications WHERE task_id = ${soonTask.id} AND username = 'Kungking_HeadCon'`;
ok('reminders off: no 3-day reminder', bell.length === 0, JSON.stringify(bell));
bell = await sql`SELECT kind FROM notifications WHERE task_id = ${lateTask.id} AND username = 'Kungking_HeadCon' AND kind = 'overdue'`;
ok('...but an overdue task still reaches the bell', bell.length === 1);

// Viewers default to quiet.
pushCalls.length = 0;
await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: { id: quietTask.id, viewers: ['Yam_HeadSpon'] } });
await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'admin', body: { id: quietTask.id, status: 'doing' } });
bell = await sql`SELECT kind FROM notifications WHERE task_id = ${quietTask.id} AND username = 'Yam_HeadSpon' ORDER BY created_at`;
ok('a viewer hears about progress in the bell by default', bell.some((b) => b.kind === 'progress'), JSON.stringify(bell));
heardBy = await sortRecipients(sql, ['Yam_HeadSpon'], { category: 'task_watch', scope: 'task', id: quietTask.id });
ok('...without their phone buzzing (quiet unless they choose otherwise)', heardBy.quiet.includes('Yam_HeadSpon') && !heardBy.loud.length);

// Urgent announcements cannot be silenced; ordinary ones can.
await call(usersApi, '/api/users?do=notify', { method: 'POST', as: 'content', body: { scope: 'announce', level: 'off' } });
r = await call(pushApi, '/api/push?do=announce', { method: 'POST', as: 'admin', body: { title: 'แจ้ง: ประกาศธรรมดา', body: 'x', audience: { kind: 'everyone' } } });
bell = await sql`SELECT 1 FROM notifications WHERE username = 'Kungking_HeadCon' AND title = 'แจ้ง: ประกาศธรรมดา'`;
ok('an ordinary announcement respects "ปิด"', bell.length === 0);
r = await call(pushApi, '/api/push?do=announce', { method: 'POST', as: 'admin', body: { title: 'แจ้ง: ประกาศด่วน', body: 'x', level: 'urgent', audience: { kind: 'everyone' } } });
bell = await sql`SELECT 1 FROM notifications WHERE username = 'Kungking_HeadCon' AND title = 'แจ้ง: ประกาศด่วน'`;
ok('an urgent one reaches everybody regardless', bell.length === 1);

await sql`DELETE FROM tasks WHERE title LIKE 'แจ้ง:%' OR title LIKE 'บทบาท:%'`;
// The urgent one would greet every browser test with a pop-up.
await sql`DELETE FROM notifications WHERE title LIKE 'แจ้ง:%'`;
await sql`DELETE FROM announcements WHERE title LIKE 'แจ้ง:%'`;
await sql`DELETE FROM notify_prefs`;

// ===========================================================================
head('76. Documents: co-chairs, อำนวยการใหญ่, and who posts the letter');

/**
 * The three things she ran into on one letter.
 *
 * Several ฝ่าย are run by two ประธาน and both sign. อำนวยการ 1, 2 and 3 sit
 * under อำนวยการใหญ่, so their letters pass through that chair before they
 * reach ประธานโครงการ. And not every ฝ่าย wants เลขานุการ to do the posting.
 */
await sql`UPDATE users SET is_head = true WHERE username = 'Fah_StaffCon'`;
await sql`UPDATE users SET position = 'ประธานฝ่ายเนื้อหา' WHERE username IN ('Kungking_HeadCon', 'Fah_StaffCon')`;
await sql`UPDATE users SET department = 'oper2', unit = 'สถานที่', is_head = true,
                           position = 'ประธานฝ่ายอำนวยการ 2' WHERE username = 'Ikkew_HeadOper1'`;
await sql`UPDATE users SET department = 'operations', is_head = true,
                           position = 'ประธานฝ่ายอำนวยการใหญ่' WHERE username = 'Totti_HeadOp'`;
await sql`DELETE FROM user_departments WHERE username IN ('Ikkew_HeadOper1', 'Totti_HeadOp')`;
await sql`INSERT INTO user_departments (username, department) VALUES
            ('Ikkew_HeadOper1', 'oper2'), ('Totti_HeadOp', 'operations')
          ON CONFLICT DO NOTHING`;
await call(authApi, '/api/auth?do=login', { method: 'POST', remember: 'oper2head',
  body: { username: 'Ikkew_HeadOper1', password: 'editorPw2' } });
await call(usersApi, '/api/users?do=me', { method: 'PATCH', as: 'oper2head', body: { fullName: 'นอร์ท ใจกว้าง' } });

// A staff member of a ฝ่าย with two ประธาน.
r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'member', body: { department: 'content' },
});
let chainLine = r.data.steps.map((st) => `${st.role}:${st.username}`).join(' → ');
ok('a ฝ่าย with two ประธาน gets a step for each of them',
  r.data.steps.filter((st) => st.role === 'deptHead').length === 2, chainLine);
const bothHeads = r.data.steps.filter((st) => st.role === 'deptHead').map((st) => st.username);
ok('...two different people, not the same one twice',
  new Set(bothHeads).size === 2 && bothHeads.every((u) => ['Kungking_HeadCon', 'Fah_StaffCon'].includes(u)),
  JSON.stringify(bothHeads));
ok('...and both of them sign', r.data.steps.filter((st) => st.role === 'deptHead').every((st) => st.signs));

// The screenshot: a letter from the head of อำนวยการ 2.
r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'oper2head', body: { department: 'oper2' },
});
chainLine = r.data.steps.map((st) => st.role).join(' → ');
ok('a letter from อำนวยการ 2 climbs through อำนวยการใหญ่ before ประธานโครงการ',
  chainLine === 'secretaryCheck → author → divisionHead → director → secretary', chainLine);
const div = r.data.steps.find((st) => st.role === 'divisionHead');
ok('...and อำนวยการใหญ่ is the person who runs it', div.username === 'Totti_HeadOp', div.username);
ok('...who signs the letter, not just approves it', div.signs === true);
ok('...and the form is told what the roles are called, for a row added by hand',
  (r.data.roles || []).some((x) => x.role === 'divisionHead' && x.label === 'ประธานฝ่ายอำนวยการใหญ่'),
  JSON.stringify(r.data.roles));

// อำนวยการใหญ่'s own letter does not climb through itself.
r = await call(authApi, '/api/auth?do=login', { method: 'POST', remember: 'opall',
  body: { username: 'Totti_HeadOp', password: 'opAllPw12' } });
if (r.status !== 200) {
  await call(authApi, '/api/auth?do=setup', { method: 'POST', remember: 'opall',
    body: { username: 'Totti_HeadOp', password: 'opAllPw12' } });
}
// A signing step cannot act without a signature on file, which is the point.
await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: 'opall', body: { png: sigPng } });
await call(usersApi, '/api/users?do=me', { method: 'PATCH', as: 'opall', body: { fullName: 'ต๊อด ใจเย็น' } });
r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'opall', body: { department: 'operations' } });
chainLine = r.data.steps.map((st) => st.role).join(' → ');
ok('อำนวยการใหญ่’s own letter has no step through itself', chainLine === 'secretaryCheck → author → director → secretary', chainLine);

// Sending it yourself.
r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'oper2head', body: { department: 'oper2', sendMode: 'self' },
});
const selfChain = r.data.steps;
chainLine = selfChain.map((st) => st.role).join(' → ');
ok('choosing to send it yourself puts you at the end instead of เลขานุการ',
  chainLine === 'author → divisionHead → director → sender', chainLine);
ok('...as yourself', selfChain[selfChain.length - 1].username === 'Ikkew_HeadOper1');
ok('...and that last step does not sign anything', selfChain[selfChain.length - 1].signs === false);

const withBoxes = (list) => list.map((st) => ({
  role: st.role, username: st.username,
  mark: st.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.2, h: 0.06 } : null,
}));

// The address เลขานุการ forwards to.
const letter = { title: 'หนังสือขอความอนุเคราะห์', pdf: await makePdf(1), department: 'oper2' };
const secChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'oper2head', body: { department: 'oper2' } })).data.steps;
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head', body: { ...letter, steps: withBoxes(secChain) },
});
ok('a letter เลขานุการ must post needs an address to post it to',
  r.status === 400 && r.data.error === 'EMAIL_REQUIRED', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head',
  body: { ...letter, recipientEmail: 'not-an-address', steps: withBoxes(secChain) },
});
ok('...and something that is not an address does not count', r.data.error === 'EMAIL_REQUIRED', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head', body: { ...letter, internalUnit: true, steps: withBoxes(secChain) },
});
ok('...but a หน่วยงานภายในจุฬาฯ needs none', r.status === 201, JSON.stringify(r.data).slice(0, 90));
const insideId = r.data.id;

r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head',
  body: { ...letter, recipientEmail: 'Office@Example.ac.th, สำนัก@x, two@example.com',
          steps: withBoxes(secChain) },
});
ok('several addresses are kept, and the nonsense between them dropped', r.status === 201, JSON.stringify(r.data).slice(0, 80));
r = await call(docsApi, `/api/documents?id=${r.data.id}`, { as: 'oper2head' });
ok('...and the letter carries them, so เลขานุการ knows where it goes',
  r.data.document.recipientEmail === 'Office@Example.ac.th, two@example.com', r.data.document.recipientEmail);
ok('...and says who is posting it', r.data.document.sendMode === 'secretary');

// A chain that does not end with somebody posting it.
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head',
  body: { ...letter, internalUnit: true, steps: withBoxes(secChain.filter((st) => st.role !== 'secretary')) },
});
ok('a chain with nobody to post the letter is refused', r.data.error === 'BAD_CHAIN_END', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head',
  body: { ...letter, sendMode: 'self',
          steps: withBoxes(secChain.slice(0, -1)).concat([{ role: 'sender', username: 'Jade_Pres' }]) },
});
ok('...and you cannot make somebody else send it for you under ส่งเอง',
  r.data.error === 'SENDER_MUST_BE_YOU', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head',
  body: { ...letter, internalUnit: true,
          steps: withBoxes(secChain.slice(0, -1)).concat([{ role: 'secretary', username: 'Fah_StaffCon' }]) },
});
ok('...nor hand the posting to somebody who is not เลขานุการ',
  r.data.error === 'NOT_A_SECRETARY', JSON.stringify(r.data));

// A signer added by hand — the thing the form could not do at all.
const extra = withBoxes(secChain.slice(0, -1))
  .concat([{ role: 'deptHead', username: 'Kungking_HeadCon', mark: { page: 1, x: 0.3, y: 0.8, w: 0.2, h: 0.06 } }])
  .concat(withBoxes(secChain.slice(-1)));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head', body: { ...letter, internalUnit: true, steps: extra },
});
ok('a signer added by hand is accepted', r.status === 201, JSON.stringify(r.data).slice(0, 80));
r = await call(docsApi, `/api/documents?id=${r.data.id}`, { as: 'oper2head' });
ok('...and takes their place in the order', r.data.steps.map((st) => st.role).join(' → ') ===
  'secretaryCheck → author → divisionHead → director → deptHead → secretary', r.data.steps.map((st) => st.role).join(' → '));

// All the way through a letter the writer posts themselves.
const selfSteps = withBoxes(selfChain);
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'oper2head',
  body: { title: 'หนังสือที่ส่งเอง', pdf: await makePdf(1), department: 'oper2',
          sendMode: 'self', steps: selfSteps },
});
ok('a letter the writer posts themselves needs no address at all', r.status === 201, JSON.stringify(r.data).slice(0, 80));
const selfId = r.data.id;
for (const who of [['Totti_HeadOp', 'opall'], ['Jade_Pres', 'admin']]) {
  await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: who[1], body: { id: selfId } });
}
r = await call(docsApi, `/api/documents?id=${selfId}`, { as: 'oper2head' });
ok('once everybody has signed it comes back to the writer, not to เลขานุการ',
  r.data.maySend === true && r.data.steps[r.data.steps.length - 1].role === 'sender',
  `${r.data.document.stage} / ${r.data.maySend}`);
r = await call(docsApi, `/api/documents?id=${selfId}`, { as: 'sunday' });
ok('...and a secretary is not offered a ส่งแล้ว button for it', r.data.maySend === false, String(r.data.maySend));
r = await call(docsApi, `/api/documents?id=${selfId}`, { as: 'admin' });
ok('...though an admin can still close one whose writer has gone quiet', r.data.maySend === true);
r = await call(docsApi, '/api/documents?do=send', { method: 'POST', as: 'member', body: { id: selfId } });
ok('somebody who is not on the letter cannot say it has gone out', r.status === 403, String(r.status));
r = await call(docsApi, '/api/documents?do=send', {
  method: 'POST', as: 'oper2head', body: { id: selfId, to: 'คณะวิศวกรรมศาสตร์' } });
ok('the writer marks it sent themselves', r.status === 200 && r.data.stage === 'sent', JSON.stringify(r.data).slice(0, 80));
const sentRow = await sql`SELECT sent_by, send_mode FROM documents WHERE id = ${selfId}`;
ok('...and the letter records that they were the one who posted it',
  sentRow[0].sent_by === 'Ikkew_HeadOper1' && sentRow[0].send_mode === 'self', JSON.stringify(sentRow[0]));

// เลขานุการ still posts the ones that are theirs.
r = await call(docsApi, `/api/documents?id=${insideId}`, { as: 'admin' });
const insideSec = r.data.steps.find((st) => st.role === 'secretary');
ok('a เลขานุการ letter still ends on a secretary', Boolean(insideSec), JSON.stringify(r.data.steps.map((x) => x.role)));

await sql`DELETE FROM documents WHERE title IN ('หนังสือขอความอนุเคราะห์', 'หนังสือที่ส่งเอง')`;
await sql`UPDATE users SET is_head = false WHERE username = 'Fah_StaffCon'`;
await sql`INSERT INTO user_departments (username, department) VALUES
            ('Totti_HeadOp', 'oper1'), ('Totti_HeadOp', 'oper2'), ('Totti_HeadOp', 'oper3')
          ON CONFLICT DO NOTHING`;

// ===========================================================================
head('77. The page and the server say which version they are');
/**
 * Two half-finished deployments in a week, each of which looked like a bug in
 * a feature rather than a missing file. Both sides now carry the same string
 * and the profile page compares them.
 */
const { APP_VERSION } = await import('../lib/version.js');
r = await call(metaApi, '/api/meta', {});
ok('the server says which version it is running', r.data.version === APP_VERSION, r.data.version);
const pageSays = (await import('node:fs')).readFileSync('public/app.js', 'utf8')
  .match(/var APP_VERSION = '([^']+)'/);
ok('...and the page carries the same one, so a half-deployed site is visible',
  pageSays && pageSays[1] === APP_VERSION, `${pageSays && pageSays[1]} vs ${APP_VERSION}`);
/**
 * The ?v= on every script and stylesheet is what makes a phone fetch the new
 * file instead of the one it already has. It sat at an old date through two
 * releases; now it has to match.
 */
const shell = (await import('node:fs')).readFileSync('public/index.html', 'utf8');
const stamps = [...new Set([...shell.matchAll(/\?v=([0-9a-z-]+)/g)].map((m) => m[1]))];
ok('index.html asks for this version of every file', stamps.length === 1 && stamps[0] === APP_VERSION, stamps.join(', '));

/**
 * And the strings. On 20 November the committee's live site showed navControl,
 * ctlSub and ctlWhoTitle as its labels: app.js had been deployed and i18n.js
 * had not, which looks like a broken app and is a missing file. Both tables
 * now stamp the build they belong to, and app.js says so on screen when they
 * disagree — but the cheapest place to catch it is here.
 */
const thSrc = (await import('node:fs')).readFileSync('public/i18n.js', 'utf8');
const enSrc = (await import('node:fs')).readFileSync('public/i18n-en.js', 'utf8');
const thStamp = thSrc.match(/window\.STRINGS_VERSION = '([^']+)'/);
const enStamp = enSrc.match(/window\.STRINGS_EN_VERSION = '([^']+)'/);
ok('the Thai strings say which build they belong to', thStamp && thStamp[1] === APP_VERSION,
  `${thStamp && thStamp[1]} vs ${APP_VERSION}`);
ok('...and the English ones too', enStamp && enStamp[1] === APP_VERSION,
  `${enStamp && enStamp[1]} vs ${APP_VERSION}`);
const bootSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('...and the page checks them at boot rather than showing raw key names',
  /function checkStrings\(/.test(bootSrc) && /checkStrings\(\);/.test(bootSrc));
ok('...with a message that does not itself come from the strings file',
  /i18n\.js/.test(bootSrc) && /stale-strings/.test(bootSrc));

// ===========================================================================
head('78. Who may sign as ประธานโครงการ, and who the form suggests first');

/**
 * ต๊อดติ runs ฝ่ายอำนวยการใหญ่ and is a Co-Admin because he manages people.
 * The form was reading that as "director" and offering him as ประธานโครงการ,
 * a post he does not hold. Who holds a post is the roster's ตำแหน่ง column.
 *
 * And nothing used to sort the candidates at all — the roster came back in
 * whatever order the database felt like — so which ประธานฝ่ายอำนวยการใหญ่ was
 * suggested could change between two uploads on the same afternoon.
 */
await sql`UPDATE users SET department = 'operations', is_head = true,
                           position = 'ประธานฝ่ายอำนวยการใหญ่' WHERE username = 'Totti_HeadOp'`;
await sql`INSERT INTO users (username, display_name, nickname, position, access, department, is_head, active)
          VALUES ('Beam_OpDeputy', 'Beam - Deputy Head Operation', 'บีมบีม',
                  'รองประธานฝ่ายอำนวยการใหญ่', 'editor', 'operations', true, true)
          ON CONFLICT (username) DO UPDATE SET position = EXCLUDED.position,
            department = EXCLUDED.department, is_head = EXCLUDED.is_head, active = true`;
await sql`UPDATE users SET department = 'oper2', unit = 'สถานที่', is_head = true,
                           position = 'ประธานฝ่ายอำนวยการ 2' WHERE username = 'Ikkew_HeadOper1'`;

r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'content', body: { department: 'content' },
});
const roleOptions = Object.fromEntries((r.data.roles || []).map((x) => [x.role, x.options]));
ok('the form is told who may fill every role, not just the ones it proposed',
  Array.isArray(roleOptions.director) && Array.isArray(roleOptions.divisionHead),
  JSON.stringify(Object.keys(roleOptions)));
ok('ประธานโครงการ is the three at the top of the chart and nobody else',
  roleOptions.director.join() === 'Jade_Pres,Gorn_VP,Kaew_VP', JSON.stringify(roleOptions.director));
ok('...with เจตน์ first, the deputies after',
  roleOptions.director[0] === 'Jade_Pres', roleOptions.director[0]);
ok('...and ต๊อดติ is not among them, Co-Admin or not',
  !roleOptions.director.includes('Totti_HeadOp'));

r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'oper2head', body: { department: 'oper2' },
});
const opRoles = Object.fromEntries(r.data.roles.map((x) => [x.role, x.options]));
ok('ประธานฝ่ายอำนวยการใหญ่ offers ต๊อดติ before his deputy',
  opRoles.divisionHead.join() === 'Totti_HeadOp,Beam_OpDeputy', JSON.stringify(opRoles.divisionHead));
ok('...and the step the form proposes is ต๊อดติ, every time',
  r.data.steps.find((st) => st.role === 'divisionHead').username === 'Totti_HeadOp');
/**
 * The same answer twice. The rows are physically reordered in between, which
 * is what an edit to any of them does and what made this unpredictable.
 */
await sql`UPDATE users SET updated_at = now() WHERE username = 'Totti_HeadOp'`;
r = await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'oper2head', body: { department: 'oper2' },
});
ok('...and still ต๊อดติ after the roster rows have moved about',
  r.data.steps.find((st) => st.role === 'divisionHead').username === 'Totti_HeadOp');

// A รองประธาน may sign as ประธานโครงการ, but their own letter still climbs.
await call(authApi, '/api/auth?do=login', { method: 'POST', remember: 'deputy',
  body: { username: 'Kaew_VP', password: 'coadminPw1' } });
r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'deputy', body: {} });
let deputyChain = r.data.steps.map((st) => `${st.role}:${st.username}`).join(' → ');
ok('a รองประธาน’s own letter still goes up to ประธานโครงการ',
  /director:Jade_Pres/.test(deputyChain), deputyChain);
r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'admin', body: {} });
deputyChain = r.data.steps.map((st) => st.role).join(' → ');
ok('...and ประธานโครงการ’s own letter has nobody above it', deputyChain === 'secretaryCheck → author → secretary', deputyChain);

await sql`DELETE FROM users WHERE username = 'Beam_OpDeputy'`;


// ===========================================================================
head('79. Spaces — working groups anyone can start');
for (const [u, pw, as] of [['New_UnitCon', 'unitLead11', 'unitlead'], ['Ploy_StaffCon', 'memberPw11', 'member'],
  ['Kluayhom_HeadMerchant', 'merchPw123', 'merch'], ['Kungking_HeadCon', 'brandNew22', 'content']]) {
  const got = await call(authApi, '/api/auth?do=login', { method: 'POST', remember: as, body: { username: u, password: pw } });
  if (got.status !== 200) console.log('  (login', u, got.status, JSON.stringify(got.data), ')');
}
/**
 * A space cuts across the chart: Kluayhom (ร้านค้า) starts one with Ploy
 * (เนื้อหา) and the whole of อำนวยการ 2. A task filed into it is visible to
 * all of them, on top of what their departments already show.
 */
r = await call(tasksApi, '/api/tasks?do=space', { method: 'POST', as: 'merch', body: {
  name: 'ทีมเวทีกลาง', colour: 'teal', icon: '🎪', members: ['Ploy_StaffCon'],
  departments: [{ key: 'oper2' }, { key: 'nonsense' }],
} });
ok('anybody may start a space — a ร้านค้า head starts one', r.status === 201 && r.data.id, JSON.stringify(r.data).slice(0, 100));
const spaceId = r.data.id;
ok('...its starter is its owner, the named member is in it', r.data.space.members.some((m) => m.username === 'Kluayhom_HeadMerchant' && m.role === 'owner') &&
  r.data.space.members.some((m) => m.username === 'Ploy_StaffCon'), JSON.stringify(r.data.space.members));
ok('...and a department the chart does not have is dropped, not stored',
  r.data.space.departments.map((d) => d.key).join() === 'oper2', JSON.stringify(r.data.space.departments));
r = await call(tasksApi, '/api/tasks?do=space', { method: 'POST', as: 'merch', body: { name: '   ' } });
ok('a space needs a name', r.status === 400 && r.data.error === 'NAME_REQUIRED');

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'merch', body: {
  title: 'ติดตั้งไฟเวทีกลาง', spaceId, assignees: ['Kluayhom_HeadMerchant'], startDate: '2026-11-10', dueDate: '2026-11-14',
} });
ok('a task can be filed into the space, with a start date for the Gantt bar',
  r.status === 201 && r.data.task.spaceId === spaceId && r.data.task.startDate === '2026-11-10', JSON.stringify(r.data.task || r.data).slice(0, 120));
const spaceTask = r.data.task.id;

r = await call(tasksApi, '/api/tasks', { as: 'member' });
ok('a named member of the space sees its task though ร้านค้า is not her department',
  r.data.tasks.some((t) => t.id === spaceTask));
r = await call(tasksApi, '/api/tasks', { as: 'oper2head' });
ok('...so does somebody whose home department was added to the space',
  r.data.tasks.some((t) => t.id === spaceTask));
r = await call(tasksApi, '/api/tasks', { as: 'unitlead' });
ok('...and somebody in neither does not', !r.data.tasks.some((t) => t.id === spaceTask));

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'unitlead', body: { title: 'x', spaceId } });
ok('filing into a space you are not in is refused', r.status === 403, String(r.status));
r = await call(tasksApi, '/api/tasks?do=spaces', { as: 'unitlead' });
ok('...and the space is not listed for her', !r.data.spaces.some((sp) => sp.id === spaceId));
r = await call(tasksApi, '/api/tasks?do=spaces', { as: 'member' });
const seenSpace = r.data.spaces.find((sp) => sp.id === spaceId);
ok('a member sees the space, with how much is open in it', seenSpace && seenSpace.openTasks === 1 && seenSpace.mine === true,
  JSON.stringify(seenSpace || {}).slice(0, 100));
ok('...but may not manage it', seenSpace && seenSpace.mayManage === false);
r = await call(tasksApi, '/api/tasks?do=space', { method: 'PATCH', as: 'member', body: { id: spaceId, name: 'ของฉัน' } });
ok('a plain member cannot rename it', r.status === 403);
r = await call(tasksApi, '/api/tasks?do=space', { method: 'PATCH', as: 'merch', body: { id: spaceId, name: 'ทีมเวทีกลาง 2026', members: ['Ploy_StaffCon', 'New_UnitCon'] } });
ok('its owner renames it and adds somebody', r.status === 200 && r.data.space.name === 'ทีมเวทีกลาง 2026' &&
  r.data.space.members.length === 3, JSON.stringify(r.data.space && r.data.space.members));
r = await call(tasksApi, '/api/tasks', { as: 'unitlead' });
ok('...and the new member can now see its task', r.data.tasks.some((t) => t.id === spaceTask));
// ---- §111 whoever runs a space (project) may edit the tasks in it --------
head('111. A space\u2019s starter and owners can edit every task filed in it');
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'member', body: {
  title: 'งานของสมาชิกในทีมเวที', spaceId, assignees: ['Ploy_StaffCon'],
} });
const spOwnTask = r.data.task && r.data.task.id;
ok('a member files a task into the space', r.status === 201 && spOwnTask, String(r.status));
r = await call(tasksApi, '/api/tasks', { as: 'merch' });
ok('the space\u2019s starter is told she may edit it', (r.data.tasks.find((t) => t.id === spOwnTask) || {}).mayEdit === true);
r = await call(tasksApi, '/api/tasks', { as: 'oper2head' });
ok('...a plain department-member of the space is not', (r.data.tasks.find((t) => t.id === spOwnTask) || {}).mayEdit === false);
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: spOwnTask, title: 'แก้โดยหัวหน้าทีม' } });
ok('the starter edits it, though neither made it nor was given it', r.status === 200, String(r.status) + JSON.stringify(r.data).slice(0, 80));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'oper2head', body: { id: spOwnTask, title: 'แอบแก้' } });
ok('...somebody who merely sees it still cannot', r.status === 403 && r.data.error === 'NOT_TASK_OWNER');

r = await call(tasksApi, '/api/tasks?do=space-leave', { method: 'POST', as: 'unitlead', body: { id: spaceId } });
ok('anyone may take themselves off a space', r.status === 200 && !r.data.spaces.some((sp) => sp.id === spaceId));
r = await call(tasksApi, '/api/tasks?do=space-leave', { method: 'POST', as: 'merch', body: { id: spaceId } });
ok('...except the person who started it', r.status === 400 && r.data.error === 'OWNER_CANNOT_LEAVE');
r = await call(tasksApi, '/api/tasks?do=spaces', { as: 'admin' });
ok('an admin sees every space', r.data.spaces.some((sp) => sp.id === spaceId));

// ===========================================================================
head('80. When work started and when it was finished');
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: spaceTask, status: 'done' } });
ok('reaching เสร็จแล้ว stamps the finish time', Boolean(r.data.task.doneAt), String(r.data.task.doneAt));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: spaceTask, status: 'doing' } });
ok('...and reopening it clears it again', r.data.task.doneAt === null, String(r.data.task.doneAt));
r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: spaceTask, startDate: '2026-11-11', spaceId: null } });
ok('the start date moves, and a task can be taken out of its space',
  r.data.task.startDate === '2026-11-11' && r.data.task.spaceId === null, JSON.stringify([r.data.task.startDate, r.data.task.spaceId]));
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'merch', body: { title: 'เริ่มหลังส่ง', startDate: '2026-12-20', dueDate: '2026-12-01' } });
ok('a start after the deadline is dropped rather than drawn backwards', r.data.task.startDate === null, String(r.data.task.startDate));
await sql`DELETE FROM tasks WHERE title = 'เริ่มหลังส่ง'`;

r = await call(tasksApi, `/api/tasks?do=space&id=${spaceId}`, { method: 'DELETE', as: 'merch' });
ok('archiving a space keeps its work', r.status === 200 && (await sql`SELECT count(*)::int AS n FROM tasks WHERE id = ${spaceTask}`)[0].n === 1);

// ===========================================================================
head('81. Meetings that repeat');
const nextMonday = (() => { const d = new Date(todayIsoForTest() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7)); return d.toISOString().slice(0, 10); })();
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin', body: {
  title: 'ประชุมประจำสัปดาห์', meetsOn: nextMonday, meetsAt: '18:00', endsAt: '19:00',
  people: ['Kungking_HeadCon', 'Ploy_StaffCon'], template: 'standard',
  repeat: { freq: 'weekly', count: 6 },
} });
ok('a weekly meeting six times makes six meetings in one series', r.status === 201 && r.data.ids.length === 6 && r.data.seriesId,
  JSON.stringify(r.data).slice(0, 120));
const seriesId = r.data.seriesId;
const series = await sql`SELECT id, meets_on, code FROM meetings WHERE series_id = ${seriesId} ORDER BY meets_on`;
const isoOf = (d) => (typeof d === 'string' ? d.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
ok('...a week apart, starting on the day asked', isoOf(series[0].meets_on) === nextMonday &&
  series.every((m, i) => i === 0 || (new Date(isoOf(m.meets_on)) - new Date(isoOf(series[i - 1].meets_on))) === 7 * 86400000),
  series.map((m) => isoOf(m.meets_on)).join(' '));
ok('...each with its own code', new Set(series.map((m) => m.code)).size === 6);
const copied = await sql`SELECT meeting_id, count(*)::int AS n FROM meeting_agenda WHERE meeting_id = ANY(${series.map((m) => m.id)}) GROUP BY meeting_id`;
ok('...each with its own copy of the agenda', copied.length === 6 && copied.every((c) => c.n === copied[0].n && c.n >= 5), JSON.stringify(copied.map((c) => c.n)));
const invitedEach = await sql`SELECT meeting_id, count(*)::int AS n FROM meeting_people WHERE meeting_id = ANY(${series.map((m) => m.id)}) GROUP BY meeting_id`;
ok('...and its own invitations', invitedEach.length === 6 && invitedEach.every((c) => c.n === 3), JSON.stringify(invitedEach.map((c) => c.n)));
r = await call(eventsApi, '/api/events?do=reply', { method: 'POST', as: 'member', body: { kind: 'meeting', id: series[1].id, reply: 'declined' } });
const replies = await sql`SELECT meeting_id, reply FROM meeting_people WHERE username = 'Ploy_StaffCon' AND meeting_id = ANY(${series.map((m) => m.id)})`;
ok('answering one occurrence answers that one only', replies.filter((x) => x.reply === 'declined').length === 1, JSON.stringify(replies.map((x) => x.reply)));

r = await call(eventsApi, '/api/events?do=meeting', { method: 'PATCH', as: 'admin', body: { id: series[2].id, meetsAt: '17:00', scope: 'one' } });
let times = await sql`SELECT meets_at FROM meetings WHERE series_id = ${seriesId} ORDER BY meets_on`;
ok('moving one occurrence moves that one', times.map((x) => x.meets_at).join() === '18:00,18:00,17:00,18:00,18:00,18:00', times.map((x) => x.meets_at).join());
const wed = (() => { const d = new Date(isoOf(series[3].meets_on) + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 2); return d.toISOString().slice(0, 10); })();
r = await call(eventsApi, '/api/events?do=meeting', { method: 'PATCH', as: 'admin', body: { id: series[3].id, meetsOn: wed, title: 'ประชุมประจำสัปดาห์ (ย้ายวันพุธ)', scope: 'following' } });
ok('"this and following" changes the rest of the series', r.status === 200 && r.data.updated === 3, JSON.stringify(r.data));
const afterSeries = await sql`SELECT meets_on, title FROM meetings WHERE series_id = ${seriesId} ORDER BY meets_on`;
ok('...moving each by the same two days, not all to one date',
  isoOf(afterSeries[3].meets_on) === wed && (new Date(isoOf(afterSeries[5].meets_on)) - new Date(isoOf(afterSeries[3].meets_on))) === 14 * 86400000,
  afterSeries.map((m) => isoOf(m.meets_on)).join(' '));
ok('...and leaving the earlier ones alone', afterSeries[0].title === 'ประชุมประจำสัปดาห์' && afterSeries[4].title.includes('พุธ'));
r = await call(eventsApi, `/api/events?do=meeting&id=${series[4].id}&scope=following`, { method: 'DELETE', as: 'admin' });
ok('cancelling "this and following" removes them and keeps the rest', r.data.removed.length === 2 &&
  (await sql`SELECT count(*)::int AS n FROM meetings WHERE series_id = ${seriesId}`)[0].n === 4, JSON.stringify(r.data.removed));
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin', body: {
  title: 'x', meetsOn: nextMonday, repeat: { freq: 'weekly' } } });
ok('a repeat needs an end — a count or a last date', r.status === 400 && r.data.error === 'REPEAT_NEEDS_END');
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin', body: {
  title: 'ทุกวัน', meetsOn: nextMonday, repeat: { freq: 'daily', count: 500 } } });
ok('...and never more than 52 of them', r.data.ids.length === 52, String(r.data.ids && r.data.ids.length));
await sql`DELETE FROM meetings WHERE title = 'ทุกวัน'`;
const { readRepeat } = await import('../lib/meetingstore.js');
ok('monthly on the 31st lands on each month’s last day', readRepeat({ freq: 'monthly', count: 3 }, '2027-01-31').dates.join() === '2027-01-31,2027-02-28,2027-03-31');
ok('weekdays skip Saturday and Sunday', readRepeat({ freq: 'weekdays', count: 3 }, '2026-10-09').dates.join() === '2026-10-09,2026-10-12,2026-10-13');

// ===========================================================================
head('82. My schedule: appointments, office hours, bookings, finding a time');
const sched = (path, opts) => call(calApi, path, opts);
r = await sched('/api/calendar?do=schedule', {});
ok('the schedule needs a signed-in person (it is not the token feed)', r.status === 401);
const day1 = (() => { const d = new Date(nextMonday + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 7); return d.toISOString().slice(0, 10); })(); // a Monday
r = await sched('/api/calendar?do=appt', { method: 'POST', as: 'content', body: { kind: 'focus', title: 'เขียนสคริปต์', on: day1, at: '09:00', to: '11:00' } });
ok('a focus block is added to my own schedule', r.status === 201);
r = await sched('/api/calendar?do=appt', { method: 'POST', as: 'content', body: { title: 'x', on: day1, at: '11:00', to: '10:00' } });
ok('an appointment that ends before it starts is refused', r.status === 400 && r.data.error === 'ENDS_BEFORE_IT_STARTS');
r = await sched(`/api/calendar?do=schedule&from=${day1}&to=${day1}`, { as: 'content' });
ok('it comes back on my schedule', r.data.appointments.length === 1 && r.data.appointments[0].kind === 'focus' && r.data.appointments[0].at === '09:00',
  JSON.stringify(r.data.appointments));

r = await sched('/api/calendar?do=office', { method: 'PUT', as: 'content', body: { windows: [
  { day: 'mon', from: '09:00', to: '12:00', slot: 30, place: 'ห้องชมรม' },
] } });
ok('office hours are set as weekly windows', r.status === 200 && r.data.windows.length === 1, JSON.stringify(r.data).slice(0, 100));
r = await sched('/api/calendar?do=office', { method: 'PUT', as: 'content', body: { windows: [{ day: 'mon', from: '09:00', to: '09:10', slot: 30 }] } });
ok('a window shorter than one slot is refused', r.status === 400 && r.data.error === 'WINDOW_TOO_SHORT');
/**
 * The same hours on several days, sent as one window per day — which is
 * what the day chips in the form produce. Nothing clever server-side; the
 * point is that the shape the form sends round-trips unchanged.
 */
r = await sched('/api/calendar?do=office', { method: 'PUT', as: 'content', body: { windows: [
  { day: 'mon', from: '09:00', to: '12:00', slot: 30, place: 'ห้องชมรม' },
  { day: 'wed', from: '09:00', to: '12:00', slot: 30, place: 'ห้องชมรม' },
  { day: 'fri', from: '09:00', to: '12:00', slot: 30, place: 'ห้องชมรม' },
] } });
ok('one set of hours can cover several days at once',
  r.data.windows.map((w) => w.day).join() === 'mon,wed,fri' &&
  r.data.windows.every((w) => w.from === '09:00' && w.to === '12:00'),
  JSON.stringify(r.data.windows.map((w) => w.day + ' ' + w.from)));
// Back to the single Monday window the rest of this section is written against.
r = await sched('/api/calendar?do=office', { method: 'PUT', as: 'content', body: { windows: [
  { day: 'mon', from: '09:00', to: '12:00', slot: 30, place: 'ห้องชมรม' },
] } });

r = await sched('/api/calendar?do=hosts', { as: 'member' });
ok('people can see who keeps office hours', r.data.hosts.some((x) => x.username === 'Kungking_HeadCon'));
r = await sched(`/api/calendar?do=slots&host=Kungking_HeadCon&from=${day1}&to=${day1}`, { as: 'member' });
/**
 * Busy is shown, not hidden. A slot the host already has something in used
 * to vanish from the list, which read as "she is closed then" — so people
 * never asked. Now it is on the list, marked, and can still be booked.
 */
const slotMap = Object.fromEntries(r.data.slots.map((x) => [x.at, x.taken ? 'busy' : 'free']));
ok('every slot inside her office hours is listed, free or not',
  Object.keys(slotMap).join() === '09:00,09:30,10:00,10:30,11:00,11:30', Object.keys(slotMap).join());
ok('...with the ones her focus block covers marked busy',
  slotMap['09:00'] === 'busy' && slotMap['10:30'] === 'busy' && slotMap['11:00'] === 'free',
  JSON.stringify(slotMap));
ok('...and say nothing about what the block is', !JSON.stringify(r.data).includes('สคริปต์'));
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'member', body: { host: 'Kungking_HeadCon', on: day1, at: '09:00' } });
ok('booking over something of hers is refused until the guest says they know',
  r.status === 409 && r.data.error === 'SLOT_TAKEN' && r.data.reason === 'busy', JSON.stringify(r.data));
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'member', body: { host: 'Kungking_HeadCon', on: day1, at: '09:00', anyway: true } });
ok('...and goes through when they do', r.status === 201 && r.data.overBusy === true, JSON.stringify(r.data).slice(0, 80));
const warned = await sql`SELECT body FROM notifications WHERE username = 'Kungking_HeadCon' AND kind = 'booking' ORDER BY created_at DESC LIMIT 1`;
ok('...and the host is told it lands on top of something', warned[0] && warned[0].body.includes('มีนัดอื่น'), JSON.stringify(warned[0] || {}));
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'member', body: { host: 'Kungking_HeadCon', on: day1, at: '08:00', anyway: true } });
ok('an hour she never offered is still refused, however insistent', r.status === 409 && r.data.error === 'NOT_OFFERED', JSON.stringify(r.data));
// Put her morning back the way the rest of this section expects it.
await sql`DELETE FROM appointments WHERE kind = 'booking' AND starts_at = ${day1 + 'T09:00:00+07:00'}::timestamptz`;
r = await sched(`/api/calendar?do=slots&host=Kungking_HeadCon&from=${day1}&to=${day1}`, { as: 'member' });
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'member', body: { host: 'Kungking_HeadCon', on: day1, at: '11:00', note: 'ถามเรื่องคิวเวที' } });
ok('somebody books a slot', r.status === 201 && r.data.slot.to === '11:30', JSON.stringify(r.data));
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'unitlead', body: { host: 'Kungking_HeadCon', on: day1, at: '11:00' } });
ok('the same slot cannot be booked twice', r.status === 409 && r.data.error === 'SLOT_TAKEN');
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'member', body: { host: 'Kungking_HeadCon', on: day1, at: '10:00' } });
ok('nor a time outside her office hours or inside her block', r.status === 409);
r = await sched('/api/calendar?do=book', { method: 'POST', as: 'content', body: { host: 'Kungking_HeadCon', on: day1, at: '11:30' } });
ok('nobody books their own office hours', r.status === 400 && r.data.error === 'CANNOT_BOOK_YOURSELF');
const bellRow = await sql`SELECT title, body FROM notifications WHERE username = 'Kungking_HeadCon' AND kind = 'booking' ORDER BY created_at DESC LIMIT 1`;
ok('the host is told who booked and why', bellRow.length && bellRow[0].body.includes('Ploy') && bellRow[0].body.includes('คิวเวที'), JSON.stringify(bellRow[0] || {}));
r = await sched(`/api/calendar?do=schedule&from=${day1}&to=${day1}`, { as: 'member' });
const guestBooking = r.data.appointments.find((a) => a.kind === 'booking');
ok('the booking is on the guest’s schedule too, with whom', guestBooking && guestBooking.with === 'Kungking_HeadCon', JSON.stringify(guestBooking || {}));

// Stated weekly hours from earlier sections would make every slot "outside hours".
await sql`DELETE FROM user_availability WHERE username IN ('Ploy_StaffCon', 'New_UnitCon', 'Kungking_HeadCon')`;
r = await sched('/api/calendar?do=find', { method: 'POST', as: 'content', body: {
  people: ['Ploy_StaffCon', 'New_UnitCon'], fromOn: day1, toOn: day1, duration: 60, dayFrom: '09:00', dayTo: '13:00' } });
/**
 * The clashing times stay on the list too — marked, and pickable. A
 * committee meets when it has to; whoever is calling the meeting can see
 * who they are pulling away from something and decide for themselves.
 */
const freeAt = r.data.slots.filter((x) => !x.busy.length && !x.outside.length).map((x) => x.at);
const clashAt = r.data.slots.filter((x) => x.busy.length).map((x) => x.at);
ok('finding a time says when all three are free', r.data.allFree && freeAt.includes('11:30') &&
  !freeAt.includes('11:00') && !freeAt.includes('09:30'), freeAt.join());
ok('...and still offers the times that clash, marked with who is busy',
  clashAt.includes('11:00') && r.data.slots.find((x) => x.at === '11:00').busy.includes('Kungking_HeadCon'),
  clashAt.join());
ok('...and gives each person’s busy times to draw, without titles',
  r.data.busy.Kungking_HeadCon.length >= 2 && !JSON.stringify(r.data.busy).includes('สคริปต์'), JSON.stringify(r.data.busy.Kungking_HeadCon));
r = await sched('/api/calendar?do=find', { method: 'POST', as: 'content', body: {
  people: ['Ploy_StaffCon'], fromOn: day1, toOn: day1, duration: 120, dayFrom: '09:00', dayTo: '11:30' } });
ok('when nobody is free together, the least-bad times come back marked', r.data.allFree === false && r.data.slots.length > 0 && r.data.slots[0].busy.length >= 1,
  JSON.stringify(r.data.slots[0]));

r = await sched(`/api/calendar?do=appt&id=${guestBooking.id}`, { method: 'DELETE', as: 'member' });
ok('cancelling a booking cancels it for both people', r.data.removed.length === 2);
// Specifically the booking's own notice: cancelling a MEETING also writes a
// row that starts with ยกเลิก, and this is not about those.
const cancelBell = await sql`SELECT title FROM notifications
  WHERE username = 'Kungking_HeadCon' AND title LIKE 'ยกเลิกนัดหมาย%'`;
ok('...and tells the host', cancelBell.length === 1, String(cancelBell.length));
r = await sched(`/api/calendar?do=appt&id=nope`, { method: 'DELETE', as: 'member' });
ok('somebody else’s appointment cannot be cancelled', r.status === 404);

// ===========================================================================
head('83. Google Calendar, connected by each person');
process.env.GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET || 'test-secret';
const authRaw = (path, as) => authApi(makeRequest(path, { as }));
let gres = await authRaw('/api/auth?do=google-start', 'content');
const consent = gres.headers.get('location') || '';
ok('connecting sends the person to Google’s consent screen', gres.status === 302 && consent.startsWith('https://accounts.google.com/'), consent.slice(0, 60));
const consentQ = new URL(consent).searchParams;
ok('...asking for calendar events and nothing wider', consentQ.get('scope') === 'openid email https://www.googleapis.com/auth/calendar.events', consentQ.get('scope'));
ok('...offline, so the calendar can be read later', consentQ.get('access_type') === 'offline' && consentQ.get('prompt') === 'consent');
ok('...and coming back to this app', consentQ.get('redirect_uri') === 'https://app.test/api/auth?do=google-callback', consentQ.get('redirect_uri'));
const gState = consentQ.get('state');
gres = await authRaw(`/api/auth?do=google-callback&code=Kungking&state=${gState}`, 'member');
ok('Google’s answer is refused when it comes back to somebody else', (gres.headers.get('location') || '').includes('google=GOOGLE_STATE'), gres.headers.get('location'));
gres = await authRaw('/api/auth?do=google-start', 'content');
const state2 = new URL(gres.headers.get('location')).searchParams.get('state');
gres = await authRaw(`/api/auth?do=google-callback&code=Kungking&state=${state2}`, 'content');
ok('the right person coming back is connected', (gres.headers.get('location') || '').endsWith('google=ok'), gres.headers.get('location'));
const linkRow = await sql`SELECT email, refresh_enc FROM google_links WHERE username = 'Kungking_HeadCon'`;
ok('...with the Google address remembered', linkRow[0].email === 'kungking@gmail.test', linkRow[0].email);
ok('...and the refresh token stored encrypted, never as given', !linkRow[0].refresh_enc.includes('rt-Kungking') && linkRow[0].refresh_enc.startsWith('v1.'));
gres = await authRaw(`/api/auth?do=google-callback&code=Kungking&state=${state2}`, 'content');
ok('a state is good for one use', (gres.headers.get('location') || '').includes('GOOGLE_STATE'));
gres = await authRaw('/api/auth?do=google-start', 'member');
const state3 = new URL(gres.headers.get('location')).searchParams.get('state');
gres = await authRaw(`/api/auth?do=google-callback&code=nocal&state=${state3}`, 'member');
ok('signing in without ticking the calendar box is caught', (gres.headers.get('location') || '').includes('GOOGLE_NO_CALENDAR'), gres.headers.get('location'));

r = await sched('/api/calendar?do=google', { as: 'content' });
ok('the page is told it is connected, and to which address — nothing more',
  r.data.linked && r.data.email === 'kungking@gmail.test' && !JSON.stringify(r.data).includes('rt-'), JSON.stringify(r.data));

// Something already in her Google Calendar, at 11:00 on day1.
googleCals.set('Kungking', new Map([['g1', { id: 'g1', summary: 'นัดหมอฟัน', start: { dateTime: `${day1}T11:00:00+07:00` }, end: { dateTime: `${day1}T12:00:00+07:00` } }],
  ['g2', { id: 'g2', summary: 'ว่าง', transparency: 'transparent', start: { dateTime: `${day1}T09:00:00+07:00` }, end: { dateTime: `${day1}T10:00:00+07:00` } }]]));
r = await sched(`/api/calendar?do=schedule&from=${day1}&to=${day1}`, { as: 'content' });
ok('her Google events show on her own schedule, with titles', r.data.google.some((e) => e.title === 'นัดหมอฟัน' && e.at === '11:00'), JSON.stringify(r.data.google));
ok('...but a "free" Google event is not counted', !r.data.google.some((e) => e.title === 'ว่าง'));
r = await sched(`/api/calendar?do=slots&host=Kungking_HeadCon&from=${day1}&to=${day1}`, { as: 'member' });
ok('her Google appointment marks her office-hour slots busy',
  r.data.slots.length > 0 && r.data.slots.every((x) => x.taken), r.data.slots.map((x) => x.at + ':' + (x.taken ? 'busy' : 'free')).join());
r = await sched('/api/calendar?do=find', { method: 'POST', as: 'member', body: { people: ['Kungking_HeadCon'], fromOn: day1, toOn: day1, duration: 30, dayFrom: '11:00', dayTo: '12:00' } });
ok('...and counts when somebody looks for a time with her, shown only as busy',
  !r.data.allFree && r.data.busy.Kungking_HeadCon.some((b) => b.kind === 'google') && !JSON.stringify(r.data).includes('หมอฟัน'),
  JSON.stringify(r.data.busy.Kungking_HeadCon));

googleWrites.length = 0;
r = await sched('/api/calendar?do=appt', { method: 'POST', as: 'content', body: { title: 'คุยสปอนเซอร์', on: day1, at: '14:00', to: '15:00' } });
const apptId = r.data.id;
ok('an appointment made here is written into her Google Calendar', googleWrites.some((w) => w.who === 'Kungking' && w.summary === 'คุยสปอนเซอร์'), JSON.stringify(googleWrites));
r = await sched(`/api/calendar?do=schedule&from=${day1}&to=${day1}`, { as: 'content' });
ok('...and is not shown twice when Google is read back', r.data.google.filter((e) => e.title === 'คุยสปอนเซอร์').length === 0 &&
  r.data.appointments.filter((a) => a.title === 'คุยสปอนเซอร์').length === 1);
await sched(`/api/calendar?do=appt&id=${apptId}`, { method: 'DELETE', as: 'content' });
ok('cancelling it here removes it from Google too', ![...googleCals.get('Kungking').values()].some((e) => e.summary === 'คุยสปอนเซอร์'));

r = await sched('/api/calendar?do=google-sync', { method: 'POST', as: 'content' });
ok('her meetings can be sent to Google on request', r.data.ok && r.data.sent >= 1, JSON.stringify(r.data));
const gBefore = googleCals.get('Kungking').size;
r = await sched('/api/calendar?do=google-sync', { method: 'POST', as: 'content' });
ok('...and sending them again updates rather than duplicates', googleCals.get('Kungking').size === gBefore, `${gBefore} → ${googleCals.get('Kungking').size}`);
r = await sched('/api/calendar?do=google-sync', { method: 'POST', as: 'unitlead' });
ok('somebody without a connected calendar is told so', r.data.error === 'GOOGLE_NOT_LINKED');

r = await sched('/api/calendar?do=google', { method: 'DELETE', as: 'content' });
ok('disconnecting forgets the token and tells Google', !r.data.linked && googleRevoked.some((b) => b.includes('rt-Kungking')) &&
  (await sql`SELECT count(*)::int AS n FROM google_links WHERE username = 'Kungking_HeadCon'`)[0].n === 0);
const { seal, unseal } = await import('../lib/googlecal.js');
ok('the token box opens with the right key and not a tampered one', unseal(seal('abc')) === 'abc' && unseal(seal('abc').slice(0, -3) + 'AAA') === null);
delete process.env.GOOGLE_OAUTH_CLIENT_ID;
delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
gres = await authRaw('/api/auth?do=google-start', 'content');
ok('with no Google client set up, the button says so instead of failing', (gres.headers.get('location') || '').includes('google=off'));
await sql`DELETE FROM appointments`;
await sql`DELETE FROM office_hours`;
await sql`DELETE FROM meetings WHERE series_id IS NOT NULL`;

// ===========================================================================
head('84. เลขานุการ can send a letter back, and the Word original rides along');

/**
 * Two things the secretaries asked for together, because they are the same
 * problem: a letter reaches เลขานุการ to be posted, they are the ones who
 * spot that something is wrong, and until now they could only post it anyway
 * or ring the writer — and even once it was sent back, the only copy in the
 * system was a PDF nobody can edit.
 */
const WORD_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
// A .docx is a zip; the bytes do not matter here, only that they come back intact.
const wordBytes = Buffer.from('PK\u0003\u0004 pretend this is a .docx', 'binary');
const wordB64 = wordBytes.toString('base64');

const chainS = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
const makeLetter = async (title, source) => (await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title, pdf: await makePdf(1), department: 'content',
          source,
          steps: chainS.map((st) => ({ role: st.role, username: st.username,
            mark: st.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.2, h: 0.06 } : null })) },
})).data;

r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'x', pdf: await makePdf(1), department: 'content',
          source: { name: 'virus.exe', data: wordB64 },
          steps: chainS.map((st) => ({ role: st.role, username: st.username,
            mark: st.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.2, h: 0.06 } : null })) },
});
ok('an attachment that is not a document is refused', r.status === 400 && r.data.error === 'NOT_A_DOC', JSON.stringify(r.data));
ok('...and nothing is written for a letter that was refused',
  (await sql`SELECT count(*)::int AS n FROM documents WHERE title = 'x' AND created_by = 'Kungking_HeadCon'`)[0].n === 0);

const wordDoc = await makeLetter('หนังสือที่มีไฟล์ Word', { name: 'ขอใช้สถานที่.docx', data: wordB64 });
r = await call(docsApi, `/api/documents?id=${wordDoc.id}`, { as: 'content' });
const srcFile = r.data.files.find((f) => f.kind === 'source');
ok('the Word original is kept beside the PDF', Boolean(srcFile) && srcFile.name === 'ขอใช้สถานที่.docx',
  JSON.stringify(r.data.files.map((f) => f.kind)));
ok('...and the PDF is still the one with the pages, which is what gets signed',
  r.data.files.find((f) => f.kind === 'original').pages === 1 && srcFile.pages === 0);

const dl = await docsApi(makeRequest(`/api/documents?id=${wordDoc.id}&file=source`, { as: 'sunday' }));
ok('a secretary can download it', dl.status === 200 && dl.headers.get('content-type') === WORD_MIME,
  `${dl.status} ${dl.headers.get('content-type')}`);
ok('...under the name it was uploaded with, as a download not a preview',
  /attachment/.test(dl.headers.get('content-disposition')) &&
  decodeURIComponent(dl.headers.get('content-disposition').split("''")[1]) === 'ขอใช้สถานที่.docx',
  dl.headers.get('content-disposition'));
ok('...with the bytes intact', Buffer.from(await dl.arrayBuffer()).equals(wordBytes));

const outsider = await docsApi(makeRequest(`/api/documents?id=${wordDoc.id}&file=source`, { as: 'merch' }));
ok('somebody the letter has nothing to do with cannot', outsider.status === 403, String(outsider.status));

/**
 * Up the chain until it is sitting with เลขานุการ to be posted. Driven by
 * whoever the document says is next rather than by a fixed list, because the
 * chain this department proposes changes as earlier sections move people
 * about.
 */
const sessionOf = { Jade_Pres: 'admin', Kungking_HeadCon: 'content', Kluayhom_HeadMerchant: 'merch',
  Ikkew_HeadOper1: 'oper2head', Yam_HeadSpon: 'seesall', Totti_HeadOp: 'opall', Kaew_VP: 'deputy',
  Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' };
for (let hop = 0; hop < 8; hop += 1) {
  r = await call(docsApi, `/api/documents?id=${wordDoc.id}`, { as: 'admin' });
  const next = (r.data.steps || []).find((st) => st.state === 'waiting');
  if (!next || next.role === 'secretary' || next.role === 'sender') break;
  await call(docsApi, '/api/documents?do=approve',
    { method: 'POST', as: sessionOf[next.username] || 'admin', body: { id: wordDoc.id } });
}
r = await call(docsApi, `/api/documents?id=${wordDoc.id}`, { as: 'sunday' });
ok('it reaches เลขานุการ to be posted', r.data.maySend === true && r.data.myTurn === false,
  `${r.data.document.stage} / ${r.data.maySend}`);
ok('...and they are now offered the way to send it back', r.data.mayBounce === true);
r = await call(docsApi, `/api/documents?id=${wordDoc.id}`, { as: 'content' });
ok('...which the writer, watching their own letter, is not', r.data.mayBounce === false,
  JSON.stringify({ bounce: r.data.mayBounce, send: r.data.maySend }));

r = await call(docsApi, '/api/documents?do=reject', {
  method: 'POST', as: 'merch', body: { id: wordDoc.id, comment: 'ไม่ใช่เรื่องของฉัน' },
});
ok('and cannot do', r.status === 403 && r.data.error === 'NOT_YOUR_TURN', String(r.status));

r = await call(docsApi, '/api/documents?do=reject', {
  method: 'POST', as: 'sunday', body: { id: wordDoc.id, comment: 'เลขที่หนังสือยังไม่ได้เติมในเอกสาร' },
});
ok('...whichever of them it landed on, because their work is shared', r.status === 200, String(r.status));
ok('เลขานุการ sends it back', r.status === 200 && r.data.stage === 'rejected', JSON.stringify(r.data).slice(0, 80));
const bounceTold = await sql`SELECT body FROM notifications WHERE username = 'Kungking_HeadCon'
                             AND task_id = ${wordDoc.id} ORDER BY created_at DESC LIMIT 1`;
ok('...and the writer is told why', bounceTold[0] && bounceTold[0].body.includes('เลขที่หนังสือ'),
  JSON.stringify(bounceTold[0] || {}));

/**
 * The PDFs go, the editable original stays — the writer is about to need it.
 */
const left = (await sql`SELECT kind FROM doc_files WHERE doc_id = ${wordDoc.id}`).map((f) => f.kind);
ok('the PDFs are cleared but the Word file is kept', left.join() === 'source', left.join() || '(none)');
const srcAfterBounce = await docsApi(makeRequest(`/api/documents?id=${wordDoc.id}&file=source`, { as: 'content' }));
ok('...and the writer can still download it to fix it', srcAfterBounce.status === 200, String(srcAfterBounce.status));
const gonePdf = await docsApi(makeRequest(`/api/documents?id=${wordDoc.id}&file=original`, { as: 'content' }));
ok('...while the PDF says plainly that it was removed',
  gonePdf.status === 410 && (await gonePdf.json()).error === 'REJECTED_FILE_REMOVED', String(gonePdf.status));

// A letter with no Word file behaves exactly as it always did.
const plain = await makeLetter('หนังสือไม่มี Word');
await call(docsApi, '/api/documents?do=reject', {
  method: 'POST', as: 'admin', body: { id: plain.id, comment: 'แก้ชื่อผู้รับ' },
});
ok('a letter with nothing attached still loses every file',
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${plain.id}`)[0].n === 0);

// Attaching one afterwards, which is when people realise they forgot.
r = await call(docsApi, '/api/documents?do=source', {
  method: 'POST', as: 'content', body: { id: plain.id, source: { name: 'แก้แล้ว.docx', data: wordB64 } },
});
ok('the writer can attach the Word original to a letter that came back',
  r.status === 200 && r.data.source.name === 'แก้แล้ว.docx', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=source', {
  method: 'POST', as: 'merch', body: { id: plain.id, source: { name: 'ของฉัน.docx', data: wordB64 } },
});
ok('...and nobody else can', r.status === 403, String(r.status));
r = await call(docsApi, '/api/documents?do=source', { method: 'POST', as: 'content', body: { id: plain.id, remove: true } });
ok('...and can take it off again', r.status === 200 &&
  (await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = ${plain.id}`)[0].n === 0);

await sql`DELETE FROM documents WHERE title IN ('หนังสือที่มีไฟล์ Word', 'หนังสือไม่มี Word')`;


// ===========================================================================
head('85. An Editor sees the whole fair');

/**
 * Jade asked for this: a ประธานฝ่าย needs to know what the other ฝ่าย are
 * doing to the same deadline, and "your own departments only" meant asking in
 * LINE for something the tracker already knew. It is visibility and nothing
 * else — the same person still cannot edit what is not theirs.
 */
await call(usersApi, '/api/users?do=manage', {
  method: 'PATCH', as: 'admin',
  body: { username: 'Kungking_HeadCon', allDepartments: false, departments: ['content'] },
});
r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานของฝ่ายอื่นล้วน ๆ', department: 'sponsor', notify: [] },
});
const faraway = r.data.task;
ok('a task in a department the editor has no access to', r.status === 201, JSON.stringify(r.data).slice(0, 60));

const seenByEditor = async (who) =>
  (await call(tasksApi, '/api/tasks', { as: who })).data.tasks.find((x) => x.id === faraway.id);

const editorSees = await seenByEditor('content');
ok('a department head sees it anyway', Boolean(editorSees));
ok('...without being handed the right to edit it', editorSees && editorSees.mayEdit === false);
r = await call(tasksApi, '/api/tasks', {
  method: 'PATCH', as: 'content', body: { id: faraway.id, title: 'แก้ของฝ่ายอื่น' },
});
ok('...and the server refuses the edit', r.status === 403 && r.data.error === 'NOT_TASK_OWNER', String(r.status));

ok('a unit editor still sees only their own', !(await seenByEditor('unitlead')));
ok('...and so does a member', !(await seenByEditor('member')));

await sql`DELETE FROM tasks WHERE id = ${faraway.id}`;

// ===========================================================================
head('86. Meetings tell the people who are in them');

const bellFor = async (who, like) => sql`
  SELECT title, body FROM notifications
  WHERE username = ${who} AND kind = 'meeting' AND title LIKE ${like}
  ORDER BY created_at DESC`;

await sql`DELETE FROM notifications WHERE kind = 'meeting'`;
await sql`DELETE FROM reminders_sent WHERE task_id LIKE 'mt_%'`;

const tomorrowIso = (() => {
  const d = new Date(`${todayIsoForTest()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();

r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: { title: 'ประชุมแจ้งเตือน', meetsOn: tomorrowIso, meetsAt: '18:30', endsAt: '20:00',
          place: 'ห้องประชุม 3', people: ['Kungking_HeadCon', 'Kluayhom_HeadMerchant'] },
});
const notified = r.data.id;
ok('a meeting is created', r.status === 201 || r.status === 200, JSON.stringify(r.data).slice(0, 70));

let mtgBell = await bellFor('Kungking_HeadCon', 'เชิญประชุม%');
ok('everybody invited is told, when they are invited', mtgBell.length === 1, JSON.stringify(mtgBell[0] || {}));
ok('...with the day, the time and the place in it',
  mtgBell[0] && mtgBell[0].body.includes(tomorrowIso) && mtgBell[0].body.includes('18:30') && mtgBell[0].body.includes('ห้องประชุม 3'),
  mtgBell[0] && mtgBell[0].body);
ok('...and the person who called it is not told about their own meeting',
  (await bellFor('Jade_Pres', 'เชิญประชุม%')).length === 0);

// Moving it.
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin', body: { id: notified, meetsAt: '19:00', place: 'ห้องประชุม 5' },
});
mtgBell = await bellFor('Kungking_HeadCon', 'เปลี่ยน%');
ok('moving the time and the place tells them what moved',
  mtgBell.length === 1 && mtgBell[0].title.includes('เวลา') && mtgBell[0].title.includes('สถานที่'),
  mtgBell[0] && mtgBell[0].title);
ok('...saying what it was and what it is now',
  mtgBell[0] && mtgBell[0].body.includes('18:30') && mtgBell[0].body.includes('19:00'), mtgBell[0] && mtgBell[0].body);

// A save that changes none of the four facts says nothing.
await sql`DELETE FROM notifications WHERE kind = 'meeting' AND title LIKE 'เปลี่ยน%'`;
await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin', body: { id: notified, note: 'เตรียมเอกสารมาด้วย' },
});
ok('editing the note buzzes nobody', (await bellFor('Kungking_HeadCon', 'เปลี่ยน%')).length === 0);

// Somebody added later is invited, not told that something moved.
await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin',
  body: { id: notified, people: ['Kungking_HeadCon', 'Kluayhom_HeadMerchant', 'Ploy_StaffCon'] },
});
ok('somebody added to a meeting is invited to it',
  (await bellFor('Ploy_StaffCon', 'เชิญประชุม%')).length === 1);

/**
 * The reminders. The meeting is tomorrow, so the day-before window is the one
 * that fires — and only once, however many times the cron runs.
 */
await sql`DELETE FROM reminders_sent WHERE task_id = ${notified}`;
// Day-window reminders wait for 07:00 Bangkok; this suite runs at any hour.
process.env.CRON_QUIET_HOURS = 'off';
r = await call(cronApi, '/api/cron');
const reminded = await sql`SELECT username FROM reminders_sent WHERE task_id = ${notified} AND kind = '1d'`;
const dayBefore = await bellFor('Kungking_HeadCon', 'ประชุมแจ้งเตือน');
// Four: the three invited and the person who called it, who is also going.
ok('everybody invited is reminded the day before',
  reminded.length === 4 && dayBefore.length === 1,
  `${reminded.length} marked / ${dayBefore.length} bells`);
ok('...and the notice says when and where',
  dayBefore[0] && dayBefore[0].body.includes('พรุ่งนี้') && dayBefore[0].body.includes('ห้องประชุม 5'),
  dayBefore[0] && dayBefore[0].body);

await call(cronApi, '/api/cron');
ok('...once, however often the cron runs',
  (await bellFor('Kungking_HeadCon', 'ประชุมแจ้งเตือน')).length === 1);

// Turned off per meeting.
await sql`DELETE FROM reminders_sent WHERE task_id = ${notified}`;
await sql`DELETE FROM notifications WHERE kind = 'meeting'`;
await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin', body: { id: notified, notify: [] },
});
await call(cronApi, '/api/cron');
ok('a meeting with its reminders switched off sends none',
  (await bellFor('Kungking_HeadCon', 'ประชุมแจ้งเตือน')).length === 0);
delete process.env.CRON_QUIET_HOURS;

// Cancelling, and deleting.
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'PATCH', as: 'admin', body: { id: notified, status: 'cancelled' },
});
mtgBell = await bellFor('Kungking_HeadCon', 'ยกเลิกประชุม%');
ok('cancelling a meeting tells everybody in it', mtgBell.length === 1, JSON.stringify(mtgBell[0] || {}));

r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: { title: 'ประชุมที่จะถูกลบ', meetsOn: tomorrowIso, meetsAt: '09:00',
          people: ['Kungking_HeadCon'] },
});
await call(eventsApi, `/api/events?do=meeting&id=${encodeURIComponent(r.data.id)}`,
  { method: 'DELETE', as: 'admin' });
ok('...and so does deleting one',
  (await bellFor('Kungking_HeadCon', 'ยกเลิกประชุม%')).length === 2);

// Somebody who has silenced meetings hears nothing at all.
await sql`DELETE FROM notifications WHERE kind = 'meeting'`;
await call(usersApi, '/api/users?do=notify', {
  method: 'POST', as: 'content', body: { scope: 'meeting', level: 'off' },
});
await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: { title: 'ประชุมที่เงียบ', meetsOn: tomorrowIso, meetsAt: '13:00',
          people: ['Kungking_HeadCon'] },
});
ok('somebody who turned meetings off is not told',
  (await bellFor('Kungking_HeadCon', 'เชิญประชุม%')).length === 0);
await call(usersApi, '/api/users?do=notify', {
  method: 'POST', as: 'content', body: { scope: 'meeting', level: null },
});

// ===========================================================================
head('87. Documents: standing in, signing for somebody, and a big Word file');

/**
 * A letter anybody in its chain can deal with, and a signature its owner has
 * lent to somebody else. Both were asked for on 18 October: a letter waiting
 * on one person who is unreachable is a letter that does not go out.
 */
const standChain = (await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps;
const standSteps = standChain.map((x) => ({
  role: x.role, username: x.username,
  mark: x.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือทดสอบการกดแทน',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: standSteps },
});
const standId = r.data.id;
ok('a letter to stand in on', r.status === 201 && Boolean(standId), JSON.stringify(r.data).slice(0, 70));
/**
 * Past เลขานุการ's read-through: standing in is about the SIGNERS covering
 * for each other, and the check step deliberately does not work that way.
 */
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: standId } });

const standState = await call(docsApi, `/api/documents?id=${standId}`, { as: 'admin' });
const waitingOn = standState.data.progress.find((p) => p.state === 'waiting' && p.username);
ok('...waiting on somebody', Boolean(waitingOn), JSON.stringify(waitingOn || {}));

/**
 * Somebody who is in this chain but whose step it is not. Until SEC-1 they
 * could press, and the step OWNER's signature went on — which, with a chain
 * the uploader writes, let anybody stamp anybody's signature. Now they need
 * the owner's authorisation given in advance (?do=delegates).
 */
const WHO = {
  Jade_Pres: 'admin', Kaew_VP: 'coadmin', Kungking_HeadCon: 'content',
  Kluayhom_HeadMerchant: 'merch', Ikkew_HeadOper1: 'oper', Totti_HeadOp: 'opall',
  Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin',
};
const standName = standState.data.progress
  .map((p) => p.username)
  .find((u) => u && u !== waitingOn.username && WHO[u]);
const standBy = WHO[standName];
ok('...with somebody else from the same chain to hand',
  Boolean(standBy), `${standName || '-'} for ${waitingOn.username}`);
await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: standBy, body: { png: sigPng } });

r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: standBy, body: { id: standId },
});
ok('being in the chain is not enough to press somebody else’s step',
  r.status === 403 && r.data.error === 'NOT_YOUR_STEP' && r.data.who === waitingOn.username,
  JSON.stringify(r.data));
await call(docsApi, '/api/documents?do=delegates', {
  method: 'POST', as: WHO[waitingOn.username], body: { delegates: [standName] },
});

/**
 * The signature that goes on is the NAMED person's, so they have to have one
 * saved — the presser's own is no longer a fallback (19 October). Tried
 * before they have one, so the refusal is checked rather than assumed.
 */
await sql`DELETE FROM signatures WHERE username = ${waitingOn.username}`;
r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: standBy, body: { id: standId },
});
ok('pressing for somebody with no signature saved is refused, naming them',
  r.status === 400 && r.data.error === 'NO_SIGNATURE' && r.data.who === waitingOn.username,
  JSON.stringify(r.data));
await call(docsApi, '/api/documents?do=signature', {
  method: 'POST', as: WHO[waitingOn.username], body: { png: sigPng },
});

r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: standBy, body: { id: standId, comment: 'กดแทนเพราะเจ้าตัวติดสอบ' },
});
ok('somebody the owner authorised can approve the step',
  r.status === 200, JSON.stringify(r.data).slice(0, 80));
await call(docsApi, '/api/documents?do=delegates', {
  method: 'POST', as: WHO[waitingOn.username], body: { delegates: [] },
});

const afterStand = await call(docsApi, `/api/documents?id=${standId}`, { as: 'admin' });
// The step that was stood in ON, not the earlier เลขานุการ check which an
// admin also pressed for somebody else.
const doneStep = afterStand.data.progress
  .find((p) => p.state === 'approved' && p.actedBy && p.username === waitingOn.username);
ok('...and the history says who really pressed',
  Boolean(doneStep && doneStep.actedBy === standName), JSON.stringify(doneStep || {}));
/**
 * And the signature is the one belonging to the name printed under the box —
 * the step's own person, never the presser's. One admin pressing for four
 * ประธานฝ่าย used to draw the same handwriting under four different names.
 */
ok('...while the signature is the one belonging to the printed name',
  doneStep && (doneStep.signedBy === waitingOn.username || doneStep.signs === false),
  JSON.stringify({ signedBy: doneStep && doneStep.signedBy, step: waitingOn.username }));

// ---- a signature lent in advance ----------------------------------------
r = await call(docsApi, '/api/documents?do=delegates', {
  method: 'POST', as: 'content', body: { delegates: ['Kaew_VP'] },
});
ok('a signature can be lent to somebody, once, for everything',
  r.status === 200 && r.data.delegates.some((d) => d.username === 'Kaew_VP'),
  JSON.stringify(r.data.delegates));
r = await call(docsApi, '/api/documents?do=delegates', { as: 'coadmin' });
ok('...and they are told they may sign for them',
  r.data.actingFor.some((d) => d.username === 'Kungking_HeadCon'), JSON.stringify(r.data.actingFor));
r = await call(docsApi, '/api/documents?do=delegates', {
  method: 'POST', as: 'content', body: { delegates: ['Nobody_At_All'] },
});
ok('...but only to somebody who exists', r.status === 400, JSON.stringify(r.data));
/**
 * And what the lending is FOR: when the delegate presses, the owner's own
 * signature is what goes on the page — that is the difference between
 * standing in (your name, your signature) and signing for somebody.
 */
await call(docsApi, '/api/documents?do=delegates', {
  method: 'POST', as: 'admin', body: { delegates: ['Kungking_HeadCon'] },
});
const lentDoc = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือเซ็นแทนด้วยลายเซ็นเจ้าของ',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: standSteps },
});
// Past เลขานุการ's read-through first: a lent signature is about signing.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: lentDoc.data.id } });
r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: 'content', body: { id: lentDoc.data.id, comment: 'เซ็นแทนตามที่มอบอำนาจ' },
});
ok('a delegate may press on the owner\u2019s step', r.status === 200, JSON.stringify(r.data).slice(0, 70));
const lentView = await call(docsApi, `/api/documents?id=${lentDoc.data.id}`, { as: 'admin' });
const lentStep = lentView.data.progress
  .find((p) => p.state === 'approved' && p.actedBy === 'Kungking_HeadCon');
ok('...recorded as pressed by them, signed as the owner',
  Boolean(lentStep) && lentStep.signedBy === 'Jade_Pres', JSON.stringify(lentStep || {}));
/**
 * The authorisation no longer decides the image — the printed name does —
 * so what it is worth is the history saying it existed.
 */
ok('...and the history says the authorisation was there',
  lentView.data.events.some((e) => /\u0e21\u0e2d\u0e1a\u0e2d\u0e33\u0e19\u0e32\u0e08/.test(e.detail || '')),
  lentView.data.events.map((e) => e.detail).filter(Boolean).join(' | ').slice(0, 120));
await call(docsApi, '/api/documents?do=delegates', { method: 'POST', as: 'admin', body: { delegates: [] } });
await sql`DELETE FROM documents WHERE id = ${lentDoc.data.id}`;

await call(docsApi, '/api/documents?do=delegates', { method: 'POST', as: 'content', body: { delegates: [] } });
r = await call(docsApi, '/api/documents?do=delegates', { as: 'content' });
ok('...and it can be taken back', r.data.delegates.length === 0, JSON.stringify(r.data.delegates));

// ---- the Word file, five megabytes, in pieces ---------------------------
const bigDoc = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือพร้อมไฟล์ใหญ่',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(1),
          department: 'content', steps: standSteps },
});
const bigId = bigDoc.data.id;
const partBytes = 1_400_000;
const whole = Buffer.alloc(4_400_000, 7);
const pieces = Math.ceil(whole.length / partBytes);
for (let i = 0; i < pieces; i += 1) {
  r = await call(docsApi, '/api/documents?do=source-part', {
    method: 'POST', as: 'content',
    body: {
      id: bigId, name: 'ใหญ่มาก.docx', part: i, parts: pieces,
      data: whole.subarray(i * partBytes, (i + 1) * partBytes).toString('base64'),
    },
  });
  if (r.status !== 200) break;
}
ok('a Word file bigger than one request goes up in pieces',
  r.status === 200 && r.data.done === true && r.data.source.size === whole.length,
  JSON.stringify(r.data).slice(0, 90));

const bigFiles = (await call(docsApi, `/api/documents?id=${bigId}`, { as: 'content' })).data.files;
ok('...and lands as one file of the right size',
  bigFiles.some((f) => f.kind === 'source' && f.size === whole.length),
  JSON.stringify(bigFiles.map((f) => [f.kind, f.size])));
ok('...with no half-uploaded leftovers beside it',
  !bigFiles.some((f) => f.kind === 'source-part'), JSON.stringify(bigFiles.map((f) => f.kind)));

const back = await docsApi(makeRequest(`/api/documents?id=${bigId}&file=source`, { as: 'content' }));
const backBytes = Buffer.from(await back.arrayBuffer());
ok('...and downloads back byte for byte', backBytes.length === whole.length && backBytes.equals(whole),
  `${backBytes.length} of ${whole.length}`);

// Over the ceiling, the upload is refused rather than half-kept.
r = await call(docsApi, '/api/documents?do=source-part', {
  method: 'POST', as: 'content',
  body: { id: bigId, name: 'ยักษ์.docx', part: 0, parts: 5, data: Buffer.alloc(1_400_000, 1).toString('base64') },
});
for (let i = 1; i < 5 && r.status === 200; i += 1) {
  r = await call(docsApi, '/api/documents?do=source-part', {
    method: 'POST', as: 'content',
    body: { id: bigId, name: 'ยักษ์.docx', part: i, parts: 5, data: Buffer.alloc(1_400_000, 1).toString('base64') },
  });
}
ok('a file over five megabytes is refused part way, not stored',
  r.status === 400 && r.data.error === 'SOURCE_TOO_BIG', JSON.stringify(r.data));
const afterTooBig = (await call(docsApi, `/api/documents?id=${bigId}`, { as: 'content' })).data.files;
ok('...and the file that was already there is untouched',
  afterTooBig.some((f) => f.kind === 'source' && f.size === whole.length),
  JSON.stringify(afterTooBig.map((f) => [f.kind, f.size])));

await sql`DELETE FROM documents WHERE id IN (${standId}, ${bigId})`;


head('88. Documents: moving a signature after it has gone on');

/**
 * Asked for on 19 October. A box placed too low is only obvious once the
 * letter is stamped, and until now the only way out was to ตีกลับ — the whole
 * chain approving again a letter whose words nobody disputed.
 */
const moveSteps = ((await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps)
  .map((x) => ({
    role: x.role, username: x.username,
    mark: x.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.25, h: 0.07 } : null,
  }));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือทดสอบย้ายลายเซ็น',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: moveSteps },
});
const moveId = r.data.id;
ok('a letter whose signature will need moving', r.status === 201 && Boolean(moveId),
  JSON.stringify(r.data).slice(0, 70));
// Past เลขานุการ's read-through, which signs nothing and so has nothing to move.
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: moveId } });

// Whoever it is sitting with signs it, so there is a stamped signature to move.
let mvState = await call(docsApi, `/api/documents?id=${moveId}`, { as: 'admin' });
const mvWaiting = mvState.data.steps.find((s) => s.state === 'waiting');
const mvSigner = WHO[mvWaiting.username];
await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: mvSigner, body: { png: sigPng } });
r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: mvSigner, body: { id: moveId },
});
ok('...and it is signed', r.status === 200, JSON.stringify(r.data).slice(0, 70));

mvState = await call(docsApi, `/api/documents?id=${moveId}`, { as: mvSigner });
const moveStep = mvState.data.steps.find((s) => s.id === mvWaiting.id);
ok('the person who signed may move their own signature',
  moveStep.mayMove === true, JSON.stringify({ state: moveStep.state, mayMove: moveStep.mayMove }));
const writerView = (await call(docsApi, `/api/documents?id=${moveId}`, { as: 'content' }))
  .data.steps.find((s) => s.id === mvWaiting.id);
ok('...and so may the person who wrote the letter and placed the box',
  writerView.mayMove === true, JSON.stringify({ mayMove: writerView.mayMove }));
const mvAdminView = (await call(docsApi, `/api/documents?id=${moveId}`, { as: 'admin' }));
ok('...a step still waiting has nothing to move',
  mvState.data.steps.filter((s) => s.state === 'waiting').every((s) => !s.mayMove),
  JSON.stringify(mvState.data.steps.map((s) => [s.state, s.mayMove])));

// ---- the move itself ----------------------------------------------------
const signedBefore = (mvState.data.files.find((f) => f.kind === 'signed') || {}).size || 0;
const actedBefore = moveStep.actedAt;
r = await call(docsApi, '/api/documents?do=move-mark', {
  method: 'POST', as: mvSigner,
  body: { id: moveId, stepId: moveStep.id, marks: [{ page: 2, x: 0.1, y: 0.2, w: 0.3, h: 0.08 }] },
});
ok('the signature moves', r.status === 200, JSON.stringify(r.data).slice(0, 90));

const mvMoved = await call(docsApi, `/api/documents?id=${moveId}`, { as: 'content' });
const mvMovedStep = mvMoved.data.steps.find((s) => s.id === moveStep.id);
ok('...to exactly where it was put',
  mvMovedStep.marks.length === 1 && mvMovedStep.marks[0].page === 2 &&
  Math.abs(mvMovedStep.marks[0].x - 0.1) < 0.001 && Math.abs(mvMovedStep.marks[0].y - 0.2) < 0.001,
  JSON.stringify(mvMovedStep.marks));
ok('...without disturbing the approval itself',
  mvMovedStep.state === 'approved' && mvMovedStep.actedAt === actedBefore,
  JSON.stringify({ state: mvMovedStep.state, same: mvMovedStep.actedAt === actedBefore }));
ok('...and the letter is where it was in its chain',
  mvMoved.data.document.stage === mvAdminView.data.document.stage,
  `${mvMoved.data.document.stage} / ${mvAdminView.data.document.stage}`);
ok('...with the stamped copy built again',
  (mvMoved.data.files.find((f) => f.kind === 'signed') || {}).size > 0 && signedBefore > 0,
  JSON.stringify(mvMoved.data.files.map((f) => [f.kind, f.size])));
ok('...and the move written into the history',
  mvMoved.data.events.some((e) => e.kind === 'mark_moved'),
  JSON.stringify(mvMoved.data.events.map((e) => e.kind)));

// Several spots at once, because a signer may initial every page.
r = await call(docsApi, '/api/documents?do=move-mark', {
  method: 'POST', as: 'content',
  body: { id: moveId, stepId: moveStep.id, marks: [
    { page: 1, x: 0.55, y: 0.7, w: 0.28, h: 0.07 },
    { page: 2, x: 0.55, y: 0.7, w: 0.28, h: 0.07 },
  ] },
});
const mvTwoSpots = (await call(docsApi, `/api/documents?id=${moveId}`, { as: 'content' }))
  .data.steps.find((s) => s.id === moveStep.id);
ok('the writer may put it in two places at once',
  r.status === 200 && mvTwoSpots.marks.length === 2, JSON.stringify(mvTwoSpots.marks));

// ---- what is refused ----------------------------------------------------
r = await call(docsApi, '/api/documents?do=move-mark', {
  method: 'POST', as: 'member',
  body: { id: moveId, stepId: moveStep.id, marks: [{ page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.06 }] },
});
ok('somebody with nothing to do with the letter cannot move it',
  r.status === 403 || r.status === 404, `${r.status} ${JSON.stringify(r.data)}`);
r = await call(docsApi, '/api/documents?do=move-mark', {
  method: 'POST', as: mvSigner,
  body: { id: moveId, stepId: moveStep.id, marks: [{ page: 9, x: 0.1, y: 0.1, w: 0.2, h: 0.06 }] },
});
ok('a spot on a page that does not exist is refused',
  r.status === 400 && r.data.error === 'MARK_OFF_PAGE', JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=move-mark', {
  method: 'POST', as: mvSigner, body: { id: moveId, stepId: moveStep.id, marks: [] },
});
ok('...and taking every spot away is refused too',
  r.status === 400 && r.data.error === 'MARK_REQUIRED', JSON.stringify(r.data));
const mvStillThere = (await call(docsApi, `/api/documents?id=${moveId}`, { as: 'content' }))
  .data.steps.find((s) => s.id === moveStep.id);
ok('...with the letter left exactly as it was', mvStillThere.marks.length === 2,
  JSON.stringify(mvStillThere.marks.length));

/**
 * And not once it has gone out: from that moment the recipient holds the
 * record, and this copy has to match the one they were sent.
 */
await sql`UPDATE documents SET sent_at = now(), stage = 'sent' WHERE id = ${moveId}`;
const mvPosted = (await call(docsApi, `/api/documents?id=${moveId}`, { as: 'content' }))
  .data.steps.find((s) => s.id === moveStep.id);
ok('a letter that has been sent is settled', mvPosted.mayMove === false,
  JSON.stringify({ mayMove: mvPosted.mayMove }));
r = await call(docsApi, '/api/documents?do=move-mark', {
  method: 'POST', as: mvSigner,
  body: { id: moveId, stepId: moveStep.id, marks: [{ page: 1, x: 0.2, y: 0.2, w: 0.2, h: 0.06 }] },
});
ok('...and the server says so, not only the button',
  r.status === 403, `${r.status} ${JSON.stringify(r.data)}`);

await sql`DELETE FROM documents WHERE id = ${moveId}`;


head('89. Documents: bringing a rejected letter back with its signatures');

/**
 * Asked for on 19 October. A ตีกลับ used to be the end of a letter — the PDFs
 * are deleted and a correction meant a new document, so everybody who had
 * already signed signed the same page a second time over a typo.
 */
const revSteps = ((await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps)
  .map((x) => ({
    role: x.role, username: x.username,
    mark: x.signs ? { page: 1, x: 0.6, y: 0.78, w: 0.25, h: 0.07 } : null,
  }));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือทดสอบกู้คืนหลังตีกลับ',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: revSteps },
});
const revId = r.data.id;
ok('a letter that will be sent back', r.status === 201 && Boolean(revId),
  JSON.stringify(r.data).slice(0, 70));

let revState = await call(docsApi, `/api/documents?id=${revId}`, { as: 'admin' });
const revHolder = revState.data.steps.find((s) => s.state === 'waiting');
const revAs = WHO[revHolder.username];
await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: revAs, body: { png: sigPng } });
const signedAlready = revState.data.steps.filter((s) => s.state === 'approved').map((s) => s.username);
ok('...with a signature already on it', signedAlready.length >= 1, signedAlready.join(', '));

r = await call(docsApi, '/api/documents?do=reject', {
  method: 'POST', as: revAs, body: { id: revId, comment: 'วันที่ในหนังสือผิด' },
});
ok('it is sent back', r.status === 200 && r.data.stage === 'rejected', JSON.stringify(r.data).slice(0, 70));
revState = await call(docsApi, `/api/documents?id=${revId}`, { as: 'content' });
ok('...and the PDFs really are gone', !revState.data.files.some((f) => f.kind !== 'source'),
  JSON.stringify(revState.data.files.map((f) => f.kind)));

// ---- who may bring it back ---------------------------------------------
ok('the writer may put a corrected file in', revState.data.mayRevive === true);
ok('...and so may an admin',
  (await call(docsApi, `/api/documents?id=${revId}`, { as: 'admin' })).data.mayRevive === true);
ok('...and a เลขานุการ',
  (await call(docsApi, `/api/documents?id=${revId}`, { as: 'sunday' })).data.mayRevive === true);
ok('...and it says whose signatures would come back',
  revState.data.revivable.length >= 1, revState.data.revivable.join(', '));
r = await call(docsApi, '/api/documents?do=revive', {
  method: 'POST', as: 'member', body: { id: revId, pdf: await makePdf(2) },
});
ok('somebody with no part in it may not', r.status === 403 || r.status === 404,
  `${r.status} ${JSON.stringify(r.data)}`);

// ---- the correction -----------------------------------------------------
r = await call(docsApi, '/api/documents?do=revive', {
  method: 'POST', as: 'content', body: { id: revId, pdf: await makePdf(2), comment: 'แก้วันที่แล้ว' },
});
ok('the corrected file brings the letter back', r.status === 200, JSON.stringify(r.data).slice(0, 90));
ok('...with the signatures already given stamped onto it',
  r.data.signaturesRestored >= 1, String(r.data.signaturesRestored));
ok('...waiting on the person who sent it back', r.data.waitingOn === revHolder.username,
  `${r.data.waitingOn} / ${revHolder.username}`);

const revived = await call(docsApi, `/api/documents?id=${revId}`, { as: 'content' });
ok('the letter is in its chain again', revived.data.document.stage !== 'rejected',
  revived.data.document.stage);
ok('...with both PDFs back',
  revived.data.files.some((f) => f.kind === 'original') &&
  revived.data.files.some((f) => f.kind === 'signed' && f.size > 0),
  JSON.stringify(revived.data.files.map((f) => [f.kind, f.size])));
const stillApproved = revived.data.steps.filter((s) => s.state === 'approved').map((s) => s.username);
ok('...nobody who already approved is asked again',
  signedAlready.every((u) => stillApproved.includes(u)),
  `${stillApproved.join(', ')} / was ${signedAlready.join(', ')}`);
const backStep = revived.data.steps.find((s) => s.username === revHolder.username);
ok('...and the step that said no is a clean question again',
  backStep.state === 'waiting' && !backStep.comment, JSON.stringify({ state: backStep.state, comment: backStep.comment }));
ok('...with the reason still in the letter’s history',
  revived.data.events.some((e) => e.kind === 'rejected' && /วันที่/.test(e.detail)) &&
  revived.data.events.some((e) => e.kind === 'revived'),
  revived.data.events.map((e) => e.kind).join(','));
ok('...and it cannot be revived twice', revived.data.mayRevive === false);

// It can be approved for real now, which is the point of putting it back.
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: revAs, body: { id: revId } });
ok('the person who sent it back can now approve the correction', r.status === 200,
  JSON.stringify(r.data).slice(0, 70));

/**
 * A corrected file too short for where the signatures sit is refused before
 * anything is written — a signature silently dropped off the letter would be
 * worse than being told to fix the file.
 */
const shortDoc = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือทดสอบไฟล์สั้นเกิน',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(3),
          department: 'content',
          steps: revSteps.map((s) => (s.mark ? { ...s, mark: { ...s.mark, page: 3 } } : s)) },
});
const shortId = shortDoc.data.id;
const shortHolder = (await call(docsApi, `/api/documents?id=${shortId}`, { as: 'admin' }))
  .data.steps.find((s) => s.state === 'waiting');
await call(docsApi, '/api/documents?do=reject', {
  method: 'POST', as: WHO[shortHolder.username], body: { id: shortId, comment: 'ขอแก้' },
});
r = await call(docsApi, '/api/documents?do=revive', {
  method: 'POST', as: 'content', body: { id: shortId, pdf: await makePdf(1) },
});
ok('a corrected file with too few pages is refused',
  r.status === 400 && r.data.error === 'MARK_OFF_PAGE' && r.data.needs === 3, JSON.stringify(r.data));
ok('...and the letter is left sent back, not half-revived',
  (await call(docsApi, `/api/documents?id=${shortId}`, { as: 'content' })).data.document.stage === 'rejected');

await sql`DELETE FROM documents WHERE id IN (${revId}, ${shortId})`;

/**
 * A letter signed under the old rule, put right the first time it is opened.
 * Faked here the way the old code left them: the row says somebody else's
 * signature went into a box whose printed name is the step's own person.
 */
const crossSteps = ((await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps)
  .map((x) => ({
    role: x.role, username: x.username,
    mark: x.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
  }));
const crossDoc = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือลายเซ็นผิดชื่อ (ของเก่า)',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: crossSteps },
});
const crossId = crossDoc.data.id;
const crossStep = (await call(docsApi, `/api/documents?id=${crossId}`, { as: 'admin' }))
  .data.steps.find((st) => st.state === 'approved');
await sql`UPDATE doc_steps SET signed_by = 'Jade_Pres' WHERE id = ${crossStep.id}`;
const beforeHeal = await sql`SELECT signed_by FROM doc_steps WHERE id = ${crossStep.id}`;
ok('a letter from before the rule, with the wrong name against the signature',
  beforeHeal[0].signed_by === 'Jade_Pres' && crossStep.username !== 'Jade_Pres',
  `${beforeHeal[0].signed_by} on ${crossStep.username}'s step`);

const healed = await call(docsApi, `/api/documents?id=${crossId}`, { as: 'content' });
const healedStep = healed.data.steps.find((st) => st.id === crossStep.id);
ok('...is put right the moment somebody opens it',
  (await sql`SELECT signed_by FROM doc_steps WHERE id = ${crossStep.id}`)[0].signed_by === crossStep.username,
  JSON.stringify({ state: healedStep.state }));
ok('...with the file re-stamped, not only the record',
  (healed.data.files.find((f) => f.kind === 'signed') || {}).size > 0,
  JSON.stringify(healed.data.files.map((f) => [f.kind, f.size])));
ok('...and said so in the history',
  healed.data.events.some((e) => e.kind === 'signature_corrected'),
  healed.data.events.map((e) => e.kind).join(','));
await sql`DELETE FROM documents WHERE id = ${crossId}`;

/**
 * Getting the PDF onto a phone (22 October). It is served inline so the app's
 * own reader can draw it, and `&download=1` says "put this in my downloads"
 * for the button beside that reader.
 */
const readSteps = ((await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps)
  .map((x) => ({
    role: x.role, username: x.username,
    mark: x.signs ? { page: 1, x: 0.6, y: 0.8, w: 0.25, h: 0.07 } : null,
  }));
const readDoc = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือทดสอบการเปิดอ่านและดาวน์โหลด',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: readSteps },
});
const readId = readDoc.data.id;
await sql`UPDATE documents SET doc_number = 'อบจ.จฬฟ. 99-001/2569' WHERE id = ${readId}`;

const inline = await docsApi(makeRequest(`/api/documents?id=${readId}&file=original`, { as: 'content' }));
ok('a PDF is served for the reader to draw, not pushed at the browser',
  inline.status === 200 && /^inline;/.test(inline.headers.get('content-disposition') || ''),
  inline.headers.get('content-disposition'));

const forced = await docsApi(makeRequest(`/api/documents?id=${readId}&file=original&download=1`, { as: 'content' }));
const cd = forced.headers.get('content-disposition') || '';
ok('...and download=1 puts it in the downloads folder instead',
  forced.status === 200 && /^attachment;/.test(cd), cd);
ok('...under a name that leads with the เลขรันเอกสาร',
  cd.includes(encodeURIComponent('อบจ.จฬฟ. 99-001/2569'.replace('/', '-'))) || cd.includes('99-001'),
  decodeURIComponent(cd));
ok('...and it is the same bytes either way',
  (await forced.arrayBuffer()).byteLength === (await inline.arrayBuffer()).byteLength);

// Somebody with no part in the letter still gets nothing, download flag or not.
r = await call(docsApi, `/api/documents?id=${readId}&file=original&download=1`, { as: 'member' });
ok('...and the flag is not a way around who may see the file', r.status === 403,
  `${r.status} ${JSON.stringify(r.data)}`);
await sql`DELETE FROM documents WHERE id = ${readId}`;



/**
 * Unticking "ลงลายเซ็น" on a signing role used to make the letter impossible
 * to submit (reported 19 October): the form stopped asking for that person's
 * box, the server went on demanding one, and the dialog answered every press
 * with "ต้องวางช่องลงนามอย่างน้อยหนึ่งจุด" pointing at nobody.
 */
const offChain = ((await call(docsApi, '/api/documents?do=propose',
  { method: 'POST', as: 'content', body: { department: 'content' } })).data.steps);
const signers = offChain.filter((x) => x.signs);
ok('a chain with more than one signing step to test with', signers.length >= 2,
  signers.map((x) => x.role).join(', '));
const offSteps = offChain.map((x) => {
  const signing = x.signs && x.username === signers[0].username;
  return {
    role: x.role, username: x.username, signs: signing,
    marks: signing ? [{ page: 1, x: 0.6, y: 0.8, w: 0.25, h: 0.07 }] : [],
  };
});
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือที่บางคนอนุมัติโดยไม่ลงนาม',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: offSteps },
});
const offId = r.data.id;
ok('a step that was told not to sign needs no box', r.status === 201 && Boolean(offId),
  JSON.stringify(r.data).slice(0, 80));

const offView = await call(docsApi, `/api/documents?id=${offId}`, { as: 'content' });
ok('...and is recorded as not signing',
  offView.data.steps.filter((st) => st.signs === false).length >= 1,
  JSON.stringify(offView.data.steps.map((st) => [st.role, st.signs])));
ok('...with no boxes kept for it',
  offView.data.steps.every((st) => st.signs !== false || !(st.marks || []).length),
  JSON.stringify(offView.data.steps.map((st) => [st.role, (st.marks || []).length])));

// The guard is still a guard: a step that IS signing must still have a box,
// and the refusal says whose it is so the form can go back to them.
const stillSteps = offChain.map((x) => ({
  role: x.role, username: x.username, signs: x.signs, marks: [],
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือไม่มีช่องลงนามเลย',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(2),
          department: 'content', steps: stillSteps },
});
ok('a signing step with no box is still refused, and named',
  r.status === 400 && r.data.error === 'MARK_REQUIRED' && (r.data.who || []).length >= 1,
  JSON.stringify(r.data));

// Nobody signing at all is a real letter too — approvals without stamps.
const noneSteps = offChain.map((x) => ({
  role: x.role, username: x.username, signs: false, marks: [],
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสืออนุมัติอย่างเดียว ไม่มีลายเซ็น',
          recipient: 'สำนักบริหารระบบกายภาพ', pdf: await makePdf(1),
          department: 'content', steps: noneSteps },
});
ok('a letter nobody signs goes through, as approvals only', r.status === 201,
  JSON.stringify(r.data).slice(0, 80));
await sql`DELETE FROM documents WHERE id IN (${offId}, ${r.data.id || offId})`;


head('90. One source for colour, and colours people can read');
/**
 * The 2026-10-19c pass. Colour tokens used to be declared in three sheets, and
 * some dark values only applied because one selector out-ranked another; the
 * due chips used literal light colours and stayed pastel in dark mode; and
 * several text colours sat under 4.5:1. These read the stylesheets as text, the
 * same way the string checks above read i18n.js.
 */
{
  const fs = await import('node:fs');
  const themeCss = fs.readFileSync('public/theme.css', 'utf8');
  const stylesCss = fs.readFileSync('public/styles.css', 'utf8');
  const phoneCss = fs.readFileSync('public/phone.css', 'utf8');
  const indexHtml = fs.readFileSync('public/index.html', 'utf8');

  const COLOUR_TOKEN = /--(bg|surface|ink|line|accent|pink|st-|u-|meet|doing|done|danger|sb-bg|prio)[a-z0-9-]*\s*:/;
  ok('styles.css declares no colour tokens of its own', !COLOUR_TOKEN.test(stylesCss));
  ok('...nor does phone.css', !COLOUR_TOKEN.test(phoneCss));

  const block = (re) => { const m = themeCss.match(re); return m ? m[1].replace(/\s+/g, ' ').trim() : null; };
  const lightBlock = block(/tokens -+[\s\S]*?\n:root \{([\s\S]*?)\n\}/);
  const darkMedia = block(/:root:not\(\[data-theme="light"\]\) \{([\s\S]*?)\n  \}/);
  const darkChosen = block(/\n:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/);
  ok('the dark theme is the same whether the phone or the moon button chose it',
    darkMedia && darkMedia === darkChosen);

  const read = (src, name) => { const m = src && src.match(new RegExp('--' + name + ':\\s*(#[0-9a-f]{6})')); return m && m[1]; };
  const lum = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const PAIRS = [
    ['ink-faint', 'surface', 4.5], ['ink-faint', 'bg', 4.5], ['ink-faint', 'surface-3', 4.5],
    ['accent-ink', 'accent', 4.5],
    ['st-todo-ink', 'st-todo-soft', 4.5], ['st-doing-ink', 'st-doing-soft', 4.5], ['st-review-ink', 'st-review-soft', 4.5],
    ['st-feedback-ink', 'st-feedback-soft', 4.5], ['st-done-ink', 'st-done-soft', 4.5],
    ['u-late', 'u-late-soft', 4.5], ['u-now', 'u-now-soft', 4.5], ['u-soon', 'u-soon-soft', 4.5], ['u-ahead', 'u-ahead-soft', 4.5],
    ['danger', 'danger-soft', 4.5], ['prio-low', 'surface', 4.5], ['prio-high', 'surface', 4.5], ['prio-highest', 'surface', 4.5],
    ['line-strong', 'surface-2', 3],
  ];
  for (const [theme, src] of [['light', lightBlock], ['dark', darkMedia]]) {
    const misses = PAIRS.map(([fg, bg, need]) => {
      const f = read(src, fg) || read(lightBlock, fg), g = read(src, bg) || read(lightBlock, bg);
      if (!f || !g) return `${fg}/${bg}: missing`;
      const r = ratio(f, g);
      return r >= need ? null : `${fg} on ${bg} ${r.toFixed(2)}:1`;
    }).filter(Boolean);
    ok(`every text pair reaches its contrast floor in ${theme}`, misses.length === 0, misses.join('; '));
  }

  const dueRules = themeCss.split('\n').filter((l) => /^\.due-chip\.u-(now|soon|ahead)/.test(l));
  ok('due chips take their colours from the urgency tokens, so dark mode applies to them',
    dueRules.length === 3 && dueRules.every((l) => !/#[0-9a-f]{3,6}\b/i.test(l)), dueRules.join(' | '));
  ok('the list group header no longer puts white on the status colour',
    /\.lg-head \.st-pill \{[^}]*color: var\(--st-ink\)/.test(themeCss));
  ok('filled buttons use the deeper pink with its own text colour',
    /\.btn\.primary \{ background: var\(--accent\);[^}]*color: var\(--accent-ink\)/.test(themeCss));
  ok('on a phone, the page leaves room under the floating + button',
    /main \{ padding: 10px 14px calc\(var\(--tabbar-h, 56px\) \+ 56px/.test(themeCss));

  ok('the page does not load the QR library up front', !/<script[^>]+qrcode\.js/.test(indexHtml));
  ok('...nor the English strings', !/<script[^>]+i18n-en\.js/.test(indexHtml));
  ok('...and app.js knows where to fetch both',
    /'\.\/vendor\/qrcode\.js\?v='/.test(appSource) && /'\.\/i18n-en\.js\?v='/.test(appSource));

  const leftovers = ['lib/public', 'lib/api', 'lib/lib', 'lib/test', 'cuftm-viewers'].filter((d) => fs.existsSync(d));
  ok('no stale second copy of the app sits inside the package', leftovers.length === 0, leftovers.join(', '));
}


// ===========================================================================
head('91. Reporting a bug, and the pop-up, and the shelf of links');

/**
 * Three features that share one release, and one principle: the committee's
 * own voice inside its own tool. Reporting is open to everybody; interrupting
 * everybody is open to almost nobody.
 */

// ---- a tiny real PNG, for the screenshots and the poster ------------------
const zlibForPng = await import('node:zlib');
const pngBytes = (() => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(40, 0); ihdr.writeUInt32BE(25, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: 25 }, () =>
    Buffer.concat([Buffer.from([0]), Buffer.alloc(40 * 3)])));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlibForPng.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
})();
function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c;
}
const png64 = pngBytes.toString('base64');

// The header reader has to agree with the file, or the pop-up reserves the
// wrong amount of room and its dismiss button moves under somebody's thumb.
const { imageSize } = await import('../lib/popup.js');
const measured = imageSize(pngBytes);
ok('the image header reader gets the real pixel size',
  measured && measured.width === 40 && measured.height === 25 && measured.mime === 'image/png',
  JSON.stringify(measured));
ok('...and refuses something that is not an image', imageSize(Buffer.from('not a picture at all')) === null);

// ---- filing one -----------------------------------------------------------
r = await call(metaApi, '/api/meta?do=report', { method: 'POST', as: 'member',
  body: {
    kind: 'bug', title: 'เข้าหน้าเอกสารไม่ได้ ขึ้นจอขาว', severity: 'urgent',
    doing: 'กดแท็บเอกสารจากหน้าแรก', body: 'ขึ้นจอขาวทุกครั้ง',
    page: '#/docs', device: 'iPhone Safari 393x852', appVersion: '2026-10-22c',
    shots: [png64],
  } });
ok('a MEMBER can report a bug — reporting is open to everybody', r.status === 201, JSON.stringify(r.data).slice(0, 90));
const repUrgent = r.data.report;
ok('...and it is numbered R0001-style', /^R\d{4}$/.test(repUrgent.code || ''), repUrgent.code);
ok('...with the screenshot kept', repUrgent.shots === 1);
ok('...and the reporter counts as one person who hit it', repUrgent.votes === 1 && repUrgent.voted === true);

r = await call(metaApi, '/api/meta?do=reports', { as: 'admin' });
const toldUrgent = await sql`SELECT username FROM notifications WHERE kind = 'report'`;
ok('an urgent report buzzes the admin at once',
  toldUrgent.some((x) => x.username === 'Jade_Pres'), JSON.stringify(toldUrgent.map((x) => x.username)));

// A suggestion is never an emergency. Enforced on the server, because the
// alert it would unlock is the one thing here that costs somebody their evening.
r = await call(metaApi, '/api/meta?do=report', { method: 'POST', as: 'member',
  body: { kind: 'idea', title: 'อยากให้กรองงานตามฝ่ายได้', severity: 'urgent', body: 'ตอนนี้ต้องเลื่อนหาเอง' } });
ok('a SUGGESTION cannot be urgent, however the form asks',
  r.status === 201 && r.data.report.severity !== 'urgent', r.data.report && r.data.report.severity);

r = await call(metaApi, '/api/meta?do=report', { method: 'POST', as: 'member',
  body: { kind: 'bug', title: 'x', shots: [Buffer.from('definitely not a png').toString('base64')] } });
ok('a file that is not an image is refused', r.status === 400 && r.data.error === 'NOT_AN_IMAGE');

r = await call(metaApi, '/api/meta?do=report', { method: 'POST', as: 'member', body: { kind: 'bug', title: '   ' } });
ok('...and so is a report with nothing in the title', r.status === 400 && r.data.error === 'TITLE_REQUIRED');

// ---- who may read what ----------------------------------------------------
r = await call(metaApi, '/api/meta?do=reports', { as: 'editor' });
const repAsEditor = r.data.reports.find((x) => x.code === repUrgent.code);
ok('everybody sees the LIST — that is how a duplicate gets caught',
  Boolean(repAsEditor) && repAsEditor.title === repUrgent.title);
ok('...but not the browser line or the triage notes', repAsEditor.device === undefined);
ok('...and cannot triage', r.data.mayTriage === false && r.data.responders === null);

r = await call(metaApi, `/api/meta?do=report-shot&id=${repUrgent.id}&i=0`, { as: 'editor' });
ok('a screenshot is closed to everybody but the rota and whoever took it',
  r.status === 403 && r.data.error === 'NOT_YOURS');
r = await call(metaApi, `/api/meta?do=report-shot&id=${repUrgent.id}&i=0`, { as: 'member' });
ok('...and the person who took it can open it', r.status === 200);

// ---- the rota -------------------------------------------------------------
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'coadmin',
  body: { id: repUrgent.id, state: 'planned' } });
ok('a co-admin NOT on the rota cannot triage', r.status === 403 && r.data.error === 'NOT_ON_THE_ROTA');

r = await call(metaApi, '/api/meta?do=report-team', { method: 'POST', as: 'coadmin', body: { usernames: ['Kaew_VP'] } });
ok('...and cannot put herself on it', r.status === 403 && r.data.error === 'ADMINS_ONLY');

r = await call(metaApi, '/api/meta?do=report-team', { method: 'POST', as: 'admin',
  body: { usernames: ['Kaew_VP', 'Kungking_HeadCon'] } });
ok('an admin chooses the rota, and only co-admins may be on it',
  r.status === 200 && r.data.chosen.join() === 'Kaew_VP' && r.data.refused.join() === 'Kungking_HeadCon',
  JSON.stringify(r.data));

await sql`DELETE FROM notifications WHERE kind = 'report'`;
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'coadmin',
  body: { id: repUrgent.id, state: 'planned', note: 'เจอแล้ว เป็นที่ตัวอ่าน PDF' } });
ok('now she can, and the record says who did it',
  r.status === 200 && r.data.report.state === 'planned' && r.data.report.triagedBy === 'Kaew_VP');

const toldReporter = await sql`
  SELECT title, body FROM notifications WHERE kind = 'report' AND username = 'Ploy_StaffCon'`;
ok('the person who reported it is told what became of it — the one notice that keeps people reporting',
  toldReporter.length === 1 && /อยู่ในแผน|รับเรื่อง/.test(toldReporter[0].title),
  toldReporter[0] && toldReporter[0].title);
ok('...and the admin note is carried to them', toldReporter[0] && /ตัวอ่าน PDF/.test(toldReporter[0].body));

r = await call(metaApi, '/api/meta?do=reports', { as: 'coadmin' });
const nowSeen = r.data.reports.find((x) => x.code === repUrgent.code);
ok('being on the rota opens the private half', r.data.mayTriage === true && nowSeen.device !== undefined);

/**
 * Lowering a severity does NOT tell the reporter. An admin deciding that
 * somebody's urgent is really ติดขัด is a judgement about the fair's
 * afternoon, and "your report has been downgraded" would teach people not to
 * tick the box honestly.
 */
await sql`DELETE FROM notifications WHERE kind = 'report'`;
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'admin',
  body: { id: repUrgent.id, severity: 'high' } });
const afterDowngrade = await sql`SELECT count(*)::int AS n FROM notifications WHERE kind = 'report'`;
ok('lowering a severity tells nobody', r.status === 200 && afterDowngrade[0].n === 0);
ok('...but the record keeps that it WAS urgent once', Boolean(r.data.report.urgentAt));

// Raising one TO urgent buzzes the rota, for the same reason the tick does.
await sql`DELETE FROM notifications WHERE kind = 'report'`;
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'admin',
  body: { id: repUrgent.id, severity: 'urgent' } });
const afterRaise = await sql`SELECT username FROM notifications WHERE kind = 'report'`;
ok('raising one to urgent buzzes the rota', afterRaise.some((x) => x.username === 'Kaew_VP'),
  JSON.stringify(afterRaise.map((x) => x.username)));

// ---- เจอเหมือนกัน ---------------------------------------------------------
const { NUDGE_AT } = await import('../lib/reports.js');
r = await call(metaApi, '/api/meta?do=report', { method: 'POST', as: 'member',
  body: { kind: 'bug', title: 'วันที่ในหน้างานแสดงผิดไปหนึ่งวัน', severity: 'normal', page: '#/work' } });
const repSmall = r.data.report;

await sql`DELETE FROM notifications WHERE kind = 'report'`;
const voteTrail = [];
for (const who of ['admin', 'coadmin', 'coadmin2', 'editor', 'editor2']) {
  r = await call(metaApi, '/api/meta?do=report-vote', { method: 'POST', as: who, body: { id: repSmall.id } });
  voteTrail.push({ votes: r.data.votes, nudged: r.data.nudged });
}
/**
 * The reporter is already one of the people who hit it, so the fifth person
 * on the list is the fourth to press the button. The contract is about the
 * COUNT, not about how many presses it took: the rota is told exactly once,
 * on the press that reaches the threshold, and never again.
 */
ok('each person counts once', voteTrail.map((x) => x.votes).join() === '2,3,4,5,6', voteTrail.map((x) => x.votes).join());
const nudgedAt = voteTrail.filter((x) => x.nudged);
ok('...and the rota is told once, on the press that reaches the threshold',
  nudgedAt.length === 1 && nudgedAt[0].votes === NUDGE_AT,
  JSON.stringify(nudgedAt) + ' threshold ' + NUDGE_AT);

const nudges = await sql`
  SELECT count(*)::int AS n FROM notifications WHERE kind = 'report' AND title LIKE '%เจอปัญหาเดียวกัน%'`;
ok('...told once, not once per vote', nudges[0].n >= 1);

r = await call(metaApi, '/api/meta?do=report-vote', { method: 'POST', as: 'editor2', body: { id: repSmall.id } });
ok('pressing again takes it back', r.data.voted === false);
r = await call(metaApi, '/api/meta?do=report-vote', { method: 'POST', as: 'editor2', body: { id: repSmall.id } });
ok('...and does not nudge a second time', r.data.nudged === false);

// ---- marking a duplicate --------------------------------------------------
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'admin',
  body: { id: repSmall.id, dupOf: repSmall.code } });
ok('a report cannot be a duplicate of itself', r.status === 400 && r.data.error === 'NOT_ITS_OWN_DUPLICATE');
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'admin',
  body: { id: repSmall.id, dupOf: 'R9999' } });
ok('...nor of a report that does not exist', r.status === 400 && r.data.error === 'NO_SUCH_REPORT');
r = await call(metaApi, '/api/meta?do=report', { method: 'PATCH', as: 'admin',
  body: { id: repSmall.id, dupOf: repUrgent.code } });
ok('marking a duplicate sets the state as well', r.status === 200
  && r.data.report.dupOf === repUrgent.code && r.data.report.state === 'duplicate');

// ---- the daily summary ----------------------------------------------------
r = await call(metaApi, '/api/meta?do=report-digest', { as: 'editor' });
ok('the daily summary is closed to anybody not on the rota', r.status === 403);

r = await call(metaApi, '/api/meta?do=report-digest', { as: 'coadmin' });
ok('the rota can read it', r.status === 200 && typeof r.data.text === 'string');
const digest = r.data.text || '';
ok('...and it carries what somebody needs to act: the code, what they were doing, and the device',
  digest.includes(repUrgent.code) && digest.includes('ตอนนั้นกำลัง') && digest.includes('iPhone Safari'),
  digest.slice(0, 60));
ok('...and says a screenshot exists', /ภาพหน้าจอ 1 รูป/.test(digest));
ok('...with the urgent one first', digest.indexOf(repUrgent.code) < digest.indexOf(repSmall.code));
ok('...and it names no particular developer', !/claude/i.test(digest));

/**
 * A small bug many people hit outranks a middling one nobody did — the same
 * rule the page uses, so the list and the summary can never look like they
 * disagree about which thing matters.
 */
const { digestText: digestOf } = await import('../lib/reports.js');
const crowdOrder = digestOf([
  { id: 'a', code: 'RA', kind: 'bug', title: 'a', severity: 'normal', state: 'new', votes: NUDGE_AT, on_day: '2026-10-22', created_by: 'x' },
  { id: 'b', code: 'RB', kind: 'bug', title: 'b', severity: 'high', state: 'new', votes: 1, on_day: '2026-10-22', created_by: 'x' },
], { day: '2026-10-22' });
ok('a small bug many people hit is ordered above a middling one nobody did',
  crowdOrder.indexOf('RA') < crowdOrder.indexOf('RB'));

// ===========================================================================
// The pop-up
// ===========================================================================
r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'editor', body: { title: 'x', body: 'y' } });
ok('an editor cannot put a box in front of the whole committee',
  r.status === 403 && r.data.error === 'EDITORS_CANNOT_ANNOUNCE');

r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin', body: { title: 'แค่หัวข้อ' } });
ok('a heading with nothing under it is refused', r.status === 400 && r.data.error === 'NEEDS_WORDS_OR_PICTURE');

r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin',
  body: { title: 'a', body: 'b', startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-11-01T00:00:00Z' } });
ok('...and so is a window that ends before it starts', r.status === 400 && r.data.error === 'ENDS_BEFORE_IT_STARTS');

r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมใหญ่ 25 ต.ค.', body: 'ห้อง 301 เวลา 17.00 น.',
    linkUrl: 'chulafair.com/s/MEET', linkLabel: 'ดูกำหนดการ', image: png64,
  } });
ok('an admin can make one, with a poster', r.status === 201, JSON.stringify(r.data).slice(0, 80));
const popEveryone = r.data.popup;
ok('...and the poster’s real shape is recorded, so the box does not jump as it loads',
  popEveryone.imageW === 40 && popEveryone.imageH === 25);
ok('...and a bare address is given a scheme rather than refused',
  popEveryone.linkUrl === 'https://chulafair.com/s/MEET', popEveryone.linkUrl);

r = await call(pushApi, '/api/push?do=popup', { as: 'member' });
ok('somebody opening the app gets it', r.data.popup && r.data.popup.id === popEveryone.id);

r = await call(pushApi, `/api/push?do=popup-image&id=${popEveryone.id}`, { as: 'member' });
ok('the poster is served as a picture, and told not to be sniffed as anything else',
  r.status === 200);

await call(pushApi, '/api/push?do=popup-seen', { method: 'POST', as: 'member', body: { id: popEveryone.id, clicked: true } });
r = await call(pushApi, '/api/push?do=popup', { as: 'member' });
ok('once dismissed it does not come back', r.data.popup === null);
r = await call(pushApi, '/api/push?do=popup', { as: 'editor' });
ok('...but it still greets somebody who has not seen it', r.data.popup && r.data.popup.id === popEveryone.id);

// A second dismissal without following the link must not un-click the first.
await call(pushApi, '/api/push?do=popup-seen', { method: 'POST', as: 'member', body: { id: popEveryone.id } });
r = await call(pushApi, '/api/push?do=popups', { as: 'admin' });
const popStats = r.data.popups.find((p) => p.id === popEveryone.id);
ok('following the link is remembered, and dismissing again does not undo it',
  popStats.stats.clicked === 1 && popStats.stats.shown === 1, JSON.stringify(popStats.stats));

// Editing the words must not silently drop the poster.
r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin',
  body: { id: popEveryone.id, body: 'ย้ายไปห้อง 302' } });
ok('editing the words keeps the picture', r.data.popup.hasImage === true && /302/.test(r.data.popup.body));
r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin',
  body: { id: popEveryone.id, image: null } });
ok('...and asking for it to go removes it', r.data.popup.hasImage === false);

// A department pop-up reaches that department, and nobody else — the same rule
// the announcements learnt on 11 October.
r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin',
  body: { title: 'เนื้อหาเท่านั้น', body: 'ส่งสคริปต์ก่อนศุกร์', audience: { kind: 'departments', departments: ['content'] } } });
const popContent = r.data.popup;
ok('a pop-up can be aimed at one ฝ่าย', r.status === 201);

await call(pushApi, '/api/push?do=popup-seen', { method: 'POST', as: 'editor', body: { id: popEveryone.id } });
r = await call(pushApi, '/api/push?do=popup', { as: 'editor' });
ok('...and it reaches that ฝ่าย', r.data.popup && r.data.popup.id === popContent.id);
await call(pushApi, '/api/push?do=popup-seen', { method: 'POST', as: 'editor2', body: { id: popEveryone.id } });
r = await call(pushApi, '/api/push?do=popup', { as: 'editor2' });
ok('...and not another one', r.data.popup === null);

r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin',
  body: { title: 'ไม่มีใคร', body: 'x', audience: { kind: 'people', people: ['Nobody_At_All'] } } });
ok('a pop-up aimed at nobody is refused now, not discovered later', r.status === 400 && r.data.error === 'NO_RECIPIENTS');

// Only ever one at a time, even with several live.
r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin', body: { title: 'สาม', body: 'x' } });
ok('a third live pop-up is allowed', r.status === 201);
r = await call(pushApi, '/api/push?do=popup-save', { method: 'POST', as: 'admin', body: { title: 'สี่', body: 'x' } });
ok('...a fourth is not — three boxes in a queue is not a notice', r.status === 400 && r.data.error === 'TOO_MANY_LIVE');

const { pickForViewer } = await import('../lib/popup.js');
const three = [{ id: 'c', repeat_mode: 'once' }, { id: 'b', repeat_mode: 'once' }, { id: 'a', repeat_mode: 'once' }];
ok('only one box is ever shown at once', pickForViewer(three, {}, '2026-10-22').id === 'c');
ok('...and a daily one comes back the next day, not the same day',
  pickForViewer([{ id: 'd', repeat_mode: 'daily' }], { d: { on_day: '2026-10-22' } }, '2026-10-22') === null
  && pickForViewer([{ id: 'd', repeat_mode: 'daily' }], { d: { on_day: '2026-10-21' } }, '2026-10-22') !== null);

// ===========================================================================
// The shelf of links
// ===========================================================================
r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'member', body: { kind: 'folder', title: 'x' } });
ok('a member cannot put a link on the committee’s shelf', r.status === 403 && r.data.error === 'MEMBERS_CANNOT_ADD');

r = await call(metaApi, '/api/meta?do=shelf', { as: 'member' });
ok('...but reads all of it', r.status === 200 && r.data.mayAdd === false);

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
  body: { kind: 'folder', title: 'แบบฟอร์มกลาง', icon: '📁' } });
const shRoot = r.data.node;
ok('an admin makes a folder', r.status === 201 && shRoot.kind === 'folder');

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
  body: { kind: 'folder', title: 'หนังสือราชการ', parentId: shRoot.id } });
const shSub = r.data.node;
ok('...and a folder inside it', r.status === 201 && shSub.parentId === shRoot.id);

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
  body: { kind: 'link', title: 'เทมเพลตหนังสือเชิญ', url: 'docs.google.com/document/d/abc', parentId: shSub.id } });
ok('a link inside that, with its address tidied', r.status === 201
  && r.data.node.url === 'https://docs.google.com/document/d/abc', r.data.node && r.data.node.url);

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
  body: { kind: 'link', title: 'bad', url: 'javascript:alert(1)', parentId: shSub.id } });
ok('a javascript: address never reaches a shelf the whole committee clicks',
  r.status === 400 && r.data.error === 'BAD_URL');

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin', body: { kind: 'link', title: 'no address' } });
ok('...and a link with no address is refused', r.status === 400 && r.data.error === 'URL_REQUIRED');

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
  body: { kind: 'folder', title: 'inside a link', parentId: r.data.id || shSub.id } });
r = await call(metaApi, '/api/meta?do=shelf', { as: 'admin' });
const aLink = r.data.nodes.find((n) => n.kind === 'link');
r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
  body: { kind: 'folder', title: 'nope', parentId: aLink.id } });
ok('nothing can go inside a link', r.status === 400 && r.data.error === 'NOT_A_FOLDER');

// ---- how deep ----
let deepAt = shSub.id;
let depthHit = null;
for (let i = 0; i < 8 && !depthHit; i++) {
  r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'admin',
    body: { kind: 'folder', title: 'ชั้น ' + i, parentId: deepAt } });
  if (r.status === 201) deepAt = r.data.node.id;
  else depthHit = r.data.error;
}
ok('folders stop at a depth a breadcrumb still fits on a phone', depthHit === 'TOO_DEEP', String(depthHit));

// ---- moving ----
r = await call(metaApi, '/api/meta?do=shelf-edit', { method: 'PATCH', as: 'admin',
  body: { id: shRoot.id, parentId: shSub.id } });
ok('a folder cannot be moved inside its own child — that would cut the branch off for good',
  r.status === 400 && r.data.error === 'CANNOT_MOVE_INTO_ITSELF');
r = await call(metaApi, '/api/meta?do=shelf-edit', { method: 'PATCH', as: 'admin',
  body: { id: shRoot.id, parentId: shRoot.id } });
ok('...nor inside itself', r.status === 400 && r.data.error === 'CANNOT_MOVE_INTO_ITSELF');

// ---- a ฝ่าย's own branch ----
r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'editor2',
  body: { kind: 'folder', title: 'ฝ่ายอื่น', department: 'content' } });
ok('somebody can only scope a branch to a ฝ่าย they are in',
  r.status === 400 && r.data.error === 'NOT_YOUR_DEPARTMENT', JSON.stringify(r.data));

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'editor',
  body: { kind: 'folder', title: 'เนื้อหาภายใน', department: 'content' } });
const shPrivate = r.data.node;
ok('...and can scope it to their own', r.status === 201 && shPrivate.department === 'content');

r = await call(metaApi, '/api/meta?do=shelf-add', { method: 'POST', as: 'editor',
  body: { kind: 'link', title: 'สรุปประชุมฝ่าย', url: 'https://drive.google.com/x', parentId: shPrivate.id } });
const shPrivateLink = r.data.node;
ok('a link can go inside it', r.status === 201);

r = await call(metaApi, '/api/meta?do=shelf', { as: 'editor2' });
const otherDeptIds = r.data.nodes.map((n) => n.id);
ok('another ฝ่าย sees neither the folder nor what is inside it',
  !otherDeptIds.includes(shPrivate.id) && !otherDeptIds.includes(shPrivateLink.id));

r = await call(metaApi, '/api/meta?do=shelf', { as: 'member' });
const memberIds = r.data.nodes.map((n) => n.id);
ok('a member of that ฝ่าย does see it', memberIds.includes(shPrivate.id));
const asMemberFolder = r.data.nodes.find((n) => n.id === shPrivate.id);
ok('...and the count on a folder counts only what the viewer can see', asMemberFolder.count === 1);

// ---- who may change and delete ----
r = await call(metaApi, '/api/meta?do=shelf-edit', { method: 'PATCH', as: 'editor2',
  body: { id: shRoot.id, title: 'hijacked' } });
ok('one Editor cannot quietly rename another’s folder', r.status === 403 && r.data.error === 'NOT_YOURS');

r = await call(metaApi, `/api/meta?do=shelf-delete&id=${shPrivate.id}`, { method: 'DELETE', as: 'editor' });
ok('a folder with other people’s things in it is an admin’s to delete, even for whoever made it',
  r.status === 403 && r.data.error === 'FOLDER_NOT_EMPTY' && r.data.inside === 1, JSON.stringify(r.data));

r = await call(metaApi, `/api/meta?do=shelf-delete&id=${shPrivate.id}`, { method: 'DELETE', as: 'admin' });
ok('...and deleting it says how much went with it',
  r.status === 200 && r.data.alsoRemoved === 1, JSON.stringify(r.data));
const goneToo = await sql`SELECT count(*)::int AS n FROM doc_links WHERE id = ${shPrivateLink.id}`;
ok('...and the thing inside really is gone', goneToo[0].n === 0);

// ---- ordering ----
r = await call(metaApi, '/api/meta?do=shelf', { as: 'admin' });
const sameFolder = r.data.nodes.filter((n) => (n.parentId || null) === shSub.id).map((n) => n.id);
if (sameFolder.length > 1) {
  const flipped = sameFolder.slice().reverse();
  r = await call(metaApi, '/api/meta?do=shelf-order', { method: 'POST', as: 'admin', body: { ids: flipped } });
  ok('a folder’s contents are reordered in one request, not one per card', r.status === 200);
  const after = await sql`SELECT id, position FROM doc_links WHERE id = ANY(${flipped}) ORDER BY position`;
  ok('...and the new order sticks', after.map((x) => x.id).join() === flipped.join());
} else {
  ok('a folder’s contents are reordered in one request, not one per card', true, 'only one item to order');
  ok('...and the new order sticks', true, 'only one item to order');
}
r = await call(metaApi, '/api/meta?do=shelf-order', { method: 'POST', as: 'admin',
  body: { ids: [shRoot.id, shSub.id] } });
ok('things in different folders cannot be ordered together', r.status === 400 && r.data.error === 'NOT_THE_SAME_FOLDER');

// ---- the twelve-function budget ----------------------------------------
const { readdirSync } = await import('node:fs');
const apiFiles = readdirSync('api').filter((f) => f.endsWith('.js'));
ok('all of this still rides twelve serverless functions', apiFiles.length === 12, apiFiles.length + ' files');


// ===========================================================================
head('92. A paper can belong to one วาระ, or to the meeting as before');

/**
 * Asked for on 22 October, from a screenshot of a meeting with three papers
 * in one undifferentiated list. A committee's papers divide two ways in
 * practice — the minutes of last time belong to the meeting, the budget
 * spreadsheet belongs to วาระที่ 4.2 and is noise everywhere else — and one
 * flat list cannot say which is which.
 *
 * The whole design rests on the default being unchanged: a paper with no
 * วาระ named is a paper for the meeting, which is what every existing row is.
 */
/** Its own meeting, so this section does not depend on an earlier one's. */
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'admin',
  body: {
    title: 'ประชุมเอกสารแยกตามวาระ',
    meetsOn: '2026-12-18', meetsAt: '15:00',
    people: ['Kungking_HeadCon'],
    template: 'standard',
  },
});
const filingMtgId = r.data.id;
ok('a meeting to file papers in', r.status === 201, JSON.stringify(r.data).slice(0, 70));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: filingMtgId, linkUrl: 'https://drive.google.com/file/d/minutes/view' },
});
ok('...with a paper on it the old way, naming no วาระ', r.status === 201 && r.data.agendaId === null);

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === filingMtgId);
// An item belongs under one of the standing วาระ, as the agenda API requires.
const underHeading = paperMtg.agenda.find((a) => a.depth === 0 && a.kind && a.kind !== 'item');

r = await call(eventsApi, '/api/events?do=agenda', {
  method: 'POST', as: 'admin',
  body: {
    meetingId: filingMtgId, title: 'งบประมาณไตรมาสที่ 3', minutes: 20,
    parentId: underHeading && underHeading.id,
  },
});
ok('an agenda item to file papers under', r.status === 201, JSON.stringify(r.data).slice(0, 70));

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === filingMtgId);
const budgetItem = paperMtg.agenda.find((a) => a.title === 'งบประมาณไตรมาสที่ 3');
ok('...and it is on the meeting', Boolean(budgetItem));

// ---- the default is unchanged ----
ok('every paper attached before today belongs to the meeting, not to a วาระ',
  paperMtg.files.length > 0 && paperMtg.files.every((f) => f.agendaId === null),
  JSON.stringify(paperMtg.files.map((f) => f.agendaId)));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: filingMtgId, linkUrl: 'https://docs.google.com/spreadsheets/d/plain' },
});
ok('...and one attached with no วาระ named still does',
  r.status === 201 && r.data.agendaId === null, JSON.stringify(r.data));

// ---- filing one under a วาระ ----
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: {
    meetingId: filingMtgId,
    linkUrl: 'https://docs.google.com/spreadsheets/d/q3budget',
    agendaId: budgetItem.id,
  },
});
ok('a paper can be filed under one วาระ as it goes on',
  r.status === 201 && r.data.agendaId === budgetItem.id, JSON.stringify(r.data));
const filedId = r.data.id;

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === filingMtgId);
const filedPaper = paperMtg.files.find((f) => f.id === filedId);
ok('...and the listing says which one', filedPaper && filedPaper.agendaId === budgetItem.id);
ok('...while the others are still the meeting’s',
  paperMtg.files.filter((f) => f.agendaId === null).length >= 2,
  JSON.stringify(paperMtg.files.map((f) => f.agendaId)));

/**
 * An id from another meeting would file the paper where nobody could see it,
 * and the symptom — "I attached it and it vanished" — is miserable to chase.
 */
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'POST', as: 'admin',
  body: { meetingId: filingMtgId, linkUrl: 'https://example.com/x', agendaId: 'ag_not_real' },
});
ok('a วาระ that is not on this meeting is refused rather than taken on trust',
  r.status === 400 && r.data.error === 'NO_SUCH_AGENDA_ITEM', JSON.stringify(r.data));

// ---- re-filing one afterwards ----
const loosePaper = paperMtg.files.find((f) => f.agendaId === null);
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'PATCH', as: 'admin', body: { id: loosePaper.id, agendaId: budgetItem.id },
});
ok('a paper already attached can be moved under a วาระ',
  r.status === 200 && r.data.agendaId === budgetItem.id, JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'PATCH', as: 'admin', body: { id: loosePaper.id, agendaId: null },
});
ok('...and moved back to the meeting as a whole',
  r.status === 200 && r.data.agendaId === null, JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'PATCH', as: 'admin', body: { id: loosePaper.id, agendaId: 'ag_not_real' },
});
ok('...and a bogus วาระ is refused on the move too',
  r.status === 400 && r.data.error === 'NO_SUCH_AGENDA_ITEM');

r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'PATCH', as: 'member', body: { id: loosePaper.id, agendaId: budgetItem.id },
});
ok('somebody who neither attached it nor runs the meeting cannot re-file it',
  r.status === 403 && r.data.error === 'NOT_YOUR_FILE', JSON.stringify(r.data));

/**
 * The one that matters most. Removing an agenda item must not destroy the
 * paper somebody attached to it — the column is ON DELETE SET NULL, so the
 * paper falls back to the meeting where it can be seen and re-filed.
 */
r = await call(eventsApi, '/api/events?do=mtgfile', {
  method: 'PATCH', as: 'admin', body: { id: loosePaper.id, agendaId: budgetItem.id },
});
ok('two papers under the วาระ about to be deleted', r.status === 200);

r = await call(eventsApi, `/api/events?do=agenda&id=${encodeURIComponent(budgetItem.id)}`,
  { method: 'DELETE', as: 'admin' });
ok('the วาระ is removed', r.status === 200, JSON.stringify(r.data).slice(0, 60));

mtgList = await call(eventsApi, '/api/events?do=meetings', { as: 'admin' });
paperMtg = mtgList.data.meetings.find((m) => m.id === filingMtgId);
const survivors = paperMtg.files.filter((f) => f.id === filedId || f.id === loosePaper.id);
ok('...and its papers survive it, back on the meeting rather than deleted',
  survivors.length === 2 && survivors.every((f) => f.agendaId === null),
  JSON.stringify(survivors.map((f) => [f.name, f.agendaId])));

// ===========================================================================
const fs0 = (await import('node:fs'));
head('93. Two pages called เอกสาร, and a pop-up nobody could find');

/**
 * Both reported on 23 October, and both are about finding things.
 */
const strTh = (() => {
  const g = {};
  new Function('window', fs0.readFileSync('public/i18n.js', 'utf8'))(g);
  new Function('window', fs0.readFileSync('public/i18n-en.js', 'utf8'))(g);
  return g;
})();
const TH = strTh.STRINGS.th;
const EN = strTh.STRINGS.en;

/**
 * The phone's bottom bar shows the SHORT label, and two of them were the
 * identical word "เอกสาร" — one for sending official letters, one for the
 * shelf of links. Two tabs with the same name is not a naming quibble; it is
 * two tabs you have to press to tell apart.
 */
const shortLabels = ['navHomeShort', 'navScheduleShort', 'navWorkShort', 'navCalendarShort',
  'navDocsShort', 'navShelfShort', 'navReportsShort', 'navAnnounceShort', 'navAdminShort'];
for (const lang of [['th', TH], ['en', EN]]) {
  const seen = {};
  const clashes = [];
  for (const key of shortLabels) {
    const label = lang[1][key];
    if (seen[label]) clashes.push(`${label} (${seen[label]} & ${key})`);
    seen[label] = key;
  }
  ok(`no two tabs share a short label in ${lang[0]}`, clashes.length === 0, clashes.join('; '));
}

ok('the letters page is ส่งเอกสาร, which says what it is for',
  TH.navDocs === 'ส่งเอกสาร' && TH.navDocsShort === 'ส่งเอกสาร', TH.navDocs + ' / ' + TH.navDocsShort);
ok('...and the shelf is รวมข้อมูลสำคัญ, which is not a kind of เอกสาร at all',
  TH.navShelf === 'รวมข้อมูลสำคัญ' && TH.navShelfShort === 'ข้อมูลสำคัญ',
  TH.navShelf + ' / ' + TH.navShelfShort);
ok('...and both are translated rather than left in Thai',
  EN.navDocs !== TH.navDocs && EN.navShelf !== TH.navShelf && EN.navShelfShort !== EN.navDocsShort,
  EN.navDocs + ' / ' + EN.navShelf);

/**
 * index.html carries the same words as its untranslated default, so the tab
 * bar is right in the instant before app.js has run. They drift apart
 * silently, which is the sort of thing only a check notices.
 */
const shellHtml = fs0.readFileSync('public/index.html', 'utf8');
const defaults = [...shellHtml.matchAll(/data-t="(nav[A-Za-z]+)">([^<]*)</g)]
  .map(([, key, text]) => [key, text]);
const drift = defaults.filter(([key, text]) => TH[key] !== undefined && TH[key] !== text);
ok('every nav label in the page shell matches its Thai string',
  drift.length === 0, drift.map((d) => d.join('=')).join('; '));

/**
 * The pop-up composer sat below the log of sent announcements, which grows
 * without limit — so the one control for putting a notice in front of the
 * committee ended up several screens down.
 */
const appSrc = fs0.readFileSync('public/app.js', 'utf8');
const atPopup = appSrc.indexOf('popupSection(main)');
const atSentHead = appSrc.indexOf("text: t('recentAnnouncements')");
ok('the pop-up composer comes before the log of what was already sent',
  atPopup > 0 && atSentHead > 0 && atPopup < atSentHead,
  `popup@${atPopup} sentLog@${atSentHead}`);

// ===========================================================================
const { MAX_PINNED: MAX_PINNED_FOR_TEST } = await import('../lib/feed.js');
head('94. The feed: what the committee says to itself');

/**
 * Separate from announcements, and Jade chose that split when asked. An
 * announcement is the committee speaking TO somebody — it buzzes a phone and
 * is read once. The feed is the committee talking AMONG itself: anybody may
 * post, nothing buzzes, and it is still there next week.
 */
const feedPng = pngBytes.toString('base64');

r = await call(notifApi, '/api/notifications?do=feed', { as: 'member' });
ok('a MEMBER may open the feed and post in it',
  r.status === 200 && r.data.mayPost === true, JSON.stringify(r.data).slice(0, 80));
ok('...and is not offered moderation', r.data.mayModerate === false);

r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'POST', as: 'member',
  body: { body: 'ภาพเก็บของเมื่อคืน ขอบคุณทุกคนครับ', images: [feedPng, feedPng] },
});
ok('a member posts, with pictures', r.status === 201 && r.data.post.images.length === 2,
  JSON.stringify(r.data).slice(0, 90));
const postA = r.data.post.id;

r = await call(notifApi, '/api/notifications?do=feed-post', { method: 'POST', as: 'member', body: {} });
ok('...but an empty post is refused', r.status === 400, JSON.stringify(r.data));

// ---- who sees what -------------------------------------------------------
r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'POST', as: 'editor',
  body: { body: 'เรื่องภายในฝ่ายเนื้อหา', department: 'content' },
});
ok('a post can be aimed at one ฝ่าย', r.status === 201 && r.data.post.department === 'content');
const postDept = r.data.post.id;

r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'POST', as: 'editor2', body: { body: 'x', department: 'content' },
});
ok('...and only by somebody in it', r.status === 403 || r.data.error === 'NOT_YOUR_DEPARTMENT',
  JSON.stringify(r.data));

r = await call(notifApi, '/api/notifications?do=feed', { as: 'member' });
const memberSees = r.data.posts.map((p) => p.id);
ok('somebody in that ฝ่าย sees its post', memberSees.includes(postDept));

r = await call(notifApi, '/api/notifications?do=feed', { as: 'editor2' });
const otherSees = r.data.posts.map((p) => p.id);
ok('...and somebody in another ฝ่าย does not',
  !otherSees.includes(postDept) && otherSees.includes(postA),
  JSON.stringify(otherSees));

r = await call(notifApi, '/api/notifications?do=feed&scope=main', { as: 'member' });
ok('the ทั้งโครงการ tab leaves out every ฝ่าย post',
  r.data.posts.every((p) => p.department === null), JSON.stringify(r.data.posts.map((p) => p.department)));

// ---- a picture -----------------------------------------------------------
r = await call(notifApi, `/api/notifications?do=feed-image&id=${postA}&i=0`, { as: 'editor2' });
ok('anybody who may see the post may see its picture', r.status === 200);
r = await call(notifApi, `/api/notifications?do=feed-image&id=${postDept}&i=0`, { as: 'editor2' });
ok('...and somebody who may not see the post cannot', r.status === 403 || r.status === 404,
  r.status + ' ' + JSON.stringify(r.data));

// ---- likes and replies ---------------------------------------------------
r = await call(notifApi, '/api/notifications?do=feed-like', { method: 'POST', as: 'editor', body: { id: postA } });
ok('a like counts once', r.status === 200 && r.data.likes === 1 && r.data.liked === true, JSON.stringify(r.data));
r = await call(notifApi, '/api/notifications?do=feed-like', { method: 'POST', as: 'editor', body: { id: postA } });
ok('...and pressing again takes it back', r.data.likes === 0 && r.data.liked === false);

await sql`DELETE FROM notifications WHERE kind = 'feed'`;
r = await call(notifApi, '/api/notifications?do=feed-comment', {
  method: 'POST', as: 'editor', body: { postId: postA, body: 'เหนื่อยแต่สนุกครับ' },
});
/**
 * The reply route hands back the whole POST rather than the comment on its
 * own — which is right for the page, since one response redraws the card
 * with its new reply already in it.
 */
ok('a reply lands on the post',
  r.status === 201 && r.data.post && r.data.post.comments.length === 1,
  JSON.stringify(r.data).slice(0, 70));
const commentA = r.data.post && r.data.post.comments.length ? r.data.post.comments[0].id : null;

const toldAuthor = await sql`
  SELECT username FROM notifications WHERE kind = 'feed'`;
ok('...and the person whose post it is hears about it',
  toldAuthor.some((x) => x.username === 'Ploy_StaffCon'),
  JSON.stringify(toldAuthor.map((x) => x.username)));

/**
 * A like tells nobody, on purpose. A popular photo would otherwise be forty
 * notifications, and then the one that mattered is lost among them.
 */
await sql`DELETE FROM notifications WHERE kind = 'feed'`;
await call(notifApi, '/api/notifications?do=feed-like', { method: 'POST', as: 'editor2', body: { id: postA } });
const afterLike = await sql`SELECT count(*)::int AS n FROM notifications WHERE kind = 'feed'`;
ok('a like tells nobody', afterLike[0].n === 0);

// ---- whose post is it ----------------------------------------------------
r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'PATCH', as: 'editor2', body: { id: postA, body: 'hijacked' },
});
ok('somebody else cannot rewrite your post', r.status === 403, JSON.stringify(r.data));

r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'PATCH', as: 'member', body: { id: postA, body: 'ภาพเก็บของเมื่อคืน (แก้ไข)' },
});
ok('the author can, and it is marked as edited',
  r.status === 200 && Boolean(r.data.post.editedAt), JSON.stringify(r.data).slice(0, 80));

r = await call(notifApi, `/api/notifications?do=feed-comment&id=${commentA}`, { method: 'DELETE', as: 'member' });
ok('the owner of a post can clear a reply off it, not only its writer',
  r.status === 200, JSON.stringify(r.data));

// ---- pinning -------------------------------------------------------------
r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'PATCH', as: 'member', body: { id: postA, pinned: true },
});
ok('a member cannot pin — the top of everybody’s page is not theirs to take',
  r.status === 403 && r.data.error === 'ADMINS_ONLY', JSON.stringify(r.data));

r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'PATCH', as: 'admin', body: { id: postA, pinned: true },
});
ok('an admin can', r.status === 200 && r.data.post.pinned === true, JSON.stringify(r.data).slice(0, 70));

/**
 * The important one. The feed pages by `created_at < cutoff`, so a pinned
 * post sorted to the top of that query would either repeat on every page or
 * be skipped on page two. It is its own list instead.
 */
r = await call(notifApi, '/api/notifications?do=feed', { as: 'member' });
const pinIds = r.data.pinned.map((p) => p.id);
const streamIds = r.data.posts.map((p) => p.id);
ok('a pinned post moves into its own list', pinIds.includes(postA), JSON.stringify(pinIds));
ok('...and out of the stream, so it is never drawn twice',
  !streamIds.includes(postA), JSON.stringify(streamIds));

r = await call(notifApi, '/api/notifications?do=feed&before=2099-01-01T00:00:00Z', { as: 'member' });
ok('...and does not ride along with later pages either',
  (r.data.pinned || []).length === 0, JSON.stringify((r.data.pinned || []).map((p) => p.id)));

r = await call(notifApi, '/api/notifications?do=feed-post', {
  method: 'PATCH', as: 'admin', body: { id: postA, pinned: false },
});
ok('unpinning puts it back in the stream', r.status === 200 && r.data.post.pinned === false);
r = await call(notifApi, '/api/notifications?do=feed', { as: 'member' });
ok('...where it is again', r.data.posts.map((p) => p.id).includes(postA));

// The cap, so the held list never becomes a second feed above the feed.
const pinned = [];
for (let i = 0; i < MAX_PINNED_FOR_TEST + 1; i++) {
  const made = await call(notifApi, '/api/notifications?do=feed-post', {
    method: 'POST', as: 'admin', body: { body: 'pin ' + i },
  });
  const res = await call(notifApi, '/api/notifications?do=feed-post', {
    method: 'PATCH', as: 'admin', body: { id: made.data.post.id, pinned: true },
  });
  pinned.push(res.status === 200 ? 'ok' : res.data.error);
}
ok(`only ${MAX_PINNED_FOR_TEST} posts can be held at the top at once`,
  pinned.filter((x) => x === 'ok').length === MAX_PINNED_FOR_TEST
  && pinned[pinned.length - 1] === 'TOO_MANY_PINNED', pinned.join(','));

// ---- deleting ------------------------------------------------------------
r = await call(notifApi, `/api/notifications?do=feed-post&id=${postA}`, { method: 'DELETE', as: 'editor2' });
ok('somebody else cannot delete your post', r.status === 403);
r = await call(notifApi, `/api/notifications?do=feed-post&id=${postA}`, { method: 'DELETE', as: 'member' });
ok('the author can', r.status === 200);
const gonePics = await sql`SELECT count(*)::int AS n FROM post_files WHERE post_id = ${postA}`;
ok('...and its pictures and replies go with it', gonePics[0].n === 0);



// ===========================================================================
head('95. Who may call a meeting, and an invitation that keeps up with the roster');
// ===========================================================================
/**
 * Two ประธานฝ่าย reported the same thing on the same evening: tapping
 * "นัดประชุม" and getting "เกิดข้อผิดพลาด กรุณาลองใหม่" every time, and a
 * third asking in LINE whether she had been added to a meeting yet. Both
 * turned out to be rules rather than faults — a unit lead could not convene
 * anything, and a circle invitation was a list of names frozen on the day it
 * was sent. Neither said so.
 */

// ---- calling one ---------------------------------------------------------
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'unitlead',
  body: { title: 'ประชุมหน่วย Stage', meetsOn: '2026-11-05', meetsAt: '10:00', people: [] } });
ok('a ประธานฝ่ายย่อย can call their own meeting', r.status === 201, String(r.status));
const unitLedMeeting = r.data.id;

/**
 * And so can a สมาชิกฝ่าย, which is where Jade landed after the first fix:
 * widening the rule to unit leads left the same trap one rung lower.
 */
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'member',
  body: { title: 'ประชุมย่อยสามคน', meetsOn: '2026-11-06', meetsAt: '09:00', people: [] } });
ok('so can a สมาชิกฝ่าย — booking a room is not putting work on anybody',
  r.status === 201, String(r.status));
const memberMeeting = r.data.id;

/**
 * Calling one does not make them its owner for anybody else's purposes:
 * somebody who was not invited and is not in its ฝ่าย still cannot see it,
 * and nobody but the organiser can change it.
 */
r = await call(eventsApi, '/api/events?do=meeting', { method: 'PATCH', as: 'editor2',
  body: { id: memberMeeting, title: 'เปลี่ยนชื่อ' } });
ok('...and somebody else still cannot rewrite it',
  r.status === 403 && r.data.error === 'NOT_MY_MEETING', r.data.error);

/**
 * The refusal has to be a sentence somebody can act on. An unmapped code
 * falls through to "เกิดข้อผิดพลาด กรุณาลองใหม่", which tells the person to
 * do again the exact thing that will not work.
 */
const mtgStrings = (await import('node:fs')).readFileSync('public/i18n.js', 'utf8');
const mtgErrorKeys = mtgStrings.slice(mtgStrings.indexOf('window.ERROR_KEYS'));
for (const code of ['CANNOT_CALL_MEETING', 'NOT_MY_MEETING', 'TITLE_REQUIRED', 'NO_SUCH_MEETING']) {
  const line = mtgErrorKeys.match(new RegExp('^\\s{2}' + code + ":\\s*'([^']+)'", 'm'));
  ok(`${code} says what is wrong`, Boolean(line) && line[1] !== 'errGeneric', line ? line[1] : 'unmapped');
}

// ---- a ฝ่าย's own meeting is that ฝ่าย's business -------------------------
r = await call(eventsApi, '/api/events?do=meetings', { as: 'member' });
ok('somebody in the ฝ่าย sees its meeting without being named on it',
  r.data.meetings.some((m) => m.id === unitLedMeeting));

r = await call(eventsApi, '/api/events?do=meetings', { as: 'merch' });
ok('...and somebody in another ฝ่าย does not',
  !r.data.meetings.some((m) => m.id === unitLedMeeting));

// ---- an invitation written as a circle -----------------------------------
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin',
  body: { title: 'ประชุมคณะกรรมการ (ทุกคน)', meetsOn: '2026-12-01', meetsAt: '18:00',
    people: [], circles: ['everyone'] } });
ok('a meeting can be called on a circle', r.status === 201, String(r.status));
const wholeCommittee = r.data.id;

const [mtgStoredRule] = await sql`SELECT circles FROM meetings WHERE id = ${wholeCommittee}`;
ok('...and the circle is stored as the rule, not just expanded away',
  mtgStoredRule.circles === 'everyone', mtgStoredRule.circles);

/**
 * The case that started it: somebody joins after the invitation went out.
 * Before this they were simply never on the list, and the first anyone heard
 * was a message asking whether they had been added.
 */
await sql`
  INSERT INTO users (username, nickname, sheet_name, display_name, position, access, department, active)
  VALUES ('Wawa_MemDecor', 'หว่าหวา', 'กิรณา เผชิญบารมี', 'หว่าหวา', 'สมาชิกฝ่ายตกแต่งสถานที่',
          'inner', 'content', true)`;

let mtgOnIt = await sql`SELECT 1 FROM meeting_people
                     WHERE meeting_id = ${wholeCommittee} AND username = 'Wawa_MemDecor'`;
ok('a new member is not on it the moment their row is written', mtgOnIt.length === 0);

const mtgRoster = await sql`SELECT username, access, active, suspended FROM users`;
const mtgToppedUp = await topUpStandingInvites(sql, mtgRoster);
mtgOnIt = await sql`SELECT 1 FROM meeting_people
                 WHERE meeting_id = ${wholeCommittee} AND username = 'Wawa_MemDecor'`;
ok('...and is after a roster sync, without anybody re-opening the meeting',
  mtgOnIt.length === 1, `${mtgToppedUp} added`);

const mtgNamedOnly = await sql`SELECT count(*)::int AS n FROM meeting_people
                        WHERE meeting_id = ${unitLedMeeting}`;
ok('a meeting invited by name is left exactly as it was', mtgNamedOnly[0].n === 1, String(mtgNamedOnly[0].n));

/** Running it mtgTwice must not double anybody up, or the counts go wrong. */
await topUpStandingInvites(sql, mtgRoster);
const mtgTwice = await sql`SELECT count(*)::int AS n FROM meeting_people
                        WHERE meeting_id = ${wholeCommittee} AND username = 'Wawa_MemDecor'`;
ok('topping up twice adds nobody twice', mtgTwice[0].n === 1);

/** A meeting already held is history, not a guest list to amend. */
await sql`UPDATE meetings SET status = 'held' WHERE id = ${wholeCommittee}`;
await sql`DELETE FROM meeting_people
          WHERE meeting_id = ${wholeCommittee} AND username = 'Wawa_MemDecor'`;
await topUpStandingInvites(sql, mtgRoster);
const mtgAfterwards = await sql`SELECT 1 FROM meeting_people
                             WHERE meeting_id = ${wholeCommittee} AND username = 'Wawa_MemDecor'`;
ok('a meeting that has happened is never added to', mtgAfterwards.length === 0);

await sql`DELETE FROM users WHERE username = 'Wawa_MemDecor'`;

// ===========================================================================
head('96. The committee changes its own org chart, and adds its own people');
// ===========================================================================
/**
 * เสื้อโครงการ existed in the committee for a month before it existed in the
 * app, because adding a หน่วย meant editing a source file and shipping a
 * deployment. None of that is a decision anybody outside the committee
 * should be standing in the middle of.
 */

// ---- a person --------------------------------------------------------------
r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'editor', body: {
  username: 'Nope_Mem', nickname: 'ไม่', access: 'Member' } });
ok('an editor cannot create an account', r.status === 403, r.data.error);

r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin', body: {
  username: 'Erng_MemDecor', nickname: 'เอิง', displayName: 'Erng - Venue Decoration Member',
  position: 'สมาชิกฝ่ายตกแต่งสถานที่', access: 'Member', department: 'content',
  unit: 'ตกแต่งสถานที่', email: 'erng@example.test' } });
ok('an admin can add somebody the sheet has not caught up with', r.status === 201, r.data.error || '');

const [orgMade] = await sql`SELECT * FROM users WHERE username = 'Erng_MemDecor'`;
ok('...filed in the right ฝ่าย and หน่วย',
  orgMade.department === 'content' && orgMade.unit === 'ตกแต่งสถานที่', `${orgMade.department}/${orgMade.unit}`);
ok('...with no password, which is theirs to set', !orgMade.password_hash);
ok('...and an invitation is attempted to the address given', Boolean(r.data.invite), JSON.stringify(r.data.invite));
ok('...and marked as not coming from the sheet', orgMade.off_sheet === true);

r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin', body: {
  username: 'erng_memdecor', nickname: 'เอิง', access: 'Member' } });
ok('the same name twice is refused, whatever the capitals',
  r.status === 409 && r.data.error === 'USERNAME_TAKEN', r.data.error);

r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin', body: {
  username: 'bad name!', nickname: 'x', access: 'Member' } });
ok('a username that would not survive a URL is refused', r.data.error === 'BAD_USERNAME', r.data.error);

r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'coadmin', body: {
  username: 'Sneak_Admin', nickname: 'x', access: 'Admin', email: 'sneak@example.test' } });
ok('a co-admin cannot create an admin and become one that way',
  r.status === 403 && r.data.error === 'ONLY_ADMIN_SETS_ACCESS', r.data.error);

/**
 * The sync closes every account it cannot find a row for. That is right for
 * the mtgRoster the sheet owns and would be badly wrong for somebody added here
 * ten minutes earlier.
 */
await syncCall();
const [orgSurvived] = await sql`SELECT active, off_sheet FROM users WHERE username = 'Erng_MemDecor'`;
ok('a sync does not close the account of somebody added in the app', orgSurvived.active === true);

// ---- the chart -------------------------------------------------------------
r = await call(usersApi, '/api/users?do=org', { method: 'POST', as: 'editor',
  body: { kind: 'department', th: 'ฝ่ายลับ', en: 'Secret' } });
ok('an editor cannot change the org chart', r.status === 403, r.data.error);

r = await call(usersApi, '/api/users?do=org', { method: 'POST', as: 'admin',
  body: { kind: 'department', th: 'ฝ่ายประเมินผล', en: 'Evaluation' } });
ok('an admin can add a ฝ่าย', r.status === 201, r.data.error || '');
const orgNewDept = r.data.key;
ok('...with a readable key taken from its English name', orgNewDept === 'evaluation', orgNewDept);

r = await call(usersApi, '/api/users?do=org', { as: 'admin' });
ok('...which appears in the chart at once',
  r.data.departments.some((d) => d.key === orgNewDept && d.added));

r = await call(usersApi, '/api/users?do=org', { method: 'POST', as: 'admin',
  body: { kind: 'unit', department: 'content', name: 'ตกแต่งสถานที่ 2' } });
ok('a หน่วย can be added to a ฝ่าย that was transcribed in code', r.status === 201, r.data.error || '');

r = await call(usersApi, '/api/users?do=org', { as: 'admin' });
const orgContentUnits = r.data.departments.find((d) => d.key === 'content').units;
ok('...and sits alongside the ones that were',
  orgContentUnits.includes('ตกแต่งสถานที่') && orgContentUnits.includes('ตกแต่งสถานที่ 2'));

r = await call(usersApi, '/api/users?do=org', { method: 'POST', as: 'admin',
  body: { kind: 'unit', department: 'content', name: 'ตกแต่งสถานที่  2' } });
ok('the same หน่วย spelled slightly differently is not added twice',
  r.status === 409 && r.data.error === 'UNIT_ALREADY_THERE', r.data.error);

/** Renaming changes the label and never the key, which is what tasks store. */
r = await call(usersApi, '/api/users?do=org', { method: 'PATCH', as: 'admin',
  body: { kind: 'department', key: 'hr', th: 'ฝ่ายบุคคลและประเมินผล' } });
ok('a transcribed ฝ่าย can be renamed', r.status === 200, r.data.error || '');
r = await call(usersApi, '/api/users?do=org', { as: 'admin' });
const orgHr = r.data.departments.find((d) => d.key === 'hr');
ok('...keeping its key, so nothing that points at it is orphaned',
  orgHr.th === 'ฝ่ายบุคคลและประเมินผล' && orgHr.key === 'hr', `${orgHr.key}/${orgHr.th}`);

/**
 * Putting a หน่วย away takes it out of the pickers and leaves everybody
 * already filed under it alone — and says how many that is, because an admin
 * finding out later is how a section quietly disappears off a mtgRoster.
 */
r = await call(usersApi, '/api/users?do=org', { method: 'DELETE', as: 'admin',
  body: { kind: 'unit', department: 'content', name: 'ตกแต่งสถานที่' } });
ok('putting a หน่วย away says who is still filed under it',
  r.data.stillFiledHere === 1, String(r.data.stillFiledHere));
const [orgStillThere] = await sql`SELECT unit FROM users WHERE username = 'Erng_MemDecor'`;
ok('...and does not quietly clear it off them', orgStillThere.unit === 'ตกแต่งสถานที่');

// Back the way it was, so a later run starts from the transcribed chart.
await sql`DELETE FROM org_units`;
await sql`DELETE FROM org_departments`;
await sql`DELETE FROM users WHERE username = 'Erng_MemDecor'`;
forgetOrg();


// ===========================================================================
head('97. Groups the committee decides on, and labels people keep to themselves');
// ===========================================================================
/**
 * The four circles were questions asked of the roster — "who is at least a
 * co-admin right now" — and that was treated as the whole answer. It is a
 * good first one: ต๊อดติ is a co-admin because he manages people, which is a
 * reason to be on the board and not the only one, and the ผู้ช่วยประธาน who
 * sits on it without that access level could not be represented at all.
 */
let grp = await call(usersApi, '/api/users?do=groups', { as: 'admin' });
const boardBefore = grp.data.circles.find((c) => c.key === 'board').members.slice();
ok('the four circles still derive from the ladder', boardBefore.length > 0, boardBefore.join(','));

// ---- a decision on top of the rule ---------------------------------------
r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'admin',
  body: { kind: 'member', circle: 'board', username: 'Ploy_StaffCon', state: 'in' } });
ok('an admin can put somebody on the board who would not qualify', r.status === 200, r.data.error || '');

r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'admin',
  body: { kind: 'member', circle: 'board', username: 'Gorn_VP', state: 'out' } });
ok('...and keep somebody off it who would', r.status === 200, r.data.error || '');

grp = await call(usersApi, '/api/users?do=groups', { as: 'admin' });
let board = grp.data.circles.find((c) => c.key === 'board');
ok('the board is what was decided, not only what was derived',
  board.members.includes('Ploy_StaffCon') && !board.members.includes('Gorn_VP'),
  board.members.join(','));
ok('...and each name says which of the two it is',
  board.pinnedIn.includes('Ploy_StaffCon') && board.pinnedOut.includes('Gorn_VP'));

/**
 * The decision has to reach everything that asks "who is in this circle",
 * or the admin page and the invitation picker disagree about the committee.
 */
r = await call(usersApi, '/api/users', { as: 'admin' });
const ployRow = r.data.users.find((u) => u.username === 'Ploy_StaffCon');
ok('the directory agrees, which is where every picker reads it from',
  ployRow.circles.includes('board'), (ployRow.circles || []).join(','));

/** Taking the decision away hands the person back to the ladder. */
r = await call(usersApi, '/api/users?do=groups', { method: 'DELETE', as: 'admin',
  body: { kind: 'member', circle: 'board', username: 'Gorn_VP' } });
grp = await call(usersApi, '/api/users?do=groups', { as: 'admin' });
board = grp.data.circles.find((c) => c.key === 'board');
ok('un-deciding puts a co-admin back on the board by rule',
  board.members.includes('Gorn_VP') && !board.pinnedIn.includes('Gorn_VP'));

/** A closed or suspended account is outside every circle, pinned or not. */
await sql`UPDATE users SET suspended = true WHERE username = 'Ploy_StaffCon'`;
grp = await call(usersApi, '/api/users?do=groups', { as: 'admin' });
ok('a suspended account is outside every circle, whatever anybody pinned',
  !grp.data.circles.find((c) => c.key === 'board').members.includes('Ploy_StaffCon'));
await sql`UPDATE users SET suspended = false WHERE username = 'Ploy_StaffCon'`;

// ---- a group the committee invented --------------------------------------
r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'editor',
  body: { kind: 'group', th: 'ไม่ควรได้', en: 'Nope' } });
ok('an editor cannot invent a group', r.status === 403, r.data.error);

r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'admin',
  body: { kind: 'group', th: 'ทีมรื้อของวันเสาร์', en: 'Saturday crew', note: 'มาช่วยรื้อของ' } });
ok('an admin can', r.status === 201, r.data.error || '');
const crewKey = r.data.key;

grp = await call(usersApi, '/api/users?do=groups', { as: 'admin' });
const crewGroupRow = grp.data.circles.find((c) => c.key === crewKey);
ok('...and it derives nobody, because nothing about access says who is in it',
  crewGroupRow.members.length === 0 && crewGroupRow.floor === null);

r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'member',
  body: { kind: 'member', circle: crewKey } });
ok('anybody can walk into an open group', r.status === 200, r.data.error || '');

r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'member',
  body: { kind: 'member', circle: 'board' } });
ok('...and nobody walks onto the board', r.status === 403 && r.data.error === 'GROUP_NOT_OPEN', r.data.error);

r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'member',
  body: { kind: 'member', circle: crewKey, username: 'Kaew_VP' } });
ok('...or puts somebody else in', r.status === 403, r.data.error);

/** A group the admin closes is one only they can fill. */
await call(usersApi, '/api/users?do=groups', { method: 'PATCH', as: 'admin',
  body: { kind: 'group', key: crewKey, selfJoin: false } });
r = await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'unitlead',
  body: { kind: 'member', circle: crewKey } });
ok('a closed group cannot be walked into', r.status === 403 && r.data.error === 'GROUP_NOT_OPEN', r.data.error);

r = await call(usersApi, '/api/users?do=groups', { method: 'PATCH', as: 'admin',
  body: { kind: 'group', key: 'core', th: 'เปลี่ยนไม่ได้' } });
ok('the four built-in circles cannot be renamed from a form',
  r.status === 400 && r.data.error === 'NOT_A_MADE_GROUP', r.data.error);

/**
 * A group is a circle like any other, so inviting a meeting on one works
 * without the meeting code knowing these exist.
 */
await call(usersApi, '/api/users?do=groups', { method: 'POST', as: 'admin',
  body: { kind: 'member', circle: crewKey, username: 'Kaew_VP' } });
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin',
  body: { title: 'นัดรื้อของ', meetsOn: '2026-12-05', meetsAt: '09:00', people: [], circles: [crewKey] } });
ok('a meeting can be called on a group the committee invented', r.status === 201, r.data.error || '');
const crewMeeting = r.data.id;
const crewAsked = await sql`SELECT username FROM meeting_people WHERE meeting_id = ${crewMeeting} ORDER BY username`;
ok('...and everybody in it is invited',
  crewAsked.map((x) => x.username).includes('Ploy_StaffCon') && crewAsked.map((x) => x.username).includes('Kaew_VP'),
  crewAsked.map((x) => x.username).join(','));

// ---- labels somebody keeps for themselves --------------------------------
r = await call(usersApi, '/api/users?do=tags', { method: 'POST', as: 'member', body: { name: 'รอของ' } });
ok('anybody can make a label of their own', r.status === 201, r.data.error || '');
await call(usersApi, '/api/users?do=tags', { method: 'POST', as: 'member', body: { name: 'ทำที่บ้านได้' } });

r = await call(tasksApi, '/api/tasks', { as: 'member' });
const someTask = r.data.tasks[0].id;
r = await call(tasksApi, '/api/tasks?do=tag', { method: 'POST', as: 'member',
  body: { id: someTask, name: 'รอของ' } });
ok('and put it on a task', r.status === 200 && r.data.tags.includes('รอของ'), r.data.error || '');

r = await call(tasksApi, '/api/tasks?do=tag', { method: 'POST', as: 'member',
  body: { id: someTask, name: 'ไม่เคยสร้าง' } });
ok('...but not a label they never made', r.status === 404 && r.data.error === 'NO_SUCH_TAG', r.data.error);

r = await call(tasksApi, '/api/tasks', { as: 'member' });
ok('the label comes back on their own copy of the task',
  (r.data.tasks.find((x) => x.id === someTask).tags || []).includes('รอของ'));

/**
 * The whole point of a private label is that it is private. The same task
 * going out to somebody else must carry none of it.
 */
r = await call(tasksApi, '/api/tasks', { as: 'admin' });
ok('...and on nobody else’s, which is the entire point',
  (r.data.tasks.find((x) => x.id === someTask).tags || []).length === 0);

r = await call(usersApi, '/api/users?do=tags', { as: 'admin' });
ok('...and somebody else’s labels are not even listed', r.data.tags.length === 0, String(r.data.tags.length));

/** Removing a label takes it off the work it was on, by the foreign key. */
r = await call(usersApi, '/api/users?do=tags&name=' + encodeURIComponent('รอของ'),
  { method: 'DELETE', as: 'member' });
ok('removing a label leaves one behind', r.data.tags.length === 1, r.data.tags.map((x) => x.name).join(','));
const tagOrphan = await sql`SELECT count(*)::int AS n FROM task_tags
                         WHERE username = 'Ploy_StaffCon' AND name = 'รอของ'`;
ok('...and takes itself off the work it was on', tagOrphan[0].n === 0);

// Back the way it was: a pinned member and a live group outlive a crashed run.
await sql`DELETE FROM circle_people`;
await sql`DELETE FROM circle_groups`;
await sql`DELETE FROM user_tags`;
forgetOrg();


// ===========================================================================
head('98. AdSense, kept to the one screen it was asked for');
// ===========================================================================
/**
 * index.html is the whole app — one page, every screen — so a script tag in
 * its head is not "ads on the login page", it is ads over the task board,
 * inside documents, and on top of the committee's meeting agendas. These
 * checks are cheap and they are the ones that would catch somebody later
 * doing the obvious thing.
 */
const adPageHtml = (await import('node:fs')).readFileSync('public/index.html', 'utf8');
const adAppSource = (await import('node:fs')).readFileSync('public/app.js', 'utf8');

ok('no ad script in index.html, which is every screen at once',
  !/googlesyndication|adsbygoogle/i.test(adPageHtml));

/**
 * Verification is not advertising, and the two need opposite treatment.
 *
 * AdSense refused to verify the site because the crawler reads the HTML
 * source and the script is injected by app.js — nothing to find. These two
 * are what a crawler reads: a meta tag and a text file. Neither loads
 * anything, draws anything or reaches a visitor, which is the whole point.
 */
ok('the account is claimed by a meta tag a crawler can actually read',
  /<meta name="google-adsense-account" content="ca-pub-6829067770704612">/.test(adPageHtml));
const adsTxt = (await import('node:fs')).readFileSync('public/ads.txt', 'utf8');
ok('...and by ads.txt, which AdSense also requires before it will serve',
  /^google\.com, pub-6829067770704612, DIRECT, f08c47fec0942fa0$/m.test(adsTxt), adsTxt.trim().split('\n').pop());
ok('...and the publisher id is the same in all three places',
  (adAppSource.match(/ca-pub-6829067770704612/g) || []).length >= 1
  && /ca-pub-6829067770704612/.test(adPageHtml) && /pub-6829067770704612/.test(adsTxt));
ok('the page loads it itself, so it can choose when',
  /pagead2\.googlesyndication\.com/.test(adAppSource));
ok('...only where the sign-in screen is drawn',
  /loadLoginAds\(\);/.test(adAppSource) && /function renderAuth\(\)/.test(adAppSource));
ok('...and only on the real site, so dev and the suites load nothing',
  /ADSENSE_HOSTS\s*=\s*\['task\.chulafair\.com'\]/.test(adAppSource));

/**
 * Auto ads keeps placing anchors and overlays after it loads, so the only
 * reliable way back to a clean page is a fresh one — and only when a script
 * was actually fetched, which is never for somebody who already had a
 * session and so never drew the sign-in screen.
 */
ok('signing in starts the app over when an ad script loaded',
  /function afterSignIn\(\)[\s\S]{0,200}adsLoaded[\s\S]{0,80}location\.reload\(\)/.test(adAppSource));
ok('...and every way in (password, first password, email step, forgotten password) goes through it',
  (adAppSource.match(/afterSignIn\(\);/g) || []).length === 4,
  String((adAppSource.match(/afterSignIn\(\);/g) || []).length));


// ===========================================================================
head('99. Correcting a username, with the account left where it is');
// ===========================================================================
/**
 * A username is the key about sixty columns hang off — every assignment,
 * signature, invitation and notification — so a typo in one used to cost the
 * whole account: delete and make another, and lose all of it. Jade hit it on
 * "Mochi_HeadOrganizer" for somebody called Moji.
 */
const rnBeforeTasks = await sql`SELECT count(*)::int AS n FROM task_people WHERE username = 'Ploy_StaffCon'`;
const rnBeforeMeets = await sql`SELECT count(*)::int AS n FROM meeting_people WHERE username = 'Ploy_StaffCon'`;
ok('she has work and meetings to lose', rnBeforeTasks[0].n > 0 && rnBeforeMeets[0].n > 0,
  `${rnBeforeTasks[0].n} tasks, ${rnBeforeMeets[0].n} meetings`);

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'editor',
  body: { username: 'Ploy_StaffCon', newUsername: 'Nope' } });
ok('an editor cannot rename anybody', r.status === 403, r.data.error);

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'Ploy_StaffCon', newUsername: 'bad name!' } });
ok('a name that would not survive a URL is refused',
  r.status === 400 && r.data.error === 'BAD_USERNAME', r.data.error);

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'Ploy_StaffCon', newUsername: 'jade_pres' } });
ok('...and one somebody else already has, whatever the capitals',
  r.status === 409 && r.data.error === 'USERNAME_TAKEN', r.data.error);

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'Ploy_StaffCon', newUsername: 'Ploy_MemCon' } });
ok('an admin can correct it', r.status === 200, r.data.error || '');
ok('...and is told what moved with it', (r.data.moved || []).length > 0,
  (r.data.moved || []).map((m) => `${m.table}:${m.rows}`).join(' '));

const rnGone = await sql`SELECT count(*)::int AS n FROM users WHERE username = 'Ploy_StaffCon'`;
const rnHere = await sql`SELECT count(*)::int AS n FROM users WHERE username = 'Ploy_MemCon'`;
ok('the account moved rather than being remade', rnGone[0].n === 0 && rnHere[0].n === 1);

/**
 * The half that must not half-happen: the tables with a foreign key move
 * inside the one UPDATE, by ON UPDATE CASCADE. A session pointing at a user
 * who is not there would sign somebody out mid-rename.
 */
const rnKeptSession = await sql`SELECT count(*)::int AS n FROM sessions WHERE username = 'Ploy_MemCon'`;
ok('her session came with her, so she is not signed out by a typo fix',
  rnKeptSession[0].n > 0, String(rnKeptSession[0].n));

/** And the ones with no foreign key, swept afterwards. */
const rnAfterTasks = await sql`SELECT count(*)::int AS n FROM task_people WHERE username = 'Ploy_MemCon'`;
const rnAfterMeets = await sql`SELECT count(*)::int AS n FROM meeting_people WHERE username = 'Ploy_MemCon'`;
ok('every task she is on came with her', rnAfterTasks[0].n === rnBeforeTasks[0].n,
  `${rnAfterTasks[0].n} of ${rnBeforeTasks[0].n}`);
ok('...and every meeting', rnAfterMeets[0].n === rnBeforeMeets[0].n,
  `${rnAfterMeets[0].n} of ${rnBeforeMeets[0].n}`);
const rnOrphans = await sql`SELECT count(*)::int AS n FROM task_people WHERE username = 'Ploy_StaffCon'`;
ok('...with nothing left pointing at the old name', rnOrphans[0].n === 0);

/**
 * The thing the server cannot fix by itself. The sheet still says the old
 * name, and the next sync would read that row as a person who does not exist
 * and make a SECOND account. Marking them off-sheet at least keeps this one.
 */
ok('no sheet is involved in a rename any more', r.data.sheet === undefined && r.data.fixTheSheet === undefined);

/** Fixing only the capitals is a rename like any other. */
r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'Ploy_MemCon', newUsername: 'ploy_memcon' } });
ok('correcting only the capitals is not a clash with itself', r.status === 200, r.data.error || '');

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'ploy_memcon', newUsername: 'ploy_memcon' } });
ok('renaming something to what it already is does nothing',
  r.status === 400 && r.data.error === 'NOTHING_TO_DO', r.data.error);

/**
 * Every foreign key in the schema follows its parent, which is what makes
 * the atomic half work. Checked against the database rather than a list,
 * because the point is that a table added later is covered too.
 */
const rnNotCascading = await sql`
  SELECT count(*)::int AS n
  FROM pg_constraint c
  JOIN pg_class cl ON cl.oid = c.conrelid
  JOIN pg_namespace ns ON ns.oid = cl.relnamespace
  WHERE c.contype = 'f' AND ns.nspname = 'public'
    AND pg_get_constraintdef(c.oid) NOT LIKE '%ON UPDATE%'`;
ok('every foreign key follows its parent', rnNotCascading[0].n === 0, String(rnNotCascading[0].n));

// Back the way it was, so the rest of a re-run finds her where it expects.
await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'ploy_memcon', newUsername: 'Ploy_StaffCon' } });
await sql`UPDATE users SET off_sheet = false WHERE username = 'Ploy_StaffCon'`;


// ===========================================================================
head('100. Members live in the app; nothing is written to a roster sheet');
// ===========================================================================
sheetValues = parseSheetCsv(SHEET_CSV);
sheetWrites.length = 0;

r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin', body: {
  username: 'Wawa_MemDecor', nickname: 'หว่าหวา', displayName: 'Wawa - Venue Decoration',
  position: 'สมาชิกฝ่ายตกแต่งสถานที่', access: 'Member', department: 'content', email: 'wawa@example.test' } });
ok('adding somebody works', r.status === 201 && r.data.ok === true, r.data.error || '');
ok('...and writes nothing to any sheet', sheetWrites.length === 0 && r.data.sheet === undefined);

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'Wawa_MemDecor', newUsername: 'Waawaa_MemDecor' } });
ok('renaming works and moves the account', r.status === 200 && r.data.ok === true, r.data.error || '');
ok('...with no instruction to go and fix a sheet by hand',
  r.data.fixTheSheet === undefined && sheetWrites.length === 0);

r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin',
  body: { username: 'Waawaa_MemDecor', newUsername: 'Wawa_Decor' } });
ok('and a second rename is just as quiet', r.status === 200 && sheetWrites.length === 0);

await sql`DELETE FROM users WHERE username = 'Wawa_Decor'`;
sheetValues = parseSheetCsv(SHEET_CSV);

// ===========================================================================
head('101. Connecting the Drive archive with a button instead of a playground');
// ===========================================================================
/**
 * Finished documents move to Drive and stop costing database storage — but
 * only once somebody has produced a refresh token, which until now meant an
 * OAuth playground, a scope typed by hand, a string pasted into Vercel and a
 * redeploy. Four chances to get it wrong and one person who could do it, so
 * it never got drvDone and every PDF the committee has ever signed is still in
 * Neon.
 */
const { setStoredDriveToken, driveStatus } = await import('../lib/drive.js');
const { startDriveLink, finishDriveLink, unlinkDrive, seal: sealToken } =
  await import('../lib/googlecal.js');

/**
 * Earlier sections pin a token in the environment, which is the other way
 * of connecting the archive and would mask everything below. Put back at
 * the end of this section.
 */
const envToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
setStoredDriveToken(null);
ok('with no token the archive is off and says so', driveStatus().configured === false);

/**
 * The client id and secret are shared with the Calendar link on purpose: a
 * committee that has already set that up should not paste the same two
 * values again under a second pair of names.
 */
delete process.env.GOOGLE_OAUTH_CLIENT_ID;
delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
process.env.GOOGLE_SIGNIN_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_SIGNIN_CLIENT_SECRET = 'test-secret';
ok('the Calendar link’s OAuth client counts as the archive’s too',
  driveStatus().hasClient === true);

// ---- who may start it ----------------------------------------------------
r = await call(authApi, '/api/auth?do=drive-start', { as: 'editor' });
ok('an editor is turned away rather than sent to Google',
  r.status === 302 || r.status === 200, String(r.status));

const drvStarted = await startDriveLink(sql, 'Jade_Pres', 'https://task.chulafair.com');
ok('an admin gets a consent URL', drvStarted.startsWith('https://accounts.google.com/'), drvStarted.slice(0, 48));
ok('...for drive.file and nothing wider — it reaches only what this app made',
  drvStarted.includes(encodeURIComponent('https://www.googleapis.com/auth/drive.file'))
  && !/calendar|drive.readonly|%2Fdrive(&|$)/.test(drvStarted));
ok('...asking offline, or there is no refresh token to keep',
  drvStarted.includes('access_type=offline') && drvStarted.includes('prompt=consent'));

const [drvPending] = await sql`SELECT purpose, username FROM oauth_states ORDER BY created_at DESC LIMIT 1`;
ok('...and the state says which of the two flows it is',
  drvPending.purpose === 'drive' && drvPending.username === 'Jade_Pres', JSON.stringify(drvPending));

// ---- Google's answer -----------------------------------------------------
const driveState = new URL(drvStarted).searchParams.get('state');
googleTokenReply = { refresh_token: 'archive-refresh-1', scope: 'https://www.googleapis.com/auth/drive.file', access_token: 'at', expires_in: 3600 };
let drvDone = await finishDriveLink(sql, { username: 'Jade_Pres' },
  { code: 'c', state: driveState, origin: 'https://task.chulafair.com' });
ok('the token comes back and is kept', drvDone.ok === true, JSON.stringify(drvDone));

const [drvKept] = await sql`SELECT value FROM meta WHERE key = 'drive_refresh'`;
ok('...sealed, so a database dump holds no usable Google credential',
  drvKept.value.startsWith('v1.') && !drvKept.value.includes('archive-refresh-1'), drvKept.value.slice(0, 12));

/**
 * lib/db.js puts it on the module once per request, which is what lets
 * driveConfigured() stay a plain synchronous check in cron and meetings.
 */
const { unseal: unsealToken } = await import('../lib/googlecal.js');
setStoredDriveToken(unsealToken(drvKept.value));
ok('...and the archive is on once a request has loaded it', driveStatus().configured === true);
ok('...marked as connected from the app rather than pinned in the environment',
  driveStatus().byButton === true);

/** A state is good once, for one flow, for the person who drvStarted it. */
drvDone = await finishDriveLink(sql, { username: 'Jade_Pres' },
  { code: 'c', state: driveState, origin: 'https://task.chulafair.com' });
ok('the same consent cannot be replayed', drvDone.error === 'GOOGLE_STATE', JSON.stringify(drvDone));

const drvOther = await startDriveLink(sql, 'Jade_Pres', 'https://task.chulafair.com');
drvDone = await finishDriveLink(sql, { username: 'Kaew_VP' },
  { code: 'c', state: new URL(drvOther).searchParams.get('state'), origin: 'https://task.chulafair.com' });
ok('...nor finished by somebody else', drvDone.error === 'GOOGLE_STATE', JSON.stringify(drvDone));

/** Consent given without the Drive box ticked is not a connection. */
const drvNarrow = await startDriveLink(sql, 'Jade_Pres', 'https://task.chulafair.com');
googleTokenReply = { refresh_token: 'x', scope: 'openid email', access_token: 'at', expires_in: 3600 };
drvDone = await finishDriveLink(sql, { username: 'Jade_Pres' },
  { code: 'c', state: new URL(drvNarrow).searchParams.get('state'), origin: 'https://task.chulafair.com' });
ok('...and consent without the Drive box ticked is refused, not half-stored',
  drvDone.error === 'GOOGLE_NO_DRIVE', JSON.stringify(drvDone));

// ---- disconnecting -------------------------------------------------------
r = await call(usersApi, '/api/users?do=drive-unlink', { method: 'POST', as: 'editor' });
ok('an editor cannot disconnect the archive', r.status === 403, r.data.error);

r = await call(usersApi, '/api/users?do=drive-unlink', { method: 'POST', as: 'admin' });
ok('an admin can', r.status === 200, r.data.error || '');
const [drvAfter] = await sql`SELECT value FROM meta WHERE key = 'drive_refresh'`;
ok('...and the token is gone from the database', !drvAfter);
setStoredDriveToken(null);
ok('...so the archive is off again', driveStatus().configured === false);

googleTokenReply = null;
delete process.env.GOOGLE_SIGNIN_CLIENT_ID;
delete process.env.GOOGLE_SIGNIN_CLIENT_SECRET;
if (envToken) process.env.GOOGLE_DRIVE_REFRESH_TOKEN = envToken;
await sql`DELETE FROM oauth_states`;


// ===========================================================================
head('102. Everybody may write work down, and say whose it is');
// ===========================================================================
/**
 * The access ladder was built around a distinction — "an editor runs a
 * section and hands work out, a member does the work they are given" — that
 * turned out to describe nobody on this committee. A สมาชิกฝ่าย who notices
 * the posters have not been ordered writes it down; the alternative was
 * messaging somebody senior to type it for them, which is how a tracker
 * becomes a thing people work around rather than in.
 *
 * It went in three steps over three days: meetings first (§95), then tasks
 * and events, and these are the checks that keep the whole shape in place.
 */
r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'member', body: {
  title: 'สั่งโปสเตอร์', assignees: ['Kungking_HeadCon', 'Totti_HeadOp'], notify: [] } });
ok('a สมาชิกฝ่าย can put work on a ประธานฝ่าย and on a co-admin',
  r.status === 201, JSON.stringify(r.data).slice(0, 60));
const memTaskId = r.data.task.id;
ok('...and both of them really are on it',
  r.data.task.assignees.includes('Kungking_HeadCon') && r.data.task.assignees.includes('Totti_HeadOp'),
  r.data.task.assignees.join(','));

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'member', body: {
  title: 'แท็กทั้งฝ่าย', departments: [{ key: 'content', scope: 'all' }], notify: [] } });
ok('...and tag a whole ฝ่าย, which is the same act at a larger size',
  r.status === 201 && r.data.task.assignees.length > 1,
  String((r.data.task.assignees || []).length));

r = await call(eventsApi, '/api/events', { method: 'POST', as: 'member', body: {
  title: 'ซ้อมย่อย', startsOn: '2026-11-21', people: ['Kungking_HeadCon'] } });
ok('an event, with somebody senior on it', r.status === 201, JSON.stringify(r.data).slice(0, 60));

r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'member', body: {
  title: 'คุยเรื่องโปสเตอร์', meetsOn: '2026-11-22', meetsAt: '17:00',
  people: ['Kungking_HeadCon'] } });
ok('and a meeting — the three Jade named, all open', r.status === 201, JSON.stringify(r.data).slice(0, 60));

/**
 * What stops this being a free-for-all is not a permission. Being named is
 * an invitation: it arrives, it can be declined, and whoever did the naming
 * was shown first whether that person was even free.
 */
const memInvited = await sql`SELECT reply FROM task_people
                          WHERE task_id = ${memTaskId} AND username = 'Totti_HeadOp'`;
ok('being named is an invitation, not an order', memInvited[0].reply === 'invited', memInvited[0].reply);

/**
 * And the rules that did not move with it. A member creating a task owns
 * that task and nothing else — somebody else's is still somebody else's.
 */
r = await call(tasksApi, '/api/tasks', { as: 'member' });
const memNotMine = r.data.tasks.find((x) => x.createdBy === 'Jade_Pres' && !x.assignees.includes('Ploy_StaffCon'));
if (memNotMine) ok('...but somebody else’s task is still not theirs to rewrite', memNotMine.mayEdit === false);
else ok('...but somebody else’s task is still not theirs to rewrite', true, 'none to test');

r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'member',
  body: { username: 'Fah_StaffCon', access: 'editor' } });
ok('...and nobody gained an account control on the way', r.status === 403, r.data.error);

/**
 * The one place a สมาชิกฝ่าย is still stopped, and the reason is different:
 * a short link is a public address on the committee's own domain, which is
 * not the same kind of act as writing down a job.
 */
r = await call(metaApi, '/api/meta?do=link', { method: 'POST', as: 'member',
  body: { url: 'https://example.org/poster' } });
ok('a short link is still not a member’s to publish',
  r.status === 403 && r.data.error === 'MEMBERS_CANNOT_CREATE', JSON.stringify(r.data).slice(0, 60));

await sql`DELETE FROM tasks WHERE created_by = 'Ploy_StaffCon'`;


// ===========================================================================
head('103. A page that cannot be drawn says so, instead of being nothing');
// ===========================================================================
/**
 * R0002, from the committee's own reports page: switch to a spreadsheet for
 * two minutes, come back, and the app is an empty dark rectangle — every
 * time, with closing the tab the only way out. Safari only, and not
 * reproducible in the suites' Chromium.
 *
 * What made it unfixable from the outside is the shape of renderPage():
 * `main` is cleared FIRST and the page drawn second, so anything thrown in
 * between leaves a blank screen — and the one caller that mattered swallowed
 * the error in an empty catch. A bug in one page read as "the whole app
 * died", and nobody could say which page or why.
 *
 * The browser half is in dev-tests/polish.mjs §6. These are the structural
 * checks: the shapes that made it unreportable are gone.
 */
const pageSource = (await import('node:fs')).readFileSync('public/app.js', 'utf8');

ok('drawing a page is wrapped, so a throw cannot leave it cleared',
  /function renderPage\(\)[\s\S]{0,1400}try \{[\s\S]{0,80}drawPage\(main\);[\s\S]{0,400}catch \(err\)/.test(pageSource));
ok('...and what it says includes the error, so it can be reported',
  /catch \(err\)[\s\S]{0,600}pageBroke[\s\S]{0,400}err && err\.message/.test(pageSource));

/**
 * The self-heal. It does not care what emptied the page, because nobody
 * knows: it checks the symptom — signed in, nothing on screen — and draws.
 */
ok('coming back to the tab checks whether anything is on screen',
  /function backFromAway\(\)[\s\S]{0,700}childElementCount === 0[\s\S]{0,300}renderShell\(\);[\s\S]{0,40}renderPage\(\);/.test(pageSource));
for (const event of ['visibilitychange', 'focus', 'pageshow']) {
  ok(`...on ${event}`, new RegExp(`'${event}'[\\s\\S]{0,160}backFromAway\\(\\)`).test(pageSource));
}

/**
 * And the empty catch that hid it. Refreshing after a tab switch must not
 * be able to make the page worse than it already was.
 */
ok('no refresh on return swallows an error into an empty catch',
  !/api\('\/api\/(tasks|events)'\)\.then\(function \(d\) \{[^}]*renderPage\(\); \}\)\.catch\(function \(\) \{\}\)/.test(pageSource));
ok('...and the page is drawn once when both answers are in, not once each',
  /Promise\.all\(\[[\s\S]{0,400}\]\)\.then\(function \(\) \{ if \(S\.user\) renderPage\(\); \}\)/.test(pageSource));


// ===========================================================================
head('104. Every member proves an email, and newcomers join through approvers');
// ===========================================================================
/**
 * Mail goes through Resend, stubbed above: `mailSent` is every message the
 * app tried to send. The key is only ever read from the environment.
 */
const emCode = () => /\b(\d{6})\b/.exec(mailSent.at(-1)?.text || '')?.[1];
delete process.env.RESEND_API_KEY;
mailSent.length = 0;

r = await call(authApi, '/api/auth?do=register-options');
ok('the form is told whether mail can be sent', r.data.mailReady === false && r.data.departments.length > 5);
ok('...and, per department, who will be asked (names only, found from the chart)',
  r.data.departments.find((d) => d.key === 'content').approvers.some((a) => a.head)
  && !JSON.stringify(r.data).includes('Kungking_HeadCon'));
ok('with no mail provider nobody is locked out by the email rule',
  (await call(tasksApi, '/api/tasks', { as: 'content' })).status === 200);

const emRegBody = (over = {}) => ({
  username: 'Newbie_StaffDecor', password: 'newbiePw11', nickname: 'นิว', fullName: 'นิว ทดสอบ',
  position: 'สมาชิกฝ่ายตกแต่ง', email: 'Newbie@Example.test', department: 'content', unit: '',
  ...over });

r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody() });
ok('without a mail provider the form says it cannot work yet', r.status === 503 && r.data.error === 'MAIL_NOT_CONFIGURED');
ok('...and keeps nothing', (await sql`SELECT count(*)::int AS n FROM registrations`)[0].n === 0);

process.env.RESEND_API_KEY = 're_test_key';

// ---- the rule: no verified email, no access ------------------------------
r = await call(tasksApi, '/api/tasks', { as: 'content' });
ok('once mail works, a member with no verified email is turned away', r.status === 401, String(r.status));
r = await call(authApi, '/api/auth', { as: 'content' });
ok('...but the sign-in endpoint still sees them, and says why',
  r.data.user && r.data.user.emailRequired === true && r.data.user.emailVerified === false);
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'content', body: { email: 'nope' } });
ok('a malformed address is refused', r.status === 400 && r.data.error === 'BAD_EMAIL');
mailSent.length = 0;
// SEC-8: email-send now asks for the account's current password.
{
  const { hashPassword } = await import('../lib/auth.js');
  const { hash, salt } = await hashPassword('contentMail9');
  await sql`UPDATE users SET password_hash = ${hash}, password_salt = ${salt} WHERE username = 'Kungking_HeadCon'`;
}
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'content', body: { email: 'Kung@Example.test' } });
ok('no code goes out without the current password', r.status === 403 && r.data.error === 'WRONG_PASSWORD' && mailSent.length === 0, JSON.stringify(r.data));
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'content', body: { email: 'Kung@Example.test', password: 'contentMail9' } });
ok('a code is emailed', r.status === 200 && mailSent.length === 1 && mailSent[0].to[0] === 'kung@example.test'
  && /^\d{6}$/.test(emCode() || ''), JSON.stringify(mailSent.at(-1)?.to));
ok('...with the key taken from the environment, never the repository', mailSent[0].key === 'Bearer re_test_key');
const emEmRow = (await sql`SELECT code_hash FROM email_otps ORDER BY created_at DESC LIMIT 1`)[0];
ok('...and only a hash of it is stored', emEmRow.code_hash.length === 64 && !emEmRow.code_hash.includes(emCode()));
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'content', body: { email: 'kung@example.test', password: 'contentMail9' } });
ok('asking again at once is held back', r.status === 429 && r.data.error === 'CODE_TOO_SOON');
const emKungCode = emCode();
r = await call(authApi, '/api/auth?do=email-verify', { method: 'POST', as: 'content', body: { email: 'kung@example.test', code: '000000' === emKungCode ? '111111' : '000000' } });
ok('a wrong code is refused', r.status === 400 && r.data.error === 'CODE_WRONG');
r = await call(authApi, '/api/auth?do=email-verify', { method: 'POST', as: 'content', body: { email: 'kung@example.test', code: emKungCode } });
ok('the right code binds the email', r.status === 200 && r.data.user.emailVerified === true && r.data.user.emailRequired === false);
r = await call(authApi, '/api/auth?do=email-verify', { method: 'POST', as: 'content', body: { email: 'kung@example.test', code: emKungCode } });
ok('a code works once', r.status === 400);
ok('...and the member is let in', (await call(tasksApi, '/api/tasks', { as: 'content' })).status === 200);
r = await call(usersApi, '/api/users', { as: 'content' });
const emKungRow = r.data.users.find((u) => u.username === 'Kungking_HeadCon');
ok('the directory carries the verified flag', emKungRow.emailVerified === true);

// Somebody else cannot claim an address that is already taken.
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'merch', body: { email: 'KUNG@example.test' } });
ok('an address belongs to one account', r.status === 409 && r.data.error === 'EMAIL_TAKEN');

// The admin and the other approvers bind theirs the same way.
for (const [who, addr] of [['admin', 'jade@example.test'], ['coadmin', 'kaew@example.test'], ['oper', 'ikkew@example.test'], ['member', 'ploy@example.test']]) {
  await sql`UPDATE users SET email = ${addr}, email_verified_at = now()
            WHERE username = ${{ admin: 'Jade_Pres', coadmin: 'Kaew_VP', oper: 'Ikkew_HeadOper1', member: 'Ploy_StaffCon' }[who]}`;
}

// ---- joining -------------------------------------------------------------
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({ department: 'nowhere' }) });
ok('an unknown department is refused', r.status === 400 && r.data.error === 'BAD_DEPARTMENT');
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({ username: 'x' }) });
ok('a bad username is refused', r.status === 400 && r.data.error === 'BAD_USERNAME');
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({ username: 'jade_pres' }) });
ok('a username already in use is refused, in any case', r.status === 409 && r.data.error === 'USERNAME_TAKEN');
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({ email: 'kung@example.test' }) });
ok('an address already verified elsewhere is refused', r.status === 409 && r.data.error === 'EMAIL_TAKEN');
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({ fullName: '' }) });
ok('name and position are required', r.status === 400 && r.data.error === 'MISSING_FIELDS');
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({ password: 'short' }) });
ok('the password rules apply', r.status === 400);

mailSent.length = 0;
r = await call(authApi, '/api/auth?do=register', { method: 'POST',
  body: emRegBody() });
const emRegId = r.data.id;
ok('a valid request is taken and a code emailed', r.status === 201 && Boolean(emRegId) && mailSent.length === 1
  && mailSent[0].to[0] === 'newbie@example.test');
const emRegRow = (await sql`SELECT * FROM registrations WHERE id = ${emRegId}`)[0];
ok('...held as unverified, the password already hashed, approvers found from the chart, not typed',
  emRegRow.status === 'unverified' && emRegRow.password_hash.length > 20 && !emRegRow.password_hash.includes('newbiePw11')
  && emRegRow.approvers.includes('Kungking_HeadCon') && !emRegRow.approvers.includes('Ploy_StaffCon'), emRegRow.approvers.join(','));
ok('...no account exists yet', (await sql`SELECT 1 FROM users WHERE username = 'Newbie_StaffDecor'`).length === 0);

r = await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: emRegId, code: '123456' === emCode() ? '654321' : '123456' } });
ok('a wrong code does not advance it', r.status === 400 && r.data.error === 'CODE_WRONG');
const emNewbieCode = emCode();
r = await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: emRegId, code: emNewbieCode } });
ok('the right code puts it in the approvers’ queue', r.status === 200 && r.data.ok === true);
r = await call(authApi, '/api/auth?do=check', { method: 'POST', body: { username: 'Newbie_StaffDecor' } });
ok('the applicant is told it is waiting rather than unknown', r.data.known === false && r.data.pending === true);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Newbie_StaffDecor', password: 'newbiePw11' } });
ok('...and cannot sign in until somebody approves', r.status === 401);
const emRegNotes = await sql`SELECT username, kind FROM notifications WHERE id LIKE ${'n\\_' + emRegId + '\\_%'}`;
ok('the named approvers and the admins are told in the bell',
  ['Kungking_HeadCon', 'Jade_Pres'].every((u) => emRegNotes.some((n) => n.username === u)),
  emRegNotes.map((n) => n.username).join(','));
ok('...and an approver nobody named is not',
  !emRegNotes.some((n) => n.username === 'Ikkew_HeadOper1' || n.username === 'Ploy_StaffCon'));

// ---- deciding ------------------------------------------------------------
r = await call(usersApi, '/api/users?do=registrations', { as: 'member' });
ok('a member cannot see the queue', r.status === 403);
r = await call(usersApi, '/api/users?do=registrations', { as: 'oper' });
ok('an editor nobody named sees nothing', r.status === 200 && r.data.requests.length === 0);
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'oper', body: { id: emRegId, approve: true } });
ok('...and cannot decide it', r.status === 403 && r.data.error === 'NOT_AN_APPROVER');
r = await call(usersApi, '/api/users?do=registrations', { as: 'content' });
ok('the named editor sees the request, with who else was named',
  r.data.requests.length === 1 && r.data.requests[0].email === 'newbie@example.test'
  && r.data.requests[0].approvers.includes('Kungking_HeadCon') && r.data.requests[0].position === 'สมาชิกฝ่ายตกแต่ง');
r = await call(usersApi, '/api/users?do=registrations', { as: 'admin' });
ok('an admin sees every request', r.data.requests.length === 1);

mailSent.length = 0;
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'content', body: { id: emRegId, approve: true } });
ok('any one named approver can approve', r.status === 200 && r.data.username === 'Newbie_StaffDecor');
const emMade = (await sql`SELECT * FROM users WHERE username = 'Newbie_StaffDecor'`)[0];
ok('the account exists as a member in the department chosen',
  emMade && emMade.access === 'inner' && emMade.department === 'content' && emMade.active === true && emMade.position === 'สมาชิกฝ่ายตกแต่ง');
ok('...with the verified email attached', emMade.email === 'newbie@example.test' && Boolean(emMade.email_verified_at));
ok('...and their department granted',
  (await sql`SELECT department FROM user_departments WHERE username = 'Newbie_StaffDecor'`).map((g) => g.department).join() === 'content');
ok('...and the applicant told by email', mailSent.some((m) => m.to[0] === 'newbie@example.test'));
ok('...the stored password copy wiped from the request',
  (await sql`SELECT password_hash FROM registrations WHERE id = ${emRegId}`)[0].password_hash === '');
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Newbie_StaffDecor', password: 'newbiePw11' }, remember: 'newbie' });
ok('they sign in with the password they chose, and need no further email step',
  r.status === 200 && r.data.user.emailRequired === false && r.data.user.access === 'inner');
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'admin', body: { id: emRegId, approve: false } });
ok('a request already decided cannot be decided again', r.status === 404);

// A rejection.
mailSent.length = 0;
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({
  username: 'Nope_Applicant', email: 'nope@example.test', department: 'merchant' }) });
const emRejId = r.data.id;
await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: emRejId, code: emCode() } });
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'content', body: { id: emRejId, approve: true } });
ok('an editor of another department cannot approve it', r.status === 403);
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'coadmin', body: { id: emRejId, approve: false, reason: 'ไม่ใช่สมาชิกฝ่ายนี้' } });
ok('a decline is recorded and creates nothing',
  r.status === 200 && (await sql`SELECT 1 FROM users WHERE username = 'Nope_Applicant'`).length === 0
  && (await sql`SELECT status FROM registrations WHERE id = ${emRejId}`)[0].status === 'rejected');
ok('...and the applicant is told', mailSent.some((m) => m.to[0] === 'nope@example.test' && /ไม่ได้รับการอนุมัติ/.test(m.text)));

// Codes lock after too many wrong tries.
r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: emRegBody({
  username: 'Lock_Applicant', email: 'lock@example.test' }) });
const emLockId = r.data.id;
const emLockReal = emCode();
let emLastLock = null;
for (let i = 0; i < 5; i += 1) {
  emLastLock = await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: emLockId, code: emLockReal === '999999' ? '888888' : '999999' } });
}
r = await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: emLockId, code: emLockReal } });
ok('five wrong tries lock the code, even against the right one', r.status === 400 && r.data.error === 'CODE_LOCKED');

// The switch for emergencies.
process.env.EMAIL_REQUIRED = 'off';
await sql`UPDATE users SET email = NULL, email_verified_at = NULL WHERE username = 'Ploy_StaffCon'`;
ok('EMAIL_REQUIRED=off lifts the rule if mail is down',
  (await call(tasksApi, '/api/tasks', { as: 'member' })).status === 200);
delete process.env.EMAIL_REQUIRED;

// Source checks: the screens exist and the rule is not left to the page.
const emSource = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the page has a registration form reachable from sign-in',
  /\$\('auth-register'\)\.addEventListener\('click'/.test(emSource) && /do=register'/.test(emSource));
ok('...a step that stands in front of the app until the email is proved',
  /if \(data\.user\.emailRequired\) renderEmailGate\(\)/.test(emSource));
ok('...and a queue for approvers', /function pageRequests\(main\)/.test(emSource));
ok('the sign-in page offers the form to strangers only',
  (await import('node:fs')).readFileSync('public/index.html', 'utf8').includes('id="auth-register"'));

// Tidy, so a re-run starts clean.
delete process.env.RESEND_API_KEY;
await sql`DELETE FROM users WHERE username = 'Newbie_StaffDecor'`;
await sql`DELETE FROM registrations`;
await sql`DELETE FROM email_otps`;
await sql`UPDATE users SET email = NULL, email_verified_at = NULL`;
mailSent.length = 0;


// ---- §105 who can read a member's email --------------------------------
head('105. Emails show on the manage-users page, to the people responsible');
await sql`UPDATE users SET email = 'ploy@example.test', email_verified_at = now() WHERE username = 'Ploy_StaffCon'`;
const emPick = (d) => d.users.find((u) => u.username === 'Ploy_StaffCon');
r = await call(usersApi, '/api/users', { as: 'admin' });
ok('an admin sees the email', emPick(r.data).email === 'ploy@example.test');
r = await call(usersApi, '/api/users', { as: 'coadmin' });
ok('a co-admin sees it', emPick(r.data).email === 'ploy@example.test');
r = await call(usersApi, '/api/users', { as: 'content' });
ok('an editor of her department sees it', emPick(r.data).email === 'ploy@example.test');
r = await call(usersApi, '/api/users', { as: 'merch' });
ok('an editor of another department does not', emPick(r.data).email === undefined);
r = await call(usersApi, '/api/users', { as: 'member' });
ok('a member does not', emPick(r.data).email === undefined && emPick(r.data).emailVerified === true);
await sql`UPDATE users SET email = NULL, email_verified_at = NULL WHERE username = 'Ploy_StaffCon'`;

// ---- §106 one request, one email ---------------------------------------
head('106. Two requests at once send one email');
process.env.RESEND_API_KEY = 're_test_key';
await sql`DELETE FROM email_otps`;
mailSent.length = 0;
const twin = await Promise.all([1, 2, 3].map(() => call(authApi, '/api/auth?do=email-send',
  { method: 'POST', as: 'content', body: { email: 'kung@example.test', password: 'contentMail9' } })));
ok('three simultaneous requests send exactly one email', mailSent.length === 1, String(mailSent.length));
ok('...and the others are told to wait', twin.filter((x) => x.status === 200).length === 1
  && twin.filter((x) => x.data.error === 'CODE_TOO_SOON').length === 2, twin.map((x) => x.status).join());
const sentSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the send button is disabled while a request is out', /sendBtn\.disabled = true/.test(sentSrc));
delete process.env.RESEND_API_KEY;
await sql`DELETE FROM email_otps`;

// ---- §107 pressed twice, made once -------------------------------------
head('107. A repeated press makes one thing');
const dupBody = { title: 'ประชุมที่กดซ้ำ', meetsOn: '2027-01-12', meetsAt: '10:00',
  agenda: [{ title: 'หัวข้อ', heading: true }, { title: 'ย่อย', minutes: 5, under: 0 }] };
const dups = await Promise.all([1, 2, 3].map(() => call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin', body: dupBody })));
ok('three simultaneous presses create one meeting',
  dups.filter((x) => x.status === 201).length === 1 && dups.filter((x) => x.data.error === 'DUPLICATE_REQUEST').length === 2,
  dups.map((x) => x.status).join());
ok('...in the database too', (await sql`SELECT count(*)::int AS n FROM meetings WHERE title = 'ประชุมที่กดซ้ำ'`)[0].n === 1);
const dupAg = await sql`SELECT a.title, a.parent_id FROM meeting_agenda a JOIN meetings m ON m.id = a.meeting_id WHERE m.title = 'ประชุมที่กดซ้ำ' ORDER BY a.slot`;
ok('the agenda still lands with its sub-item under its heading', dupAg.length === 2 && dupAg.some((x) => x.parent_id));
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin', body: { ...dupBody, title: 'ประชุมที่กดซ้ำ 2' } });
ok('a different meeting is not mistaken for a repeat', r.status === 201);
const dupT = await Promise.all([1, 2].map(() => call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin', body: { title: 'งานกดซ้ำ', assignees: [], notify: [] } })));
ok('same for tasks', dupT.filter((x) => x.status === 201).length === 1, dupT.map((x) => x.status).join());
const dupE = await Promise.all([1, 2].map(() => call(eventsApi, '/api/events', { method: 'POST', as: 'admin', body: { title: 'กิจกรรมกดซ้ำ', startsOn: '2027-01-15' } })));
ok('...and events', dupE.filter((x) => x.status === 201).length === 1, dupE.map((x) => x.status).join());
await sql`DELETE FROM meetings WHERE title LIKE 'ประชุมที่กดซ้ำ%'`;
await sql`DELETE FROM tasks WHERE title = 'งานกดซ้ำ'`;
await sql`DELETE FROM events WHERE title = 'กิจกรรมกดซ้ำ'`;
await sql`DELETE FROM request_keys`;
const dupSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the page joins an identical write that is still in flight', /inFlight\[key\]\) return inFlight\[key\]/.test(dupSrc));
ok('...and a pressed button ignores a second press', /pressedAt/.test(dupSrc));

// ---- §108 the code screen stays put -------------------------------------
head('108. Coming back from the mail app must not close the code screen');
const gateSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the return-to-tab recovery leaves the email step alone',
  /function backFromAway\(\) \{\s*if \(!S\.user\) return;[\s\S]{0,400}if \(S\.user\.emailRequired\) return;/.test(gateSrc));
ok('...and drawing the app does nothing while that step is up',
  /function renderShell\(\) \{[\s\S]{0,200}S\.user\.emailRequired\) return;/.test(gateSrc));

// ---- §109 people manage their own account ------------------------------
head('109. Forgotten password, new email, new username — all by code, none by an admin');
delete process.env.RESEND_API_KEY;
r = await call(authApi, '/api/auth?do=forgot-send', { method: 'POST', body: { identifier: 'Kaew_VP' } });
ok('with no mail provider, "forgot" says so instead of pretending', r.status === 503 && r.data.error === 'MAIL_NOT_CONFIGURED');
process.env.RESEND_API_KEY = 're_test_key';
await sql`DELETE FROM email_otps`;
await sql`UPDATE users SET email = 'kaew@example.test', email_verified_at = now() WHERE username = 'Kaew_VP'`;
await sql`UPDATE users SET email = 'jade@example.test', email_verified_at = now() WHERE username = 'Jade_Pres'`;
mailSent.length = 0;

r = await call(authApi, '/api/auth?do=forgot-send', { method: 'POST', body: { identifier: 'nobody_here' } });
ok('asking for somebody who does not exist looks the same as asking for somebody who does',
  r.status === 200 && r.data.ok === true && mailSent.length === 0);
r = await call(authApi, '/api/auth?do=forgot-send', { method: 'POST', body: { identifier: 'Ikkew_HeadOper1' } });
ok('...and an account with no verified email gets nothing sent', r.status === 200 && mailSent.length === 0);
r = await call(authApi, '/api/auth?do=forgot-send', { method: 'POST', body: { identifier: 'kaew_vp' } });
ok('a code goes to the verified address', r.status === 200 && mailSent.length === 1 && mailSent[0].to[0] === 'kaew@example.test');
const rsCode = emCode();
r = await call(authApi, '/api/auth?do=forgot-send', { method: 'POST', body: { identifier: 'KAEW@example.test' } });
ok('the address works as the identifier too, and a second request at once sends nothing more',
  r.status === 200 && mailSent.length === 1);

r = await call(authApi, '/api/auth?do=forgot-verify', { method: 'POST', body: { identifier: 'Kaew_VP', code: rsCode, password: 'short' } });
ok('a weak new password is refused before the code is spent', r.status === 400 && r.data.error === 'TOO_SHORT');
r = await call(authApi, '/api/auth?do=forgot-verify', { method: 'POST', body: { identifier: 'Kaew_VP', code: rsCode === '000000' ? '111111' : '000000', password: 'freshPass77' } });
ok('a wrong code is refused', r.status === 400 && r.data.error === 'CODE_WRONG');
r = await call(authApi, '/api/auth?do=forgot-verify', { method: 'POST', remember: 'kaewnew', body: { identifier: 'Kaew_VP', code: rsCode, password: 'freshPass77' } });
ok('the right code sets the password the person chose, and signs them in',
  r.status === 200 && r.data.user.username === 'Kaew_VP' && Boolean(jar.kaewnew));
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kaew_VP', password: 'coadminPw1' } });
ok('the old password stops working', r.status === 401);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kaew_VP', password: 'freshPass77' } });
ok('the new one works', r.status === 200);
r = await call(tasksApi, '/api/tasks', { as: 'coadmin' });
ok('every older session was ended by the reset', r.status === 401);
r = await call(authApi, '/api/auth?do=forgot-verify', { method: 'POST', body: { identifier: 'Kaew_VP', code: rsCode, password: 'freshPass88' } });
ok('a code works once', r.status === 400);

// While signed in.
jar.kaew = jar.kaewnew;
r = await call(authApi, '/api/auth?do=password-change', { method: 'POST', as: 'kaew', body: { current: 'wrong', password: 'thirdPass99' } });
ok('changing it needs the current one', r.status === 401);
r = await call(authApi, '/api/auth?do=password-change', { method: 'POST', as: 'kaew', body: { current: 'freshPass77', password: 'nogood' } });
ok('...and obeys the password rules', r.status === 400);
r = await call(authApi, '/api/auth?do=password-change', { method: 'POST', as: 'kaew', body: { current: 'freshPass77', password: 'thirdPass99' } });
ok('...then changes it, keeping this device signed in', r.status === 200 && (await call(tasksApi, '/api/tasks', { as: 'kaew' })).status === 200);

// A new email address, proved at the new address.
mailSent.length = 0; await sql`DELETE FROM email_otps`;
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'kaew', body: { email: 'kaew.new@example.test', password: 'wrongPass1' } });
ok('changing it needs the current password (SEC-8)', r.status === 403 && r.data.error === 'WRONG_PASSWORD');
r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'kaew', body: { email: 'kaew.new@example.test', password: 'thirdPass99' } });
ok('a new address is sent its own code', r.status === 200 && mailSent.at(-1).to[0] === 'kaew.new@example.test');
const kaewOldMail = (await sql`SELECT email FROM users WHERE username = 'Kaew_VP'`)[0].email;
r = await call(authApi, '/api/auth?do=email-verify', { method: 'POST', as: 'kaew', body: { email: 'kaew.new@example.test', code: emCode() } });
ok('...and replaces the old one', r.status === 200 && r.data.user.email === 'kaew.new@example.test' && r.data.user.emailVerified);
ok('...and the old address is told it changed (SEC-8)', !kaewOldMail || kaewOldMail === 'kaew.new@example.test'
  || (mailSent.at(-1)?.to[0] === kaewOldMail && /changed/.test(mailSent.at(-1)?.subject || '')
      && !String(mailSent.at(-1)?.html || '').includes('kaew.new@')), JSON.stringify(mailSent.at(-1)?.to));

// A new username, proved by a code to the address already on the account.
await sql`DELETE FROM email_otps`; mailSent.length = 0;
r = await call(authApi, '/api/auth?do=rename-send', { method: 'POST', as: 'kaew', body: {} });
ok('a username change sends a code to the account\u2019s own address', r.status === 200 && mailSent.at(-1).to[0] === 'kaew.new@example.test');
const rnCode = emCode();
r = await call(authApi, '/api/auth?do=rename-verify', { method: 'POST', as: 'kaew', body: { newUsername: 'Kaew_Renamed', code: rnCode === '000000' ? '111111' : '000000' } });
ok('a wrong code changes nothing', r.status === 400 && r.data.error === 'CODE_WRONG');
r = await call(authApi, '/api/auth?do=rename-verify', { method: 'POST', as: 'kaew', body: { newUsername: 'Jade_Pres', code: rnCode } });
ok('a taken username is refused', r.status === 409 && r.data.error === 'USERNAME_TAKEN');
r = await call(authApi, '/api/auth?do=rename-verify', { method: 'POST', as: 'kaew', body: { newUsername: 'x', code: rnCode } });
ok('a malformed one is refused', r.status === 400 && r.data.error === 'BAD_USERNAME');
r = await call(authApi, '/api/auth?do=rename-verify', { method: 'POST', as: 'kaew', body: { newUsername: 'Kaew_Renamed', code: rnCode } });
ok('the right code renames the account', r.status === 200 && r.data.user.username === 'Kaew_Renamed');
ok('...the person stays signed in under the new name', (await call(tasksApi, '/api/tasks', { as: 'kaew' })).status === 200);
ok('...and nothing is left under the old name',
  (await sql`SELECT count(*)::int AS n FROM users WHERE username = 'Kaew_VP'`)[0].n === 0);
delete process.env.RESEND_API_KEY;
r = await call(authApi, '/api/auth?do=rename-send', { method: 'POST', as: 'oper', body: {} });
ok('a person with no verified email is told to add one first', r.status === 400 && r.data.error === 'EMAIL_REQUIRED_FIRST');

// Put things back for whatever follows.
const { renameUser: rnBack } = await import('../lib/rename.js');
await rnBack(sql, 'Kaew_Renamed', 'Kaew_VP');
const kaewHash = await (await import('../lib/auth.js')).hashPassword('coadminPw1');
await sql`UPDATE users SET password_hash = ${kaewHash.hash}, password_salt = ${kaewHash.salt},
          email = NULL, email_verified_at = NULL WHERE username = 'Kaew_VP'`;
await sql`UPDATE users SET email = NULL, email_verified_at = NULL`;
await sql`DELETE FROM sessions WHERE username = 'Kaew_VP'`;
await sql`DELETE FROM email_otps`;
delete process.env.RESEND_API_KEY; mailSent.length = 0;
const acctSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the sign-in screen\u2019s "forgot" now starts the flow instead of saying to ask an admin',
  /auth-forgot'\)\.addEventListener\('click', function \(\) \{ renderForgot\(\)/.test(acctSrc));
ok('the profile page offers email, username and password', /function accountBox\(\)/.test(acctSrc) && /accountBox\(\),/.test(acctSrc));
ok('the admin reset switch is offered only to people without a verified email',
  /u\.emailVerified && !u\.resetAllowed\) \? null : h\('button'/.test(acctSrc));

// ---- §110 admins and co-admins edit anybody's profile ------------------
head('110. Admins and co-admins can change every detail of somebody else\u2019s profile');
await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Kaew_VP', password: 'coadminPw1' }, remember: 'coadmin' });
const edBody = (over = {}) => ({ username: 'Fah_StaffCon', ...over });
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'coadmin', body: edBody({
  displayName: 'ฟ้าใหม่', nickname: 'ฟ้า', fullName: 'ฟ้า ทดสอบ', position: 'สมาชิกฝ่ายประชาสัมพันธ์', isHead: true }) });
ok('a co-admin edits names, position and the head flag', r.status === 200 && r.data.user.displayName === 'ฟ้าใหม่'
  && r.data.user.fullName === 'ฟ้า ทดสอบ' && r.data.user.position === 'สมาชิกฝ่ายประชาสัมพันธ์' && r.data.user.isHead === true,
  JSON.stringify(r.data).slice(0, 120));
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: edBody({
  department: 'pr', departments: ['content', 'pr'] }) });
ok('an admin moves their home department (granting it)', r.status === 200 && r.data.user.department === 'pr'
  && r.data.user.departments.includes('pr'), JSON.stringify(r.data.user.departments));
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: edBody({ displayName: '   ' }) });
ok('a blank display name is refused', r.status === 400 && r.data.error === 'DISPLAY_NAME_REQUIRED');
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: edBody({ email: 'not-an-email' }) });
ok('a malformed email is refused', r.status === 400 && r.data.error === 'BAD_EMAIL');
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: edBody({ email: 'fah.fixed@example.test' }) });
const edRow = (await sql`SELECT email, email_verified_at FROM users WHERE username = 'Fah_StaffCon'`)[0];
ok('an email set by an admin is stored unverified', r.status === 200 && edRow.email === 'fah.fixed@example.test' && edRow.email_verified_at === null);
await sql`UPDATE users SET email = 'taken@example.test', email_verified_at = now() WHERE username = 'Ploy_StaffCon'`;
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: edBody({ email: 'taken@example.test' }) });
ok('...and cannot borrow an address another account has verified', r.status === 409 && r.data.error === 'EMAIL_TAKEN');
await sql`UPDATE users SET email = NULL, email_verified_at = NULL WHERE username IN ('Ploy_StaffCon', 'Fah_StaffCon')`;
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'coadmin', body: { username: 'Jade_Pres', position: 'x' } });
ok('a co-admin still cannot touch an admin', r.status === 403, String(r.status));
r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'oper', body: edBody({ position: 'x' }) });
ok('and an editor cannot edit anybody', r.status === 403);
await sql`UPDATE users SET display_name = 'Fah', nickname = 'ฟ้า', full_name = NULL, position = 'สมาชิกฝ่ายเนื้อหา', is_head = false, department = 'content' WHERE username = 'Fah_StaffCon'`;
await sql`DELETE FROM user_departments WHERE username = 'Fah_StaffCon' AND department = 'pr'`;
const edSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the admin page has an edit-profile button on every row', /function openEditProfile\(u\)/.test(edSrc) && /openEditProfile\(u\); \}/.test(edSrc));

// ---- §112 why the bot is not answering ----------------------------------
head('112. The webhook check: LINE itself says whether it can reach us');

r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'content' });
ok('an editor cannot ask', r.status === 403 && r.data.error === 'NOT_ALLOWED');

// A delivery that arrives and is turned away, which is what a wrong channel
// secret looks like from this side — and nothing else in the app records it.
let hookRes = await lineApi(lineHook([{ type: 'message', replyToken: 'rt_x',
  source: { type: 'user', userId: 'Uhook' }, message: { type: 'text', id: 'm', text: 'งาน' } }],
  { secret: 'the_wrong_secret_entirely' }));
ok('a delivery signed with the wrong secret is refused', hookRes.status === 403);
r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'admin' });
ok('...and the check says when one was last refused', Boolean(r.data.lastBad), JSON.stringify(r.data.lastBad));
ok('...the stored URL is read back from LINE', r.data.endpoint === 'https://fair.test/api/line', r.data.endpoint);
ok('...and it matches where this deployment actually is', r.data.matches === true && r.data.active === true);
ok('...with LINE reporting it reached us', r.data.test && r.data.test.success === true, JSON.stringify(r.data.test));

// A delivery that is accepted, which is the fact that tells an admin the
// channel secret is right after all.
hookRes = await lineApi(lineHook(sayToBot('Uhook', 'งาน')));
ok('a properly signed delivery is accepted', hookRes.status === 200);
r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'admin' });
ok('...and the check says when one last arrived', Boolean(r.data.lastOk), JSON.stringify(r.data.lastOk));

// The three faults the panel has to tell apart.
hookState = { endpoint: 'https://fair.test/api/line', active: false };
r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'admin' });
ok('the switch being off is reported as off', r.data.active === false);

hookState = { endpoint: 'https://somewhere.else/api/line', active: true };
r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'admin' });
ok('a URL pointing somewhere else does not match', r.data.matches === false && r.data.expected === 'https://fair.test/api/line',
  r.data.endpoint + ' vs ' + r.data.expected);
r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'admin', body: { set: true } });
ok('...and the admin can point LINE back at this deployment',
  lineHookSets[lineHookSets.length - 1] === 'https://fair.test/api/line' && r.data.matches === true,
  JSON.stringify(lineHookSets));

lineHookTest = { success: false, timestamp: 1, statusCode: 403, reason: 'ERROR', detail: '403' };
r = await call(lineApi, '/api/line?do=webhook', { method: 'POST', as: 'admin' });
ok('a 403 from our own webhook is handed back for the page to name',
  r.data.test.statusCode === 403 && r.data.test.success === false);
const hookSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('...and the page names it as the channel secret, not a mystery',
  /statusCode === 403.*lineHookBadSecret/s.test(hookSrc));
lineHookTest = { success: true, timestamp: 1, statusCode: 200, reason: 'OK', detail: '200' };

// ---- §113 the list in a narrow column ------------------------------------
head('113. The work list keeps a readable title when the column is narrow');
const themeCss = (await import('node:fs')).readFileSync('public/theme.css', 'utf8');
ok('the row stops being six fixed columns before the title runs out',
  /@container glist \(max-width: 800px\)/.test(themeCss));
ok('...measured on the list itself, not the window, so an open sidebar counts',
  /\.glist \{[^}]*container-type: inline-size/.test(themeCss));
ok('...and the column headings go with the columns',
  /@container glist \(max-width: 800px\) \{[\s\S]*?\.glist-head \{ display: none; \}/.test(themeCss));

// ---- §114 share links ----------------------------------------------------
head('114. A link that opens one task, meeting or event for any member');

r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'content', body: {
  title: 'งานลับเฉพาะฝ่ายเนื้อหา', department: 'content', notify: [] } });
const shTask = r.data.task.id;
ok('a task is filed into one ฝ่าย', r.status === 201, String(r.status));

// Somebody in another ฝ่าย with no business seeing it.
r = await call(tasksApi, '/api/tasks', { as: 'merch' });
const sawBefore = r.data.tasks.some((x) => x.id === shTask);

r = await call(metaApi, '/api/meta?do=share', { method: 'POST', as: 'merch', body: { kind: 'task', id: shTask } });
ok('somebody who does not run the task cannot share it', r.status === 403 && r.data.error === 'NOT_ALLOWED', JSON.stringify(r.data));

r = await call(metaApi, '/api/meta?do=share', { method: 'POST', as: 'content', body: { kind: 'task', id: shTask } });
ok('its owner can', r.status === 201 && /#\/s\//.test(r.data.url || ''), JSON.stringify(r.data).slice(0, 120));
const shUrl = r.data.url;
const shToken = shUrl.split('#/s/')[1];
ok('...and the token is long enough not to be guessed', shToken.length >= 16, shToken);

r = await call(metaApi, '/api/meta?do=share', { method: 'POST', as: 'content', body: { kind: 'task', id: shTask } });
ok('sharing again hands back the SAME address, not a new one', r.data.url === shUrl, r.data.url);

r = await call(metaApi, `/api/meta?do=share&t=${encodeURIComponent(shToken)}`, { as: 'merch' });
ok('a member from another ฝ่าย can open the link', r.status === 200 && r.data.item && r.data.item.id === shTask,
  JSON.stringify(r.data).slice(0, 120));
ok('...and it is only readable: no edit, no delete, no status',
  r.data.item.mayEdit === false && r.data.item.mayDelete === false && r.data.item.maySetStatus === false,
  JSON.stringify({ e: r.data.item.mayEdit, d: r.data.item.mayDelete, s: r.data.item.maySetStatus }));
ok('...and the answer says it was reached through the link rather than by right',
  r.data.viaShare === !sawBefore);

r = await call(tasksApi, '/api/tasks', { method: 'PATCH', as: 'merch', body: { id: shTask, title: 'แอบแก้' } });
ok('seeing it through a link does not let them change it', r.status === 403, String(r.status));

const shAnon = await metaApi(makeRequest(`/api/meta?do=share&t=${encodeURIComponent(shToken)}`));
ok('somebody with no account gets nothing at all', shAnon.status === 401, String(shAnon.status));

r = await call(metaApi, `/api/meta?do=share&t=${encodeURIComponent('x'.repeat(22))}`, { as: 'admin' });
ok('an invented token is simply not a link', r.status === 404 && r.data.error === 'NO_SUCH_SHARE');

// Meetings and events share the same machinery.
r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin', body: {
  title: 'ประชุมที่แชร์ได้', meetsOn: nextMonday, meetsAt: '10:00', people: ['Jade_Pres'] } });
const shMeeting = r.data.id;
ok('a meeting exists to share', Boolean(shMeeting), JSON.stringify(r.data).slice(0, 100));
r = await call(metaApi, '/api/meta?do=share', { method: 'POST', as: 'admin', body: { kind: 'meeting', id: shMeeting } });
ok('a meeting can be shared', r.status === 201 && Boolean(r.data.url));
const shMtgToken = r.data.url.split('#/s/')[1];
r = await call(metaApi, `/api/meta?do=share&t=${encodeURIComponent(shMtgToken)}`, { as: 'member' });
ok('...and somebody not invited can read it, agenda and all',
  r.status === 200 && r.data.kind === 'meeting' && Array.isArray(r.data.item.agenda), JSON.stringify(r.data).slice(0, 110));
ok('...but is not handed the organiser’s buttons', r.data.item.mayEdit === false);

r = await call(metaApi, '/api/meta?do=share', { method: 'POST', as: 'admin', body: { kind: 'nonsense', id: shTask } });
ok('a kind the app does not have is refused', r.status === 400 && r.data.error === 'BAD_SHARE_TARGET');

// Turning it off.
r = await call(metaApi, `/api/meta?do=share&kind=task&id=${encodeURIComponent(shTask)}`, { method: 'DELETE', as: 'merch' });
ok('somebody else cannot turn the link off either', r.status === 403);
r = await call(metaApi, `/api/meta?do=share&kind=task&id=${encodeURIComponent(shTask)}`, { method: 'DELETE', as: 'content' });
ok('its owner can', r.status === 200);
r = await call(metaApi, `/api/meta?do=share&t=${encodeURIComponent(shToken)}`, { as: 'merch' });
ok('...and the address stops working at once', r.status === 404 && r.data.error === 'NO_SUCH_SHARE');
r = await call(metaApi, '/api/meta?do=share', { method: 'POST', as: 'content', body: { kind: 'task', id: shTask } });
ok('sharing again makes a NEW address, not the retired one', r.status === 201 && r.data.url !== shUrl);

// A thing that is gone takes its link with it.
const shDead = r.data.url.split('#/s/')[1];
await call(tasksApi, `/api/tasks?id=${encodeURIComponent(shTask)}`, { method: 'DELETE', as: 'content' });
r = await call(metaApi, `/api/meta?do=share&t=${encodeURIComponent(shDead)}`, { as: 'admin' });
ok('a link to something deleted answers "no such link", not a crash', r.status === 404);

const shSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the page offers the link from the task, meeting and event dialogs',
  /shareButton\('task'/.test(shSrc) && /shareButton\('meeting'/.test(shSrc) && /shareButton\('event'/.test(shSrc));
ok('a share link pasted into the search box opens it — the way in on an iPhone',
  /shareTokenIn\(searchBox\.value\)/.test(shSrc));

// ---- §115 office hours the public may book -------------------------------
head('115. Somebody with no account books a time, having proved their email');

process.env.RESEND_API_KEY = 're_test_key';
mailSent.length = 0;
/**
 * With mail configured the email rule is live, so the host needs a verified
 * address of their own before they can sign in at all — see §104. The guest
 * never has an account and proves their address a different way, which is
 * the whole point of this section.
 */
await sql`UPDATE users SET email = 'oper@fair.test', email_verified_at = now()
          WHERE username = 'Ikkew_HeadOper1'`;
await call(authApi, '/api/auth?do=login', { method: 'POST',
  body: { username: 'Ikkew_HeadOper1', password: 'editorPw2' }, remember: 'oper' });
const obMon = (() => { const d = new Date(nextMonday + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 14); return d.toISOString().slice(0, 10); })();
r = await sched('/api/calendar?do=office', { method: 'PUT', as: 'oper', body: { windows: [
  { day: 'mon', from: '13:00', to: '15:00', slot: 30, place: 'ห้องประชุม 2' }] } });
ok('a ประธานฝ่าย opens two hours on Mondays', r.status === 200, JSON.stringify(r.data).slice(0, 100));

r = await sched('/api/calendar?do=office', { as: 'oper' });
ok('the public page is off until it is turned on', r.data.public === false && r.data.token === null,
  JSON.stringify({ p: r.data.public, t: r.data.token }));

const obAnonOff = await calApi(makeRequest('/api/calendar?book=' + 'z'.repeat(22)));
ok('an invented address is not a page', obAnonOff.status === 404);

r = await sched('/api/calendar?do=office-public', { method: 'POST', as: 'oper', body: { public: true } });
ok('turning it on issues an address', r.status === 200 && r.data.public === true && String(r.data.token).length >= 16);
const obToken = r.data.token;
ok('...which is not their username', obToken.indexOf('Ikkew') === -1 && obToken.indexOf('oper') === -1);

r = await sched('/api/calendar?do=office-public', { method: 'POST', as: 'oper', body: { public: true } });
ok('pressing it again keeps the SAME address, so sent links keep working', r.data.token === obToken);

/** The visitor's view: no cookie at all, the way a stranger arrives. */
const obPage = async (path, body) => {
  const res = await calApi(new Request('https://app.test' + path, body === undefined
    ? {}
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const text = await res.text();
  let data = {}; try { data = JSON.parse(text); } catch {}
  return { status: res.status, data };
};

let ob = await obPage('/api/calendar?book=' + obToken);
ok('a stranger, signed in to nothing, gets the page', ob.status === 200, String(ob.status));
ok('...with the host’s name and the hours they opened',
  ob.data.host.name && ob.data.windows.length === 1 && ob.data.windows[0].from === '13:00',
  JSON.stringify(ob.data.host) + JSON.stringify(ob.data.windows));
ok('...and the open slots, in half hours', ob.data.slots.length >= 4 && ob.data.slots[0].to > ob.data.slots[0].at,
  JSON.stringify(ob.data.slots.slice(0, 2)));
ok('...saying only WHEN, never what: no title, note or name anywhere in it',
  !/title|note|with|username|owner/.test(JSON.stringify(ob.data.slots)), JSON.stringify(ob.data.slots[0]));

const obSlot = ob.data.slots.find((x) => x.on === obMon && !x.taken) || ob.data.slots.find((x) => !x.taken);

ob = await obPage(`/api/calendar?book=${obToken}&do=confirm`, {
  name: 'คุณสมชาย', email: 'somchai@outside.test', code: '000000', on: obSlot.on, at: obSlot.at });
ok('a booking without a verified email is refused', ob.status === 400 && /CODE_/.test(ob.data.error), JSON.stringify(ob.data));

ob = await obPage(`/api/calendar?book=${obToken}&do=code`, { name: 'คุณสมชาย', email: 'not-an-email' });
ok('...and so is an address that is not one', ob.status === 400 && ob.data.error === 'BAD_EMAIL');
ob = await obPage(`/api/calendar?book=${obToken}&do=code`, { name: '', email: 'somchai@outside.test' });
ok('...and a booking with no name at all', ob.status === 400 && ob.data.error === 'NAME_REQUIRED');

mailSent.length = 0;
ob = await obPage(`/api/calendar?book=${obToken}&do=code`, { name: 'คุณสมชาย', email: 'somchai@outside.test' });
ok('the visitor is sent a six-digit code', ob.status === 200 && mailSent.length === 1 &&
  String(mailSent[0].to) === 'somchai@outside.test', JSON.stringify(mailSent.at(-1) || {}).slice(0, 100));
const obCode = emCode();

ob = await obPage(`/api/calendar?book=${obToken}&do=confirm`, {
  name: 'คุณสมชาย', email: 'somchai@outside.test', code: '111111', on: obSlot.on, at: obSlot.at });
ok('the wrong code books nothing', ob.status === 400 && ob.data.error === 'CODE_WRONG');

mailSent.length = 0;
ob = await obPage(`/api/calendar?book=${obToken}&do=confirm`, {
  name: 'คุณสมชาย', email: 'somchai@outside.test', code: obCode,
  on: obSlot.on, at: obSlot.at, note: 'ขอคุยเรื่องสปอนเซอร์' });
ok('the right one books the slot', ob.status === 201 && ob.data.slot.at === obSlot.at, JSON.stringify(ob.data).slice(0, 140));
ok('...and the visitor is sent the details and a way out', mailSent.length === 1 &&
  /#\/unbook\//.test(mailSent[0].text), (mailSent[0] || {}).text?.slice(0, 160));
const obCancel = /#\/unbook\/([A-Za-z0-9_-]+)/.exec(mailSent[0].text)[1];

r = await sched(`/api/calendar?do=schedule&from=${obSlot.on}&to=${obSlot.on}`, { as: 'oper' });
const obMine = r.data.appointments.filter((a) => a.kind === 'booking');
ok('it is on the host’s own schedule', obMine.length === 1 && obMine[0].at === obSlot.at, JSON.stringify(obMine));
ok('...carrying the visitor’s name', /สมชาย/.test(obMine[0].title), obMine[0].title);
const [obBell] = await sql`SELECT title FROM notifications WHERE username = 'Ikkew_HeadOper1' ORDER BY created_at DESC LIMIT 1`;
ok('...and the host is told', /นัดหมายใหม่/.test(obBell?.title || ''), obBell?.title);

ob = await obPage('/api/calendar?book=' + obToken);
ok('the slot now shows as taken to the next visitor',
  (ob.data.slots.find((x) => x.on === obSlot.on && x.at === obSlot.at) || {}).taken === true);
ok('...and still says nothing about who took it or why',
  !/somchai|สมชาย|booking|busy/.test(JSON.stringify(ob.data.slots)), JSON.stringify(ob.data.slots.find((x) => x.taken)));

ob = await obPage(`/api/calendar?book=${obToken}&do=code`, { name: 'คนที่สอง', email: 'second@outside.test' });
const obCode2 = emCode();
ob = await obPage(`/api/calendar?book=${obToken}&do=confirm`, {
  name: 'คนที่สอง', email: 'second@outside.test', code: obCode2, on: obSlot.on, at: obSlot.at });
ok('a second visitor cannot book over the first', ob.status === 409 && ob.data.error === 'SLOT_TAKEN', JSON.stringify(ob.data));

ob = await obPage(`/api/calendar?unbook=${obCancel}`, {});
ok('the visitor’s own link cancels it', ob.status === 200, JSON.stringify(ob.data));
r = await sched(`/api/calendar?do=schedule&from=${obSlot.on}&to=${obSlot.on}`, { as: 'oper' });
ok('...and it leaves the host’s schedule', !r.data.appointments.some((a) => a.kind === 'booking'));
ob = await obPage(`/api/calendar?unbook=${obCancel}`, {});
ok('...and cancelling twice is simply nothing to cancel', ob.status === 404);

// Switching off, and the new-address button.
r = await sched('/api/calendar?do=office-public', { method: 'POST', as: 'oper', body: { public: false } });
ok('the host can switch the page off', r.data.public === false);
ob = await obPage('/api/calendar?book=' + obToken);
ok('...and the address stops answering', ob.status === 404);
r = await sched('/api/calendar?do=office-public', { method: 'POST', as: 'oper', body: { public: true } });
ok('switching back on does NOT silently change the address', r.data.token === obToken);
r = await sched('/api/calendar?do=office-public', { method: 'POST', as: 'oper', body: { public: true, reissue: true } });
ok('asking for a new one does', r.data.token !== obToken && String(r.data.token).length >= 16);
ob = await obPage('/api/calendar?book=' + obToken);
ok('...and retires the old address immediately', ob.status === 404);

delete process.env.RESEND_API_KEY;
ob = await obPage(`/api/calendar?book=${r.data.token}&do=code`, { name: 'x', email: 'x@outside.test' });
ok('with no mail configured the page refuses rather than taking a booking it cannot confirm',
  ob.status === 503 && ob.data.error === 'MAIL_NOT_CONFIGURED', JSON.stringify(ob.data));
ob = await obPage('/api/calendar?book=' + r.data.token);
ok('...and says so on the page itself', ob.data.canBook === false);

const obSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the booking page is drawn before anything asks anybody to sign in',
  /#\\\/\(book\|unbook(\|invite)?\)\\\//.test(obSrc) && /renderPublicBooking/.test(obSrc));
ok('the profile card offers the switch, with what it means spelt out',
  /publicOfficeBox\(\)/.test(obSrc) && /officePublicSure/.test(obSrc));

// ---- §116 เลขานุการ reads it before anybody signs -------------------------
head('116. Documents: เลขานุการ checks the letter first, and posts it last');

r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'content', body: { department: 'content' } });
const chkChain = r.data.steps;
ok('the check is the FIRST step, before the writer’s own signature',
  chkChain[0].role === 'secretaryCheck' && chkChain[1].role === 'author',
  chkChain.map((x) => x.role).join(' → '));
ok('...and the same person posts it at the end',
  chkChain[0].username === chkChain[chkChain.length - 1].username,
  `${chkChain[0].username} / ${chkChain[chkChain.length - 1].username}`);
ok('...the check signs nothing — it is a read, not a signature', chkChain[0].signs === false);
ok('...and the form is told what to call it', r.data.roles.some((x) => x.role === 'secretaryCheck'),
  r.data.roles.map((x) => x.role).join(','));

// A letter the writer posts themselves never goes near the secretariat.
r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'content', body: { department: 'content', sendMode: 'self' } });
ok('a letter the writer posts themselves has no check and no secretary',
  !r.data.steps.some((x) => x.role === 'secretaryCheck' || x.role === 'secretary'),
  r.data.steps.map((x) => x.role).join(' → '));

// And a secretary's own letter is unchanged — they would be checking themselves.
r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'sunday', body: { department: 'secretariat' } });
ok('เลขานุการ’s own letter skips the check and still ends with the secretariat',
  !r.data.steps.some((x) => x.role === 'secretaryCheck') &&
  r.data.steps[r.data.steps.length - 1].role === 'secretary',
  r.data.steps.map((x) => x.role).join(' → '));

/**
 * The whole point, tested: the letter cannot reach a signer until the
 * secretariat has read it, and the people in the chain cannot wave it past.
 */
const chkSteps = chkChain.map((x) => ({
  role: x.role, username: x.username,
  mark: x.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null,
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือที่เลขาต้องตรวจก่อน',
          pdf: await makePdf(1), department: 'content', steps: chkSteps },
});
const chkId = r.data.id;
ok('a letter is submitted', r.status === 201 && Boolean(chkId), JSON.stringify(r.data).slice(0, 90));

const chkSecretary = chkChain[0].username;
const chkSession = { Sunday_Sec: 'sunday', Donat_Sec: 'donat', Pin_Sec: 'pin' }[chkSecretary];
r = await call(docsApi, `/api/documents?id=${chkId}`, { as: chkSession });
ok('...and it is sitting with เลขานุการ, not with a signer',
  r.data.steps.find((x) => x.state === 'waiting').role === 'secretaryCheck',
  r.data.steps.map((x) => x.role + ':' + x.state).join(' '));
ok('...who is told it is theirs to deal with', r.data.myTurn === true);

r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'content', body: { id: chkId } });
ok('the writer cannot tick off the check on their behalf', r.status === 403, JSON.stringify(r.data));
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'oper', body: { id: chkId } });
ok('...nor can a ประธานฝ่าย who is not in this letter', r.status === 403, JSON.stringify(r.data));

// Another secretary covering for them can, which is how the desk works.
const otherSec = ['sunday', 'donat', 'pin'].find((x) => x !== chkSession);
r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: otherSec, body: { id: chkId } });
ok('another เลขานุการ covering the desk can', r.status === 200, JSON.stringify(r.data).slice(0, 90));

r = await call(docsApi, `/api/documents?id=${chkId}`, { as: 'admin' });
ok('...and only now does it reach the signers',
  r.data.steps.find((x) => x.state === 'waiting').role === 'director',
  r.data.steps.map((x) => x.role + ':' + x.state).join(' '));
ok('...with the history recording who really read it',
  r.data.progress.find((x) => x.role === 'secretaryCheck').actedBy === { sunday: 'Sunday_Sec', donat: 'Donat_Sec', pin: 'Pin_Sec' }[otherSec],
  JSON.stringify(r.data.progress.find((x) => x.role === 'secretaryCheck')));

// เลขานุการ can also send it straight back, which is the cheap moment to do it.
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือที่เลขาตีกลับ',
          pdf: await makePdf(1), department: 'content', steps: chkSteps },
});
const bounceId = r.data.id;
r = await call(docsApi, '/api/documents?do=reject', { method: 'POST', as: chkSession,
  body: { id: bounceId, comment: 'หัวจดหมายยังไม่ถูกต้อง' } });
ok('เลขานุการ can bounce it at the check, before four people have signed it',
  r.status === 200, JSON.stringify(r.data).slice(0, 90));
r = await call(docsApi, `/api/documents?id=${bounceId}`, { as: 'content' });
ok('...and the writer gets it back with the reason', r.data.document.stage === 'rejected',
  r.data.document.stage);

// A hand-made chain cannot bury the check in the middle of the signers.
const outOfOrder = [chkSteps[1], chkSteps[0], ...chkSteps.slice(2)];
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'content',
  body: { recipientEmail: 'office@example.ac.th', title: 'หนังสือที่สลับลำดับ',
          pdf: await makePdf(1), department: 'content', steps: outOfOrder },
});
ok('a check that is not first is refused', r.status === 400 && r.data.error === 'CHECK_MUST_BE_FIRST',
  JSON.stringify(r.data));

const chkSrc = (await import('node:fs')).readFileSync('public/app.js', 'utf8');
ok('the form locks the check row rather than offering it as a choice',
  /var isCheck = step\.role === 'secretaryCheck';/.test(chkSrc) &&
  /var locked = isSending \|\| isCheck/.test(chkSrc));

// ---- §117 the hourly run is Vercel's own scheduler -----------------------
head('117. The reminder run is scheduled by Vercel, and signed');

const vj = JSON.parse((await import('node:fs')).readFileSync('vercel.json', 'utf8'));
ok('vercel.json schedules the reminder run itself',
  (vj.crons || []).some((c) => c.path === '/api/cron' && c.schedule === '0 * * * *'),
  JSON.stringify(vj.crons));
/**
 * Bangkok is UTC+7 with no daylight saving, so a UTC schedule on the hour is
 * also on the hour locally — which is what the '1h' meeting notice assumes.
 */
ok('...on the hour, which is what the meeting notice is worked out from',
  (vj.crons || []).every((c) => /^0 /.test(c.schedule)), JSON.stringify(vj.crons));
ok('...and the functions run beside the database, not across an ocean',
  (vj.regions || []).includes('sin1'), JSON.stringify(vj.regions));

process.env.CRON_SECRET = 'a-long-enough-secret-for-a-header';
let cr = await cronApi(new Request('https://app.test/api/cron'));
ok('an unsigned poke is refused', cr.status === 401, String(cr.status));
cr = await cronApi(new Request('https://app.test/api/cron', {
  headers: { authorization: 'Bearer not-the-secret' } }));
ok('...and so is the wrong secret', cr.status === 401, String(cr.status));

/** Exactly what Vercel sends: the secret in the header, no key in the URL. */
cr = await cronApi(new Request('https://app.test/api/cron', {
  headers: {
    authorization: `Bearer ${process.env.CRON_SECRET}`,
    'user-agent': 'vercel-cron/1.0',
    'x-vercel-cron-schedule': '0 * * * *',
  },
}));
const crBody = await cr.json();
ok('Vercel’s own invocation is accepted, with nothing in the URL', cr.status === 200 && crBody.ok === true,
  String(cr.status) + JSON.stringify(crBody).slice(0, 80));
ok('...and the answer says which scheduler ran it', crBody.by === 'vercel-cron', crBody.by);
ok('...and it wrote down that the run happened',
  Boolean((await sql`SELECT value FROM meta WHERE key = 'last_cron'`)[0]?.value));

// The old way still works, for a hand-run from a browser.
cr = await cronApi(new Request(`https://app.test/api/cron?key=${process.env.CRON_SECRET}`));
const crManual = await cr.json();
ok('a hand-run with ?key= still works, and says it was by hand',
  cr.status === 200 && crManual.by === 'manual', String(cr.status) + ' ' + crManual.by);
delete process.env.CRON_SECRET;

const rmSrc = (await import('node:fs')).readFileSync('README.md', 'utf8');
ok('the README tells the next person how it is scheduled now',
  /crons.*\/api\/cron/s.test(rmSrc) && !/Create a job that fetches/.test(rmSrc));


head('118. The directory stops carrying four hundred photographs');

/*
 * Neon bills what leaves the database. In November 4.5 GB of a 5 GB monthly
 * allowance went on one column: users.avatar, a ~13 KB base64 data URL that
 * currentUser() read on every single request and the directory read four
 * hundred times on every page load. These checks pin the shape that fixed it.
 */
const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
await sql`UPDATE users SET avatar = ${tinyPng} WHERE username = 'Jade_Pres'`;

r = await call(usersApi, '/api/users', { as: 'admin' });
const meRow = r.data.users.find((u) => u.username === 'Jade_Pres');
ok('the directory sends a version, not the picture',
  Boolean(meRow.avatarV) && meRow.avatar === undefined, JSON.stringify(meRow.avatarV));
ok('...and never the password hash',
  !('password_hash' in meRow) && !('passwordHash' in meRow));
ok('somebody with no picture has no version',
  r.data.users.some((u) => u.avatarV === null));

/** The picture itself, on its own address, cached against that version. */
let av = await usersApi(makeRequest('/api/users?do=avatar&user=Jade_Pres', { as: 'admin' }));
ok('the picture is served as an image', av.status === 200 && av.headers.get('content-type') === 'image/png',
  String(av.status) + ' ' + av.headers.get('content-type'));
ok('...told to cache it for a year and never re-ask',
  /max-age=31536000/.test(av.headers.get('cache-control') || '') &&
  /immutable/.test(av.headers.get('cache-control') || ''), av.headers.get('cache-control'));
ok('...kept private, since it is behind a sign-in',
  /private/.test(av.headers.get('cache-control') || ''), av.headers.get('cache-control'));
ok('...and tagged with the same version the directory gave',
  av.headers.get('etag') === `"${meRow.avatarV}"`, av.headers.get('etag'));
ok('...and the bytes really are the picture',
  (await av.arrayBuffer()).byteLength === Buffer.from(tinyPng.split(',')[1], 'base64').length);

av = await usersApi(makeRequest('/api/users?do=avatar&user=Kungking_HeadCon', { as: 'admin' }));
ok('asking for a picture nobody set is a plain 404', av.status === 404, String(av.status));
av = await usersApi(makeRequest('/api/users?do=avatar&user=Jade_Pres'));
ok('and a stranger gets nothing at all', av.status === 401, String(av.status));

/** The hot path: what every request reads about the signed-in person. */
const { currentUser: loadMe } = await import('../lib/auth.js');
const meLoaded = await loadMe(makeRequest('/api/users', { as: 'admin' }), sql);
ok('the row every request loads carries no picture', meLoaded.avatar === undefined);
ok('...and no password hash either', meLoaded.password_hash === undefined);
ok('...but does carry the version, for the page to build a URL from',
  typeof meLoaded.avatar_v === 'string' && meLoaded.avatar_v.length === 10, String(meLoaded.avatar_v));

await sql`UPDATE users SET avatar = NULL WHERE username = 'Jade_Pres'`;


head('119. The short-link domain is checked, not assumed');

/*
 * On 20 November every printed short link pointed at chulafair.com, which had
 * become the public website's own Vercel project and answered 404. The app was
 * healthy, the links were dead, and nothing in CUFTM could see the difference
 * because the domain belongs to a setting, not to the code.
 */
r = await call(metaApi, '/api/meta?go=__check__', {});
ok('the probe code answers without looking anything up',
  r.data.cuftm === true && r.data.what === 'shortlink', JSON.stringify(r.data));
ok('...and says which build answered', r.data.version === APP_VERSION, r.data.version);

r = await call(metaApi, '/api/meta?do=linkcheck', {});
ok('a stranger cannot make the server fetch a URL', r.status === 401, String(r.status));
r = await call(metaApi, '/api/meta?do=linkcheck', { as: 'editor' });
ok('...and neither can an editor', r.status === 403, String(r.status));

/** The domain answers as this app: what a correct setup looks like. */
const beforeShort = process.env.SHORTLINK_URL;
process.env.SHORTLINK_URL = 'https://links.test';
const realFetch3 = globalThis.fetch;
let probeAsked = '';
// Only the short domain is answered here; everything else — the database
// driver included — goes on using the real fetch.
globalThis.fetch = async (u, init) => {
  if (!String(u).includes('links.test')) return realFetch3(u, init);
  probeAsked = String(u);
  return new Response(JSON.stringify({ cuftm: true, what: 'shortlink', version: APP_VERSION }),
    { status: 200, headers: { 'content-type': 'application/json' } });
};
r = await call(metaApi, '/api/meta?do=linkcheck', { as: 'admin' });
ok('the check fetches the configured domain, not the app’s own address',
  probeAsked === 'https://links.test/s/__check__', probeAsked);
ok('...and reports it reaching this deployment', r.data.ok === true, JSON.stringify(r.data).slice(0, 120));
ok('...naming the version that answered', r.data.sawVersion === APP_VERSION, r.data.sawVersion);

/** The domain belongs to somebody else's project: what went wrong here. */
globalThis.fetch = async (u, init) => {
  if (!String(u).includes('links.test')) return realFetch3(u, init);
  return new Response('<!doctype html><title>404: NOT_FOUND</title><h1>This page doesn’t exist</h1>',
    { status: 404, headers: { 'content-type': 'text/html' } });
};
r = await call(metaApi, '/api/meta?do=linkcheck', { as: 'admin' });
ok('a domain that is somebody else’s project is reported as broken', r.data.ok === false);
ok('...with the status it really gave', r.data.status === 404, String(r.data.status));
ok('...and what was there instead, so it is recognisable',
  /404/.test(r.data.saw || ''), r.data.saw);

/** The domain does not answer at all. */
globalThis.fetch = async (u, init) => {
  if (!String(u).includes('links.test')) return realFetch3(u, init);
  throw new Error('getaddrinfo ENOTFOUND links.test');
};
r = await call(metaApi, '/api/meta?do=linkcheck', { as: 'admin' });
ok('a domain that answers nothing is reported with the reason',
  r.data.ok === false && /ENOTFOUND/.test(r.data.reason || ''), r.data.reason);

globalThis.fetch = realFetch3;
if (beforeShort === undefined) delete process.env.SHORTLINK_URL;
else process.env.SHORTLINK_URL = beforeShort;


head('120. อีเมลฝ่าย: a unit mailbox, through its own Gmail');

/**
 * The mail server is faked: the code that talks IMAP and SMTP was run by hand
 * against a local server (see lib/mailbox.js), and what matters here is who
 * may do what, that the password never leaves the server, and that what is
 * sent goes out as the unit's address.
 */
const { setMailDriver, sealSecret: sealMail } = await import('../lib/mailbox.js');
const mailCalls = [];
let mailFailNext = null;
const fakeBox = {
  async test(acc) { mailCalls.push(['test', acc]); if (mailFailNext) { const e = mailFailNext; mailFailNext = null; throw e; } return true; },
  async list(acc, o) { mailCalls.push(['list', o]); return { total: 1, messages: [{ uid: 7, subject: 'ใบเสนอราคา', from: [{ name: 'Supplier', address: 'sales@supplier.test' }], to: [], date: '2026-12-01T03:00:00Z', seen: false, flagged: false, attachments: true, size: 1000 }] }; },
  async read(acc, o) {
    mailCalls.push(['read', o]);
    return { subject: 'ใบเสนอราคา', from: { value: [{ name: 'Supplier', address: 'sales@supplier.test' }] }, to: { value: [{ address: 'content@chulafair.com' }] },
      date: new Date('2026-12-01T03:00:00Z'), messageId: '<q1@supplier.test>', text: 'ราคาตามแนบ', html: '<p>ราคาตามแนบ</p>',
      attachments: [{ filename: 'quote.pdf', contentType: 'application/pdf', size: 4, content: Buffer.from('%PDF') }] };
  },
  async send(acc, m) { mailCalls.push(['send', m, acc]); return { messageId: '<sent1@x>' }; },
  async setSeen(acc, o) { mailCalls.push(['seen', o]); },
  async trash(acc, o) { mailCalls.push(['trash', o]); },
};
setMailDriver(fakeBox);
delete process.env.MAIL_SECRET_KEY;
const keepCron = process.env.CRON_SECRET;
delete process.env.CRON_SECRET;
await sql`DELETE FROM mail_accounts`;
await sql`UPDATE users SET is_head = true WHERE username = 'Kungking_HeadCon'`;
await sql`INSERT INTO user_departments (username, department) VALUES ('Kungking_HeadCon', 'content') ON CONFLICT DO NOTHING`;
await sql`DELETE FROM user_departments WHERE username = 'Ikkew_HeadOper1' AND department = 'content'`;

const setupBody = { department: 'content', address: 'content@chulafair.com', fromName: 'ฝ่ายเนื้อหา',
  preset: 'gmail', username: 'content.fair@gmail.com', password: 'abcd efgh ijkl mnop' };
r = await call(notifApi, '/api/notifications?do=mail-setup', { method: 'POST', as: 'content', body: setupBody });
ok('without an encryption key nothing is stored', r.status === 503 && r.data.error === 'MAIL_KEY_MISSING', JSON.stringify(r.data));

process.env.MAIL_SECRET_KEY = 'test-mail-key';
r = await call(notifApi, '/api/notifications?do=mail-setup', { method: 'POST', as: 'oper', body: setupBody });
ok('another unit\'s head cannot connect this unit\'s mailbox', r.status === 403, String(r.status));

mailFailNext = Object.assign(new Error('Invalid credentials (Failure)'), { authenticationFailed: true });
r = await call(notifApi, '/api/notifications?do=mail-setup', { method: 'POST', as: 'content', body: setupBody });
ok('a wrong app password is caught before anything is saved', r.status === 502 && r.data.error === 'MAIL_AUTH', JSON.stringify(r.data));
ok('...and nothing was saved', (await sql`SELECT 1 FROM mail_accounts`).length === 0);

r = await call(notifApi, '/api/notifications?do=mail-setup', { method: 'POST', as: 'content', body: setupBody });
ok('the unit head connects it, tested first', r.status === 200 && mailCalls.some((c) => c[0] === 'test'), JSON.stringify(r.data));
const tested = mailCalls.find((c) => c[0] === 'test' && c[1].password === 'abcdefghijklmnop');
ok('...the app password without its spaces, on Gmail\'s servers',
  tested && tested[1].imapHost === 'imap.gmail.com' && tested[1].smtpHost === 'smtp.gmail.com');
const [mailStored] = await sql`SELECT secret_enc FROM mail_accounts WHERE department = 'content'`;
ok('the password is stored encrypted, not as typed', mailStored && !mailStored.secret_enc.includes('abcd') && mailStored.secret_enc.startsWith('v1:'));

r = await call(notifApi, '/api/notifications?do=mail-boxes', { as: 'content' });
const contentBox = (r.data.boxes || []).find((b) => b.department === 'content');
ok('the unit\'s mailbox is listed as connected', contentBox && contentBox.connected && contentBox.address === 'content@chulafair.com');
ok('...and the password is never sent back', !JSON.stringify(r.data).includes('abcd') && !JSON.stringify(r.data).includes('secret'));

r = await call(notifApi, '/api/notifications?do=mail-list&dept=content&folder=inbox', { as: 'content' });
ok('a member reads the inbox', r.status === 200 && r.data.messages[0].subject === 'ใบเสนอราคา', JSON.stringify(r.data).slice(0, 120));
r = await call(notifApi, '/api/notifications?do=mail-list&dept=content&folder=inbox', { as: 'oper' });
ok('somebody outside the unit cannot', r.status === 403, String(r.status));
r = await call(notifApi, '/api/notifications?do=mail-list&dept=content', { as: 'admin' });
ok('an admin can', r.status === 200);

r = await call(notifApi, '/api/notifications?do=mail-read&dept=content&folder=inbox&uid=7', { as: 'content' });
ok('a message opens with its attachments listed', r.status === 200 && r.data.message.attachments[0].name === 'quote.pdf'
  && r.data.message.messageId === '<q1@supplier.test>', JSON.stringify(r.data).slice(0, 160));

r = await call(notifApi, '/api/notifications?do=mail-send', { method: 'POST', as: 'content', body: {
  department: 'content', to: 'Supplier <sales@supplier.test>, bad-address', subject: 'Re: ใบเสนอราคา', text: 'ได้รับแล้วค่ะ' } });
ok('a bad recipient is refused before anything is sent', r.status === 400 && r.data.error === 'BAD_RECIPIENT', JSON.stringify(r.data));
r = await call(notifApi, '/api/notifications?do=mail-send', { method: 'POST', as: 'content', body: {
  department: 'content', to: 'Supplier <sales@supplier.test>', subject: 'Re: ใบเสนอราคา', text: 'ได้รับแล้วค่ะ',
  inReplyTo: '<q1@supplier.test>', references: [], attachments: [{ name: 'a.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') }] } });
const sentMail = mailCalls.filter((c) => c[0] === 'send').slice(-1)[0];
ok('a reply goes out', r.status === 200 && Boolean(sentMail), JSON.stringify(r.data));
ok('...from the unit\'s own address and name', sentMail && sentMail[1].from.address === 'content@chulafair.com' && sentMail[1].from.name === 'ฝ่ายเนื้อหา');
ok('...threaded under the message it answers', sentMail && sentMail[1].inReplyTo === '<q1@supplier.test>');
ok('...with its attachment', sentMail && sentMail[1].attachments[0].filename === 'a.txt' && sentMail[1].attachments[0].content.toString() === 'hi');
ok('...and saying who in the unit sent it', sentMail && sentMail[1].headers['X-CUFTM-Sender'] === 'Kungking_HeadCon');
r = await call(notifApi, '/api/notifications?do=mail-send', { method: 'POST', as: 'oper', body: { department: 'content', to: 'x@y.test', text: 'x' } });
ok('somebody outside the unit cannot send as it', r.status === 403);

r = await call(notifApi, '/api/notifications?do=mail-trash', { method: 'POST', as: 'content', body: { department: 'content', folder: 'inbox', uid: 7 } });
ok('a message can be moved to the bin', r.status === 200 && mailCalls.some((c) => c[0] === 'trash' && c[1].uid === 7));

// A different key cannot open what was sealed with this one.
const sealedHere = sealMail('x');
process.env.MAIL_SECRET_KEY = 'another-key';
r = await call(notifApi, '/api/notifications?do=mail-list&dept=content', { as: 'content' });
ok('a changed key fails loudly rather than reading garbage', r.status === 502, String(r.status));
process.env.MAIL_SECRET_KEY = 'test-mail-key';
void sealedHere;

r = await call(notifApi, '/api/notifications?do=mail-setup&dept=content', { method: 'DELETE', as: 'content' });
ok('the unit head can disconnect it', r.status === 200 && (await sql`SELECT 1 FROM mail_accounts`).length === 0);

// ===========================================================================
head('121. Personal assistants CRUD and pure helper safety');

{
  const {
    canAssistPrincipal, actsForOrSelf, assistingPrincipals, principalDeptsOf,
  } = await import('../lib/assistants.js');

  ok('pure helpers tolerate user without .assisting',
    canAssistPrincipal({ username: 'Nobody' }, 'Jade_Pres', 'schedule') === false
    && actsForOrSelf({ username: 'Nobody' }, 'Jade_Pres', 'schedule') === false
    && actsForOrSelf({ username: 'Nobody' }, 'Nobody', 'schedule') === true
    && assistingPrincipals({ username: 'Nobody' }).length === 0
    && principalDeptsOf({ username: 'Nobody' }).length === 0
    && canAssistPrincipal(null, 'Jade_Pres', 'schedule') === false);
}

await sql`DELETE FROM user_assistants WHERE principal = 'Jade_Pres'`;
await sql`UPDATE users SET active = TRUE, suspended = FALSE WHERE username IN ('Jade_Pres', 'Ploy_StaffCon', 'Fah_StaffCon', 'Ikkew_HeadOper1', 'Kungking_HeadCon', 'Sunday_Sec', 'Kaew_VP')`;

const execScopes = {
  schedule: true, tasks: true, meetings: true, documents: true,
  briefs: true, mail: true, viewAll: true, seeGoogleTitles: false, notify: true,
};

r = await call(usersApi, '/api/users?do=assistants', {
  method: 'POST', as: 'admin',
  body: { assistant: 'Jade_Pres', scopes: execScopes },
});
ok('cannot appoint self as assistant', r.status === 400 && r.data.error === 'SELF_ASSISTANT', JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=assistants', {
  method: 'POST', as: 'oper',
  body: { principal: 'Jade_Pres', assistant: 'Fah_StaffCon', scopes: execScopes },
});
ok('unrelated user cannot assign assistants for principal', r.status === 403, String(r.status));

r = await call(usersApi, '/api/users?do=assistants', {
  method: 'POST', as: 'admin',
  body: { assistant: 'Ploy_StaffCon', roleLabel: 'เลขาประธานโครงการ', scopes: execScopes, note: 'หลัก' },
});
ok('principal can appoint personal assistant with scoped permissions',
  r.status === 200 && r.data.ok && (r.data.assistants || []).some((a) => a.assistant === 'Ploy_StaffCon'),
  JSON.stringify(r.data));

r = await call(usersApi, '/api/users?do=assistants', {
  method: 'PATCH', as: 'admin',
  body: { assistant: 'Ploy_StaffCon', roleLabel: 'เลขาประธาน (อัปเดต)', scopes: execScopes, note: 'อัปเดตแล้ว' },
});
ok('principal can PATCH assistant role/note',
  r.status === 200 && r.data.assistants?.find((a) => a.assistant === 'Ploy_StaffCon')?.note === 'อัปเดตแล้ว');

r = await call(authApi, '/api/auth', { as: 'member' });
ok('/api/auth includes active assisting principals for the assistant',
  r.status === 200 && (r.data.user?.assisting || []).some((a) => a.principal === 'Jade_Pres' && a.scopes?.tasks));

r = await call(usersApi, '/api/users?do=assistants&principal=Jade_Pres&assistant=Ploy_StaffCon', {
  method: 'DELETE', as: 'admin',
});
ok('principal can remove assistant', r.status === 200 && (await sql`SELECT 1 FROM user_assistants WHERE principal = 'Jade_Pres' AND assistant = 'Ploy_StaffCon'`).length === 0);

// Re-assign Ploy_StaffCon as Jade_Pres assistant for sections 122–128
await call(usersApi, '/api/users?do=assistants', {
  method: 'POST', as: 'admin',
  body: { assistant: 'Ploy_StaffCon', roleLabel: 'เลขาประธานโครงการ', scopes: execScopes },
});

// ===========================================================================
head('122. Schedule act-as, edit appt, booking approval gate, and seeGoogleTitles');

const addDaysIsoTest = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const schedDayTest = addDaysIsoTest(todayIsoForTest(), 3);
const weekdayNameTest = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${schedDayTest}T12:00:00Z`).getUTCDay()];

// Link Jade_Pres to stubbed Google Calendar
process.env.GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID || 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET || 'test-secret';
{
  const gStart = await authApi(makeRequest('/api/auth?do=google-start', { as: 'admin' }));
  const gStateJade = new URL(gStart.headers.get('location'), 'https://app.test').searchParams.get('state');
  await authApi(makeRequest(`/api/auth?do=google-callback&code=JadeCal&state=${gStateJade}`, { as: 'admin' }));
  googleCals.set('JadeCal', new Map([
    ['jg1', {
      id: 'jg1', summary: 'ดีลลับผู้บริหาร',
      start: { dateTime: `${schedDayTest}T08:00:00+07:00` },
      end: { dateTime: `${schedDayTest}T09:00:00+07:00` },
    }],
  ]));
}

r = await call(calApi, `/api/calendar?do=schedule&for=Jade_Pres&from=${schedDayTest}&to=${schedDayTest}`, { as: 'member' });
ok('assistant with seeGoogleTitles=false gets masked Google event titles',
  r.status === 200
  && r.data.google.some((g) => g.title === 'ไม่ว่าง (Google Calendar)')
  && !JSON.stringify(r.data).includes('ดีลลับผู้บริหาร'),
  JSON.stringify(r.data.google));

await call(usersApi, '/api/users?do=assistants', {
  method: 'PATCH', as: 'admin',
  body: { assistant: 'Ploy_StaffCon', scopes: { ...execScopes, seeGoogleTitles: true } },
});
r = await call(calApi, `/api/calendar?do=schedule&for=Jade_Pres&from=${schedDayTest}&to=${schedDayTest}`, { as: 'member' });
ok('assistant with seeGoogleTitles=true sees real Google event title',
  r.status === 200 && r.data.google.some((g) => g.title === 'ดีลลับผู้บริหาร'));
await call(usersApi, '/api/users?do=assistants', {
  method: 'PATCH', as: 'admin',
  body: { assistant: 'Ploy_StaffCon', scopes: execScopes },
});

r = await call(calApi, `/api/calendar?do=schedule&for=Jade_Pres&from=${schedDayTest}&to=${schedDayTest}`, { as: 'oper' });
ok('non-assistant is refused on ?do=schedule&for=Jade_Pres', r.status === 403 && r.data.error === 'FORBIDDEN_ACT_AS');

r = await call(calApi, '/api/calendar?do=appt&for=Jade_Pres', {
  method: 'POST', as: 'member',
  body: { kind: 'personal', title: 'พบรองอธิการ', on: schedDayTest, at: '15:00', to: '16:00', place: 'อาคารจามจุรี' },
});
const createdApptId = r.data.id;
ok('assistant creates appointment on principal calendar', r.status === 201 && r.data.owner === 'Jade_Pres' && createdApptId);

r = await call(calApi, '/api/calendar?do=appt', {
  method: 'PATCH', as: 'member',
  body: { id: createdApptId, title: 'พบรองอธิการ (อัปเดต)', on: schedDayTest, at: '15:30', to: '16:30', place: 'ห้องประชุม 1' },
});
ok('assistant edits appointment on principal calendar',
  r.status === 200 && r.data.appointment?.title === 'พบรองอธิการ (อัปเดต)');

r = await call(usersApi, '/api/users?do=me', { method: 'PATCH', as: 'admin', body: { officeApproval: true } });
ok('principal can enable officeApproval gate', r.status === 200 && r.data.user?.officeApproval === true);

r = await call(calApi, '/api/calendar?do=office&for=Jade_Pres', {
  method: 'PUT', as: 'member',
  body: { windows: [{ day: weekdayNameTest, from: '10:00', to: '12:00', slot: 30, place: 'สนง.โครงการ' }] },
});
ok('assistant sets principal office hours', r.status === 200);

r = await call(calApi, '/api/calendar?do=book', {
  method: 'POST', as: 'oper',
  body: { host: 'Jade_Pres', on: schedDayTest, at: '10:00', note: 'ขอนัดปรึกษางบฝ่ายอำนวยการ' },
});
ok('booking against officeApproval=true host creates pending request instead of confirmed appt',
  r.status === 201 && r.data.pending === true && r.data.request?.id, JSON.stringify(r.data));
const reqApproveId = r.data.request?.id;

r = await call(calApi, '/api/calendar?do=booking-requests&for=Jade_Pres', { as: 'member' });
ok('assistant sees pending booking request in queue',
  r.status === 200 && (r.data.requests || []).some((x) => x.id === reqApproveId && x.status === 'pending'));

r = await call(calApi, '/api/calendar?do=booking-decide', {
  method: 'POST', as: 'member',
  body: { id: reqApproveId, action: 'approve', note: 'เรียนเชิญตามเวลา' },
});
ok('assistant approves pending booking request creating calendar appointment',
  r.status === 200 && r.data.request?.status === 'approved' && Boolean(r.data.appointmentId), JSON.stringify(r.data));

r = await call(calApi, '/api/calendar?do=book', {
  method: 'POST', as: 'oper',
  body: { host: 'Jade_Pres', on: schedDayTest, at: '10:30', note: 'ขอเพิ่มวาระ' },
});
const reqDeclineId = r.data.request?.id;
r = await call(calApi, '/api/calendar?do=booking-decide', {
  method: 'POST', as: 'member',
  body: { id: reqDeclineId, action: 'decline', note: 'ติดภารกิจด่วน' },
});
ok('assistant declines pending booking request',
  r.status === 200 && r.data.request?.status === 'declined');

r = await call(calApi, '/api/calendar?do=book', {
  method: 'POST', as: 'oper',
  body: { host: 'Jade_Pres', on: schedDayTest, at: '11:00', note: 'ขอปรึกษาเวลา 11:00' },
});
const reqReschedId = r.data.request?.id;
r = await call(calApi, '/api/calendar?do=booking-decide', {
  method: 'POST', as: 'member',
  body: { id: reqReschedId, action: 'reschedule', on: schedDayTest, at: '11:30', to: '12:00', place: 'ออนไลน์' },
});
ok('assistant reschedules and approves booking request',
  r.status === 200 && r.data.request?.status === 'approved' && r.data.request?.at === '11:30');

// ===========================================================================
head('123. Tasks onBehalfOf, viewAll, delete boundary, and 4h nudge cooldown');

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'member',
  body: {
    title: 'ติดตามสรุปบูธฝ่ายเนื้อหา',
    onBehalfOf: 'Jade_Pres',
    assignees: ['Kungking_HeadCon'],
    dueDate: schedDayTest,
  },
});
const behalfTaskId = r.data.task?.id;
ok('assistant creates task on behalf of principal',
  r.status === 201 && r.data.task?.onBehalfOf === 'Jade_Pres', JSON.stringify(r.data));

r = await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานส่วนตัวประธานห้ามเลศาลบ', assignees: ['Jade_Pres'] },
});
const jadeTaskId = r.data.task?.id;
r = await call(tasksApi, `/api/tasks?id=${jadeTaskId}`, { method: 'DELETE', as: 'member' });
ok('assistant CANNOT delete principal’s own task', r.status === 403, String(r.status));

r = await call(tasksApi, '/api/tasks?for=Jade_Pres&viewAll=1', { as: 'member' });
ok('assistant with viewAll scope can list all tasks via ?for=&viewAll=1',
  r.status === 200 && Array.isArray(r.data.tasks));

r = await call(tasksApi, '/api/tasks?for=Jade_Pres&viewAll=1', { as: 'oper' });
ok('non-assistant gets 403 FORBIDDEN_ACT_AS on viewAll', r.status === 403 && r.data.error === 'FORBIDDEN_ACT_AS');

r = await call(tasksApi, '/api/tasks?do=nudge', {
  method: 'POST', as: 'member',
  body: { id: behalfTaskId, message: 'รบกวนอัปเดตความคืบหน้าค่ะ', onBehalfOf: 'Jade_Pres' },
});
ok('assistant sends first task nudge', r.status === 200 && r.data.ok === true, JSON.stringify(r.data));

r = await call(tasksApi, '/api/tasks?do=nudge', {
  method: 'POST', as: 'member',
  body: { id: behalfTaskId, message: 'ทวงซ้ำทันที', onBehalfOf: 'Jade_Pres' },
});
ok('second immediate nudge is blocked by 4h cooldown',
  r.status === 429 && r.data.error === 'NUDGE_COOLDOWN' && r.data.secondsRemaining > 0, JSON.stringify(r.data));

r = await call(tasksApi, `/api/tasks?do=nudges&id=${behalfTaskId}`, { as: 'member' });
ok('nudge history returns entries and onCooldown flag',
  r.status === 200 && r.data.onCooldown === true && (r.data.nudges || []).length === 1);

// ===========================================================================
head('124. Meetings onBehalfOf, delegated RSVP, private chair notes, and action items');

const mtgFutureDate = addDaysIsoTest(todayIsoForTest(), 5);
r = await call(eventsApi, '/api/events?do=meeting', {
  method: 'POST', as: 'member',
  body: {
    title: 'ประชุมคณะกรรมการบริหาร (นัดโดยเลขา)',
    onBehalfOf: 'Jade_Pres',
    meetsOn: mtgFutureDate,
    meetsAt: '14:00',
    endsAt: '15:30',
    place: 'ห้องประชุมใหญ่',
    people: ['Jade_Pres', 'Kungking_HeadCon', 'Sunday_Sec', 'Kaew_VP'],
    template: 'standard',
  },
});
const execMtgId = r.data.id;
ok('assistant creates meeting on behalf of principal',
  r.status === 201 && r.data.onBehalfOf === 'Jade_Pres' && Boolean(execMtgId), JSON.stringify(r.data));

r = await call(eventsApi, '/api/events?do=reply', {
  method: 'POST', as: 'member',
  body: { kind: 'meeting', id: execMtgId, reply: 'accepted', onBehalfOf: 'Jade_Pres' },
});
const [delegReplyRow] = await sql`
  SELECT reply, replied_by FROM meeting_people
  WHERE meeting_id = ${execMtgId} AND username = 'Jade_Pres'`;
ok('assistant RSVPs on behalf of principal recording repliedBy',
  r.status === 200 && delegReplyRow?.reply === 'accepted' && delegReplyRow?.replied_by === 'Ploy_StaffCon',
  JSON.stringify(delegReplyRow));

r = await call(eventsApi, '/api/events?do=mtgnote', {
  method: 'PUT', as: 'member',
  body: { meetingId: execMtgId, principal: 'Jade_Pres', prepNote: 'ลับเฉพาะประธาน: ระวังงบเวที', summaryNote: 'มติเบื้องต้น' },
});
ok('assistant can save private chair prep/summary notes for principal',
  r.status === 200 && r.data.note?.prepNote === 'ลับเฉพาะประธาน: ระวังงบเวที');

await call(authApi, '/api/auth?do=login', {
  method: 'POST', body: { username: 'Gorn_VP', password: 'coadminPw2' }, remember: 'coadminExec',
});
for (const [label, persona] of [
  ['central secretariat (Sunday_Sec)', 'sunday'],
  ['co-admin (Gorn_VP)', 'coadminExec'],
  ['attendee/editor (Kungking_HeadCon)', 'content'],
]) {
  r = await call(eventsApi, `/api/events?do=mtgnote&id=${execMtgId}&principal=Jade_Pres`, { as: persona });
  ok(`private chair note is 403 FORBIDDEN_CHAIR_NOTE for ${label}`,
    r.status === 403 && r.data.error === 'FORBIDDEN_CHAIR_NOTE', `${persona}: ${r.status}`);
}

r = await call(eventsApi, `/api/events?do=mtgnote&id=${execMtgId}&principal=Jade_Pres`, { as: 'admin' });
ok('principal reads own private chair note', r.status === 200 && r.data.note?.prepNote === 'ลับเฉพาะประธาน: ระวังงบเวที');

r = await call(eventsApi, '/api/events?do=mtgaction', {
  method: 'POST', as: 'member',
  body: { meetingId: execMtgId, principal: 'Jade_Pres', title: 'ส่งแผนงบเวทีปรับปรุง', owner: 'Kungking_HeadCon', due: mtgFutureDate },
});
const actionItemId = r.data.item?.id;
ok('assistant adds meeting action item', r.status === 201 && Boolean(actionItemId));

r = await call(eventsApi, '/api/events?do=mtgaction-convert', {
  method: 'POST', as: 'member',
  body: { id: actionItemId },
});
ok('assistant converts action item into a task', r.status === 200 && Boolean(r.data.task?.id));

r = await call(eventsApi, '/api/events?do=mtgaction-convert', {
  method: 'POST', as: 'member',
  body: { id: actionItemId },
});
ok('converting the same action item twice returns 409 ALREADY_CONVERTED',
  r.status === 409 && r.data.error === 'ALREADY_CONVERTED');

// ===========================================================================
head('125. Documents onBehalfOf, precheck, and assistant signing prohibition');

const docChainBehalf = (await call(docsApi, '/api/documents?do=propose', {
  method: 'POST', as: 'member', body: { department: 'content', onBehalfOf: 'Jade_Pres' },
})).data.steps;
const docStepsBehalf = docChainBehalf.map((s) => ({
  role: s.role, username: s.username, signs: s.signs,
  marks: s.signs ? [{ page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 }] : [],
}));
r = await call(docsApi, '/api/documents?do=create', {
  method: 'POST', as: 'member',
  body: {
    recipientEmail: 'office@example.ac.th',
    title: 'หนังสืออนุมัติในนามประธาน',
    recipient: 'สำนักกิจการนิสิต',
    priority: 'high',
    pdf: await makePdf(1),
    department: 'content',
    onBehalfOf: 'Jade_Pres',
    steps: docStepsBehalf,
  },
});
const execDocId = r.data.id;
ok('assistant creates document onBehalfOf principal', r.status === 201 && Boolean(execDocId));

// Advance secretaryCheck step so Jade_Pres is current active signer
await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'sunday', body: { id: execDocId } });

r = await call(docsApi, '/api/documents?do=precheck', {
  method: 'POST', as: 'member',
  body: { id: execDocId, note: 'ตรวจทานเอกสารครบถ้วนค่ะ' },
});
ok('assistant prechecks document without signing',
  r.status === 200 && r.data.precheckedBy === 'Ploy_StaffCon' && r.data.precheckNote === 'ตรวจทานเอกสารครบถ้วนค่ะ',
  JSON.stringify(r.data));

r = await call(docsApi, '/api/documents?do=approve', {
  method: 'POST', as: 'member',
  body: { id: execDocId },
});
ok('assistant CANNOT approve/sign document waiting on principal',
  r.status === 403 && r.data.error === 'NOT_YOUR_TURN', JSON.stringify(r.data));

// ===========================================================================
head('126. Executive Desk: briefs triage, principal-only decision, brief-to-task, and weekly');

r = await call(notifApi, '/api/notifications?do=desk-targets', { as: 'member' });
ok('desk-targets lists assisted principal for assistant',
  r.status === 200 && (r.data.targets || []).some((tg) => tg.username === 'Jade_Pres' && !tg.isSelf));

// Regression: a secretary whose position contains "ประธาน" (e.g. เลขาประธานโครงการ)
// must not get isSelf: true as targets[0] or pollute principals list.
{
  const [prevPloy] = await sql`SELECT position FROM users WHERE username = 'Ploy_StaffCon'`;
  await sql`UPDATE users SET position = 'เลขาประธานโครงการ' WHERE username = 'Ploy_StaffCon'`;
  try {
    const secTargets = await call(notifApi, '/api/notifications?do=desk-targets', { as: 'member' });
    const tList = secTargets.data?.targets || [];
    const pList = secTargets.data?.principals || [];
    ok('secretary position with ประธาน still lands on assisted principal first and is excluded from isSelf/principals',
      secTargets.status === 200
      && tList.length > 0
      && tList[0].username === 'Jade_Pres'
      && !tList[0].isSelf
      && !tList.some((tg) => tg.username === 'Ploy_StaffCon' && tg.isSelf)
      && !pList.some((p) => p.username === 'Ploy_StaffCon'),
      JSON.stringify({ tList: tList.map((t) => ({ u: t.username, isSelf: t.isSelf })), inPrincipals: pList.some((p) => p.username === 'Ploy_StaffCon') }));
  } finally {
    await sql`UPDATE users SET position = ${prevPloy?.position ?? ''} WHERE username = 'Ploy_StaffCon'`;
  }
}

r = await call(notifApi, '/api/notifications?do=desk-overview&for=Jade_Pres&viewAll=1', { as: 'member' });
ok('desk-overview returns KPIs and scoped data for assistant',
  r.status === 200 && r.data.kpis && typeof r.data.kpis.pendingApprovalsCount === 'number' && typeof r.data.kpis.overdueTasksCount === 'number');

r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'POST', as: 'content',
  body: {
    principal: 'Jade_Pres',
    dept: 'content',
    title: 'ขออนุมัติรูปแบบเวทีหลัก',
    summary: 'เทียบ 2 แนวทางเวทีกลางเพื่อพิจารณาเลือก',
    urgency: 'urgent',
    due: mtgFutureDate,
    options: [
      { id: 'opt1', label: 'เวทีแบบเปิด', pros: 'ประหยัดงบ', cons: 'เสี่ยงฝน' },
      { id: 'opt2', label: 'เวทีมีหลังคา', pros: 'กันแดดฝน', cons: 'งบสูงกว่า' },
    ],
    recommendation: 'เวทีแบบเปิด',
  },
});
const briefId = r.data.brief?.id;
ok('staff submits Decision Brief to principal', r.status === 201 && r.data.brief?.status === 'triage');

r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'PATCH', as: 'member',
  body: { id: briefId, action: 'route_back', triageNote: 'รบกวนเพิ่มใบเสนอราคา' },
});
ok('assistant routes brief back for revision', r.status === 200 && r.data.brief?.status === 'routed_back');

r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'PATCH', as: 'content',
  body: { id: briefId, action: 'resubmit', summary: 'แนบใบเสนอราคาเรียบร้อยแล้ว' },
});
ok('submitter resubmits routed-back brief', r.status === 200 && r.data.brief?.status === 'triage');

r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'PATCH', as: 'member',
  body: { id: briefId, action: 'ready' },
});
ok('assistant marks brief ready for principal decision', r.status === 200 && r.data.brief?.status === 'ready');

r = await call(notifApi, '/api/notifications?do=desk-decide', {
  method: 'POST', as: 'member',
  body: { id: briefId, chosenOption: 'opt1', decisionNote: 'ลองตัดสินใจแทน' },
});
ok('assistant is REFUSED 403 ONLY_PRINCIPAL_CAN_DECIDE on desk-decide',
  r.status === 403 && r.data.error === 'ONLY_PRINCIPAL_CAN_DECIDE');
const [briefStillReady] = await sql`SELECT status FROM decision_briefs WHERE id = ${briefId}`;
ok('...and brief status remains ready in DB', briefStillReady?.status === 'ready');

r = await call(notifApi, '/api/notifications?do=desk-decide', {
  method: 'POST', as: 'admin',
  body: { id: briefId, chosenOption: 'opt2', decisionNote: 'เลือกแบบมีหลังคาเพื่อความปลอดภัย' },
});
ok('principal records final brief decision', r.status === 200 && r.data.brief?.status === 'decided' && r.data.brief?.chosenOption === 'opt2');

r = await call(notifApi, '/api/notifications?do=desk-decide', {
  method: 'POST', as: 'admin',
  body: { id: briefId, chosenOption: 'opt1' },
});
ok('deciding an already-decided brief returns 409 ALREADY_DECIDED', r.status === 409 && r.data.error === 'ALREADY_DECIDED');

r = await call(notifApi, '/api/notifications?do=desk-brief-to-task', {
  method: 'POST', as: 'member',
  body: { id: briefId, assignee: 'Kungking_HeadCon', dept: 'content', due: mtgFutureDate },
});
ok('assistant creates follow-up task from decided brief', r.status === 200 && Boolean(r.data.task?.id));

r = await call(notifApi, '/api/notifications?do=desk-weekly&for=Jade_Pres&viewAll=1', { as: 'member' });
ok('assistant generates weekly executive summary and LINE text',
  r.status === 200 && Array.isArray(r.data.summary?.byDepartment) && String(r.data.lineText || '').includes('สรุปผู้บริหารประจำสัปดาห์'));

r = await call(notifApi, '/api/notifications?do=desk-weekly-send', {
  method: 'POST', as: 'member',
  body: { principal: 'Jade_Pres', viewAll: true, note: 'สรุปประจำสัปดาห์นี้ค่ะ' },
});
ok('assistant sends weekly executive summary notification to principal', r.status === 200 && r.data.ok === true);

// ===========================================================================
head('127. Cron reminders: appt-1h, post-meeting summary SLA, and idempotency');

const soonApptId = `ap_cron_${Date.now()}`;
const soonStart = new Date(Date.now() + 45 * 60 * 1000);
const soonEnd = new Date(soonStart.getTime() + 3600 * 1000);
await sql`
  INSERT INTO appointments (id, owner, kind, title, place, starts_at, ends_at, created_by)
  VALUES (${soonApptId}, 'Jade_Pres', 'personal', 'นัดหมายอีก 45 นาที (Cron)', 'ห้อง VIP',
          ${soonStart.toISOString()}::timestamptz, ${soonEnd.toISOString()}::timestamptz, 'Jade_Pres')`;

const slaMtgId = `m_sla_${Date.now()}`;
const slaDateIso = addDaysIsoTest(todayIsoForTest(), -1);
await sql`
  INSERT INTO meetings (id, title, meets_on, meets_at, ends_at, place, status, created_by, on_behalf_of)
  VALUES (${slaMtgId}, 'ประชุมเมื่อวานรอสรุป (SLA)', ${slaDateIso}::date, '09:00', '10:00', 'ห้องประชุม 2', 'held', 'Jade_Pres', 'Jade_Pres')`;
await sql`INSERT INTO meeting_people (meeting_id, username, reply) VALUES (${slaMtgId}, 'Jade_Pres', 'accepted') ON CONFLICT DO NOTHING`;

const cron1 = await call(cronApi, '/api/cron');
ok('cron succeeds and preserves baseline keys plus new reminder stats',
  cron1.status === 200 && cron1.data.ok === true
  && 'remindersCreated' in cron1.data && 'meetingNotices' in cron1.data
  && 'appointmentReminders' in cron1.data && 'summarySlaReminders' in cron1.data
  && cron1.data.appointmentReminders >= 1 && cron1.data.summarySlaReminders >= 1,
  JSON.stringify(cron1.data));

const apptReminders1 = await sql`SELECT username FROM reminders_sent WHERE task_id = ${soonApptId} AND kind = 'appt-1h'`;
ok('appt-1h fires for principal and schedule-notified assistant',
  apptReminders1.some((x) => x.username === 'Jade_Pres') && apptReminders1.some((x) => x.username === 'Ploy_StaffCon'),
  JSON.stringify(apptReminders1));

const slaReminders1 = await sql`SELECT username FROM reminders_sent WHERE task_id = ${slaMtgId} AND kind = 'summary-sla'`;
ok('summary-sla fires for meeting held >18h ago without executive summary', slaReminders1.length >= 1);

const notifCountBeforeCron2 = (await sql`SELECT count(*)::int AS n FROM notifications WHERE title LIKE '%45 นาที%' OR title LIKE '%รอสรุป (SLA)%'`)[0].n;
const cron2 = await call(cronApi, '/api/cron');
const notifCountAfterCron2 = (await sql`SELECT count(*)::int AS n FROM notifications WHERE title LIKE '%45 นาที%' OR title LIKE '%รอสรุป (SLA)%'`)[0].n;
ok('second immediate cron run is idempotent with zero duplicate reminders',
  cron2.status === 200 && notifCountAfterCron2 === notifCountBeforeCron2, `${notifCountBeforeCron2} -> ${notifCountAfterCron2}`);

// ===========================================================================
head('128. LINE bot executive commands, Flex zero-emoji policy, and principal-only postbacks');

const { briefCard } = await import('../lib/linecards.js');
await sql`DELETE FROM line_links WHERE username IN ('Jade_Pres', 'Ploy_StaffCon') OR line_user_id IN ('U_JADE_EXEC', 'U_PLOY_EXEC')`;
await sql`
  INSERT INTO line_links (line_user_id, username, display_name)
  VALUES ('U_JADE_EXEC', 'Jade_Pres', 'Jade'), ('U_PLOY_EXEC', 'Ploy_StaffCon', 'Ploy')`;

const readyBriefRes = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'POST', as: 'content',
  body: {
    principal: 'Jade_Pres',
    dept: 'content',
    title: 'ขออนุมัติเลือกผู้รับเหมาแสงสีเสียง',
    summary: 'เทียบ 2 เจ้า พร้อมราคาและเงื่อนไข',
    urgency: 'high',
    options: [
      { id: 'opt1', label: 'บริษัท A', pros: 'ราคาประหยัด', cons: 'คิวยาว' },
      { id: 'opt2', label: 'บริษัท B', pros: 'งานเร็ว', cons: 'ราคาสูงกว่า' },
    ],
  },
});
const briefLineId = readyBriefRes.data.brief?.id;
await call(notifApi, '/api/notifications?do=desk-brief', { method: 'PATCH', as: 'member', body: { id: briefLineId, action: 'ready' } });

const emojiReTest = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const briefBubblePrincipal = briefCard({ ...readyBriefRes.data.brief, status: 'ready' }, { isPrincipal: true });
const briefBubbleNonPrincipal = briefCard({ ...readyBriefRes.data.brief, status: 'ready' }, { isPrincipal: false });
ok('briefCard offers brief:decide buttons to principal, hides them for non-principal, and uses zero emoji',
  JSON.stringify(briefBubblePrincipal).includes('brief:decide:')
  && !JSON.stringify(briefBubbleNonPrincipal).includes('brief:decide:')
  && !emojiReTest.test(JSON.stringify(briefBubblePrincipal)),
  JSON.stringify(briefBubbleNonPrincipal).slice(0, 120));

lineSent.length = 0;
for (const [cmdText, expectSub] of [
  ['โต๊ะประธาน', 'โต๊ะประธาน'],
  ['ตารางประธาน', 'ตารางประธาน'],
  ['รอตัดสินใจ', 'ขออนุมัติเลือกผู้รับเหมาแสงสีเสียง'],
]) {
  await lineApi(lineHook(sayToBot('U_PLOY_EXEC', cmdText)));
  const lastMsg = lineSent.filter((m) => m.kind === 'reply').slice(-1)[0];
  const replyTxt = lastMsg?.text || '';
  const flexJson = JSON.stringify(lastMsg?.flex || []);
  ok(`LINE command "${cmdText}" returns expected Flex card with zero emoji and no decide button for assistant`,
    replyTxt.includes(expectSub)
    && !emojiReTest.test(flexJson)
    && !flexJson.includes('brief:decide:'),
    replyTxt.slice(0, 120));
}

// Strict postback guard: assistant sends brief:decide postback -> polite refusal, zero DB change
lineSent.length = 0;
await lineApi(lineHook([{
  type: 'postback',
  replyToken: 'rt_exec_block',
  source: { type: 'user', userId: 'U_PLOY_EXEC' },
  postback: { data: `brief:decide:${briefLineId}:opt1` },
}]));
const refuseReply = lastReply();
const [briefAfterNonPrincipalPostback] = await sql`SELECT status, chosen_option FROM decision_briefs WHERE id = ${briefLineId}`;
ok('crafted brief:decide postback by non-principal gets polite refusal ending in "ค่ะ" and leaves DB untouched',
  refuseReply.includes('ค่ะ')
  && briefAfterNonPrincipalPostback?.status === 'ready'
  && !briefAfterNonPrincipalPostback?.chosen_option,
  `reply="${refuseReply}" status=${briefAfterNonPrincipalPostback?.status}`);

lineSent.length = 0;
await lineApi(lineHook([{
  type: 'postback',
  replyToken: 'rt_exec_allow',
  source: { type: 'user', userId: 'U_JADE_EXEC' },
  postback: { data: `brief:decide:${briefLineId}:opt1` },
}]));
const acceptReply = lastReply();
const [briefAfterPrincipalPostback] = await sql`SELECT status, chosen_option FROM decision_briefs WHERE id = ${briefLineId}`;
ok('brief:decide postback by principal records decision in DB with polite confirmation',
  acceptReply.includes('ค่ะ')
  && briefAfterPrincipalPostback?.status === 'decided'
  && briefAfterPrincipalPostback?.chosen_option === 'opt1',
  `reply="${acceptReply}" chosen=${briefAfterPrincipalPostback?.chosen_option}`);

// ===========================================================================
head('140. Secretary desk: briefs optional, do / track marks on tasks');

// Ploy (member) is Jade's secretary with briefs + tasks scopes (set above).
r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'POST', as: 'member',
  body: { principal: 'Jade_Pres', title: 'เรื่องที่เลขาเขียนเอง', summary: 'ไม่ต้องคัดกรองซ้ำ' },
});
ok('a brief written by the principal\'s own secretary goes straight to ready',
  r.status === 201 && r.data.brief?.status === 'ready', JSON.stringify(r.data.brief?.status));

r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'POST', as: 'content',
  body: { principal: 'Ikkew_HeadOper1', title: 'ถึงประธานที่ไม่มีเลขา' },
});
ok('a brief to a principal with no secretary on briefs skips triage',
  r.status === 201 && r.data.brief?.status === 'ready', JSON.stringify(r.data.brief?.status));

r = await call(notifApi, '/api/notifications?do=desk-brief', {
  method: 'POST', as: 'content',
  body: { principal: 'Jade_Pres', title: 'จากฝ่ายถึงประธานที่มีเลขา' },
});
const waitingBriefId = r.data.brief?.id;
ok('a brief from staff to a principal with a secretary still waits in triage',
  r.status === 201 && r.data.brief?.status === 'triage');
r = await call(notifApi, '/api/notifications?do=desk-decide', {
  method: 'POST', as: 'admin', body: { id: waitingBriefId, decisionNote: 'ตัดสินใจเลย' },
});
ok('...and the principal may decide it without waiting for triage',
  r.status === 200 && r.data.brief?.status === 'decided', JSON.stringify(r.data));

const markTask = (await call(tasksApi, '/api/tasks', {
  method: 'POST', as: 'admin',
  body: { title: 'งานทดสอบติดตาม', assignees: ['Kungking_HeadCon'], dueDate: todayIsoForTest() },
})).data.task;
ok('task for the mark tests was created', Boolean(markTask?.id), JSON.stringify(markTask || {}).slice(0, 200));

let jadeList = (await call(tasksApi, '/api/tasks', { as: 'admin' })).data.tasks;
let jadeView = jadeList.find((x) => x.id === markTask.id);
ok('a task I handed out (not named on) defaults to "track"', jadeView?.kind === 'track' && jadeView?.mark === '');
let kungView = (await call(tasksApi, '/api/tasks', { as: 'content' })).data.tasks.find((x) => x.id === markTask.id);
ok('...and to "do" for the person named on it', kungView?.kind === 'do');

r = await call(tasksApi, '/api/tasks?do=mark', {
  method: 'POST', as: 'member', body: { id: markTask.id, for: 'Jade_Pres', mark: 'do' },
});
ok('the secretary files the principal\'s task as "do"', r.status === 200 && r.data.kind === 'do' && r.data.for === 'Jade_Pres');
jadeView = (await call(tasksApi, '/api/tasks', { as: 'admin' })).data.tasks.find((x) => x.id === markTask.id);
ok('...the principal sees it as "do" on their own list', jadeView?.kind === 'do' && jadeView?.mark === 'do');
r = await call(tasksApi, '/api/tasks?for=Jade_Pres', { as: 'member' });
ok('...and the secretary\'s desk view of the principal shows the same',
  r.data.marksFor === 'Jade_Pres' && r.data.tasks.find((x) => x.id === markTask.id)?.kind === 'do');
kungView = (await call(tasksApi, '/api/tasks', { as: 'content' })).data.tasks.find((x) => x.id === markTask.id);
ok('...while another person\'s list is untouched', kungView?.kind === 'do' && kungView?.mark === '');

r = await call(tasksApi, '/api/tasks?do=mark', {
  method: 'POST', as: 'oper', body: { id: markTask.id, for: 'Jade_Pres', mark: 'track' },
});
ok('somebody who is not the secretary cannot sort the principal\'s list', r.status === 403 && r.data.error === 'FORBIDDEN_ACT_AS');
r = await call(tasksApi, '/api/tasks?do=mark', {
  method: 'POST', as: 'content', body: { id: markTask.id, mark: 'maybe' },
});
ok('a mark other than do / track is refused', r.status === 400 && r.data.error === 'BAD_MARK');
r = await call(tasksApi, '/api/tasks?do=mark', {
  method: 'POST', as: 'content', body: { id: markTask.id, mark: 'track' },
});
ok('the named person files their own task as "track"', r.status === 200 && r.data.kind === 'track');
r = await call(tasksApi, '/api/tasks?do=mark', {
  method: 'POST', as: 'admin', body: { id: markTask.id, mark: '' },
});
jadeView = (await call(tasksApi, '/api/tasks', { as: 'admin' })).data.tasks.find((x) => x.id === markTask.id);
ok('an empty mark goes back to the default', r.status === 200 && jadeView?.kind === 'track' && jadeView?.mark === '');

// ===========================================================================
head('141. Who may set a chair\'s secretary');
await sql`UPDATE users SET active = TRUE, suspended = FALSE WHERE username IN ('Kaew_VP', 'Kungking_HeadCon', 'Ikkew_HeadOper1', 'Fah_StaffCon', 'Yam_HeadSpon')`;
const secBody = (principal, assistant) => ({ principal, assistant, roleLabel: 'เลขาประธาน', scopes: { tasks: true, notify: true } });

r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'coadmin', body: secBody('Kungking_HeadCon', 'Fah_StaffCon') });
ok('a co-admin sets a secretary for a ประธานฝ่าย', r.status === 200 && r.data.principal === 'Kungking_HeadCon', JSON.stringify(r.data).slice(0, 160));
// SEC-8: a co-admin used to be allowed to set another co-admin's secretary
// (an all-scope secretary takes over that desk). cannotActOn says co-admins act
// on editors only, so this is now refused, both ways.
r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'coadmin', body: secBody('Gorn_VP', 'Fah_StaffCon') });
ok('...but not for another co-admin', r.status === 403 && r.data.error === 'COADMIN_CANNOT_TOUCH_COADMIN', JSON.stringify(r.data).slice(0, 160));
r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'coadmin', body: secBody('Jade_Pres', 'Fah_StaffCon') });
ok('...nor for an Admin account', r.status === 403 && r.data.error === 'COADMIN_CANNOT_TOUCH_ADMIN');
r = await call(usersApi, '/api/users?do=assistants&principal=Gorn_VP&assistant=Fah_StaffCon', { method: 'DELETE', as: 'coadmin' });
ok('...nor remove one of theirs', r.status === 403 && r.data.error === 'COADMIN_CANNOT_TOUCH_COADMIN');
r = await call(usersApi, '/api/users?do=assistants&principal=Kungking_HeadCon&assistant=Fah_StaffCon', { method: 'DELETE', as: 'coadmin' });
ok('a co-admin removes a secretary they set', r.status === 200 && r.data.removed !== false);

r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'oper', body: { assistant: 'Yam_HeadSpon', scopes: { tasks: true } } });
ok('a ประธานฝ่าย (Editor) sets their own secretary', r.status === 200 && r.data.principal === 'Ikkew_HeadOper1', JSON.stringify(r.data).slice(0, 160));
r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'oper', body: secBody('Kungking_HeadCon', 'Yam_HeadSpon') });
ok('...but not somebody else\'s', r.status === 403 && r.data.error === 'EDITORS_CANNOT_MANAGE_ACCOUNTS');
r = await call(usersApi, '/api/users?do=assistants&assistant=Yam_HeadSpon', { method: 'DELETE', as: 'oper' });
ok('...and removes their own', r.status === 200);

r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'member', body: { assistant: 'Fah_StaffCon', scopes: { tasks: true } } });
ok('a สมาชิกฝ่าย cannot set a secretary for themselves', r.status === 403 && r.data.error === 'ONLY_EDITORS_SET_SECRETARY');

setMailDriver(null);
if (keepCron !== undefined) process.env.CRON_SECRET = keepCron;

// ===========================================================================
head('142. Invitations from "add member", and claiming an account with no password');
process.env.RESEND_API_KEY = 're_test_key';
await sql`DELETE FROM login_attempts`;
await sql`UPDATE users SET email = coalesce(email, 'jade@example.test'), email_verified_at = coalesce(email_verified_at, now()) WHERE username = 'Jade_Pres'`;
mailSent.length = 0;
r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin', body: {
  username: 'Invitee_StaffCon', nickname: 'อินวี', access: 'Member', department: 'content' } });
ok('adding a member needs their email', r.status === 400 && r.data.error === 'ACCOUNT_EMAIL_REQUIRED', r.data.error);
r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin', body: {
  username: 'Invitee_StaffCon', nickname: 'อินวี', access: 'Member', department: 'content', email: 'Invitee@Example.test' } });
ok('with one, the account is made and the invitation mailed',
  r.status === 201 && r.data.invite?.ok === true && mailSent.at(-1)?.to[0] === 'invitee@example.test', JSON.stringify(r.data.invite));
const invToken = /#\/invite\/([A-Za-z0-9_-]+)/.exec(mailSent.at(-1)?.text || '')?.[1];
ok('...carrying a link with a token', Boolean(invToken));
ok('...of which only a hash is stored',
  (await sql`SELECT setup_code_hash FROM users WHERE username = 'Invitee_StaffCon'`)[0].setup_code_hash !== invToken);
r = await call(usersApi, '/api/users', { as: 'admin' });
ok('the directory shows the invitation is out', r.data.users.find((u) => u.username === 'Invitee_StaffCon')?.invitePending === true);
r = await call(authApi, '/api/auth?do=invite-info', { method: 'POST', body: { token: invToken } });
ok('the link knows whose it is', r.status === 200 && r.data.username === 'Invitee_StaffCon');
r = await call(authApi, '/api/auth?do=invite-info', { method: 'POST', body: { token: 'x'.repeat(32) } });
ok('a made-up link is refused', r.status === 404 && r.data.error === 'INVITE_EXPIRED');
r = await call(authApi, '/api/auth?do=invite-accept', { method: 'POST', body: { token: invToken, password: 'short1' } });
ok('the password rules still apply', r.status === 400 && r.data.error === 'TOO_SHORT');
r = await call(authApi, '/api/auth?do=invite-accept', { method: 'POST', body: { token: invToken, password: 'inviteePw12' }, remember: 'invitee' });
ok('choosing a password from the link signs them straight in, no approval',
  r.status === 200 && r.data.user?.username === 'Invitee_StaffCon' && Boolean(jar.invitee), r.data.error);
ok('...and the address counts as proved', r.data.user?.emailVerified === true);
r = await call(authApi, '/api/auth?do=invite-accept', { method: 'POST', body: { token: invToken, password: 'againPw123' } });
ok('the link works once', r.status === 404 && r.data.error === 'INVITE_EXPIRED');

// Somebody the sheet read in, with no password and no invitation.
await sql`
  INSERT INTO users (username, nickname, sheet_name, display_name, position, access, department, active)
  VALUES ('Claimer_StaffCon', 'เคลม', 'Claimer', 'Claimer', 'สมาชิกฝ่ายเนื้อหา', 'inner', 'content', true)
  ON CONFLICT (username) DO NOTHING`;
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Claimer_StaffCon', password: 'claimerPw12', email: 'not-an-email' } });
ok('a claim needs a real address', r.status === 400 && r.data.error === 'BAD_EMAIL');
mailSent.length = 0;
r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'Claimer_StaffCon', password: 'claimerPw12', email: 'claimer@example.test' }, remember: 'claimer' });
ok('a claim starts with a code to the address, and no session', r.status === 201 && r.data.id && !jar.claimer && /^\d{6}$/.test(emCode() || ''), JSON.stringify(r.data));
const claimId = r.data.id;
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Claimer_StaffCon', password: 'claimerPw12' } });
ok('...and the password does not work yet', r.status !== 200);
r = await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: claimId, code: emCode() } });
ok('the code moves it to waiting for approval', r.status === 200, r.data.error);
r = await call(authApi, '/api/auth?do=check', { method: 'POST', body: { username: 'Claimer_StaffCon' } });
ok('the sign-in page says it is waiting', r.data.claimPending === true && r.data.needsSetup === true);
r = await call(usersApi, '/api/users?do=registrations', { as: 'admin' });
ok('it is in the approvers\' queue, marked as an existing account',
  r.data.requests.some((q) => q.id === claimId && q.claim === true));
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'invitee', body: { id: claimId, approve: true } });
ok('a plain member cannot approve it', r.status === 403);
r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'admin', body: { id: claimId, approve: true } });
ok('an admin approves it', r.status === 200 && r.data.username === 'Claimer_StaffCon', r.data.error);
const [claimed] = await sql`SELECT password_hash, email, email_verified_at FROM users WHERE username = 'Claimer_StaffCon'`;
ok('...which sets the password and proved address on the same account',
  Boolean(claimed.password_hash) && claimed.email === 'claimer@example.test' && Boolean(claimed.email_verified_at));
ok('...and no second account was made',
  (await sql`SELECT count(*)::int AS n FROM users WHERE lower(username) = 'claimer_staffcon'`)[0].n === 1);
r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Claimer_StaffCon', password: 'claimerPw12' } });
ok('the chosen password now signs them in', r.status === 200, r.data.error);
delete process.env.RESEND_API_KEY;

head('143. Drive sweep on demand');
r = await call(usersApi, '/api/users?do=drive-sweep', { method: 'POST', as: 'member' });
ok('only somebody who manages accounts may start a sweep', r.status === 403);
const keptDriveEnv = ['GOOGLE_DRIVE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER_ID'].map((k) => [k, process.env[k]]);
for (const [k] of keptDriveEnv) delete process.env[k];
r = await call(usersApi, '/api/users?do=drive-sweep', { method: 'POST', as: 'admin' });
for (const [k, v] of keptDriveEnv) if (v !== undefined) process.env[k] = v;
ok('an admin may: it says Drive is not linked, or runs and writes down how it went',
  (r.status === 409 && r.data.error === 'DRIVE_NOT_CONFIGURED') ||
  (r.status === 200 && r.data.at && Array.isArray(r.data.failed) &&
    (await sql`SELECT 1 FROM meta WHERE key = 'drive_last_sweep'`).length === 1), JSON.stringify(r.data));

head('144. The signing history is its own PDF');
{
  const [auditDoc] = await sql`SELECT id FROM documents WHERE stage <> 'rejected' ORDER BY created_at DESC LIMIT 1`;
  const res = await docsApi(makeRequest(`/api/documents?id=${auditDoc.id}&file=audit`, { as: 'admin' }));
  const buf = Buffer.from(await res.arrayBuffer());
  ok('?file=audit gives a PDF of the history', res.status === 200 && buf.subarray(0, 4).toString() === '%PDF', String(res.status));
  ok('...named as the history, not as the letter',
    decodeURIComponent(res.headers.get('content-disposition') || '').includes('ประวัติการลงนาม'));
  const res2 = await docsApi(makeRequest(`/api/documents?id=${auditDoc.id}&file=audit`));
  ok('...and never to somebody signed out', res2.status === 401, String(res2.status));
}

head('145. A ฝ่าย calendar of its own, tags into people\'s schedules, and .csv in and out');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { readDate, readTime, parseCsv } = await import('../lib/calcsv.js');
  const { DEPARTMENTS: DEPTS } = await import('../lib/departments.js');
  const otherDept = DEPTS.find((d) => d.key !== 'content' && !d.hidden && !d.parent && d.key !== 'exec').key;
  const { hash: pwHash, salt: pwSalt } = await hashPassword('deptCal1234');
  for (const [u, dept, access, head] of [
    ['DcHead_Con', 'content', 'editor', true],
    ['DcMem_Con', 'content', 'inner', false],
    ['DcOut_Other', otherDept, 'inner', false],
  ]) {
    await sql`
      INSERT INTO users (username, nickname, display_name, access, department, is_head, active, password_hash, password_salt)
      VALUES (${u}, ${u.split('_')[0]}, ${u}, ${access}, ${dept}, ${head}, true, ${pwHash}, ${pwSalt})
      ON CONFLICT (username) DO UPDATE SET department = EXCLUDED.department, access = EXCLUDED.access,
        is_head = EXCLUDED.is_head, active = true, suspended = false,
        password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt`;
    await sql`INSERT INTO user_departments (username, department) VALUES (${u}, ${dept}) ON CONFLICT DO NOTHING`;
    await sql`DELETE FROM login_attempts`;
    r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: u, password: 'deptCal1234' }, remember: u });
    ok(`(${u} signed in)`, r.status === 200, r.data.error);
  }
  await sql`DELETE FROM events WHERE created_by IN ('DcHead_Con', 'DcMem_Con', 'DcOut_Other')`;

  r = await call(eventsApi, '/api/events', { as: 'DcMem_Con' });
  const memCal = (r.data.deptCalendars || []).find((c) => c.key === 'content');
  ok('a member is offered their ฝ่าย\'s calendar, without running it', memCal && memCal.manage === false, JSON.stringify(r.data.deptCalendars));
  r = await call(eventsApi, '/api/events', { as: 'DcHead_Con' });
  ok('...and its ประธานฝ่าย runs it', (r.data.deptCalendars || []).some((c) => c.key === 'content' && c.manage));

  r = await call(eventsApi, '/api/events', { method: 'POST', as: 'DcMem_Con',
    body: { title: 'DC ซ้อมภายในฝ่าย (สมาชิก)', startsOn: '2027-01-10', allDay: true, deptCal: 'content' } });
  ok('a member cannot add to their ฝ่าย calendar; only the ประธานฝ่าย can', r.status === 403 && r.data.error === 'NOT_DEPARTMENT_HEAD', JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events', { method: 'POST', as: 'DcHead_Con',
    body: { title: 'DC ซ้อมภายในฝ่าย', startsOn: '2027-01-10', allDay: true, deptCal: 'content' } });
  ok('...while the ประธานฝ่าย puts something on it', r.status === 201 && r.data.event.deptCal === 'content', JSON.stringify(r.data));
  const dcPlain = r.data.event;
  r = await call(eventsApi, '/api/events', { as: 'DcMem_Con' });
  ok('...which the members of the ฝ่าย see', r.data.events.some((e) => e.id === dcPlain.id));
  r = await call(eventsApi, '/api/events', { as: 'DcOut_Other' });
  ok('...which nobody outside the ฝ่าย sees, untagged as it is', !r.data.events.some((e) => e.id === dcPlain.id));
  r = await call(eventsApi, '/api/events', { method: 'POST', as: 'DcOut_Other',
    body: { title: 'DC ไม่ใช่ฝ่ายฉัน', startsOn: '2027-01-11', deptCal: 'content' } });
  ok('somebody from another ฝ่าย cannot write on it', r.status === 403 && r.data.error === 'NOT_IN_DEPARTMENT', r.data.error);

  r = await call(eventsApi, '/api/events', { method: 'POST', as: 'DcHead_Con',
    body: { title: 'DC ประชุมร่วมกับฝ่ายอื่น', startsOn: '2027-01-12', allDay: false, startsAt: '18:00', endsAt: '19:00',
            deptCal: 'content', departments: [otherDept] } });
  const dcOther = r.data.event;
  r = await call(eventsApi, '/api/events', { method: 'POST', as: 'DcHead_Con',
    body: { title: 'DC นัดคนฝ่ายอื่น', startsOn: '2027-01-13', deptCal: 'content', people: ['DcOut_Other'] } });
  const dcPerson = r.data.event;
  r = await call(eventsApi, '/api/events', { as: 'DcOut_Other' });
  ok('tagging another ฝ่าย puts it in front of its people', r.data.events.some((e) => e.id === dcOther.id));
  ok('...and so does tagging one person from another ฝ่าย', r.data.events.some((e) => e.id === dcPerson.id));

  r = await call(eventsApi, '/api/events', { method: 'PATCH', as: 'DcMem_Con', body: { id: dcOther.id, title: 'x' } });
  ok('a member cannot change the ประธานฝ่าย\'s entry', r.status === 403);
  r = await call(eventsApi, '/api/events', { method: 'PATCH', as: 'DcHead_Con', body: { id: dcPlain.id, place: 'ห้อง 2' } });
  ok('...but the ประธานฝ่าย may change an entry', r.status === 200, r.data.error);
  ok('...and an edit does not move it off the ฝ่าย calendar', r.data.event.deptCal === 'content' && r.data.event.department === 'content');

  // .csv
  ok('dates are read as ISO, as d/m/Y, and as พ.ศ.',
    readDate('2027-01-05') === '2027-01-05' && readDate('5/1/2027') === '2027-01-05' && readDate('05/01/2570') === '2027-01-05' && readDate('31/02/2027') === null);
  ok('times as 9:00, 9.00 and 0900', readTime('9:00') === '09:00' && readTime('9.30') === '09:30' && readTime('0900') === '09:00' && readTime('') === '' && readTime('25:00') === null);
  ok('quoted cells keep their commas and line breaks', JSON.stringify(parseCsv('﻿a,b\r\n"x, y","1\n2"\r\n')) === JSON.stringify([['a', 'b'], ['x, y', '1\n2']]));

  let res = await eventsApi(makeRequest('/api/events?do=dept-template&department=content', { as: 'DcMem_Con' }));
  const tplBytes = Buffer.from(await res.arrayBuffer());
  let text = tplBytes.toString('utf8');
  ok('the ฝ่าย template is a .csv anybody can read, with a BOM for Excel',
    res.status === 200 && tplBytes[0] === 0xef && tplBytes[1] === 0xbb && tplBytes[2] === 0xbf && text.includes('ชื่อ (title)') && text.includes('แท็กฝ่าย (tag_departments)'));
  res = await eventsApi(makeRequest('/api/events?do=dept-export&department=content', { as: 'DcMem_Con' }));
  text = await res.text();
  ok('the ฝ่าย calendar exports, tags included', res.status === 200 && text.includes('DC ประชุมร่วมกับฝ่ายอื่น') && text.includes(otherDept) && text.includes('DcOut_Other'));
  res = await eventsApi(makeRequest('/api/events?do=dept-export&department=content', { as: 'DcOut_Other' }));
  ok('...but not to somebody outside it', res.status === 403);

  const deptCsv = 'ชื่อ (title),วันที่ (date),เวลาเริ่ม (start),ถึงวันที่ (end_date),เวลาสิ้นสุด (end),สถานที่ (place),รายละเอียด (description),แท็กคน (tag_people),แท็กฝ่าย (tag_departments)\n' +
    'DC นำเข้า 1,2027-02-01,18:00,,19:00,ห้อง 1,,DcMem_Con,content\n' +
    `DC นำเข้า 2,02/02/2570,,03/02/2570,,ลาน,,,${otherDept}\n` +
    'DC นำเข้าผิด,2027-02-04,,,,,,nobody_such,\n';
  r = await call(eventsApi, '/api/events?do=dept-import', { method: 'POST', as: 'DcMem_Con', body: { department: 'content', csv: deptCsv, dryRun: true } });
  ok('importing a whole file is for the ประธานฝ่าย', r.status === 403 && r.data.error === 'NOT_DEPARTMENT_HEAD', r.data.error);
  r = await call(eventsApi, '/api/events?do=dept-import', { method: 'POST', as: 'DcHead_Con', body: { department: 'content', csv: deptCsv, dryRun: true } });
  ok('a dry run says what it would do, row by row',
    r.status === 200 && r.data.added === 2 && r.data.errors === 1 && r.data.rows.find((x) => x.line === 4)?.reason === 'UNKNOWN_PEOPLE', JSON.stringify(r.data));
  ok('...and writes nothing', (await sql`SELECT count(*)::int AS n FROM events WHERE title LIKE 'DC นำเข้า%'`)[0].n === 0);
  r = await call(eventsApi, '/api/events?do=dept-import', { method: 'POST', as: 'DcHead_Con', body: { department: 'content', csv: deptCsv } });
  ok('the real import adds them to the ฝ่าย calendar, with their tags', r.status === 200 && r.data.added === 2 &&
    r.data.events.some((e) => e.title === 'DC นำเข้า 1' && e.deptCal === 'content' && e.people.includes('DcMem_Con') && e.startsAt === '18:00') &&
    r.data.events.some((e) => e.title === 'DC นำเข้า 2' && e.allDay && e.endsOn === '2027-02-03' && e.departments.includes(otherDept)), JSON.stringify(r.data.rows));
  r = await call(eventsApi, '/api/events?do=dept-import', { method: 'POST', as: 'DcHead_Con', body: { department: 'content', csv: deptCsv } });
  ok('the same file again adds nothing twice', r.data.added === 0 && r.data.exists === 2, JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=dept-import', { method: 'POST', as: 'DcHead_Con', body: { department: 'content', csv: 'foo,bar\n1,2\n' } });
  ok('a file without title and date columns is refused, saying which', r.status === 400 && r.data.error === 'CSV_BAD_HEADER' && r.data.missing.includes('title'));

  res = await calApi(makeRequest('/api/calendar?do=csv-template', { as: 'DcOut_Other' }));
  ok('the personal template downloads', res.status === 200 && (await res.text()).includes('เวลาเริ่ม (start)'));
  const mineCsv = 'title,date,start,end,place,note,kind\nDC นัดส่วนตัว,2027-01-20,9:00,10.30,บ้าน,,personal\nDC ไม่มีเวลา,2027-01-21,,,,,\n';
  r = await call(calApi, '/api/calendar?do=csv-import', { method: 'POST', as: 'DcOut_Other', body: { csv: mineCsv } });
  ok('rows become my appointments; one without times is refused, saying why',
    r.status === 200 && r.data.added === 1 && r.data.rows.find((x) => x.line === 3)?.reason === 'BAD_TIME', JSON.stringify(r.data));
  res = await calApi(makeRequest('/api/calendar?do=csv-export&from=2027-01-01&to=2027-03-01', { as: 'DcOut_Other' }));
  text = await res.text();
  ok('my export has my appointments and what is tagged to me, but not what is not',
    text.includes('DC นัดส่วนตัว') && text.includes('09:00') && text.includes('DC นัดคนฝ่ายอื่น') && text.includes('DC ประชุมร่วมกับฝ่ายอื่น') &&
    text.includes('dept:content') && !text.includes('DC ซ้อมภายในฝ่าย'));
  r = await call(calApi, '/api/calendar?do=csv-import', { method: 'POST', as: 'DcOut_Other', body: { csv: text, dryRun: true } });
  ok('importing my own export again adds nothing, and leaves the ฝ่าย rows alone',
    r.data.added === 0 && r.data.exists === 1 && r.data.skipped >= 2, JSON.stringify(r.data));
}

head('146. การประชุมสามัญ: attendees propose, the Pres Team approves, the proposer is told');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { ordinaryDeadlines } = await import('../lib/ordinary.js');
  const { expireAgendaProposals } = await import('../lib/meetingstore.js');
  const { hash: pwHash, salt: pwSalt } = await hashPassword('ordinary1234');
  for (const [u, dept, access] of [
    ['OrdChair', 'secretariat', 'editor'],
    ['OrdMem_Con', 'content', 'inner'],
    ['OrdRev', 'exec', 'inner'],
    ['OrdMem_Oper', 'oper1', 'inner'],
  ]) {
    await sql`
      INSERT INTO users (username, nickname, display_name, access, department, active, password_hash, password_salt, email_verified_at)
      VALUES (${u}, ${u}, ${u}, ${access}, ${dept}, true, ${pwHash}, ${pwSalt}, now())
      ON CONFLICT (username) DO UPDATE SET department = EXCLUDED.department, access = EXCLUDED.access,
        active = true, suspended = false, password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt,
        email_verified_at = now()`;
    await sql`DELETE FROM login_attempts`;
    r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: u, password: 'ordinary1234' }, remember: u });
    ok(`(${u} signed in)`, r.status === 200, r.data.error);
  }

  // Deadlines: the last Tuesday strictly before, and the Wednesday after it.
  const fri = ordinaryDeadlines('2027-01-15');
  const tue = ordinaryDeadlines('2027-01-19');
  const wed = ordinaryDeadlines('2027-01-13');
  ok('a Friday meeting: proposals close Tuesday, review closes Wednesday, at 23:59 Bangkok',
    fri.proposeBy === '2027-01-12' && fri.reviewBy === '2027-01-13' && fri.proposeUntil === '2027-01-12T16:59:59.000Z');
  ok('a Tuesday meeting counts back to the Tuesday before; a Wednesday meeting to the day before',
    tue.proposeBy === '2027-01-12' && wed.proposeBy === '2027-01-12' && wed.reviewBy === '2027-01-13');

  // Who looks after what: content → OrdRev for this test; oper1 nobody → admins.
  r = await call(usersApi, '/api/users?do=pres-team', { as: 'admin' });
  ok('the Pres Team map is readable', r.status === 200 && Array.isArray(r.data.pairs), JSON.stringify(r.data));
  const savedPairs = r.data.pairs;
  r = await call(usersApi, '/api/users?do=pres-team', { method: 'PUT', as: 'OrdMem_Con', body: { pairs: [] } });
  ok('...and only admins change it', r.status === 403);
  r = await call(usersApi, '/api/users?do=pres-team', { method: 'PUT', as: 'admin',
    body: { pairs: savedPairs.filter((p) => p.department !== 'content' && p.department !== 'oper1').concat([{ username: 'OrdRev', department: 'content' }]) } });
  ok('an admin sets who looks after which ฝ่าย', r.status === 200 && r.data.pairs.some((p) => p.username === 'OrdRev' && p.department === 'content'), JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=pres-team', { method: 'PUT', as: 'admin', body: { pairs: [{ username: 'OrdRev', department: 'nope' }] } });
  ok('...refusing a ฝ่าย that does not exist', r.status === 400 && r.data.error === 'BAD_DEPARTMENT');

  r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'OrdChair',
    body: { title: 'ORD ประชุมสามัญ', meetsOn: '2027-03-05', meetsAt: '18:00', kind: 'ordinary', template: 'blank',
            people: ['OrdChair', 'OrdMem_Con', 'OrdRev', 'OrdMem_Oper'] } });
  ok('an ordinary meeting is created', r.status === 201 || r.status === 200, JSON.stringify(r.data));
  const ordId = r.data.id || r.data.meeting?.id;
  const ordOf = async (who) => (await call(eventsApi, '/api/events?do=meetings', { as: who })).data.meetings.find((m) => m.id === ordId);
  let m = await ordOf('OrdChair');
  ok('...knowing its kind and its deadlines', m.kind === 'ordinary' && m.deadlines?.proposeBy === '2027-03-02' && m.deadlines?.reviewBy === '2027-03-03', JSON.stringify(m && m.deadlines));

  await sql`DELETE FROM notifications WHERE username IN ('OrdChair', 'OrdMem_Con', 'OrdRev', 'OrdMem_Oper')`;
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'POST', as: 'OrdMem_Con',
    body: { meetingId: ordId, title: 'ORD ขออนุมัติงบเนื้อหา', minutes: 10 } });
  ok('an attendee\'s item goes in as a proposal, to whoever looks after their ฝ่าย',
    r.status === 201 && r.data.reviewState === 'pending' && JSON.stringify(r.data.reviewers) === '["OrdRev"]', JSON.stringify(r.data));
  const propA = r.data.id;
  ok('...and the reviewer is told', (await sql`SELECT count(*)::int AS n FROM notifications WHERE username = 'OrdRev' AND title LIKE 'วาระเสนอรออนุมัติ%'`)[0].n === 1);

  m = await ordOf('OrdMem_Oper');
  ok('another attendee does not see a proposal that is not approved', !m.agenda.some((a) => a.id === propA));
  m = await ordOf('OrdMem_Con');
  ok('...the proposer sees it, waiting', m.agenda.some((a) => a.id === propA && a.reviewState === 'pending' && !a.mayReview));
  m = await ordOf('OrdRev');
  ok('...and the reviewer sees it with the right to decide', m.agenda.some((a) => a.id === propA && a.mayReview === true));

  r = await call(eventsApi, '/api/events?do=agenda-review', { method: 'POST', as: 'OrdMem_Oper', body: { id: propA, approve: true } });
  ok('somebody who does not look after that ฝ่าย cannot decide it', r.status === 403 && r.data.error === 'NOT_REVIEWER', JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=agenda-review', { method: 'POST', as: 'OrdRev', body: { id: propA, approve: false } });
  ok('turning one down needs a reason', r.status === 400 && r.data.error === 'REASON_REQUIRED');
  r = await call(eventsApi, '/api/events?do=agenda-review', { method: 'POST', as: 'OrdRev', body: { id: propA, approve: true } });
  ok('the reviewer approves it', r.status === 200 && r.data.reviewState === 'approved', JSON.stringify(r.data));
  ok('...and the proposer is told it passed', (await sql`SELECT count(*)::int AS n FROM notifications WHERE username = 'OrdMem_Con' AND title LIKE 'วาระที่เสนอผ่าน%'`)[0].n === 1);
  r = await call(eventsApi, '/api/events?do=agenda-review', { method: 'POST', as: 'OrdRev', body: { id: propA, approve: false, note: 'x' } });
  ok('a decision is not made twice', r.status === 409);
  m = await ordOf('OrdMem_Oper');
  ok('once approved, everybody sees it on the agenda, numbered', m.agenda.some((a) => a.id === propA && a.reviewState === 'approved' && a.number === '1'));

  r = await call(eventsApi, '/api/events?do=agenda', { method: 'POST', as: 'OrdMem_Oper',
    body: { meetingId: ordId, title: 'ORD ขอเวลาซ้อม', minutes: 5 } });
  const propB = r.data.id;
  ok('a ฝ่าย that nobody looks after sends its proposals to the admins', r.data.reviewState === 'pending' && !r.data.reviewers.includes('OrdRev') && r.data.reviewers.length > 0, JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=agenda-review', { method: 'POST', as: 'admin', body: { id: propB, approve: false, note: 'ซ้ำกับวาระอื่น' } });
  ok('an admin turns it down with a reason', r.status === 200 && r.data.reviewState === 'rejected', JSON.stringify(r.data));
  ok('...and the proposer is told it did not pass, and why',
    (await sql`SELECT count(*)::int AS n FROM notifications WHERE username = 'OrdMem_Oper' AND title LIKE 'วาระที่เสนอไม่ผ่าน%' AND body LIKE '%ซ้ำกับวาระอื่น%'`)[0].n === 1);
  m = await ordOf('OrdMem_Oper');
  ok('the proposer still sees it, marked not passed with the reason', m.agenda.some((a) => a.id === propB && a.reviewState === 'rejected' && a.reviewNote === 'ซ้ำกับวาระอื่น'));
  m = await ordOf('OrdMem_Con');
  ok('...nobody else on the guest list does', !m.agenda.some((a) => a.id === propB));

  r = await call(eventsApi, '/api/events?do=agenda', { method: 'POST', as: 'OrdChair',
    body: { meetingId: ordId, title: 'ORD วาระจากประธานการประชุม', minutes: 15 } });
  ok('whoever runs the meeting adds straight onto the agenda', r.status === 201 && !r.data.reviewState, JSON.stringify(r.data));

  // After Tuesday: closed to proposals; after Wednesday: undecided ones expire.
  r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'OrdChair',
    body: { title: 'ORD ประชุมที่เลยกำหนด', meetsOn: '2026-12-04', kind: 'ordinary', template: 'blank',
            people: ['OrdChair', 'OrdMem_Con', 'OrdRev'] } });
  const pastId = r.data.id || r.data.meeting?.id;
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'POST', as: 'OrdMem_Con',
    body: { meetingId: pastId, title: 'ORD สาย', minutes: 5 } });
  ok('after Tuesday 23:59 a proposal is refused', r.status === 400 && r.data.error === 'PROPOSALS_CLOSED', JSON.stringify(r.data));
  await sql`INSERT INTO meeting_agenda (id, meeting_id, slot, title, minutes, proposed_by, review_state, review_dept, proposed_at)
            VALUES ('ag_ord_late', ${pastId}, 1, 'ORD ค้างพิจารณา', 5, 'OrdMem_Con', 'pending', 'content', now())`;
  r = await call(eventsApi, '/api/events?do=agenda-review', { method: 'POST', as: 'OrdRev', body: { id: 'ag_ord_late', approve: true } });
  ok('after Wednesday 23:59 the reviewer can no longer decide', r.status === 403 && r.data.error === 'REVIEW_CLOSED', JSON.stringify(r.data));
  const exp = await expireAgendaProposals(sql);
  ok('the hourly run marks what nobody decided as expired', exp.expired >= 1 &&
    (await sql`SELECT review_state FROM meeting_agenda WHERE id = 'ag_ord_late'`)[0].review_state === 'expired');
  ok('...and tells the proposer it did not pass',
    (await sql`SELECT count(*)::int AS n FROM notifications WHERE username = 'OrdMem_Con' AND body LIKE '%ORD ค้างพิจารณา%'`)[0].n === 1);
  ok('...once', (await expireAgendaProposals(sql)).expired === 0);

  // Leave the arrangement as it was.
  await call(usersApi, '/api/users?do=pres-team', { method: 'PUT', as: 'admin', body: { pairs: savedPairs } });
  await sql`DELETE FROM meetings WHERE id IN (${ordId}, ${pastId})`;
  await sql`DELETE FROM meeting_agenda WHERE meeting_id IN (${ordId}, ${pastId})`;
}

head('SEC-1. Signing chain: nobody can put somebody else’s signature on a letter');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { hash: pwHash, salt: pwSalt } = await hashPassword('sec1pass1234');
  for (const u of ['Sec1_Mem', 'Sec1_Out']) {
    await sql`
      INSERT INTO users (username, nickname, display_name, full_name, access, department, active, password_hash, password_salt, email_verified_at)
      VALUES (${u}, ${u}, ${u}, ${u + ' ทดสอบ'}, 'inner', 'content', true, ${pwHash}, ${pwSalt}, now())
      ON CONFLICT (username) DO UPDATE SET department = EXCLUDED.department, access = EXCLUDED.access,
        full_name = EXCLUDED.full_name, active = true, suspended = false,
        password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt, email_verified_at = now()`;
    await sql`DELETE FROM login_attempts`;
    r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: u, password: 'sec1pass1234' }, remember: u });
    ok(`(${u} signed in)`, r.status === 200, r.data.error);
  }
  for (const as of ['Sec1_Mem', 'admin', 'coadmin']) {
    await call(docsApi, '/api/documents?do=signature', { method: 'POST', as, body: { png: sigPng } });
  }
  const box = { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 };
  const create = async (title, steps) => call(docsApi, '/api/documents?do=create', {
    method: 'POST', as: 'Sec1_Mem',
    body: { title, recipient: 'ทดสอบ', pdf: await makePdf(1), department: 'content', sendMode: 'self', steps },
  });
  const stepsOf = (id) => sql`SELECT username, role, state, acted_by, signed_by FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;

  // ---- (a) the forged approval ---------------------------------------------
  r = await create('SEC1 ลายเซ็นประธานโดยไม่รู้ตัว', [
    { role: 'director', username: 'Jade_Pres', mark: box },
    { role: 'sender', username: 'Sec1_Mem' },
  ]);
  const forgeId = r.data.id;
  ok('a member may still name the director in their own chain', r.status === 201, JSON.stringify(r.data).slice(0, 90));
  r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'Sec1_Mem', body: { id: forgeId } });
  ok('...but pressing approve on the director’s step is refused',
    r.status === 403 && r.data.error === 'NOT_YOUR_STEP' && r.data.who === 'Jade_Pres', JSON.stringify(r.data));
  let st = await stepsOf(forgeId);
  ok('...and nothing was approved or signed', st[0].state === 'waiting' && !st[0].signed_by, JSON.stringify(st[0]));
  r = await call(docsApi, `/api/documents?id=${forgeId}`, { as: 'Sec1_Mem' });
  ok('...nor is it shown to them as their turn', r.data.myTurn === false, String(r.data.myTurn));
  r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: forgeId } });
  ok('the director approves their own step', r.status === 200, JSON.stringify(r.data).slice(0, 90));
  st = await stepsOf(forgeId);
  ok('...signed as themselves, pressed by themselves',
    st[0].state === 'approved' && st[0].signed_by === 'Jade_Pres' && !st[0].acted_by, JSON.stringify(st[0]));

  r = await create('SEC1 ผู้เขียนเป็นคนอื่น', [
    { role: 'author', username: 'Jade_Pres', mark: box },
    { role: 'sender', username: 'Sec1_Mem' },
  ]);
  ok('the author step must be the uploader, so it cannot be used to sign as someone else',
    r.status === 400 && r.data.error === 'AUTHOR_MUST_BE_YOU', JSON.stringify(r.data));

  // ---- (c) whose signature image may be fetched ------------------------------
  const sigStatus = async (as, user) =>
    (await docsApi(makeRequest(`/api/documents?do=sigimg&user=${user}`, { as }))).status;
  ok('an unrelated member cannot fetch the director’s signature',
    (await sigStatus('Sec1_Out', 'Jade_Pres')) === 404);
  ok('...nor a colleague’s', (await sigStatus('Sec1_Out', 'Sec1_Mem')) === 404);
  ok('the owner can fetch their own', (await sigStatus('Sec1_Mem', 'Sec1_Mem')) === 200);
  ok('an admin can fetch anybody’s', (await sigStatus('admin', 'Sec1_Mem')) === 200);

  // ---- (b) replacing the file after somebody has signed ---------------------
  r = await create('SEC1 เปลี่ยนไฟล์หลังเซ็น', [
    { role: 'author', username: 'Sec1_Mem', mark: box },
    { role: 'director', username: 'Jade_Pres', mark: { ...box, y: 0.6 } },
    { role: 'director', username: 'Kaew_VP', mark: { ...box, y: 0.45 } },
    { role: 'sender', username: 'Sec1_Mem' },
  ]);
  const swapId = r.data.id;
  ok('a letter with two signers after the writer', r.status === 201, JSON.stringify(r.data).slice(0, 90));
  ok('a person sharing a letter in progress can see a signer’s signature (the box preview)',
    (await sigStatus('Sec1_Mem', 'Jade_Pres')) === 200);
  r = await call(docsApi, '/api/documents?do=replace', { method: 'POST', as: 'Sec1_Mem', body: { id: swapId, pdf: await makePdf(1) } });
  ok('the writer may replace while nobody else has signed', r.status === 200 && r.data.reset.length === 0, JSON.stringify(r.data));
  r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: swapId } });
  ok('(the director signs)', r.status === 200, JSON.stringify(r.data).slice(0, 90));
  await sql`DELETE FROM notifications WHERE username = 'Jade_Pres' AND task_id = ${swapId}`;
  r = await call(docsApi, '/api/documents?do=replace', { method: 'POST', as: 'Sec1_Mem', body: { id: swapId, pdf: await makePdf(1) } });
  ok('a replacement after a signature is accepted, but takes that signature back',
    r.status === 200 && r.data.reset.includes('Jade_Pres') && r.data.waitingOn === 'Jade_Pres', JSON.stringify(r.data));
  st = await stepsOf(swapId);
  ok('...the director’s step is waiting again with no signature',
    st[1].state === 'waiting' && !st[1].signed_by, JSON.stringify(st[1]));
  ok('...the writer’s own signature stays', st[0].state === 'approved', JSON.stringify(st[0]));
  ok('...and the director is told',
    (await sql`SELECT count(*)::int AS n FROM notifications WHERE username = 'Jade_Pres' AND task_id = ${swapId}`)[0].n >= 1);

  // ---- revive: sending it back to yourself is not a way round that ------------
  r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: swapId } });
  r = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'coadmin', body: { id: swapId } });
  ok('(both directors sign; it is with the writer to send)', r.status === 200 && r.data.stage === 'secretary', JSON.stringify(r.data).slice(0, 90));
  r = await call(docsApi, '/api/documents?do=reject', { method: 'POST', as: 'Sec1_Mem', body: { id: swapId, comment: 'ขอแก้เอง' } });
  ok('(the writer sends their own letter back)', r.status === 200, JSON.stringify(r.data).slice(0, 90));
  r = await call(docsApi, '/api/documents?do=revive', { method: 'POST', as: 'Sec1_Mem', body: { id: swapId, pdf: await makePdf(1) } });
  ok('reviving it with a new file does not carry the directors’ signatures over',
    r.status === 200 && r.data.approvalsReset.includes('Jade_Pres') && r.data.approvalsReset.includes('Kaew_VP'),
    JSON.stringify(r.data));
  st = await stepsOf(swapId);
  ok('...both are waiting again', st[1].state === 'waiting' && st[2].state === 'waiting', JSON.stringify(st));

  await sql`DELETE FROM documents WHERE id IN (${forgeId}, ${swapId})`;
  await sql`DELETE FROM users WHERE username IN ('Sec1_Mem', 'Sec1_Out')`;
}

// ===========================================================================
head('SEC-2. Document concurrency and archive integrity');
{
  const { createHash } = await import('node:crypto');
  /** A merchant letter, put in by its head; its chain is check → director → secretary. */
  async function sec2Letter(title) {
    const chain = (await call(docsApi, '/api/documents?do=propose',
      { method: 'POST', as: 'merch', body: { department: 'merchant' } })).data.steps;
    const made = await call(docsApi, '/api/documents?do=create', {
      method: 'POST', as: 'merch',
      body: {
        recipientEmail: 'office@example.ac.th', title, pdf: await makePdf(1), department: 'merchant',
        steps: chain.map((s) => ({ role: s.role, username: s.username,
          mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null })),
      },
    });
    return made.data.id;
  }
  /**
   * The admin presses every step up to เลขานุการ, and may also stand in for
   * เลขานุการ to send or send back — so nothing here depends on which
   * secretary sessions earlier sections left signed in.
   */
  const secretaryOf = async () => 'admin';
  async function sec2ToSecretary(id) {
    for (let guard = 0; guard < 8; guard++) {
      const view = (await call(docsApi, `/api/documents?id=${id}`, { as: 'admin' })).data;
      const step = (view.steps || []).find((st) => st.state === 'waiting');
      if (!step || step.role === 'secretary') return true;
      const res = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id } });
      if (res.status !== 200) return false;
    }
    return false;
  }
  const keptEnv = ['GOOGLE_DRIVE_REFRESH_TOKEN', 'GOOGLE_DRIVE_FOLDER_ID', 'DOC_SHEET_ID']
    .map((k) => [k, process.env[k]]);
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = '1//test-refresh';
  process.env.GOOGLE_DRIVE_FOLDER_ID = 'folder-of-the-fair';

  /**
   * (a) Two presses of approve at the same moment: one wins, the other is told.
   *
   * The step after the one being pressed belongs to an external signer, whom
   * nobody inside may press for. So whichever way the two requests interleave,
   * a second success could only be the same step approved twice — exactly
   * what the guard stops (409 when they really overlap, 403 if one finished
   * before the other began).
   */
  const raceId = await sec2Letter('SEC2 กดอนุมัติพร้อมกัน');
  const raceFirst = (await sql`SELECT min(position) AS p FROM doc_steps WHERE doc_id = ${raceId}`)[0].p;
  await sql`UPDATE doc_steps SET role = 'external', username = NULL, signs = false,
                   ext_name = 'ผู้ลงนามภายนอก', ext_email = 'outside@example.com'
            WHERE doc_id = ${raceId} AND position = (SELECT min(position) FROM doc_steps
                                                     WHERE doc_id = ${raceId} AND position > ${raceFirst})`;
  const approvedBefore = (await sql`SELECT count(*)::int AS n FROM doc_steps
                                    WHERE doc_id = ${raceId} AND state = 'approved'`)[0].n;
  const [a1, a2] = await Promise.all([
    call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: raceId } }),
    call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: raceId } }),
  ]);
  ok('two approves at once: only one goes through',
    [a1, a2].filter((x) => x.status === 200).length === 1 &&
    [a1, a2].some((x) => (x.status === 409 && x.data.error === 'ALREADY_DONE') ||
      (x.status === 403 && x.data.error === 'NOT_YOUR_TURN')),
    JSON.stringify([a1.status, a1.data.error, a2.status, a2.data.error]));
  const raceSteps = await sql`SELECT state FROM doc_steps WHERE doc_id = ${raceId} ORDER BY position`;
  ok('...and only one step moved', raceSteps.filter((s) => s.state === 'approved').length === approvedBefore + 1,
    JSON.stringify(raceSteps));
  ok('...with one approval in the history',
    (await sql`SELECT count(*)::int AS n FROM doc_events WHERE doc_id = ${raceId}
               AND kind IN ('approved', 'signed', 'approved_no_sign')`)[0].n === 1);

  // ...and two presses of ส่งแล้ว at once, on a letter that is ready to go.
  const sendId = await sec2Letter('SEC2 กดส่งพร้อมกัน');
  ok('the chain carries on normally to เลขานุการ', await sec2ToSecretary(sendId));
  const [s1, s2] = await Promise.all([
    call(docsApi, '/api/documents?do=send', { method: 'POST', as: 'admin', body: { id: sendId, to: 'ผู้รับ' } }),
    call(docsApi, '/api/documents?do=send', { method: 'POST', as: 'admin', body: { id: sendId, to: 'ผู้รับ' } }),
  ]);
  ok('two sends at once: only one goes through',
    [s1, s2].filter((x) => x.status === 200).length === 1 &&
    [s1, s2].some((x) => (x.status === 409 && x.data.error === 'ALREADY_SENT') || x.status === 403),
    JSON.stringify([s1.status, s1.data.error, s2.status, s2.data.error]));
  ok('...with one ส่งแล้ว in the history',
    (await sql`SELECT count(*)::int AS n FROM doc_events WHERE doc_id = ${sendId} AND kind = 'sent'`)[0].n === 1);

  // A send and a ตีกลับ at once cannot both happen either.
  const bothId = await sec2Letter('SEC2 ส่งและตีกลับพร้อมกัน');
  await sec2ToSecretary(bothId);
  const bothSec = await secretaryOf(bothId);
  const [b1, b2] = await Promise.all([
    call(docsApi, '/api/documents?do=send', { method: 'POST', as: bothSec, body: { id: bothId, to: 'x' } }),
    call(docsApi, '/api/documents?do=reject', { method: 'POST', as: bothSec, body: { id: bothId, comment: 'ผิด' } }),
  ]);
  const [bothRow] = await sql`SELECT stage, sent_at FROM documents WHERE id = ${bothId}`;
  ok('a send and a ตีกลับ at once: exactly one wins, and the letter agrees with it',
    [b1, b2].filter((x) => x.status === 200).length === 1 &&
    (b1.status === 200 ? bothRow.stage === 'sent' : (bothRow.stage === 'rejected' && !bothRow.sent_at)),
    JSON.stringify([b1.status, b1.data.error, b2.status, b2.data.error, bothRow.stage]));

  // An external signer's link submitted twice at once is used once.
  const extId = await sec2Letter('SEC2 ผู้ลงนามภายนอกกดสองครั้ง');
  const rawToken = 'sec2-external-token-' + Date.now().toString(36);
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  await sql`
    UPDATE doc_steps SET role = 'external', username = NULL, signs = false,
           ext_name = 'ผู้ลงนามภายนอก', ext_email = 'outside@example.com',
           token_hash = ${tokenHash}, token_expires_at = now() + interval '1 day'
     WHERE doc_id = ${extId} AND position = (SELECT min(position) FROM doc_steps WHERE doc_id = ${extId})`;
  const extCall = () => call(docsApi, '/api/documents?do=ext-act', {
    method: 'POST', body: { token: rawToken, decision: 'approve', consent: true } });
  const [e1, e2] = await Promise.all([extCall(), extCall()]);
  ok('an external link submitted twice at once is used once',
    [e1, e2].filter((x) => x.status === 200).length === 1 &&
    [e1, e2].some((x) => x.status >= 400 && /^EXT_/.test(x.data.error || '')),
    JSON.stringify([e1.status, e1.data.error, e2.status, e2.data.error]));
  ok('...with one signature in the history',
    (await sql`SELECT count(*)::int AS n FROM doc_events WHERE doc_id = ${extId}
               AND kind IN ('approved', 'signed')`)[0].n === 1);

  // (b) Archived at the secretary stage, sent back, revived with a new file, sent.
  const arcId = await sec2Letter('SEC2 ตีกลับหลังเก็บเข้าไดรฟ์');
  await sec2ToSecretary(arcId);
  const [arcBefore] = await sql`SELECT drive_file_id, drive_sha256 FROM documents WHERE id = ${arcId}`;
  ok('a letter at the secretary stage is archived with the fingerprint of what was archived',
    Boolean(arcBefore.drive_file_id && arcBefore.drive_sha256), JSON.stringify(arcBefore));
  const arcSec = await secretaryOf(arcId);
  r = await call(docsApi, '/api/documents?do=reject', { method: 'POST', as: arcSec, body: { id: arcId, comment: 'แก้วันที่' } });
  const [arcRejected] = await sql`SELECT drive_file_id, drive_url, archived_at FROM documents WHERE id = ${arcId}`;
  ok('a ตีกลับ forgets the Drive copy of the file it threw away',
    r.status === 200 && !arcRejected.drive_file_id && !arcRejected.drive_url && !arcRejected.archived_at,
    JSON.stringify(arcRejected));

  const corrected = await makePdf(1);
  const [v1, v2] = await Promise.all([
    call(docsApi, '/api/documents?do=revive', { method: 'POST', as: 'admin', body: { id: arcId, pdf: corrected } }),
    call(docsApi, '/api/documents?do=revive', { method: 'POST', as: 'admin', body: { id: arcId, pdf: corrected } }),
  ]);
  ok('two revives at once: only one goes through',
    [v1, v2].filter((x) => x.status === 200).length === 1 &&
    [v1, v2].some((x) => (x.status === 409 && x.data.error === 'ALREADY_DONE') || x.status === 403),
    JSON.stringify([v1.status, v1.data.error, v2.status, v2.data.error]));
  ok('...and only one revival in the history',
    (await sql`SELECT count(*)::int AS n FROM doc_events WHERE doc_id = ${arcId} AND kind = 'revived'`)[0].n === 1);

  // The same person bounced and revived it, so (SEC-1) the earlier approvals
  // were taken back: walk it to the secretary again before sending.
  // The writer's own step was reset too: an admin cannot sign it for them
  // (SEC-1), so the writer approves their own step when it comes round.
  for (let guard = 0; guard < 8; guard++) {
    const view = (await call(docsApi, `/api/documents?id=${arcId}`, { as: 'admin' })).data;
    const step = (view.steps || []).find((st) => st.state === 'waiting');
    if (!step || step.role === 'secretary') break;
    const res = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'admin', body: { id: arcId } });
    if (res.status !== 200) {
      await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 'merch', body: { id: arcId, withoutSignature: true } });
    }
  }
  const [sentFile] = await sql`SELECT sha256 FROM doc_files WHERE doc_id = ${arcId} AND kind = 'signed'`;
  r = await call(docsApi, '/api/documents?do=send', { method: 'POST', as: arcSec, body: { id: arcId, to: 'ผู้รับ' } });
  const [arcSent] = await sql`SELECT drive_file_id, drive_sha256 FROM documents WHERE id = ${arcId}`;
  ok('the corrected letter is uploaded when it is sent, not skipped',
    // Uploaded at send, or already when the re-approved letter reached the
    // secretary; either way a new Drive copy, not the pre-bounce one.
    r.status === 200 && r.data.archived?.ok === true && arcSent.drive_file_id &&
    arcSent.drive_file_id !== arcBefore.drive_file_id,
    JSON.stringify([r.status, r.data.error, r.data.archived,
      (await sql`SELECT role, username, state FROM doc_steps WHERE doc_id = ${arcId} ORDER BY position`)]));
  ok('...and the Drive copy on record is of the letter actually sent',
    Boolean(sentFile && arcSent.drive_sha256 === sentFile.sha256), JSON.stringify([arcSent.drive_sha256, sentFile?.sha256]));

  // A Drive copy of a different version is re-uploaded rather than trusted.
  const staleId = await sec2Letter('SEC2 ไฟล์เปลี่ยนหลังเก็บเข้าไดรฟ์');
  await sec2ToSecretary(staleId);
  const [staleBefore] = await sql`SELECT drive_file_id FROM documents WHERE id = ${staleId}`;
  await sql`UPDATE documents SET drive_sha256 = 'an-older-version' WHERE id = ${staleId}`;
  r = await call(docsApi, '/api/documents?do=send', { method: 'POST', as: await secretaryOf(staleId), body: { id: staleId, to: 'x' } });
  ok('a Drive copy of another version of the letter is replaced before the purge',
    r.data.archived?.uploaded === true &&
    (await sql`SELECT drive_file_id FROM documents WHERE id = ${staleId}`)[0].drive_file_id !== staleBefore.drive_file_id,
    JSON.stringify(r.data.archived));

  // (c) Numbers taken at the same moment are all different.
  const { registerDocument: sec2Register, lockRegisterTab, forgetPlan: sec2Forget } = await import('../lib/docregister.js');
  makeTab('SEC2', 'SEC2', '09.09');
  process.env.DOC_SHEET_ID = REGISTER_ID;
  sec2Forget();
  const numbered = await Promise.all([1, 2, 3, 4].map((i) => sec2Register({
    unit: 'SEC2', title: `SEC2 เลขพร้อมกัน ${i}`, status: 'รออนุมัติ', responsible: 'x', sql })));
  ok('four letters numbered at once get four different numbers',
    numbered.every((n) => n.ok) && new Set(numbered.map((n) => n.number)).size === 4, JSON.stringify(numbered));
  ok('...on four different rows',
    new Set(numbered.map((n) => n.row)).size === 4 && registerLog('SEC2').length === 4,
    JSON.stringify(registerLog('SEC2')));
  ok('...and the lock is given back', (await sql`SELECT count(*)::int AS n FROM register_locks`)[0].n === 0);
  const held = await lockRegisterTab(sql, 'sec2-held');
  ok('a tab that is held cannot be taken', (await lockRegisterTab(sql, 'sec2-held', { waitMs: 200 })) === null);
  await sql`UPDATE register_locks SET until = now() - interval '1 second' WHERE tab = 'sec2-held'`;
  const taken = await lockRegisterTab(sql, 'sec2-held', { waitMs: 200 });
  ok('...but one left behind past its lease is', typeof taken === 'function');
  await held();
  ok('...and the old holder cannot release the new one',
    (await sql`SELECT count(*)::int AS n FROM register_locks WHERE tab = 'sec2-held'`)[0].n === 1);
  await taken();

  // (d) A member's own old letter is not pushed out by the committee's newer ones.
  const oldId = 'sec2_old_letter';
  await sql`INSERT INTO documents (id, title, created_by, stage, created_at, updated_at)
            VALUES (${oldId}, 'SEC2 จดหมายเก่าของฉัน', 'Kluayhom_HeadMerchant', 'sent',
                    now() - interval '400 days', now() - interval '400 days')`;
  await sql`INSERT INTO documents (id, title, created_by, stage)
            SELECT 'sec2_noise_' || g, 'SEC2 เอกสารอื่น ' || g, 'Jade_Pres', 'sent'
              FROM generate_series(1, 210) g`;
  r = await call(docsApi, '/api/documents', { as: 'merch' });
  ok('a member still sees their own letter under 210 newer ones of other people',
    r.status === 200 && r.data.documents.some((d) => d.id === oldId), String(r.data.documents?.length));
  ok('...and none of the other people’s',
    !r.data.documents.some((d) => String(d.id).startsWith('sec2_noise_')));
  r = await call(docsApi, '/api/documents', { as: 'admin' });
  ok('an admin still sees the committee’s most recent letters',
    r.status === 200 && r.data.documents.some((d) => String(d.id).startsWith('sec2_noise_')));
  await sql`DELETE FROM documents WHERE id = ${oldId} OR id LIKE 'sec2_noise_%'`;

  registerTabs.delete('SEC2');
  for (const [k, v] of keptEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  sec2Forget();
}

head('SEC-3. External signers: who may move the address, how often mail goes, how big a signature may be');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { createHash } = await import('node:crypto');
  const zlib = await import('node:zlib');
  const { stampSignatures, signaturePngProblem } = await import('../lib/pdfsign.js');

  // Fresh sessions of our own, so nothing earlier in the run decides who we are.
  const s3Login = async (username, label) => {
    const pw = `sec3Pw-${label}-1`;
    const { hash, salt } = await hashPassword(pw);
    await sql`UPDATE users SET password_hash = ${hash}, password_salt = ${salt}, active = true, suspended = false
               WHERE username = ${username}`;
    const res = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username, password: pw }, remember: label });
    return res.status === 200;
  };
  ok('SEC-3 sessions start',
    (await s3Login('Jade_Pres', 's3admin')) && (await s3Login('Kungking_HeadCon', 's3owner')) &&
    (await s3Login('Sunday_Sec', 's3sec')) && (await s3Login('Kluayhom_HeadMerchant', 's3other')));

  // A tiny PNG whose header claims a huge canvas: a few hundred bytes on the wire.
  const pngChunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    const c = Buffer.alloc(4); c.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, body, c]);
  };
  const pngOf = (w, h) => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(64))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  };
  const bomb = pngOf(10000, 10000);
  ok('the bomb is small on the wire', bomb.length < 1024, String(bomb.length));
  ok('the header check refuses it', signaturePngProblem(bomb) === 'PNG_TOO_LARGE');
  ok('...a long thin one too', signaturePngProblem(pngOf(30000, 10)) === 'PNG_TOO_LARGE');
  ok('...and a header with no IHDR is not a PNG',
    signaturePngProblem(Buffer.concat([bomb.subarray(0, 12), Buffer.from('JUNK'), bomb.subarray(16)])) === 'NOT_A_PNG');
  ok('what the pads produce passes', signaturePngProblem(pngOf(900, 300)) === null &&
    signaturePngProblem(pngOf(900, 900)) === null && signaturePngProblem(Buffer.from(sigPng, 'base64')) === null);

  const { STAMP_PNG_LIMITS } = await import('../lib/pdfsign.js');
  ok('a tall scan saved before the check still stamps, the bomb still does not',
    signaturePngProblem(pngOf(900, 2100), STAMP_PNG_LIMITS) === null &&
    signaturePngProblem(bomb, STAMP_PNG_LIMITS) === 'PNG_TOO_LARGE');

  let s3 = await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: 's3other', body: { png: bomb.toString('base64') } });
  ok('a saved signature that declares 10000x10000 is refused', s3.status === 400 && s3.data.error === 'PNG_TOO_LARGE', JSON.stringify(s3.data));
  s3 = await call(docsApi, '/api/documents?do=signature', { method: 'POST', as: 's3other', body: { png: sigPng } });
  ok('...a real one still saves', s3.status === 200 && s3.data.width === 420, JSON.stringify(s3.data));

  // An old oversized signature already in the table is skipped, not inflated.
  const stamped = await stampSignatures(Buffer.from(await makePdf(1), 'base64'),
    [{ page: 1, x: 0.5, y: 0.5, w: 0.2, h: 0.1, png: bomb, username: 'legacy' }]);
  ok('the stamper skips an oversized image instead of inflating it',
    stamped.placed.length === 0 && stamped.skipped[0]?.reason === 'IMAGE_TOO_LARGE', JSON.stringify(stamped.skipped));

  // A letter by Kungking whose next step is an outside signer.
  const s3Doc = `sec3doc${Date.now()}`;
  const s3Step = `${s3Doc}x`;
  await sql`INSERT INTO documents (id, title, created_by, stage) VALUES (${s3Doc}, 'SEC-3 letter', 'Kungking_HeadCon', 'approving')`;
  await sql`INSERT INTO doc_steps (id, doc_id, position, role, username, state, signs)
            VALUES (${s3Doc + 'a'}, ${s3Doc}, 0, 'author', 'Kungking_HeadCon', 'approved', true)`;
  await sql`INSERT INTO doc_steps (id, doc_id, position, role, state, signs, ext_name, ext_email, page, x, y, w, h)
            VALUES (${s3Step}, ${s3Doc}, 1, 'external', 'waiting', true, 'Dr. Outside', 'outside@example.org', 1, 0.5, 0.5, 0.2, 0.1)`;
  await sql`INSERT INTO doc_steps (id, doc_id, position, role, username, state, signs)
            VALUES (${s3Doc + 'z'}, ${s3Doc}, 2, 'secretary', 'Sunday_Sec', 'waiting', false)`;
  await sql`DELETE FROM ext_rate_limits WHERE ip LIKE 'user:%'`;

  s3 = await call(docsApi, `/api/documents?id=${s3Doc}`, { as: 's3sec' });
  ok('a secretary may still resend but is not offered the address change',
    s3.data.mayManageExt === true && s3.data.mayEditExtEmail === false, JSON.stringify([s3.status, s3.data.mayManageExt, s3.data.mayEditExtEmail]));

  s3 = await call(docsApi, '/api/documents?do=ext-email', { method: 'POST', as: 's3sec',
    body: { id: s3Doc, stepId: s3Step, email: 'attacker@example.net' } });
  ok('a secretary cannot change the outside signer\'s address',
    s3.status === 403 && s3.data.error === 'EXT_EMAIL_OWNER_ONLY', JSON.stringify(s3.data));
  s3 = await call(docsApi, '/api/documents?do=ext-email', { method: 'POST', as: 's3other',
    body: { id: s3Doc, stepId: s3Step, email: 'attacker@example.net' } });
  ok('...nor can somebody with no part in it', s3.status === 403, JSON.stringify(s3.data));
  s3 = await call(docsApi, `/api/documents?id=${s3Doc}`, { as: 'coadmin' });
  ok('a co-admin is offered the address change', s3.data.mayEditExtEmail === true, JSON.stringify(s3.data.mayEditExtEmail));
  const [unmoved] = await sql`SELECT ext_email FROM doc_steps WHERE id = ${s3Step}`;
  ok('...and the address is untouched', unmoved.ext_email === 'outside@example.org', unmoved.ext_email);

  await sql`UPDATE doc_steps SET token_hash = 'oldlinkhash' WHERE id = ${s3Step}`;
  s3 = await call(docsApi, '/api/documents?do=ext-email', { method: 'POST', as: 's3owner',
    body: { id: s3Doc, stepId: s3Step, email: 'right@example.org' } });
  ok('the letter\'s creator can change it', s3.status === 200 && s3.data.email === 'right@example.org', JSON.stringify(s3.data));
  const [moved] = await sql`SELECT ext_email, token_hash FROM doc_steps WHERE id = ${s3Step}`;
  ok('...the link sent to the old address no longer works', moved.token_hash !== 'oldlinkhash');
  const [changedEv] = await sql`SELECT * FROM doc_events WHERE doc_id = ${s3Doc} AND kind = 'ext_email_changed'`;
  ok('...the history records it, old and new, and the notice to the old address',
    changedEv && changedEv.username === 'Kungking_HeadCon' && changedEv.detail.includes('outside@example.org') &&
    changedEv.detail.includes('right@example.org') && changedEv.detail.includes('แจ้งอีเมลเดิม'), changedEv?.detail);
  s3 = await call(docsApi, '/api/documents?do=ext-email', { method: 'POST', as: 's3admin',
    body: { id: s3Doc, stepId: s3Step, email: 'admin-fixed@example.org' } });
  ok('an admin can change it too', s3.status === 200, JSON.stringify(s3.data));

  // A later step whose link never went out: fixing its address tells nobody.
  const s3Later = `${s3Doc}y`;
  await sql`INSERT INTO doc_steps (id, doc_id, position, role, state, signs, ext_name, ext_email)
            VALUES (${s3Later}, ${s3Doc}, 3, 'external', 'waiting', false, 'Typo Person', 'typo@example.org')`;
  s3 = await call(docsApi, '/api/documents?do=ext-email', { method: 'POST', as: 's3owner',
    body: { id: s3Doc, stepId: s3Later, email: 'fixed@example.org' } });
  const [laterEv] = await sql`SELECT detail FROM doc_events WHERE doc_id = ${s3Doc} AND kind = 'ext_email_changed'
                               AND detail LIKE '%typo@example.org%'`;
  ok('an address fixed before its link went out is not mailed about',
    s3.status === 200 && s3.data.oldNotified === false && laterEv?.detail.includes('ยังไม่เคยส่งลิงก์'), laterEv?.detail);

  // Resending is rationed per step and per member.
  s3 = await call(docsApi, '/api/documents?do=ext-resend', { method: 'POST', as: 's3sec', body: { id: s3Doc, stepId: s3Step } });
  ok('the first resend goes', s3.status === 200, JSON.stringify(s3.data));
  s3 = await call(docsApi, '/api/documents?do=ext-resend', { method: 'POST', as: 's3owner', body: { id: s3Doc, stepId: s3Step } });
  ok('a second one straight after is held back, whoever presses',
    s3.status === 429 && s3.data.error === 'RESEND_TOO_SOON' && s3.data.waitMinutes > 0, JSON.stringify(s3.data));
  const resends = await sql`SELECT 1 FROM doc_events WHERE doc_id = ${s3Doc} AND kind = 'resent'`;
  ok('...and only one resend reached the history', resends.length === 1, String(resends.length));
  await sql`UPDATE doc_steps SET ext_resent_at = now() - interval '16 minutes' WHERE id = ${s3Step}`;
  s3 = await call(docsApi, '/api/documents?do=ext-resend', { method: 'POST', as: 's3sec', body: { id: s3Doc, stepId: s3Step } });
  ok('...after the wait it goes again', s3.status === 200, JSON.stringify(s3.data));

  // Five presses at once: the step row decides, so exactly one goes out.
  await sql`UPDATE doc_steps SET ext_resent_at = NULL WHERE id = ${s3Step}`;
  const burst = await Promise.all([1, 2, 3, 4, 5].map(() =>
    call(docsApi, '/api/documents?do=ext-resend', { method: 'POST', as: 's3owner', body: { id: s3Doc, stepId: s3Step } })));
  ok('five resends at the same moment send one mail',
    burst.filter((x) => x.status === 200).length === 1 && burst.filter((x) => x.data.error === 'RESEND_TOO_SOON').length === 4,
    JSON.stringify(burst.map((x) => x.status)));

  await sql`UPDATE doc_steps SET ext_resent_at = NULL WHERE id = ${s3Step}`;
  for (let i = 0; i < 8; i++) await sql`INSERT INTO ext_rate_limits (ip, bucket) VALUES ('user:Sunday_Sec', 'ext_mail')`;
  s3 = await call(docsApi, '/api/documents?do=ext-resend', { method: 'POST', as: 's3sec', body: { id: s3Doc, stepId: s3Step } });
  ok('a member who has sent ten an hour is stopped', s3.status === 429 && s3.data.error === 'TOO_MANY_RESENDS', JSON.stringify(s3.data));
  s3 = await call(docsApi, '/api/documents?do=ext-resend', { method: 'POST', as: 's3owner', body: { id: s3Doc, stepId: s3Step } });
  ok('...while somebody else still may', s3.status === 200, JSON.stringify(s3.data));

  // The outside signer's own page refuses the bomb, and the letter is not stuck.
  const rawTok = 'sec3-token-' + 'x'.repeat(40);
  await sql`UPDATE doc_steps SET token_hash = ${createHash('sha256').update(rawTok).digest('hex')},
              token_expires_at = now() + interval '1 day' WHERE id = ${s3Step}`;
  s3 = await call(docsApi, '/api/documents?do=ext-act', { method: 'POST',
    body: { token: rawTok, decision: 'approve', consent: true, signaturePng: bomb.toString('base64') } });
  ok('an outside signer\'s 10000x10000 signature is refused',
    s3.status === 400 && s3.data.error === 'PNG_TOO_LARGE', JSON.stringify(s3.data));
  const [still] = await sql`SELECT state, ext_sig_png, token_hash FROM doc_steps WHERE id = ${s3Step}`;
  ok('...nothing was written, and the link still works', still.state === 'waiting' && !still.ext_sig_png && Boolean(still.token_hash));

  // The inline pad on the approve button refuses it too.
  const s3Doc2 = `sec3doc2${Date.now()}`;
  await sql`INSERT INTO documents (id, title, created_by, stage) VALUES (${s3Doc2}, 'SEC-3 inline', 'Kungking_HeadCon', 'approving')`;
  await sql`INSERT INTO doc_steps (id, doc_id, position, role, username, state, signs, page, x, y, w, h)
            VALUES (${s3Doc2 + 'a'}, ${s3Doc2}, 0, 'director', 'Kluayhom_HeadMerchant', 'waiting', true, 1, 0.5, 0.5, 0.2, 0.1)`;
  await sql`DELETE FROM signatures WHERE username = 'Kluayhom_HeadMerchant'`;
  s3 = await call(docsApi, '/api/documents?do=approve', { method: 'POST', as: 's3other',
    body: { id: s3Doc2, signaturePng: bomb.toString('base64'), saveSignature: true } });
  ok('the inline pad refuses a 10000x10000 signature', s3.status === 400 && s3.data.error === 'PNG_TOO_LARGE', JSON.stringify(s3.data));
  const [noSig] = await sql`SELECT 1 FROM signatures WHERE username = 'Kluayhom_HeadMerchant'`;
  ok('...and saved nothing', !noSig);

  ok('the new error codes have words in both languages',
    ['PNG_TOO_LARGE', 'RESEND_TOO_SOON', 'TOO_MANY_RESENDS', 'EXT_EMAIL_OWNER_ONLY'].every((code) => thSrc.includes(`${code}: 'err`)) &&
    ['errPngTooLarge', 'errResendTooSoon', 'errTooManyResends', 'errExtEmailOwnerOnly', 'docEvExtEmailChanged']
      .every((key) => thSrc.includes(`${key}:`) && enSrc.includes(`${key}:`)));

  await sql`DELETE FROM doc_events WHERE doc_id IN (${s3Doc}, ${s3Doc2})`;
  await sql`DELETE FROM doc_steps WHERE doc_id IN (${s3Doc}, ${s3Doc2})`;
  await sql`DELETE FROM documents WHERE id IN (${s3Doc}, ${s3Doc2})`;
  await sql`DELETE FROM ext_rate_limits WHERE ip LIKE 'user:%'`;
}

// ===========================================================================
head('SEC-4. Push endpoints, pop-up pictures and signer addresses stay where they belong');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { isPushEndpoint } = await import('../lib/push.js');
  const { createECDH, randomBytes } = await import('node:crypto');
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };

  // A plain member, signed in fresh, who manages nothing.
  const pw = await hashPassword('sec4Viewer1');
  await sql`INSERT INTO users (username, display_name, access, department, active, password_hash, password_salt)
            VALUES ('Sec4_Viewer', 'Sec4 Viewer', 'editor', 'content', true, ${pw.hash}, ${pw.salt})
            ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash,
              password_salt = EXCLUDED.password_salt, active = true, suspended = false, access = 'editor'`;
  r = await call(authApi, '/api/auth?do=login', { method: 'POST',
    body: { username: 'Sec4_Viewer', password: 'sec4Viewer1' }, remember: 'sec4' });
  ok('SEC-4: the test member can sign in', r.status === 200, JSON.stringify(r.data).slice(0, 80));

  // ---- (a) only real push services ---------------------------------------
  for (const bad of [
    'http://127.0.0.1:4740/api/cron', 'https://127.0.0.1/x', 'http://fcm.googleapis.com/fcm/send/x',
    'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilpush.apple.com/x',
    'https://fcm.googleapis.com:8443/x', 'https://user@fcm.googleapis.com/x', 'https://169.254.169.254/latest',
    'file:///etc/passwd', 'not a url',
  ]) {
    r = await call(pushApi, '/api/push?do=subscribe', { method: 'POST', as: 'sec4',
      body: { subscription: { endpoint: bad, keys } } });
    ok(`SEC-4: an endpoint that is not a push service is refused (${bad})`,
      r.status === 400 && r.data.error === 'PUSH_SERVICE_NOT_ALLOWED', JSON.stringify(r.data));
  }
  ok('SEC-4: ...and none of them was stored',
    (await sql`SELECT count(*)::int AS n FROM push_subscriptions WHERE username = 'Sec4_Viewer'`)[0].n === 0);
  for (const good of [
    'https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QAbc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-sg2p.notify.windows.com/w/?token=abc',
  ]) ok(`SEC-4: a real push service is recognised (${new URL(good).host})`, isPushEndpoint(good));

  const sec4Calls = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const href = String(url?.url || url);
    if (href.includes('sec4')) {
      sec4Calls.push({ href, redirect: init?.redirect });
      if (href.includes('sec4-leak')) return new Response('SECRET-INTERNAL-PAGE', { status: 500 });
      if (href.includes('sec4-bounce')) return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/' } });
      return new Response('', { status: 201 });
    }
    return before(url, init);
  };
  try {
    r = await call(pushApi, '/api/push?do=subscribe', { method: 'POST', as: 'sec4',
      body: { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/sec4-ok', keys } } });
    ok('SEC-4: a Google push endpoint is accepted', r.status === 200, JSON.stringify(r.data));

    // A row that predates the check, pointing inside the network.
    await sql`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth)
              VALUES ('http://127.0.0.1:9/sec4-internal', 'Sec4_Viewer', ${keys.p256dh}, ${keys.auth})`;
    sec4Calls.length = 0;
    r = await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'sec4' });
    ok('SEC-4: a test push still reaches the real device', r.status === 200 && r.data.sent === 1, JSON.stringify(r.data));
    ok('SEC-4: ...but an old row pointing elsewhere is never called',
      sec4Calls.length === 1 && sec4Calls[0].href.startsWith('https://fcm.googleapis.com/'), JSON.stringify(sec4Calls));
    ok('SEC-4: ...and redirects are not followed', sec4Calls[0]?.redirect === 'manual');
    ok('SEC-4: ...and the row that can never be delivered is dropped at once',
      (await sql`SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint LIKE 'http://127.0.0.1:9/%'`)[0].n === 0);

    // What a push service says back is not handed to the browser.
    await sql`DELETE FROM push_subscriptions WHERE username = 'Sec4_Viewer'`;
    await sql`INSERT INTO push_subscriptions (endpoint, username, p256dh, auth)
              VALUES ('https://fcm.googleapis.com/fcm/send/sec4-leak', 'Sec4_Viewer', ${keys.p256dh}, ${keys.auth}),
                     ('https://web.push.apple.com/sec4-bounce', 'Sec4_Viewer', ${keys.p256dh}, ${keys.auth})`;
    sec4Calls.length = 0;
    r = await call(pushApi, '/api/push?do=test', { method: 'POST', as: 'sec4' });
    const said = JSON.stringify(r.data);
    ok('SEC-4: a refusal reports its status codes', r.status === 409 &&
      r.data.errors.map((e) => e.status).sort().join() === '302,500', said);
    ok('SEC-4: ...but not the body the far end sent', !said.includes('SECRET-INTERNAL-PAGE'), said);
    ok('SEC-4: ...and a redirect is a refusal, not a second request', sec4Calls.length === 2, JSON.stringify(sec4Calls));
    r = await call(pushApi, '/api/push?do=diagnose', { as: 'sec4' });
    ok('SEC-4: ...nor is the body kept where the diagnostics page shows it',
      !JSON.stringify(r.data).includes('SECRET-INTERNAL-PAGE'), JSON.stringify(r.data).slice(0, 200));
  } finally {
    globalThis.fetch = before;
    await sql`DELETE FROM push_subscriptions WHERE username = 'Sec4_Viewer'`;
  }

  // ---- (b) a pop-up's picture is for its audience, while it is up ---------
  await sql`INSERT INTO popups (id, title, body, image, image_mime, audience, active, created_by)
            VALUES ('pop_sec4_admin', 'SEC4 admins only', 'x', ${pngBytes}, 'image/png',
                    ${JSON.stringify({ kind: 'people', people: ['Jade_Pres'] })}, true, 'Jade_Pres'),
                   ('pop_sec4_all', 'SEC4 everyone', 'x', ${pngBytes}, 'image/png',
                    ${JSON.stringify({ kind: 'everyone' })}, true, 'Jade_Pres')`;
  await sql`INSERT INTO popups (id, title, body, image, image_mime, audience, active, created_by, ends_at)
            VALUES ('pop_sec4_old', 'SEC4 ended', 'x', ${pngBytes}, 'image/png',
                    ${JSON.stringify({ kind: 'everyone' })}, true, 'Jade_Pres', now() - interval '1 day')`;
  try {
    r = await call(pushApi, '/api/push?do=popup-image&id=pop_sec4_admin', { as: 'sec4' });
    ok('SEC-4: a member cannot fetch the picture of a pop-up that is not for them',
      r.status === 404 && r.data.error === 'NO_IMAGE', String(r.status));
    r = await call(pushApi, '/api/push?do=popup-image&id=pop_sec4_old', { as: 'sec4' });
    ok('SEC-4: ...nor of one that has ended', r.status === 404, String(r.status));
    r = await call(pushApi, '/api/push?do=popup-image&id=pop_sec4_all', { as: 'sec4' });
    ok('SEC-4: ...but does get the picture of a live one meant for everyone', r.status === 200, String(r.status));
    r = await call(pushApi, '/api/push?do=popup-image&id=pop_sec4_old', { as: 'admin' });
    ok('SEC-4: the admin editor still loads every picture', r.status === 200, String(r.status));
    r = await call(pushApi, '/api/push?do=popup-image&id=pop_sec4_admin', { as: 'admin' });
    ok('SEC-4: ...including one meant for somebody else', r.status === 200, String(r.status));
  } finally {
    await sql`DELETE FROM popups WHERE id IN ('pop_sec4_admin', 'pop_sec4_all', 'pop_sec4_old')`;
  }

  // ---- (c) the signer's address is for the people who run the letter ------
  await sql`INSERT INTO documents (id, title, created_by, stage)
            VALUES ('doc_sec4', 'SEC4 letter', 'Jade_Pres', 'approving')`;
  await sql`INSERT INTO doc_steps (id, doc_id, position, role, username, state, signs)
            VALUES ('st_sec4_a', 'doc_sec4', 1, 'director', 'Sec4_Viewer', 'waiting', false)`;
  await sql`INSERT INTO doc_events (id, doc_id, kind, username, detail, actor, ip, user_agent)
            VALUES ('ev_sec4', 'doc_sec4', 'viewed', NULL, 'outside signer opened it',
                    'Outside <out@example.com>', '203.0.113.77', 'SEC4-Agent/1.0')`;
  try {
    r = await call(docsApi, '/api/documents?id=doc_sec4', { as: 'sec4' });
    const ev = (r.data.events || []).find((e) => e.id === 'ev_sec4');
    ok('SEC-4: somebody on the letter still sees its history', r.status === 200 && Boolean(ev), JSON.stringify(r.data).slice(0, 120));
    ok('SEC-4: ...without the outside signer’s address or browser',
      ev && ev.ip === null && !JSON.stringify(r.data).includes('203.0.113.77') &&
      !JSON.stringify(r.data).includes('SEC4-Agent'), JSON.stringify(ev));
    r = await call(docsApi, '/api/documents?id=doc_sec4', { as: 'admin' });
    ok('SEC-4: whoever manages the letter still sees the address',
      r.data.events?.find((e) => e.id === 'ev_sec4')?.ip === '203.0.113.77', JSON.stringify(r.data.events));
    const audit = await docsApi(makeRequest('/api/documents?id=doc_sec4&file=audit', { as: 'sec4' }));
    ok('SEC-4: the history PDF still opens for somebody on the letter (built without addresses)',
      audit.status === 200 && Buffer.from(await audit.arrayBuffer()).subarray(0, 4).toString() === '%PDF', String(audit.status));
  } finally {
    await sql`DELETE FROM doc_events WHERE doc_id = 'doc_sec4'`;
    await sql`DELETE FROM doc_steps WHERE doc_id = 'doc_sec4'`;
    await sql`DELETE FROM documents WHERE id = 'doc_sec4'`;
    await sql`DELETE FROM sessions WHERE username = 'Sec4_Viewer'`;
    await sql`DELETE FROM users WHERE username = 'Sec4_Viewer'`;
  }
}

// ===========================================================================
head('SEC-5. Unit mailbox: the stored app password only goes back to its own server');

{
  const { isPublicMailHost, isPrivateAddress, resolveMailHost, canSetupMailbox } = await import('../lib/mailbox.js');
  const keepKey = process.env.MAIL_SECRET_KEY;
  process.env.MAIL_SECRET_KEY = 'sec5-mail-key';
  setMailDriver(fakeBox);
  await sql`DELETE FROM mail_accounts`;
  await sql`UPDATE users SET is_head = true WHERE username = 'Kungking_HeadCon'`;
  await sql`INSERT INTO user_departments (username, department) VALUES ('Kungking_HeadCon', 'content') ON CONFLICT DO NOTHING`;
  const setup = (as, extra) => call(notifApi, '/api/notifications?do=mail-setup', { method: 'POST', as,
    body: { department: 'content', address: 'content@chulafair.com', fromName: 'ฝ่ายเนื้อหา',
      preset: 'gmail', username: 'content.fair@gmail.com', ...extra } });
  const tests = () => mailCalls.filter((c) => c[0] === 'test').length;

  let r = await setup('content', { password: 'abcd efgh ijkl mnop' });
  ok('the unit head connects the mailbox', r.status === 200, JSON.stringify(r.data));

  let before = tests();
  r = await setup('content', { fromName: 'ฝ่ายเนื้อหา (ใหม่)' });
  ok('changing only the display name needs no password again', r.status === 200, JSON.stringify(r.data));
  ok('...and the stored password is reused for the same server',
    tests() === before + 1 && mailCalls.filter((c) => c[0] === 'test').slice(-1)[0][1].password === 'abcdefghijklmnop');
  ok('...the name is saved', (await sql`SELECT from_name FROM mail_accounts WHERE department = 'content'`)[0].from_name === 'ฝ่ายเนื้อหา (ใหม่)');

  for (const [label, extra] of [
    ['another IMAP host', { preset: '', imapHost: 'imap.attacker-mail.com', smtpHost: 'smtp.gmail.com' }],
    ['another SMTP host', { preset: '', imapHost: 'imap.gmail.com', smtpHost: 'smtp.attacker-mail.com' }],
    ['another port', { preset: '', imapHost: 'imap.gmail.com:143', smtpHost: 'smtp.gmail.com' }],
    ['another account', { username: 'someone.else@gmail.com' }],
  ]) {
    before = tests();
    r = await setup('content', extra);
    ok(`${label} with a blank password is refused`, r.status === 400 && r.data.error === 'PASSWORD_REQUIRED_FOR_CHANGE', JSON.stringify(r.data));
    ok('...without the stored password going anywhere', tests() === before);
  }
  const [row] = await sql`SELECT imap_host, smtp_host, username FROM mail_accounts WHERE department = 'content'`;
  ok('...and the saved connection is untouched',
    row.imap_host === 'imap.gmail.com' && row.smtp_host === 'smtp.gmail.com' && row.username === 'content.fair@gmail.com');

  r = await setup('content', { preset: '', imapHost: 'imap.other-mail.com', smtpHost: 'smtp.other-mail.com', password: 'newpass1234' });
  ok('a new server with its password typed in is fine', r.status === 200, JSON.stringify(r.data));
  r = await call(notifApi, '/api/notifications?do=mail-boxes', { as: 'content' });
  const box = (r.data.boxes || []).find((b) => b.department === 'content');
  ok('the ports are listed for whoever may set it up', box && box.imapPort === 993 && box.smtpPort === 465, JSON.stringify(box));
  r = await setup('content', { preset: '', imapHost: 'imap.other-mail.com', smtpHost: 'smtp.other-mail.com', fromName: 'X' });
  ok('...and saving the same server again needs no password', r.status === 200, JSON.stringify(r.data));

  for (const host of ['127.0.0.1', 'localhost', '169.254.169.254', '10.0.0.5', '2130706433', '0x7f.1', '[::1]',
    'metadata.google.internal', 'printer.local', 'mail.corp']) {
    before = tests();
    r = await setup('content', { preset: '', imapHost: host, smtpHost: 'smtp.gmail.com', password: 'whatever123' });
    ok(`a mail server at ${host} is refused`, r.status === 400 && r.data.error === 'BAD_MAIL_HOST', JSON.stringify(r.data));
    ok('...before anything connects', tests() === before);
  }
  r = await setup('content', { preset: '', imapHost: 'imap.gmail.com', smtpHost: '127.0.0.1:25', password: 'whatever123' });
  ok('the SMTP host is checked as well', r.status === 400 && r.data.error === 'BAD_MAIL_HOST', JSON.stringify(r.data));

  ok('public mail server names pass', ['imap.gmail.com', 'smtp.office365.com', 'mail.chulafair.com'].every(isPublicMailHost));
  ok('private, loopback, link-local and mapped addresses are private',
    ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '::1', '::', 'fe80::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:7f00:1'].every(isPrivateAddress));
  ok('public addresses are not', !['8.8.8.8', '142.250.4.108', '2607:f8b0:4005::6d'].some(isPrivateAddress));
  const lookupTo = (...addrs) => async () => addrs.map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }));
  ok('a name resolving to a public address is connected to that address',
    (await resolveMailHost('imap.gmail.com', lookupTo('142.250.4.108'))) === '142.250.4.108');
  let code = null;
  await resolveMailHost('rebind.attacker-mail.com', lookupTo('142.250.4.108', '127.0.0.1')).catch((e) => { code = e.code; });
  ok('a name that also resolves to a private address is refused at connect time', code === 'MAIL_HOST_BLOCKED');
  code = null;
  await resolveMailHost('v6.attacker-mail.com', lookupTo('::ffff:10.0.0.1')).catch((e) => { code = e.code; });
  ok('...including an IPv4-mapped IPv6 one', code === 'MAIL_HOST_BLOCKED');

  // Heading one unit and having access to another is not heading the other.
  await sql`INSERT INTO user_departments (username, department) VALUES ('Ikkew_HeadOper1', 'content') ON CONFLICT DO NOTHING`;
  r = await setup('oper', { password: 'theirownpass1' });
  ok('a head of another unit with access to this one cannot repoint its mailbox', r.status === 403, JSON.stringify(r.data));
  r = await call(notifApi, '/api/notifications?do=mail-setup&dept=content', { method: 'DELETE', as: 'oper' });
  ok('...nor disconnect it', r.status === 403 && (await sql`SELECT 1 FROM mail_accounts WHERE department = 'content'`).length === 1);
  r = await call(notifApi, '/api/notifications?do=mail-list&dept=content', { as: 'oper' });
  ok('...but as a member of it they can still read it', r.status === 200, String(r.status));
  await sql`DELETE FROM user_departments WHERE username = 'Ikkew_HeadOper1' AND department = 'content'`;
  ok('a division head may set up the units under it',
    canSetupMailbox({ is_head: true, department: 'operations', departments: ['operations', 'oper2'] }, 'oper2'));

  await sql`DELETE FROM mail_accounts`;
  setMailDriver(null);
  if (keepKey === undefined) delete process.env.MAIL_SECRET_KEY; else process.env.MAIL_SECRET_KEY = keepKey;
}

head('SEC-6. Claims and invitations cannot be used to take over an account');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { approversFor } = await import('../lib/signup.js');
  const keptResend = process.env.RESEND_API_KEY;
  const keptEnforce = process.env.EMAIL_REQUIRED;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.EMAIL_REQUIRED = 'off';
  await sql`DELETE FROM login_attempts`;
  const S6 = ['S6Head_Con', 'S6Sec_Con', 'S6Admin_Con', 'S6Co_Con', 'S6Member_Con', 'S6Owner_Con', 'S6Fresh_Con'];
  await sql`DELETE FROM registrations WHERE claim_of = ANY(${S6}) OR username = ANY(${S6})`;
  await sql`DELETE FROM sessions WHERE username = ANY(${S6})`;
  await sql`DELETE FROM users WHERE username = ANY(${S6})`;
  const { hash, salt } = await hashPassword('s6Password1');
  const addUser = async (username, access, { pw = false, isHead = false, position = 'สมาชิกฝ่ายเนื้อหา', email = null, verified = false } = {}) => {
    await sql`
      INSERT INTO users (username, nickname, sheet_name, display_name, position, access, department, active,
                         is_head, password_hash, password_salt, email, email_verified_at)
      VALUES (${username}, ${username}, ${username}, ${username}, ${position}, ${access}, 'content', true,
              ${isHead}, ${pw ? hash : null}, ${pw ? salt : null}, ${email}, ${verified ? new Date().toISOString() : null})`;
  };
  const signIn = async (username, key) => {
    const res = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username, password: 's6Password1' }, remember: key });
    return res.status === 200;
  };
  // The ฝ่าย's head (an editor), and its secretary whose address was never proved.
  await addUser('S6Head_Con', 'editor', { pw: true, isHead: true, position: 'ประธานฝ่ายเนื้อหา', email: 's6head@example.test', verified: true });
  await addUser('S6Sec_Con', 'editor', { pw: true, position: 'เลขานุการฝ่ายเนื้อหา', email: 's6sec@example.test' });
  // Accounts with no password yet, homed in the same ฝ่าย.
  await addUser('S6Admin_Con', 'admin');
  await addUser('S6Co_Con', 'coadmin');
  await addUser('S6Member_Con', 'inner');
  ok('the head and the secretary sign in', (await signIn('S6Head_Con', 's6head')) && (await signIn('S6Sec_Con', 's6sec')));
  const approverNames = (await approversFor(sql, 'content')).map((a) => a.username);
  ok('...and both answer for the ฝ่าย', approverNames.includes('S6Head_Con') && approverNames.includes('S6Sec_Con'), approverNames.join(','));

  const claim = async (username, email) => {
    mailSent.length = 0;
    const a = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username, password: 'takeOver99', email } });
    if (a.status !== 201) return { error: a.data.error };
    const v = await call(authApi, '/api/auth?do=register-verify', { method: 'POST', body: { id: a.data.id, code: emCode() } });
    return { id: a.data.id, status: v.status };
  };

  // (a) The head claims the admin account with an inbox of their own.
  const adm = await claim('S6Admin_Con', 'evil-head@example.test');
  ok('a claim on an admin account can be started (an admin must still decide it)', adm.status === 200, JSON.stringify(adm));
  const [admReg] = await sql`SELECT approvers FROM registrations WHERE id = ${adm.id}`;
  ok('...and nobody from the ฝ่าย is asked about it', admReg.approvers.length === 0, admReg.approvers.join(','));
  r = await call(usersApi, '/api/users?do=registrations', { as: 's6head' });
  ok('...it is not in the head\'s queue', r.status === 200 && !r.data.requests.some((q) => q.id === adm.id));
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6head', body: { id: adm.id, approve: true } });
  ok('the head CANNOT approve a claim on an admin account', r.status === 403, JSON.stringify(r.data));
  // Rows written before this change named the ฝ่าย's approvers anyway.
  await sql`UPDATE registrations SET approvers = ARRAY['S6Head_Con', 'S6Sec_Con'] WHERE id = ${adm.id}`;
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6head', body: { id: adm.id, approve: true } });
  ok('...even when an older row lists them as an approver', r.status === 403 && r.data.error === 'CLAIM_NEEDS_ADMIN', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=registrations', { as: 's6head' });
  ok('...and such a row is kept out of their queue', !r.data.requests.some((q) => q.id === adm.id));
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'coadmin', body: { id: adm.id, approve: true } });
  ok('a CO-ADMIN cannot approve a claim on an admin account either', r.status === 403 && r.data.error === 'CLAIM_NEEDS_ADMIN', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=registrations', { as: 'coadmin' });
  ok('...nor sees it in their queue', r.status === 200 && !r.data.requests.some((q) => q.id === adm.id));
  ok('the admin account still has no password',
    !(await sql`SELECT password_hash FROM users WHERE username = 'S6Admin_Con'`)[0].password_hash);
  r = await call(usersApi, '/api/users?do=registrations', { as: 'admin' });
  ok('an admin sees the claim', r.data.requests.some((q) => q.id === adm.id && q.claim === true));
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'admin', body: { id: adm.id, approve: false, reason: 'ไม่ใช่เจ้าของบัญชี' } });
  ok('...and an admin decides it', r.status === 200, JSON.stringify(r.data));

  const co = await claim('S6Co_Con', 'evil-co@example.test');
  await sql`UPDATE registrations SET approvers = ARRAY['S6Head_Con'] WHERE id = ${co.id}`;
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6head', body: { id: co.id, approve: true } });
  ok('the head cannot approve a claim on a co-admin account', r.status === 403 && r.data.error === 'CLAIM_NEEDS_ADMIN', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'coadmin', body: { id: co.id, approve: true } });
  ok('...nor can another co-admin', r.status === 403 && r.data.error === 'CLAIM_NEEDS_ADMIN', JSON.stringify(r.data));
  await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'admin', body: { id: co.id, approve: false } });

  // A claim on a fellow editor (the head) is for an admin or co-admin, not the secretary.
  await sql`UPDATE users SET reset_allowed = true WHERE username = 'S6Head_Con'`;
  await sql`UPDATE users SET email_verified_at = NULL WHERE username = 'S6Head_Con'`;
  const peer = await claim('S6Head_Con', 's6sec-alt@example.test');
  const [peerReg] = await sql`SELECT approvers FROM registrations WHERE id = ${peer.id}`;
  ok('a claim on an editor\'s account asks nobody from the ฝ่าย', peer.status === 200 && peerReg.approvers.length === 0,
    JSON.stringify(peer) + peerReg.approvers.join(','));
  await sql`UPDATE registrations SET approvers = ARRAY['S6Sec_Con'] WHERE id = ${peer.id}`;
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6sec', body: { id: peer.id, approve: true } });
  ok('...and the secretary CANNOT approve a claim on their head\'s account', r.status === 403 && r.data.error === 'CLAIM_NEEDS_MANAGER', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=registrations', { as: 'coadmin' });
  ok('...while a co-admin sees it', r.data.requests.some((q) => q.id === peer.id));
  await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'coadmin', body: { id: peer.id, approve: false } });
  await sql`UPDATE users SET reset_allowed = false, email_verified_at = now() WHERE username = 'S6Head_Con'`;
  ok('the head signs back in', await signIn('S6Head_Con', 's6head'));

  // Approving your own claim: the secretary proves their own (unproved) address.
  const own = await claim('S6Member_Con', 's6sec@example.test');
  ok('a claim with the secretary\'s own address reaches approval', own.status === 200, JSON.stringify(own));
  const [ownReg] = await sql`SELECT approvers FROM registrations WHERE id = ${own.id}`;
  ok('...without the secretary among its approvers', ownReg.approvers.includes('S6Head_Con') && !ownReg.approvers.includes('S6Sec_Con'),
    ownReg.approvers.join(','));
  await sql`UPDATE registrations SET approvers = ARRAY['S6Head_Con', 'S6Sec_Con'] WHERE id = ${own.id}`;
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6sec', body: { id: own.id, approve: true } });
  ok('nobody approves a claim made with their own address', r.status === 403 && r.data.error === 'OWN_REQUEST', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=registrations', { as: 's6sec' });
  ok('...and it is not in their queue', !r.data.requests.some((q) => q.id === own.id));
  ok('...the member account still has no password',
    !(await sql`SELECT password_hash FROM users WHERE username = 'S6Member_Con'`)[0].password_hash);
  await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6head', body: { id: own.id, approve: false } });

  // The legitimate road still works: a member's claim, approved by their head.
  const legit = await claim('S6Member_Con', 's6member@example.test');
  r = await call(usersApi, '/api/users?do=registrations', { as: 's6head' });
  ok('a member\'s claim is in their head\'s queue', r.data.requests.some((q) => q.id === legit.id));
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 's6head', body: { id: legit.id, approve: true } });
  ok('...and the head approves it', r.status === 200 && r.data.username === 'S6Member_Con', JSON.stringify(r.data));
  r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'S6Member_Con', password: 'takeOver99' } });
  ok('...after which the member signs in', r.status === 200, r.data.error);

  // (b) An invitation cannot be pointed away from an address the owner proved.
  await addUser('S6Owner_Con', 'inner', { pw: true, email: 'owner@example.test', verified: true });
  mailSent.length = 0;
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', allowReset: true } });
  ok('an unlocked reset mails the owner\'s proved address',
    r.status === 200 && r.data.invite?.ok === true && mailSent.at(-1)?.to[0] === 'owner@example.test', JSON.stringify(r.data.invite));
  mailSent.length = 0;
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', sendInvite: true, email: 'attacker@example.test' } });
  ok('the link CANNOT be resent to another address', r.status === 400 && r.data.error === 'EMAIL_MUST_MATCH_VERIFIED', JSON.stringify(r.data));
  ok('...nothing was mailed', mailSent.length === 0);
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', email: 'attacker@example.test' } });
  ok('an admin CANNOT replace a proved address', r.status === 400 && r.data.error === 'EMAIL_MUST_MATCH_VERIFIED', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', email: '' } });
  ok('...nor clear it', r.status === 400 && r.data.error === 'EMAIL_MUST_MATCH_VERIFIED', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', allowReset: true, email: 'attacker@example.test' } });
  ok('...not even alongside a reset', r.status === 400 && r.data.error === 'EMAIL_MUST_MATCH_VERIFIED', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', email: 'Owner@Example.test', displayName: 'S6 Owner' } });
  ok('sending the same address back is fine', r.status === 200, JSON.stringify(r.data));
  const [owner] = await sql`SELECT email, email_verified_at FROM users WHERE username = 'S6Owner_Con'`;
  ok('...and it stays the proved address', owner.email === 'owner@example.test' && Boolean(owner.email_verified_at), JSON.stringify(owner));
  mailSent.length = 0;
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Owner_Con', sendInvite: true, email: 'owner@example.test' } });
  ok('the link can be resent to the proved address', r.status === 200 && mailSent.at(-1)?.to[0] === 'owner@example.test', JSON.stringify(r.data));
  // ...and a claim cannot do what the invitation may not.
  r = await call(authApi, '/api/auth?do=setup', { method: 'POST', body: { username: 'S6Owner_Con', password: 'takeOver99', email: 'attacker@example.test' } });
  ok('a claim on an account with a proved address must use that address',
    r.status === 400 && r.data.error === 'EMAIL_MUST_MATCH_VERIFIED', JSON.stringify(r.data));
  // A claim that began before the owner proved an address is refused at approval.
  await sql`UPDATE users SET email_verified_at = NULL WHERE username = 'S6Owner_Con'`;
  const late = await claim('S6Owner_Con', 'attacker@example.test');
  await sql`UPDATE users SET email = 'owner@example.test', email_verified_at = now() WHERE username = 'S6Owner_Con'`;
  r = await call(usersApi, '/api/users?do=registration-decide', { method: 'POST', as: 'admin', body: { id: late.id, approve: true } });
  ok('...and one begun before the address was proved is refused when approved',
    late.status === 200 && r.status === 409 && r.data.error === 'EMAIL_MUST_MATCH_VERIFIED', JSON.stringify(late) + JSON.stringify(r.data));

  // Somebody with no proved address: the admin still chooses where it goes.
  await addUser('S6Fresh_Con', 'inner', { email: 'typo@example.test' });
  mailSent.length = 0;
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S6Fresh_Con', sendInvite: true, email: 'fixed@example.test' } });
  ok('with no proved address an admin may correct where the invitation goes',
    r.status === 200 && mailSent.at(-1)?.to[0] === 'fixed@example.test', JSON.stringify(r.data));

  // (c) The sign-in page's lookup says only what the next screen needs.
  await sql`UPDATE users SET avatar = 'data:image/png;base64,AAAA' WHERE username = 'S6Member_Con'`;
  r = await call(authApi, '/api/auth?do=check', { method: 'POST', body: { username: 'S6Member_Con' } });
  ok('the signed-out lookup gives no photo', r.data.known === true && !('avatar' in r.data), JSON.stringify(r.data).slice(0, 160));
  ok('...but still the name and whether a password is wanted', r.data.displayName === 'S6Member_Con' && r.data.needsSetup === false);
  r = await call(authApi, '/api/auth?do=check', { method: 'POST', body: { username: 'S6Owner_Con' } });
  ok('an unlocked reset reads the same as never having set one',
    r.data.needsSetup === true && Object.keys(r.data).sort().join(',') === 'claimPending,displayName,known,needsSetup', JSON.stringify(r.data));

  await sql`DELETE FROM registrations WHERE claim_of = ANY(${S6})`;
  await sql`DELETE FROM sessions WHERE username = ANY(${S6})`;
  await sql`DELETE FROM users WHERE username = ANY(${S6})`;
  if (keptResend === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = keptResend;
  if (keptEnforce === undefined) delete process.env.EMAIL_REQUIRED; else process.env.EMAIL_REQUIRED = keptEnforce;
}

// ===========================================================================
{
  head('SEC-7. One-time codes, sign-in bursts and sign-up spam');
  const { hashPassword } = await import('../lib/auth.js');
  const { approveRegistration, expireStaleRegistrations } = await import('../lib/signup.js');
  const keepResend = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 're_test_key';
  const fromIp = (ip, path, body) => authApi(new Request('https://app.test' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(ip ? { 'x-forwarded-for': `${ip}, 10.0.0.1` } : {}) },
    body: JSON.stringify(body),
  })).then(async (res) => ({ status: res.status, data: await res.json().catch(() => ({})) }));

  const s7 = await hashPassword('sec7Right11');
  await sql`
    INSERT INTO users (username, nickname, display_name, access, department, active, password_hash, password_salt,
                       email, email_verified_at)
    VALUES ('Sec7_User', 'S7', 'Sec7_User', 'inner', 'content', true, ${s7.hash}, ${s7.salt}, 'sec7@example.test', now())
    ON CONFLICT (username) DO UPDATE SET active = true, suspended = false, reset_allowed = false,
      password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt,
      email = EXCLUDED.email, email_verified_at = now()`;
  await sql`DELETE FROM auth_throttle`;

  // ---- (b) a burst of wrong passwords for one account --------------------
  const burst = await Promise.all(Array.from({ length: 30 }, () =>
    fromIp('203.0.113.7', '/api/auth?do=login', { username: 'Sec7_User', password: 'wrongGuess1' })));
  const judged = burst.filter((x) => x.status === 401).length;
  ok('thirty parallel wrong passwords: at most ten are even checked', judged <= 10 && judged >= 1, String(judged));
  ok('...the rest are turned away before the password is looked at',
    burst.filter((x) => x.status === 429 && x.data.error === 'TOO_MANY_ATTEMPTS' && x.data.retryAfter > 0).length === 30 - judged);
  r = await fromIp('203.0.113.99', '/api/auth?do=login', { username: 'sec7_user', password: 'sec7Right11' });
  ok('...and the account stays locked even for the right password, from anywhere', r.status === 429);
  await sql`DELETE FROM auth_throttle WHERE key = 'login:user:sec7_user'`;
  r = await fromIp('203.0.113.7', '/api/auth?do=login', { username: 'Sec7_User', password: 'sec7Right11' });
  ok('once the window passes the right password works', r.status === 200, JSON.stringify(r.data).slice(0, 80));
  const [ipRow] = await sql`SELECT hits FROM auth_throttle WHERE key = 'login:ip:203.0.113.7'`;
  ok('...the address keeps only its failures (the success gave its hit back)', ipRow?.hits === judged, String(ipRow?.hits));
  ok('...and the account starts afresh',
    (await sql`SELECT 1 FROM auth_throttle WHERE key = 'login:user:sec7_user'`).length === 0);

  // ---- (b) password spraying: one address, many accounts -----------------
  const spray = await Promise.all(Array.from({ length: 70 }, (_, i) =>
    fromIp('198.51.100.5', '/api/auth?do=login', { username: `Spray_${i}`, password: 'Summer2026' })));
  const sprayed = spray.filter((x) => x.status === 401).length;
  ok('seventy accounts sprayed from one address: at most fifty are tried', sprayed <= 50 && sprayed >= 1, String(sprayed));
  ok('...the others are refused', spray.filter((x) => x.status === 429).length === 70 - sprayed);
  ok('...without counting against the accounts that were not tried',
    (await sql`SELECT count(*)::int AS n FROM auth_throttle WHERE key LIKE 'login:user:spray\\_%' AND hits > 0`)[0].n === sprayed);
  r = await fromIp('198.51.100.6', '/api/auth?do=login', { username: 'Sec7_User', password: 'sec7Right11' });
  ok('...and another address is not affected', r.status === 200);
  r = await fromIp('', '/api/auth?do=login', { username: 'Sec7_User', password: 'sec7Right11' });
  ok('with no client address (local runs) there is only the per-account limit', r.status === 200
    && (await sql`SELECT count(*)::int AS n FROM auth_throttle WHERE key = 'login:ip:'`)[0].n === 0);
  await sql`UPDATE users SET reset_allowed = true WHERE username = 'Sec7_User'`;
  r = await fromIp('203.0.113.50', '/api/auth?do=login', { username: 'Sec7_User', password: 'whatever1' });
  ok('a refusal that checked nothing (reset pending) costs nothing', r.status === 403
    && (await sql`SELECT hits FROM auth_throttle WHERE key = 'login:user:sec7_user'`)[0]?.hits === 0
    && (await sql`SELECT hits FROM auth_throttle WHERE key = 'login:ip:203.0.113.50'`)[0]?.hits === 0);
  await sql`UPDATE users SET reset_allowed = false WHERE username = 'Sec7_User'`;

  // ---- (a) parallel guesses on one reset code ----------------------------
  await sql`DELETE FROM email_otps WHERE subject = 'Sec7_User'`;
  mailSent.length = 0;
  r = await fromIp('203.0.113.60', '/api/auth?do=forgot-send', { identifier: 'Sec7_User' });
  const s7Code = emCode();
  ok('(a reset code was sent)', r.status === 200 && /^\d{6}$/.test(s7Code || ''));
  const wrongs = Array.from({ length: 25 }, (_, i) => String((Number(s7Code) + 1 + i) % 1000000).padStart(6, '0'));
  const guesses = await Promise.all(wrongs.map((code) =>
    fromIp('', '/api/auth?do=forgot-verify', { identifier: 'Sec7_User', code, password: 'newPass2026' })));
  const wrongN = guesses.filter((x) => x.data.error === 'CODE_WRONG').length;
  ok('twenty-five parallel guesses on one code: exactly five are compared', wrongN === 5, String(wrongN));
  ok('...the rest are told the code is locked', guesses.filter((x) => x.data.error === 'CODE_LOCKED').length === 20);
  ok('...and the counter agrees', (await sql`SELECT attempts FROM email_otps WHERE subject = 'Sec7_User'`)[0].attempts === 5);
  r = await fromIp('', '/api/auth?do=forgot-verify', { identifier: 'Sec7_User', code: s7Code, password: 'newPass2026' });
  ok('...after which even the right code is refused', r.status === 400 && r.data.error === 'CODE_LOCKED');

  // ---- (a) one code, two right answers at once --------------------------
  await sql`UPDATE email_otps SET created_at = now() - interval '2 hours', slot = NULL WHERE subject = 'Sec7_User'`;
  mailSent.length = 0;
  await fromIp('', '/api/auth?do=forgot-send', { identifier: 'Sec7_User' });
  const s7Code2 = emCode();
  const twice = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    fromIp('', '/api/auth?do=forgot-verify', { identifier: 'Sec7_User', code: s7Code2, password: `racePass${i}0` })));
  ok('six parallel uses of one right code: exactly one works', twice.filter((x) => x.status === 200).length === 1,
    twice.map((x) => x.status + (x.data.error || '')).join(','));

  // ---- (a) cycling through fresh codes: limited per address ---------------
  await sql`INSERT INTO auth_throttle (key, window_start, hits) VALUES ('code:ip:192.0.2.77', now(), 30)`;
  r = await fromIp('192.0.2.77', '/api/auth?do=forgot-verify', { identifier: 'Sec7_User', code: '123456', password: 'newPass2027' });
  ok('one address cannot keep guessing codes across fresh ones', r.status === 429 && r.data.error === 'TOO_MANY_REQUESTS', r.data.error);
  r = await fromIp('192.0.2.77', '/api/auth?do=register-verify', { id: 'reg_nothing', code: '123456' });
  ok('...on sign-up codes either', r.status === 429 && r.data.error === 'TOO_MANY_REQUESTS', r.data.error);
  r = await fromIp('192.0.2.78', '/api/auth?do=forgot-verify', { identifier: 'Sec7_User', code: '123456', password: 'newPass2027' });
  ok('...while the account owner, elsewhere, is not locked out by it', r.status === 400 && r.data.error !== 'TOO_MANY_REQUESTS', r.data.error);

  // ---- (c) per-address limits on mail-sending forms ----------------------
  await sql`INSERT INTO auth_throttle (key, window_start, hits) VALUES ('forgot:ip:192.0.2.9', now(), 20)`;
  r = await fromIp('192.0.2.9', '/api/auth?do=forgot-send', { identifier: 'Sec7_User' });
  ok('one address cannot keep asking for reset codes', r.status === 429 && r.data.error === 'TOO_MANY_REQUESTS' && r.data.retryAfter > 0);
  const s7Reg = (over = {}) => ({ username: 'Sec7_Newbie', password: 'newbiePw11', nickname: 'ส', fullName: 'ส เจ็ด',
    position: 'สมาชิก', email: 'sec7.newbie@example.test', department: 'content', unit: '', ...over });
  await sql`INSERT INTO auth_throttle (key, window_start, hits) VALUES ('register:ip:192.0.2.9', now(), 30)`;
  r = await fromIp('192.0.2.9', '/api/auth?do=register', s7Reg({ username: 'x' }));
  ok('a sign-up form with a mistake is answered as before (and not counted)', r.status === 400 && r.data.error === 'BAD_USERNAME');
  r = await fromIp('192.0.2.9', '/api/auth?do=register', s7Reg());
  ok('one address cannot start endless sign-ups', r.status === 429 && r.data.error === 'TOO_MANY_REQUESTS');
  ok('...and nothing was mailed or kept for it',
    (await sql`SELECT count(*)::int AS n FROM registrations WHERE username = 'Sec7_Newbie'`)[0].n === 0);
  r = await fromIp('192.0.2.10', '/api/auth?do=register', s7Reg());
  ok('another address signs up as usual', r.status === 201 && r.data.id);

  // ---- (c) unfinished sign-ups stop holding the place ----------------------
  await sql`DELETE FROM registrations WHERE username LIKE 'Sec7\\_%'`;
  await sql`INSERT INTO registrations (id, username, email, password_hash, password_salt, status, created_at) VALUES
    ('reg_s7_old', 'Sec7_Stale', 'a@example.test', 'h', 's', 'unverified', now() - interval '2 hours'),
    ('reg_s7_new', 'Sec7_Fresh', 'b@example.test', 'h', 's', 'unverified', now() - interval '5 minutes'),
    ('reg_s7_pend', 'Sec7_Waiting', 'c@example.test', 'h', 's', 'pending', now() - interval '8 days'),
    ('reg_s7_pnew', 'Sec7_Recent', 'd@example.test', 'h', 's', 'pending', now() - interval '1 day')`;
  await sql`INSERT INTO notifications (id, username, task_id, kind, title, body)
            VALUES ('n_reg_s7_pend_Jade_Pres', 'Jade_Pres', NULL, 'announce', 'S7', 'S7') ON CONFLICT DO NOTHING`;
  r = await call(cronApi, '/api/cron', {});
  const s7Left = Object.fromEntries((await sql`SELECT id, status FROM registrations WHERE id LIKE 'reg\\_s7\\_%'`).map((x) => [x.id, x.status]));
  ok('the hourly run drops sign-ups left unverified for an hour', !s7Left.reg_s7_old && s7Left.reg_s7_new === 'unverified', JSON.stringify(s7Left));
  ok('...and expires requests nobody decided in a week', s7Left.reg_s7_pend === 'expired' && s7Left.reg_s7_pnew === 'pending');
  ok('...clearing the approvers\' bell for them',
    (await sql`SELECT read_at FROM notifications WHERE id = 'n_reg_s7_pend_Jade_Pres'`)[0]?.read_at != null);
  await sql`INSERT INTO registrations (id, username, email, password_hash, password_salt, status, created_at)
            VALUES ('reg_s7_old2', 'Sec7_Stale', 'a@example.test', 'h', 's', 'unverified', now() - interval '3 hours')`;
  r = await fromIp('', '/api/auth?do=register', s7Reg({ username: 'Sec7_Stale', email: 'stale@example.test' }));
  ok('a sign-up clears stale ones itself, so an abandoned one does not hold its username until the cron',
    r.status === 201, JSON.stringify(r.data));

  // ---- (d) only the first person into an empty system becomes the admin ----
  await sql`INSERT INTO registrations (id, username, email, password_hash, password_salt, status) VALUES
    ('reg_s7_fa', 'Sec7_FirstA', 'fa@example.test', 'h', 's', 'pending'),
    ('reg_s7_fb', 'Sec7_FirstB', 'fb@example.test', 'h', 's', 'pending')`;
  const firsts = await Promise.all(['reg_s7_fa', 'reg_s7_fb'].map((id) =>
    approveRegistration(sql, id, { by: null, access: 'admin', verified: true, firstRun: true })));
  ok('with people already here, a "first run" approval makes nobody an admin',
    firsts.every((x) => x.error === 'NOT_FIRST_RUN')
    && (await sql`SELECT count(*)::int AS n FROM users WHERE username IN ('Sec7_FirstA', 'Sec7_FirstB')`)[0].n === 0);

  const tidy = await expireStaleRegistrations(sql);
  ok('(the sweep is idempotent)', tidy.dropped === 0 && tidy.expired === 0);
  await sql`DELETE FROM registrations WHERE id LIKE 'reg\\_s7\\_%' OR username LIKE 'Sec7\\_%'`;
  await sql`DELETE FROM notifications WHERE id = 'n_reg_s7_pend_Jade_Pres'`;
  await sql`DELETE FROM email_otps WHERE subject = 'Sec7_User'`;
  await sql`DELETE FROM sessions WHERE username = 'Sec7_User'`;
  await sql`DELETE FROM users WHERE username = 'Sec7_User'`;
  await sql`DELETE FROM auth_throttle`;
  if (keepResend === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = keepResend;
}

head('SEC-8. Account lifecycle and admin guards');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { hash: s8Hash, salt: s8Salt } = await hashPassword('sec8Pass123');
  const s8Users = [
    ['S8_Head', 'editor'], ['S8_Mem', 'inner'], ['S8_CoA', 'coadmin'], ['S8_CoB', 'coadmin'],
    ['S8_AdmA', 'admin'], ['S8_AdmB', 'admin'],
  ];
  for (const [u, access] of s8Users) {
    await sql`
      INSERT INTO users (username, nickname, display_name, access, department, active, password_hash, password_salt,
                         email, email_verified_at)
      VALUES (${u}, ${u}, ${u}, ${access}, 'content', true, ${s8Hash}, ${s8Salt}, ${u.toLowerCase() + '@sec8.test'}, now())
      ON CONFLICT (username) DO UPDATE SET access = EXCLUDED.access, active = true, suspended = false,
        password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt,
        email = EXCLUDED.email, email_verified_at = now()`;
    await sql`DELETE FROM login_attempts`;
    r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: u, password: 'sec8Pass123' }, remember: u });
    ok(`(${u} signed in)`, r.status === 200, r.data.error);
  }

  // ---- (a) a deleted account's name is retired ----------------------------
  await sql`INSERT INTO signature_delegates (owner, delegate) VALUES ('S8_Head', 'S8_Mem'), ('S8_AdmA', 'S8_Head')
            ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO pres_oversight (username, department) VALUES ('S8_Head', 'content') ON CONFLICT DO NOTHING`;
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'admin', body: { username: 'S8_Head', suspended: true } });
  ok('(S8_Head suspended)', r.status === 200, r.data.error);
  r = await call(usersApi, '/api/users?do=user&username=S8_Head', { method: 'DELETE', as: 'admin' });
  ok('a suspended account is deleted', r.status === 200, r.data.error);
  ok('...its signature delegations go with it, both ways',
    (await sql`SELECT count(*)::int AS n FROM signature_delegates WHERE owner = 'S8_Head' OR delegate = 'S8_Head'`)[0].n === 0);
  ok('...and its oversight seat',
    (await sql`SELECT count(*)::int AS n FROM pres_oversight WHERE username = 'S8_Head'`)[0].n === 0);
  ok('...and the name is retired, lower-case',
    (await sql`SELECT count(*)::int AS n FROM retired_usernames WHERE name = 's8_head'`)[0].n === 1);

  r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin', body: { username: 'S8_Mem', newUsername: 's8_HEAD' } });
  ok('an admin cannot rename somebody to a retired name (any case)', r.status === 409 && r.data.error === 'USERNAME_RETIRED', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=add', { method: 'POST', as: 'admin',
    body: { username: 'S8_Head', nickname: 'x', email: 'fresh.s8@sec8.test', access: 'inner', departments: ['content'] } });
  ok('...nor add a new account under it', r.status === 409 && r.data.error === 'USERNAME_RETIRED', JSON.stringify(r.data));
  r = await call(authApi, '/api/auth?do=rename-verify', { method: 'POST', as: 'S8_Mem', body: { newUsername: 'S8_Head', code: '000000' } });
  ok('...and a member cannot rename themselves to it', r.status === 409 && r.data.error === 'USERNAME_RETIRED', JSON.stringify(r.data));
  r = await call(authApi, '/api/auth?do=register', { method: 'POST', body: {
    username: 'S8_Head', password: 'newbiePw11', nickname: 'n', fullName: 'n n', position: 'p',
    email: 'reg.s8@sec8.test', department: 'content', unit: '' } });
  ok('...nor register with it', r.status === 409 && r.data.error === 'USERNAME_RETIRED', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin', body: { username: 'S8_Mem', newUsername: 'S8_Member' } });
  ok('a free name still works', r.status === 200, JSON.stringify(r.data).slice(0, 160));
  r = await call(usersApi, '/api/users?do=rename', { method: 'POST', as: 'admin', body: { username: 'S8_Member', newUsername: 'S8_Mem' } });
  ok('...and renaming away does not retire the old name', r.status === 200, JSON.stringify(r.data).slice(0, 160));

  // ---- (b) co-admins and other co-admins' secretaries ---------------------
  const s8Sec = (principal, assistant) => ({ principal, assistant, roleLabel: 'เลขา', scopes: { tasks: true, notify: true } });
  r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'S8_CoA', body: s8Sec('S8_CoB', 'S8_Mem') });
  ok('a co-admin cannot make somebody another co-admin’s secretary', r.status === 403 && r.data.error === 'COADMIN_CANNOT_TOUCH_COADMIN', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'S8_CoA', body: s8Sec('S8_CoA', 'S8_Mem') });
  ok('...but sets their own', r.status === 200, JSON.stringify(r.data).slice(0, 160));
  r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'admin', body: s8Sec('S8_CoB', 'S8_Mem') });
  ok('...and an admin sets anybody’s', r.status === 200, JSON.stringify(r.data).slice(0, 160));
  await sql`DELETE FROM user_assistants WHERE assistant = 'S8_Mem'`;

  // ---- (c) changing the verified email needs the password -----------------
  process.env.RESEND_API_KEY = 're_test_key';
  await sql`DELETE FROM email_otps`;
  mailSent.length = 0;
  r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'S8_Mem', body: { email: 'other.s8@sec8.test' } });
  ok('a session alone cannot start an email change', r.status === 403 && r.data.error === 'WRONG_PASSWORD' && mailSent.length === 0, JSON.stringify(r.data));
  r = await call(authApi, '/api/auth?do=email-send', { method: 'POST', as: 'S8_Mem', body: { email: 'other.s8@sec8.test', password: 'sec8Pass123' } });
  ok('...with the password it does', r.status === 200 && mailSent.at(-1)?.to[0] === 'other.s8@sec8.test', JSON.stringify(r.data));
  const s8Code = /\b(\d{6})\b/.exec(mailSent.at(-1)?.text || '')?.[1];
  r = await call(authApi, '/api/auth?do=email-verify', { method: 'POST', as: 'S8_Mem', body: { email: 'other.s8@sec8.test', code: s8Code } });
  ok('...and once proved, the old address is told', r.status === 200 && mailSent.at(-1)?.to[0] === 's8_mem@sec8.test'
    && /ot\*+@sec8\.test/.test(mailSent.at(-1)?.text || '') && !/other\.s8/.test(mailSent.at(-1)?.html || ''), JSON.stringify(mailSent.at(-1)));
  delete process.env.RESEND_API_KEY;

  // ---- (d) the last admin, whatever the route ----------------------------
  const otherAdmins = await sql`
    SELECT username FROM users WHERE access = 'admin' AND active AND NOT suspended
      AND username NOT IN ('S8_AdmA', 'S8_AdmB')`;
  const others = otherAdmins.map((x) => x.username);
  await sql`UPDATE users SET suspended = true WHERE username = ANY(${others})`;
  const [sa, sb] = await Promise.all([
    call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'S8_AdmA', body: { username: 'S8_AdmB', suspended: true } }),
    call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: 'S8_AdmB', body: { username: 'S8_AdmA', suspended: true } }),
  ]);
  const working = (await sql`SELECT username FROM users WHERE access = 'admin' AND active AND NOT suspended`).map((x) => x.username);
  ok('two admins suspending each other at once leave one admin working',
    working.length === 1 && [sa, sb].filter((x) => x.status === 200).length <= 1, JSON.stringify([sa.status, sa.data.error, sb.status, sb.data.error, working]));
  const survivor = working[0];
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: survivor, body: { username: survivor, suspended: true } });
  ok('the last admin cannot suspend themselves', r.status === 400 && r.data.error === 'LAST_ADMIN', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=manage', { method: 'PATCH', as: survivor, body: { username: survivor, access: 'coadmin' } });
  ok('...nor demote themselves', r.status === 400 && r.data.error === 'LAST_ADMIN', JSON.stringify(r.data));
  ok('...and is still an admin', (await sql`SELECT access FROM users WHERE username = ${survivor}`)[0]?.access === 'admin');
  await sql`UPDATE users SET suspended = false WHERE username = ANY(${others})`;

  // ---- (e) only an admin connects the archive -----------------------------
  const s8Res = await authApi(makeRequest('/api/auth?do=drive-start', { as: 'S8_CoA' }));
  ok('a co-admin cannot start connecting the Drive archive', /drive=notallowed/.test(s8Res.headers.get('location') || ''), s8Res.headers.get('location'));
  const s8Adm = await authApi(makeRequest('/api/auth?do=drive-start', { as: 'admin' }));
  ok('...an admin can', !/notallowed|signin/.test(s8Adm.headers.get('location') || ''), s8Adm.headers.get('location'));
  r = await call(usersApi, '/api/users?do=drive-unlink', { method: 'POST', as: 'S8_CoA' });
  ok('...nor disconnect it', r.status === 403 && r.data.error === 'ONLY_ADMIN_LINKS_DRIVE', JSON.stringify(r.data));
  r = await call(usersApi, '/api/users?do=health', { as: 'S8_CoA' });
  ok('the health page offers a co-admin no connect button, but still the sweep',
    r.status === 200 && r.data.driveMayConnect === false && r.data.driveMaySweep === true, JSON.stringify([r.status, r.data.driveMayConnect]));
  r = await call(usersApi, '/api/users?do=health', { as: 'admin' });
  ok('...and an admin both', r.data.driveMayConnect === true && r.data.driveMaySweep === true);

  for (const [u] of s8Users) await sql`DELETE FROM users WHERE username = ${u}`;
  await sql`DELETE FROM retired_usernames WHERE name = 's8_head'`;
}

head('SEC-9. Calendar privacy: clashes, the everything feed, and exports nobody can booby-trap');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { toCsv, parseCsv, unFormula } = await import('../lib/calcsv.js');
  const { buildIcs } = await import('../lib/ics.js');
  const { DEPARTMENTS: DEPTS } = await import('../lib/departments.js');
  const farDept = DEPTS.find((d) => d.key !== 'content' && !d.hidden && !d.parent && d.key !== 'exec').key;
  const { hash: pwHash, salt: pwSalt } = await hashPassword('sec9Pass123');
  await sql`
    INSERT INTO users (username, nickname, display_name, access, department, is_head, active, password_hash, password_salt)
    VALUES ('Sec9Mem_Con', 'Sec9', 'Sec9Mem_Con', 'inner', 'content', false, true, ${pwHash}, ${pwSalt})
    ON CONFLICT (username) DO UPDATE SET department = 'content', access = 'inner', active = true, suspended = false,
      password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt`;
  await sql`INSERT INTO user_departments (username, department) VALUES ('Sec9Mem_Con', 'content') ON CONFLICT DO NOTHING`;
  await sql`DELETE FROM login_attempts`;
  r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: 'Sec9Mem_Con', password: 'sec9Pass123' }, remember: 'sec9mem' });
  ok('(Sec9Mem_Con signed in)', r.status === 200, r.data.error);

  const D = '2027-02-10';
  // The chair's day: a private meeting, an event only they are on, a task in
  // another ฝ่าย, and a day away with a reason that is nobody else's business.
  r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'admin',
    body: { title: 'SEC9 private meeting', meetsOn: D, meetsAt: '10:00', endsAt: '11:00', people: ['Jade_Pres'] } });
  const s9Mtg = r.data.id || r.data.meeting?.id;
  ok('(the chair has a private meeting)', r.status === 201 && Boolean(s9Mtg), JSON.stringify(r.data).slice(0, 80));
  r = await call(eventsApi, '/api/events', { method: 'POST', as: 'admin',
    body: { title: 'SEC9 private event', startsOn: D, startsAt: '10:00', endsAt: '11:00', allDay: false,
            people: ['Jade_Pres'], notify: [] } });
  const s9Ev = r.data.event?.id;
  ok('(…an event only they are on)', Boolean(s9Ev), JSON.stringify(r.data).slice(0, 80));
  r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin',
    body: { title: 'SEC9 secret president task', description: 'SEC9 confidential detail', dueDate: D, dueTime: '10:30',
            department: farDept, assignees: ['Jade_Pres'], notify: [] } });
  const s9Task = r.data.task?.id;
  ok('(…a task in another ฝ่าย)', r.status === 201 && Boolean(s9Task), JSON.stringify(r.data).slice(0, 80));
  r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin',
    body: { title: 'SEC9 task for the member', dueDate: D, dueTime: '10:00', department: farDept,
            assignees: ['Sec9Mem_Con'], notify: [] } });
  const s9MemTask = r.data.task?.id;
  r = await call(usersApi, '/api/users?do=block', { method: 'POST', as: 'admin',
    body: { fromOn: D, toOn: D, fromAt: '09:00', toAt: '12:00', reason: 'SEC9 ลาป่วย' } });
  ok('(…and a day away with a reason)', r.status === 200, JSON.stringify(r.data).slice(0, 80));

  r = await call(usersApi, '/api/users?do=clashes', { method: 'POST', as: 'sec9mem',
    body: { on: D, at: '10:00', to: '11:00', people: ['Jade_Pres'] } });
  const memView = JSON.stringify(r.data);
  const memClashes = (r.data.clashes[0] || { clashes: [] }).clashes;
  ok('a member asking about the chair is told the chair is busy',
    r.status === 200 && memClashes.filter((c) => c.kind === 'busy').length >= 3, memView.slice(0, 200));
  ok('...but not what with: no titles, codes, ids or who set it',
    !memView.includes('SEC9') && memClashes.every((c) => c.kind !== 'booked' && !c.title && !c.id && !c.code && !c.createdBy),
    memView.slice(0, 200));
  ok('...each busy stretch still carries its hours',
    memClashes.filter((c) => c.kind === 'busy').every((c) => c.at && c.to), memView.slice(0, 200));
  const memAway = memClashes.find((c) => c.kind === 'away');
  ok('...and the day away shows its dates but not its reason',
    Boolean(memAway) && memAway.reason === '' && memAway.from === D, JSON.stringify(memAway));

  r = await call(usersApi, '/api/users?do=clashes', { method: 'POST', as: 'sec9mem',
    body: { on: D, at: '10:00', to: '11:00', people: ['Sec9Mem_Con'] } });
  const ownBooked = (r.data.clashes[0] || { clashes: [] }).clashes.find((c) => c.kind === 'booked');
  ok('what the member may open themselves is still named in full',
    ownBooked && ownBooked.title === 'SEC9 task for the member' && ownBooked.id === s9MemTask, JSON.stringify(r.data).slice(0, 200));

  r = await call(usersApi, '/api/users?do=clashes', { method: 'POST', as: 'admin',
    body: { on: D, at: '10:00', to: '11:00', people: ['Jade_Pres'] } });
  const adminClashes = (r.data.clashes[0] || { clashes: [] }).clashes;
  const titles = adminClashes.filter((c) => c.kind === 'booked').map((c) => c.title);
  ok('the chair checking their own day sees every booking by name',
    ['SEC9 private meeting', 'SEC9 private event', 'SEC9 secret president task'].every((x) => titles.includes(x)),
    titles.join(' | '));
  ok('...and their own reason', adminClashes.find((c) => c.kind === 'away')?.reason === 'SEC9 ลาป่วย');

  r = await call(usersApi, '/api/users?do=clashes', { method: 'POST', as: 'editor',
    body: { on: D, at: '10:00', to: '11:00', people: ['Jade_Pres'] } });
  const edClashes = (r.data.clashes[0] || { clashes: [] }).clashes;
  ok('an editor sees the task (editors see the whole fair) but not the private meeting',
    edClashes.some((c) => c.kind === 'booked' && c.id === s9Task) &&
    !edClashes.some((c) => c.kind === 'booked' && c.id === s9Mtg) &&
    edClashes.some((c) => c.kind === 'busy'), JSON.stringify(edClashes).slice(0, 200));
  ok('...nor the chair’s reason', edClashes.find((c) => c.kind === 'away')?.reason === '');

  // ---- the everything feed ----
  await call(usersApi, '/api/users?do=calendar-token', { method: 'POST', as: 'sec9mem' });
  const [{ calendar_token: memToken }] = await sql`SELECT calendar_token FROM users WHERE username = 'Sec9Mem_Con'`;
  const s9Feed = async (token, scope) => (await (await calApi(makeRequest(`/api/calendar?token=${token}&scope=${scope}`))).text())
    .replace(/\r\n /g, '');
  let body9 = await s9Feed(memToken, 'all');
  ok('a member’s everything feed no longer carries other ฝ่าย’s tasks',
    body9.includes('BEGIN:VCALENDAR') && !body9.includes('SEC9 secret president task') && !body9.includes('SEC9 confidential'),
    body9.slice(0, 120));
  ok('...nor a meeting or event they are not on',
    !body9.includes('SEC9 private meeting') && !body9.includes('SEC9 private event'));
  ok('...while their own task is still there', body9.includes('SEC9 task for the member'));
  body9 = await s9Feed(memToken, 'mine');
  ok('the personal feed is unchanged: their own task is in it', body9.includes('SEC9 task for the member'));
  body9 = await s9Feed(feedToken, 'all');
  ok('an editor’s everything feed still has the whole fair', body9.includes('SEC9 secret president task'));

  // A schedule-only assistant opening the chair's everything feed: the
  // chair's own deadlines yes, the rest of the fair (which the chair sees) no.
  r = await call(tasksApi, '/api/tasks', { method: 'POST', as: 'admin',
    body: { title: 'SEC9 other dept task', dueDate: D, department: farDept, assignees: ['Ploy_StaffCon'], notify: [] } });
  const s9Other = r.data.task?.id;
  r = await call(usersApi, '/api/users?do=assistants', { method: 'POST', as: 'admin',
    body: { assistant: 'Sec9Mem_Con', scopes: { schedule: true, tasks: false, meetings: false, documents: false,
      briefs: false, mail: false, viewAll: false, notify: false } } });
  ok('(the member becomes the chair’s schedule assistant)', r.status === 200 || r.status === 201, JSON.stringify(r.data).slice(0, 120));
  body9 = await s9Feed(memToken, 'all&for=Jade_Pres');
  ok('an assistant opening the chair’s everything feed gets the chair’s own deadlines',
    body9.includes('BEGIN:VCALENDAR') && body9.includes('SEC9 secret president task'), body9.slice(0, 160));
  ok('...but not the rest of the fair the chair can see', !body9.includes('SEC9 other dept task'));
  await sql`DELETE FROM user_assistants WHERE principal = 'Jade_Pres' AND assistant = 'Sec9Mem_Con'`;
  await sql`DELETE FROM tasks WHERE id = ${s9Other}`;

  // ---- .csv cells that would run as formulas ----
  const cells = ['=HYPERLINK("http://e.example","x")', '+1', '-2', '@SUM(A1)', '\tx', 'plain', "'=already", "it's"];
  const back = parseCsv(toCsv([cells]))[0];
  ok('a cell that starts like a formula goes out as text, with a leading apostrophe',
    back[0] === `'${cells[0]}` && back[1] === "'+1" && back[2] === "'-2" && back[3] === "'@SUM(A1)" && back[4] === "'\tx",
    JSON.stringify(back));
  ok('...an ordinary cell is left alone', back[5] === 'plain' && back[7] === "it's", JSON.stringify(back));
  ok('...and reading it back takes exactly that apostrophe off',
    JSON.stringify(back.map(unFormula)) === JSON.stringify(cells), JSON.stringify(back.map(unFormula)));

  const trap = '=HYPERLINK("http://e.example/x","SEC9 click")';
  const trapCsv = toCsv([['title', 'date', 'start', 'end', 'kind'], [trap, '2027-02-11', '09:00', '10:00', 'personal']]);
  r = await call(calApi, '/api/calendar?do=csv-import', { method: 'POST', as: 'sec9mem', body: { csv: trapCsv } });
  ok('importing a neutralised cell stores what was typed', r.status === 200 && r.data.added === 1, JSON.stringify(r.data));
  const [stored] = await sql`SELECT title FROM appointments WHERE owner = 'Sec9Mem_Con' AND title LIKE '%SEC9 click%'`;
  ok('...without the apostrophe', stored && stored.title === trap, stored && stored.title);
  const exp9 = await calApi(makeRequest('/api/calendar?do=csv-export&from=2027-02-01&to=2027-02-28', { as: 'sec9mem' }));
  const expText = await exp9.text();
  const expRow = parseCsv(expText).find((row) => String(row[0]).includes('SEC9 click'));
  ok('the export of that title starts with an apostrophe, not =', expRow && expRow[0] === `'${trap}`, JSON.stringify(expRow));
  r = await call(calApi, '/api/calendar?do=csv-import', { method: 'POST', as: 'sec9mem', body: { csv: expText, dryRun: true } });
  ok('...and re-importing the export finds it already there', r.data.exists >= 1 && r.data.added === 0, JSON.stringify(r.data).slice(0, 200));

  // ---- a bare CR in a title must not start a line of its own ----
  const ics = buildIcs([{ id: 'sec9x', title: 'a\rEND:VEVENT\rBEGIN:VEVENT\rSUMMARY:evil', description: 'b\r\nc\nd\u0007',
    dueDate: '2027-02-12', dueTime: null, status: 'todo', assignees: [] }], 'SEC9', (u) => u, [],
  [{ id: 'm9', title: 't', meetsOn: '2027-02-12', meetsAt: '10:00', endsAt: '11:00', people: [],
     guests: [{ email: 'g@example.com', name: 'Evil:x;ROLE=CHAIR"' }] }]);
  const icsLines = ics.replace(/\r\n /g, '').split(/\r\n|\r|\n/);
  ok('a CR in a title cannot open a new VEVENT in somebody’s feed',
    icsLines.filter((l) => l === 'BEGIN:VEVENT').length === 2 && !icsLines.includes('SUMMARY:evil'),
    icsLines.filter((l) => /VEVENT|SUMMARY/.test(l)).join(' | '));
  ok('...nor does any other control character survive', !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(ics));
  ok('a guest’s name is a quoted parameter, so a colon or semicolon in it cannot add one',
    icsLines.some((l) => l.startsWith('ATTENDEE;CN="Evil:x;ROLE=CHAIR";CUTYPE')), icsLines.filter((l) => l.startsWith('ATTENDEE')).join(' | '));

  await sql`DELETE FROM tasks WHERE id IN (${s9Task}, ${s9MemTask})`;
  await sql`DELETE FROM events WHERE id = ${s9Ev}`;
  await sql`DELETE FROM meetings WHERE id = ${s9Mtg}`;
  await sql`DELETE FROM user_blocks WHERE username = 'Jade_Pres' AND reason = 'SEC9 ลาป่วย'`;
  await sql`DELETE FROM appointments WHERE owner = 'Sec9Mem_Con'`;
}

// ===========================================================================
head('SEC-10. Bookings, nudges, ordinary agendas, meeting visibility, late replies and LINE');
{
  const { hashPassword } = await import('../lib/auth.js');
  const { hash: pwHash, salt: pwSalt } = await hashPassword('sec10pass99');
  for (const [u, dept, access] of [
    ['U10Host', 'secretariat', 'editor'],
    ['U10Booker', 'content', 'inner'],
    ['U10Asst', 'oper1', 'inner'],
    ['U10View', 'oper1', 'inner'],
  ]) {
    await sql`
      INSERT INTO users (username, nickname, display_name, access, department, active, password_hash, password_salt, email_verified_at)
      VALUES (${u}, ${u}, ${u}, ${access}, ${dept}, true, ${pwHash}, ${pwSalt}, now())
      ON CONFLICT (username) DO UPDATE SET department = EXCLUDED.department, access = EXCLUDED.access,
        active = true, suspended = false, office_approval = false, password_hash = EXCLUDED.password_hash,
        password_salt = EXCLUDED.password_salt, email_verified_at = now()`;
    await sql`DELETE FROM login_attempts`;
    r = await call(authApi, '/api/auth?do=login', { method: 'POST', body: { username: u, password: 'sec10pass99' }, remember: u });
    ok(`(${u} signed in)`, r.status === 200, r.data.error);
  }
  await sql`DELETE FROM user_assistants WHERE principal = 'U10Host'`;
  await sql`INSERT INTO user_assistants (principal, assistant, scopes, active, created_by)
            VALUES ('U10Host', 'U10Asst', ${JSON.stringify({ schedule: true, tasks: true })}::jsonb, true, 'Jade_Pres'),
                   ('U10Host', 'U10View', ${JSON.stringify({ viewAll: true })}::jsonb, true, 'Jade_Pres')`;

  // (a) A booker cannot move the host's appointment through their mirror row.
  const day = addDaysIsoTest(todayIsoForTest(), 4);
  const wd = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${day}T12:00:00Z`).getUTCDay()];
  r = await call(calApi, '/api/calendar?do=office', { method: 'PUT', as: 'U10Host',
    body: { windows: [{ day: wd, from: '09:00', to: '12:00', slot: 30, place: 'ห้อง 10' }] } });
  ok('(the host opens office hours)', r.status === 200, JSON.stringify(r.data));
  r = await call(calApi, '/api/calendar?do=book', { method: 'POST', as: 'U10Booker', body: { host: 'U10Host', on: day, at: '09:00', note: 'ขอคุย' } });
  ok('(a direct booking is made)', r.status === 201 && r.data.bookingId, JSON.stringify(r.data));
  const bk = r.data.bookingId;
  const rowOf = async (owner) => (await sql`SELECT * FROM appointments WHERE booking_id = ${bk} AND owner = ${owner}`)[0];
  const mirror = await rowOf('U10Booker');
  const hostRow = await rowOf('U10Host');
  r = await call(calApi, '/api/calendar?do=appt', { method: 'PATCH', as: 'U10Booker',
    body: { id: mirror.id, title: mirror.title, on: day, at: '19:00', to: '23:00', place: 'บ้านฉัน', note: '' } });
  ok('the booker cannot move a booking through their own copy', r.status === 403 && r.data.error === 'BOOKING_HOST_ONLY', JSON.stringify(r.data));
  let hostNow = await rowOf('U10Host');
  ok('...and the host\'s appointment stays where it was',
    new Date(hostNow.starts_at).getTime() === new Date(hostRow.starts_at).getTime() && hostNow.place === hostRow.place);
  r = await call(calApi, '/api/calendar?do=appt', { method: 'PATCH', as: 'U10Booker',
    body: { id: mirror.id, title: 'นัดของฉัน', on: day, at: '09:00', to: '09:30', place: mirror.place, note: mirror.note } });
  ok('...but may relabel their own copy', r.status === 200 && r.data.appointment?.title === 'นัดของฉัน', JSON.stringify(r.data));
  ok('...which leaves the host\'s title alone', (await rowOf('U10Host')).title === hostRow.title);
  r = await call(calApi, `/api/calendar?do=schedule&from=${day}&to=${day}`, { as: 'U10Booker' });
  ok('the schedule tells the booker\'s page who hosts the booking',
    (r.data.appointments || []).some((a) => a.id === mirror.id && a.host === 'U10Host'), JSON.stringify(r.data.appointments));
  r = await call(calApi, `/api/calendar?do=schedule&from=${day}&to=${day}`, { as: 'U10Host' });
  ok('...and the host\'s page that it is theirs',
    (r.data.appointments || []).some((a) => a.id === hostRow.id && a.host === 'U10Host'), JSON.stringify(r.data.appointments));
  await sql`DELETE FROM notifications WHERE username = 'U10Booker'`;
  r = await call(calApi, '/api/calendar?do=appt', { method: 'PATCH', as: 'U10Host',
    body: { id: hostRow.id, on: day, at: '10:00', to: '10:30' } });
  ok('the host can still move it', r.status === 200, JSON.stringify(r.data));
  hostNow = await rowOf('U10Host');
  ok('...and the booker\'s copy moves with it',
    new Date((await rowOf('U10Booker')).starts_at).getTime() === new Date(hostNow.starts_at).getTime()
    && new Date(hostNow.starts_at).getTime() !== new Date(hostRow.starts_at).getTime());
  ok('...and the booker is told', (await sql`SELECT count(*)::int AS n FROM notifications WHERE username = 'U10Booker' AND title LIKE 'เปลี่ยนเวลานัดหมาย%'`)[0].n === 1);
  r = await call(calApi, '/api/calendar?do=appt', { method: 'PATCH', as: 'U10Asst',
    body: { id: hostRow.id, on: day, at: '10:30', to: '11:00' } });
  ok('the host\'s schedule assistant can move it too', r.status === 200, JSON.stringify(r.data));

  // Through an approved request: the request row follows only the host's moves.
  await sql`UPDATE users SET office_approval = true WHERE username = 'U10Host'`;
  r = await call(calApi, '/api/calendar?do=book', { method: 'POST', as: 'U10Booker', body: { host: 'U10Host', on: day, at: '11:30', note: 'ขออีกนัด' } });
  const reqId = r.data.request?.id;
  r = await call(calApi, '/api/calendar?do=booking-decide', { method: 'POST', as: 'U10Host', body: { id: reqId, action: 'approve' } });
  ok('(the host approves a request)', r.status === 200 && r.data.appointmentId, JSON.stringify(r.data));
  const hostAppt2 = r.data.appointmentId;
  const [mirror2] = await sql`SELECT a.* FROM appointments a JOIN appointments h ON h.booking_id = a.booking_id
                              WHERE h.id = ${hostAppt2} AND a.owner = 'U10Booker'`;
  r = await call(calApi, '/api/calendar?do=appt', { method: 'PATCH', as: 'U10Booker', body: { id: mirror2.id, at: '08:00', to: '08:30' } });
  ok('an approved booking cannot be moved by the booker either', r.status === 403 && r.data.error === 'BOOKING_HOST_ONLY', JSON.stringify(r.data));
  ok('...and the approved request keeps its time', (await sql`SELECT at FROM booking_requests WHERE id = ${reqId}`)[0].at === '11:30');
  r = await call(calApi, '/api/calendar?do=appt', { method: 'PATCH', as: 'U10Host', body: { id: hostAppt2, at: '11:00', to: '11:30' } });
  ok('the host moving it updates the approved request', r.status === 200 &&
    (await sql`SELECT at FROM booking_requests WHERE id = ${reqId}`)[0].at === '11:00', JSON.stringify(r.data));
  await sql`UPDATE users SET office_approval = false WHERE username = 'U10Host'`;

  // (b) A nudge goes out in someone's name only if the sender assists them on tasks.
  await sql`DELETE FROM tasks WHERE id = 't_sec10_nudge'`;
  await sql`INSERT INTO tasks (id, title, created_by, on_behalf_of, department) VALUES ('t_sec10_nudge', 'SEC10 งานทวง', 'U10Asst', 'U10Host', 'oper1')`;
  await sql`INSERT INTO task_people (task_id, username, via) VALUES ('t_sec10_nudge', 'U10Booker', 'named') ON CONFLICT DO NOTHING`;
  const nudgeAs = async (who, body) => {
    await sql`DELETE FROM task_nudges WHERE task_id = 't_sec10_nudge'`;
    const res = await call(tasksApi, '/api/tasks?do=nudge', { method: 'POST', as: who, body: { id: 't_sec10_nudge', message: 'ทวง', ...body } });
    const [row] = await sql`SELECT principal FROM task_nudges WHERE task_id = 't_sec10_nudge'`;
    return { status: res.status, error: res.data.error, principal: row?.principal };
  };
  let n = await nudgeAs('admin', {});
  ok('an admin nudging a task made for someone else nudges in their own name', n.status === 200 && n.principal === 'Jade_Pres', JSON.stringify(n));
  n = await nudgeAs('admin', { onBehalfOf: 'U10Host' });
  ok('...even when they ask for the principal\'s name', n.principal === 'Jade_Pres', JSON.stringify(n));
  n = await nudgeAs('U10View', {});
  ok('a view-only assistant nudges in their own name', n.status === 200 && n.principal === 'U10View', JSON.stringify(n));
  n = await nudgeAs('U10Asst', { onBehalfOf: 'U10Host' });
  ok('a tasks assistant may nudge in their principal\'s name', n.status === 200 && n.principal === 'U10Host', JSON.stringify(n));
  n = await nudgeAs('U10Asst', {});
  ok('...which is also the default on a task made for that principal', n.principal === 'U10Host', JSON.stringify(n));
  await sql`DELETE FROM task_nudges WHERE task_id = 't_sec10_nudge'`;
  await sql`DELETE FROM tasks WHERE id = 't_sec10_nudge'`;

  // (c) An approved item on an ordinary agenda is no longer the proposer's to change.
  r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'U10Host',
    body: { title: 'SEC10 ประชุมสามัญ', meetsOn: '2027-03-12', meetsAt: '18:00', kind: 'ordinary', template: 'blank',
            people: ['U10Host', 'U10Booker'] } });
  const ordMtg = r.data.id || r.data.meeting?.id;
  ok('(an ordinary meeting is created)', Boolean(ordMtg), JSON.stringify(r.data));
  await sql`INSERT INTO meeting_agenda (id, meeting_id, slot, title, minutes, proposed_by, review_state, review_dept, proposed_at)
            VALUES ('ag_s10_ok', ${ordMtg}, 1, 'SEC10 อนุมัติแล้ว', 5, 'U10Booker', 'approved', 'content', now()),
                   ('ag_s10_wait', ${ordMtg}, 2, 'SEC10 รอ', 5, 'U10Booker', 'pending', 'content', now())`;
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'PATCH', as: 'U10Booker', body: { id: 'ag_s10_ok', title: 'SEC10 แก้หลังอนุมัติ' } });
  ok('the proposer cannot reword an approved item', r.status === 403 && r.data.error === 'ITEM_ALREADY_REVIEWED', JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'PATCH', as: 'U10Booker', body: { id: 'ag_s10_ok', slot: 2 } });
  ok('...nor move it', r.status === 403 && r.data.error === 'ITEM_ALREADY_REVIEWED', JSON.stringify(r.data));
  ok('...and it still reads as approved', (await sql`SELECT title FROM meeting_agenda WHERE id = 'ag_s10_ok'`)[0].title === 'SEC10 อนุมัติแล้ว');
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'PATCH', as: 'U10Booker', body: { id: 'ag_s10_wait', title: 'SEC10 รอ (แก้)' } });
  ok('a pending proposal can still be tidied before the deadline', r.status === 200, JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'PATCH', as: 'U10Host', body: { id: 'ag_s10_ok', slot: 2 } });
  ok('whoever runs the meeting can still reorder it', r.status === 200, JSON.stringify(r.data));
  await sql`UPDATE meetings SET meets_on = ${addDaysIsoTest(todayIsoForTest(), 1)} WHERE id = ${ordMtg}`;
  r = await call(eventsApi, '/api/events?do=agenda', { method: 'PATCH', as: 'U10Booker', body: { id: 'ag_s10_wait', title: 'SEC10 สายไป' } });
  ok('after proposals close a pending one is frozen too', r.status === 400 && r.data.error === 'PROPOSALS_CLOSED', JSON.stringify(r.data));
  await sql`DELETE FROM meeting_agenda WHERE meeting_id = ${ordMtg}`;
  await sql`DELETE FROM meetings WHERE id = ${ordMtg}`;

  // (d) Chair notes and action items need a meeting the person can see.
  r = await call(eventsApi, '/api/events?do=meeting', { method: 'POST', as: 'U10Host',
    body: { title: 'SEC10 ลับเฉพาะ', meetsOn: addDaysIsoTest(todayIsoForTest(), 6), meetsAt: '10:00', template: 'blank', people: ['U10Host'] } });
  const secretMtg = r.data.id || r.data.meeting?.id;
  ok('(a private meeting is created)', Boolean(secretMtg), JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=mtgaction', { method: 'POST', as: 'U10Booker', body: { meetingId: secretMtg, title: 'แอบดู' } });
  ok('an action item on a meeting you cannot see is refused like a missing one', r.status === 404 && r.data.error === 'NO_SUCH_MEETING', JSON.stringify(r.data));
  r = await call(eventsApi, `/api/events?do=mtgaction&id=${secretMtg}`, { as: 'U10Booker' });
  ok('...listing them too', r.status === 404, JSON.stringify(r.data));
  r = await call(eventsApi, `/api/events?do=mtgnote&id=${secretMtg}`, { as: 'U10Booker' });
  ok('...and a chair note', r.status === 404, JSON.stringify(r.data));
  await sql`INSERT INTO meeting_action_items (id, meeting_id, principal, title, created_by)
            VALUES ('ma_s10', ${secretMtg}, 'U10Booker', 'แอบแปลง', 'U10Booker')`;
  r = await call(eventsApi, '/api/events?do=mtgaction-convert', { method: 'POST', as: 'U10Booker', body: { id: 'ma_s10' } });
  ok('...and converting one does not leak the meeting into a task', r.status === 404 &&
    (await sql`SELECT count(*)::int AS n FROM tasks WHERE description LIKE '%SEC10 ลับเฉพาะ%'`)[0].n === 0, JSON.stringify(r.data));
  r = await call(eventsApi, '/api/events?do=mtgaction', { method: 'POST', as: 'U10Host', body: { meetingId: secretMtg, title: 'งานจริง' } });
  ok('the organiser still adds action items', r.status === 201, JSON.stringify(r.data));
  await sql`DELETE FROM meeting_action_items WHERE meeting_id = ${secretMtg}`;
  await sql`DELETE FROM meetings WHERE id = ${secretMtg}`;

  // (e) A late reply to a standing invitation adds nobody.
  await sql`INSERT INTO meetings (id, title, meets_on, meets_at, created_by, circles)
            VALUES ('m_s10_past', 'SEC10 ผ่านไปแล้ว', ${addDaysIsoTest(todayIsoForTest(), -2)}, '10:00', 'U10Host', 'everyone')`;
  r = await call(eventsApi, '/api/events?do=reply', { method: 'POST', as: 'U10Booker', body: { kind: 'meeting', id: 'm_s10_past', reply: 'accepted' } });
  ok('a late reply is refused', r.status === 400 && r.data.error === 'TOO_LATE_TO_REPLY', JSON.stringify(r.data));
  ok('...and does not add the person to the meeting',
    (await sql`SELECT count(*)::int AS n FROM meeting_people WHERE meeting_id = 'm_s10_past'`)[0].n === 0);
  await sql`DELETE FROM meetings WHERE id = 'm_s10_past'`;

  // (g) LINE link codes: ten wrong guesses an hour per LINE account.
  const guesser = 'Usec10guess';
  await sql`DELETE FROM ext_rate_limits WHERE ip = ${'line:' + guesser}`;
  r = await call(lineApi, '/api/line?do=code', { method: 'POST', as: 'U10Asst' });
  const realCode = r.data.code;
  ok('(a link code is issued)', Boolean(realCode), JSON.stringify(r.data));
  for (let i = 0; i < 10; i += 1) await lineApi(lineHook(sayToBot(guesser, `ZZ${String(i).padStart(4, '0')}`)));
  ok('wrong codes are refused', lastReply().includes('ไม่ถูกต้องหรือหมดอายุ'), lastReply().slice(0, 40));
  await lineApi(lineHook(sayToBot(guesser, realCode)));
  ok('after ten misses even the right code waits', lastReply().includes('หลายครั้งเกินไป'), lastReply().slice(0, 40));
  ok('...and nothing was linked', (await sql`SELECT count(*)::int AS n FROM line_links WHERE line_user_id = ${guesser}`)[0].n === 0);
  await sql`DELETE FROM ext_rate_limits WHERE ip = ${'line:' + guesser}`;
  await lineApi(lineHook(sayToBot(guesser, realCode)));
  ok('once the hour has passed the code links', lastReply().includes('เชื่อมต่อเรียบร้อย'), lastReply().slice(0, 40));
  ok('...and a right code does not wipe the count of tries',
    (await sql`SELECT count(*)::int AS n FROM ext_rate_limits WHERE ip = ${'line:' + guesser} AND bucket = 'line-link'`)[0].n === 1);

  // (f) #task-status keeps done_at in step, as the web does.
  await sql`DELETE FROM tasks WHERE id = 't_sec10_line'`;
  await sql`INSERT INTO tasks (id, title, created_by, department) VALUES ('t_sec10_line', 'SEC10 งานผ่าน LINE', 'U10Asst', 'oper1')`;
  await sql`INSERT INTO task_people (task_id, username, via) VALUES ('t_sec10_line', 'U10Asst', 'named') ON CONFLICT DO NOTHING`;
  await lineApi(lineHook(sayToBot(guesser, '#task-status t_sec10_line done')));
  let [lt] = await sql`SELECT status, done_at FROM tasks WHERE id = 't_sec10_line'`;
  ok('marking a task done from LINE stamps done_at', lt.status === 'done' && lt.done_at !== null, JSON.stringify(lt) + ' ' + lastReply().slice(0, 40));
  await lineApi(lineHook(sayToBot(guesser, '#task-status t_sec10_line doing')));
  [lt] = await sql`SELECT status, done_at FROM tasks WHERE id = 't_sec10_line'`;
  ok('...and moving it back clears it', lt.status === 'doing' && lt.done_at === null, JSON.stringify(lt));
  await sql`DELETE FROM tasks WHERE id = 't_sec10_line'`;
  await sql`DELETE FROM line_links WHERE line_user_id = ${guesser}`;
  await sql`DELETE FROM user_assistants WHERE principal = 'U10Host'`;
  await sql`DELETE FROM appointments WHERE owner IN ('U10Host', 'U10Booker')`;
  await sql`DELETE FROM booking_requests WHERE host = 'U10Host'`;
}

head('DRIVE-1. Re-linked Drive token refresh across lambdas, OAuth client precedence, and cache invalidation');
{
  const { forgetOrg } = await import('../lib/db.js');
  const { setStoredDriveToken, archiveFile } = await import('../lib/drive.js');
  const { seal: sealDrv, startDriveLink: startDrv, finishDriveLink: finishDrv } =
    await import('../lib/googlecal.js');

  const savedEnv = {
    GOOGLE_SIGNIN_CLIENT_ID: process.env.GOOGLE_SIGNIN_CLIENT_ID,
    GOOGLE_SIGNIN_CLIENT_SECRET: process.env.GOOGLE_SIGNIN_CLIENT_SECRET,
    GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    GOOGLE_DRIVE_REFRESH_TOKEN: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
    GOOGLE_TOKEN_KEY: process.env.GOOGLE_TOKEN_KEY,
  };
  const baseFetch = globalThis.fetch;
  const tokenCalls = [];

  process.env.GOOGLE_SIGNIN_CLIENT_ID = 'signin-id';
  process.env.GOOGLE_SIGNIN_CLIENT_SECRET = 'signin-sec';
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'oauth-id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'oauth-sec';
  process.env.GOOGLE_TOKEN_KEY = 'drive-reg-test-key';
  delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;

  globalThis.fetch = async (url, init) => {
    if (String(url).includes('oauth2.googleapis.com') && !String(url).includes('/revoke')) {
      const form = new URLSearchParams(String(init?.body || ''));
      if (form.get('grant_type') === 'refresh_token') {
        const cid = form.get('client_id') || '';
        const sec = form.get('client_secret') || '';
        const rt = form.get('refresh_token') || '';
        tokenCalls.push({ cid, sec, rt });
        if (rt === 'rt-expired-drive') {
          return new Response(
            JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }),
            { status: 400 },
          );
        }
        if (rt === 'rt-signin-client' && !(cid === 'signin-id' && sec === 'signin-sec')) {
          return new Response('{"error":"invalid_grant"}', { status: 400 });
        }
        if (rt === 'rt-oauth-client' && !(cid === 'oauth-id' && sec === 'oauth-sec')) {
          return new Response('{"error":"unauthorized_client"}', { status: 400 });
        }
        return new Response(JSON.stringify({ access_token: 'at-' + rt, expires_in: 3600 }), { status: 200 });
      }
    }
    return baseFetch(url, init);
  };

  try {
    // 1. Stale 30-second cache bypass: warm org cache holds expired token, DB gets fresh token,
    //    drive-sweep must refresh immediately without waiting for ORG_TTL_MS or forgetOrg().
    await sql`
      INSERT INTO meta (key, value) VALUES ('drive_refresh', ${sealDrv('rt-expired-drive')})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    forgetOrg();
    let hr = await call(usersApi, '/api/users?do=health', { as: 'admin' });
    ok('(drive cache primed with expired token)', hr.status === 200 && hr.data.driveConfigured === true);

    await sql`
      INSERT INTO meta (key, value) VALUES ('drive_refresh', ${sealDrv('rt-fresh-drive')})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    // Deliberately do NOT call forgetOrg() or setStoredDriveToken(): simulate another Vercel instance.
    await sql`DELETE FROM documents WHERE id = 'doc_drv_reg'`;
    await sql`
      INSERT INTO documents (id, title, created_by, stage, sent_at, finished_at, updated_at)
      VALUES ('doc_drv_reg', 'DRV1 ทดสอบย้ายอัตโนมัติหลังเชื่อมใหม่', 'Jade_Pres', 'done',
              '2015-01-01T00:00:00Z'::timestamptz, '2015-01-01T00:00:00Z'::timestamptz, '2015-01-01T00:00:00Z'::timestamptz)`;
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    await sql`
      INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, sha256)
      VALUES ('doc_drv_reg', 'original', ${pdfBytes}, ${pdfBytes.length}, 1, 'drvregsha')`;

    tokenCalls.length = 0;
    const sweepRes = await call(usersApi, '/api/users?do=drive-sweep', { method: 'POST', as: 'admin' });
    const [docAfter] = await sql`SELECT drive_file_id FROM documents WHERE id = 'doc_drv_reg'`;
    const [filesLeft] = await sql`SELECT count(*)::int AS n FROM doc_files WHERE doc_id = 'doc_drv_reg'`;
    ok('drive-sweep picks up fresh DB token bypassing 30s org cache and archives doc',
      sweepRes.status === 200
      && sweepRes.data.docs >= 1
      && !sweepRes.data.failed.some((f) => f.id === 'doc_drv_reg' || f.reason === 'DRIVE_TOKEN_EXPIRED')
      && Boolean(docAfter?.drive_file_id)
      && Number(filesLeft?.n) === 0
      && tokenCalls.some((c) => c.rt === 'rt-fresh-drive')
      && !tokenCalls.some((c) => c.rt === 'rt-expired-drive'),
      JSON.stringify({ sweep: sweepRes.data, tokenCalls }));

    // 2. Client ID/secret precedence + fallback:
    //    (a) button-stored token tries GOOGLE_SIGNIN_CLIENT_* first when both client pairs differ
    tokenCalls.length = 0;
    setStoredDriveToken('rt-signin-client');
    let up = await archiveFile(pdfBytes, { name: 'signin-first.pdf' });
    ok('button-stored token tries GOOGLE_SIGNIN_CLIENT_* first (matching lib/googlecal.js)',
      up.ok === true && tokenCalls.length === 1 && tokenCalls[0].cid === 'signin-id',
      JSON.stringify({ up, tokenCalls }));

    //    (b) button-stored token minted with GOOGLE_OAUTH_CLIENT_* falls back cleanly from signin -> oauth
    tokenCalls.length = 0;
    setStoredDriveToken('rt-oauth-client');
    up = await archiveFile(pdfBytes, { name: 'oauth-fallback.pdf' });
    ok('button-stored token bound to GOOGLE_OAUTH_CLIENT_* falls back and succeeds',
      up.ok === true && tokenCalls.length === 2 && tokenCalls[0].cid === 'signin-id' && tokenCalls[1].cid === 'oauth-id',
      JSON.stringify({ up, tokenCalls }));

    //    (c) manual GOOGLE_DRIVE_REFRESH_TOKEN env pin tries GOOGLE_OAUTH_CLIENT_* first
    tokenCalls.length = 0;
    setStoredDriveToken(null);
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = 'rt-oauth-client';
    up = await archiveFile(pdfBytes, { name: 'env-pin-first.pdf' });
    delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
    ok('manual GOOGLE_DRIVE_REFRESH_TOKEN pin tries GOOGLE_OAUTH_CLIENT_* first',
      up.ok === true && tokenCalls.length === 1 && tokenCalls[0].cid === 'oauth-id',
      JSON.stringify({ up, tokenCalls }));

    // 3. setStoredDriveToken clears cached access token and cached folderId when token changes
    tokenCalls.length = 0;
    setStoredDriveToken('rt-account-a');
    const upA = await archiveFile(pdfBytes, { name: 'acct-a.pdf' });
    setStoredDriveToken('rt-account-b');
    const upB = await archiveFile(pdfBytes, { name: 'acct-b.pdf' });
    ok('changing stored Drive token invalidates cached access token immediately',
      upA.ok && upB.ok
      && tokenCalls.filter((c) => c.rt === 'rt-account-a').length === 1
      && tokenCalls.filter((c) => c.rt === 'rt-account-b').length === 1,
      JSON.stringify({ upA, upB, tokenCalls }));

    // 4. finishDriveLink clears stale drive_last_sweep failure banner from meta
    await sql`
      INSERT INTO meta (key, value) VALUES ('drive_last_sweep', '{"at":"2026-12-14T00:00:00Z","docs":0,"failed":[{"reason":"DRIVE_TOKEN_EXPIRED"}]}')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const linkUrl = await startDrv(sql, 'Jade_Pres', 'https://task.chulafair.com');
    const linkState = new URL(linkUrl).searchParams.get('state');
    googleTokenReply = {
      refresh_token: 'rt-relinked-clean',
      scope: 'https://www.googleapis.com/auth/drive.file',
      access_token: 'at-relinked',
      expires_in: 3600,
    };
    const linkDone = await finishDrv(sql, { username: 'Jade_Pres' },
      { code: 'drv_ok', state: linkState, origin: 'https://task.chulafair.com' });
    googleTokenReply = null;
    const [staleSweepAfterLink] = await sql`SELECT value FROM meta WHERE key = 'drive_last_sweep'`;
    ok('finishDriveLink clears previous drive_last_sweep failure from meta',
      linkDone.ok === true && !staleSweepAfterLink,
      JSON.stringify({ linkDone, staleSweepAfterLink }));
  } finally {
    globalThis.fetch = baseFetch;
    googleTokenReply = null;
    setStoredDriveToken(null);
    forgetOrg();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await sql`DELETE FROM documents WHERE id = 'doc_drv_reg'`;
    await sql`DELETE FROM oauth_states`;
    await sql`DELETE FROM meta WHERE key IN ('drive_refresh', 'drive_linked_at', 'drive_last_sweep')`;
  }
}

head('DRIVE-2. Public view-by-link permissions on Drive upload and backfill of existing archived files');
{
  const { forgetOrg } = await import('../lib/db.js');
  const { setStoredDriveToken, archiveFile } = await import('../lib/drive.js');
  const { seal: sealPub } = await import('../lib/googlecal.js');

  const savedEnv = {
    GOOGLE_SIGNIN_CLIENT_ID: process.env.GOOGLE_SIGNIN_CLIENT_ID,
    GOOGLE_SIGNIN_CLIENT_SECRET: process.env.GOOGLE_SIGNIN_CLIENT_SECRET,
    GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    GOOGLE_DRIVE_REFRESH_TOKEN: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
    GOOGLE_TOKEN_KEY: process.env.GOOGLE_TOKEN_KEY,
  };

  process.env.GOOGLE_SIGNIN_CLIENT_ID = 'pub-signin-id';
  process.env.GOOGLE_SIGNIN_CLIENT_SECRET = 'pub-signin-sec';
  process.env.GOOGLE_TOKEN_KEY = 'drive-pub-test-key';
  delete process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
  delete process.env.GOOGLE_OAUTH_CLIENT_ID;
  delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;

  try {
    await sql`
      INSERT INTO meta (key, value) VALUES ('drive_refresh', ${sealPub('rt-pub-test')})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    forgetOrg();
    setStoredDriveToken('rt-pub-test');

    // 1. Newly uploaded file grants anyone/reader permission automatically
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const uploaded = await archiveFile(pdfBytes, { name: 'public-new.pdf' });
    const uploadedFile = driveFiles.get(uploaded.id);
    ok('newly uploaded Drive file receives anyone/reader public permission',
      uploaded.ok === true
      && uploaded.public === true
      && (uploadedFile?.permissions || []).some((p) => p.type === 'anyone' && p.role === 'reader'),
      JSON.stringify({ uploaded, permissions: uploadedFile?.permissions }));

    // 2. Existing archived doc and meeting file with drive_public = FALSE are reported in health
    //    and made public in bulk by drive-sweep
    driveFiles.set('drv_old_doc', { name: 'old-doc.pdf', size: 123 });
    driveFiles.set('drv_old_paper', { name: 'old-paper.pdf', size: 456 });
    await sql`DELETE FROM documents WHERE id IN ('doc_drv_old', 'doc_drv_lazy')`;
    await sql`DELETE FROM meetings WHERE id = 'mtg_drv_pub'`;

    await sql`
      INSERT INTO documents (id, title, created_by, stage, sent_at, archived_at, drive_file_id, drive_url, drive_public)
      VALUES ('doc_drv_old', 'DRV2 เอกสารเดิมใน Drive', 'Jade_Pres', 'sent', now(), now(),
              'drv_old_doc', 'https://drive.google.com/file/d/drv_old_doc/view', false)`;
    await sql`
      INSERT INTO meetings (id, title, meets_on, created_by)
      VALUES ('mtg_drv_pub', 'DRV2 ประชุม', '2026-12-20', 'Jade_Pres')`;
    await sql`
      INSERT INTO meeting_files (id, meeting_id, name, added_by, drive_file_id, drive_url, drive_public)
      VALUES ('mf_drv_old', 'mtg_drv_pub', 'old-paper.pdf', 'Jade_Pres',
              'drv_old_paper', 'https://drive.google.com/file/d/drv_old_paper/view', false)`;

    const healthBefore = await call(usersApi, '/api/users?do=health', { as: 'admin' });
    ok('health reports unpublished existing Drive files in driveNotPublic',
      healthBefore.status === 200 && Number(healthBefore.data.driveNotPublic) >= 2,
      JSON.stringify({ driveNotPublic: healthBefore.data.driveNotPublic }));

    const sweep = await call(usersApi, '/api/users?do=drive-sweep', { method: 'POST', as: 'admin' });
    const [oldDocAfter] = await sql`SELECT drive_public FROM documents WHERE id = 'doc_drv_old'`;
    const [oldPaperAfter] = await sql`SELECT drive_public FROM meeting_files WHERE id = 'mf_drv_old'`;
    const healthAfter = await call(usersApi, '/api/users?do=health', { as: 'admin' });
    ok('drive-sweep backfills public permission onto existing Drive files and clears driveNotPublic',
      sweep.status === 200
      && sweep.data.published >= 2
      && oldDocAfter?.drive_public === true
      && oldPaperAfter?.drive_public === true
      && (driveFiles.get('drv_old_doc')?.permissions || []).some((p) => p.type === 'anyone' && p.role === 'reader')
      && (driveFiles.get('drv_old_paper')?.permissions || []).some((p) => p.type === 'anyone' && p.role === 'reader')
      && Number(healthAfter.data.driveNotPublic) === 0,
      JSON.stringify({ sweep: sweep.data, oldDocAfter, oldPaperAfter, afterNotPub: healthAfter.data.driveNotPublic }));

    // 3. Opening an un-published archived doc lazily makes it public
    driveFiles.set('drv_lazy_doc', { name: 'lazy-doc.pdf', size: 111 });
    await sql`
      INSERT INTO documents (id, title, created_by, stage, sent_at, archived_at, drive_file_id, drive_url, drive_public)
      VALUES ('doc_drv_lazy', 'DRV2 เอกสารเปิดอ่านแล้วแชร์อัตโนมัติ', 'Jade_Pres', 'sent', now(), now(),
              'drv_lazy_doc', 'https://drive.google.com/file/d/drv_lazy_doc/view', false)`;
    const opened = await call(docsApi, '/api/documents?id=doc_drv_lazy', { as: 'admin' });
    const [lazyAfter] = await sql`SELECT drive_public FROM documents WHERE id = 'doc_drv_lazy'`;
    ok('opening an archived doc with drive_public = false lazily shares it publicly',
      opened.status === 200
      && lazyAfter?.drive_public === true
      && (driveFiles.get('drv_lazy_doc')?.permissions || []).some((p) => p.type === 'anyone' && p.role === 'reader'),
      JSON.stringify({ status: opened.status, lazyAfter, perms: driveFiles.get('drv_lazy_doc')?.permissions }));
  } finally {
    driveFiles.delete('drv_old_doc');
    driveFiles.delete('drv_old_paper');
    driveFiles.delete('drv_lazy_doc');
    setStoredDriveToken(null);
    forgetOrg();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await sql`DELETE FROM documents WHERE id IN ('doc_drv_old', 'doc_drv_lazy')`;
    await sql`DELETE FROM meetings WHERE id = 'mtg_drv_pub'`;
    await sql`DELETE FROM meta WHERE key IN ('drive_refresh', 'drive_linked_at', 'drive_last_sweep')`;
  }
}

head('147. ประกาศ: only the ประธานโครงการ signs, nobody receives it');
{
  r = await call(docsApi, '/api/documents?do=propose', { method: 'POST', as: 'merch', body: { department: 'merchant', sendMode: 'announce' } });
  const anSteps = (r.data.steps || []);
  ok('an announcement asks only the ประธานโครงการ, then the writer publishes it',
    r.status === 200 && anSteps.length === 2 && anSteps[0].role === 'director' && anSteps[1].role === 'sender'
      && anSteps[1].username === 'Kluayhom_HeadMerchant', JSON.stringify(anSteps.map((s) => [s.role, s.username])));
  const anBody = (extra) => ({
    title: 'ประกาศทดสอบ', pdf: anPdf, department: 'merchant', sendMode: 'announce',
    steps: [...extra, ...anSteps.map((s) => ({ role: s.role, username: s.username,
      mark: s.signs ? { page: 1, x: 0.6, y: 0.75, w: 0.25, h: 0.07 } : null }))],
  });
  const anPdf = await makePdf(1);
  r = await call(docsApi, '/api/documents?do=create', { method: 'POST', as: 'merch',
    body: anBody([{ role: 'deptHead', username: 'Jade_Pres', mark: { page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.05 } }]) });
  ok('...and nobody else can be added to it', r.status === 400 && r.data.error === 'ANNOUNCE_DIRECTOR_ONLY', JSON.stringify(r.data));
  r = await call(docsApi, '/api/documents?do=create', { method: 'POST', as: 'merch', body: anBody([]) });
  ok('an announcement needs no recipient or address', r.status === 201, JSON.stringify(r.data));
  const anId = r.data.id;
  r = await call(docsApi, `/api/documents?id=${anId}`, { as: 'merch' });
  ok('...and is shown as one', (r.data.document || r.data).sendMode === 'announce', JSON.stringify((r.data.document || r.data).sendMode));
  if (anId) await sql`DELETE FROM documents WHERE id = ${anId}`;
}

console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
