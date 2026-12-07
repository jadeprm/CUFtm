import { expandAccess } from './departments.js';

/**
 * Assistants & delegation model.
 *
 * Lets a principal (e.g., director, VP, department head) designate one or more
 * committee members as their assistant with fine-grained permission scopes,
 * and resolve "act on behalf of" authority cleanly across endpoints.
 */

export const ASSISTANT_SCOPES = [
  'schedule',
  'tasks',
  'meetings',
  'documents',
  'briefs',
  'mail',
  'viewAll',
  'seeGoogleTitles',
  'notify',
];

export const DEFAULT_SCOPES = {
  schedule: true,
  tasks: true,
  meetings: true,
  documents: true,
  briefs: true,
  mail: false,
  viewAll: false,
  seeGoogleTitles: false,
  notify: true,
};

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function coerceBool(value) {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return !['false', '0', '', 'no', 'off'].includes(v);
  }
  return Boolean(value);
}

/**
 * Normalizes a scopes payload into an object with boolean values for all
 * ASSISTANT_SCOPES.
 *
 * When `defaults` is true, unspecified keys fall back to DEFAULT_SCOPES while
 * explicit `false` values remain `false`. When `defaults` is false (default),
 * unspecified keys become `false`.
 */
export function normalizeScopes(raw, opts = {}) {
  const useDefaults = Boolean(opts?.defaults ?? opts?.withDefaults);
  const obj = parseJsonObject(raw);
  const out = {};
  for (const key of ASSISTANT_SCOPES) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      out[key] = coerceBool(obj[key]);
    } else {
      out[key] = useDefaults ? Boolean(DEFAULT_SCOPES[key]) : false;
    }
  }
  return out;
}

/**
 * Pure helper: returns active principal usernames that `user` assists,
 * optionally filtered to a specific scope. Safe when `user` lacks `.assisting`.
 */
export function assistingPrincipals(user, scope) {
  const list = Array.isArray(user?.assisting) ? user.assisting : [];
  const out = [];
  const seen = new Set();
  for (const row of list) {
    if (!row || !row.principal) continue;
    if (row.active === false) continue;
    if (user?.username && row.principal === user.username) continue;
    if (scope && !normalizeScopes(row.scopes)[scope]) continue;
    if (!seen.has(row.principal)) {
      seen.add(row.principal);
      out.push(row.principal);
    }
  }
  return out;
}

/**
 * Pure helper: true ONLY when `user` is NOT `principal` and has an active
 * assisting row for `principal` matching optional `scope`.
 */
export function canAssistPrincipal(user, principal, scope) {
  if (!user || !principal || user.username === principal) return false;
  const list = Array.isArray(user.assisting) ? user.assisting : [];
  const row = list.find((a) => a && a.principal === principal && a.active !== false);
  if (!row) return false;
  if (!scope) return true;
  return Boolean(normalizeScopes(row.scopes)[scope]);
}

/**
 * Pure helper: true when `user` is `target` themselves or actively assists
 * `target` with the optional `scope`.
 */
export function actsForOrSelf(user, target, scope) {
  return Boolean(user && target && (user.username === target || canAssistPrincipal(user, target, scope)));
}

/**
 * Pure helper: returns normalized scopes object for `principal`, or `null` if
 * `user` does not actively assist `principal`.
 */
export function scopeForPrincipal(user, principal) {
  if (!user || !principal || user.username === principal) return null;
  const list = Array.isArray(user.assisting) ? user.assisting : [];
  const row = list.find((a) => a && a.principal === principal && a.active !== false);
  if (!row) return null;
  return normalizeScopes(row.scopes);
}

/**
 * Pure helper: union of departments across all active assisting rows where
 * `tasks` scope is enabled, expanded via `expandAccess`.
 */
export function principalDeptsOf(user) {
  const list = Array.isArray(user?.assisting) ? user.assisting : [];
  const out = new Set();
  for (const row of list) {
    if (!row || row.active === false) continue;
    if (user?.username && row.principal === user.username) continue;
    if (!normalizeScopes(row.scopes).tasks) continue;
    const raw = [];
    if (Array.isArray(row.principalDepts)) raw.push(...row.principalDepts);
    if (row.principalDept) raw.push(row.principalDept);
    if (row.principalDepartment) raw.push(row.principalDepartment);
    for (const d of expandAccess(raw)) out.add(d);
  }
  return [...out];
}

/**
 * Pure helper: true if any active assisting row grants `viewAll`.
 */
export function hasViewAllViaAssistant(user) {
  const list = Array.isArray(user?.assisting) ? user.assisting : [];
  return list.some(
    (a) =>
      a &&
      a.active !== false &&
      (!user?.username || a.principal !== user.username) &&
      Boolean(normalizeScopes(a.scopes).viewAll),
  );
}

/**
 * Formats assisting rows (from DB `currentUser()` or `assistingForUser()`) into
 * the canonical shape attached to `user.assisting`.
 */
export function shapeAssistingRows(rawRows) {
  const rows = Array.isArray(rawRows)
    ? rawRows
    : (() => {
        if (typeof rawRows === 'string') {
          try {
            const parsed = JSON.parse(rawRows);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        }
        return [];
      })();
  return rows
    .filter((r) => r && r.principal)
    .map((r) => {
      const rawDepts = Array.isArray(r.principalRawDepts)
        ? r.principalRawDepts
        : Array.isArray(r.principalDepts)
          ? r.principalDepts
          : [];
      const dept = r.principalDept ?? r.principalDepartment ?? null;
      const depts = expandAccess([...rawDepts, ...(dept ? [dept] : [])]);
      return {
        principal: r.principal,
        roleLabel: r.roleLabel || '',
        scopes: normalizeScopes(r.scopes),
        active: r.active !== false,
        note: r.note || '',
        principalName: r.principalName || r.principal,
        principalRole: r.principalRole || '',
        principalDept: dept,
        principalDepartment: dept,
        principalDepts: depts,
        officeApproval: Boolean(r.officeApproval),
      };
    });
}

export function shapeAssistantRows(rawRows) {
  const rows = Array.isArray(rawRows)
    ? rawRows
    : (() => {
        if (typeof rawRows === 'string') {
          try {
            const parsed = JSON.parse(rawRows);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        }
        return [];
      })();
  return rows
    .filter((r) => r && r.assistant)
    .map((r) => ({
      principal: r.principal,
      assistant: r.assistant,
      name: r.name || r.assistantName || r.assistant,
      assistantName: r.assistantName || r.name || r.assistant,
      assistantRole: r.assistantRole || '',
      assistantDept: r.assistantDept || null,
      assistantAvatarV: r.assistantAvatarV || null,
      userActive: r.userActive !== false,
      roleLabel: r.roleLabel || '',
      scopes: normalizeScopes(r.scopes),
      active: Boolean(r.active),
      note: r.note || '',
      createdBy: r.createdBy || '',
      createdAt: r.createdAt || null,
      updatedAt: r.updatedAt || null,
    }));
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

/**
 * Returns active assistant usernames for `principal`, optionally matching `scope`.
 */
export async function assistantsOf(sql, principal, scope) {
  if (!principal) return [];
  const rows = await sql`
    SELECT ua.assistant, ua.scopes
    FROM user_assistants ua
    JOIN users u ON u.username = ua.assistant
    WHERE ua.principal = ${principal}
      AND ua.active = TRUE
      AND u.active = TRUE
      AND u.suspended = FALSE
    ORDER BY ua.assistant`;
  return rows
    .filter((r) => !scope || Boolean(normalizeScopes(r.scopes)[scope]))
    .map((r) => r.assistant);
}

/**
 * Returns active assistant usernames for `principal` who have `scopes.notify`
 * AND `(!requiredScope || scopes[requiredScope])`.
 */
export async function notifyAssistantsOf(sql, principal, requiredScope) {
  if (!principal) return [];
  const rows = await sql`
    SELECT ua.assistant, ua.scopes
    FROM user_assistants ua
    JOIN users u ON u.username = ua.assistant
    WHERE ua.principal = ${principal}
      AND ua.active = TRUE
      AND u.active = TRUE
      AND u.suspended = FALSE
    ORDER BY ua.assistant`;
  return rows
    .filter((r) => {
      const sc = normalizeScopes(r.scopes);
      return Boolean(sc.notify) && (!requiredScope || Boolean(sc[requiredScope]));
    })
    .map((r) => r.assistant);
}

/**
 * Returns active principals assisted by `assistant` (optionally filtered by `scope`).
 */
export async function principalsOf(sql, assistant, scope) {
  if (!assistant) return [];
  const rows = await sql`
    SELECT ua.principal, ua.role_label, ua.scopes, ua.active, ua.note,
           u.display_name, u.sheet_name, u.nickname, u.position,
           u.department, u.office_approval,
           COALESCE((SELECT json_agg(d.department)
                     FROM user_departments d WHERE d.username = u.username), '[]') AS depts
    FROM user_assistants ua
    JOIN users u ON u.username = ua.principal
    WHERE ua.assistant = ${assistant}
      AND ua.active = TRUE
      AND u.active = TRUE
      AND u.suspended = FALSE
    ORDER BY u.display_name, ua.principal`;
  const out = [];
  for (const r of rows) {
    const scopes = normalizeScopes(r.scopes);
    if (scope && !scopes[scope]) continue;
    const rawDepts = Array.isArray(r.depts)
      ? r.depts
      : (() => {
          try {
            const parsed = JSON.parse(r.depts);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        })();
    const depts = expandAccess([...rawDepts, ...(r.department ? [r.department] : [])]);
    out.push({
      principal: r.principal,
      name: r.display_name || r.sheet_name || r.nickname || r.principal,
      role: r.position || '',
      dept: r.department || null,
      department: r.department || null,
      depts,
      officeApproval: Boolean(r.office_approval),
      roleLabel: r.role_label || '',
      scopes,
      active: Boolean(r.active),
      note: r.note || '',
    });
  }
  return out;
}

/**
 * Returns active principal usernames assisted by `assistant` (optionally matching `scope`).
 */
export async function principalUsernamesOf(sql, assistant, scope) {
  const list = await principalsOf(sql, assistant, scope);
  return list.map((r) => r.principal);
}

/**
 * Loads `user.assisting` entries for `username` (mirrors `currentUser()` shape).
 */
export async function assistingForUser(sql, username) {
  if (!username) return [];
  const rows = await sql`
    SELECT ua.principal, ua.role_label, ua.scopes, ua.active, ua.note,
           p.display_name, p.sheet_name, p.nickname, p.position,
           p.department, p.office_approval,
           COALESCE((SELECT json_agg(pd.department)
                     FROM user_departments pd WHERE pd.username = p.username), '[]') AS depts
    FROM user_assistants ua
    JOIN users p ON p.username = ua.principal
    WHERE ua.assistant = ${username}
      AND ua.active = TRUE
      AND p.active = TRUE
      AND p.suspended = FALSE
    ORDER BY p.display_name, ua.principal`;
  return shapeAssistingRows(
    rows.map((r) => ({
      principal: r.principal,
      roleLabel: r.role_label,
      scopes: r.scopes,
      active: r.active,
      note: r.note,
      principalName: r.display_name || r.sheet_name || r.nickname || r.principal,
      principalRole: r.position || '',
      principalDept: r.department || null,
      principalDepartment: r.department || null,
      principalRawDepts: Array.isArray(r.depts)
        ? r.depts
        : (() => {
            try {
              const parsed = JSON.parse(r.depts);
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          })(),
      officeApproval: Boolean(r.office_approval),
    })),
  );
}

/**
 * Resolves acting on behalf of `onBehalfOf` with optional required `scope`.
 *
 * Returns `{ ok: true, effectiveUser, principal, isDelegated, scopes }` or
 * `{ ok: false, status, error }`.
 */
export async function resolveActAs(sql, actor, onBehalfOf, scope) {
  if (!actor || !actor.username) {
    return { ok: false, status: 401, error: 'NOT_SIGNED_IN' };
  }
  const target = String(onBehalfOf ?? '').trim();
  if (!target || target === actor.username) {
    return {
      ok: true,
      effectiveUser: actor,
      principal: actor.username,
      isDelegated: false,
      scopes: null,
    };
  }

  const [raw] = await sql`
    SELECT to_jsonb(u) - 'avatar' - 'password_hash' - 'password_salt' AS u,
           left(md5(u.avatar), 10) AS avatar_v,
           COALESCE((SELECT json_agg(d.department)
                     FROM user_departments d WHERE d.username = u.username), '[]') AS depts
    FROM users u
    WHERE lower(u.username) = ${target.toLowerCase()}
    LIMIT 1`;
  if (!raw) {
    return { ok: false, status: 404, error: 'NO_SUCH_USER' };
  }
  const inner = typeof raw.u === 'string' ? JSON.parse(raw.u) : raw.u;
  if (!inner.active || inner.suspended) {
    return { ok: false, status: 404, error: 'NO_SUCH_USER' };
  }

  // Case-insensitive match to self
  if (inner.username === actor.username) {
    return {
      ok: true,
      effectiveUser: actor,
      principal: actor.username,
      isDelegated: false,
      scopes: null,
    };
  }

  const [link] = await sql`
    SELECT scopes, active
    FROM user_assistants
    WHERE principal = ${inner.username}
      AND assistant = ${actor.username}
      AND active = TRUE`;
  if (!link) {
    return { ok: false, status: 403, error: 'NOT_ASSISTANT' };
  }

  const scopes = normalizeScopes(link.scopes);
  if (scope && !scopes[scope]) {
    return { ok: false, status: 403, error: 'ASSISTANT_SCOPE_DENIED' };
  }

  const depts = Array.isArray(raw.depts)
    ? raw.depts
    : (() => {
        try {
          const parsed = JSON.parse(raw.depts);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })();

  const effectiveUser = {
    ...inner,
    avatar_v: raw.avatar_v || null,
    departments: depts,
    office_approval: Boolean(inner.office_approval),
    officeApproval: Boolean(inner.office_approval),
  };

  return {
    ok: true,
    effectiveUser,
    principal: inner.username,
    isDelegated: true,
    scopes,
  };
}

/**
 * Lists all assistant links configured for a principal (active and paused).
 */
export async function listAssistantsForPrincipal(sql, principal) {
  if (!principal) return [];
  const rows = await sql`
    SELECT ua.principal, ua.assistant, ua.role_label, ua.scopes, ua.active,
           ua.note, ua.created_by, ua.created_at, ua.updated_at,
           u.display_name, u.sheet_name, u.nickname, u.position,
           u.department, u.active AS user_active, u.suspended AS user_suspended,
           left(md5(u.avatar), 10) AS avatar_v
    FROM user_assistants ua
    JOIN users u ON u.username = ua.assistant
    WHERE ua.principal = ${principal}
    ORDER BY ua.active DESC, u.display_name, ua.assistant`;
  return shapeAssistantRows(
    rows.map((r) => ({
      principal: r.principal,
      assistant: r.assistant,
      name: r.display_name || r.sheet_name || r.nickname || r.assistant,
      assistantName: r.display_name || r.sheet_name || r.nickname || r.assistant,
      assistantRole: r.position || '',
      assistantDept: r.department || null,
      assistantAvatarV: r.avatar_v || null,
      userActive: Boolean(r.user_active) && !r.user_suspended,
      roleLabel: r.role_label || '',
      scopes: r.scopes,
      active: Boolean(r.active),
      note: r.note || '',
      createdBy: r.created_by || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  );
}

/**
 * Lists all assistant links across all principals (for admin overview).
 */
export async function listAllAssistantLinks(sql) {
  const rows = await sql`
    SELECT ua.principal, ua.assistant, ua.role_label, ua.scopes, ua.active,
           ua.note, ua.created_by, ua.created_at, ua.updated_at,
           p.display_name AS p_display_name, p.sheet_name AS p_sheet_name, p.nickname AS p_nickname,
           p.position AS p_position, p.department AS p_department, p.office_approval AS p_office_approval,
           a.display_name AS a_display_name, a.sheet_name AS a_sheet_name, a.nickname AS a_nickname,
           a.position AS a_position, a.department AS a_department,
           a.active AS a_user_active, a.suspended AS a_user_suspended
    FROM user_assistants ua
    JOIN users p ON p.username = ua.principal
    JOIN users a ON a.username = ua.assistant
    ORDER BY ua.active DESC, p.display_name, a.display_name, ua.principal, ua.assistant`;
  return rows.map((r) => ({
    principal: r.principal,
    principalName: r.p_display_name || r.p_sheet_name || r.p_nickname || r.principal,
    principalRole: r.p_position || '',
    principalDept: r.p_department || null,
    officeApproval: Boolean(r.p_office_approval),
    assistant: r.assistant,
    assistantName: r.a_display_name || r.a_sheet_name || r.a_nickname || r.assistant,
    assistantRole: r.a_position || '',
    assistantDept: r.a_department || null,
    userActive: Boolean(r.a_user_active) && !r.a_user_suspended,
    roleLabel: r.role_label || '',
    scopes: normalizeScopes(r.scopes),
    active: Boolean(r.active),
    note: r.note || '',
    createdBy: r.created_by || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

/**
 * Creates or updates an assistant link.
 * New links fill omitted scope keys from DEFAULT_SCOPES; updates preserve
 * existing scope keys unless explicitly overridden in `scopes`.
 */
export async function upsertAssistantLink(sql, { principal, assistant, roleLabel, scopes, active, note, actor }) {
  const [existing] = await sql`
    SELECT principal, assistant, role_label, scopes, active, note, created_by
    FROM user_assistants
    WHERE principal = ${principal} AND assistant = ${assistant}`;

  let nextScopes;
  if (!existing) {
    nextScopes = normalizeScopes(scopes, { defaults: true });
  } else if (scopes === undefined) {
    nextScopes = normalizeScopes(existing.scopes);
  } else {
    const base = normalizeScopes(existing.scopes);
    const patch = parseJsonObject(scopes);
    const merged = { ...base };
    for (const key of ASSISTANT_SCOPES) {
      if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) {
        merged[key] = coerceBool(patch[key]);
      }
    }
    nextScopes = normalizeScopes(merged);
  }

  const nextRoleLabel = roleLabel !== undefined
    ? String(roleLabel ?? '').trim().slice(0, 80)
    : (existing ? existing.role_label || '' : '');
  const nextNote = note !== undefined
    ? String(note ?? '').trim().slice(0, 300)
    : (existing ? existing.note || '' : '');
  const nextActive = active !== undefined
    ? Boolean(active)
    : (existing ? Boolean(existing.active) : true);
  const createdBy = String(actor || principal).trim().slice(0, 64);

  const [saved] = await sql`
    INSERT INTO user_assistants (principal, assistant, role_label, scopes, active, note, created_by)
    VALUES (${principal}, ${assistant}, ${nextRoleLabel}, ${JSON.stringify(nextScopes)}::jsonb,
            ${nextActive}, ${nextNote}, ${createdBy})
    ON CONFLICT (principal, assistant) DO UPDATE SET
      role_label = EXCLUDED.role_label,
      scopes     = EXCLUDED.scopes,
      active     = EXCLUDED.active,
      note       = EXCLUDED.note,
      updated_at = now()
    RETURNING principal, assistant, role_label, scopes, active, note, created_by, created_at, updated_at`;

  return {
    principal: saved.principal,
    assistant: saved.assistant,
    roleLabel: saved.role_label || '',
    scopes: normalizeScopes(saved.scopes),
    active: Boolean(saved.active),
    note: saved.note || '',
    createdBy: saved.created_by || '',
    createdAt: saved.created_at,
    updatedAt: saved.updated_at,
  };
}

/**
 * Removes an assistant link. Returns true if a row was deleted.
 */
export async function removeAssistantLink(sql, principal, assistant) {
  if (!principal || !assistant) return false;
  const rows = await sql`
    DELETE FROM user_assistants
    WHERE principal = ${principal} AND assistant = ${assistant}
    RETURNING principal`;
  return rows.length > 0;
}
