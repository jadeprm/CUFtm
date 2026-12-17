/**
 * Who has to sign a document, and in what order.
 *
 * The committee's chain is staff → unit head → department head → project
 * director → secretary. Two rules shape everything else.
 *
 * A document only ever climbs. It enters the chain immediately ABOVE whoever
 * uploaded it, so a department head's letter does not come back to them for
 * their own approval, and a letter from the project director goes straight to
 * the secretary. Nobody approves their own work.
 *
 * And the chain is FROZEN when the document is submitted. Who had to sign is a
 * fact about that document on that day; if somebody changes job in November,
 * the letter they signed in September must still say they signed it.
 */

import { assistingPrincipals } from './assistants.js';

export const ROLES = ['secretaryCheck', 'author', 'unitHead', 'deptHead', 'divisionHead', 'director', 'external', 'secretary', 'sender'];

/**
 * The roles that approve, in the order a letter climbs through them. The last
 * step of a chain is never one of these: it is whoever SENDS the finished
 * letter, which is either เลขานุการ or the writer themselves.
 */
/**
 * `secretaryCheck` is first because it happens first: เลขานุการ reads the
 * letter before anybody is asked to sign it. See proposeChain for why.
 */
export const APPROVAL_ROLES = ['secretaryCheck', 'author', 'unitHead', 'deptHead', 'divisionHead', 'director', 'external'];
export const SENDING_ROLES = ['secretary', 'sender'];
export const isSendingRole = (role) => SENDING_ROLES.includes(role);

/**
 * Which roles put a signature into the PDF, rather than merely approving.
 *
 * This is the DEFAULT for a step, not a rule about it. Signing and approving
 * are different acts and the committee needs them apart in both directions: a
 * department head may want to approve a letter without their signature showing
 * on it, and the project director's own letter needs his signature even though
 * there is nobody above him to approve it. So a step carries its own `signs`
 * flag, seeded from here and overridable.
 */
export const SIGNING_ROLES = ['author', 'deptHead', 'divisionHead', 'director', 'external'];
export const signsPdf = (role) => SIGNING_ROLES.includes(role);

export const ROLE_TH = {
  secretaryCheck: 'เลขานุการ (ตรวจเอกสาร)',
  author: 'ผู้จัดทำ',
  unitHead: 'หัวหน้าหน่วยย่อย',
  deptHead: 'ประธานฝ่าย',
  divisionHead: 'ประธานฝ่ายอำนวยการใหญ่',
  director: 'ประธานโครงการ',
  external: 'ผู้ลงนามภายนอก',
  secretary: 'เลขานุการ',
  sender: 'ผู้ส่งเอกสาร',
};

/**
 * How many ประธานฝ่าย a chain will propose on its own.
 *
 * Several ฝ่าย are run by two people and a letter from that ฝ่าย carries both
 * signatures, so proposing only the senior one meant somebody had to notice
 * the second was missing — and the form had no way to add them. Four is a
 * ceiling against a roster where is_head has been set too freely; anybody
 * proposed can be removed in the form.
 */
const MAX_CO_HEADS = 4;

/**
 * How high somebody sits, which is where a document from them starts.
 *
 * Secretaries are deliberately not on this ladder. They watch every document
 * and send the finished ones, but they do not approve, so ranking them among
 * the approvers would be meaningless. Their own documents are handled as staff
 * documents by the caller.
 */
export function rankOf(person) {
  if (!person) return 0;
  if (isTopDirector(person)) return 3;
  if (person.is_head || person.isHead) return 2;
  return 1;                      // staff, and unit heads the roster cannot see
}

/**
 * Who may sign as ประธานโครงการ: the three at the top of the chart — the
 * director and the two deputies.
 *
 * Read from the TITLE in the roster rather than from who holds an Admin
 * account. Those used to be the same question and are not: ต๊อดติ runs
 * ฝ่ายอำนวยการใหญ่ and is a Co-Admin because he has to manage people, which
 * is no reason for the form to offer him as ประธานโครงการ. The roster's
 * ตำแหน่ง column says who actually holds the post, and that is the one place
 * the committee keeps it up to date.
 */
const EXEC_TITLE = /^(ประธานโครงการ|รองประธานโครงการ)/;

export const isDirector = (person) => {
  if (!person) return false;
  if (EXEC_TITLE.test(String(person.position || '').trim())) return true;
  return person.department === 'exec' && Boolean(person.is_head || person.isHead);
};

/**
 * Who has nobody above them, which is where their own letters start.
 *
 * Narrower than isDirector on purpose: a รองประธาน may SIGN as ประธานโครงการ
 * on somebody else's letter, but their own still goes up to the ประธานโครงการ
 * — they are a deputy, not an equal.
 */
export const isTopDirector = (person) =>
  Boolean(person) &&
  (/^ประธานโครงการ/.test(String(person.position || '').trim()) || person.access === 'admin');

/**
 * The order candidates are offered in, best first.
 *
 * There was no order at all before this: the roster came back in whatever
 * order the database felt like, so which ประธานฝ่ายอำนวยการใหญ่ the form
 * suggested could change between two uploads on the same afternoon. Title
 * first, because that is what the job actually is; then whether the roster
 * marks them a head; then the name, so the answer is the same every time.
 */
const titleScore = (person) => {
  const title = String(person.position || '').trim();
  if (/^ประธานโครงการ/.test(title)) return 6;
  if (/^รองประธานโครงการ/.test(title)) return 5;
  if (/^ประธานฝ่าย/.test(title)) return 4;
  if (/^(รองประธานฝ่าย|หัวหน้าฝ่าย)/.test(title)) return 3;
  if (/^(ผู้ช่วยประธานฝ่าย|หัวหน้า)/.test(title)) return 2;
  return 1;
};

const nameOf = (person) =>
  String(person.display_name || person.displayName || person.username || '');

export const bySeniority = (a, b) =>
  titleScore(b) - titleScore(a) ||
  (Number(Boolean(b.is_head || b.isHead)) - Number(Boolean(a.is_head || a.isHead))) ||
  nameOf(a).localeCompare(nameOf(b), 'th');

/**
 * A head secretary.
 *
 * Read from the roster rather than kept as a separate list: somebody whose
 * title says หัวหน้าฝ่ายเลขานุการ is one, and the tick box on the admin page is
 * the one place it changes after that. Two things follow from being one — the
 * power to bring more secretaries in, and the power to decide which of them a
 * document lands on.
 */
export const isHeadSecretary = (person) =>
  Boolean(person) && isSecretary(person) && Boolean(person.is_head || person.isHead);

/** Who may add secretaries, and who may move a document between them. */
export const canManageSecretaries = (person) =>
  Boolean(person) && (isHeadSecretary(person) ||
    person.access === 'admin' || person.access === 'coadmin');

/**
 * Which secretary a new document should land on.
 *
 * Two ways, because neither suits every committee. 'department' honours a
 * mapping the head secretaries set — ฝ่ายเนื้อหา always goes to this person —
 * and falls back to spreading the load when a department has nobody assigned.
 * 'random' simply spreads it.
 *
 * Random rather than round-robin on purpose: round-robin needs a counter that
 * every request has to read and write, and the fairness it buys over a term's
 * worth of documents is not worth a shared row that every upload contends on.
 */
export function pickSecretary(candidates, { mode = 'random', byDepartment = {}, department } = {}) {
  const names = candidates.map((p) => (typeof p === 'string' ? p : p.username));
  if (!names.length) return null;

  if (mode === 'department' && department) {
    const wanted = byDepartment[department];
    if (wanted && names.includes(wanted)) return wanted;
  }
  return names[Math.floor(Math.random() * names.length)];
}

export const isSecretary = (person) =>
  Boolean(person) && (person.department === 'secretariat' ||
    (person.departments || []).includes('secretariat'));

/**
 * The people who could fill each role, best first.
 *
 * Returned as candidate LISTS rather than single names because the roster
 * cannot always tell: a department may have two heads, and it has no idea at
 * all which member runs a section. The uploader confirms the actual people, so
 * a wrong guess here costs a tap rather than sending a letter to the wrong
 * person.
 */
export function candidatesFor(role, { people, department, unit, uploader, parent = null }) {
  const active = people.filter((p) => p.active !== false && !p.suspended);
  const inDept = (p) =>
    p.department === department || (p.departments || []).includes(department);

  switch (role) {
    // The one role that is never a choice: the author is whoever wrote it.
    case 'author':
      return [uploader];

    case 'unitHead':
      // Someone in the same section whose title says they lead it, and who is
      // not already the department head — that is the next step up, not this one.
      return active.filter((p) =>
        p.username !== uploader.username &&
        inDept(p) && unit && p.unit === unit &&
        !(p.is_head || p.isHead) &&
        /หัวหน้า|ประธาน|head|lead/i.test(p.position || '')).sort(bySeniority);

    case 'deptHead':
      return active.filter((p) =>
        p.username !== uploader.username &&
        inDept(p) && (p.is_head || p.isHead) && !isDirector(p)).sort(bySeniority);

    /**
     * ประธานฝ่ายอำนวยการใหญ่ — the head of the division a ฝ่าย sits under.
     *
     * อำนวยการ 1, 2 and 3 each have their own ประธานฝ่าย and all three sit
     * under ฝ่ายอำนวยการใหญ่, so their letters pass through that chair before
     * they reach ประธานโครงการ.
     *
     * Matched on somebody's HOME department rather than their access list: a
     * head of อำนวยการ 2 usually has access to the whole division, and that
     * must not make them their own next approver.
     */
    case 'divisionHead':
      return active.filter((p) =>
        p.username !== uploader.username &&
        parent && p.department === parent &&
        (p.is_head || p.isHead) && !isDirector(p)).sort(bySeniority);

    case 'director': {
      // The ประธานโครงการ proper before the deputies — see bySeniority.
      const top = active
        .filter((p) => p.username !== uploader.username && isDirector(p))
        .sort(bySeniority);
      /**
       * A committee that has not filled its ตำแหน่ง column in yet still has
       * to be able to send a letter, so the people who run the system stand
       * in rather than the role being offered with nobody in it.
       */
      return top.length ? top : active.filter((p) =>
        p.username !== uploader.username && (p.access === 'admin' || p.access === 'coadmin'));
    }

    /**
     * Checking first and sending last are the same desk, so the same people.
     * The uploader is NOT filtered out here: a secretary's own letter is
     * still posted by the secretariat, which may well be them — it is the
     * CHECKING step that a secretary's own document skips, and proposeChain
     * is where that is decided.
     */
    case 'secretaryCheck':
    case 'secretary': {
      const secs = active.filter((p) => isSecretary(p));
      // A committee with no secretariat member yet must still be able to
      // finish a document, so the admins stand in rather than the chain
      // ending at a step nobody can ever take.
      return (secs.length
        ? secs
        : active.filter((p) => p.access === 'admin' || p.access === 'coadmin')).sort(bySeniority);
    }

    default:
      return [];
  }
}

/**
 * The chain a document from this person should follow.
 *
 * Every role above the uploader's own rank, in order, with the best candidate
 * pre-selected. A role with nobody to fill it is returned with an empty
 * candidate list rather than being dropped silently — the upload page shows it
 * as needing a choice, because a missing approver is something a person has to
 * decide about, not something software should quietly skip.
 */
export function proposeChain(uploader, {
  people, department, unit, parent = null, secretaryPick = null, sendMode = 'secretary',
} = {}) {
  const rank = isSecretary(uploader) ? 1 : rankOf(uploader);
  const wanted = [];
  const pick = (role) => candidatesFor(role, { people, department, unit, uploader, parent });

  /**
   * ประกาศ (sendMode 'announce'): nobody receives it, so there is no
   * secretariat check, no chain of heads and no address — only the ประธาน
   * โครงการ signs (or, when the ประธานโครงการ is the one writing it, their own
   * author step), and whoever wrote it publishes it.
   */
  const announcing = sendMode === 'announce';

  /**
   * เลขานุการ reads the letter FIRST, before anybody is asked to sign it.
   *
   * Asked for on 12 November, and the reason is the order the work was
   * actually happening in. The secretariat are the ones who know what a
   * หนังสือราชการ has to look like — the เลขที่, the หัวจดหมาย, the wording
   * of the ขอความอนุเคราะห์ — and they were only seeing the letter at the
   * very end, with four signatures already on it. A format mistake found
   * there costs all four of those signatures again. Found here it costs
   * nothing: nobody has signed anything yet.
   *
   * Two documents skip it, both for the same reason — there is nobody for
   * the secretariat to check ahead of:
   *   · a letter written BY a secretary, who would be checking their own, and
   *   · a letter whose writer is posting it themselves (sendMode 'self'),
   *     which never goes near the secretariat at all.
   */
  if (announcing) {
    wanted.push(rank >= 3 ? 'author' : 'director', 'sender');
  }
  const secretaryChecks = !announcing && sendMode === 'secretary' && !isSecretary(uploader);
  if (secretaryChecks) wanted.push('secretaryCheck');

  /**
   * The uploader's own signature, when the letter is theirs to sign.
   *
   * The chain only climbs, so somebody at the top of it gets no step of their
   * own — which is correct for APPROVAL (nobody approves their own work) and
   * quite wrong for SIGNING. A letter from the project director still carries
   * the project director's signature; it simply is not waiting on anybody
   * else's permission to do so. This step is his own, and it signs.
   *
   * Only for people whose signature is what a letter from them would carry — a
   * staff member's letter goes out over their head's name, not theirs.
   */
  if (!announcing && !isSecretary(uploader) && rank >= 2) wanted.push('author');

  // Only a staff member has a unit head above them, and only if the document
  // belongs to a section at all.
  if (!announcing && rank < 2 && unit) wanted.push('unitHead');

  /**
   * One step per ประธานฝ่าย, not one step for the ฝ่าย.
   *
   * Each co-chair signs in their own box, so each needs a step of their own;
   * `pick` is passed down so the form can swap any of them for someone else.
   */
  if (!announcing && rank < 2) {
    const heads = pick('deptHead');
    const many = heads.slice(0, MAX_CO_HEADS);
    for (let i = 0; i < Math.max(1, many.length); i += 1) wanted.push({ role: 'deptHead', nth: i });
  }

  /**
   * The division chair, for a ฝ่าย that sits under one.
   *
   * Kept even when the roster offers nobody: a letter from อำนวยการ 2 does go
   * through อำนวยการใหญ่, so the right answer to "the roster cannot tell me
   * who" is to ask the person uploading, not to quietly skip a signature.
   */
  if (!announcing && parent && parent !== department) wanted.push('divisionHead');

  if (!announcing && rank < 3) wanted.push('director');
  // Whoever actually posts it. The chain always ends on one of these two.
  if (!announcing) wanted.push(sendMode === 'self' ? 'sender' : 'secretary');

  let chosenSecretary;
  return wanted.map((want, i) => {
    const role = typeof want === 'string' ? want : want.role;
    const nth = typeof want === 'string' ? 0 : want.nth;
    const options = pick(role);

    let chosen;
    if (role === 'sender') chosen = uploader.username;
    /**
     * The same secretary at both ends.
     *
     * Whoever reads it first is the one who posts it, so the letter is one
     * person's piece of work rather than two half-reads by two desks. The
     * choice is made once and reused.
     */
    else if (role === 'secretaryCheck' || role === 'secretary') {
      if (chosenSecretary === undefined) {
        chosenSecretary = (secretaryPick ? secretaryPick(options) : null) || options[0]?.username || null;
      }
      chosen = chosenSecretary;
    }
    // Co-chairs take one candidate each, in order, so two steps are two people.
    else chosen = options[nth]?.username || null;

    return {
      position: i + 1,
      role,
      username: chosen || null,
      options: role === 'sender' ? [uploader.username] : options.map((p) => p.username),
      signs: role === 'sender' ? false : signsPdf(role),
    };
  }).filter((step) => step.role !== 'unitHead' || step.options.length);
}

/** The step a document is waiting on, or null when nothing is outstanding. */
export const pendingStep = (steps) =>
  [...(steps || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .find((s) => s && s.state === 'waiting') || null;

/** The active/waiting step currently at the front of the chain. */
const activeWaitingStep = (steps) =>
  [...(steps || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .find((s) => s && (s.state === 'waiting' || s.state === 'active')) || null;

/**
 * Whether this person may act on the document right now.
 *
 * Only the person the waiting step names, or somebody that person has
 * authorised in advance in `signature_delegates` (?do=delegates).
 *
 * This used to be open to anybody named anywhere in the same chain (asked for
 * on 18 October, for a letter stuck on one ประธานฝ่าย who was in an exam).
 * It had to close, because approve() stamps the STEP OWNER's saved signature
 * and the chain is written by the uploader — who can always put themselves in
 * it as the author or the sender. A member could name the director, name
 * themselves as sender, press approve, and the director's handwriting went on
 * a letter the director never saw. Standing in now needs the owner's own
 * authorisation, given in advance, which is exactly what a delegate is.
 *
 * It is still not a licence to skip ahead: the chain advances one step at a
 * time, and a delegate's press is recorded separately (`acted_by`).
 *
 * Strict boundary: personal assistants (`user_assistants`) NEVER gain approval
 * or signing authority here — a stand-in must be the step owner or explicitly
 * authorised in `signature_delegates`.
 */
export function canAct(user, doc, steps, delegates) {
  if (!user || !doc) return false;
  if (doc.stage !== 'approving') return false;
  // The last step is sending, not approving — see canSend.
  const step = pendingStep(steps);
  if (!step || isSendingRole(step.role)) return false;
  /**
   * เลขานุการ's read-through signs nothing and is the secretariat's shared
   * work: the person named, any other secretary covering for them, and the
   * admins. Never the rest of the chain — that would be people passing their
   * own work.
   */
  if (step.role === 'secretaryCheck') {
    return step.username === user.username || isSecretary(user) || canManageSecretaries(user);
  }
  // External signers sign exclusively through their emailed token link;
  // internal members cannot click approve on an external person's behalf.
  if (step.role === 'external') return false;
  if (step.username === user.username) return true;
  return holdsDelegation(user, step.username, delegates);
}

/** Whether `owner` has authorised this user, in advance, to act for them. */
function holdsDelegation(user, owner, delegates) {
  if (!user || !owner) return false;
  const delList = Array.isArray(delegates)
    ? delegates
    : Array.isArray(user.signatureDelegates)
      ? user.signatureDelegates
      : [];
  return delList.some((d) => (typeof d === 'string' ? d : d?.owner) === owner);
}

/**
 * Whether this person is named in the chain but the step that is waiting is
 * somebody else's, and they hold no authorisation from that person — so the
 * API can say "this step is X's" rather than a bare "not your turn".
 */
export function isSomeoneElsesStep(user, doc, steps, delegates) {
  if (!user || !doc || doc.stage !== 'approving') return false;
  const step = pendingStep(steps);
  if (!step || isSendingRole(step.role) || step.role === 'secretaryCheck') return false;
  if (!step.username || step.username === user.username) return false;
  if (!(steps || []).some((s) => s && s.username === user.username)) return false;
  return !canAct(user, doc, steps, delegates);
}

/**
 * Who may mark a document as pre-checked (secretary review/prep) without
 * approving or advancing the chain.
 */
export function canPrecheckDocument(user, doc, steps) {
  if (!user || !doc) return false;
  if (doc.stage === 'sent' || doc.stage === 'done' || doc.stage === 'rejected') return false;
  const assisted = assistingPrincipals(user, 'documents');
  const step = activeWaitingStep(steps);
  if (step && step.username) {
    if (step.username === user.username) return true;
    if (step.role !== 'external' && step.role !== 'secretaryCheck' && step.role !== 'secretary' &&
        assisted.includes(step.username)) {
      return true;
    }
  }
  const onBehalfOf = doc.on_behalf_of || doc.onBehalfOf || '';
  if (onBehalfOf && assisted.includes(onBehalfOf)) {
    return !doc.stage || ['open', 'approving', 'draft', 'drafting', 'secretary'].includes(doc.stage);
  }
  return false;
}

/**
 * Who may put a corrected file in place of the one under review.
 *
 * Anyone above the uploader in this document's own chain, so a head who spots
 * a typo can fix it rather than bouncing the whole thing back to the start.
 * The person who uploaded it may also replace it while nobody has signed yet.
 * Nobody's signature survives a replacement but the replacer's own: the API
 * (replaceFile) puts every other approval back to waiting and tells those
 * people, so being named in the chain — which the uploader controls — never
 * lets anyone carry signatures over onto content the signers did not see.
 * A `documents`-scoped assistant may replace while waiting on their principal's
 * step, or on a rejected/draft document drafted on their principal's behalf.
 */
export function canReplaceFile(user, doc, steps) {
  if (!user || !doc) return false;
  const list = steps || [];
  const assisted = assistingPrincipals(user, 'documents');
  const onBehalfOf = doc.on_behalf_of || doc.onBehalfOf || '';
  if (doc.stage === 'rejected' || doc.stage === 'draft') {
    return Boolean(onBehalfOf && assisted.includes(onBehalfOf));
  }
  if (doc.stage !== 'approving') return false;
  const named = list.some((s) => s && s.username === user.username);
  if (named) return true;
  const uploader = doc.created_by || doc.createdBy || doc.uploader || '';
  if (uploader === user.username) {
    return !list.some((s) => s && s.state === 'approved');
  }
  const step = activeWaitingStep(list);
  return Boolean(
    step &&
    step.role !== 'external' &&
    step.role !== 'secretaryCheck' &&
    step.role !== 'secretary' &&
    step.username &&
    assisted.includes(step.username),
  );
}

/**
 * Whether this person may throw the document away entirely.
 *
 * The uploader may, but only while nobody above them has acted: once a head
 * has put their name to something, it is no longer the uploader's alone to
 * erase. Admins may always, because somebody has to be able to clear a mistake.
 */
export function canDeleteDocument(user, doc, steps) {
  if (!user || !doc) return false;
  if (user.access === 'admin' || user.access === 'coadmin') return true;
  if ((doc.created_by || doc.createdBy) !== user.username) return false;
  // The author's own signature is not somebody above them having acted — a
  // head who signs their own letter on upload may still withdraw it.
  return !(steps || []).some((s) =>
    s.role !== 'author' && (s.state === 'approved' || s.state === 'rejected'));
}

/**
 * Who may mark the letter as gone out.
 *
 * Whoever the last step names — เลขานุการ, or the writer when they said they
 * would send it themselves. A head secretary may also step in for a secretary
 * who is away, which is how it worked before this step had a name.
 */
export function canSend(user, doc, steps) {
  if (!user || !doc) return false;
  if (doc.stage === 'sent' || doc.stage === 'rejected') return false;
  const step = pendingStep(steps);
  if (!step || !isSendingRole(step.role)) return false;
  if (step.username === user.username) return true;
  /**
   * Standing in for somebody else is deliberately narrow. เลขานุการ's work is
   * shared, so the head secretaries and the admins can post any letter that is
   * waiting on a secretary. A letter whose writer said they would post it
   * themselves is theirs, and offering a secretary a ส่งแล้ว button on it
   * would invite somebody to close a letter they know nothing about — only
   * the admins can, and only so that one unreachable person cannot strand it.
   */
  if (step.role === 'secretary') return canManageSecretaries(user);
  return user.access === 'admin' || user.access === 'coadmin';
}

/**
 * Who may send the letter back for a correction.
 *
 * Whoever it is sitting with: the approver whose turn it is, and — this is
 * the part that was missing — เลขานุการ when it has reached them to be
 * posted. They are the last read-through before a letter leaves the
 * university, and they were finding the mistakes with nothing to do about
 * them but post it anyway or ring the writer. Standing in for an absent
 * secretary counts, by the same rule as posting it (see canSend); nobody
 * else can bounce a letter they are not holding, except an active
 * `documents`-scoped assistant when waiting on their principal's step.
 */
export function canBounce(user, doc, steps, delegates) {
  if (!user || !doc) return false;
  // Not 'approving': once it reaches the sending step the stage is
  // 'secretary', and that is precisely when this matters.
  if (doc.stage === 'sent' || doc.stage === 'done' || doc.stage === 'rejected') return false;
  if (canAct(user, doc, steps, delegates) || canSend(user, doc, steps)) return true;
  /**
   * Sending a letter back is still open to anybody in its chain while it is
   * waiting on an approver (the 18 October rule). A ตีกลับ puts nobody's
   * signature on anything, so it did not have to close with canAct — and
   * revive() treats a letter sent back by somebody other than the step's own
   * person as unreviewed, so it cannot be used to re-stamp signatures onto a
   * swapped file.
   */
  if (isSomeoneElsesStep(user, doc, steps, delegates)) return true;
  const assisted = assistingPrincipals(user, 'documents');
  if (!assisted.length) return false;
  const step = activeWaitingStep(steps);
  if (step &&
      step.role !== 'external' &&
      step.role !== 'secretaryCheck' &&
      step.role !== 'secretary' &&
      step.username &&
      assisted.includes(step.username)) {
    return true;
  }
  const onBehalfOf = doc.on_behalf_of || doc.onBehalfOf || '';
  return Boolean(doc.stage === 'draft' && onBehalfOf && assisted.includes(onBehalfOf));
}

/**
 * Who may move a signature that has already gone onto the letter.
 *
 * A box is placed before anybody has seen the finished page, so the first
 * time it is obvious that a signature sits on top of a line of text is after
 * it has been stamped. Until now the only way out was to ตีกลับ the letter and
 * start the chain again — four people re-approving a document whose words
 * nobody disputed, because a box was two centimetres too low.
 *
 * Moving one is safe in a way that re-approving is not: the signed copy is
 * always rebuilt from the untouched original, so nothing about who agreed to
 * what changes — only where their name is drawn. The act is written into the
 * document's history with the name of whoever did it.
 *
 * Offered to the signature's owner, to whoever stood in for them, to the
 * person who wrote the letter (they placed the boxes and are the one chased
 * to fix them), and to admins. Never once the letter has been sent: at that
 * point the recipient's copy is the record and this one has to match it.
 */
export function canMoveMark(user, doc, step) {
  if (!user || !doc || !step) return false;
  if (doc.sent_at || doc.sentAt) return false;
  if (doc.stage === 'sent' || doc.stage === 'rejected') return false;
  if (step.state !== 'approved') return false;
  // Nothing is drawn for a step that approved without stamping, and a step
  // whose role never signs has no box to move.
  if (step.signs === false || !signsPdf(step.role)) return false;
  const who = user.username;
  if (step.username === who) return true;
  if ((step.acted_by || step.actedBy) === who) return true;
  if ((step.signed_by || step.signedBy) === who) return true;
  if ((doc.created_by || doc.createdBy) === who) return true;
  return user.access === 'admin';
}

/**
 * Who may bring a rejected letter back, with a corrected file.
 *
 * A ตีกลับ used to be the end of a letter: the PDFs are deleted and the only
 * way forward was a brand-new document, which meant everybody who had already
 * signed had to sign the same letter a second time — for a typo in the date.
 * The chain, the approvals and where each signature sits were all still on
 * record; only the file they were stamped onto was gone.
 *
 * So the letter can be revived by putting the corrected PDF in. The signatures
 * already given are stamped back onto it from the record (see revive), and the
 * step that sent it back goes to the front of the queue again — the person who
 * said no is the person who has to look at the correction and say yes. Nothing
 * before them is disturbed; they already approved this letter and are not
 * asked again.
 *
 * Who: เลขานุการ and whoever sends the letter, Co-Admins and Admins, and the
 * person who wrote it — they are the one holding the corrected file.
 */
export function canRevive(user, doc, steps) {
  if (!user || !doc) return false;
  if (doc.stage !== 'rejected') return false;
  if (user.access === 'admin' || user.access === 'coadmin') return true;
  if (isSecretary(user)) return true;
  if ((doc.created_by || doc.createdBy || doc.uploader) === user.username) return true;
  const onBehalfOf = doc.on_behalf_of || doc.onBehalfOf || '';
  if (onBehalfOf && (onBehalfOf === user.username || assistingPrincipals(user, 'documents').includes(onBehalfOf))) {
    return true;
  }
  // Whoever this particular letter goes out through, secretary or not.
  return (steps || []).some((s) => isSendingRole(s.role) && s.username === user.username);
}

/** Secretaries watch everything; everyone else sees what concerns them. */
export function canSeeDocument(user, doc, steps, readers) {
  if (!user || !doc) return false;
  if (isSecretary(user) || user.access === 'admin' || user.access === 'coadmin') return true;
  const uploader = doc.created_by || doc.createdBy || doc.uploader || '';
  const onBehalfOf = doc.on_behalf_of || doc.onBehalfOf || '';
  if (uploader && uploader === user.username) return true;
  if (onBehalfOf && onBehalfOf === user.username) return true;
  const stepUsers = (steps || []).map((s) => s?.username).filter(Boolean);
  if (stepUsers.includes(user.username)) return true;
  const readerUsers = (readers || []).map((r) => (typeof r === 'string' ? r : r?.username)).filter(Boolean);
  if (readerUsers.includes(user.username)) return true;
  const assisted = assistingPrincipals(user, 'documents');
  if (!assisted.length) return false;
  const related = new Set([uploader, onBehalfOf, ...stepUsers, ...readerUsers].filter(Boolean));
  return assisted.some((p) => related.has(p));
}

/**
 * The progress bar, as data.
 *
 * One entry per step plus the two ends, each carrying when it happened and who
 * did it. Built here rather than in the interface so the chat, the digest and
 * the page all describe a document's position the same way.
 */
export function progressOf(doc, steps) {
  const ordered = [...steps].sort((a, b) => a.position - b.position);
  const out = [{
    key: 'submitted',
    label: 'ส่งเรื่อง',
    state: 'done',
    at: doc.created_at || doc.createdAt,
    username: doc.created_by || doc.createdBy,
  }];

  for (const step of ordered) {
    out.push({
      key: `step-${step.position}`,
      label: ROLE_TH[step.role] || step.role,
      role: step.role,
      state: step.state,
      at: step.acted_at || step.actedAt || null,
      username: step.username,
      // Who really dealt with it, when that was somebody else in the chain,
      // and whose signature went on — see canAct and approve().
      actedBy: step.acted_by || step.actedBy || null,
      signedBy: step.signed_by || step.signedBy || null,
      comment: step.comment || '',
      signs: step.signs === undefined || step.signs === null ? signsPdf(step.role) : Boolean(step.signs),
      extName: step.ext_name || step.extName || null,
      extEmail: step.ext_email || step.extEmail || null,
      extPosition: step.ext_position || step.extPosition || null,
      viewedAt: step.viewed_at || step.viewedAt || null,
      tokenExpiresAt: step.token_expires_at || step.tokenExpiresAt || null,
      hasToken: Boolean(step.token_hash || step.hasToken),
    });
  }

  out.push({
    key: 'sent',
    label: 'ส่งให้ผู้รับ',
    state: doc.sent_at ? 'done' : (doc.stage === 'rejected' ? 'stopped' : 'waiting'),
    at: doc.sent_at || null,
    username: doc.sent_by || null,
  });
  return out;
}

/** How far along, as a fraction, for the bar itself. */
export function progressFraction(doc, steps) {
  if (doc.stage === 'rejected') return 0;
  const total = steps.length + 1;               // the steps, plus sending
  const done = steps.filter((s) => s.state === 'approved').length + (doc.sent_at ? 1 : 0);
  return total ? done / total : 0;
}
