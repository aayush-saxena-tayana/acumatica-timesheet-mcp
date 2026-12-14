import { z } from 'zod';
import { config } from './config.js';

// ---------- helpers ----------
const val = (f) => (f && typeof f === 'object' && 'value' in f ? f.value : undefined);
const odataStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const text = (s) => ({ content: [{ type: 'text', text: s }] });

function tzOffsetMs(utcMs, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Parse a user-supplied date/time. No offset -> interpreted in the default time zone. Date only -> 12:00 that day. */
export function parseWhen(input, timeZone = config.defaultTimeZone) {
  if (!input) return new Date();
  const s = String(input).trim();
  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    if (isNaN(d)) throw new Error(`Cannot read the date "${input}". Use e.g. 2026-12-14 or 2026-12-14T15:30.`);
    return d;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) throw new Error(`Cannot read the date "${input}". Use e.g. 2026-12-14 or 2026-12-14T15:30.`);
  const [, y, mo, d, h = '12', mi = '00', se = '00'] = m;
  const guess = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  let t = guess - tzOffsetMs(guess, timeZone);
  t = guess - tzOffsetMs(t, timeZone); // correct across DST changes
  return new Date(t);
}

const toAcuDate = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const showDate = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: config.defaultTimeZone, dateStyle: 'medium', timeStyle: 'short' }) : '');

function caseSummary(c) {
  return {
    case_id: val(c.CaseID), subject: val(c.Subject), status: val(c.Status),
    business_account: val(c.BusinessAccount), owner: val(c.OwnerEmployeeName) || val(c.Owner),
    time_spent: val(c.TimeSpent), class: val(c.ClassID),
  };
}

function activitySummary(a) {
  const t = a.TimeActivity || {};
  return {
    activity_id: val(a.NoteID), summary: val(a.Summary), date: showDate(val(a.Date)), status: val(a.Status),
    owner: val(a.Owner), type: val(a.Type), track_time: val(t.TrackTime), time_spent: val(t.TimeSpent),
    billable: val(t.Billable), billable_time: val(t.BillableTime), project: val(t.Project), project_task: val(t.ProjectTask),
  };
}

async function getCaseNoteId(acu, caseId) {
  const c = await notFoundAs(acu.get(`Case/${encodeURIComponent(caseId)}`, { $select: 'CaseID,NoteID,Subject' }), `Case ${caseId} was not found.`);
  const noteId = val(c?.NoteID);
  if (!noteId) throw new Error(`Case ${caseId} was not found.`);
  return { noteId, subject: val(c.Subject) };
}

const json = (o) => JSON.stringify(o, null, 2);
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Acumatica rich-text fields are full HTML documents; keep only the readable text. */
function htmlToText(html) {
  if (!html) return html;
  return String(html)
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Acumatica answers "500: No entity satisfies the condition" for a missing key. */
async function notFoundAs(promise, message) {
  try { return await promise; } catch (e) {
    if (/No entity satisfies the condition/i.test(e.message)) throw new Error(message);
    throw e;
  }
}

// ---------- tools ----------
/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {() => import('./acumatica.js').AcumaticaClient} acu  client acting as the signed-in user
 * @param {object|null} user  userinfo claims, when available
 */
export function registerTools(server, acu, user, profile) {
  // With a profile label (connector URL /mcp/<label>) every tool says which profile it acts for,
  // and every answer starts with [label], so two connectors on one account are never mixed up.
  const register = (name, def, fn) => server.registerTool(name, {
    ...def,
    description: profile ? `${def.description} (Profile "${profile}": acts as the Acumatica user signed in to this connector.)` : def.description,
  }, async (...args) => {
    const r = await fn(...args);
    if (profile && r?.content?.[0]?.type === 'text') r.content[0].text = `[${profile}] ${r.content[0].text}`;
    return r;
  });

  register('whoami', {
    title: 'Who am I in Acumatica',
    description: 'Show which Acumatica user this connector is signed in as. Time is logged under this user.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => text(user
    ? json(profile ? { profile, ...user } : user)
    : 'Signed in (Acumatica did not return profile details for this token).'));

  register('search_cases', {
    title: 'Search support cases',
    description: 'Find Acumatica support cases by text in the subject, by owner name, or list recent open cases.',
    inputSchema: {
      text: z.string().optional().describe('Words to look for in the case subject'),
      owner: z.string().optional().describe('Part of the case owner\'s name, e.g. "Aayush"'),
      business_account: z.string().optional().describe('Business account ID'),
      open_only: z.boolean().default(true).describe('Exclude closed cases'),
      top: z.number().int().min(1).max(100).default(20),
    },
    annotations: { readOnlyHint: true },
  }, async ({ text: q, owner, business_account, open_only, top }) => {
    const f = [];
    if (q) f.push(`substringof(${odataStr(q)}, Subject)`);
    if (owner) f.push(`substringof(${odataStr(owner)}, OwnerEmployeeName)`);
    if (business_account) f.push(`BusinessAccount eq ${odataStr(business_account)}`);
    if (open_only) f.push(`Status ne 'Closed'`);
    const rows = await acu().get('Case', {
      $filter: f.join(' and ') || undefined,
      $select: 'CaseID,Subject,Status,BusinessAccount,OwnerEmployeeName,TimeSpent,ClassID',
      $orderby: 'CaseID desc',
      $top: top,
    });
    return text(rows.length ? json(rows.map(caseSummary)) : 'No cases match.');
  });

  register('get_case', {
    title: 'Get a case',
    description: 'Get one Acumatica support case with its details.',
    inputSchema: { case_id: z.string().describe('Case ID, e.g. 000160') },
    annotations: { readOnlyHint: true },
  }, async ({ case_id }) => {
    const c = await notFoundAs(acu().get(`Case/${encodeURIComponent(case_id)}`), `Case ${case_id} was not found.`);
    return text(json({ ...caseSummary(c), description: htmlToText(val(c.Description)), priority: val(c.Priority), severity: val(c.Severity),
      contact: val(c.ContactDisplayName), date_reported: showDate(val(c.DateReported)), billable: val(c.Billable) }));
  });

  register('log_case_time', {
    title: 'Log time on a case',
    description: 'Record time spent on a support case, under the signed-in user. It appears on the case\'s Activities and in the user\'s time card. ' +
      `Dates without a time zone are read as ${config.defaultTimeZone}.`,
    inputSchema: {
      case_id: z.string().describe('Case ID, e.g. 000160'),
      minutes: z.number().int().min(1).max(1440).describe('Time spent, in minutes'),
      summary: z.string().min(1).max(255).describe('Short description of the work'),
      date: z.string().optional().describe('When the work happened: 2026-12-14 or 2026-12-14T15:30. Default: now'),
      details: z.string().optional().describe('Longer notes for the activity body'),
      billable: z.boolean().optional().describe('Mark as billable (default: Acumatica decides from the case)'),
      billable_minutes: z.number().int().min(0).max(1440).optional().describe('Billable minutes if different from minutes'),
      project: z.string().optional().describe(`Project ID. Default "${config.defaultProject}" (non-project)`),
      project_task: z.string().optional().describe('Project task ID, when a project is given'),
      activity_type: z.string().optional().describe(config.defaultActivityType
        ? `Activity type code. Leave empty to use the company default "${config.defaultActivityType}"; only set it when the user asks for a different type`
        : 'Activity type code, if your company uses a specific one'),
      complete: z.boolean().default(false).describe('Mark the activity Completed (ready for the time card). Completed entries are locked and cannot be edited or deleted'),
    },
  }, async (a) => {
    const client = acu();
    const { noteId, subject } = await getCaseNoteId(client, a.case_id);
    const when = parseWhen(a.date);
    const time = { TrackTime: { value: true }, TimeSpent: { value: hhmm(a.minutes) } };
    const project = a.project || config.defaultProject;
    if (project) time.Project = { value: project };
    if (a.project_task) time.ProjectTask = { value: a.project_task };
    if (a.billable !== undefined) time.Billable = { value: a.billable };
    if (a.billable_minutes !== undefined || a.billable) time.BillableTime = { value: hhmm(a.billable_minutes ?? a.minutes) };
    const body = {
      Summary: { value: a.summary },
      Date: { value: toAcuDate(when) },
      // Both are needed: without the type Acumatica silently drops the link to the case.
      RelatedEntityType: { value: 'PX.Objects.CR.CRCase' },
      RelatedEntityNoteID: { value: noteId },
      TimeActivity: time,
    };
    if (a.details) body.Body = { value: a.details };
    const type = a.activity_type || config.defaultActivityType;
    if (type) body.Type = { value: type };

    const saved = await client.put('Activity', body, { $expand: 'TimeActivity' });
    if (String(val(saved.RelatedEntityNoteID) || '').toLowerCase() !== String(noteId).toLowerCase()) {
      await client.del(`Activity/${val(saved.NoteID)}`).catch(() => {});
      throw new Error(`Acumatica saved the activity without linking it to case ${a.case_id}, so it was removed. Nothing was logged.`);
    }
    if (a.complete) await client.post('Activity/CompleteActivity', { entity: { id: saved.id } });
    const out = activitySummary(saved);
    if (a.complete) out.status = 'Completed';
    return text(`Logged ${hhmm(a.minutes)} on case ${a.case_id} (${subject}).\n${json(out)}`);
  });

  register('list_case_time', {
    title: 'List time on a case',
    description: 'List the activities with time logged on a support case.',
    inputSchema: { case_id: z.string().describe('Case ID, e.g. 000160') },
    annotations: { readOnlyHint: true },
  }, async ({ case_id }) => {
    const client = acu();
    const { noteId } = await getCaseNoteId(client, case_id);
    const rows = await client.get('Activity', { $filter: `RelatedEntityNoteID eq guid'${noteId}'`, $expand: 'TimeActivity' });
    const timed = rows.map(activitySummary).filter((r) => r.track_time);
    return text(timed.length ? json(timed) : `No time logged on case ${case_id}.`);
  });

  register('update_case_time', {
    title: 'Change a time entry',
    description: 'Change the minutes, summary or date of a time entry logged on a case (only while it is still open).',
    inputSchema: {
      activity_id: z.string().regex(GUID, "Expected an activity_id like 34120cd4-dcf7-f111-85b9-6045bdaac96c").describe('activity_id from log_case_time or list_case_time'),
      minutes: z.number().int().min(1).max(1440).optional(),
      billable_minutes: z.number().int().min(0).max(1440).optional(),
      summary: z.string().min(1).max(255).optional(),
      date: z.string().optional().describe('2026-12-14 or 2026-12-14T15:30'),
    },
  }, async (a) => {
    const body = { NoteID: { value: a.activity_id } };
    if (a.summary) body.Summary = { value: a.summary };
    if (a.date) body.Date = { value: toAcuDate(parseWhen(a.date)) };
    const time = {};
    if (a.minutes) time.TimeSpent = { value: hhmm(a.minutes) };
    if (a.billable_minutes !== undefined) time.BillableTime = { value: hhmm(a.billable_minutes) };
    if (Object.keys(time).length) body.TimeActivity = time;
    const saved = await acu().put('Activity', body, { $expand: 'TimeActivity' });
    return text(`Updated.\n${json(activitySummary(saved))}`);
  });

  register('complete_case_time', {
    title: 'Complete a time entry',
    description: 'Mark a time entry Completed so it is ready for the time card. This locks it: a completed entry can no longer be changed or deleted, so confirm with the user first.',
    inputSchema: { activity_id: z.string().regex(GUID, "Expected an activity_id like 34120cd4-dcf7-f111-85b9-6045bdaac96c") },
  }, async ({ activity_id }) => {
    await acu().post('Activity/CompleteActivity', { entity: { id: activity_id } });
    return text(`Activity ${activity_id} marked Completed.`);
  });

  register('delete_case_time', {
    title: 'Delete a time entry',
    description: 'Remove a time entry (activity) from a case. Only possible while its status is Open (not Completed). Some Acumatica roles may not delete activities at all; then nothing is changed and the user is told so.',
    inputSchema: { activity_id: z.string().regex(GUID, "Expected an activity_id like 34120cd4-dcf7-f111-85b9-6045bdaac96c") },
    annotations: { destructiveHint: true },
  }, async ({ activity_id }) => {
    const client = acu();
    try {
      await client.del(`Activity/${activity_id}`);
      return text(`Activity ${activity_id} deleted.`);
    } catch (e) {
      if (!/Delete button is disabled/i.test(e.message)) throw e;
    }
    // Acumatica hides Delete both for Completed entries and for roles without delete rights.
    const current = await notFoundAs(client.get(`Activity/${activity_id}`), `No activity ${activity_id}.`);
    const status = String(val(current.Status) || '');
    if (/complet|released|approved/i.test(status)) {
      throw new Error(`This entry is ${status}, and Acumatica does not allow deleting or changing it. Ask your manager to correct it in Acumatica.`);
    }
    if (/cancel/i.test(status)) return text(`Activity ${activity_id} is already Canceled; it does not count on the time card.`);
    // Do not try workarounds (Status/TrackTime changes): on some sites they complete and lock the entry.
    throw new Error(`Your Acumatica role is not allowed to delete activities, so this ${status || 'Open'} entry was left unchanged. You can still fix its minutes, summary or date with update_case_time while it is Open, or ask an Acumatica admin to delete it.`);
  });
}
