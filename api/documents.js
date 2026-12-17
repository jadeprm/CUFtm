import { createHash, randomBytes } from 'node:crypto';
import { sortRecipients } from '../lib/notifyprefs.js';
import { getSql, toBuffer } from '../lib/db.js';
import { currentUser } from '../lib/auth.js';
import { withNode } from '../lib/http.js';
import { isDepartment, matchUnit, departmentByKey, DEPARTMENTS, DEPARTMENT_KEYS } from '../lib/departments.js';
import { writeAccess } from '../lib/sheets.js';
import {
  registerDocument, updateStatus as updateRegisterStatus, writeNames,
  REGISTER_STATUS, registerConfigured,
} from '../lib/docregister.js';
import {
  proposeChain, pendingStep, canAct, canReplaceFile, canSeeDocument,
  canPrecheckDocument, progressOf, progressFraction, signsPdf, isSecretary, ROLE_TH,
  isHeadSecretary, canManageSecretaries, canDeleteDocument, pickSecretary,
  canSend, canBounce, isSendingRole, APPROVAL_ROLES, candidatesFor,
  canMoveMark, canRevive, isSomeoneElsesStep,
} from '../lib/approval.js';
import {
  actsForOrSelf, assistingPrincipals, canAssistPrincipal, notifyAssistantsOf,
} from '../lib/assistants.js';
import {
  stampSignatures, inspectPdf, looksLikePdf, pngSize, signaturePngProblem, BOX_KINDS,
  formatThaiDate, sha256Buffer, buildAuditTrailPdf,
} from '../lib/pdfsign.js';
import { sendMail } from '../lib/mail.js';
import { externalSignEmailHtml, externalEmailChangedHtml } from '../lib/templates.js';
import { archiveDocument } from '../lib/docarchive.js';
import { driveConfigured, makePublic } from '../lib/drive.js';
import { sendToMany, unreadCount } from '../lib/push.js';
import { lineConfigured, push as linePush, pageLink } from '../lib/line.js';
import { flex, listBubble } from '../lib/lineflex.js';

/**
 * Documents that need signing.
 *
 *   GET  /api/documents              everything I am allowed to see
 *   GET  /api/documents?id=…         one document, its chain and its history
 *   GET  /api/documents?id=…&file=…  the PDF itself, original or signed
 *   POST /api/documents?do=propose   who would have to sign this
 *   POST /api/documents?do=create    upload, with the signature boxes marked
 *   POST /api/documents?do=approve   sign it, and stamp it if the role signs
 *   POST /api/documents?do=reject    send it back with a reason
 *   POST /api/documents?do=move-mark move a signature that is already stamped
 *   POST /api/documents?do=revive    put a corrected file in a rejected letter
 *   POST /api/documents?do=replace   put a corrected file in, keeping the chain
 *   POST /api/documents?do=send      the secretary marks it sent
 *   POST /api/documents?do=signature save my own signature
 *   GET  /api/documents?do=signature have I got one
 */

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
  });

/**
 * Ten megabytes for the PDF, five for the editable original.
 *
 * The platform refuses a request body over about 4.5 MB, and base64 inflates
 * bytes by a third, so any PDF over ~2 MB travels in pieces via ?do=pdf-part
 * and is referenced by uploadId on create/replace/revive. Small PDFs still go
 * inline in one request so every existing caller keeps working unchanged.
 */
const MAX_PDF = 10 * 1024 * 1024;
const MAX_PNG = 512 * 1024;
const MAX_SOURCE = 5 * 1024 * 1024;
/** The biggest source file still worth sending in one request. */
const INLINE_SOURCE = 2 * 1024 * 1024;
/** One piece of a chunked upload, before base64 inflates it by a third. */
const MAX_PART = 1536 * 1024;

/**
 * The editable original that may ride along with the PDF.
 *
 * Word first, because that is what the committee writes letters in, but a
 * .doc, an .odt or a Pages export are all somebody's editable master and
 * there is no reason to refuse them. The PDF is still the thing that gets
 * signed; this is only ever a copy to correct from.
 */
const SOURCE_TYPES = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
  pages: 'application/x-iwork-pages-sffpages',
};
const SOURCE_EXTS = Object.keys(SOURCE_TYPES);

/**
 * Reads the attached source file, or says why it cannot.
 *
 * The extension decides the type: browsers disagree about what a .docx is
 * (Chrome says the long OpenXML name, some Windows setups say
 * application/octet-stream), so trusting the name the person chose is both
 * more reliable and what they will see again on the way out.
 */
function readSource(value) {
  if (!value || !value.data) return { none: true };
  const name = clean(value.name, 200) || 'document.docx';
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (!SOURCE_EXTS.includes(ext)) return { error: 'NOT_A_DOC' };
  const got = fromBase64(value.data, MAX_SOURCE);
  if (got.error) return { error: got.error === 'FILE_TOO_BIG' ? 'SOURCE_TOO_BIG' : got.error, size: got.size, limit: got.limit };
  return { buffer: got.buffer, name, mime: SOURCE_TYPES[ext] };
}

/** Writes (or replaces) the editable original on a document. */
async function putSource(sql, docId, source) {
  await sql`
    INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, file_name, mime, updated_at)
    VALUES (${docId}, 'source', ${source.buffer}, ${source.buffer.length}, 0,
            ${source.name}, ${source.mime}, now())
    ON CONFLICT (doc_id, kind) DO UPDATE SET
      bytes = EXCLUDED.bytes, byte_size = EXCLUDED.byte_size,
      file_name = EXCLUDED.file_name, mime = EXCLUDED.mime, updated_at = now()`;
}

const PRIORITIES = ['low', 'medium', 'high', 'highest'];
const cleanKind = (k) => (BOX_KINDS.includes(k) ? k : 'signature');
const newId = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const clean = (v, max = 400) => String(v ?? '').trim().slice(0, max);

/**
 * The addresses เลขานุการ will forward to.
 *
 * Several are allowed and usual — a letter to a faculty goes to the office
 * and to the person who asked for it. Every token is validated so a typo in
 * the second or third address is caught and named rather than silently dropped.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function parseEmails(value) {
  const parts = String(value ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const ok = [];
  const invalid = [];
  for (const part of parts) {
    if (EMAIL_RE.test(part)) ok.push(part);
    else invalid.push(part);
  }
  return {
    valid: [...new Set(ok)].slice(0, 10).join(', ').slice(0, 400),
    invalid,
  };
}

function cleanEmails(value) {
  return parseEmails(value).valid;
}

function fromBase64(value, limit) {
  const raw = String(value || '').replace(/^data:[^,]*,/, '');
  if (!raw) return { error: 'EMPTY_FILE' };
  let buffer;
  try { buffer = Buffer.from(raw, 'base64'); } catch { return { error: 'BAD_FILE' }; }
  if (!buffer.length) return { error: 'EMPTY_FILE' };
  if (buffer.length > limit) return { error: 'FILE_TOO_BIG', size: buffer.length, limit };
  return { buffer };
}

async function handler(request) {
  const url = new URL(request.url, 'https://placeholder.local');
  const action = url.searchParams.get('do') || '';
  const id = url.searchParams.get('id') || '';
  const { sql, ready } = getSql();
  await ready;

  // Public token-authorized external signer endpoints (no login required).
  if (request.method === 'GET' && action === 'ext-view') {
    return extView(sql, request, url.searchParams.get('token'));
  }
  if (request.method === 'GET' && action === 'ext-file') {
    return extFile(sql, request, url.searchParams.get('token'));
  }
  if (request.method === 'POST' && action === 'ext-act') {
    const extBody = await request.json().catch(() => ({}));
    return extAct(sql, request, extBody);
  }

  const me = await currentUser(request, sql);
  if (!me) return json({ error: 'NOT_SIGNED_IN' }, 401);

  if (request.method === 'GET') {
    if (action === 'signature') return mySignature(sql, me);
    if (action === 'sigimg') return signatureImage(sql, me, url.searchParams.get('user'));
    if (action === 'secretaries') return listSecretaries(sql, me);
    if (action === 'delegates') return listDelegates(sql, me);
    if (id && url.searchParams.get('file')) {
      return downloadFile(sql, me, id, url.searchParams.get('file'), {
        forceDownload: url.searchParams.get('download') === '1',
      });
    }
    if (id) return oneDocument(sql, me, id);
    return listDocuments(sql, me, url);
  }

  if (request.method === 'DELETE' && id) return removeDocument(sql, me, id);
  if (request.method !== 'POST') return json({ error: 'UNKNOWN_ACTION' }, 400);
  const body = await request.json().catch(() => ({}));

  switch (action) {
    case 'signature': return saveSignature(sql, me, body);
    case 'propose':   return propose(sql, me, body);
    case 'create':    return createDocument(sql, me, body, request);
    case 'precheck':  return precheckDocument(sql, me, body, request);
    case 'approve':   return approve(sql, me, body, request);
    case 'reject':    return reject(sql, me, body, request);
    case 'move-mark': return moveMark(sql, me, body);
    case 'revive':    return revive(sql, me, body);
    case 'replace':   return replaceFile(sql, me, body, request);
    case 'source':    return putSourceFile(sql, me, body);
    // A Word file too big for one request — see putSourcePart.
    case 'source-part': return putSourcePart(sql, me, body);
    // A PDF over ~2 MB assembled in pieces before create/replace/revive.
    case 'pdf-part':  return putPdfPart(sql, me, body);
    // Owner / secretary tools for managing waiting external signers.
    case 'ext-resend': return extResend(sql, me, body, request);
    case 'ext-email':  return extUpdateEmail(sql, me, body, request);
    case 'delegates': return setDelegates(sql, me, body);
    case 'send':      return markSent(sql, me, body);
    case 'secretaries': return changeSecretaries(sql, me, body);
    case 'names':       return syncNames(sql, me);
    case 'assign':      return reassignSecretary(sql, me, body);
    default:          return json({ error: 'UNKNOWN_ACTION' }, 400);
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const rosterFor = (sql) => sql`
  SELECT u.username, u.display_name, u.nickname, u.position, u.access,
         u.full_name, u.department, u.unit, u.is_head, u.active, u.suspended,
         COALESCE((SELECT json_agg(d.department) FROM user_departments d
                   WHERE d.username = u.username), '[]') AS depts,
         -- The shape of their signature, not the signature itself: enough to
         -- draw a box the right proportions before the image is fetched.
         sg.width AS sig_w, sg.height AS sig_h
  FROM users u
  LEFT JOIN signatures sg ON sg.username = u.username
  WHERE u.active = true AND u.suspended = false`;

const asPeople = (rows) => rows.map((r) => ({
  ...r,
  departments: Array.isArray(r.depts)
    ? r.depts
    : (() => { try { return JSON.parse(r.depts); } catch { return []; } })(),
}));

const delegatesOf = async (sql, username) => {
  if (!username) return [];
  const rows = await sql`SELECT owner FROM signature_delegates WHERE delegate = ${username}`;
  return rows.map((r) => r.owner).filter(Boolean);
};

const shapeDoc = (d) => ({
  id: d.id,
  title: d.title,
  note: d.note,
  recipient: d.recipient,
  priority: d.priority,
  stage: d.stage,
  department: d.department,
  unit: d.unit,
  createdBy: d.created_by,
  onBehalfOf: d.on_behalf_of || '',
  precheckedBy: d.prechecked_by || '',
  precheckedAt: d.prechecked_at || null,
  precheckNote: d.precheck_note || '',
  createdAt: d.created_at,
  updatedAt: d.updated_at,
  finishedAt: d.finished_at,
  sentAt: d.sent_at,
  sentBy: d.sent_by,
  driveUrl: d.drive_url,
  archivedAt: d.archived_at,
  docNumber: d.doc_number || null,
  docTab: d.doc_tab || null,
  // Who posts it, and where to — see the send_mode column in lib/db.js.
  sendMode: cleanSendMode(d.send_mode),
  recipientEmail: d.recipient_email || '',
  internalUnit: d.internal_unit === true,
});

const shapeStep = (s) => ({
  id: s.id,
  position: s.position,
  role: s.role,
  roleLabel: ROLE_TH[s.role] || s.role,
  username: s.username,
  actedBy: s.acted_by || null,
  signedBy: s.signed_by || null,
  state: s.state,
  actedAt: s.acted_at,
  comment: s.comment,
  // The stored flag, not the role: an approver may have chosen not to stamp,
  // and a step created before that flag existed falls back to its role.
  signs: s.signs === undefined || s.signs === null ? signsPdf(s.role) : s.signs,
  mark: s.x === null ? null : { page: s.page, x: s.x, y: s.y, w: s.w, h: s.h },
  extName: s.ext_name || null,
  extEmail: s.ext_email || null,
  extPosition: s.ext_position || null,
  viewedAt: s.viewed_at || null,
  tokenExpiresAt: s.token_expires_at || null,
  hasToken: Boolean(s.token_hash),
});

/**
 * How many letters the list holds: every letter this person is involved in,
 * up to the first number, plus — for those who see the whole committee — the
 * second number of the most recent ones.
 */
const LIST_LIMIT_INVOLVED = 1000;
const LIST_LIMIT_RECENT = 200;

async function listDocuments(sql, me, url = null) {
  const forTarget = clean(url?.searchParams?.get('for') || url?.searchParams?.get('principal'), 64);
  if (forTarget && !actsForOrSelf(me, forTarget, null)) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }

  const delegatedOwners = await delegatesOf(sql, me.username);

  /**
   * Which documents to even look at, chosen in the database.
   *
   * This used to take the 200 most recently touched letters in the whole
   * committee and only then ask whether this person may see each one, so a
   * member whose letters were older than the committee's 200th most recent
   * simply lost them from the list. Now the database is asked first for the
   * letters this person has anything to do with — wrote, is written for, is a
   * step of, pressed a step of, or is involved through somebody they assist or
   * stand in for — and the exact visibility rules below still decide. The
   * filter here is deliberately a little wider than those rules, never
   * narrower. Secretaries and admins see the whole committee, so for them the
   * most recent letters are added on top of their own.
   */
  const people = [...new Set([
    me.username,
    ...assistingPrincipals(me, 'documents'),
    ...delegatedOwners,
  ].filter(Boolean))];
  const seesAll = isSecretary(me) || me.access === 'admin' || me.access === 'coadmin' ||
    canManageSecretaries(me);

  let docs;
  if (forTarget) {
    docs = await sql`
      SELECT * FROM documents
      WHERE created_by = ${forTarget}
         OR on_behalf_of = ${forTarget}
         OR EXISTS (SELECT 1 FROM doc_steps ds WHERE ds.doc_id = documents.id AND ds.username = ${forTarget})
      ORDER BY updated_at DESC LIMIT ${LIST_LIMIT_INVOLVED}`;
  } else {
    const involved = await sql`
      SELECT * FROM documents
      WHERE created_by = ANY(${people})
         OR on_behalf_of = ANY(${people})
         OR EXISTS (SELECT 1 FROM doc_steps ds
                    WHERE ds.doc_id = documents.id
                      AND (ds.username = ANY(${people}) OR ds.acted_by = ${me.username}))
      ORDER BY updated_at DESC LIMIT ${LIST_LIMIT_INVOLVED}`;
    const recent = seesAll
      ? await sql`SELECT * FROM documents ORDER BY updated_at DESC LIMIT ${LIST_LIMIT_RECENT}`
      : [];
    const seen = new Set();
    docs = [...involved, ...recent]
      .filter((d) => (seen.has(d.id) ? false : (seen.add(d.id), true)))
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  }

  // Only the steps of the letters being listed, not the whole table.
  const steps = docs.length
    ? await sql`SELECT * FROM doc_steps WHERE doc_id = ANY(${docs.map((d) => d.id)}) ORDER BY doc_id, position`
    : [];
  const byDoc = new Map();
  for (const s of steps) {
    if (!byDoc.has(s.doc_id)) byDoc.set(s.doc_id, []);
    byDoc.get(s.doc_id).push(s);
  }

  const visible = docs
    .filter((d) => {
      const mine = byDoc.get(d.id) || [];
      return canSeeDocument(me, d, mine) ||
        canAct(me, d, mine, delegatedOwners) ||
        mine.some((s) => s.acted_by === me.username);
    })
    .map((d) => {
      const mine = byDoc.get(d.id) || [];
      const waiting = pendingStep(mine);
      return {
        ...shapeDoc(d),
        steps: mine.map(shapeStep),
        waitingOn: waiting ? (waiting.role === 'external' ? (waiting.ext_name || waiting.ext_email) : waiting.username) : null,
        waitingRole: waiting ? (ROLE_TH[waiting.role] || waiting.role) : null,
        myTurn: canAct(me, d, mine, delegatedOwners),
        mayPrecheck: canPrecheckDocument(me, d, mine),
        progress: progressFraction(d, mine),
        // Which secretary this one lands on. A secretary sees every document
        // in the committee, so without this they cannot pick out the ones that
        // are actually theirs to send.
        secretary: (mine.find((s) => s.role === 'secretary') || {}).username || null,
      };
    });

  return json({
    documents: visible,
    isSecretary: isSecretary(me),
    mayManageSecretaries: canManageSecretaries(me),
    registerReady: registerConfigured(),
    myFullName: me.full_name || null,
    mine: visible.filter((d) => d.myTurn).length,
  });
}

async function oneDocument(sql, me, id) {
  const [doc] = await sql`SELECT * FROM documents WHERE id = ${id}`;
  if (!doc) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  let steps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;
  const delegatedOwners = await delegatesOf(sql, me.username);
  if (!canSeeDocument(me, doc, steps) &&
      !canAct(me, doc, steps, delegatedOwners) &&
      !steps.some((s) => s.acted_by === me.username)) {
    return json({ error: 'NOT_ALLOWED' }, 403);
  }

  /**
   * Letters signed under the old rule, put right the first time anybody opens
   * them.
   *
   * Until 19 October a stand-in's own signature was stamped into a box whose
   * printed name belonged to somebody else, so there are letters in the
   * system showing one person's handwriting under four different names. The
   * record is corrected and the letter re-stamped from the untouched
   * original, which costs one rebuild, once, per affected letter.
   */
  const crossed = steps.filter((st) => st.signed_by && st.signed_by !== st.username);
  if (crossed.length && doc.stage !== 'rejected') {
    await sql`UPDATE doc_steps SET signed_by = username WHERE id = ANY(${crossed.map((st) => st.id)})`;
    steps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;
    await rebuildSigned(sql, id, steps);
    await note(sql, id, 'signature_corrected', null,
      crossed.map((st) => st.username).join(', '));
  }

  const events = await sql`SELECT * FROM doc_events WHERE doc_id = ${id} ORDER BY at`;
  const files = await sql`SELECT kind, byte_size, pages, file_name, mime, sha256, updated_at FROM doc_files WHERE doc_id = ${id}`;

  /**
   * Every box, not only the first, and the shape of each signer's signature.
   *
   * Together they are what lets the page show a signer where their name will
   * land and how big it will be, before they put it there — the same picture
   * the uploader had when they placed it.
   */
  const boxes = steps.length
    ? await sql`SELECT step_id, page, x, y, w, h, kind FROM doc_boxes
                WHERE step_id = ANY(${steps.map((st) => st.id)})`
    : [];
  const internalUsernames = [...new Set(steps.map((st) => st.username).filter(Boolean))];
  const sigs = internalUsernames.length
    ? await sql`SELECT username, width, height FROM signatures
                WHERE username = ANY(${internalUsernames})`
    : [];
  const profiles = internalUsernames.length
    ? await sql`SELECT username, full_name, display_name, position FROM users
                WHERE username = ANY(${internalUsernames})`
    : [];
  const sigOf = new Map(sigs.map((g) => [g.username, g]));
  const profileOf = new Map(profiles.map((u) => [u.username, u]));
  const boxesOfStep = (stepId) => boxes
    .filter((b) => b.step_id === stepId)
    .map((b) => ({
      page: b.page, x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h),
      kind: cleanKind(b.kind),
    }));

  if (doc.drive_file_id && !doc.drive_public && driveConfigured()) {
    const pub = await makePublic(doc.drive_file_id).catch(() => ({ ok: false }));
    if (pub.ok) {
      await sql`UPDATE documents SET drive_public = TRUE WHERE id = ${doc.id}`.catch(() => {});
      doc.drive_public = true;
    }
  }

  return json({
    document: shapeDoc(doc),
    steps: steps.map((st) => {
      const shaped = shapeStep(st);
      const isExt = st.role === 'external';
      const sig = isExt ? null : sigOf.get(st.username);
      const prof = isExt ? null : profileOf.get(st.username);
      const own = boxesOfStep(st.id);
      return {
        ...shaped,
        marks: own.length ? own : (shaped.mark ? [{ ...shaped.mark, kind: 'signature' }] : []),
        hasSignature: isExt ? Boolean(st.ext_sig_png) : Boolean(sig && sig.width && sig.height),
        // Whether this person may still move where this signature is drawn,
        // now that it is on the page — see canMoveMark.
        mayMove: canMoveMark(me, doc, st) && Boolean(own.length || shaped.mark),
        sigW: Number(sig?.width) || 0,
        sigH: Number(sig?.height) || 0,
        fullName: isExt ? (st.ext_name || '') : (prof?.full_name || ''),
        displayName: isExt ? (st.ext_name || st.ext_email || '') : (prof?.display_name || st.username || ''),
        jobTitle: isExt ? (st.ext_position || '') : (prof?.position || ''),
      };
    }),
    mayManageExt: canManageExternal(me, doc),
    mayEditExtEmail: canChangeExternalEmail(me, doc),
    // The address an action came from (an outside signer's, most often) is
    // for the people who run the letter, not for everyone who may read it.
    events: events.map((e) => ({
      id: e.id, at: e.at, kind: e.kind, username: e.username,
      actor: e.actor || e.username || null, detail: e.detail,
      ip: canManageExternal(me, doc) ? (e.ip || null) : null,
    })),
    files: files.map((f) => ({
      kind: f.kind, size: f.byte_size, pages: f.pages, at: f.updated_at,
      name: f.file_name || '', mime: f.mime || '', sha256: f.sha256 || null,
    })),
    progress: progressOf(doc, steps),
    fraction: progressFraction(doc, steps),
    myTurn: canAct(me, doc, steps, delegatedOwners),
    mayPrecheck: canPrecheckDocument(me, doc, steps),
    mayReplace: canReplaceFile(me, doc, steps),
    maySend: canSend(me, doc, steps),
    // Sending it back for a correction — see canBounce in lib/approval.js.
    mayBounce: canBounce(me, doc, steps, delegatedOwners),
    mayDelete: canDeleteDocument(me, doc, steps),
    // Putting a corrected file into a letter that was sent back, and getting
    // the signatures already given stamped onto it — see canRevive.
    mayRevive: canRevive(me, doc, steps),
    // How many signatures would come back with it, so the button can say so
    // rather than being a leap of faith.
    revivable: steps.filter((s) => s.state === 'approved' && s.signs !== false &&
      signsPdf(s.role)).map((s) => s.username),
    mayAssign: canManageSecretaries(me) && doc.stage !== 'sent',
  });
}

/** ประวัติการลงนาม as a PDF of its own, built from the events as they stand. */
async function auditTrailFile(sql, doc, { showIp = false } = {}) {
  const files = await sql`SELECT kind, sha256 FROM doc_files WHERE doc_id = ${doc.id} AND kind IN ('original', 'signed')`;
  const evRows = await sql`SELECT * FROM doc_events WHERE doc_id = ${doc.id} ORDER BY at`;
  const actorUsers = [...new Set(evRows.map((e) => e.username).filter(Boolean))];
  const profRows = actorUsers.length
    ? await sql`SELECT username, full_name, display_name FROM users WHERE username = ANY(${actorUsers})`
    : [];
  const nameMap = new Map(profRows.map((u) => [u.username, u.full_name || u.display_name || u.username]));
  return buildAuditTrailPdf({
    title: doc.title,
    docNumber: doc.doc_number || '',
    originalSha256: files.find((f) => f.kind === 'original')?.sha256 || '',
    signedSha256: files.find((f) => f.kind === 'signed')?.sha256 || '',
    events: evRows.map((e) => ({
      at: e.at,
      kind: e.kind,
      username: e.username,
      actor: e.actor || e.username || null,
      actorLabel: e.username ? (nameMap.get(e.username) || e.username) : (e.actor || 'ระบบ'),
      detail: e.detail || '',
      // Addresses only for those who run the letter, as in its history.
      ip: showIp ? (e.ip || '') : '',
    })),
  });
}

async function downloadFile(sql, me, id, kind, { forceDownload = false } = {}) {
  const want = kind === 'signed' ? 'signed' : (kind === 'source' ? 'source' : 'original');
  const [doc] = await sql`SELECT * FROM documents WHERE id = ${id}`;
  if (!doc) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const steps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;
  const delegatedOwners = await delegatesOf(sql, me.username);
  if (!canSeeDocument(me, doc, steps) &&
      !canAct(me, doc, steps, delegatedOwners) &&
      !steps.some((s) => s.acted_by === me.username)) {
    return json({ error: 'NOT_ALLOWED' }, 403);
  }

  if (kind === 'audit') {
    const pdf = await auditTrailFile(sql, doc, { showIp: canManageExternal(me, doc) });
    const number = String(doc.doc_number || '').replace(/[\\/:*?"<>|]/g, '-').trim();
    const name = `ประวัติการลงนาม ${number ? `${number} ` : ''}${doc.title || 'document'}.pdf`;
    return new Response(pdf, {
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-length': String(pdf.length),
        'content-disposition': `${forceDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    });
  }

  const [row] = await sql`
    SELECT bytes, file_name, mime FROM doc_files WHERE doc_id = ${id} AND kind = ${want}`;
  const buffer = toBuffer(row?.bytes);
  if (!buffer) {
    // Cleared after archiving: the copy in Drive is the one that exists now.
    if (doc.drive_url) {
      if (doc.drive_file_id && !doc.drive_public && driveConfigured()) {
        const pub = await makePublic(doc.drive_file_id).catch(() => ({ ok: false }));
        if (pub.ok) await sql`UPDATE documents SET drive_public = TRUE WHERE id = ${doc.id}`.catch(() => {});
      }
      return json({ error: 'ARCHIVED', driveUrl: doc.drive_url }, 410);
    }
    // Cleared on rejection: the record survives so the reason can be read.
    if (doc.stage === 'rejected' && want !== 'source') {
      return json({ error: 'REJECTED_FILE_REMOVED' }, 410);
    }
    return json({ error: 'NO_FILE' }, 404);
  }

  /**
   * The PDF opens in the browser; the editable original downloads.
   *
   * Nothing renders a .docx in a tab, so `inline` would only produce a
   * mystery file in the downloads folder with the wrong name. It keeps the
   * name it was uploaded under, because that is what the person who has to
   * correct it will be looking for.
   */
  const isSource = want === 'source';
  /**
   * The name it lands under, which is the name somebody will search their
   * downloads folder for. A letter that has a เลขรันเอกสาร leads with it:
   * that number is how the committee refers to the letter everywhere else.
   */
  const number = String(doc.doc_number || '').replace(/[\\/:*?"<>|]/g, '-').trim();
  const name = isSource
    ? (row.file_name || 'document.docx')
    : `${number ? `${number} ` : ''}${doc.title || 'document'}.pdf`;

  /**
   * `&download=1` says "put this in my downloads", whatever the browser would
   * rather do with it. The viewer's ดาวน์โหลด button asks for it; a phone that
   * would otherwise open a PDF in some reader it cannot get back out of is
   * exactly who needs it.
   */
  const asAttachment = isSource || forceDownload;

  return new Response(buffer, {
    status: 200,
    headers: {
      'content-type': isSource ? (row.mime || 'application/octet-stream') : 'application/pdf',
      'content-length': String(buffer.length),
      'content-disposition':
        `${asAttachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}

/**
 * Somebody's saved signature, as the PNG.
 *
 * Shown so that whoever is placing the boxes — and the signer, before they
 * approve — can see the real signature at the size it will be stamped,
 * instead of a pink rectangle that tells them nothing. A box the wrong size
 * is only discovered on the finished letter otherwise.
 *
 * Not every member's to every member, though: a clean, full-resolution copy
 * of somebody's handwriting is worth more than the stamped one on a letter.
 * Served to its owner, the admins, whoever the owner has authorised to sign
 * for them, and people who share a letter still in progress with them — the
 * writer, others in the chain, and the secretariat, who place and check the
 * boxes. Anyone else gets the same answer as for a signature that does not
 * exist, so the endpoint cannot be used to learn who has saved one. Never
 * served to someone who is not signed in, and never cached.
 */
async function maySeeSignature(sql, me, who) {
  if (who === me.username) return true;
  if (me.access === 'admin' || me.access === 'coadmin') return true;
  const [lent] = await sql`
    SELECT 1 FROM signature_delegates WHERE owner = ${who} AND delegate = ${me.username} LIMIT 1`;
  if (lent) return true;
  const secretary = isSecretary(me);
  const [shared] = await sql`
    SELECT 1 FROM doc_steps s JOIN documents d ON d.id = s.doc_id
     WHERE s.username = ${who}
       AND d.stage NOT IN ('sent', 'done')
       AND (${secretary}
            OR d.created_by = ${me.username}
            OR d.on_behalf_of = ${me.username}
            OR EXISTS (SELECT 1 FROM doc_steps m WHERE m.doc_id = d.id AND m.username = ${me.username}))
     LIMIT 1`;
  return Boolean(shared);
}

async function signatureImage(sql, me, username) {
  const who = clean(username, 64) || me.username;
  if (!(await maySeeSignature(sql, me, who))) return json({ error: 'NO_SIGNATURE' }, 404);
  const [row] = await sql`
    SELECT sg.png, sg.width, sg.height FROM signatures sg
    JOIN users u ON u.username = sg.username AND u.active = true AND u.suspended = false
    WHERE sg.username = ${who}`;
  const buffer = toBuffer(row?.png);
  if (!buffer) return json({ error: 'NO_SIGNATURE' }, 404);
  return new Response(buffer, {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'content-length': String(buffer.length),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}

async function mySignature(sql, me) {
  const [row] = await sql`SELECT width, height, updated_at FROM signatures WHERE username = ${me.username}`;
  return json({ has: Boolean(row), width: row?.width || 0, height: row?.height || 0, at: row?.updated_at || null });
}

async function saveSignature(sql, me, body) {
  const got = fromBase64(body.png, MAX_PNG);
  if (got.error) return json({ error: got.error, limit: got.limit }, 400);
  const problem = signaturePngProblem(got.buffer);
  if (problem) return json({ error: problem }, 400);

  const size = pngSize(got.buffer);
  await sql`
    INSERT INTO signatures (username, png, width, height, updated_at)
    VALUES (${me.username}, ${got.buffer}, ${size.width}, ${size.height}, now())
    ON CONFLICT (username) DO UPDATE
      SET png = EXCLUDED.png, width = EXCLUDED.width,
          height = EXCLUDED.height, updated_at = now()`;
  return json({ ok: true, width: size.width, height: size.height });
}

// ---------------------------------------------------------------------------
// Creating
// ---------------------------------------------------------------------------

/** 'secretary' (the default), 'self' (the writer sends it) or 'announce' (a ประกาศ: no recipient). */
function cleanSendMode(value) {
  return value === 'self' || value === 'announce' ? value : 'secretary';
}

async function propose(sql, me, body) {
  const rawOnBehalfOf = clean(body.onBehalfOf, 64);
  const onBehalfOf = rawOnBehalfOf && rawOnBehalfOf !== me.username ? rawOnBehalfOf : null;
  if (onBehalfOf && !canAssistPrincipal(me, onBehalfOf, 'documents')) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }

  const people = asPeople(await rosterFor(sql));
  const actingAs = onBehalfOf ? people.find((p) => p.username === onBehalfOf) : null;
  if (onBehalfOf && !actingAs) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  const effectiveUploader = actingAs || me;

  const department = isDepartment(body.department) ? body.department : (effectiveUploader.department || null);
  const unit = department ? matchUnit(department, body.unit) : null;
  const parent = departmentByKey(department)?.parent || null;
  const rule = await secretaryRule(sql);
  const chain = proposeChain(effectiveUploader, {
    people, department, unit, parent,
    sendMode: cleanSendMode(body.sendMode),
    secretaryPick: (options) => pickSecretary(options, { ...rule, department }),
  });

  return json({
    department,
    unit,
    parent,
    onBehalfOf: onBehalfOf || null,
    /**
     * Every role, with who can fill it.
     *
     * Sent whether or not the proposed chain uses the role, because the form
     * lets somebody change a row's role or add one — and a row that offered
     * the whole roster is how ต๊อดติ ended up sitting under ประธานโครงการ,
     * a post he does not hold.
     */
    roles: APPROVAL_ROLES.map((role) => ({
      role,
      label: ROLE_TH[role] || role,
      options: pickList(role, { people, department, unit, uploader: effectiveUploader, parent }),
    })),
    steps: chain.map((s) => ({ ...s, roleLabel: ROLE_TH[s.role] || s.role })),
    // Everything needed to let the uploader change who is on it.
    people: people.map((p) => ({
      username: p.username, displayName: p.display_name, nickname: p.nickname,
      position: p.position, department: p.department, unit: p.unit, isHead: p.is_head,
      // So the form can draw each signer's box at the proportions their real
      // signature has, and say plainly when somebody has not saved one.
      hasSignature: Boolean(p.sig_w && p.sig_h),
      sigW: Number(p.sig_w) || 0,
      sigH: Number(p.sig_h) || 0,
    })),
  });
}

/**
 * Who to offer for a role, as against who the chain proposes for it.
 *
 * The proposal is about THIS letter: the ประธานฝ่าย of the ฝ่าย it came from,
 * the chair of the division that ฝ่าย sits under. The list behind the role
 * dropdown is a different question — somebody who changes a row to
 * ประธานฝ่ายอำนวยการใหญ่ on a letter from ฝ่ายเนื้อหา means the people who
 * hold that post, and scoping it to the letter's own ฝ่าย offered them
 * nobody at all. So: this letter's people first, then everybody else who
 * holds the same kind of post.
 */
const UMBRELLAS = [...new Set(DEPARTMENTS.filter((d) => d.parent).map((d) => d.parent))];

function pickList(role, { people, department, unit, uploader, parent }) {
  const seen = new Set();
  const out = [];
  const add = (list) => {
    for (const person of list) {
      if (seen.has(person.username)) continue;
      seen.add(person.username);
      out.push(person.username);
    }
  };

  add(candidatesFor(role, { people, department, unit, uploader, parent }));
  if (role === 'deptHead') {
    for (const key of DEPARTMENT_KEYS) {
      add(candidatesFor('deptHead', { people, department: key, unit: null, uploader }));
    }
  }
  if (role === 'divisionHead') {
    for (const key of UMBRELLAS) {
      add(candidatesFor('divisionHead', { people, department, unit, uploader, parent: key }));
    }
  }
  if (role === 'unitHead' && department) {
    for (const name of (departmentByKey(department)?.units || [])) {
      add(candidatesFor('unitHead', { people, department, unit: name, uploader }));
    }
  }
  return out;
}

async function createDocument(sql, me, body, request = null) {
  const rawOnBehalfOf = clean(body.onBehalfOf, 64);
  const onBehalfOf = rawOnBehalfOf && rawOnBehalfOf !== me.username ? rawOnBehalfOf : null;
  if (onBehalfOf && !canAssistPrincipal(me, onBehalfOf, 'documents')) {
    return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }

  const title = clean(body.title, 200);
  if (!title) return json({ error: 'TITLE_REQUIRED' }, 400);

  /**
   * The uploader's full name, asked for once.
   *
   * It goes in the ผู้รับผิดชอบ column of the committee's register, where
   * "Kungking_HeadCon" would be no use to anybody reading a book of letters.
   * Taken here rather than on the profile page because this is the moment it
   * is actually needed, and saved so nobody is asked twice.
   */
  const fullName = clean(body.fullName, 120);
  if (fullName) {
    await sql`UPDATE users SET full_name = ${fullName}, updated_at = now()
              WHERE username = ${me.username}`;
    me.full_name = fullName;
  }
  let principalRow = null;
  if (onBehalfOf) {
    [principalRow] = await sql`
      SELECT username, full_name, department FROM users
      WHERE username = ${onBehalfOf} AND active = true AND suspended = false`;
    if (!principalRow) return json({ error: 'FORBIDDEN_ACT_AS' }, 403);
  }
  if (!me.full_name && !principalRow?.full_name) return json({ error: 'FULL_NAME_REQUIRED' }, 400);

  const got = await resolvePdfInput(sql, me, body);
  if (got.error) return json({ error: got.error, limit: got.limit, size: got.size }, got.status || 400);
  const pages = got.pages;

  /**
   * The Word original, if one was attached. Optional: plenty of letters
   * arrive as a PDF from somewhere else and there is nothing to attach.
   * Checked here, before anything is written, so a bad file is refused
   * rather than leaving a letter with half its files.
   */
  const source = readSource(body.source);
  if (source.error) return json({ error: source.error, limit: source.limit, size: source.size }, 400);

  const steps = Array.isArray(body.steps) ? body.steps : [];
  if (!steps.length) return json({ error: 'NO_APPROVERS' }, 400);

  /**
   * Who sends the finished letter.
   *
   * 'self' is the writer posting it themselves — some ฝ่าย deal with their own
   * recipients and routing it through เลขานุการ only adds a day. Either way
   * the chain ends on exactly one sending step, and it is last: a letter that
   * went out before the last signature would be the one mistake this whole
   * flow exists to prevent.
   */
  const sendMode = cleanSendMode(body.sendMode);
  const sending = steps.filter((st) => isSendingRole(st.role));
  if (sending.length !== 1 || !isSendingRole(steps[steps.length - 1].role)) {
    return json({ error: 'BAD_CHAIN_END' }, 400);
  }
  const lastStep = steps[steps.length - 1];
  const validSenders = onBehalfOf ? [me.username, onBehalfOf] : [me.username];
  if (sendMode !== 'secretary' && (lastStep.role !== 'sender' || !validSenders.includes(lastStep.username))) {
    return json({ error: 'SENDER_MUST_BE_YOU' }, 400);
  }
  if (sendMode === 'secretary' && lastStep.role !== 'secretary') {
    return json({ error: 'BAD_CHAIN_END' }, 400);
  }
  if (steps.slice(0, -1).some((st) => !APPROVAL_ROLES.includes(st.role))) {
    return json({ error: 'BAD_ROLE' }, 400);
  }
  /**
   * A ประกาศ is signed by the ประธานโครงการ alone: one step before the
   * publishing step, and it is the director's (or the uploader's own author
   * step when the ประธานโครงการ is the one writing it).
   */
  if (sendMode === 'announce') {
    const signing = steps.slice(0, -1);
    if (signing.length !== 1 || !['director', 'author'].includes(signing[0].role)) {
      return json({ error: 'ANNOUNCE_DIRECTOR_ONLY' }, 400);
    }
  }

  /**
   * The address เลขานุการ forwards to.
   *
   * Only when they are the ones sending, and not for a letter that stays
   * inside the university — those travel by Chula's own internal post, and
   * demanding an address for them would be asking for something that does not
   * exist.
   */
  const internalUnit = body.internalUnit === true;
  const parsedMail = parseEmails(body.recipientEmail);
  if (sendMode === 'secretary' && !internalUnit) {
    if (body.strictEmails === true && parsedMail.invalid.length) {
      return json({ error: 'BAD_EMAIL', bad: parsedMail.invalid[0], invalid: parsedMail.invalid }, 400);
    }
    if (!parsedMail.valid) {
      return json({ error: 'EMAIL_REQUIRED' }, 400);
    }
  }
  const email = parsedMail.valid;

  // Everyone named must exist and be active — a chain pointing at a departed
  // member would stall silently and nobody would know why.
  const people = asPeople(await rosterFor(sql));
  const known = new Set(people.map((p) => p.username));

  // A step nobody was chosen for is a different problem from a step naming
  // somebody who has left, and the person uploading needs to be told which.
  const extSteps = steps.filter((s) => s.role === 'external');
  for (const es of extSteps) {
    const extName = clean(es.extName || es.ext_name, 120);
    const extEmail = clean(es.extEmail || es.ext_email, 200);
    if (!extName) return json({ error: 'EXT_NAME_REQUIRED' }, 400);
    if (!EMAIL_RE.test(extEmail)) return json({ error: 'BAD_EMAIL', bad: extEmail || 'external' }, 400);
  }
  const internalSteps = steps.filter((s) => s.role !== 'external');
  const unchosen = internalSteps.filter((s) => !s.username);
  if (unchosen.length) {
    return json({ error: 'APPROVER_NOT_CHOSEN', roles: unchosen.map((s) => s.role) }, 400);
  }
  const bad = internalSteps.filter((s) => !known.has(s.username));
  if (bad.length) return json({ error: 'UNKNOWN_APPROVER', who: bad.map((s) => s.username) }, 400);

  /**
   * The one role the roster decides outright: the author is whoever wrote it
   * (see candidatesFor) — the uploader, or the principal an assistant is
   * drafting for. Every other role is the uploader's choice, because the
   * roster cannot always tell who heads what; that choice is safe since only
   * the person a step names (or their delegate) can act on it — see canAct.
   */
  const authorsAllowed = onBehalfOf ? [me.username, onBehalfOf] : [me.username];
  const wrongAuthor = steps.filter((s) => s.role === 'author' && !authorsAllowed.includes(s.username));
  if (wrongAuthor.length) {
    return json({ error: 'AUTHOR_MUST_BE_YOU', who: wrongAuthor.map((s) => s.username) }, 400);
  }

  /**
   * The person named as เลขานุการ has to be one.
   *
   * The form only ever offers secretaries, so this is for anything that does
   * not come from the form — a letter whose last step is somebody who cannot
   * see the เอกสาร page would sit there with nobody able to send it.
   */
  if (sendMode === 'secretary') {
    const allowed = candidatesFor('secretary', { people, department: null, unit: null, uploader: me })
      .map((p) => p.username);
    if (allowed.length && !allowed.includes(lastStep.username)) {
      return json({ error: 'NOT_A_SECRETARY' }, 400);
    }
    /**
     * And so must whoever is checking it first. Same desk, same guard: a
     * check step pointing at somebody outside the secretariat would park the
     * letter on a person with no reason to be reading it.
     */
    const checking = steps.filter((st) => st.role === 'secretaryCheck');
    // At most one, and first: a check that happens after two signatures is
    // not the thing that was asked for.
    if (checking.length > 1) return json({ error: 'BAD_CHAIN_END' }, 400);
    if (checking.length && steps[0].role !== 'secretaryCheck') {
      return json({ error: 'CHECK_MUST_BE_FIRST' }, 400);
    }
    if (checking.length && allowed.length && !allowed.includes(checking[0].username)) {
      return json({ error: 'NOT_A_SECRETARY' }, 400);
    }
  }

  /**
   * The boxes a step will sign in.
   *
   * One signer may have several — an initial on each page as well as a
   * signature at the end — so this is a list. A single `mark` is still
   * accepted so that anything built against the older shape keeps working.
   */
  const boxesOf = (s) => {
    const list = Array.isArray(s.marks) ? s.marks : (s.mark ? [s.mark] : []);
    return list.filter((m) => m && Number.isFinite(Number(m.x)) && Number.isFinite(Number(m.y)));
  };

  /**
   * Whether this step will actually put a signature on the page.
   *
   * The ROLE is only the default. The form has a ลงลายเซ็น tick beside every
   * step — a ประธานฝ่าย may approve a letter without their name appearing on
   * its face — and until now the server ignored it and demanded a box from
   * every signing role regardless. Unticking it therefore made the letter
   * impossible to submit: the form stopped asking for that person's box, the
   * server kept insisting on one, and there was no way out of the dialog.
   */
  const willSign = (s) => (s.signs === undefined || s.signs === null
    ? signsPdf(s.role)
    : s.signs === true);

  // Every step that IS signing needs somewhere for the signature to go.
  const missing = steps.filter((s) => willSign(s) && !boxesOf(s).length);
  if (missing.length) {
    return json({ error: 'MARK_REQUIRED', who: missing.map((s) => s.username) }, 400);
  }
  const offPage = steps.filter((s) =>
    boxesOf(s).some((m) => Math.round(m.page || 1) < 1 || Math.round(m.page || 1) > pages));
  if (offPage.length) return json({ error: 'MARK_OFF_PAGE', pages }, 400);

  const department = isDepartment(body.department) ? body.department : (principalRow?.department || me.department || null);
  const unit = department ? matchUnit(department, body.unit) : null;
  const id = newId('doc');

  await sql`
    INSERT INTO documents (id, title, note, recipient, priority, stage, department, unit,
                           created_by, on_behalf_of, send_mode, recipient_email, internal_unit)
    VALUES (${id}, ${title}, ${clean(body.note, 2000)}, ${clean(body.recipient, 200)},
            ${PRIORITIES.includes(body.priority) ? body.priority : 'medium'},
            'approving', ${department}, ${unit}, ${me.username}, ${onBehalfOf},
            ${sendMode}, ${email}, ${internalUnit})`;

  const origSha = sha256Buffer(got.buffer);
  await sql`
    INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, sha256)
    VALUES (${id}, 'original', ${got.buffer}, ${got.buffer.length}, ${pages}, ${origSha})`;
  if (!source.none) await putSource(sql, id, source);

  let position = 0;
  for (const step of steps) {
    position += 1;
    const role = clean(step.role, 20);
    // A step that is not signing carries no boxes, whatever was drawn before
    // the tick came off.
    const boxes = willSign(step) ? boxesOf(step) : [];
    const first = boxes[0] || {};

    /**
     * The author's own step is already done the moment it is created, ONLY
     * when the uploader themselves is the named author. When an assistant
     * drafts on behalf of a principal (`onBehalfOf`), the principal's own
     * signature step remains 'waiting' until the principal (or an explicit
     * signature delegate) approves/signs it.
     */
    const isAuthor = role === 'author' && step.username === me.username;
    const isExt = role === 'external';
    const stepId = newId('st');
    const extName = isExt ? clean(step.extName || step.ext_name, 120) : null;
    const extEmail = isExt ? clean(step.extEmail || step.ext_email, 200) : null;
    const extPos = isExt ? (clean(step.extPosition || step.ext_position, 120) || null) : null;

    await sql`
      INSERT INTO doc_steps (id, doc_id, position, role, username, page, x, y, w, h, signs, state, acted_at,
                             ext_name, ext_email, ext_position)
      VALUES (${stepId}, ${id}, ${position}, ${role}, ${isExt ? null : step.username},
              ${Math.max(1, Math.round(first.page || 1))},
              ${boxes.length ? Number(first.x) : null}, ${boxes.length ? Number(first.y) : null},
              ${boxes.length ? Number(first.w) : null}, ${boxes.length ? Number(first.h) : null},
              ${boxes.length > 0}, ${isAuthor ? 'approved' : 'waiting'},
              ${isAuthor ? new Date() : null}, ${extName}, ${extEmail}, ${extPos})`;

    for (const m of boxes) {
      await sql`
        INSERT INTO doc_boxes (id, step_id, page, x, y, w, h, kind)
        VALUES (${newId('box')}, ${stepId}, ${Math.max(1, Math.round(m.page || 1))},
                ${Number(m.x)}, ${Number(m.y)}, ${Number(m.w)}, ${Number(m.h)}, ${cleanKind(m.kind)})`;
    }
  }

  await note(sql, id, 'created', me.username,
    onBehalfOf ? `${title} (ในนาม ${onBehalfOf})` : title, { request });

  /**
   * The เลขรันเอกสาร, taken the moment the letter is submitted.
   *
   * It used to be issued at the far end, once every signature was in, which
   * kept the book free of numbers for letters that were never sent — but it
   * also meant the number did not exist while the letter was being written on,
   * and the number belongs ON the letter. So it is taken here and the writer
   * is told it straight away; a letter that is later ตีกลับ keeps its number
   * and its row says so, which is a truer record than a gap.
   *
   * Best effort: a spreadsheet that cannot be reached must never stop a
   * document being submitted, and the next stage tries again.
   */
  const numbering = await issueNumber(sql, {
    id, department, unit, title, created_by: me.username, on_behalf_of: onBehalfOf,
  }, REGISTER_STATUS.approving);

  /**
   * The author's signature goes on straight away.
   *
   * Their step is already approved, so without this the signed copy would not
   * appear until somebody else acted — and for a director's letter, where the
   * author step may be the only signing one, possibly never.
   */
  const createdSteps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;
  if (createdSteps.some((s) => s.state === 'approved')) {
    await rebuildSigned(sql, id, createdSteps);
  }

  // Whoever is actually waiting — not simply the first step, which for a
  // letter the author signed is already done.
  const firstRow = pendingStep(createdSteps) || createdSteps[0];
  const watchers = await secretaries(sql);
  const numberTag = numbering?.ok ? ` · เลขที่ ${numbering.number}` : '';
  if (firstRow) {
    await note(sql, id, 'sent_to_step', null,
      `${ROLE_TH[firstRow.role] || firstRow.role}: ${firstRow.role === 'external' ? (firstRow.ext_name || firstRow.ext_email) : (firstRow.username || '')}`,
      { actor: 'system' });
  }
  if (firstRow && firstRow.role === 'external') {
    const [docRow] = await sql`SELECT * FROM documents WHERE id = ${id}`;
    await issueExternalInvite(sql, docRow, firstRow, me);
    await tellPeople(sql, {
      usernames: [onBehalfOf, ...watchers],
      docId: id,
      priority: body.priority,
      title: `${urgencyTag(body.priority)}ส่งคำเชิญผู้ลงนามภายนอก: ${title}`,
      body: `ส่งอีเมลให้ ${firstRow.ext_name} (${firstRow.ext_email}) ลงนามแล้ว${numberTag}`,
    });
  } else if (firstRow) {
    const checking = clean(firstRow.role, 20) === 'secretaryCheck';
    const firstAssistants = await notifyAssistantsOf(sql, firstRow.username, 'documents');
    await tellPeople(sql, {
      usernames: [firstRow.username, ...firstAssistants, ...watchers],
      actor: firstRow.username,
      docId: id,
      priority: body.priority,
      title: `${urgencyTag(body.priority)}${checking ? 'เอกสารรอตรวจ' : 'เอกสารรออนุมัติ'}: ${title}`,
      body: `${me.display_name || me.username} ส่งเอกสาร` +
        (checking ? 'ให้คุณตรวจก่อนส่งต่อให้ผู้ลงนาม' : 'ให้คุณลงนาม/อนุมัติ') + numberTag,
    });
    if (onBehalfOf && onBehalfOf !== firstRow.username) {
      await tellPeople(sql, {
        usernames: [onBehalfOf],
        docId: id,
        priority: body.priority,
        title: `สร้างเอกสารในนามของคุณ: ${title}`,
        body: `${me.display_name || me.username} สร้างเอกสารในนามของคุณแล้ว${numberTag}`,
      });
    }
  }

  /**
   * And the writer is told their own number, in the chat as well as the bell.
   *
   * This is the one message a person genuinely needs pushed to them about
   * their own document: the number has to go onto the letter, and hunting for
   * it in a spreadsheet is exactly the errand this replaces.
   */
  if (numbering?.ok) {
    /**
     * No `actor`, so this one does not go out over LINE. The person is
     * looking at the screen that just told them the number, and a LINE push
     * is charged per message — see tellPeople. The bell keeps it findable.
     */
    await tellPeople(sql, {
      usernames: [me.username],
      docId: id,
      priority: body.priority,
      title: `เลขที่หนังสือของคุณ: ${numbering.number}`,
      body: `${title} — เขียนเลขนี้ลงบนหนังสือได้เลย`,
    });
  }

  return json({ ok: true, id, pages, numbering, onBehalfOf: onBehalfOf || null }, 201);
}

/**
 * Tells the people who need to know.
 *
 * Three channels, and the order matters: the in-app bell is written FIRST and
 * always, because it is the only one that cannot fail. Push and LINE are best
 * effort on top — a phone that is off, a person who never allowed
 * notifications, or LINE being unreachable must never stop a document
 * advancing or lose the record that it did.
 *
 * Secretaries are copied on everything by design: she asked for them to watch
 * every step, so they are added to the recipients of each event rather than
 * being notified by a separate mechanism that could drift out of step.
 */
/**
 * Telling people about a document.
 *
 * Three channels, and only one of them costs money — which is why they no
 * longer carry the same list.
 *
 * The in-app bell and the phone's own notifications go to EVERYONE who should
 * know: the person whose turn it is, the uploader, and every secretary
 * watching. Both are free however many people are on the committee.
 *
 * A LINE message is a charged push, per person, every time. So it goes only to
 * whoever actually has to DO something — `actor` — and nobody else. A
 * secretary watching twenty documents move through four steps each does not
 * need eighty paid messages to learn what the เอกสาร page would have told them;
 * they get the bell like everybody else, and LINE only when a document is
 * genuinely theirs to handle.
 *
 * Anybody who would rather have everything in LINE can still ask for the daily
 * digest, which is one message rather than eighty.
 */
async function tellPeople(sql, { usernames, title, body, docId, priority, urgent, actor, category = 'document' }) {
  const asked = [...new Set(usernames.filter(Boolean))];
  if (!asked.length) return { told: 0 };

  const notifKind = category === 'desk' ? 'desk' : 'document';

  /**
   * Their settings first. The person whose turn it is still gets the bell
   * even with documents switched off — a document waiting on somebody who
   * cannot see that it is waiting stops the whole chain.
   */
  const heard = await sortRecipients(sql, asked, { category, scope: 'doc', id: docId });
  const turn = [].concat(actor || []).filter(Boolean);
  const quiet = heard.quiet.concat(heard.off.filter((u) => turn.includes(u)));
  const loud = heard.loud;
  const people = loud.concat(quiet);
  if (!people.length) return { told: 0 };

  const ids = people.map(() => newId('n'));
  await sql`
    INSERT INTO notifications (id, username, task_id, kind, title, body)
    SELECT i, u, ${docId}, ${notifKind}, ${clean(title, 200)}, ${clean(body, 500)}
    FROM unnest(${ids}::text[], ${people}::text[]) AS t(i, u)`;

  const link = pageLink('docs');
  const payload = (username) => ({
    id: ids[people.indexOf(username)],
    title: clean(title, 200),
    body: clean(body, 500),
    level: urgent || priority === 'highest' ? 'urgent' : 'normal',
    tag: `doc-${docId}`,
    url: `./#/d/${docId}`,
  });

  try {
    if (loud.length) await sendToMany(sql, loud, payload);
  } catch (error) {
    console.error('[documents] push failed:', String(error?.message || error).slice(0, 200));
  }

  // Only the person who has to act, and only if they have linked LINE.
  const payFor = [...new Set([].concat(actor || []).filter(Boolean))]
    .filter((u) => loud.includes(u));

  if (lineConfigured() && payFor.length) {
    try {
      const links = await sql`
        SELECT line_user_id, username FROM line_links WHERE username = ANY(${payFor})`;
      /**
       * A card, not a paragraph.
       *
       * The old message put the title, the reason and a raw URL in one block
       * of grey text, which on a phone is the hardest possible way to read
       * "this is waiting for you". The card leads with what happened and puts
       * the two things a person can do next under their thumb.
       */
      const deep = link ? `${link.replace(/#\/docs$/, '')}#/d/${docId}` : null;
      const card = flex(`${clean(title, 120)} — ${clean(body, 120)}`, listBubble({
        title: clean(title, 200),
        subtitle: clean(body, 500),
        rows: [],
        empty: null,
        link: deep,
        actions: [{
          label: 'ดูเอกสาร', style: 'primary',
          data: `doc:open:${docId}`, say: 'ขอดูเอกสารนี้',
        }],
      }), ['เอกสาร', 'เอกสารทั้งหมด', 'จบ']);

      for (const row of links) {
        await linePush(row.line_user_id, card).catch(() => {});
        // Counted, because this one is billed.
        await sql`INSERT INTO line_charges (username, kind) VALUES (${row.username}, 'document')`;
      }
    } catch (error) {
      console.error('[documents] LINE failed:', String(error?.message || error).slice(0, 200));
    }
  }
  return { told: people.length, lineTo: payFor.length };
}

/** Everyone who watches every document. */
const secretaries = async (sql) => {
  const rows = await sql`
    SELECT DISTINCT u.username FROM users u
    LEFT JOIN user_departments d ON d.username = u.username
    WHERE u.active = true AND u.suspended = false
      AND (u.department = 'secretariat' OR d.department = 'secretariat')`;
  return rows.map((r) => r.username);
};

const PRIORITY_TH = { highest: 'ด่วนที่สุด', high: 'ด่วน', medium: '', low: '' };
const urgencyTag = (priority) => (PRIORITY_TH[priority] ? `[${PRIORITY_TH[priority]}] ` : '');

const note = (sql, docId, kind, username, detail = '', meta = {}) => {
  const actor = meta.actor !== undefined ? meta.actor : (username || null);
  const ip = meta.ip !== undefined ? meta.ip : (meta.request ? clientIp(meta.request) : null);
  const ua = meta.userAgent !== undefined
    ? meta.userAgent
    : (meta.request ? (clean(meta.request.headers?.get?.('user-agent'), 256) || null) : null);
  return sql`
    INSERT INTO doc_events (id, doc_id, kind, username, detail, actor, ip, user_agent)
    VALUES (${newId('ev')}, ${docId}, ${kind}, ${username}, ${clean(detail, 1000)}, ${actor}, ${ip}, ${ua})`;
};

// ---------------------------------------------------------------------------
// Acting on it
// ---------------------------------------------------------------------------

async function loadFor(sql, id) {
  const [doc] = await sql`SELECT * FROM documents WHERE id = ${id}`;
  if (!doc) return null;
  const steps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${id} ORDER BY position`;
  return { doc, steps };
}

async function precheckDocument(sql, me, body, request = null) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;

  if (!canPrecheckDocument(me, doc, steps)) return json({ error: 'NOT_ALLOWED' }, 403);

  const precheckNote = clean(body.note, 1000);
  const [updated] = await sql`
    UPDATE documents
       SET prechecked_by = ${me.username},
           prechecked_at = now(),
           precheck_note = ${precheckNote},
           updated_at = now()
     WHERE id = ${doc.id}
     RETURNING prechecked_by, prechecked_at, precheck_note`;

  await note(sql, doc.id, 'prechecked', me.username, precheckNote, { request });

  const waiting = pendingStep(steps) ||
    [...steps].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).find((s) => s.state === 'active') || null;
  const assisted = new Set(assistingPrincipals(me, 'documents'));
  const targets = [
    waiting && waiting.role !== 'external' && waiting.username && assisted.has(waiting.username)
      ? waiting.username
      : null,
    doc.on_behalf_of && assisted.has(doc.on_behalf_of) ? doc.on_behalf_of : null,
  ].filter((u) => u && u !== me.username);

  if (targets.length) {
    const actorName = me.display_name || me.nickname || me.username;
    const bodyText = [
      `${actorName} ตรวจทานเอกสารเบื้องต้นแล้ว พร้อมให้คุณพิจารณา/ลงนาม`,
      precheckNote ? `หมายเหตุ: ${precheckNote}` : '',
      doc.doc_number ? `เลขที่ ${doc.doc_number}` : '',
    ].filter(Boolean).join(' · ');

    await tellPeople(sql, {
      usernames: targets,
      docId: doc.id,
      priority: doc.priority,
      category: 'desk',
      title: `${urgencyTag(doc.priority)}เลขาตรวจทานเอกสารแล้ว: ${doc.title}`,
      body: bodyText,
    });
  }

  return json({
    ok: true,
    id: doc.id,
    stage: doc.stage,
    precheckedBy: updated?.prechecked_by || me.username,
    precheckedAt: updated?.prechecked_at || new Date().toISOString(),
    precheckNote: updated?.precheck_note ?? precheckNote,
    waitingOn: waiting ? waiting.username : null,
  });
}

async function approve(sql, me, body, request = null) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;

  const delegatedOwners = await delegatesOf(sql, me.username);
  if (!canAct(me, doc, steps, delegatedOwners)) {
    /**
     * Named in this chain, but the step waiting is somebody else's and they
     * have not authorised you — pressing would put THEIR signature on the
     * letter. Said plainly, with whose step it is, rather than "not your turn".
     */
    if (isSomeoneElsesStep(me, doc, steps, delegatedOwners)) {
      return json({ error: 'NOT_YOUR_STEP', who: pendingStep(steps)?.username || null }, 403);
    }
    return json({ error: 'NOT_YOUR_TURN' }, 403);
  }
  const step = pendingStep(steps);
  const standingIn = step.username !== me.username;

  /**
   * Approving without signing.
   *
   * A department head may want their approval recorded without their signature
   * appearing on the letter — they are agreeing to it, not putting their name
   * on its face. The approval is logged either way; only the stamp is dropped.
   * A step that was never a signing step cannot be turned into one here.
   */
  const withoutSignature = body.withoutSignature === true;
  const willSign = step.signs !== false && !withoutSignature;

  /**
   * A signing role must actually have a signature on file.
   *
   * Checked before anything is written, so a head without one is told to set
   * it up rather than the document advancing with an empty box where their
   * name should be.
   */
  /**
   * Whose signature goes on: the person the step names. Always.
   *
   * It used to be the presser's own, on the reasoning that the letter should
   * show who actually approved it. That was wrong, and the letters showed why
   * — the NAME is printed under the box by whoever wrote the letter, so one
   * admin pressing for four ประธานฝ่าย produced four different names with the
   * same signature drawn over each of them. A letter cannot say
   * "(นายปรเมศวร์ เอื้อวุฒิเกริก)" above somebody else's handwriting.
   *
   * Who really pressed is recorded, in `acted_by` and in the history, which
   * is where that fact belongs. A standing authorisation (?do=delegates) no
   * longer decides the image — it is the owner saying in advance that this
   * person may act for them, and the history says whether there was one.
   */
  const signer = step.username;
  const standing = standingIn && delegatedOwners.includes(step.username);

  let signature = null;
  let stepInlinePng = null;
  let storeDrawnSignature = null;
  if (willSign && signsPdf(step.role)) {
    const [row] = await sql`SELECT png FROM signatures WHERE username = ${signer}`;
    signature = toBuffer(row?.png);
    // Inline pad for internal approver signing without a previously saved signature (D4).
    if (!signature && !standingIn && body.signaturePng) {
      const gotPng = fromBase64(body.signaturePng, MAX_PNG);
      if (gotPng.error) return json({ error: gotPng.error }, 400);
      const problem = signaturePngProblem(gotPng.buffer);
      if (problem) return json({ error: problem }, 400);
      signature = gotPng.buffer;
      if (body.saveSignature !== false) {
        // Kept until the approval itself has gone through: a press that loses
        // the race below leaves nothing of itself behind.
        const dim = pngSize(gotPng.buffer);
        storeDrawnSignature = () => sql`
          INSERT INTO signatures (username, png, width, height, updated_at)
          VALUES (${me.username}, ${gotPng.buffer}, ${dim.width || 0}, ${dim.height || 0}, now())
          ON CONFLICT (username) DO UPDATE
            SET png = EXCLUDED.png, width = EXCLUDED.width, height = EXCLUDED.height, updated_at = now()`;
      } else {
        stepInlinePng = gotPng.buffer;
      }
    }
    // No falling back to the presser's own — that is the bug this fixes. The
    // named person has to have saved a signature before anybody signs for them.
    if (!signature) return json({ error: 'NO_SIGNATURE', who: signer }, 400);
  }

  /**
   * Only the press that actually moves the step from waiting wins.
   *
   * Two people in the chain pressing at the same moment both passed the
   * checks above against the same snapshot; without the guard both would
   * "approve", and everything after this — the number, the Drive copy, the
   * next external signer's emailed link, the notices — would happen twice,
   * the second invitation overwriting the first person's link.
   */
  const claimed = await sql`
    UPDATE doc_steps SET state = 'approved', acted_at = now(), signs = ${willSign},
      acted_by = ${standingIn ? me.username : null},
      signed_by = ${willSign ? signer : null},
      ext_sig_png = COALESCE(${stepInlinePng}, ext_sig_png),
      comment = ${clean(body.comment, 1000)}
    WHERE id = ${step.id} AND state = 'waiting'
      AND EXISTS (SELECT 1 FROM documents WHERE id = ${doc.id} AND stage = 'approving')
    RETURNING id`;
  if (!claimed.length) return json({ error: 'ALREADY_DONE' }, 409);
  if (storeDrawnSignature) await storeDrawnSignature();

  const after = await sql`SELECT * FROM doc_steps WHERE doc_id = ${doc.id} ORDER BY position`;
  const next = pendingStep(after);
  const stage = next ? (isSendingRole(next.role) ? 'secretary' : 'approving') : 'done';
  await sql`
    UPDATE documents SET stage = ${stage === 'done' ? 'done' : stage}, updated_at = now(),
      finished_at = ${stage === 'done' ? new Date().toISOString() : null}
    WHERE id = ${doc.id}`;

  /**
   * The history carries who pressed and under what authority, because the
   * signature itself can no longer tell you — it is always the step owner's.
   */
  const standIn = standingIn
    ? `ดำเนินการแทน ${step.username}${standing ? ' (ได้รับมอบอำนาจไว้ล่วงหน้า)' : ''}`
    : '';
  const eventKind = withoutSignature
    ? 'approved_no_sign'
    : (willSign && signsPdf(step.role) ? 'signed' : 'approved');
  await note(sql, doc.id, eventKind, me.username,
    [clean(body.comment, 1000), standIn].filter(Boolean).join(' · '), { request });
  if (standingIn) {
    await note(sql, doc.id, 'acted_for', me.username, standIn, { request });
  }
  if (next) {
    await note(sql, doc.id, 'sent_to_step', null,
      `${ROLE_TH[next.role] || next.role}: ${next.role === 'external' ? (next.ext_name || next.ext_email) : (next.username || '')}`,
      { actor: 'system' });
  }
  const stamped = await rebuildSigned(sql, doc.id, after);

  let numbering = null;
  if (next && isSendingRole(next.role)) {
    /**
     * The number is taken when the letter is submitted, so by now it normally
     * exists and only its สถานะ needs moving on. The retry is for the day the
     * spreadsheet was unreachable at submission: a letter that is signed and
     * ready to go must not be the one without a number.
     */
    if (doc.doc_number) {
      await updateRegisterStatus({
        tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.secretary,
      });
    } else {
      numbering = await issueNumber(sql, doc);
    }
  }

  // Send straight to Google Drive as soon as all signatures are complete.
  // If no sending step remains (`stage === 'done'`), purge the DB copy right
  // away too; if waiting on secretary/sender, keep local bytes until `send`
  // so `move-mark` can still adjust a signature before the letter goes out.
  let archived = null;
  if (stage === 'done' || stage === 'secretary') {
    archived = await archiveDocument(sql, doc.id, { purge: stage === 'done' }).catch(() => null);
  }

  const watchers = await secretaries(sql);
  if (next && next.role === 'external') {
    const [uploader] = await sql`SELECT * FROM users WHERE username = ${doc.created_by}`;
    await issueExternalInvite(sql, doc, next, uploader || me);
    await tellPeople(sql, {
      usernames: [doc.created_by, doc.on_behalf_of, ...watchers],
      docId: doc.id,
      priority: doc.priority,
      title: `${urgencyTag(doc.priority)}ส่งคำเชิญผู้ลงนามภายนอก: ${doc.title}`,
      body: `ส่งอีเมลให้ ${next.ext_name} (${next.ext_email}) ลงนามแล้ว`,
    });
  } else if (next) {
    const nextAssistants = await notifyAssistantsOf(sql, next.username, 'documents');
    await tellPeople(sql, {
      usernames: [next.username, ...nextAssistants, ...watchers],
      actor: next.username,
      docId: doc.id,
      priority: doc.priority,
      title: `${urgencyTag(doc.priority)}${isSendingRole(next.role) ? 'เอกสารพร้อมส่ง' : 'เอกสารรออนุมัติ'}: ${doc.title}`,
      body: isSendingRole(next.role)
        ? [
            'ลงนามครบแล้ว',
            doc.doc_number || numbering?.number ? `เลขที่ ${doc.doc_number || numbering.number}` : '',
            next.role === 'sender' ? 'ส่งให้ผู้รับแล้วกดยืนยันในระบบ' : 'รอเลขานุการส่งให้ผู้รับ',
            next.role === 'secretary' && doc.recipient_email ? `ส่งไปที่ ${doc.recipient_email}` : '',
            next.role === 'secretary' && doc.internal_unit ? 'หน่วยงานภายในจุฬาฯ' : '',
          ].filter(Boolean).join(' · ')
        : `${me.display_name || me.username} ${clean(step.role, 20) === 'secretaryCheck' ? 'ตรวจเอกสารแล้ว' : 'อนุมัติแล้ว'} ถึงคิวของคุณ`,
    });
  } else {
    const oboAssistants = doc.on_behalf_of
      ? await notifyAssistantsOf(sql, doc.on_behalf_of, 'documents')
      : [];
    await tellPeople(sql, {
      usernames: [doc.created_by, doc.on_behalf_of, ...oboAssistants, ...watchers],
      docId: doc.id,
      priority: doc.priority,
      title: `เอกสารอนุมัติครบแล้ว: ${doc.title}`,
      body: 'ลงนามครบทุกขั้นแล้ว',
    });
  }

  return json({
    ok: true,
    stage,
    signaturesPlaced: stamped.placed.length,
    couldNotPlace: stamped.skipped,
    waitingOn: next ? next.username : null,
    numbering,
    archived,
  });
}

/**
 * Takes the next number for this document's ฝ่าย and writes its row.
 *
 * The register is the committee's own spreadsheet and the master for the
 * numbering; this only ever adds a line to it. The responsible person is the
 * uploader, by their full name, because that is who the recipient will ask
 * about the letter.
 */
async function issueNumber(sql, doc, status = REGISTER_STATUS.secretary) {
  const [uploader] = await sql`
    SELECT full_name, display_name, username FROM users WHERE username = ${doc.created_by}`;
  const [principal] = doc.on_behalf_of
    ? await sql`SELECT full_name, display_name, username FROM users WHERE username = ${doc.on_behalf_of}`
    : [];
  const dept = departmentByKey(doc.department);

  const result = await registerDocument({
    department: dept ? dept.th : null,
    unit: doc.unit || null,
    title: doc.title,
    status,
    responsible: uploader?.full_name || principal?.full_name || uploader?.display_name || doc.created_by,
    sql,
  });

  if (result.ok) {
    await sql`
      UPDATE documents SET doc_number = ${result.number}, doc_tab = ${result.tab},
                           doc_code = ${result.code}, numbered_at = now()
      WHERE id = ${doc.id}`;
    await note(sql, doc.id, 'numbered', null, result.number);
  } else {
    await note(sql, doc.id, 'number_failed', null, result.reason || 'unknown');
  }
  return result;
}

/**
 * Moves a signature that has already been stamped onto the letter.
 *
 * Nothing about the approval is touched — not its state, not its time, not
 * who gave it. Only the rectangle the signature is drawn into changes, and
 * the signed copy is rebuilt from the untouched original, so the letter ends
 * up exactly as it would have if the box had been in the right place from the
 * start. See canMoveMark for who is allowed to do this and when.
 */
async function moveMark(sql, me, body) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;

  const stepId = clean(body.stepId, 64);
  const step = steps.find((s) => s.id === stepId);
  if (!step) return json({ error: 'NO_SUCH_STEP' }, 404);
  if (!canMoveMark(me, doc, step)) return json({ error: 'NOT_ALLOWED' }, 403);

  const [orig] = await sql`
    SELECT pages FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'original'`;
  if (!orig) return json({ error: 'NO_ORIGINAL' }, 410);
  const pages = Math.max(1, Math.round(Number(orig.pages) || 1));

  /**
   * The boxes as they now are, clamped onto the page.
   *
   * A box is a fraction of the sheet, so anything outside 0…1 would be drawn
   * off the paper. The interface already keeps them inside; this is the
   * server refusing to store what it could not stamp.
   */
  const span = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v)));
  const marks = (Array.isArray(body.marks) ? body.marks : [])
    .filter((m) => m && Number.isFinite(Number(m.x)) && Number.isFinite(Number(m.y)) &&
      Number.isFinite(Number(m.w)) && Number.isFinite(Number(m.h)))
    // Three boxes a page on a long letter signed on every page is well past
    // the twenty this used to stop at, and the boxes past it simply vanished.
    .slice(0, 400)
    .map((m) => {
      const w = span(m.w, 0.01, 1);
      const h = span(m.h, 0.01, 1);
      return {
        page: Math.max(1, Math.round(Number(m.page) || 1)),
        x: span(m.x, 0, 1 - w), y: span(m.y, 0, 1 - h), w, h,
        kind: cleanKind(m.kind),
      };
    });

  if (!marks.length) return json({ error: 'MARK_REQUIRED' }, 400);
  if (marks.some((m) => m.page > pages)) return json({ error: 'MARK_OFF_PAGE', pages }, 400);

  await sql`DELETE FROM doc_boxes WHERE step_id = ${step.id}`;
  for (const m of marks) {
    await sql`
      INSERT INTO doc_boxes (id, step_id, page, x, y, w, h, kind)
      VALUES (${newId('box')}, ${step.id}, ${m.page}, ${m.x}, ${m.y}, ${m.w}, ${m.h}, ${m.kind})`;
  }
  // The inline copy of the first box, kept in step with the table for the
  // sake of anything still reading the older shape.
  const first = marks[0];
  await sql`
    UPDATE doc_steps SET page = ${first.page}, x = ${first.x}, y = ${first.y},
                         w = ${first.w}, h = ${first.h}
    WHERE id = ${step.id}`;

  const after = await sql`SELECT * FROM doc_steps WHERE doc_id = ${doc.id} ORDER BY position`;
  const stamped = await rebuildSigned(sql, doc.id, after);
  await sql`UPDATE documents SET updated_at = now() WHERE id = ${doc.id}`;

  const owner = step.signed_by || step.username;
  await note(sql, doc.id, 'mark_moved', me.username,
    owner === me.username ? '' : `ลายเซ็นของ ${owner}`);
  if (doc.drive_file_id && doc.stage === 'secretary') {
    await archiveDocument(sql, doc.id, { purge: false, force: true }).catch(() => null);
  }

  /**
   * The owner of the signature is told when somebody else moves it.
   *
   * It is their name on the page; being able to fix a box without re-running
   * the chain should not mean it can be fixed behind their back.
   */
  if (owner !== me.username) {
    await tellPeople(sql, {
      usernames: [owner],
      actor: me.username,
      docId: doc.id,
      priority: 'low',
      title: `ย้ายตำแหน่งลายเซ็น: ${doc.title}`,
      body: `${me.display_name || me.username} ย้ายตำแหน่งลายเซ็นของคุณบนเอกสารนี้`,
    });
  }

  return json({ ok: true, marks, signaturesPlaced: stamped.placed.length });
}

/**
 * Brings a rejected letter back, with the corrected file.
 *
 * Everything about the letter survived the ตีกลับ except the PDF itself — the
 * chain, who had already approved, and the exact rectangle each signature sits
 * in are all still on record. So reviving is: put the corrected file in, stamp
 * the signatures that were already given back onto it, and hand the letter to
 * the person who sent it back. See canRevive for who may, and why the
 * rejecting step is the one that has to look again.
 */
async function revive(sql, me, body) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  if (!canRevive(me, doc, steps)) return json({ error: 'NOT_ALLOWED' }, 403);

  const got = await resolvePdfInput(sql, me, body);
  if (got.error) return json({ error: got.error, limit: got.limit, size: got.size }, got.status || 400);
  const pages = got.pages;

  /**
   * The corrected letter has to be at least as long as the old one where
   * signatures were placed, or a signature would be stamped onto a page that
   * is not there. Said before anything is written, with the page in question,
   * rather than silently dropping somebody's name off the letter.
   */
  const marks = steps.length
    ? await sql`SELECT step_id, page FROM doc_boxes WHERE step_id = ANY(${steps.map((s) => s.id)})`
    : [];
  const highest = Math.max(
    0,
    ...marks.map((m) => Number(m.page) || 1),
    ...steps.filter((s) => s.x !== null && s.x !== undefined).map((s) => Number(s.page) || 1),
  );
  if (highest > pages) return json({ error: 'MARK_OFF_PAGE', pages, needs: highest }, 400);

  /**
   * The letter is claimed first, by moving it off ตีกลับ to a holding stage
   * only if it is still ตีกลับ — one statement, so two people reviving the
   * same letter at once cannot both put a file in: the second is told it has
   * already been done. Nobody can act on a letter in that stage (see canAct
   * and canRevive), so the steps and the file can be put right underneath it,
   * and if anything below fails the letter goes back to ตีกลับ to be tried
   * again rather than being left half-revived.
   */
  const bounced = steps.filter((s) => s.state === 'rejected');
  /**
   * Keeping the earlier signatures rests on one thing: the person who said no
   * is somebody else, and they look at the correction before it goes on. That
   * holds when the step's own person (or an outside signer) sent it back. It
   * does not when the writer — or whoever is reviving it — sent it back
   * themselves, for example from their own sending step after every signature
   * was in: they would be swapping the content under signatures nobody
   * re-read. Then the approvals are taken back as with ?do=replace.
   */
  const uploaders = [doc.created_by, doc.on_behalf_of, me.username].filter(Boolean);
  const reviewedElsewhere = bounced.length > 0 && bounced.every((s) =>
    s.role === 'external' ||
    (s.username && !uploaders.includes(s.username) && (!s.acted_by || s.acted_by === s.username)));

  const claimedDoc = await sql`
    UPDATE documents SET stage = 'reviving', updated_at = now()
    WHERE id = ${doc.id} AND stage = 'rejected'
    RETURNING id`;
  if (!claimedDoc.length) return json({ error: 'ALREADY_DONE' }, 409);

  let after;
  let stamped;
  let next;
  let stage;
  let reset = [];
  try {
    reset = reviewedElsewhere
      ? []
      : await resetApprovalsAfterSwap(sql, steps.filter((s) => s.state !== 'rejected'), me.username);
    /**
     * The step that said no goes back to waiting, and nothing before it moves.
     *
     * Its reason stays in the letter's history — that is the record of what
     * was wrong — but the step itself is clean again, because it is a question
     * that has not been answered about the file that is now there.
     */
    if (bounced.length) {
      await sql`
        UPDATE doc_steps SET state = 'waiting', acted_at = NULL, acted_by = NULL,
                             signed_by = NULL, comment = ''
        WHERE id = ANY(${bounced.map((s) => s.id)}) AND state = 'rejected'`;
    }

    const origSha = sha256Buffer(got.buffer);
    await sql`
      INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, sha256, updated_at)
      VALUES (${doc.id}, 'original', ${got.buffer}, ${got.buffer.length}, ${pages}, ${origSha}, now())
      ON CONFLICT (doc_id, kind) DO UPDATE
        SET bytes = EXCLUDED.bytes, byte_size = EXCLUDED.byte_size,
            pages = EXCLUDED.pages, sha256 = EXCLUDED.sha256, updated_at = now()`;

    after = await sql`SELECT * FROM doc_steps WHERE doc_id = ${doc.id} ORDER BY position`;
    // The signatures already given, put back on the new file from the record.
    stamped = await rebuildSigned(sql, doc.id, after);

    next = pendingStep(after);
    stage = next ? (isSendingRole(next.role) ? 'secretary' : 'approving') : 'done';
    /**
     * Any Drive copy on record is of the letter as it was before it was sent
     * back (a ตีกลับ from before reject started forgetting it). It is not this
     * file, so it is forgotten and the corrected letter archived on its own.
     */
    await sql`
      UPDATE documents SET stage = ${stage}, updated_at = now(),
        finished_at = ${stage === 'done' ? new Date().toISOString() : null},
        drive_file_id = NULL, drive_url = NULL, archived_at = NULL, drive_sha256 = NULL, drive_public = FALSE
      WHERE id = ${doc.id} AND stage = 'reviving'`;
  } catch (error) {
    await sql`UPDATE documents SET stage = 'rejected' WHERE id = ${doc.id} AND stage = 'reviving'`
      .catch(() => {});
    throw error;
  }
  if (reset.length) {
    await note(sql, doc.id, 'replaced', me.username,
      `การอนุมัติเดิมถูกยกเลิก ต้องอนุมัติไฟล์ใหม่อีกครั้ง: ${reset.map((s) => s.username || s.ext_name || s.ext_email).filter(Boolean).join(', ')}`);
  }

  await note(sql, doc.id, 'revived', me.username, clean(body.comment, 1000));

  /**
   * A number that was already handed out is still this letter's number, so the
   * book is put back to where the letter actually is rather than left saying
   * ตีกลับ for a letter that is being signed again.
   */
  if (doc.doc_number) {
    await updateRegisterStatus({
      tab: doc.doc_tab, number: doc.doc_number,
      status: stage === 'secretary' ? REGISTER_STATUS.secretary : REGISTER_STATUS.approving,
    });
  }

  const restored = after.filter((s) => s.state === 'approved' && s.signs !== false).map((s) => s.username).filter(Boolean);
  const watchers = await secretaries(sql);
  if (next && next.role === 'external') {
    const [uploader] = await sql`SELECT * FROM users WHERE username = ${doc.created_by}`;
    await issueExternalInvite(sql, doc, next, uploader || me);
  }
  const nextAssistants = next && next.role !== 'external' && next.username
    ? await notifyAssistantsOf(sql, next.username, 'documents')
    : [];
  const oboAssistants = doc.on_behalf_of
    ? await notifyAssistantsOf(sql, doc.on_behalf_of, 'documents')
    : [];
  await tellPeople(sql, {
    usernames: [
      doc.created_by,
      doc.on_behalf_of,
      next && next.role !== 'external' ? next.username : null,
      ...nextAssistants,
      ...oboAssistants,
      ...restored,
      ...reset.map((s) => s.username).filter(Boolean),
      ...watchers,
    ],
    actor: next && next.role !== 'external' ? next.username : null,
    docId: doc.id,
    priority: doc.priority,
    title: `เอกสารถูกแก้ไขและส่งกลับเข้าสาย: ${doc.title}`,
    body: `${me.display_name || me.username} อัปโหลดไฟล์ที่แก้แล้ว` +
      (stamped.placed.length ? ` · ประทับลายเซ็นเดิม ${stamped.placed.length} จุดกลับให้แล้ว` : ''),
  });

  return json({
    ok: true, pages, stage,
    signaturesRestored: stamped.placed.length,
    couldNotPlace: stamped.skipped,
    approvalsReset: reset.map((s) => s.username || s.ext_email || null),
    waitingOn: next ? next.username : null,
  });
}

/**
 * Rebuilds the signed PDF from the untouched original.
 *
 * Every time, from scratch, using exactly the approvals recorded right now.
 * Stamping incrementally onto the previous signed copy would mean a mistake
 * could never be undone, and an approval that was reversed would leave its
 * signature behind in the file.
 */
async function rebuildSigned(sql, docId, steps) {
  const [orig] = await sql`SELECT bytes, sha256, pages FROM doc_files WHERE doc_id = ${docId} AND kind = 'original'`;
  const original = toBuffer(orig?.bytes);
  if (!original) return { placed: [], skipped: [{ reason: 'NO_ORIGINAL' }] };
  const originalSha256 = orig?.sha256 || sha256Buffer(original);
  if (!orig?.sha256) {
    await sql`UPDATE doc_files SET sha256 = ${originalSha256} WHERE doc_id = ${docId} AND kind = 'original'`;
  }

  /**
   * Whose signature goes on, and where.
   *
   * `signs` rather than the role: an approver may have chosen to approve
   * without stamping, and the author signs without approving anything. A step
   * can own several boxes, so each one becomes its own mark.
   */
  const signing = steps.filter((s) => s.state === 'approved' && s.signs !== false);
  const marks = [];
  for (const step of signing) {
    const isExt = step.role === 'external';
    const owner = isExt ? (step.ext_name || step.ext_email || 'external') : (step.signed_by || step.signedBy || step.username);
    // External signers' PNG (and internal one-off inline pad PNG) lives on the step row only.
    let png = toBuffer(step.ext_sig_png);
    if (!png && !isExt && owner) {
      const [row] = await sql`SELECT png FROM signatures WHERE username = ${owner}`;
      png = toBuffer(row?.png);
    }
    const [prof] = (!isExt && owner)
      ? await sql`SELECT full_name, display_name, position FROM users WHERE username = ${owner}`
      : [];

    const boxes = await sql`SELECT page, x, y, w, h, kind FROM doc_boxes WHERE step_id = ${step.id}`;
    const spots = boxes.length
      ? boxes
      : (step.x === null || step.x === undefined
        ? []
        : [{ page: step.page, x: step.x, y: step.y, w: step.w, h: step.h, kind: 'signature' }]);

    for (const spot of spots) {
      const kind = cleanKind(spot.kind);
      if ((kind === 'signature' || kind === 'initials') && !png) continue;
      marks.push({
        username: owner,
        page: spot.page,
        x: Number(spot.x), y: Number(spot.y), w: Number(spot.w), h: Number(spot.h),
        kind,
        png,
        actedAt: step.acted_at || new Date(),
        fullName: isExt ? (step.ext_name || '') : (prof?.full_name || prof?.display_name || owner || ''),
        displayName: isExt ? (step.ext_name || step.ext_email || '') : (prof?.display_name || owner || ''),
        position: isExt ? (step.ext_position || '') : (prof?.position || ''),
      });
    }
  }

  const approvalSteps = steps.filter((s) => !isSendingRole(s.role));
  const chainComplete = approvalSteps.length > 0 && approvalSteps.every((s) => s.state === 'approved');
  if (!marks.length && !chainComplete) return { placed: [], skipped: [] };

  const out = marks.length
    ? await stampSignatures(original, marks)
    : { bytes: original, placed: [], skipped: [], pages: Number(orig?.pages || 1) };

  /**
   * The signed letter is the letter and nothing else.
   *
   * The ประวัติการลงนาม page used to be bolted onto the end of it, so every
   * letter that went out carried a page of SHA-256 hashes and IP addresses
   * the recipient had no use for. It is now its own PDF, built on request
   * (?file=audit) from the same events — see auditTrailFile.
   */
  const finalBytes = out.bytes;
  const finalPages = out.pages;
  if (chainComplete) {
    const [doc] = await sql`SELECT stage FROM documents WHERE id = ${docId}`;
    if (doc && doc.stage !== 'rejected') {
      const existingCompleted = await sql`
        SELECT 1 FROM doc_events WHERE doc_id = ${docId} AND kind = 'completed' LIMIT 1`;
      if (!existingCompleted.length) {
        await note(sql, docId, 'completed', null, 'ลงนามครบทุกขั้นตอนแล้ว', { actor: 'system' });
      }
    }
  }

  const finalSha = sha256Buffer(finalBytes);
  await sql`
    INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, sha256, updated_at)
    VALUES (${docId}, 'signed', ${finalBytes}, ${finalBytes.length}, ${finalPages}, ${finalSha}, now())
    ON CONFLICT (doc_id, kind) DO UPDATE
      SET bytes = EXCLUDED.bytes, byte_size = EXCLUDED.byte_size,
          pages = EXCLUDED.pages, sha256 = EXCLUDED.sha256, updated_at = now()`;
  return { ...out, bytes: finalBytes, pages: finalPages, sha256: finalSha };
}

async function reject(sql, me, body, request = null) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  /**
   * Whoever the document is sitting with may send it back — including
   * เลขานุการ, who until now could only post it. They are the last pair of
   * eyes on a letter before it leaves the university, and they were the ones
   * finding the mistakes with no way to say so.
   */
  const delegatedOwners = await delegatesOf(sql, me.username);
  if (!canBounce(me, doc, steps, delegatedOwners)) return json({ error: 'NOT_YOUR_TURN' }, 403);

  const comment = clean(body.comment, 1000);
  if (!comment) return json({ error: 'REASON_REQUIRED' }, 400);

  const step = pendingStep(steps);
  const standingIn = Boolean(step && step.username && step.username !== me.username);
  /**
   * The same guard as approve: a letter somebody else has just approved,
   * sent or sent back cannot also be sent back by this press.
   */
  if (step) {
    const claimed = await sql`
      UPDATE doc_steps SET state = 'rejected', acted_at = now(), comment = ${comment},
                acted_by = ${standingIn ? me.username : null}
              WHERE id = ${step.id} AND state = 'waiting'
                AND EXISTS (SELECT 1 FROM documents WHERE id = ${doc.id}
                            AND stage = ${doc.stage} AND sent_at IS NULL)
              RETURNING id`;
    if (!claimed.length) return json({ error: 'ALREADY_DONE' }, 409);
  }
  /**
   * A Drive copy made at the secretary stage is of the file being thrown
   * away. Forgotten here, so the corrected letter is archived afresh when it
   * goes — otherwise send would see a Drive file already recorded, skip the
   * upload, and purge the only copy of the letter that was actually sent.
   */
  const stopped = await sql`
    UPDATE documents SET stage = 'rejected', updated_at = now(),
                         drive_file_id = NULL, drive_url = NULL, archived_at = NULL,
                         drive_sha256 = NULL, drive_public = FALSE
    WHERE id = ${doc.id} AND stage <> 'rejected' AND stage <> 'sent' AND sent_at IS NULL
    RETURNING id`;
  if (!stopped.length) {
    // Somebody else moved the letter first; the step goes back as it was.
    if (step) {
      await sql`UPDATE doc_steps SET state = 'waiting', acted_at = NULL, acted_by = NULL, comment = ''
                WHERE id = ${step.id} AND state = 'rejected'`;
    }
    return json({ error: 'ALREADY_DONE' }, 409);
  }
  await note(sql, doc.id, 'rejected', me.username, comment, { request });
  if (standingIn) {
    await note(sql, doc.id, 'acted_for', me.username, `ตีกลับแทน ${step.username}`, { request });
  }

  /**
   * The file goes, the reason stays.
   *
   * A rejected document is dead — keeping the PDF only occupies space and
   * leaves a copy of something nobody approved. But the record and the reason
   * are what the uploader needs to fix it and what the committee needs to
   * remember, so those are kept for good. Deleting both would answer "why?"
   * with silence.
   */
  /**
   * The Word original stays, when there is one. It is the whole point of
   * attaching it: a letter comes back to be corrected, and the person
   * correcting it needs the file they can actually edit. It is small, it is
   * their own draft, and it goes when the document does.
   */
  await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id} AND kind <> 'source'`;
  const [keptSource] = await sql`SELECT file_name FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source'`;
  await note(sql, doc.id, 'files_removed', null, keptSource
    ? `ลบไฟล์ PDF ออกจากระบบแล้ว เก็บไฟล์ต้นฉบับ (${keptSource.file_name}) ไว้ให้แก้ไข`
    : 'ลบไฟล์ออกจากระบบแล้ว เก็บเฉพาะประวัติและเหตุผล');

  /**
   * A number is only issued once every signature is in, so a rejection
   * normally happens before there is anything in the register. If one was
   * issued — a document sent back after it reached the secretary — the row
   * stays and says so, because a number that has been handed out cannot be
   * quietly taken back out of the book.
   */
  if (doc.doc_number) {
    await updateRegisterStatus({
      tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.rejected,
    });
  }

  /**
   * The reason travels with the notice. A bare "rejected" would send the
   * uploader hunting for someone to ask, which is the whole problem this is
   * meant to solve.
   */
  const watchers = await secretaries(sql);
  const oboAssistants = doc.on_behalf_of
    ? await notifyAssistantsOf(sql, doc.on_behalf_of, 'documents')
    : [];
  await tellPeople(sql, {
    usernames: [doc.created_by, doc.on_behalf_of, ...oboAssistants, ...watchers],
    actor: doc.created_by,
    docId: doc.id,
    priority: doc.priority,
    urgent: true,
    title: `เอกสารถูกตีกลับ: ${doc.title}`,
    body: `${me.display_name || me.username}: ${comment}`,
  });

  return json({ ok: true, stage: 'rejected', uploader: doc.created_by, comment });
}

/**
 * Approvals given on a file that has since been swapped, taken back.
 *
 * A signature is agreement to the words on the page it was given for. When the
 * page changes, re-stamping that signature onto the new content would have it
 * say yes to something its owner never read — so every approval except the
 * one belonging to whoever is putting the new file in goes back to waiting,
 * its stamp comes off at the next rebuild, and the chain picks up again from
 * the earliest of them. Returns the steps that were reset.
 */
async function resetApprovalsAfterSwap(sql, steps, keepUsername) {
  const toReset = (steps || []).filter((s) =>
    s.state === 'approved' && !(keepUsername && s.username === keepUsername));
  if (!toReset.length) return [];
  /**
   * `signs` goes back to whether the step has a box at all: approve() turns
   * it off for an "approve without signing", and that choice was about the
   * old file, not this one.
   */
  await sql`
    UPDATE doc_steps SET state = 'waiting', acted_at = NULL, acted_by = NULL,
           signed_by = NULL, comment = '', ext_sig_png = NULL, token_hash = NULL,
           signs = (x IS NOT NULL OR EXISTS (SELECT 1 FROM doc_boxes b WHERE b.step_id = doc_steps.id))
     WHERE id = ANY(${toReset.map((s) => s.id)})`;
  return toReset;
}

/**
 * A corrected file, put in place without restarting the whole chain.
 *
 * This is the alternative to rejecting: a head who spots a typo fixes it
 * rather than bouncing the letter back to the uploader. But nobody else's
 * signature is carried over onto the new content — anyone who had already
 * approved is put back to waiting and told, because what they approved is no
 * longer what is on the page (see resetApprovalsAfterSwap). Only the person
 * replacing keeps their own approval: putting the file in is their agreement
 * to it.
 */
async function replaceFile(sql, me, body, request = null) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  if (!canReplaceFile(me, doc, steps)) return json({ error: 'NOT_ALLOWED' }, 403);

  const got = await resolvePdfInput(sql, me, body);
  if (got.error) return json({ error: got.error, limit: got.limit, size: got.size }, got.status || 400);
  const pages = got.pages;

  const offPage = steps.filter((s) => s.x !== null && s.page > pages);
  if (offPage.length) return json({ error: 'MARK_OFF_PAGE', pages }, 400);

  const origSha = sha256Buffer(got.buffer);
  await sql`
    INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, sha256, updated_at)
    VALUES (${doc.id}, 'original', ${got.buffer}, ${got.buffer.length}, ${pages}, ${origSha}, now())
    ON CONFLICT (doc_id, kind) DO UPDATE
      SET bytes = EXCLUDED.bytes, byte_size = EXCLUDED.byte_size,
          pages = EXCLUDED.pages, sha256 = EXCLUDED.sha256, updated_at = now()`;

  const reset = await resetApprovalsAfterSwap(sql, steps, me.username);
  const after = reset.length
    ? await sql`SELECT * FROM doc_steps WHERE doc_id = ${doc.id} ORDER BY position`
    : steps;

  const waiting = pendingStep(after);
  const standingIn = Boolean(
    waiting && waiting.username && waiting.username !== me.username &&
    canAssistPrincipal(me, waiting.username, 'documents'),
  );
  if (standingIn) {
    await sql`UPDATE doc_steps SET acted_by = ${me.username} WHERE id = ${waiting.id}`;
  }

  const stamped = await rebuildSigned(sql, doc.id, after);
  await sql`UPDATE documents SET updated_at = now() WHERE id = ${doc.id}`;
  const resetNames = reset.map((s) => s.username || s.ext_name || s.ext_email).filter(Boolean);
  await note(sql, doc.id, 'replaced', me.username,
    [
      clean(body.comment, 1000),
      standingIn ? `ดำเนินการแทน ${waiting.username}` : '',
      resetNames.length ? `การอนุมัติเดิมถูกยกเลิก ต้องอนุมัติไฟล์ใหม่อีกครั้ง: ${resetNames.join(', ')}` : '',
    ].filter(Boolean).join(' · '),
    { request });
  if (reset.length && waiting) {
    await note(sql, doc.id, 'sent_to_step', null,
      `${ROLE_TH[waiting.role] || waiting.role}: ${waiting.role === 'external' ? (waiting.ext_name || waiting.ext_email) : (waiting.username || '')}`,
      { actor: 'system' });
  }

  // An outside signer whose turn it is again needs a fresh link to the new file.
  if (reset.length && waiting && waiting.role === 'external') {
    const [uploader] = await sql`SELECT * FROM users WHERE username = ${doc.created_by}`;
    await issueExternalInvite(sql, doc, waiting, uploader || me);
  }

  const resetUsers = reset.map((s) => s.username).filter(Boolean);
  const watchers = await secretaries(sql);
  const waitingAssistants = waiting?.username
    ? await notifyAssistantsOf(sql, waiting.username, 'documents')
    : [];
  await tellPeople(sql, {
    usernames: [
      doc.created_by,
      doc.on_behalf_of,
      ...resetUsers,
      waiting?.username,
      ...waitingAssistants,
      ...watchers,
    ],
    actor: waiting?.username,
    docId: doc.id,
    priority: doc.priority,
    title: `เอกสารถูกแก้ไข: ${doc.title}`,
    body: `${me.display_name || me.username} อัปโหลดไฟล์ใหม่แทน` +
      (resetUsers.length ? ' · การอนุมัติเดิมถูกยกเลิก กรุณาตรวจและอนุมัติไฟล์ใหม่อีกครั้ง' : ''),
  });

  return json({
    ok: true, pages, restamped: stamped.placed.length,
    reset: reset.map((s) => s.username || s.ext_email || null),
    waitingOn: waiting ? (waiting.username || waiting.ext_email || null) : null,
  });
}

/**
 * Attaching, replacing or removing the editable original after the fact.
 *
 * Same permission as replacing the PDF: anybody named in the chain, and the
 * writer while nothing has been signed. A letter that is sent back for a
 * correction is the commonest reason to want this, so it stays available on
 * a rejected document too.
 */
async function putSourceFile(sql, me, body) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  const bounced = doc.stage === 'rejected' &&
    (doc.created_by === me.username || doc.on_behalf_of === me.username);
  if (!canReplaceFile(me, doc, steps) && !bounced) return json({ error: 'NOT_ALLOWED' }, 403);

  if (body.remove) {
    await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source'`;
    await note(sql, doc.id, 'source_removed', me.username, '');
    return json({ ok: true, source: null });
  }

  const source = readSource(body.source);
  if (source.none) return json({ error: 'EMPTY_FILE' }, 400);
  if (source.error) return json({ error: source.error, limit: source.limit, size: source.size }, 400);

  await putSource(sql, doc.id, source);
  await sql`UPDATE documents SET updated_at = now() WHERE id = ${doc.id}`;
  await note(sql, doc.id, 'source_added', me.username, source.name);
  return json({ ok: true, source: { name: source.name, size: source.buffer.length } });
}

/**
 * A big Word file, in pieces.
 *
 * Vercel refuses a request body over about 4.5 MB, and base64 adds a third,
 * so a five-megabyte .docx cannot arrive in one piece however the limits are
 * written. It arrives in pieces instead, appended to one staging row in the
 * order the browser sends them — `bytes = bytes || …` is Postgres appending
 * to a BYTEA, which keeps the assembly in the database rather than in the
 * memory of a function that may not be the same function next time.
 *
 * The pieces land under kind 'source-part' and only become the real 'source'
 * when the last one arrives, so an upload that is interrupted leaves a stub
 * nothing reads instead of half a document somebody might open.
 */
async function putSourcePart(sql, me, body) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  const bounced = doc.stage === 'rejected' &&
    (doc.created_by === me.username || doc.on_behalf_of === me.username);
  const writing = (doc.created_by === me.username || doc.on_behalf_of === me.username) &&
    doc.stage === 'draft';
  if (!canReplaceFile(me, doc, steps) && !bounced && !writing) {
    return json({ error: 'NOT_ALLOWED' }, 403);
  }

  const name = clean(body.name, 200) || 'document.docx';
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (!SOURCE_EXTS.includes(ext)) return json({ error: 'NOT_A_DOC' }, 400);

  const part = Number(body.part);
  const parts = Number(body.parts);
  if (!Number.isInteger(part) || !Number.isInteger(parts) ||
      part < 0 || parts < 1 || part >= parts || parts > 16) {
    return json({ error: 'BAD_PART' }, 400);
  }

  const piece = fromBase64(body.data, MAX_PART);
  if (piece.error) {
    return json({ error: piece.error === 'FILE_TOO_BIG' ? 'PART_TOO_BIG' : piece.error }, 400);
  }

  if (part === 0) {
    // A fresh upload starts clean, so an abandoned one cannot be built on.
    await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source-part'`;
    await sql`
      INSERT INTO doc_files (doc_id, kind, bytes, byte_size, pages, file_name, mime, updated_at)
      VALUES (${doc.id}, 'source-part', ${piece.buffer}, ${piece.buffer.length}, 0,
              ${name}, ${SOURCE_TYPES[ext]}, now())`;
  } else {
    const [stub] = await sql`
      SELECT byte_size FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source-part'`;
    if (!stub) return json({ error: 'UPLOAD_LOST' }, 409);
    if (Number(stub.byte_size) + piece.buffer.length > MAX_SOURCE) {
      await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source-part'`;
      return json({ error: 'SOURCE_TOO_BIG', limit: MAX_SOURCE }, 400);
    }
    await sql`
      UPDATE doc_files
         SET bytes = bytes || ${piece.buffer}::bytea,
             byte_size = byte_size + ${piece.buffer.length},
             file_name = ${name}, updated_at = now()
       WHERE doc_id = ${doc.id} AND kind = 'source-part'`;
  }

  if (part < parts - 1) return json({ ok: true, part, parts, done: false });

  // The last piece: the staging row becomes the file itself.
  const [whole] = await sql`
    SELECT byte_size FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source-part'`;
  await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source'`;
  await sql`
    UPDATE doc_files SET kind = 'source', updated_at = now()
     WHERE doc_id = ${doc.id} AND kind = 'source-part'`;
  await sql`UPDATE documents SET updated_at = now() WHERE id = ${doc.id}`;
  await note(sql, doc.id, 'source_added', me.username, name);
  return json({ ok: true, done: true, source: { name, size: Number(whole?.byte_size || 0) } });
}

/**
 * Receives one slice of a large PDF (up to 10 MB total) and appends it in
 * Postgres so the upload survives stateless serverless hops without exceeding
 * Vercel's 4.5 MB request body ceiling.
 */
async function putPdfPart(sql, me, body) {
  const uploadId = clean(body.uploadId, 80);
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(uploadId)) return json({ error: 'BAD_PART' }, 400);

  const part = Number(body.part);
  const parts = Number(body.parts);
  if (!Number.isInteger(part) || !Number.isInteger(parts) ||
      part < 0 || parts < 1 || part >= parts || parts > 16) {
    return json({ error: 'BAD_PART' }, 400);
  }

  const totalSize = Number(body.totalSize || 0);
  if (totalSize > MAX_PDF) return json({ error: 'FILE_TOO_BIG', size: totalSize, limit: MAX_PDF }, 400);

  const piece = fromBase64(body.data, MAX_PART);
  if (piece.error) {
    return json({ error: piece.error === 'FILE_TOO_BIG' ? 'PART_TOO_BIG' : piece.error }, 400);
  }

  if (part === 0) {
    if (!looksLikePdf(piece.buffer)) return json({ error: 'NOT_A_PDF' }, 400);
    const [existing] = await sql`SELECT username FROM doc_upload_parts WHERE upload_id = ${uploadId}`;
    if (existing && existing.username !== me.username) return json({ error: 'NOT_ALLOWED' }, 403);
    await sql`
      INSERT INTO doc_upload_parts (upload_id, username, bytes, byte_size, total_size, created_at)
      VALUES (${uploadId}, ${me.username}, ${piece.buffer}, ${piece.buffer.length}, ${Math.max(piece.buffer.length, Math.round(totalSize))}, now())
      ON CONFLICT (upload_id) DO UPDATE SET
        bytes = EXCLUDED.bytes, byte_size = EXCLUDED.byte_size,
        total_size = EXCLUDED.total_size, created_at = now()`;
    return json({ ok: true, uploadId, part, parts, size: piece.buffer.length, done: part === parts - 1 });
  }

  const [stub] = await sql`
    SELECT username, byte_size FROM doc_upload_parts WHERE upload_id = ${uploadId}`;
  if (!stub) return json({ error: 'UPLOAD_LOST' }, 409);
  if (stub.username !== me.username) return json({ error: 'NOT_ALLOWED' }, 403);

  const nextSize = Number(stub.byte_size) + piece.buffer.length;
  if (nextSize > MAX_PDF) {
    await sql`DELETE FROM doc_upload_parts WHERE upload_id = ${uploadId}`;
    return json({ error: 'FILE_TOO_BIG', size: nextSize, limit: MAX_PDF }, 400);
  }

  await sql`
    UPDATE doc_upload_parts
       SET bytes = bytes || ${piece.buffer}::bytea,
           byte_size = byte_size + ${piece.buffer.length}
     WHERE upload_id = ${uploadId}`;
  return json({ ok: true, uploadId, part, parts, size: nextSize, done: part === parts - 1 });
}

/**
 * Resolves a PDF from either an inline base64 payload or a staged chunked
 * upload (`uploadId`), always re-verifying size, %PDF- magic bytes, and
 * pdf-lib readability (explicitly rejecting password-encrypted PDFs).
 */
async function resolvePdfInput(sql, me, body) {
  let buffer = null;
  const uploadId = clean(body.uploadId, 80);
  if (uploadId) {
    const [row] = await sql`
      SELECT username, bytes, byte_size FROM doc_upload_parts WHERE upload_id = ${uploadId}`;
    if (!row) return { error: 'UPLOAD_LOST', status: 409 };
    if (row.username !== me.username) return { error: 'NOT_ALLOWED', status: 403 };
    buffer = toBuffer(row.bytes);
    await sql`DELETE FROM doc_upload_parts WHERE upload_id = ${uploadId}`;
    if (!buffer || !buffer.length) return { error: 'EMPTY_FILE', status: 400 };
    if (buffer.length > MAX_PDF) return { error: 'FILE_TOO_BIG', size: buffer.length, limit: MAX_PDF, status: 400 };
  } else {
    const got = fromBase64(body.pdf, MAX_PDF);
    if (got.error) return { error: got.error, limit: got.limit, size: got.size, status: 400 };
    buffer = got.buffer;
  }

  if (!looksLikePdf(buffer)) return { error: 'NOT_A_PDF', status: 400 };
  const inspected = await inspectPdf(buffer);
  if (!inspected.ok) return { error: inspected.error, status: 400 };
  return { buffer, pages: inspected.pages };
}

/**
 * Who may sign as me, and who I may sign for.
 *
 * Set up once rather than per letter: a ประธานฝ่าย going abroad authorises
 * their รองประธาน and every letter that reaches their step for the next
 * fortnight can be signed with their signature by that one person. Only the
 * owner of a signature can hand it out, and only to somebody with an active
 * account.
 */
async function listDelegates(sql, me) {
  const mine = await sql`
    SELECT delegate, note, created_at FROM signature_delegates
    WHERE owner = ${me.username} ORDER BY created_at`;
  const forOthers = await sql`
    SELECT owner, created_at FROM signature_delegates
    WHERE delegate = ${me.username} ORDER BY created_at`;
  return json({
    delegates: mine.map((r) => ({ username: r.delegate, note: r.note || '', since: r.created_at })),
    actingFor: forOthers.map((r) => ({ username: r.owner, since: r.created_at })),
  });
}

async function setDelegates(sql, me, body) {
  const wanted = (Array.isArray(body.delegates) ? body.delegates : [])
    .map((u) => clean(u, 64))
    .filter((u) => u && u !== me.username);
  if (wanted.length > 5) return json({ error: 'TOO_MANY_DELEGATES' }, 400);

  if (wanted.length) {
    const live = await sql`
      SELECT username FROM users
      WHERE username = ANY(${wanted}) AND active = true AND suspended = false`;
    if (live.length !== new Set(wanted).size) return json({ error: 'NO_SUCH_USER' }, 400);
  }

  await sql`DELETE FROM signature_delegates WHERE owner = ${me.username}
            AND delegate <> ALL(${wanted.length ? wanted : ['']})`;
  for (const delegate of new Set(wanted)) {
    await sql`
      INSERT INTO signature_delegates (owner, delegate, note)
      VALUES (${me.username}, ${delegate}, ${clean(body.note, 200)})
      ON CONFLICT (owner, delegate) DO NOTHING`;
  }
  return listDelegates(sql, me);
}

async function markSent(sql, me, body) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;

  if (doc.stage === 'rejected') return json({ error: 'WAS_REJECTED' }, 400);
  const step = pendingStep(steps);
  /**
   * Whoever the last step names does the sending — เลขานุการ, or the writer
   * when they chose to send it themselves. A head secretary may still stand
   * in for a secretary who is away.
   */
  if (!canSend(me, doc, steps)) {
    if (step && !isSendingRole(step.role)) return json({ error: 'STILL_WAITING', on: step.username }, 400);
    return json({ error: 'NOT_ALLOWED' }, 403);
  }

  /**
   * The sending step is the last one, so completing it and sending are one
   * act — and only one press of ส่งแล้ว gets to do it. The letter is claimed
   * first, by moving it to sent only if it is not sent (or sent back)
   * already, so a double press or two secretaries at once cannot both
   * archive, purge and announce it.
   */
  if (step) {
    // The step is claimed first, as approve and reject claim it, so a
    // ส่งแล้ว and a ตีกลับ pressed together cannot both go through.
    const claimedStep = await sql`
      UPDATE doc_steps SET state = 'approved', acted_at = now()
      WHERE id = ${step.id} AND state = 'waiting'
        AND EXISTS (SELECT 1 FROM documents WHERE id = ${doc.id}
                    AND stage = ${doc.stage} AND sent_at IS NULL)
      RETURNING id`;
    if (!claimedStep.length) return json({ error: 'ALREADY_SENT' }, 409);
  }
  const claimed = await sql`
    UPDATE documents SET stage = 'sent', sent_at = now(), sent_by = ${me.username},
                         finished_at = COALESCE(finished_at, now()), updated_at = now()
    WHERE id = ${doc.id} AND sent_at IS NULL AND stage <> 'sent' AND stage <> 'rejected'
    RETURNING id`;
  if (!claimed.length) {
    if (step) {
      await sql`UPDATE doc_steps SET state = 'waiting', acted_at = NULL
                WHERE id = ${step.id} AND state = 'approved'`;
    }
    return json({ error: 'ALREADY_SENT' }, 409);
  }
  await note(sql, doc.id, 'sent', me.username, clean(body.to || doc.recipient, 200));

  // The register's สถานะ follows the document. Best effort, like the rest of
  // the spreadsheet work: a letter that has gone out has gone out.
  const registered = await updateRegisterStatus({
    tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.sent,
  });

  // Archive to Google Drive and purge the DB copy immediately (no 3-day wait).
  const archived = await archiveDocument(sql, doc.id, { purge: true }).catch(() => null);

  // Nobody needs telling what they themselves just did, so a writer who sent
  // their own letter gets no notice; the secretaries watching still do.
  const oboAssistants = doc.on_behalf_of
    ? await notifyAssistantsOf(sql, doc.on_behalf_of, 'documents')
    : [];
  await tellPeople(sql, {
    usernames: [
      doc.created_by === me.username ? null : doc.created_by,
      doc.on_behalf_of === me.username ? null : doc.on_behalf_of,
      ...oboAssistants.filter((u) => u !== me.username),
      ...(await secretaries(sql)),
    ],
    docId: doc.id,
    priority: doc.priority,
    title: `ส่งเอกสารแล้ว: ${doc.title}`,
    body: `${me.display_name || me.username} ส่งให้ ${clean(body.to || doc.recipient, 120) || 'ผู้รับ'} เรียบร้อย` +
      (doc.doc_number ? ` · เลขที่ ${doc.doc_number}` : ''),
  });

  return json({ ok: true, stage: 'sent', number: doc.doc_number || null, registered, archived });
}


// ---------------------------------------------------------------------------
// Secretaries
// ---------------------------------------------------------------------------

/** How new documents are shared out, and the department mapping behind it. */
async function secretaryRule(sql) {
  const [row] = await sql`SELECT value FROM meta WHERE key = 'doc_secretary_mode'`;
  const prefs = await sql`SELECT department, username FROM secretary_prefs`;
  const byDepartment = {};
  for (const p of prefs) byDepartment[p.department] = p.username;
  return { mode: row?.value === 'department' ? 'department' : 'random', byDepartment };
}

async function listSecretaries(sql, me) {
  const people = asPeople(await rosterFor(sql));
  const secs = people.filter((p) => isSecretary(p));
  const rule = await secretaryRule(sql);

  return json({
    mayManage: canManageSecretaries(me),
    amHead: isHeadSecretary(me),
    mode: rule.mode,
    byDepartment: rule.byDepartment,
    secretaries: secs.map((p) => ({
      username: p.username,
      displayName: p.display_name,
      fullName: p.full_name || null,
      nickname: p.nickname,
      position: p.position,
      isHead: Boolean(p.is_head),
    })),
    // Anyone who could be brought in, for the "add somebody" picker.
    candidates: people
      .filter((p) => !isSecretary(p))
      .map((p) => ({ username: p.username, displayName: p.display_name, position: p.position })),
  });
}

/**
 * Bringing a secretary in, letting one go, and setting how documents are shared.
 *
 * Restricted to the head secretaries and the admins. Being an ordinary
 * secretary means watching every document, which is exactly why an ordinary
 * secretary must not be able to appoint more of them.
 */
async function changeSecretaries(sql, me, body) {
  if (!canManageSecretaries(me)) return json({ error: 'NOT_ALLOWED' }, 403);

  const touched = [];

  if (body.add) {
    const [person] = await sql`
      SELECT username FROM users WHERE username = ${clean(body.add, 64)} AND active = true`;
    if (!person) return json({ error: 'NO_SUCH_USER' }, 400);
    await sql`INSERT INTO user_departments (username, department)
              VALUES (${person.username}, 'secretariat') ON CONFLICT DO NOTHING`;
    // Somebody with no teamspace at all would otherwise be a secretary with
    // nowhere to file their own work.
    await sql`UPDATE users SET department = 'secretariat', updated_at = now()
              WHERE username = ${person.username} AND department IS NULL`;
    touched.push(person.username);
  }

  if (body.remove) {
    const target = clean(body.remove, 64);
    const people = asPeople(await rosterFor(sql));
    const left = people.filter((p) => isSecretary(p) && p.username !== target);
    // Removing the last secretary would leave every document with nowhere to
    // finish, so the last one cannot be removed.
    if (!left.length) return json({ error: 'LAST_SECRETARY' }, 400);
    await sql`DELETE FROM user_departments
              WHERE username = ${target} AND department = 'secretariat'`;
    await sql`DELETE FROM secretary_prefs WHERE username = ${target}`;

    /**
     * The home teamspace counts as being in the secretariat too, so clearing
     * only the grant would leave somebody who had been "removed" still seeing
     * every document. It moves to whatever else they have, or to nothing.
     */
    const rest = await sql`
      SELECT department FROM user_departments WHERE username = ${target} LIMIT 1`;
    await sql`UPDATE users SET department = ${rest[0]?.department ?? null}, updated_at = now()
              WHERE username = ${target} AND department = 'secretariat'`;
    touched.push(target);
  }

  /**
   * Whoever was moved is written back to the roster sheet, for the same reason
   * the admin page does it: the hourly sync reads that sheet, and a change it
   * has never heard of is a change that quietly disappears. If Google cannot
   * be reached the person is pinned instead, which holds the change here.
   */
  for (const username of touched) {
    const [row] = await sql`SELECT all_departments FROM users WHERE username = ${username}`;
    const keys = (await sql`SELECT department FROM user_departments WHERE username = ${username}`)
      .map((d) => d.department);
    const labels = row.all_departments ? ['All'] : keys.map((k) => departmentByKey(k)?.th || k);
    // Departments only: nobody's access level changed here.
    const wrote = await writeAccess(username, null, labels);
    await sql`UPDATE users SET depts_pinned = ${!wrote.ok} WHERE username = ${username}`;
  }

  if (body.mode === 'random' || body.mode === 'department') {
    await sql`INSERT INTO meta (key, value) VALUES ('doc_secretary_mode', ${body.mode})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }

  if (body.byDepartment && typeof body.byDepartment === 'object') {
    for (const [dept, username] of Object.entries(body.byDepartment)) {
      if (!isDepartment(dept)) continue;
      if (!username) {
        await sql`DELETE FROM secretary_prefs WHERE department = ${dept}`;
        continue;
      }
      await sql`
        INSERT INTO secretary_prefs (department, username, set_by, updated_at)
        VALUES (${dept}, ${clean(username, 64)}, ${me.username}, now())
        ON CONFLICT (department) DO UPDATE
          SET username = EXCLUDED.username, set_by = EXCLUDED.set_by, updated_at = now()`;
    }
  }

  return listSecretaries(sql, me);
}

/**
 * Moving a document to a different secretary.
 *
 * Only while it is still with them — once a document is sent, who handled it
 * is history and must not be rewritten.
 */
async function reassignSecretary(sql, me, body) {
  if (!canManageSecretaries(me)) return json({ error: 'NOT_ALLOWED' }, 403);
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  if (doc.stage === 'sent') return json({ error: 'ALREADY_SENT' }, 400);

  const step = steps.find((s) => s.role === 'secretary');
  if (!step) return json({ error: 'NO_SECRETARY_STEP' }, 400);
  if (step.state !== 'waiting') return json({ error: 'ALREADY_ACTED' }, 400);

  const people = asPeople(await rosterFor(sql));
  const target = people.find((p) => p.username === clean(body.username, 64) && isSecretary(p));
  if (!target) return json({ error: 'NOT_A_SECRETARY' }, 400);

  const before = step.username;
  await sql`UPDATE doc_steps SET username = ${target.username} WHERE id = ${step.id}`;
  await note(sql, doc.id, 'reassigned', me.username, `${before} → ${target.username}`);

  const targetAssistants = await notifyAssistantsOf(sql, target.username, 'documents');
  await tellPeople(sql, {
    usernames: [target.username, ...targetAssistants],
    actor: target.username,
    docId: doc.id,
    priority: doc.priority,
    title: `เอกสารถูกมอบหมายให้คุณ: ${doc.title}`,
    body: `${me.display_name || me.username} มอบหมายให้คุณดูแลเอกสารนี้`,
  });

  return json({ ok: true, secretary: target.username, was: before });
}

/**
 * Pushes the roster's full names into the register's รายชื่อผู้รับผิดชอบ lists.
 *
 * One tab per ฝ่าย and unit, each getting the people who belong to it. This is
 * the other half of "link the names to the sheet and the web system": the
 * register stops being a place where everybody types their name differently,
 * and starts being a list picked from the same roster the app uses.
 *
 * Deliberately a button rather than something that runs on every change: it is
 * forty-odd writes to somebody else's spreadsheet, and doing that every time a
 * person edits their profile would be rude to the sheet and slow for them.
 */
async function syncNames(sql, me) {
  if (!canManageSecretaries(me)) return json({ error: 'NOT_ALLOWED' }, 403);
  if (!registerConfigured()) return json({ error: 'REGISTER_NOT_CONFIGURED' }, 400);

  const people = asPeople(await rosterFor(sql));
  const withNames = people.filter((p) => p.full_name);

  const done = [];
  const missed = [];

  // Every section that has somebody in it, then every department.
  const units = new Map();
  for (const person of withNames) {
    const key = `${person.department || ''}|${person.unit || ''}`;
    if (!units.has(key)) units.set(key, []);
    units.get(key).push(person.full_name);
  }

  for (const [key, names] of units) {
    const [department, unit] = key.split('|');
    const dept = departmentByKey(department);
    const result = await writeNames({
      department: dept ? dept.th : null,
      unit: unit || null,
      names,
    });
    if (result.ok) done.push({ tab: result.tab, listed: result.listed });
    else missed.push({ department: dept ? dept.th : department, unit, reason: result.reason });
  }

  return json({
    ok: true,
    written: done,
    missed,
    withoutFullName: people.filter((p) => !p.full_name).map((p) => p.username),
  });
}

// ---------------------------------------------------------------------------
// Throwing one away
// ---------------------------------------------------------------------------

/**
 * Deleting a document outright.
 *
 * Everything goes — the file, the chain, the history — because the uploader
 * asking for it back means it should never have been sent. The row cascades,
 * so no orphaned steps or events survive.
 */
async function removeDocument(sql, me, id) {
  const found = await loadFor(sql, id);
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;

  if (!canDeleteDocument(me, doc, steps)) {
    // Naming the reason matters: "somebody already signed it" is a different
    // problem from "this was never yours".
    const mine = (doc.created_by === me.username);
    return json({ error: mine ? 'ALREADY_ACTED_ON' : 'NOT_ALLOWED' }, 403);
  }

  const watchers = await secretaries(sql);
  await sql`DELETE FROM documents WHERE id = ${id}`;
  await tellPeople(sql, {
    usernames: [doc.on_behalf_of === me.username ? null : doc.on_behalf_of, ...watchers],
    docId: id,
    priority: doc.priority,
    title: `เอกสารถูกยกเลิก: ${doc.title}`,
    body: `${me.display_name || me.username} ยกเลิกเอกสารนี้`,
  });
  return json({ ok: true, deleted: true });
}

export default withNode(handler);
/**
 * The two actions the LINE bot needs.
 *
 * Exported rather than reimplemented so a signature given in a chat goes
 * through exactly the same permission checks, the same stamping and the same
 * notifications as one given on the website. There is one approval path in
 * this app, not two that have to be kept in step.
 */
export const approveDocument = (sql, me, id) => approve(sql, me, { id });
export const rejectDocument = (sql, me, id, comment) => reject(sql, me, { id, comment });

// ---------------------------------------------------------------------------
// External signers by email (D1–D5)
// ---------------------------------------------------------------------------

const EXT_TOKEN_DAYS = 14;
const sha256Hex = (value) => createHash('sha256').update(String(value || '')).digest('hex');
const escHtml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Public origin used in external signing email links. Configure via APP_ORIGIN. */
export function appOrigin() {
  return String(process.env.APP_ORIGIN || process.env.SITE_URL || 'https://task.chulafair.com')
    .replace(/\/+$/, '');
}

function clientIp(request) {
  const fwd = request?.headers?.get?.('x-forwarded-for') || '';
  if (fwd) return fwd.split(',')[0].trim().slice(0, 64);
  return (request?.headers?.get?.('x-real-ip') || 'local').trim().slice(0, 64);
}

/** Sliding 15-minute IP rate limit for unauthenticated external signing endpoints. */
async function checkExtRate(sql, request, bucket, limit) {
  const ip = clientIp(request);
  const [{ count }] = await sql`
    SELECT count(*)::int AS count FROM ext_rate_limits
    WHERE ip = ${ip} AND bucket = ${bucket}
      AND hit_at > now() - interval '15 minutes'`;
  if (count >= limit) return false;
  await sql`INSERT INTO ext_rate_limits (ip, bucket) VALUES (${ip}, ${bucket})`;
  return true;
}

/**
 * Generates a one-time 32-byte base64url token, stores ONLY its SHA-256 hash
 * on the external step with a 14-day expiry, and emails a bilingual signing
 * invitation (Thai first, English below).
 */
export async function issueExternalInvite(sql, doc, step, uploader, { isReminder = false } = {}) {
  const rawToken = randomBytes(32).toString('base64url');
  const hash = sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + EXT_TOKEN_DAYS * 86400 * 1000);

  await sql`
    UPDATE doc_steps
       SET token_hash = ${hash},
           token_expires_at = ${expiresAt.toISOString()},
           ext_reminded_at = ${isReminder ? new Date().toISOString() : null}
     WHERE id = ${step.id}`;

  const link = `${appOrigin()}/sign/${rawToken}`;
  const senderName = uploader?.full_name || uploader?.display_name || doc.created_by || 'ทีมงานจุฬาฯแฟร์';
  const deptInfo = doc.department ? departmentByKey(doc.department) : null;
  const senderDept = deptInfo ? deptInfo.th : (doc.department || '');
  const expTh = formatThaiDate(expiresAt);
  const expEn = expiresAt.toISOString().slice(0, 10);
  const subject = `${isReminder ? '[เตือนความจำ] ' : ''}ขอความกรุณาลงนาม: ${doc.title}`;
  const docNoLine = doc.doc_number ? `เลขที่เอกสาร: ${doc.doc_number}` : '';
  const docNoLineEn = doc.doc_number ? `Document No.: ${doc.doc_number}` : '';

  const text = [
    `เรียน ${step.ext_name || 'ผู้ลงนาม'}`,
    '',
    `${senderName}${senderDept ? ` (${senderDept})` : ''} ขอความกรุณาพิจารณาและลงนามในเอกสาร:`,
    `เรื่อง: ${doc.title}`,
    docNoLine,
    doc.note ? `หมายเหตุ: ${doc.note}` : '',
    '',
    `กรุณาเปิดลิงก์ด้านล่างเพื่อตรวจสอบและลงนาม (ไม่ต้องเข้าสู่ระบบ):`,
    link,
    '',
    `ลิงก์นี้ใช้ได้ครั้งเดียวและหมดอายุวันที่ ${expTh} · ห้ามส่งต่อให้ผู้อื่น`,
    'หากสงสัยความถูกต้อง กรุณาติดต่อผู้ส่งเอกสารโดยตรง',
    '',
    '------------------------------------------------------------',
    `Dear ${step.ext_name || 'Signer'},`,
    '',
    `${senderName}${deptInfo ? ` (${deptInfo.en})` : ''} has requested your signature on:`,
    `Title: ${doc.title}`,
    docNoLineEn,
    doc.note ? `Note: ${doc.note}` : '',
    '',
    `Review and sign (no login required):`,
    link,
    '',
    `This one-time link expires on ${expEn}. Please do not forward it.`,
  ].filter((l) => l !== null && l !== undefined).join('\n');

  const html = externalSignEmailHtml({
    isReminder,
    extName: step.ext_name,
    extPosition: step.ext_position,
    senderName,
    senderDept,
    title: doc.title,
    docNumber: doc.doc_number,
    note: doc.note,
    link,
    expTh,
    expEn,
  });

  const sent = await sendMail({ to: step.ext_email, subject, text, html });
  await note(sql, doc.id, 'email_sent', null,
    `${isReminder ? 'เตือนความจำ ' : ''}ส่งอีเมลถึง ${step.ext_name || ''} <${step.ext_email}>${sent.ok ? '' : ` (${sent.error})`}`);
  return { ok: sent.ok, error: sent.error || null, expiresAt: expiresAt.toISOString() };
}

/** Looks up a waiting external step by raw token hash and verifies it is currently actionable. */
async function resolveExternalToken(sql, request, rawToken) {
  const token = clean(rawToken, 160);
  if (!token || token.length < 16) {
    await checkExtRate(sql, request, 'fail', 15);
    return { error: 'EXT_INVALID', status: 404 };
  }
  const hash = sha256Hex(token);
  const [step] = await sql`SELECT * FROM doc_steps WHERE token_hash = ${hash} AND role = 'external'`;
  if (!step) {
    const okFail = await checkExtRate(sql, request, 'fail', 15);
    return { error: okFail ? 'EXT_INVALID' : 'TOO_MANY_ATTEMPTS', status: okFail ? 404 : 429 };
  }
  const [doc] = await sql`SELECT * FROM documents WHERE id = ${step.doc_id}`;
  if (!doc) return { error: 'EXT_INVALID', status: 404 };
  if (step.state !== 'waiting') return { error: 'EXT_USED', state: step.state, status: 410 };
  if (doc.stage === 'rejected' || doc.stage === 'sent' || doc.stage === 'done') {
    return { error: 'EXT_CLOSED', stage: doc.stage, status: 410 };
  }
  if (step.token_expires_at && new Date(step.token_expires_at).getTime() <= Date.now()) {
    await sql`UPDATE doc_steps SET token_hash = NULL WHERE id = ${step.id}`;
    await note(sql, doc.id, 'expired', null, `ลิงก์ลงนามของ ${step.ext_name || step.ext_email} หมดอายุแล้ว`);
    return { error: 'EXT_EXPIRED', status: 410 };
  }
  const steps = await sql`SELECT * FROM doc_steps WHERE doc_id = ${doc.id} ORDER BY position`;
  const cur = pendingStep(steps);
  if (!cur || cur.id !== step.id) return { error: 'EXT_NOT_READY', status: 409 };
  return { doc, step, steps };
}

async function extView(sql, request, rawToken) {
  if (!(await checkExtRate(sql, request, 'view', 60))) {
    return json({ error: 'TOO_MANY_ATTEMPTS' }, 429);
  }
  const found = await resolveExternalToken(sql, request, rawToken);
  if (found.error) return json({ error: found.error, state: found.state, stage: found.stage }, found.status);
  const { doc, step } = found;

  if (!step.viewed_at) {
    await sql`UPDATE doc_steps SET viewed_at = now() WHERE id = ${step.id} AND viewed_at IS NULL`;
    await note(sql, doc.id, 'viewed', null, `${step.ext_name || ''} <${step.ext_email}> เปิดดูเอกสาร`, {
      actor: `${step.ext_name || 'external'} <${step.ext_email || ''}>`,
      request,
    });
  }

  const boxes = await sql`SELECT page, x, y, w, h, kind FROM doc_boxes WHERE step_id = ${step.id}`;
  const [orig] = await sql`SELECT pages FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'original'`;
  const [uploader] = await sql`SELECT full_name, display_name FROM users WHERE username = ${doc.created_by}`;
  const dept = doc.department ? departmentByKey(doc.department) : null;

  return json({
    document: {
      title: doc.title,
      note: doc.note || '',
      recipient: doc.recipient || '',
      docNumber: doc.doc_number || null,
      department: dept ? dept.th : (doc.department || ''),
      departmentEn: dept ? dept.en : (doc.department || ''),
      uploaderName: uploader?.full_name || uploader?.display_name || '',
      pages: Number(orig?.pages || 1),
      createdAt: doc.created_at,
    },
    step: {
      extName: step.ext_name || '',
      extEmail: step.ext_email || '',
      extPosition: step.ext_position || '',
      signs: step.signs !== false,
      expiresAt: step.token_expires_at,
      marks: boxes.length
        ? boxes.map((b) => ({ page: b.page, x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h), kind: cleanKind(b.kind) }))
        : (step.x !== null ? [{ page: step.page, x: Number(step.x), y: Number(step.y), w: Number(step.w), h: Number(step.h), kind: 'signature' }] : []),
    },
  });
}

async function extFile(sql, request, rawToken) {
  if (!(await checkExtRate(sql, request, 'view', 60))) {
    return json({ error: 'TOO_MANY_ATTEMPTS' }, 429);
  }
  const found = await resolveExternalToken(sql, request, rawToken);
  if (found.error) return json({ error: found.error }, found.status);
  const { doc } = found;

  const rows = await sql`
    SELECT kind, bytes FROM doc_files WHERE doc_id = ${doc.id} AND kind IN ('signed', 'original')`;
  const signedRow = rows.find((r) => r.kind === 'signed');
  const origRow = rows.find((r) => r.kind === 'original');
  const buffer = toBuffer(signedRow?.bytes || origRow?.bytes);
  if (!buffer) return json({ error: 'NO_FILE' }, 404);

  return new Response(buffer, {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(buffer.length),
      'content-disposition': 'inline; filename="document.pdf"',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}

async function extAct(sql, request, body) {
  if (!(await checkExtRate(sql, request, 'act', 20))) {
    return json({ error: 'TOO_MANY_ATTEMPTS' }, 429);
  }
  const found = await resolveExternalToken(sql, request, body.token);
  if (found.error) return json({ error: found.error }, found.status);
  const { doc, step } = found;

  const decision = body.decision === 'reject' ? 'reject' : 'approve';
  const comment = clean(body.comment, 1000);
  const extLabel = `${step.ext_name || 'ผู้ลงนามภายนอก'} <${step.ext_email || ''}>`;

  if (decision === 'reject') {
    if (!comment) return json({ error: 'REASON_REQUIRED' }, 400);
    const claimed = await sql`
      UPDATE doc_steps
         SET state = 'rejected', acted_at = now(), comment = ${comment}, token_hash = NULL
       WHERE id = ${step.id} AND state = 'waiting' AND token_hash = ${step.token_hash}
       RETURNING id`;
    if (!claimed.length) return json({ error: 'EXT_USED' }, 410);
    // As in reject: a Drive copy of the file being thrown away is forgotten.
    await sql`UPDATE documents SET stage = 'rejected', updated_at = now(),
                                   drive_file_id = NULL, drive_url = NULL, archived_at = NULL,
                                   drive_sha256 = NULL, drive_public = FALSE
              WHERE id = ${doc.id}`;
    await note(sql, doc.id, 'rejected', null, `${extLabel}: ${comment}`, { actor: extLabel, request });

    await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id} AND kind <> 'source'`;
    const [keptSource] = await sql`SELECT file_name FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source'`;
    await note(sql, doc.id, 'files_removed', null, keptSource
      ? `ลบไฟล์ PDF ออกจากระบบแล้ว เก็บไฟล์ต้นฉบับ (${keptSource.file_name}) ไว้ให้แก้ไข`
      : 'ลบไฟล์ออกจากระบบแล้ว เก็บเฉพาะประวัติและเหตุผล');
    if (doc.doc_number) {
      await updateRegisterStatus({ tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.rejected });
    }
    const watchers = await secretaries(sql);
    const oboAssistants = doc.on_behalf_of
      ? await notifyAssistantsOf(sql, doc.on_behalf_of, 'documents')
      : [];
    await tellPeople(sql, {
      usernames: [doc.created_by, doc.on_behalf_of, ...oboAssistants, ...watchers],
      actor: doc.created_by,
      docId: doc.id,
      priority: doc.priority,
      title: `เอกสารถูกตีกลับโดยผู้ลงนามภายนอก: ${doc.title}`,
      body: `${step.ext_name || step.ext_email} ตีกลับ: ${comment}`,
    });
    return json({ ok: true, decision: 'rejected', stage: 'rejected' });
  }

  // Approve / sign
  if (body.consent !== true) return json({ error: 'CONSENT_REQUIRED' }, 400);
  const willSign = step.signs !== false;
  let sigPng = null;
  if (willSign) {
    const gotPng = fromBase64(body.signaturePng, MAX_PNG);
    if (gotPng.error) return json({ error: gotPng.error }, 400);
    const problem = signaturePngProblem(gotPng.buffer);
    if (problem) return json({ error: problem }, 400);
    sigPng = gotPng.buffer;
  }

  /**
   * Invalidate the token in the same statement that uses it, and only if it
   * is still the live one, so the link works exactly once even when it is
   * submitted twice at the same moment (a double tap, a retrying browser).
   */
  const claimed = await sql`
    UPDATE doc_steps
       SET state = 'approved', acted_at = now(), comment = ${comment},
           ext_sig_png = ${sigPng}, token_hash = NULL
     WHERE id = ${step.id} AND state = 'waiting' AND token_hash = ${step.token_hash}
     RETURNING id`;
  if (!claimed.length) return json({ error: 'EXT_USED' }, 410);

  const after = await sql`SELECT * FROM doc_steps WHERE doc_id = ${doc.id} ORDER BY position`;
  const next = pendingStep(after);
  const stage = next ? (isSendingRole(next.role) ? 'secretary' : 'approving') : 'done';
  await sql`
    UPDATE documents SET stage = ${stage}, updated_at = now(),
      finished_at = ${stage === 'done' ? new Date().toISOString() : null}
    WHERE id = ${doc.id}`;

  await note(sql, doc.id, willSign ? 'signed' : 'approved', null,
    [extLabel, comment].filter(Boolean).join(' · '), { actor: extLabel, request });
  if (next) {
    await note(sql, doc.id, 'sent_to_step', null,
      `${ROLE_TH[next.role] || next.role}: ${next.role === 'external' ? (next.ext_name || next.ext_email) : (next.username || '')}`,
      { actor: 'system' });
  }
  const stamped = await rebuildSigned(sql, doc.id, after);

  let numbering = null;
  if (next && isSendingRole(next.role)) {
    if (doc.doc_number) {
      await updateRegisterStatus({ tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.secretary });
    } else {
      numbering = await issueNumber(sql, doc);
    }
  }

  let archived = null;
  if (stage === 'done' || stage === 'secretary') {
    archived = await archiveDocument(sql, doc.id, { purge: stage === 'done' }).catch(() => null);
  }

  const watchers = await secretaries(sql);
  if (next && next.role === 'external') {
    const [uploader] = await sql`SELECT * FROM users WHERE username = ${doc.created_by}`;
    await issueExternalInvite(sql, doc, next, uploader);
    await tellPeople(sql, {
      usernames: [doc.created_by, doc.on_behalf_of, ...watchers],
      docId: doc.id,
      priority: doc.priority,
      title: `${urgencyTag(doc.priority)}ส่งคำเชิญผู้ลงนามภายนอก: ${doc.title}`,
      body: `${step.ext_name || step.ext_email} ลงนามแล้ว · ส่งอีเมลให้ ${next.ext_name} (${next.ext_email}) ต่อแล้ว`,
    });
  } else if (next) {
    const nextAssistants = await notifyAssistantsOf(sql, next.username, 'documents');
    await tellPeople(sql, {
      usernames: [next.username, ...nextAssistants, doc.created_by, doc.on_behalf_of, ...watchers],
      actor: next.username,
      docId: doc.id,
      priority: doc.priority,
      title: `${urgencyTag(doc.priority)}${isSendingRole(next.role) ? 'เอกสารพร้อมส่ง' : 'เอกสารรออนุมัติ'}: ${doc.title}`,
      body: isSendingRole(next.role)
        ? `ลงนามครบแล้ว${doc.doc_number || numbering?.number ? ` · เลขที่ ${doc.doc_number || numbering.number}` : ''}`
        : `${step.ext_name || step.ext_email} ลงนามแล้ว ถึงคิวของคุณ`,
    });
  } else {
    const oboAssistants = doc.on_behalf_of
      ? await notifyAssistantsOf(sql, doc.on_behalf_of, 'documents')
      : [];
    await tellPeople(sql, {
      usernames: [doc.created_by, doc.on_behalf_of, ...oboAssistants, ...watchers],
      docId: doc.id,
      priority: doc.priority,
      title: `ลงนามครบแล้ว: ${doc.title}`,
      body: `${step.ext_name || step.ext_email} ลงนามเรียบร้อย`,
    });
  }

  return json({ ok: true, decision: 'approved', stage, signaturesPlaced: stamped.placed.length, archived });
}

function canManageExternal(me, doc) {
  return doc.created_by === me.username ||
    Boolean(doc.on_behalf_of && (doc.on_behalf_of === me.username || canAssistPrincipal(me, doc.on_behalf_of, 'documents'))) ||
    isSecretary(me) || me.access === 'admin' || me.access === 'coadmin';
}

/**
 * Who may point an external step at a different inbox. The address is the
 * external signer's whole identity — the link goes there and the name printed
 * under the signature stays the same — so only the letter's own creator, the
 * principal it was written for, an admin or a co-admin may change it; not
 * every secretary or assistant who can resend.
 */
function canChangeExternalEmail(me, doc) {
  return doc.created_by === me.username ||
    Boolean(doc.on_behalf_of && doc.on_behalf_of === me.username) ||
    me.access === 'admin' || me.access === 'coadmin';
}

/**
 * Signing invitations and notices go from the verified domain to an address a
 * member typed, so they are rationed:
 *  - one resend per external step every EXT_RESEND_STEP_MINUTES, claimed with
 *    a conditional UPDATE on the step row so two presses at once cannot both
 *    win;
 *  - EXT_MAIL_PER_USER_HOUR external mails an hour per member across every
 *    letter (resends, and both mails an address change sends). Hits live in
 *    ext_rate_limits beside the signing page's IP limits, keyed `user:<name>`;
 *    cron clears anything over an hour old.
 * A send that fails at the provider gives its budget back, so an outage does
 * not lock anybody out; with mail not configured at all nothing is refunded.
 */
const EXT_RESEND_STEP_MINUTES = 15;
const EXT_MAIL_PER_USER_HOUR = 10;
const MAIL_NEVER_LEFT = new Set(['MAIL_REFUSED', 'MAIL_UNREACHABLE']);

async function takeUserMailBudget(sql, me, mails) {
  if (mails <= 0) return null;
  const key = `user:${me.username}`;
  const [{ count }] = await sql`
    SELECT count(*)::int AS count FROM ext_rate_limits
     WHERE ip = ${key} AND bucket = 'ext_mail' AND hit_at > now() - interval '1 hour'`;
  if (count + mails > EXT_MAIL_PER_USER_HOUR) return { error: 'TOO_MANY_RESENDS', limit: EXT_MAIL_PER_USER_HOUR };
  for (let i = 0; i < mails; i++) {
    await sql`INSERT INTO ext_rate_limits (ip, bucket) VALUES (${key}, 'ext_mail')`;
  }
  return null;
}

async function refundUserMail(sql, me) {
  await sql`
    DELETE FROM ext_rate_limits WHERE id = (
      SELECT id FROM ext_rate_limits WHERE ip = ${`user:${me.username}`} AND bucket = 'ext_mail'
       ORDER BY hit_at DESC LIMIT 1)`;
}

async function extResend(sql, me, body, request = null) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  if (!canManageExternal(me, doc)) return json({ error: 'NOT_ALLOWED' }, 403);
  if (doc.stage === 'rejected' || doc.stage === 'sent') return json({ error: 'ALREADY_SENT' }, 400);

  const step = steps.find((s) => s.id === clean(body.stepId, 64) && s.role === 'external');
  if (!step) return json({ error: 'NO_SUCH_STEP' }, 404);
  if (step.state !== 'waiting') return json({ error: 'ALREADY_ACTED' }, 400);
  if (pendingStep(steps)?.id !== step.id) return json({ error: 'EXT_NOT_READY' }, 409);

  const [claimed] = await sql`
    UPDATE doc_steps SET ext_resent_at = now()
     WHERE id = ${step.id}
       AND (ext_resent_at IS NULL OR ext_resent_at <= now() - make_interval(mins => ${EXT_RESEND_STEP_MINUTES}))
     RETURNING id`;
  if (!claimed) {
    const [row] = await sql`SELECT ext_resent_at FROM doc_steps WHERE id = ${step.id}`;
    const waitMs = new Date(row?.ext_resent_at || Date.now()).getTime() + EXT_RESEND_STEP_MINUTES * 60000 - Date.now();
    return json({ error: 'RESEND_TOO_SOON', waitMinutes: Math.max(1, Math.ceil(waitMs / 60000)) }, 429);
  }
  const giveBackStep = () => sql`UPDATE doc_steps SET ext_resent_at = ${step.ext_resent_at || null} WHERE id = ${step.id}`;
  const limited = await takeUserMailBudget(sql, me, 1);
  if (limited) {
    await giveBackStep();
    return json(limited, 429);
  }

  const [uploader] = await sql`SELECT * FROM users WHERE username = ${doc.created_by}`;
  const sent = await issueExternalInvite(sql, doc, step, uploader || me);
  if (!sent.ok && MAIL_NEVER_LEFT.has(sent.error)) {
    await giveBackStep();
    await refundUserMail(sql, me);
  }
  await note(sql, doc.id, 'resent', me.username, `ส่งลิงก์ใหม่ให้ ${step.ext_name} <${step.ext_email}>`, { request });
  return json({ ok: true, emailSent: sent.ok, mailError: sent.error, expiresAt: sent.expiresAt });
}

async function extUpdateEmail(sql, me, body, request = null) {
  const found = await loadFor(sql, clean(body.id, 64));
  if (!found) return json({ error: 'NO_SUCH_DOCUMENT' }, 404);
  const { doc, steps } = found;
  if (!canChangeExternalEmail(me, doc)) return json({ error: 'EXT_EMAIL_OWNER_ONLY' }, 403);
  if (doc.stage === 'rejected' || doc.stage === 'sent') return json({ error: 'ALREADY_SENT' }, 400);

  const step = steps.find((s) => s.id === clean(body.stepId, 64) && s.role === 'external');
  if (!step) return json({ error: 'NO_SUCH_STEP' }, 404);
  if (step.state !== 'waiting') return json({ error: 'ALREADY_ACTED' }, 400);

  const nextEmail = clean(body.email, 200);
  if (!EMAIL_RE.test(nextEmail)) return json({ error: 'BAD_EMAIL', bad: nextEmail }, 400);
  const oldEmail = step.ext_email;
  if (String(oldEmail || '').toLowerCase() === nextEmail.toLowerCase()) {
    return json({ ok: true, email: oldEmail, unchanged: true, emailSent: false, expiresAt: null });
  }

  /**
   * The old address is told only if a link ever went there: an address fixed
   * before its step came up was never mailed, and telling a mistyped stranger
   * about the letter would leak it to exactly the wrong person.
   */
  const isPending = pendingStep(steps)?.id === step.id;
  const notifyOld = Boolean(oldEmail) && (Boolean(step.token_hash) || Boolean(step.token_expires_at));
  const limited = await takeUserMailBudget(sql, me, (notifyOld ? 1 : 0) + (isPending ? 1 : 0));
  if (limited) return json(limited, 429);

  // Any link already sent to the old address dies with the change.
  await sql`
    UPDATE doc_steps SET ext_email = ${nextEmail}, viewed_at = NULL,
           token_hash = NULL, token_expires_at = NULL
     WHERE id = ${step.id}`;
  step.ext_email = nextEmail;

  const changedBy = me.full_name || me.display_name || me.username;
  const notice = notifyOld
    ? await sendMail({
      to: oldEmail,
      subject: `แจ้งเปลี่ยนอีเมลผู้ลงนาม: ${doc.title}`,
      text: [
        `เรียน ${step.ext_name || 'ผู้ลงนาม'}`,
        '',
        `${changedBy} ได้เปลี่ยนอีเมลสำหรับลงนามเอกสาร "${doc.title}" จากอีเมลนี้ไปเป็นอีเมลอื่น`,
        'ลิงก์ลงนามที่เคยส่งมาที่อีเมลนี้ใช้ไม่ได้แล้ว หากท่านไม่ทราบเรื่องนี้ กรุณาติดต่อผู้ส่งเอกสารโดยตรง',
        '',
        '------------------------------------------------------------',
        `Dear ${step.ext_name || 'Signer'},`,
        '',
        `${changedBy} changed the signing address for "${doc.title}" from this address to a different one.`,
        'Any signing link sent here no longer works. If you did not expect this, please contact the sender directly.',
      ].join('\n'),
      html: externalEmailChangedHtml({ extName: step.ext_name, changedBy, title: doc.title, docNumber: doc.doc_number }),
    })
    : null;
  if (notice && !notice.ok && MAIL_NEVER_LEFT.has(notice.error)) await refundUserMail(sql, me);
  const noticeText = !notice
    ? 'ยังไม่เคยส่งลิงก์ถึงอีเมลเดิม จึงไม่ได้แจ้ง'
    : notice.ok ? 'แจ้งอีเมลเดิมแล้ว' : `แจ้งอีเมลเดิมไม่สำเร็จ (${notice.error})`;
  await note(sql, doc.id, 'ext_email_changed', me.username,
    `แก้อีเมล ${step.ext_name || ''}: ${oldEmail} → ${nextEmail} · ${noticeText}`, { request });

  let sent = { ok: false, expiresAt: null };
  if (isPending) {
    const [uploader] = await sql`SELECT * FROM users WHERE username = ${doc.created_by}`;
    sent = await issueExternalInvite(sql, doc, step, uploader || me);
    if (!sent.ok && MAIL_NEVER_LEFT.has(sent.error)) await refundUserMail(sql, me);
  }
  return json({ ok: true, email: nextEmail, emailSent: sent.ok, oldNotified: Boolean(notice?.ok), expiresAt: sent.expiresAt });
}

export { rebuildSigned };
