import { json, requestUrl } from './db.js';
import { DEPARTMENTS } from './departments.js';
import {
  PAGE, FOLDERS, MAX_SEND, PRESETS,
  canUseMailbox, canSetupMailbox, mailKeyReady, sealSecret, openSecret, isPublicMailHost,
  parseAddresses, textToHtml, shapeMessage, mailDriver,
} from './mailbox.js';

/**
 * อีเมลฝ่าย, riding /api/notifications (the Hobby plan allows twelve
 * functions and there are twelve). Loaded only when a mail request arrives,
 * so the IMAP and SMTP libraries cost the bell and the feed nothing.
 *
 *   GET    ?do=mail-boxes                       the ฝ่าย mailboxes I may use or set up
 *   POST   ?do=mail-setup                       connect one (tested before it is saved)
 *   DELETE ?do=mail-setup&dept=                 disconnect it
 *   GET    ?do=mail-list&dept=&folder=&page=&q= one page of a folder
 *   GET    ?do=mail-read&dept=&folder=&uid=     one message (marks it read)
 *   GET    ?do=mail-file&dept=&folder=&uid=&i=  one attachment
 *   POST   ?do=mail-send                        send, as the ฝ่าย's address
 *   POST   ?do=mail-seen                        mark read / unread
 *   POST   ?do=mail-trash                       move to the bin
 */

const deptName = (key) => (DEPARTMENTS.find((d) => d.key === key) || {}).th || key;
const isDept = (key) => DEPARTMENTS.some((d) => d.key === key);

async function accountFor(sql, dept) {
  const [row] = await sql`SELECT * FROM mail_accounts WHERE department = ${dept}`;
  if (!row) return null;
  return {
    row,
    acc: {
      imapHost: row.imap_host, imapPort: row.imap_port, smtpHost: row.smtp_host, smtpPort: row.smtp_port,
      username: row.username, password: openSecret(row.secret_enc),
    },
  };
}

/** What went wrong at the mail server, in words a ฝ่าย head can act on. */
function why(error) {
  const m = String(error?.responseText || error?.response || error?.message || error || '');
  if (error?.code === 'MAIL_KEY_MISSING') return { error: 'MAIL_KEY_MISSING', status: 503 };
  // A name that is, or resolves to, this machine or a private network.
  if (error?.code === 'MAIL_HOST_BLOCKED') return { error: 'BAD_MAIL_HOST', status: 400 };
  if (error?.code === 'TOO_BIG') return { error: 'MAIL_TOO_BIG', status: 413 };
  if (error?.code === 'NO_FOLDER') return { error: 'MAIL_NO_FOLDER', status: 502 };
  if (error?.authenticationFailed || /auth|credential|password|535|534|login/i.test(m)) {
    return { error: 'MAIL_AUTH', status: 502, detail: m.slice(0, 200) };
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout|EHOSTUNREACH|socket/i.test(m + (error?.code || ''))) {
    return { error: 'MAIL_UNREACHABLE', status: 502, detail: m.slice(0, 200) };
  }
  return { error: 'MAIL_FAILED', status: 502, detail: m.slice(0, 200) };
}
const failed = (error) => { const w = why(error); return json({ error: w.error, detail: w.detail }, w.status); };

const cleanPort = (v, fallback) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
};
const cleanHost = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, 200);

export async function mailRequest(request, action, sql, me) {
  const url = requestUrl(request);
  const q = (k) => url.searchParams.get(k) || '';
  const driver = mailDriver();

  // ---- which mailboxes -------------------------------------------------------
  if (action === 'mail-boxes' && request.method === 'GET') {
    const rows = await sql`SELECT department, address, from_name, imap_host, imap_port, smtp_host, smtp_port, username,
                                  last_ok_at, last_error, updated_at FROM mail_accounts`;
    const byDept = Object.fromEntries(rows.map((r) => [r.department, r]));
    const boxes = DEPARTMENTS
      .filter((d) => canUseMailbox(me, d.key) || canSetupMailbox(me, d.key))
      .map((d) => {
        const r = byDept[d.key];
        const setup = canSetupMailbox(me, d.key);
        return {
          department: d.key, name: d.th, nameEn: d.en,
          connected: Boolean(r), address: r?.address || null, fromName: r?.from_name || null,
          canUse: canUseMailbox(me, d.key), canSetup: setup,
          // Connection details only for those who may change them; never the password.
          // The ports too, so saving the form again keeps a server on a non-standard port where it is.
          ...(setup && r ? { imapHost: r.imap_host, imapPort: r.imap_port, smtpHost: r.smtp_host, smtpPort: r.smtp_port,
            username: r.username,
            lastOk: r.last_ok_at, lastError: r.last_error } : {}),
        };
      })
      // Mine first, then connected ones, then the rest.
      .sort((a, b) => Number((me.departments || []).includes(b.department)) - Number((me.departments || []).includes(a.department))
        || Number(b.connected) - Number(a.connected));
    return json({ boxes, keyReady: mailKeyReady(), presets: PRESETS });
  }

  // ---- connect / disconnect --------------------------------------------------
  if (action === 'mail-setup') {
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
    const dept = request.method === 'POST' ? String(body.department || '') : q('dept');
    if (!isDept(dept)) return json({ error: 'BAD_DEPARTMENT' }, 400);
    if (!canSetupMailbox(me, dept)) return json({ error: 'FORBIDDEN' }, 403);

    if (request.method === 'DELETE') {
      await sql`DELETE FROM mail_accounts WHERE department = ${dept}`;
      return json({ ok: true });
    }
    if (request.method !== 'POST') return json({ error: 'METHOD' }, 405);
    if (!mailKeyReady()) return json({ error: 'MAIL_KEY_MISSING' }, 503);

    const [old] = await sql`SELECT * FROM mail_accounts WHERE department = ${dept}`;
    const preset = PRESETS[body.preset] || {};
    // "mail.example.com:587" is accepted in the host box, for a server on another port.
    const hostPort = (v) => { const m = String(v || '').trim().match(/^(.*?):(\d{2,5})$/); return m ? [m[1], Number(m[2])] : [v, null]; };
    const [ih, ip] = hostPort(body.imapHost);
    const [sh, sp] = hostPort(body.smtpHost);
    body.imapHost = ih; body.smtpHost = sh;
    if (ip) body.imapPort = ip;
    if (sp) body.smtpPort = sp;
    const cfg = {
      address: String(body.address || '').trim().toLowerCase().slice(0, 200),
      fromName: String(body.fromName || deptName(dept)).trim().slice(0, 120),
      imapHost: cleanHost(body.imapHost || preset.imapHost),
      imapPort: cleanPort(body.imapPort || preset.imapPort, 993),
      smtpHost: cleanHost(body.smtpHost || preset.smtpHost),
      smtpPort: cleanPort(body.smtpPort || preset.smtpPort, 465),
      username: String(body.username || '').trim().slice(0, 200),
    };
    // An app password is shown with spaces ("abcd efgh ijkl mnop"); they are not part of it.
    let password = String(body.password || '').replace(/\s+/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cfg.address)) return json({ error: 'BAD_ADDRESS' }, 400);
    if (!cfg.imapHost || !cfg.smtpHost || !cfg.username) return json({ error: 'MISSING_FIELDS' }, 400);
    // Only a public mail server by name: never this machine or a private network.
    if (!isPublicMailHost(cfg.imapHost) || !isPublicMailHost(cfg.smtpHost)) return json({ error: 'BAD_MAIL_HOST' }, 400);
    if (!password && old) {
      // The stored password is only ever sent back to the server and account
      // it was entered for. Anything else would let whoever may edit this
      // point it at their own server and collect it.
      const sameTarget = cfg.imapHost === old.imap_host && cfg.imapPort === old.imap_port
        && cfg.smtpHost === old.smtp_host && cfg.smtpPort === old.smtp_port && cfg.username === old.username;
      if (!sameTarget) return json({ error: 'PASSWORD_REQUIRED_FOR_CHANGE' }, 400);
      try {
        password = openSecret(old.secret_enc);
      } catch (error) {
        return failed(error);
      }
    }
    if (!password) return json({ error: 'MISSING_FIELDS' }, 400);

    try {
      await driver.test({ ...cfg, password });
    } catch (error) {
      return failed(error);
    }
    const sealed = sealSecret(password);
    const id = old?.id || `mb_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await sql`
      INSERT INTO mail_accounts (id, department, address, from_name, imap_host, imap_port, smtp_host, smtp_port,
                                 username, secret_enc, created_by, last_ok_at, last_error, updated_at)
      VALUES (${id}, ${dept}, ${cfg.address}, ${cfg.fromName}, ${cfg.imapHost}, ${cfg.imapPort},
              ${cfg.smtpHost}, ${cfg.smtpPort}, ${cfg.username}, ${sealed}, ${me.username}, now(), NULL, now())
      ON CONFLICT (department) DO UPDATE SET
        address = EXCLUDED.address, from_name = EXCLUDED.from_name,
        imap_host = EXCLUDED.imap_host, imap_port = EXCLUDED.imap_port,
        smtp_host = EXCLUDED.smtp_host, smtp_port = EXCLUDED.smtp_port,
        username = EXCLUDED.username, secret_enc = EXCLUDED.secret_enc,
        last_ok_at = now(), last_error = NULL, updated_at = now()`;
    return json({ ok: true });
  }

  // ---- everything else needs a mailbox I may use --------------------------------
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
  const dept = String(body.department || q('dept'));
  if (!isDept(dept)) return json({ error: 'BAD_DEPARTMENT' }, 400);
  if (!canUseMailbox(me, dept)) return json({ error: 'FORBIDDEN' }, 403);
  let found;
  try {
    found = await accountFor(sql, dept);
  } catch (error) {
    return failed(error);
  }
  if (!found) return json({ error: 'NOT_CONNECTED' }, 404);
  const { row, acc } = found;
  const folder = FOLDERS.includes(body.folder || q('folder')) ? (body.folder || q('folder')) : 'inbox';
  const uid = Number(body.uid || q('uid'));

  const remember = async (error) => {
    await sql`UPDATE mail_accounts SET last_error = ${why(error).error} WHERE id = ${row.id}`.catch(() => {});
  };

  try {
    if (action === 'mail-list' && request.method === 'GET') {
      const page = Math.max(0, Math.min(500, Number(q('page')) || 0));
      const out = await driver.list(acc, { folder, page, q: q('q').slice(0, 100) });
      await sql`UPDATE mail_accounts SET last_ok_at = now(), last_error = NULL WHERE id = ${row.id}`;
      return json({ ...out, page, pageSize: PAGE, folder, address: row.address });
    }

    if (action === 'mail-read' && request.method === 'GET') {
      if (!uid) return json({ error: 'UID_REQUIRED' }, 400);
      const parsed = await driver.read(acc, { folder, uid });
      if (!parsed) return json({ error: 'NOT_FOUND' }, 404);
      return json({ message: shapeMessage(parsed, uid) });
    }

    if (action === 'mail-file' && request.method === 'GET') {
      const parsed = await driver.read(acc, { folder, uid });
      const file = parsed && (parsed.attachments || [])[Number(q('i'))];
      if (!file) return json({ error: 'NOT_FOUND' }, 404);
      const name = encodeURIComponent(file.filename || 'file');
      return new Response(file.content, {
        headers: {
          // Always a download, never shown in our own origin: an attached
          // HTML file must not run with the app's cookies.
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename*=UTF-8''${name}`,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        },
      });
    }

    if (action === 'mail-send' && request.method === 'POST') {
      const to = parseAddresses(body.to);
      const cc = parseAddresses(body.cc);
      const bcc = parseAddresses(body.bcc);
      const bad = [...to, ...cc, ...bcc].find((a) => a.bad);
      if (bad) return json({ error: 'BAD_RECIPIENT', detail: bad.bad }, 400);
      if (!to.length) return json({ error: 'NO_RECIPIENT' }, 400);
      if (to.length + cc.length + bcc.length > 50) return json({ error: 'TOO_MANY_RECIPIENTS' }, 400);
      const text = String(body.text || '').slice(0, 100_000);
      const files = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 10).map((f) => ({
        filename: String(f.name || 'file').slice(0, 150),
        contentType: String(f.type || 'application/octet-stream').slice(0, 100),
        content: Buffer.from(String(f.data || ''), 'base64'),
      }));
      if (files.reduce((n, f) => n + f.content.length, 0) > MAX_SEND) return json({ error: 'MAIL_TOO_BIG' }, 413);
      const refs = [].concat(body.references || []).map(String).filter(Boolean).slice(-20);
      const message = {
        from: { name: row.from_name || deptName(dept), address: row.address },
        to, cc, bcc,
        subject: String(body.subject || '').slice(0, 300),
        text, html: textToHtml(text),
        attachments: files,
        ...(body.inReplyTo ? { inReplyTo: String(body.inReplyTo), references: [...refs, String(body.inReplyTo)] } : {}),
        headers: { 'X-CUFTM-Sender': me.username },
      };
      const out = await driver.send(acc, message);
      return json({ ok: true, messageId: out?.messageId || null });
    }

    if (action === 'mail-seen' && request.method === 'POST') {
      await driver.setSeen(acc, { folder, uid, seen: Boolean(body.seen) });
      return json({ ok: true });
    }

    if (action === 'mail-trash' && request.method === 'POST') {
      await driver.trash(acc, { folder, uid });
      return json({ ok: true });
    }
  } catch (error) {
    await remember(error);
    return failed(error);
  }

  return json({ error: 'UNKNOWN_ACTION' }, 400);
}
