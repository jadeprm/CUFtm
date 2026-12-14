/**
 * The long-term home for finished documents: Google Drive.
 *
 * A document lives in the database only while it is moving — a handful are ever
 * open at once. Once it has been signed by everyone and sent to its recipient
 * it stops being work in progress and becomes a record the committee keeps, and
 * a record belongs somewhere people can open next year without this app.
 *
 * Why a refresh token and not a service account, which everything else here
 * uses: a service account has no Drive storage of its own. It can edit a
 * spreadsheet somebody shares with it, but an upload to a personal Drive fails
 * with storageQuotaExceeded, because there is no personal Drive to put it in.
 * So the archive acts as a real Google account — one owned by the committee,
 * not by whoever happens to be president — and this holds a refresh token for
 * it.
 *
 * The scope is drive.file, which is the narrowest one that can upload: it gives
 * access to files this app itself created and to nothing else in that account.
 * Even with the token, this code cannot read a single other document in that
 * Drive.
 *
 * Getting that token used to be the whole difficulty: an OAuth playground,
 * a scope typed by hand, a long string pasted into an environment variable
 * and a redeploy. It is now a button on the admin page — the same consent
 * flow the Calendar link already uses, with the token sealed and kept in
 * `meta` instead of in the environment. See startDriveLink() in
 * lib/googlecal.js and `?do=drive-start` in api/auth.js.
 *
 * Environment (all optional now):
 *   GOOGLE_OAUTH_CLIENT_ID      — or GOOGLE_SIGNIN_CLIENT_ID, shared with
 *   GOOGLE_OAUTH_CLIENT_SECRET    the Calendar link, which most committees
 *                                 have already set up
 *   GOOGLE_DRIVE_REFRESH_TOKEN  — only to pin a token by hand; the button
 *                                 stores one in the database instead
 *   GOOGLE_DRIVE_FOLDER_ID      — the folder to file everything under
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FILES_URL = 'https://www.googleapis.com/drive/v3/files';

/**
 * The OAuth client, which is the same one the Calendar link uses.
 *
 * Two names for each, because this file asked for GOOGLE_OAUTH_* and
 * lib/googlecal.js asked for GOOGLE_SIGNIN_* — one client can serve both,
 * and a committee that has already set up the Calendar link should not have
 * to paste the same two values again under different names.
 */
function oauthClientPairs() {
  const signin = (process.env.GOOGLE_SIGNIN_CLIENT_ID && process.env.GOOGLE_SIGNIN_CLIENT_SECRET)
    ? { id: process.env.GOOGLE_SIGNIN_CLIENT_ID, secret: process.env.GOOGLE_SIGNIN_CLIENT_SECRET }
    : null;
  const oauth = (process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET)
    ? { id: process.env.GOOGLE_OAUTH_CLIENT_ID, secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET }
    : null;
  const raw = process.env.GOOGLE_DRIVE_REFRESH_TOKEN ? [oauth, signin] : [signin, oauth];
  const pairs = [];
  for (const p of raw) {
    if (!p) continue;
    if (!pairs.some((x) => x.id === p.id && x.secret === p.secret)) pairs.push(p);
  }
  if (!pairs.length) {
    const id = process.env.GOOGLE_SIGNIN_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
    const secret = process.env.GOOGLE_SIGNIN_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
    if (id && secret) pairs.push({ id, secret });
  }
  return pairs;
}

const clientId = () => oauthClientPairs()[0]?.id || '';
const clientSecret = () => oauthClientPairs()[0]?.secret || '';

/**
 * The archive account's refresh token, when it came from the button rather
 * than from the environment.
 *
 * Held in a module variable and put there once per request by lib/db.js, on
 * the same cached read as the org chart. The alternative was threading `sql`
 * through archiveFile() and every one of its callers, for a value that
 * changes about once a year.
 */
let storedToken = null;
let cachedToken = null;

const refreshToken = () => process.env.GOOGLE_DRIVE_REFRESH_TOKEN || storedToken || '';

export const driveConfigured = () => Boolean(clientId() && clientSecret() && refreshToken());

export const setStoredDriveToken = (value) => {
  const next = value || null;
  const changed = next !== storedToken;
  storedToken = next;
  if (changed) {
    cachedToken = null;
    folderId = null;
  }
  return changed;
};

/**
 * A fresh access token from the stored refresh token.
 *
 * Google's refresh tokens do not expire on their own once the consent screen is
 * published — an app left in "Testing" hands out tokens that die after seven
 * days, which is a quiet failure a week later rather than a loud one now, so
 * the setup notes say to publish it.
 */
async function accessToken() {
  const token = refreshToken();
  if (cachedToken && cachedToken.refreshToken === token && cachedToken.expires > Date.now() + 60_000) {
    return cachedToken.value;
  }

  const pairs = oauthClientPairs();
  let lastError = null;
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i];
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: pair.id,
        client_secret: pair.secret,
        refresh_token: token,
        grant_type: 'refresh_token',
      }),
    });

    if (res.ok) {
      const data = await res.json();
      cachedToken = {
        value: data.access_token,
        expires: Date.now() + (data.expires_in || 3600) * 1000,
        refreshToken: token,
      };
      return cachedToken.value;
    }

    const detail = await res.text().catch(() => '');
    const error = new Error(`Google refused the archive account: HTTP ${res.status} — ${detail.slice(0, 200)}`);
    // invalid_grant: the saved permission is dead (expired or revoked), so
    // nothing will move until somebody connects the account again.
    if (/invalid_grant/.test(detail)) error.code = 'DRIVE_TOKEN_EXPIRED';
    if (!lastError) lastError = error;

    if (res.status === 400 && /invalid_grant|unauthorized_client/.test(detail) && i + 1 < pairs.length) {
      continue;
    }
    break;
  }

  cachedToken = null;
  throw lastError || new Error('Google refused the archive account: no OAuth client configured');
}

/**
 * The archive folder, created by the app itself.
 *
 * This is not a convenience — it is what makes the narrow scope work. Under
 * `drive.file` an app can only touch files IT created or the person explicitly
 * picked, so a folder made by hand in the browser is invisible to it and
 * uploading into one fails with a bewildering 404 about a folder that plainly
 * exists. A folder the app creates is its own, so this asks for one and
 * remembers it.
 *
 * `GOOGLE_DRIVE_FOLDER_ID` still wins when it is set, for anybody who would
 * rather point at a folder they chose — but nothing needs it.
 */
const FOLDER_NAME = () => process.env.GOOGLE_DRIVE_FOLDER_NAME || 'เอกสารงานจุฬาฯแฟร์';
let folderId = null;

async function archiveFolder(token) {
  if (process.env.GOOGLE_DRIVE_FOLDER_ID) return process.env.GOOGLE_DRIVE_FOLDER_ID;
  if (folderId) return folderId;

  const name = FOLDER_NAME();
  const query = encodeURIComponent(
    `mimeType='application/vnd.google-apps.folder' and name='${name.replace(/'/g, "\\'")}' and trashed=false`);

  // The listing only ever returns what this app created, which is precisely
  // the folder being looked for.
  const found = await fetch(`${FILES_URL}?q=${query}&fields=files(id)&pageSize=1`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (found.ok) {
    const data = await found.json();
    if (data.files && data.files[0]) {
      folderId = data.files[0].id;
      return folderId;
    }
  }

  const made = await fetch(`${FILES_URL}?fields=id`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }),
  });
  if (!made.ok) return null;
  folderId = (await made.json()).id;
  return folderId;
}

/** Forgets the remembered folder — for tests. */
export const forgetFolder = () => { folderId = null; };

/**
 * What the health page needs to say about the archive, and nothing more.
 *
 * Deliberately reports only whether each piece is *present*, never its value:
 * a refresh token is a password to the committee's Drive and has no business
 * being readable from a web page, even an admin's. `folder` is a name, which
 * is safe and is the thing somebody actually wants to go and look in.
 */
export const driveStatus = () => ({
  configured: driveConfigured(),
  hasClient: Boolean(clientId() && clientSecret()),
  hasRefreshToken: Boolean(refreshToken()),
  // Which of the two ways it was connected, so the admin page can offer the
  // button to somebody who has not used it and say so to somebody who has.
  byButton: Boolean(!process.env.GOOGLE_DRIVE_REFRESH_TOKEN && storedToken),
  folder: FOLDER_NAME(),
  pinnedFolder: Boolean(process.env.GOOGLE_DRIVE_FOLDER_ID),
});

/** Filenames that survive Windows, macOS and Drive's own search alike. */
const safeName = (text) =>
  String(text ?? '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'document';

/**
 * Puts one file in the archive.
 *
 * Multipart rather than resumable: these are at most three megabytes, and a
 * resumable upload costs an extra round trip to save nothing at this size.
 *
 * Returns `{ ok, id, url }`, or `{ ok: false, reason }`. Never throws — an
 * archive that cannot be reached must not take the document with it. The next
 * hourly run tries again.
 *
 * `name` arrives without an extension from the documents side, which has only
 * ever stored PDFs, and with one from the meeting-papers side, which takes
 * whatever somebody attached. So an extension already on the name is left
 * alone rather than having a second one bolted on: "งบประมาณ.xlsx.pdf" is the
 * sort of filename that makes people think a system is broken.
 */
export async function archiveFile(bytes, { name, mime = 'application/pdf', description = '' } = {}) {
  if (!driveConfigured()) return { ok: false, reason: 'NOT_CONFIGURED' };
  if (!bytes || !bytes.length) return { ok: false, reason: 'NO_FILE' };

  try {
    const token = await accessToken();
    const folder = await archiveFolder(token);
    const type = String(mime || 'application/octet-stream');
    const base = safeName(name);
    const ext = type === 'application/pdf' && !/\.[A-Za-z0-9]{1,8}$/.test(base) ? '.pdf' : '';
    const metadata = {
      name: `${base}${ext}`,
      mimeType: type,
      description: description.slice(0, 500),
      ...(folder ? { parents: [folder] } : {}),
    };

    const boundary = `fair${Math.random().toString(36).slice(2)}`;
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify(metadata)}\r\n--${boundary}\r\ncontent-type: ${type}\r\n\r\n`),
      Buffer.from(bytes),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const res = await fetch(`${UPLOAD_URL}?uploadType=multipart&fields=id,webViewLink&supportsAllDrives=true`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, reason: 'DRIVE_REFUSED', message: detail.slice(0, 200) };
    }
    const data = await res.json();
    const shared = await grantAnyoneRead(token, data.id).catch(() => ({ ok: false }));
    return {
      ok: true,
      id: data.id,
      url: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view`,
      public: Boolean(shared.ok),
    };
  } catch (error) {
    return { ok: false, reason: error?.code === 'DRIVE_TOKEN_EXPIRED' ? 'DRIVE_TOKEN_EXPIRED' : 'DRIVE_UNREACHABLE', message: String(error?.message || error).slice(0, 200) };
  }
}

async function grantAnyoneRead(token, fileId) {
  const res = await fetch(
    `${FILES_URL}/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'reader', type: 'anyone', allowFileDiscovery: false }),
    },
  );
  if (res.ok) return { ok: true };
  const detail = await res.text().catch(() => '');
  return { ok: false, status: res.status, message: detail.slice(0, 200) };
}

/**
 * Sets "Anyone with the link can view" (`reader`) permission on an existing
 * Drive file so members without signing into the archive account can view it.
 */
export async function makePublic(fileId) {
  if (!driveConfigured() || !fileId) return { ok: false, reason: 'NOT_CONFIGURED' };
  try {
    const token = await accessToken();
    const shared = await grantAnyoneRead(token, fileId);
    if (shared.ok) return { ok: true };
    return { ok: false, reason: 'DRIVE_REFUSED', message: shared.message };
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'DRIVE_TOKEN_EXPIRED' ? 'DRIVE_TOKEN_EXPIRED' : 'DRIVE_UNREACHABLE',
      message: String(error?.message || error).slice(0, 200),
    };
  }
}

/**
 * The documents side, unchanged: a PDF, named without an extension.
 *
 * Kept as its own name rather than having every caller pass a mime type it has
 * no choice about — the document archive only ever holds PDFs.
 */
export const archivePdf = (bytes, options = {}) =>
  archiveFile(bytes, { ...options, mime: 'application/pdf' });

/**
 * Confirms a file is really in the archive and is the size it should be.
 *
 * The database copy is deleted three days after archiving, and "deleted the
 * only copy because an upload half-succeeded" is not a mistake this app gets to
 * make. So the purge asks Drive first, and a file that cannot be confirmed is
 * kept.
 */
export async function archiveHolds(fileId, expectedSize = 0) {
  if (!driveConfigured() || !fileId) return { ok: false, reason: 'NOT_CONFIGURED' };
  try {
    const token = await accessToken();
    const res = await fetch(
      `${FILES_URL}/${encodeURIComponent(fileId)}?fields=id,size,trashed&supportsAllDrives=true`,
      { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) return { ok: false, reason: 'NOT_FOUND' };
    const data = await res.json();
    if (data.trashed) return { ok: false, reason: 'IN_TRASH' };
    const size = Number(data.size || 0);
    if (expectedSize && size && size < expectedSize) return { ok: false, reason: 'SHORT_FILE', size };
    return { ok: true, size };
  } catch (error) {
    return { ok: false, reason: error?.code === 'DRIVE_TOKEN_EXPIRED' ? 'DRIVE_TOKEN_EXPIRED' : 'DRIVE_UNREACHABLE', message: String(error?.message || error).slice(0, 200) };
  }
}

export { safeName };
