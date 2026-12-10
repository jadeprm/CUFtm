import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { ACCESS } from './auth.js';
import { childrenOf, expandAccess } from './departments.js';

/**
 * A ฝ่าย's mailbox, read and sent over IMAP and SMTP.
 *
 * Each ฝ่าย's mail lives in the ฝ่าย's own Gmail: the old host forwards
 * ฝ่าย@chulafair.com there, and Gmail's "Send mail as" sends from that address.
 * CUFTM holds no mail of its own. It connects to that Gmail with an app
 * password, shows the inbox, and sends through it, so the ฝ่าย keeps the
 * whole history even if this app is switched off tomorrow.
 *
 * The connection opens per request and closes before the response: there is
 * no server that stays up between requests on Vercel, so there is no
 * long-lived connection to keep, and nothing is cached.
 *
 * The app password is encrypted before it reaches the database (AES-256-GCM,
 * keyed from MAIL_SECRET_KEY) and never goes back to a browser. Whoever reads
 * the database alone cannot read anybody's mail.
 */

export const PAGE = 30;
export const MAX_MESSAGE = 15 * 1024 * 1024;   // read no further than this
export const MAX_SEND = 3.5 * 1024 * 1024;     // what fits through a Vercel request
export const FOLDERS = ['inbox', 'sent', 'trash'];

export const PRESETS = {
  gmail: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
};

// ---------------------------------------------------------------------------
// Who may do what
// ---------------------------------------------------------------------------

const runsFair = (user) => user && (user.access === ACCESS.ADMIN || user.access === ACCESS.COADMIN);
const memberOf = (user, dept) => Boolean(user && (user.departments || []).includes(dept));
const assistantMailFor = (user, dept) =>
  (user?.assisting || []).some((a) => {
    if (!a || a.active === false) return false;
    const scopes = typeof a.scopes === 'string'
      ? (() => { try { return JSON.parse(a.scopes); } catch { return {}; } })()
      : (a.scopes || {});
    if (!scopes.mail) return false;
    const depts = Array.isArray(a.principalDepts) ? a.principalDepts : [];
    return depts.includes(dept) || expandAccess(depts).includes(dept);
  });

/** Reading and sending: the people in that ฝ่าย, their mail-scoped assistants, and the admins. */
export const canUseMailbox = (user, dept) =>
  Boolean(dept) && (runsFair(user) || memberOf(user, dept) || assistantMailFor(user, dept));

/**
 * Connecting or changing it: the ฝ่าย's head, and the admins.
 *
 * "The ฝ่าย's head" has access to this ฝ่าย and heads their HOME department,
 * which is this ฝ่าย or the division it sits under. is_head is one flag per person, so heading one ฝ่าย
 * while merely having access to another must not let them repoint, replace
 * or disconnect the other's mailbox.
 */
export const canSetupMailbox = (user, dept) =>
  Boolean(dept) && (runsFair(user) || (memberOf(user, dept) && Boolean(user.is_head)
    && Boolean(user.department) && (user.department === dept || childrenOf(user.department).includes(dept))));

// ---------------------------------------------------------------------------
// Where we are willing to connect
// ---------------------------------------------------------------------------

/**
 * The server logs into whatever IMAP/SMTP host is configured, with the stored
 * app password, so the host must be a real public mail server: never this
 * machine, the private network, or a cloud metadata address. The name is
 * checked when it is saved; what it resolves to is checked on every connect.
 */
const BLOCKED_TLDS = ['localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp',
  'arpa', 'test', 'invalid', 'example', 'onion'];

/** True for a DNS name we may connect to: no IP literal in any spelling, no local-only name. */
export function isPublicMailHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || h.length > 253 || isIP(h)) return false;
  const labels = h.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return false;
  // A real top-level domain is letters (or punycode). This also refuses every
  // numeric spelling of an address: 127.1, 2130706433, 0x7f.0.0.1 and so on.
  const tld = labels[labels.length - 1];
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return false;
  return !BLOCKED_TLDS.includes(tld);
}

const blockedNets = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['192.88.99.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedNets.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32], ['2001::', 32], ['2002::', 16],
]) blockedNets.addSubnet(net, bits, 'ipv6');

/** True when an address is loopback, private, link-local, reserved — anything but the public internet. */
export function isPrivateAddress(address) {
  const a = String(address || '').toLowerCase();
  const family = isIP(a);
  if (family === 4) return blockedNets.check(a, 'ipv4');
  if (family !== 6) return true;
  // ::ffff:10.0.0.1 and ::10.0.0.1 are IPv4 addresses in IPv6 clothing.
  const dotted = a.match(/^::(?:ffff:(?:0:)?)?(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return blockedNets.check(dotted[1], 'ipv4');
  const hex = a.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return blockedNets.check([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'), 'ipv4');
  }
  return blockedNets.check(a, 'ipv6');
}

const hostRefused = (host) =>
  Object.assign(new Error(`MAIL_HOST_BLOCKED ${host}`), { code: 'MAIL_HOST_BLOCKED' });

/**
 * The address to connect to for a host, after checking the name and every
 * address it resolves to. The connection is then made to that address, with
 * the name kept for TLS, so a name cannot resolve to a public address for the
 * check and a private one for the connection.
 */
export async function resolveMailHost(host, lookup = dnsLookup) {
  if (!isPublicMailHost(host)) throw hostRefused(host);
  const found = await lookup(host, { all: true, verbatim: true });
  const list = (Array.isArray(found) ? found : [found]).filter((r) => r && r.address);
  if (!list.length || list.some((r) => isPrivateAddress(r.address))) throw hostRefused(host);
  return (list.find((r) => r.family === 4) || list[0]).address;
}

// ---------------------------------------------------------------------------
// The password, at rest
// ---------------------------------------------------------------------------

/**
 * MAIL_SECRET_KEY is the key. CRON_SECRET is accepted in its place so a
 * deployment that has not added the new variable still works; it is hashed
 * with a label first, so the key is not the cron secret itself. Changing
 * whichever one is in use means every ฝ่าย enters its app password again.
 */
function key() {
  const secret = process.env.MAIL_SECRET_KEY || process.env.CRON_SECRET || '';
  if (!secret) return null;
  return createHash('sha256').update('cuftm-mail-v1:' + secret).digest();
}
export const mailKeyReady = () => Boolean(key());

export function sealSecret(plain) {
  const k = key();
  if (!k) throw Object.assign(new Error('MAIL_KEY_MISSING'), { code: 'MAIL_KEY_MISSING' });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', k, iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function openSecret(sealed) {
  const k = key();
  if (!k) throw Object.assign(new Error('MAIL_KEY_MISSING'), { code: 'MAIL_KEY_MISSING' });
  const raw = Buffer.from(String(sealed || '').replace(/^v1:/, ''), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

const person = (a) => (a ? { name: a.name || '', address: a.address || '' } : null);
const people = (list) => (list || []).map(person).filter((p) => p && p.address);

/** "a@x.com, B <b@y.com>" → [{ name, address }], dropping anything not an address. */
export function parseAddresses(text) {
  return String(text || '').split(/[,;\n]/).map((part) => {
    const s = part.trim();
    if (!s) return null;
    const m = s.match(/^(.*)<([^>]+)>$/);
    const address = (m ? m[2] : s).trim();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) return { bad: s };
    return { name: m ? m[1].trim().replace(/^"|"$/g, '') : '', address };
  }).filter(Boolean);
}

const hasAttachment = (node) => {
  if (!node) return false;
  if (node.disposition === 'attachment') return true;
  return (node.childNodes || []).some(hasAttachment);
};

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Plain text as minimal HTML, so the message reads the same in every client. */
export const textToHtml = (text) =>
  `<div style="font-family:sans-serif;font-size:14px;line-height:1.6;white-space:pre-wrap">${escapeHtml(text)}</div>`;

// ---------------------------------------------------------------------------
// The real driver: IMAP through imapflow, SMTP through nodemailer
// ---------------------------------------------------------------------------

async function withImap(acc, fn) {
  const address = await resolveMailHost(acc.imapHost);
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow({
    host: address, servername: acc.imapHost, port: acc.imapPort, secure: acc.imapPort === 993,
    auth: { user: acc.username, pass: acc.password },
    logger: false, connectionTimeout: 10_000, greetingTimeout: 8_000, socketTimeout: 25_000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/** INBOX, and the server's own Sent and Trash, whatever it calls them. */
async function pathOf(client, folder) {
  if (folder === 'inbox') return 'INBOX';
  const want = folder === 'sent' ? '\\Sent' : '\\Trash';
  const list = await client.list();
  const found = list.find((b) => b.specialUse === want)
    || list.find((b) => new RegExp(folder === 'sent' ? 'sent' : 'trash|bin|deleted', 'i').test(b.path));
  if (!found) throw Object.assign(new Error('NO_FOLDER'), { code: 'NO_FOLDER' });
  return found.path;
}

/** SMTP to the checked address of the configured host; the certificate is still checked against the name. */
async function smtpTransport(acc) {
  const address = await resolveMailHost(acc.smtpHost);
  const nodemailer = (await import('nodemailer')).default;
  return nodemailer.createTransport({
    host: address, servername: acc.smtpHost, port: acc.smtpPort, secure: acc.smtpPort === 465,
    auth: { user: acc.username, pass: acc.password }, connectionTimeout: 10_000,
  });
}

const isGmail = (host) => /(^|\.)gmail\.com$|googlemail\.com$/i.test(host || '');

const realDriver = {
  async test(acc) {
    await withImap(acc, async () => {});
    const t = await smtpTransport(acc);
    await t.verify();
    return true;
  },

  async list(acc, { folder, page = 0, q = '' }) {
    return withImap(acc, async (client) => {
      const path = await pathOf(client, folder);
      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        const box = client.mailbox;
        let range;
        let total;
        if (q) {
          const uids = (await client.search({ or: [{ subject: q }, { from: q }, { to: q }, { body: q }] }, { uid: true })) || [];
          uids.sort((a, b) => b - a);
          total = uids.length;
          const slice = uids.slice(page * PAGE, page * PAGE + PAGE);
          if (!slice.length) return { total, messages: [] };
          range = { uids: slice.join(',') };
        } else {
          total = box.exists || 0;
          const hi = total - page * PAGE;
          if (hi < 1) return { total, messages: [] };
          range = { seq: `${Math.max(1, hi - PAGE + 1)}:${hi}` };
        }
        const messages = [];
        const query = { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, size: true };
        const it = range.uids
          ? client.fetch(range.uids, query, { uid: true })
          : client.fetch(range.seq, query);
        for await (const m of it) {
          messages.push({
            uid: m.uid,
            subject: m.envelope?.subject || '',
            from: people(m.envelope?.from),
            to: people(m.envelope?.to),
            date: (m.envelope?.date || m.internalDate || null),
            seen: m.flags ? m.flags.has('\\Seen') : true,
            flagged: m.flags ? m.flags.has('\\Flagged') : false,
            attachments: hasAttachment(m.bodyStructure),
            size: m.size || 0,
          });
        }
        messages.sort((a, b) => b.uid - a.uid);
        return { total, messages };
      } finally {
        lock.release();
      }
    });
  },

  async read(acc, { folder, uid }) {
    return withImap(acc, async (client) => {
      const path = await pathOf(client, folder);
      const lock = await client.getMailboxLock(path);
      try {
        const meta = await client.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
        if (!meta) return null;
        if (meta.size > MAX_MESSAGE) throw Object.assign(new Error('TOO_BIG'), { code: 'TOO_BIG' });
        const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }).catch(() => {});
        const { simpleParser } = await import('mailparser');
        return simpleParser(msg.source);
      } finally {
        lock.release();
      }
    });
  },

  async send(acc, message) {
    const t = await smtpTransport(acc);
    const info = await t.sendMail(message);
    // Gmail files what it sends by itself; other servers need a copy put there.
    if (!isGmail(acc.smtpHost)) {
      try {
        const MailComposer = (await import('nodemailer/lib/mail-composer/index.js')).default;
        const raw = await new MailComposer(message).compile().build();
        await withImap(acc, async (client) => client.append(await pathOf(client, 'sent'), raw, ['\\Seen']));
      } catch { /* the message went; the copy in Sent is a convenience */ }
    }
    return { messageId: info.messageId };
  },

  async setSeen(acc, { folder, uid, seen }) {
    return withImap(acc, async (client) => {
      const lock = await client.getMailboxLock(await pathOf(client, folder));
      try {
        if (seen) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        else await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true });
      } finally { lock.release(); }
    });
  },

  async trash(acc, { folder, uid }) {
    return withImap(acc, async (client) => {
      const to = await pathOf(client, 'trash');
      const lock = await client.getMailboxLock(await pathOf(client, folder));
      try {
        if (folder === 'trash') await client.messageDelete(String(uid), { uid: true });
        else await client.messageMove(String(uid), to, { uid: true });
      } finally { lock.release(); }
    });
  },
};

let driver = realDriver;
/** Tests swap in a fake mailbox; nothing else should call this. */
export const setMailDriver = (d) => { driver = d || realDriver; };
export const mailDriver = () => driver;

/** A parsed message, as the page shows it. Inline pictures become data URIs. */
export function shapeMessage(parsed, uid) {
  const files = (parsed.attachments || []).map((a, i) => ({
    index: i, name: a.filename || `ไฟล์แนบ-${i + 1}`, type: a.contentType || 'application/octet-stream',
    size: a.size || (a.content ? a.content.length : 0), inline: Boolean(a.cid && a.related), cid: a.cid || null,
  }));
  let html = parsed.html || '';
  for (const a of parsed.attachments || []) {
    if (a.cid && a.content && a.content.length < 400_000 && html.includes(`cid:${a.cid}`)) {
      html = html.split(`cid:${a.cid}`).join(`data:${a.contentType};base64,${a.content.toString('base64')}`);
    }
  }
  const addr = (v) => people(v?.value || []);
  return {
    uid: Number(uid),
    subject: parsed.subject || '',
    from: addr(parsed.from), to: addr(parsed.to), cc: addr(parsed.cc), replyTo: addr(parsed.replyTo),
    date: parsed.date || null,
    messageId: parsed.messageId || null,
    references: [].concat(parsed.references || []),
    text: parsed.text || '',
    html: html || null,
    attachments: files.filter((f) => !(f.inline && html.includes('data:'))),
  };
}
