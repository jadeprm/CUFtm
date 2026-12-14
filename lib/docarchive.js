import { toBuffer, refreshDriveToken } from './db.js';
import { driveConfigured, archivePdf, archiveFile, archiveHolds, makePublic } from './drive.js';
import { updateStatus as updateRegisterStatus, REGISTER_STATUS } from './docregister.js';

/**
 * Archiving finished documents and meeting papers straight to Google Drive.
 *
 * Documents used to wait for the hourly cron and then keep their database
 * bytes for three extra days (`DOC_ARCHIVE_DAYS = 3`). That kept megabytes of
 * finished PDFs in Neon unnecessarily. Now:
 *   - Meeting papers upload to Drive on attach (lib/meetingstore.js), and any
 *     backlog left from an outage or pre-link upload is swept here too.
 *   - Documents upload to Drive the moment signing finishes (`stage = secretary`
 *     or `done`) and again on `send` if anything was missed or moved.
 *   - Once Drive confirms the stored file (`archiveHolds`), the database copy
 *     is purged immediately (`DOC_ARCHIVE_DAYS` defaults to `0`, still
 *     overridable via env if anyone wants a grace window back).
 *
 * Everything here is best effort: an unreachable Drive never blocks signing,
 * sending, or attaching, and no database bytes are ever deleted until Drive
 * confirms it holds a file of the expected size.
 */

const TZ = 'Asia/Bangkok';

function todayInBangkok(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function archiveGraceDays() {
  const raw = process.env.DOC_ARCHIVE_DAYS;
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Uploads one finished document (signed PDF or original, plus editable source
 * if present) to Google Drive, and optionally purges `doc_files` immediately
 * after verifying the Drive copy via `archiveHolds`.
 *
 * Kept non-throwing so an unreachable Drive never breaks `approve`, `ext-act`,
 * `move-mark`, or `send`.
 */
export async function archiveDocument(sql, docOrId, { purge = true, force = false } = {}) {
  if (!driveConfigured()) return { ok: false, skipped: 'not configured' };

  const doc = typeof docOrId === 'string'
    ? (await sql`
        SELECT id, title, recipient, department, created_by, stage,
               sent_at, finished_at, updated_at, doc_tab, doc_number,
               drive_file_id, drive_url, archived_at, drive_sha256
          FROM documents WHERE id = ${docOrId}`)[0]
    : docOrId;
  if (!doc) return { ok: false, reason: 'NO_SUCH_DOCUMENT' };

  let driveFileId = doc.drive_file_id || null;
  let driveUrl = doc.drive_url || null;
  let uploaded = false;

  const [file] = await sql`
    SELECT kind, bytes, byte_size, sha256 FROM doc_files
     WHERE doc_id = ${doc.id} AND kind IN ('signed', 'original')
     ORDER BY (kind = 'signed') DESC LIMIT 1`;

  /**
   * A Drive copy of some other version of the letter is not an archive of
   * this one. When the copy on record was made from a file with a different
   * fingerprint — the letter was corrected, re-stamped or revived after it was
   * archived — it is uploaded again rather than trusted, because the purge
   * below would otherwise delete the only copy of the letter as it now is.
   * A copy made before fingerprints were recorded is unknown, so it is
   * uploaded again too when a purge would follow: a second copy in Drive
   * costs nothing next to deleting the only one.
   */
  const stale = Boolean(driveFileId && file && file.sha256 &&
    (doc.drive_sha256 ? doc.drive_sha256 !== file.sha256 : purge));

  if (!driveFileId || force || stale) {
    if (!file) return { ok: false, reason: 'NO_FILE' };

    const stampDate = doc.sent_at || doc.finished_at || doc.updated_at || new Date();
    const when = todayInBangkok(new Date(stampDate));
    const uploadOpts = {
      name: `${when} ${doc.title}`,
      description: [doc.recipient ? `ถึง ${doc.recipient}` : '', `โดย ${doc.created_by}`]
        .filter(Boolean).join(' · '),
    };
    let result = await archivePdf(toBuffer(file.bytes), uploadOpts);
    if (!result.ok && result.reason === 'DRIVE_TOKEN_EXPIRED' && await refreshDriveToken(sql)) {
      result = await archivePdf(toBuffer(file.bytes), uploadOpts);
    }
    if (!result.ok) return { ok: false, reason: result.reason, message: result.message };

    /**
     * The editable original goes to Drive beside the PDF, because the database
     * copy is deleted as soon as the Drive copy is confirmed. A source upload
     * failure does not stop the signed PDF from being recorded as archived.
     */
    let sourceError = null;
    if (!doc.drive_file_id) {
      const [src] = await sql`
        SELECT bytes, file_name, mime FROM doc_files WHERE doc_id = ${doc.id} AND kind = 'source'`;
      if (src) {
        const ext = String(src.file_name || '').split('.').pop() || 'docx';
        const kept = await archiveFile(toBuffer(src.bytes), {
          name: `${when} ${doc.title} (ต้นฉบับ).${ext}`,
          mime: src.mime || 'application/octet-stream',
          description: `ไฟล์ต้นฉบับของ ${doc.title}`,
        });
        if (!kept.ok) sourceError = 'SOURCE_' + kept.reason;
      }
    }

    driveFileId = result.id;
    driveUrl = result.url;
    uploaded = true;

    await sql`
      UPDATE documents
         SET drive_file_id = ${driveFileId}, drive_url = ${driveUrl}, archived_at = now(),
             drive_sha256 = ${file.sha256 || null}, drive_public = ${Boolean(result.public)}
       WHERE id = ${doc.id}`;

    if (!doc.drive_file_id) {
      await sql`
        INSERT INTO doc_events (id, doc_id, kind, username, detail, actor)
        VALUES (${'ev_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)},
                ${doc.id}, 'archived', NULL, ${driveUrl}, 'system')`;
    }

    if (doc.doc_number && (doc.sent_at || doc.stage === 'sent' || doc.stage === 'done')) {
      await updateRegisterStatus({
        tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.archived,
      }).catch(() => {});
    }

    if (sourceError && !purge) {
      return { ok: true, id: driveFileId, url: driveUrl, uploaded, purged: false, sourceError };
    }
  } else if (doc.doc_number && (doc.sent_at || doc.stage === 'sent' || doc.stage === 'done')) {
    // Document was archived on signing; now that it is sent/done, mark the register archived too.
    await updateRegisterStatus({
      tab: doc.doc_tab, number: doc.doc_number, status: REGISTER_STATUS.archived,
    }).catch(() => {});
  }

  let purged = false;
  let purgeError = null;
  if (purge && driveFileId && archiveGraceDays() === 0) {
    const [sz] = await sql`
      SELECT max(byte_size) AS byte_size, count(*)::int AS n FROM doc_files WHERE doc_id = ${doc.id}`;
    if (sz && sz.n > 0) {
      const expected = Number(sz.byte_size || file?.byte_size || 0);
      let holds = await archiveHolds(driveFileId, expected);
      if (!holds.ok && holds.reason === 'DRIVE_TOKEN_EXPIRED' && await refreshDriveToken(sql)) {
        holds = await archiveHolds(driveFileId, expected);
      }
      if (holds.ok) {
        await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id}`;
        purged = true;
      } else {
        purgeError = 'KEPT_' + holds.reason;
      }
    }
  }

  return {
    ok: !purgeError,
    id: driveFileId,
    url: driveUrl,
    uploaded,
    purged,
    ...(purgeError ? { reason: purgeError } : {}),
  };
}

/**
 * Hourly catch-up pass for documents whose immediate Drive archive failed (or
 * that finished before Drive was connected), plus purging any files whose
 * optional grace period has elapsed.
 */
export async function archivePendingDocuments(sql) {
  if (!driveConfigured()) return { skipped: 'not configured' };

  const graceDays = archiveGraceDays();
  const archived = [];
  const failed = [];
  const purged = [];
  const checked = new Set();

  const waiting = await sql`
    SELECT id, title, recipient, department, created_by, stage,
           sent_at, finished_at, updated_at, doc_tab, doc_number,
           drive_file_id, drive_url, archived_at
      FROM documents
     WHERE (sent_at IS NOT NULL OR stage IN ('secretary', 'done', 'sent'))
       AND drive_file_id IS NULL
     ORDER BY COALESCE(sent_at, finished_at, updated_at)
     LIMIT 20`;

  for (const doc of waiting) {
    checked.add(doc.id);
    const canPurge = Boolean(doc.sent_at || doc.stage === 'done' || doc.stage === 'sent');
    const out = await archiveDocument(sql, doc, { purge: canPurge });
    if (out.uploaded) archived.push(doc.id);
    if (out.purged) purged.push(doc.id);
    if (!out.ok && out.reason) failed.push({ id: doc.id, reason: out.reason, ...(out.message ? { message: out.message } : {}) });
    if (out.sourceError) failed.push({ id: doc.id, reason: out.sourceError });
  }

  // Purge any archived finished/sent documents that still have local bytes
  // (e.g. if DOC_ARCHIVE_DAYS > 0 or a previous archiveHolds check failed).
  const ripe = await sql`
    SELECT d.id, d.drive_file_id, d.drive_sha256,
           (SELECT max(byte_size) FROM doc_files f WHERE f.doc_id = d.id) AS byte_size,
           (SELECT f.sha256 FROM doc_files f
             WHERE f.doc_id = d.id AND f.kind IN ('signed', 'original')
             ORDER BY (f.kind = 'signed') DESC LIMIT 1) AS file_sha256
      FROM documents d
     WHERE d.drive_file_id IS NOT NULL
       AND (d.sent_at IS NOT NULL OR d.stage IN ('done', 'sent'))
       AND d.archived_at <= now() - (${graceDays} || ' days')::interval
       AND EXISTS (SELECT 1 FROM doc_files f WHERE f.doc_id = d.id)
     LIMIT 20`;

  for (const doc of ripe) {
    if (checked.has(doc.id) || purged.includes(doc.id)) continue;
    // Drive holds a different version of the letter: archive this one first.
    if (doc.drive_sha256 && doc.file_sha256 && doc.drive_sha256 !== doc.file_sha256) {
      const out = await archiveDocument(sql, doc.id, { purge: true });
      if (out.uploaded) archived.push(doc.id);
      if (out.purged) purged.push(doc.id);
      if (!out.ok && out.reason) failed.push({ id: doc.id, reason: out.reason });
      continue;
    }
    const holds = await archiveHolds(doc.drive_file_id, Number(doc.byte_size || 0));
    if (!holds.ok) { failed.push({ id: doc.id, reason: 'KEPT_' + holds.reason }); continue; }
    await sql`DELETE FROM doc_files WHERE doc_id = ${doc.id}`;
    purged.push(doc.id);
  }

  return { archived, purged, failed, graceDays };
}

/**
 * Catch-up sweep for meeting papers still stored in Postgres (e.g. uploaded
 * before Drive was linked or while Drive was temporarily unreachable).
 * New uploads already go straight to Drive in lib/meetingstore.js.
 */
export async function archivePendingMeetingFiles(sql) {
  if (!driveConfigured()) return { skipped: 'not configured' };

  const archived = [];
  const failed = [];
  const waiting = await sql`
    SELECT f.id, f.name, f.mime, f.bytes, f.byte_size, m.code, m.title
      FROM meeting_files f
      JOIN meetings m ON m.id = f.meeting_id
     WHERE f.bytes IS NOT NULL AND f.drive_file_id IS NULL
     ORDER BY f.added_at
     LIMIT 20`;

  for (const row of waiting) {
    const buf = toBuffer(row.bytes);
    if (!buf || !buf.length) { failed.push({ id: row.id, reason: 'NO_FILE' }); continue; }
    const sent = await archiveFile(buf, {
      name: row.name || 'attachment',
      mime: row.mime || 'application/octet-stream',
      description: `${row.code || ''} ${row.title || ''}`.trim(),
    });
    if (!sent.ok) { failed.push({ id: row.id, reason: sent.reason, ...(sent.message ? { message: sent.message } : {}) }); continue; }
    const holds = await archiveHolds(sent.id, Number(row.byte_size || buf.length));
    if (!holds.ok) {
      await sql`UPDATE meeting_files SET drive_file_id = ${sent.id}, drive_url = ${sent.url}, drive_public = ${Boolean(sent.public)} WHERE id = ${row.id}`;
      failed.push({ id: row.id, reason: 'KEPT_' + holds.reason });
      continue;
    }
    await sql`
      UPDATE meeting_files
         SET drive_file_id = ${sent.id}, drive_url = ${sent.url}, drive_public = ${Boolean(sent.public)}, bytes = NULL
       WHERE id = ${row.id}`;
    archived.push(row.id);
  }

  return { archived, failed };
}

/**
 * Ensures already-archived Drive files (uploaded before public sharing was
 * added, or whose permission write temporarily failed) are shared read-only to
 * anyone with the link.
 */
export async function publishArchivedDriveFiles(sql) {
  if (!driveConfigured()) return { skipped: 'not configured' };

  const published = [];
  const failed = [];

  const docs = await sql`
    SELECT id, drive_file_id FROM documents
     WHERE drive_file_id IS NOT NULL AND drive_public = FALSE
     ORDER BY COALESCE(archived_at, updated_at)
     LIMIT 30`;
  for (const doc of docs) {
    const res = await makePublic(doc.drive_file_id);
    if (res.ok) {
      await sql`UPDATE documents SET drive_public = TRUE WHERE id = ${doc.id}`;
      published.push(doc.id);
    } else {
      failed.push({ id: doc.id, reason: res.reason, ...(res.message ? { message: res.message } : {}) });
      if (res.reason === 'DRIVE_TOKEN_EXPIRED') return { published, failed };
    }
  }

  const papers = await sql`
    SELECT id, drive_file_id FROM meeting_files
     WHERE drive_file_id IS NOT NULL AND drive_public = FALSE
     ORDER BY added_at
     LIMIT 30`;
  for (const row of papers) {
    const res = await makePublic(row.drive_file_id);
    if (res.ok) {
      await sql`UPDATE meeting_files SET drive_public = TRUE WHERE id = ${row.id}`;
      published.push(row.id);
    } else {
      failed.push({ id: row.id, reason: res.reason, ...(res.message ? { message: res.message } : {}) });
      if (res.reason === 'DRIVE_TOKEN_EXPIRED') break;
    }
  }

  return { published, failed };
}

/**
 * Both sweeps, repeated until nothing more moves or the time runs out, with
 * what happened written down.
 *
 * The hourly run used to call the two sweeps last, after everything else it
 * does, and keep no record of how they went — so when Drive refused every
 * upload (a folder the app may not write to, a token Google had revoked) the
 * only sign was a count of waiting files that never went down. The outcome,
 * reasons included, now goes in meta for the admin page to show, and the
 * admin page can start a sweep itself instead of waiting for the hour.
 */
export async function sweepToDrive(sql, { budgetMs = 20_000 } = {}) {
  const started = Date.now();
  const out = { at: new Date().toISOString(), docs: 0, purged: 0, papers: 0, published: 0, failed: [] };
  // The ids, for the hourly run's own report (and its tests); not stored.
  const ids = { archived: [], purged: [], papers: [], published: [], docFailed: [], paperFailed: [] };
  await refreshDriveToken(sql);
  if (!driveConfigured()) {
    out.skipped = 'not configured';
  } else {
    const seen = new Set();
    for (let round = 0; round < 10 && Date.now() - started < budgetMs; round++) {
      let docs = { archived: [], purged: [], failed: [] };
      let papers = { archived: [], failed: [] };
      let pub = { published: [], failed: [] };
      try { docs = await archivePendingDocuments(sql); } catch (e) {
        out.failed.push({ id: 'documents', reason: 'SWEEP_FAILED', message: String(e?.message || e).slice(0, 200) });
      }
      try { papers = await archivePendingMeetingFiles(sql); } catch (e) {
        out.failed.push({ id: 'papers', reason: 'SWEEP_FAILED', message: String(e?.message || e).slice(0, 200) });
      }
      try { pub = await publishArchivedDriveFiles(sql); } catch (e) {
        out.failed.push({ id: 'public', reason: 'SWEEP_FAILED', message: String(e?.message || e).slice(0, 200) });
      }
      out.docs += (docs.archived || []).length;
      out.purged += (docs.purged || []).length;
      out.papers += (papers.archived || []).length;
      out.published += (pub.published || []).length;
      ids.archived.push(...(docs.archived || []));
      ids.purged.push(...(docs.purged || []));
      ids.papers.push(...(papers.archived || []));
      ids.published.push(...(pub.published || []));
      for (const [list, into] of [[docs.failed || [], ids.docFailed], [papers.failed || [], ids.paperFailed], [pub.failed || [], null]]) {
        for (const f of list) {
          if (seen.has(f.id)) continue;
          seen.add(f.id);
          out.failed.push(f);
          if (into) into.push(f);
        }
      }
      const moved = (docs.archived || []).length + (docs.purged || []).length + (papers.archived || []).length + (pub.published || []).length;
      if (!moved) break;
    }
  }
  out.ms = Date.now() - started;
  await sql`
    INSERT INTO meta (key, value) VALUES ('drive_last_sweep', ${JSON.stringify(out)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`.catch(() => {});
  return {
    ...out,
    documents: out.skipped
      ? { skipped: out.skipped }
      : { archived: ids.archived, purged: ids.purged, failed: ids.docFailed, graceDays: archiveGraceDays() },
    meetingFiles: out.skipped
      ? { skipped: out.skipped }
      : { archived: ids.papers, failed: ids.paperFailed },
  };
}
