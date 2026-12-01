import { readDeliverableStatus, assertCaptureAvailable } from './decision-only.js';
import { selectEntity, type EntitySelector } from './entity-selector.js';
import { claimFields } from './knowledge-claim.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveTaskId, resolveTaskIds } from './resolve-task-id.js';
import { resolveOrCreateEntity, getWorkspaceId } from './knowledge.js';

export interface WorkflowTransitionRow {
  from_state: string | null;
  activity: string;
  to_state: string;
}

// Universal lifecycle moves are validated in P1's guard, not seeded in workflow_transitions
// (web/supabase/migrations/20260602170400_workflow_transition_guard.sql). Mirror them here so
// advance_workflow can compute the target state the guard will then validate.
const UNIVERSAL: Record<string, string> = {
  parking: 'Parked',
  cancelling: 'Cancelled',
};

/**
 * Pure: given the current state, an activity, and the seeded transition rows, return the target
 * state. researching never changes state; parking/cancelling are universal; everything else is a
 * config-led lookup (covers forward + revising-* backflow + the NULL->Captured initial edge).
 */
export function deriveToState(
  fromState: string | null,
  activity: string,
  transitions: WorkflowTransitionRow[],
): string | null {
  if (activity === 'researching') return fromState; // research never changes state — may be null (F8)
  if (activity in UNIVERSAL) return UNIVERSAL[activity];
  const row = transitions.find((t) => t.from_state === fromState && t.activity === activity);
  if (!row) {
    throw new Error(
      `No workflow transition from '${fromState ?? '(none)'}' via activity '${activity}'`,
    );
  }
  return row.to_state;
}

/**
 * B-1526: activities advance_workflow still allows while a task carries an unconsumed
 * pending acceptance event (tasks.pending_acceptance_event_id). Backflows and the off-ramps
 * never move a ticket forward past the acceptance; researching never changes state; unparking
 * restores a Parked ticket. 'fast-forwarding' is refused by its own older check (and message).
 */
export function isPendingAcceptanceExempt(activity: string): boolean {
  return (
    activity.startsWith('revising-') ||
    activity in UNIVERSAL ||
    activity === 'researching' ||
    activity === 'unparking'
  );
}

/** B-1526: the shared prefix of advance_workflow's pending-acceptance refusal. */
export const PENDING_ACCEPTANCE_REFUSAL_PREFIX = 'Task has a pending acceptance event';

const PENDING_ACCEPTANCE_REMEDY =
  'apply it with consume_acceptance_event (or consume_pending_acceptance_event); advance_workflow cannot move a ticket past an unconsumed acceptance.';

export const advanceWorkflowTool = {
  name: 'advance_workflow',
  description:
    'Advance an opinionated-mode task along the config-led state machine for an AGENT/SYSTEM transition that has no human brief — e.g. building (Planned->Built) once tests pass, or a revising-* backflow. Derives the target state from the workflow_transitions table; the DB guard validates the edge. For HUMAN-gated transitions use compose_brief + resolve_brief instead. parking/cancelling are accepted; researching records the activity without changing state. B-964: unparking revives a Parked ticket — target state is resume_to (if given), else the task\'s own parked_from, else \'Proposed\'; writes workflow_activity: NULL (mirrors the web\'s own "Resume" action). unparking is deliberately NOT exempt from the stale guard below. B-1526: refuses any forward activity while the task has an unconsumed pending acceptance event (only revising-*, parking, cancelling, researching and unparking pass) — apply the event with consume_acceptance_event instead.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: { type: 'string', description: 'Task identifier — UUID, number, or visual ID (e.g. B-43)' },
      activity: {
        type: 'string',
        description:
          "Workflow activity to apply, e.g. 'building', 'deploying', 'revising-designing', 'researching', 'parking', 'cancelling', 'unparking', 'capturing', 'proposing'.",
      },
      resume_to: {
        type: 'string',
        description:
          "B-964: optional target workflow_state override, used ONLY by the 'unparking' activity. When omitted, unparking falls back to the task's own parked_from column, then to 'Proposed' if that is also null. Ignored for every other activity.",
      },
    },
    required: ['task_id', 'activity'],
  },
};

export async function advanceWorkflow(
  client: SupabaseClient,
  projectId: string,
  args: { task_id: string; activity: string; resume_to?: string },
) {
  const id = await resolveTaskId(client, projectId, args.task_id);

  const { data: task, error: e1 } = await client
    .from('tasks')
    .select('workflow_state, stale, parked_from, pending_acceptance_event_id')
    .eq('id', id)
    .eq('project_id', projectId)
    .single();
  if (e1) throw e1;

  const taskRow = task as { workflow_state: string | null; stale: boolean | null; parked_from: string | null; pending_acceptance_event_id?: string | null };

  // B-715: mirror compose_brief's stale guard here — advance_workflow is the OTHER substrate write
  // path that can move workflow_state, and it has no human brief in front of it (it's the
  // AGENT/SYSTEM-transition path), so it needs its own backstop. Forward gate progress is refused on
  // a stale ticket; the two documented clear paths stay open: a 'revising-*' backflow (the reconciliation
  // itself) and the universal off-ramps (parking/cancelling) plus researching (records activity, never
  // advances state — nothing to refuse). B-964: 'unparking' is DELIBERATELY left out of this exemption
  // — a stale ticket's revive must throw exactly like any other forward activity, so create_conduction's
  // revive path can catch it and refuse cleanly (never unpark a ticket whose completed steps reference
  // superseded knowledge).
  const isStaleExempt =
    args.activity.startsWith('revising-') || args.activity === 'researching' || args.activity in UNIVERSAL;
  if (taskRow.stale === true && !isStaleExempt) {
    throw new Error(
      `Task is stale (tasks.stale=true) — cannot apply forward activity '${args.activity}'. ` +
      `Route through harmony-stale-patch (files a 'stale-patch-review' brief) or a 'revising-*' backflow first.`,
    );
  }

  // B-1526: a ticket carrying an unconsumed pending acceptance event must not be hand-advanced
  // past it — the event's materialization (consume_acceptance_event) is the only forward path.
  // 'fast-forwarding' keeps its own older check and message below. This guards only this tool:
  // a raw SQL write of workflow_state is not covered (the database guard is unchanged). The
  // companion web migration lets consume clear a ticket already sitting in the event's to_state.
  const pendingEventId = taskRow.pending_acceptance_event_id;
  if (pendingEventId && args.activity !== 'fast-forwarding' && !isPendingAcceptanceExempt(args.activity)) {
    let detail = '';
    try {
      const { data: ev, error: evError } = await client
        .from('pending_acceptance_events')
        .select('reason, pending_activity')
        .eq('id', pendingEventId)
        .maybeSingle();
      if (!evError && ev) {
        const row = ev as { reason: string | null; pending_activity: string | null };
        detail = ` (reason ${row.reason}, activity ${row.pending_activity ?? 'none'})`;
      }
    } catch {
      // fall through to the id-only message
    }
    throw new Error(`${PENDING_ACCEPTANCE_REFUSAL_PREFIX} ${pendingEventId}${detail} — ${PENDING_ACCEPTANCE_REMEDY}`);
  }

  const { data: transitions, error: e2 } = await client
    .from('workflow_transitions')
    .select('from_state, activity, to_state');
  if (e2) throw e2;

  if (args.activity === 'fast-forwarding') {
    if (taskRow.pending_acceptance_event_id) throw new Error('Consume completing acceptance payload before fast-forwarding');
    const { data: labels, error } = await client.from('task_labels').select('labels(name)').eq('task_id', id);
    if (error) throw error;
    const names = ((labels ?? []) as unknown as Array<{ labels: { name: string } | null }>).flatMap((row) => row.labels ? [row.labels.name] : []);
    const status = await readDeliverableStatus(client, id, names);
    assertCaptureAvailable(status);
    const requiredState = status.intended_gate === 'clarify' ? 'Clarified' : status.intended_gate === 'design' ? 'Designed' : null;
    if (!requiredState || taskRow.workflow_state !== requiredState) throw new Error('Deliverable gate mismatch: fast-forward only after its intended gate');
    // Old schemas have no substrate proof guard: require the accepted explicit completing brief here too.
    const { data: briefs, error: proofError } = await client.from('briefs').select('id, reason, doc, content, status, resolved_command, created_at')
      .eq('task_id', id).in('reason', ['clarification-draft', 'design-decision-draft']).order('created_at', { ascending: false }).limit(1);
    if (proofError) throw proofError;
    const b = briefs?.[0];
    const completion = b?.doc?.frame?.completion;
    const typed = completion?.gate === status.intended_gate && completion?.to_state === 'Verified' && completion?.realization === 'agreed';
    const legacy = status.kind === 'decision' && b?.content?.includes('Accepting this completes the ticket to Verified') && b?.content?.includes('agreed');
    const expectedReason = status.kind === 'capture' ? 'clarification-draft' : 'design-decision-draft';
    if (!b || b.reason !== expectedReason || b.status !== 'accepted' || b.resolved_command !== 'accept' || !(typed || legacy)) throw new Error('Explicit accepted completing brief required; surface completion on the existing decision');
    const { data: events, error: eventError } = await client.from('activity_events').select('metadata').eq('task_id', id).eq('event_type', 'brief_resolved');
    if (eventError) throw eventError;
    if (!(events ?? []).some((e: { metadata: Record<string, unknown> }) => e.metadata?.brief_id === b.id && e.metadata?.command === 'accept' && ['human-in-session', 'human-in-browser'].includes(String(e.metadata?.provenance)))) throw new Error('Completing accept must be human-authored');
  }
  const fromState: string | null = taskRow.workflow_state;
  // B-964: 'unparking' is a dynamic per-ticket target (a caller override, else the task's own
  // parked_from, else 'Proposed') — deliberately NOT added to the fixed UNIVERSAL map (that map
  // backs deriveToState, a pure function with no row access), so it is resolved here instead of
  // going through deriveToState at all.
  const toState =
    args.activity === 'unparking'
      ? args.resume_to ?? taskRow.parked_from ?? 'Proposed'
      : deriveToState(fromState, args.activity, (transitions ?? []) as WorkflowTransitionRow[]);

  // F8: researching records the activity-in-progress WITHOUT touching workflow_state. Writing toState
  // (=== fromState) would be a no-op for a stated task and a NULL→'' FK violation for an un-stated one.
  // B-964: unparking writes workflow_activity: NULL — mirrors the web's own live "Resume" action
  // exactly (confirmed activity-agnostic against both workflow_transition_guard migrations' Parked
  // branch); it does not get a newly-seeded activity name.
  const patch =
    args.activity === 'researching'
      ? { workflow_activity: args.activity }
      : args.activity === 'unparking'
      ? { workflow_state: toState, workflow_activity: null }
      : { workflow_state: toState, workflow_activity: args.activity };

  const { data: updated, error: e3 } = await client
    .from('tasks')
    .update(patch)
    .eq('id', id)
    .eq('project_id', projectId)
    .select('id, workflow_state, workflow_activity')
    .single();
  if (e3) throw e3; // P1 guard raises P0001 here on an illegal edge — surfaced to the caller.

  return {
    task_id: id,
    from_state: fromState,
    to_state: toState,
    activity: args.activity,
    task: updated,
  };
}

export const referenceKnowledgeTool = {
  name: 'reference_knowledge',
  description:
    'Record that a task depends on a knowledge decision (ticket_references_knowledge). This is what makes P2 supersession flag the ticket Stale. Idempotent. Call after record_decision so the gate-authored decision is coupled to its ticket.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: { type: 'string', description: 'Task identifier — UUID, number, or visual ID' },
      decision_id: { type: 'string', description: 'knowledge_decisions.id this task references' },
    },
    required: ['task_id', 'decision_id'],
  },
};

export async function referenceKnowledge(
  client: SupabaseClient,
  projectId: string,
  args: { task_id: string; decision_id: string },
) {
  const id = await resolveTaskId(client, projectId, args.task_id);
  // PK is (task_id, decision_id) — P2 migration 20260602171500_knowledge_graph_joins.sql.
  const { error } = await client
    .from('ticket_references_knowledge')
    .upsert({ task_id: id, decision_id: args.decision_id }, { onConflict: 'task_id,decision_id', ignoreDuplicates: true });
  if (error) throw error;
  return { task_id: id, decision_id: args.decision_id, linked: true };
}

export const listTicketKnowledgeTool = {
  name: 'list_ticket_knowledge',
  description:
    "List the knowledge decisions a task references (ticket_references_knowledge), each with its type + status + source_activity (the gate/skill that authored it — use this to discriminate between multiple Accepted decisions of the same type, e.g. clarify's and decompose's specification records), plus `claim_provenance` and `underwriting_brief_id` (elicitation-claim provenance and the brief that underwrote it; null on non-claim entries). Use task_id for the unchanged entry array, or task_ids (1–20 identifiers) for {tickets:[{task_id,entries}]} in first-requested order. Duplicate tickets collapse; shared entries appear under each owner; any unavailable ticket fails the whole request. Ticket-scoped read for gates that must know which design sub-tracks are already Accepted for THIS ticket — query_knowledge has no ticket filter (it projects no source_task_id).",
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: { type: 'string', minLength: 1, pattern: '\\S', description: 'Single task identifier — UUID, number, or visual ID; returns the existing entry array' },
      task_ids: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, pattern: '\\S' }, description: 'Batch of task identifiers; returns per-ticket groups keyed by resolved UUID' },
    },
    oneOf: [{ required: ['task_id'], not: { required: ['task_ids'] } }, { required: ['task_ids'], not: { required: ['task_id'] } }],
  },
};

interface KnowledgeReferenceRow {
  task_id?: string;
  decision_id: string;
  knowledge_decisions: Record<string, unknown> | null;
}

type TicketKnowledgeEntry = Record<string, unknown> & {
  decision_id: string;
  affected_entities: AffectedEntityRow[];
};
interface TicketKnowledgeBatch { tickets: { task_id: string; entries: TicketKnowledgeEntry[] }[]; }
interface TicketKnowledgeArgs { task_id?: string; task_ids?: string[]; }
// B-654: claim_provenance + underwriting_brief_id ride the projection (null from the DB on non-claim entries).
const KNOWLEDGE_PROJECTION = 'decision_id, knowledge_decisions(id, type, status, title, domain, source_activity, content, affected_entity_ids, claim_provenance, underwriting_brief_id)';
const KNOWLEDGE_PAGE_SIZE = 500;

export function listTicketKnowledge(client: SupabaseClient, projectId: string, args: { task_id: string }): Promise<TicketKnowledgeEntry[]>;
export function listTicketKnowledge(client: SupabaseClient, projectId: string, args: { task_ids: string[] }): Promise<TicketKnowledgeBatch>;
export function listTicketKnowledge(client: SupabaseClient, projectId: string, args: TicketKnowledgeArgs): Promise<TicketKnowledgeEntry[] | TicketKnowledgeBatch>;
export async function listTicketKnowledge(
  client: SupabaseClient,
  projectId: string,
  args: TicketKnowledgeArgs,
): Promise<TicketKnowledgeEntry[] | TicketKnowledgeBatch> {
  const single = args.task_id !== undefined;
  const batch = args.task_ids !== undefined;
  if (single === batch) throw new Error('Provide exactly one of task_id or task_ids.');
  const inputs = single ? [args.task_id] : args.task_ids;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 20 ||
      inputs.some(input => typeof input !== 'string' || !input.trim())) {
    throw new Error('Provide a non-blank task_id or task_ids containing 1–20 non-blank ticket identifiers.');
  }
  // The shared resolver passes UUIDs through. Verify existence AND current-project membership
  // for every resolved ID before reading any knowledge, including on the legacy single path.
  const resolved = single
    ? [await resolveTaskId(client, projectId, inputs[0]!)]
    : await resolveTaskIds(client, projectId, inputs as string[]);
  const ids = [...new Set(resolved.map(id => id.toLowerCase()))];
  const { data: tasks, error: taskError } = await client.from('tasks')
    .select('id').eq('project_id', projectId).in('id', ids);
  if (taskError) throw taskError;
  const found = new Set((tasks ?? []).map((task: { id: string }) => task.id.toLowerCase()));
  if (ids.some(id => !found.has(id))) throw new Error('One or more requested tickets were not found in this project.');

  const rows: KnowledgeReferenceRow[] = [];
  if (single) {
    // Preserve the legacy projection and query ordering for existing callers.
    const { data, error } = await client.from('ticket_references_knowledge')
      .select(KNOWLEDGE_PROJECTION).eq('task_id', ids[0]);
    if (error) throw error;
    rows.push(...(data ?? []) as unknown as KnowledgeReferenceRow[]);
  } else {
    // Page rather than sharing one PostgREST row limit across all requested tickets.
    for (let offset = 0; ; ) {
      const { data, error } = await client.from('ticket_references_knowledge')
        .select(`task_id, ${KNOWLEDGE_PROJECTION}`).in('task_id', ids)
        .order('task_id').order('decision_id').range(offset, offset + KNOWLEDGE_PAGE_SIZE - 1);
      if (error) throw error;
      if (!data?.length) break;
      rows.push(...data as unknown as KnowledgeReferenceRow[]);
      offset += data.length;
    }
  }
  const affected = await fetchAffectedEntities(client, rows.map(row => row.decision_id), batch, rows);
  const projectEntry = (row: KnowledgeReferenceRow): TicketKnowledgeEntry => ({
    decision_id: row.decision_id,
    ...(row.knowledge_decisions ?? {}),
    ...claimFields(row.knowledge_decisions ?? {}),
    affected_entities: affected[row.decision_id] ?? [],
  });
  if (single) return rows.map(projectEntry);
  const groups = new Map(ids.map(id => [id, [] as TicketKnowledgeEntry[]]));
  for (const row of rows) groups.get(row.task_id!)?.push(projectEntry(row));
  return { tickets: ids.map(task_id => ({ task_id, entries: groups.get(task_id)! })) };
}

// ---------------------------------------------------------------------------
// Helper: fetchAffectedEntities (B-977)
// ---------------------------------------------------------------------------

export interface AffectedEntityRow { entity_id: string; name: string; kind: string; }
type EntityEdge = { decision_id: string; entity_id: string; knowledge_entities: { name?: string; kind?: string } | null };

async function fetchAffectedEntities(
  client: SupabaseClient,
  decisionIds: string[],
  paged = false,
  references: KnowledgeReferenceRow[] = [],
): Promise<Record<string, AffectedEntityRow[]>> {
  if (decisionIds.length === 0) return {};
  const rows: EntityEdge[] = [];
  if (!paged) {
    // Keep existing single-ticket behavior and entity order.
    const { data, error } = await client.from('decision_affects_entity')
      .select('decision_id, entity_id, knowledge_entities(name, kind)').in('decision_id', decisionIds);
    if (error) throw error;
    rows.push(...(data ?? []) as EntityEdge[]);
  } else {
    const unique = [...new Set(decisionIds)];
    // Bound URL size as well as paging the response; shared decisions are fetched only once.
    for (let start = 0; start < unique.length; start += 100) {
      for (let offset = 0; ; ) {
        const { data, error } = await client.from('decision_affects_entity')
          .select('decision_id, entity_id, knowledge_entities(name, kind)')
          .in('decision_id', unique.slice(start, start + 100))
          .order('decision_id').order('entity_id').range(offset, offset + KNOWLEDGE_PAGE_SIZE - 1);
        if (error) throw error;
        if (!data?.length) break;
        rows.push(...data as EntityEdge[]);
        offset += data.length;
      }
    }
  }
  const map: Record<string, AffectedEntityRow[]> = {};
  for (const row of rows) {
    const entity = row.knowledge_entities;
    if (!entity?.name) continue;
    const list = map[row.decision_id] ?? (map[row.decision_id] = []);
    list.push({ entity_id: row.entity_id, name: entity.name, kind: entity.kind ?? '' });
  }
  // The record-decision RPC stores an array; explicit linking stores edges. Preserve both.
  const storedIds = [...new Set(references.flatMap(row => {
    const ids = row.knowledge_decisions?.affected_entity_ids;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  }))];
  const visible = new Map<string, AffectedEntityRow>();
  for (let start = 0; start < storedIds.length; start += 100) {
    const { data, error } = await client.from('knowledge_entities').select('id, name, kind').in('id', storedIds.slice(start, start + 100));
    if (error) throw error;
    for (const entity of data ?? []) visible.set(entity.id, { entity_id: entity.id, name: entity.name, kind: entity.kind });
  }
  for (const row of references) {
    const list = map[row.decision_id] ?? (map[row.decision_id] = []);
    const ids = row.knowledge_decisions?.affected_entity_ids;
    for (const id of Array.isArray(ids) ? ids : []) {
      const entity = visible.get(id);
      if (entity && !list.some(existing => existing.entity_id === id)) list.push(entity);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Handler: linkTicketEntities (B-977)
// ---------------------------------------------------------------------------
//
// The AC1 write half: a just-promoted design/visual-handoff decision names the entity/entities it
// implements/affects. For each name, resolve-or-create the entity (default kind 'feature' — the
// pinned birth point for AC1/AC4's feature entities) then upsert BOTH edges in the same write:
// ticket_implements_entity (the creating ticket) and decision_affects_entity (the affecting
// decision) — mirroring referenceKnowledge's upsert-with-onConflict pattern. A genuine RLS/
// permission denial throws (both tables' policies are confirmed live — no degrade path for a
// problem that does not exist).

export const linkTicketEntitiesTool = {
  name: 'link_ticket_entities',
  description:
    "Link a task and a just-promoted design/visual-handoff decision to one or more knowledge entities " +
    "(B-977) — writes BOTH ticket_implements_entity (task -> entity) and decision_affects_entity " +
    "(decision -> entity) in the same call. Each name is resolved-or-created via the same path as " +
    "record_decision's affected_entity_names, default kind 'feature'. Call this right after the " +
    "design/visual-handoff gate's resolve_brief promotes the decision, passing the entity name(s) " +
    "confirmed at clarify (field_values.implements_entities) — or any other entity names worth binding " +
    "to this ticket/decision pair. Idempotent (upsert, ignore-duplicates).",
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: { type: 'string', description: 'Task identifier — UUID, number, or visual ID' },
      decision_id: { type: 'string', description: 'knowledge_decisions.id — the just-promoted design/visual-handoff decision' },
      entity_id: { type: 'string', description: 'Single explicit current entity UUID' },
      kind: { type: 'string', description: 'Kind selector for the supplied identities/names' },
      entities: { type: 'array', items: { type: 'object', properties: { entity_id: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' } }, anyOf: [{ required: ['entity_id'] }, { required: ['name'] }] }, description: 'Explicit identity/name/kind references' },
      entity_names: { type: 'array', items: { type: 'string' }, description: 'One or more entity names to resolve-or-create and link' },
      entity_kind: { type: 'string', description: "Optional kind selector; filters name matches before ambiguity detection. New entities default to feature." },
    },
    required: ['task_id', 'decision_id'],
    anyOf: [{ required: ['entity_names'] }, { required: ['entities'] }, { required: ['entity_id'] }],
  },
};

export async function linkTicketEntities(
  client: SupabaseClient,
  projectId: string,
  args: { task_id: string; decision_id: string; entity_names?: string[]; entity_kind?: string; kind?: string; entity_id?: string; entities?: EntitySelector[] },
) {
  if (!args.decision_id) throw new Error('decision_id is required');
  const names = (args.entity_names ?? []).map((n) => n.trim()).filter(Boolean);
  const refs: EntitySelector[] = [...names.map(name => ({ name, kind: args.kind ?? args.entity_kind })), ...(args.entities ?? []), ...(args.entity_id ? [{ entity_id: args.entity_id, kind: args.kind ?? args.entity_kind }] : [])];
  if (!refs.length || refs.some(ref => !ref.entity_id && !ref.name?.trim())) throw new Error('entity_names or entities must identify at least one entity');

  const id = await resolveTaskId(client, projectId, args.task_id);
  const workspaceId = await getWorkspaceId(client, projectId);

  const entityIds: string[] = [];
  for (const ref of refs) {
    const selected = await selectEntity(client, workspaceId, projectId, ref);
    entityIds.push(selected?.id ?? await resolveOrCreateEntity(client, workspaceId, projectId, ref.name!, ref.kind ?? 'feature'));
  }

  for (const entityId of new Set(entityIds)) {
    const { error: implementsErr } = await client
      .from('ticket_implements_entity')
      .upsert({ task_id: id, entity_id: entityId }, { onConflict: 'task_id,entity_id', ignoreDuplicates: true });
    if (implementsErr) throw implementsErr;

    const { error: affectsErr } = await client
      .from('decision_affects_entity')
      .upsert({ decision_id: args.decision_id, entity_id: entityId }, { onConflict: 'decision_id,entity_id', ignoreDuplicates: true });
    if (affectsErr) throw affectsErr;
  }

  return { task_id: id, decision_id: args.decision_id, entity_ids: entityIds, linked: true };
}
