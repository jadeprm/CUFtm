import webpush from 'web-push';

/**
 * Web push: the part that reaches a phone when nobody has the site open.
 *
 * Nothing here talks to Apple or Google directly. The browser hands us an
 * endpoint URL belonging to its own push service, and we post an encrypted
 * payload to it signed with our VAPID key. No developer account, no App Store,
 * no third-party service in the middle.
 */

/**
 * Who is sending. Part of the signed token, and Apple is strict about it:
 * it wants a real mailto: or https: URL and rejects the whole push with
 * BadJwtToken if it does not like what it sees. A made-up .local address is
 * exactly the kind of thing it refuses, so the site's own URL is used, which
 * Vercel supplies, and a plausible address is the fallback.
 */
const VAPID_SUBJECT =
  process.env.VAPID_SUBJECT ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}`
      : 'mailto:fairtasks@example.com');

let cached = null;

/**
 * The application's signing keys.
 *
 * Generated on first use and kept in the database rather than asked for as
 * environment variables. That is a deliberate trade: it means nobody has to
 * copy a private key into a settings page to make notifications work, which
 * is exactly the kind of step that gets done wrong or skipped. Environment
 * variables still win when they are set, so the keys can be moved later
 * without losing anyone's subscription.
 *
 * Rotating these keys invalidates every existing subscription, so they are
 * written once and then read forever.
 */
export async function getKeys(sql) {
  if (cached) return cached;

  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    cached = {
      publicKey: process.env.VAPID_PUBLIC_KEY,
      privateKey: process.env.VAPID_PRIVATE_KEY,
    };
    return cached;
  }

  const [row] = await sql`SELECT value FROM meta WHERE key = 'vapid'`;
  if (row) {
    cached = JSON.parse(row.value);
    return cached;
  }

  const fresh = webpush.generateVAPIDKeys();
  // ON CONFLICT DO NOTHING, then read back: two cold starts racing each other
  // must end up with the same pair, or half the subscriptions would be signed
  // with a key the other half cannot verify.
  await sql`
    INSERT INTO meta (key, value) VALUES ('vapid', ${JSON.stringify(fresh)})
    ON CONFLICT (key) DO NOTHING`;
  const [stored] = await sql`SELECT value FROM meta WHERE key = 'vapid'`;
  cached = JSON.parse(stored.value);
  return cached;
}

/**
 * The push services a browser can actually hand us an endpoint for.
 *
 * Whatever a browser puts in `subscription.endpoint` is a URL this server
 * will later POST to, on its own initiative and from inside its own network.
 * Left open, any signed-in person could register http://127.0.0.1/… or a
 * cloud metadata address as their "phone" and have the server call it for
 * them. So only the real services are accepted: Google's (Chrome, Edge on
 * Android, Samsung, Opera, Brave…), Mozilla's (Firefox), Apple's (Safari and
 * home-screen apps on iOS and macOS) and Microsoft's (Edge on Windows).
 *
 * Exact names, and suffixes matched on a dot boundary, so
 * fcm.googleapis.com.evil.example and evilpush.apple.com are both refused.
 */
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',            // the pre-FCM address older Chrome still holds
  'updates.push.services.mozilla.com',
];
const PUSH_HOST_SUFFIXES = [
  '.push.apple.com',                   // web.push.apple.com and its regional twins
  '.notify.windows.com',               // wns2-*.notify.windows.com
];

export function isPushEndpoint(endpoint) {
  let u;
  try { u = new URL(String(endpoint || '')); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

/**
 * What to keep of a push service's refusal.
 *
 * Apple answers {"reason":"BadJwtToken"}, and that one word is what makes a
 * delivery problem fixable, so a reason that is a single plain word is kept.
 * Anything else the far end sent back stays in the server log: the response
 * body of somebody else's server is not something to hand to a browser.
 */
function refusalReason(detail) {
  try {
    const reason = JSON.parse(detail)?.reason;
    return typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(reason) ? reason : '';
  } catch {
    return '';
  }
}

/** Exposed so the diagnostics page can show what the signature claims. */
export const SUBJECT_IN_USE = VAPID_SUBJECT;

export async function publicKey(sql) {
  return (await getKeys(sql)).publicKey;
}

/**
 * Sends one payload to every browser a person has allowed.
 *
 * Failures are expected and handled rather than thrown: people uninstall the
 * app, clear their browser, or replace their phone, and the endpoint keeps
 * existing until the push service rejects it. A 404 or 410 means it is gone
 * for good and the row is deleted; anything else is counted, and a
 * subscription that has failed repeatedly is dropped too.
 */
export async function sendToUser(sql, username, payload) {
  const [person] = await sql`SELECT push_enabled FROM users WHERE username = ${username}`;
  if (person && person.push_enabled === false) return { sent: 0, removed: 0, skipped: 'off' };

  const subs = await sql`SELECT * FROM push_subscriptions WHERE username = ${username}`;
  if (!subs.length) return { sent: 0, removed: 0, errors: [] };

  const keys = await getKeys(sql);
  const body = JSON.stringify(payload);
  const options = {
    vapidDetails: { subject: VAPID_SUBJECT, ...keys },
    TTL: payload.level === 'urgent' ? 60 * 60 : 60 * 60 * 24,
    urgency: payload.level === 'urgent' ? 'high' : 'normal',
  };

  let sent = 0;
  let removed = 0;
  const errors = [];

  for (const sub of subs) {
    try {
      await deliver(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        body,
        options,
      );
      sent++;
      await sql`UPDATE push_subscriptions SET last_ok_at = now(), fail_count = 0, last_error = NULL
                WHERE endpoint = ${sub.endpoint}`;
    } catch (error) {
      const status = error?.statusCode || 0;
      const message = String(error?.message || error).slice(0, 300);
      errors.push({ host: hostOf(sub.endpoint), status, message });
      console.error('[push]', username, message);

      if (status === 404 || status === 410 || error?.gone) {
        await sql`DELETE FROM push_subscriptions WHERE endpoint = ${sub.endpoint}`;
        removed++;
      } else {
        const [row] = await sql`
          UPDATE push_subscriptions SET fail_count = fail_count + 1, last_error = ${message}
          WHERE endpoint = ${sub.endpoint} RETURNING fail_count`;
        if (row && row.fail_count >= 8) {
          await sql`DELETE FROM push_subscriptions WHERE endpoint = ${sub.endpoint}`;
          removed++;
        }
      }
    }
  }

  return { sent, removed, errors };
}

const hostOf = (endpoint) => {
  try { return new URL(endpoint).host; } catch (e) { return 'unknown'; }
};

/**
 * Encrypts, signs and posts one notification.
 *
 * web-push builds the request — the ECDH key agreement, the AES-GCM payload
 * encryption and the VAPID signature are all its work — but the request is
 * sent with fetch rather than its built-in sender, which uses Node's https
 * module. Two reasons: fetch is what a serverless runtime is tuned for, and
 * a transport that can be substituted is a transport that can be tested.
 */
async function deliver(subscription, body, options) {
  // Checked again here, not only when the browser registered: rows written
  // before the check existed, or straight into the table, are not trusted.
  if (!isPushEndpoint(subscription.endpoint)) {
    const error = new Error(`Not a push service: ${hostOf(subscription.endpoint)}`);
    error.statusCode = 0;
    error.gone = true; // never deliverable: dropped at once, like a 410
    throw error;
  }
  const details = webpush.generateRequestDetails(subscription, body, options);

  // Content-Length is set by fetch itself; passing it through as well makes
  // some servers reject the request outright.
  const headers = {};
  for (const [key, value] of Object.entries(details.headers)) {
    if (key.toLowerCase() === 'content-length') continue;
    headers[key] = String(value);
  }

  const response = await fetch(details.endpoint, {
    method: details.method || 'POST',
    headers,
    body: details.body,
    // A push service answers; it does not send us elsewhere. Following a
    // redirect would let an allowed host bounce the request anywhere.
    redirect: 'manual',
  });

  if (!response.ok) {
    /**
     * Apple and Google explain their refusals in the response body — "BadJwtToken",
     * "VapidPkHashMismatch" and so on. The full text goes to the server log;
     * what travels back to the person (and into last_error, which they can
     * read) is the status and, when there is one, the service's one-word reason.
     */
    const detail = await response.text().catch(() => '');
    const reason = refusalReason(detail);
    console.error('[push] refused by', hostOf(details.endpoint), response.status, detail.slice(0, 300));
    const error = new Error(
      `Push refused by ${hostOf(details.endpoint)}: HTTP ${response.status}` +
      (reason ? ` — ${reason}` : ''),
    );
    error.statusCode = response.status;
    throw error;
  }
  return response;
}

/**
 * Sends to several people at once.
 *
 * Two things make this fast. Everyone's devices are fetched in ONE query
 * rather than two per person, and the notifications go out in parallel
 * batches rather than one after another — five people with a phone each used
 * to mean five round trips to Apple stacked end to end, which the person who
 * pressed the button sat and waited through.
 *
 * Batched rather than all at once: firing two hundred requests simultaneously
 * is a good way to be rate-limited, which shows up as everyone's notification
 * failing together.
 */
const BATCH = 12;
const isGone = (error) => Boolean(error?.gone) || [404, 410].includes(error?.statusCode);

export async function sendToMany(sql, usernames, payloadFor) {
  const names = [...new Set(usernames)];
  if (!names.length) return { sent: 0, reached: 0, removed: 0, errors: [] };

  // One query for who has notifications on, one for every device they own.
  const people = await sql`
    SELECT username, push_enabled FROM users WHERE username = ANY(${names})`;
  const off = new Set(people.filter((p) => p.push_enabled === false).map((p) => p.username));
  const wanted = names.filter((n) => !off.has(n));
  if (!wanted.length) return { sent: 0, reached: 0, removed: 0, errors: [] };

  const subs = await sql`
    SELECT * FROM push_subscriptions WHERE username = ANY(${wanted})`;
  if (!subs.length) return { sent: 0, reached: 0, removed: 0, errors: [] };

  const keys = await getKeys(sql);
  const results = [];

  for (let i = 0; i < subs.length; i += BATCH) {
    const slice = subs.slice(i, i + BATCH);
    const done = await Promise.all(slice.map(async (sub) => {
      const payload = typeof payloadFor === 'function' ? payloadFor(sub.username) : payloadFor;
      try {
        await deliver(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload),
          {
            vapidDetails: { subject: VAPID_SUBJECT, ...keys },
            TTL: payload.level === 'urgent' ? 60 * 60 : 60 * 60 * 24,
            urgency: payload.level === 'urgent' ? 'high' : 'normal',
          },
        );
        return { sub, ok: true };
      } catch (error) {
        return { sub, ok: false, error };
      }
    }));
    results.push(...done);
  }

  // Bookkeeping afterwards, in as few statements as possible.
  const good = results.filter((r) => r.ok).map((r) => r.sub.endpoint);
  const gone = results
    .filter((r) => !r.ok && isGone(r.error))
    .map((r) => r.sub.endpoint);
  const soft = results.filter((r) => !r.ok && !isGone(r.error));

  if (good.length) {
    await sql`UPDATE push_subscriptions SET last_ok_at = now(), fail_count = 0, last_error = NULL
              WHERE endpoint = ANY(${good})`;
  }
  if (gone.length) {
    await sql`DELETE FROM push_subscriptions WHERE endpoint = ANY(${gone})`;
  }
  if (soft.length) {
    const message = String(soft[0].error?.message || '').slice(0, 300);
    console.error('[push]', soft.length, 'refused —', message);
    await sql`UPDATE push_subscriptions SET fail_count = fail_count + 1, last_error = ${message}
              WHERE endpoint = ANY(${soft.map((r) => r.sub.endpoint)})`;
    await sql`DELETE FROM push_subscriptions WHERE fail_count >= 8`;
  }

  return {
    sent: good.length,
    reached: new Set(results.filter((r) => r.ok).map((r) => r.sub.username)).size,
    removed: gone.length,
    errors: soft.slice(0, 3).map((r) => ({
      host: hostOf(r.sub.endpoint),
      status: r.error?.statusCode || 0,
      message: String(r.error?.message || '').slice(0, 300),
    })),
  };
}

/** How many unread notifications this person has, for the icon badge. */
export async function unreadCount(sql, username) {
  const [row] = await sql`
    SELECT count(*)::int AS n FROM notifications
    WHERE username = ${username} AND read_at IS NULL`;
  return row?.n ?? 0;
}
