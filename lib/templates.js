/**
 * Server-rendered HTML templates for non-API fallback pages.
 *
 * Kept out of api/*.js so API route handlers stay strictly focused on HTTP
 * request handling and business logic rather than embedding raw HTML/CSS.
 */

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Fallback page for a short link (`/s/:code`) that does not exist or was
 * retired. Returned instead of a bare 404 because short links are printed on
 * posters and spoken aloud.
 */
export function missingShortLinkHtml(code, message) {
  return `<!doctype html><html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ไม่พบลิงก์นี้ · งานจุฬาฯแฟร์</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500&family=IBM+Plex+Sans+Thai:wght@400;600&display=swap">
<style>
  :root { color-scheme: light dark; --bg: #f3f1ed; --card: #fffefc; --ink: #1b1917; --soft: #4d4843; --faint: #69635d; --line: #e2ded8; --accent: #c8306f; --accent-ink: #ffffff; --rail: #33121f; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #141211; --card: #1b1918; --ink: #f1ede9; --soft: #c9c2bb; --faint: #a29b94; --line: #332f2c; --accent: #ff6fa3; --accent-ink: #2a0c1a; --rail: #1c0f15; }
  }
  * { box-sizing: border-box; }
  body {
    font-family: "IBM Plex Sans Thai", system-ui, -apple-system, "Segoe UI", sans-serif;
    display: grid; place-items: center; min-height: 100vh; margin: 0;
    background: var(--bg); color: var(--ink); padding: 24px; line-height: 1.6;
  }
  main { width: 100%; max-width: 26rem; background: var(--card); border: 1px solid var(--line); border-radius: 6px; }
  .memo { display: flex; justify-content: space-between; gap: 12px; padding: 10px 20px; border-bottom: 1px solid var(--line); font-size: 12px; color: var(--faint); }
  .memo b { font-weight: 600; color: var(--soft); }
  .body { padding: 22px 20px 24px; }
  h1 { margin: 0 0 6px; font-size: 1.3rem; font-weight: 600; letter-spacing: -.01em; }
  code { font-family: "IBM Plex Mono", ui-monospace, monospace; font-weight: 500; font-size: .95rem; color: var(--ink); }
  p { color: var(--soft); margin: 8px 0; font-size: .95rem; }
  a {
    display: inline-block; margin-top: 14px; padding: 9px 16px; border-radius: 6px;
    background: var(--accent); color: var(--accent-ink); text-decoration: none; font-weight: 600; font-size: .92rem;
  }
  a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style></head>
<body><main>
  <div class="memo"><b>งานจุฬาฯแฟร์</b><code>/s/${escapeHtml(code)}</code></div>
  <div class="body">
    <h1>ไม่พบลิงก์นี้</h1>
    <p>${escapeHtml(message)}</p>
    <p>ลองตรวจตัวอักษรอีกครั้ง หรือถามผู้ที่ให้ลิงก์นี้มา</p>
    <a href="/">กลับหน้าหลักงานจุฬาฯแฟร์</a>
  </div>
</main></body></html>`;
}

/**
 * Bilingual HTML email invitation for external document signers (Thai first,
 * English below). Kept in lib/templates.js so api/*.js contains zero inline
 * HTML documents.
 */
export function externalSignEmailHtml({
  isReminder, extName, extPosition, senderName, senderDept,
  title, docNumber, note, link, expTh, expEn,
}) {
  return `<!doctype html><html><body style="font-family:'IBM Plex Sans Thai',system-ui,sans-serif;background:#f3f1ed;padding:24px;color:#1b1917">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2ded8;border-radius:6px;padding:24px">
  <div style="font-size:12px;font-weight:600;color:#69635d;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid #e2ded8">งานจุฬาฯแฟร์ · Chula Fair</div>
  <h2 style="margin:0 0 12px;font-size:19px">${escapeHtml(isReminder ? 'เตือนความจำ: ขอความกรุณาลงนามเอกสาร' : 'ขอความกรุณาลงนามเอกสาร')}</h2>
  <p style="margin:0 0 10px">เรียน <b>${escapeHtml(extName || 'ผู้ลงนาม')}</b>${extPosition ? ` (${escapeHtml(extPosition)})` : ''}</p>
  <p style="margin:0 0 12px">${escapeHtml(senderName)}${senderDept ? ` · ${escapeHtml(senderDept)}` : ''} ส่งเอกสารให้ท่านตรวจสอบและลงนาม:</p>
  <div style="background:#f8f6f3;border:1px solid #e2ded8;border-radius:6px;padding:12px 14px;margin-bottom:16px">
    <div style="font-weight:700;font-size:15px">${escapeHtml(title)}</div>
    ${docNumber ? `<div style="font-size:13px;color:#4d4843;margin-top:4px">เลขที่เอกสาร: ${escapeHtml(docNumber)}</div>` : ''}
    ${note ? `<div style="font-size:13px;color:#4d4843;margin-top:6px">${escapeHtml(note)}</div>` : ''}
  </div>
  <p style="text-align:center;margin:20px 0">
    <a href="${escapeHtml(link)}" style="display:inline-block;background:#c8306f;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:6px">เปิดดูและลงนามเอกสาร</a>
  </p>
  <p style="font-size:12px;color:#69635d;line-height:1.6">ลิงก์นี้ใช้ได้ครั้งเดียว ไม่ต้องเข้าสู่ระบบ และจะหมดอายุวันที่ <b>${escapeHtml(expTh)}</b><br>กรุณาอย่าส่งต่อลิงก์นี้ให้ผู้อื่น หากมีข้อสงสัยโปรดติดต่อผู้ส่งเอกสารโดยตรง</p>
  <hr style="border:0;border-top:1px solid #e2ded8;margin:18px 0">
  <p style="font-size:13px;color:#4d4843;margin:0 0 8px"><b>Signature Request (English)</b></p>
  <p style="font-size:12.5px;color:#4d4843;margin:0 0 10px">${escapeHtml(senderName)} invited you to review and sign <b>${escapeHtml(title)}</b>${docNumber ? ` (${escapeHtml(docNumber)})` : ''}. This one-time link expires on ${escapeHtml(expEn)}.</p>
  <p style="font-size:12px;word-break:break-all;color:#69635d">${escapeHtml(link)}</p>
</div></body></html>`;
}

/**
 * Sent to an external signer's OLD address when someone changes it, so a
 * signer whose address was swapped out from under them hears about it.
 * Every value is escaped; the new address is deliberately not shown.
 */
export function externalEmailChangedHtml({ extName, changedBy, title, docNumber }) {
  return `<!doctype html><html><body style="font-family:'IBM Plex Sans Thai',system-ui,sans-serif;background:#f3f1ed;padding:24px;color:#1b1917">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2ded8;border-radius:6px;padding:24px">
  <div style="font-size:12px;font-weight:600;color:#69635d;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid #e2ded8">งานจุฬาฯแฟร์ · Chula Fair</div>
  <h2 style="margin:0 0 12px;font-size:19px">แจ้งเปลี่ยนอีเมลผู้ลงนาม</h2>
  <p style="margin:0 0 10px">เรียน <b>${escapeHtml(extName || 'ผู้ลงนาม')}</b></p>
  <p style="margin:0 0 12px">${escapeHtml(changedBy)} ได้เปลี่ยนอีเมลสำหรับลงนามเอกสารด้านล่างจากอีเมลนี้ไปเป็นอีเมลอื่น ลิงก์ลงนามที่เคยส่งมาที่อีเมลนี้ใช้ไม่ได้แล้ว</p>
  <div style="background:#f8f6f3;border:1px solid #e2ded8;border-radius:6px;padding:12px 14px;margin-bottom:16px">
    <div style="font-weight:700;font-size:15px">${escapeHtml(title)}</div>
    ${docNumber ? `<div style="font-size:13px;color:#4d4843;margin-top:4px">เลขที่เอกสาร: ${escapeHtml(docNumber)}</div>` : ''}
  </div>
  <p style="font-size:12px;color:#69635d;line-height:1.6">หากท่านไม่ทราบเรื่องนี้ กรุณาติดต่อผู้ส่งเอกสารโดยตรง</p>
  <hr style="border:0;border-top:1px solid #e2ded8;margin:18px 0">
  <p style="font-size:12.5px;color:#4d4843;margin:0">${escapeHtml(changedBy)} changed the signing address for <b>${escapeHtml(title)}</b> from this address to a different one. Any signing link sent here no longer works. If you did not expect this, please contact the sender directly.</p>
</div></body></html>`;
}
