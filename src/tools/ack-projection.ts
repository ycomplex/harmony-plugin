// B-683: boundary-only mutation-ack projection.
//
// MCP write tools were echoing the caller-sent record back into the session (title/description/
// content/doc bodies the agent JUST sent), and every such echo persists in context to session end —
// the 2026-07-08 footprint audit measured mutation echoes at ~40% of all Harmony result chars.
//
// THE RULE: an ack returns the server-COMPUTED fields the caller didn't send — ids, task_number on
// create, status + workflow_state after transitions, updated_at, plus a boundary-computed
// `changed_fields` (derived from the args keys, minus identifier params) — and NEVER the body the
// caller sent. A result that is entirely server-computed (e.g. ship_milestone's summary) may
// legitimately keep most of itself.
//
// SCOPE: applied ONLY in handleToolCall (src/tools/index.ts), between the dispatch switch and the
// JSON serialization. handleToolCall is MCP-only — the CLI (src/cli) and in-process consumers
// (src/bin/poll.ts) call the handler functions directly and keep full-fidelity returns. Tools
// WITHOUT an entry here pass through unchanged (all reads).
//
// Every WRITE tool in the dispatch must appear in exactly one of:
//   - `ackProjections`   — a projection stripping the caller echo, or
//   - `ACK_PASS_THROUGH` — an explicit annotated pass-through (already compact / server-computed).
// The regression pin test (ack-projection.test.ts) enumerates the dispatch's case labels and fails
// on any tool that is neither classified as a read nor decided here — a future write tool cannot
// ship without a decided ack.

/** A per-tool ack projection: (full handler result, original call args) -> the compact ack. */
export type AckProjection = (result: unknown, args: Record<string, unknown>) => unknown;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keep only `keys` that are actually present (missing/undefined keys are omitted, so a projection
 *  never invents fields a degraded/older-schema result didn't carry). Non-object inputs pass
 *  through unchanged — a projection must never crash the boundary on a degenerate result. */
function pick(value: unknown, keys: string[]): unknown {
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (value[k] !== undefined) out[k] = value[k];
  }
  return out;
}

/** Map an array of rows to their `id`s (non-arrays pass through; rows without an id are kept as-is
 *  defensively rather than silently dropped). */
function ids(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => (isRecord(r) && r.id !== undefined ? r.id : r));
}

/** Boundary-computed record of WHAT the caller changed (arg keys minus identifier params) — the
 *  ack's replacement for echoing the changed values themselves. */
function changedFields(args: Record<string, unknown>, identifierKeys: string[]): string[] {
  return Object.keys(args).filter((k) => !identifierKeys.includes(k) && args[k] !== undefined);
}

/** Compact created-task ack: the server-computed identity of a new task. `workflow_state` is kept
 *  when present (set by the tasks_default_workflow_state insert trigger) — the legacy-status bug
 *  class (B-580) means completion/state reads must never fall back to `status` alone. */
const createdTaskAck = (row: unknown) => pick(row, ['id', 'task_number', 'workflow_state']);

/** Compact exchange ack for the elicitation write tools. Skills read answers/rounds via the
 *  get_elicitation READ (untouched); the write ack only confirms identity + consumable-marker
 *  state. `round` = the last filed round's n (0 when none). */
function exchangeAck(row: unknown): unknown {
  if (!isRecord(row)) return row;
  const rounds = Array.isArray(row.rounds) ? (row.rounds as Array<{ n?: number }>) : [];
  const last = rounds[rounds.length - 1];
  return {
    id: row.id,
    task_id: row.task_id,
    status: row.status,
    round: typeof last?.n === 'number' ? last.n : rounds.length,
    answers_submitted_at: row.answers_submitted_at ?? null,
    force_quit_requested_at: row.force_quit_requested_at ?? null,
  };
}

/** file_elicitation_round / conclude_elicitation can return the typed B-461 no-op
 *  `{ noop: true, cause: 'exchange-cancelled', exchange }` — the calling agent MUST see the cancel
 *  (it archives claims minted that turn), so the noop shape is preserved with a compacted exchange. */
function elicitationAck(result: unknown): unknown {
  if (isRecord(result) && result.noop === true) {
    return { noop: true, cause: result.cause, exchange: exchangeAck(result.exchange) };
  }
  return exchangeAck(result);
}

/** `{ added, updated, deleted }` batch results (acceptance criteria / test cases / checklist):
 *  added/updated rows shrink to their ids (the verify gate checks ACs off BY id); deleted is
 *  already an id list. Counts ride along so a batch ack is self-describing. */
function batchIdsAck(result: unknown): unknown {
  if (!isRecord(result)) return result;
  const added = ids(result.added);
  const updated = ids(result.updated);
  const deleted = result.deleted;
  return {
    added,
    updated,
    deleted,
    counts: {
      added: Array.isArray(added) ? added.length : 0,
      updated: Array.isArray(updated) ? updated.length : 0,
      deleted: Array.isArray(deleted) ? deleted.length : 0,
    },
  };
}

/** Compact knowledge-row ack (create/record paths): `id` is load-bearing (it feeds
 *  `decision_ref` and `reference_knowledge`); status/created_at are server-computed. */
const knowledgeCreatedAck = (row: unknown) => pick(row, ['id', 'status', 'created_at', 'claim_context']);

/** Supersede acks: both halves are rows the server transitioned — keep the linkage, not the body. */
const supersededAck = (row: unknown) => pick(row, ['id', 'status', 'superseded_by']);

/**
 * The per-tool projection map. Applied in handleToolCall between the dispatch switch and the
 * stringify; tools without an entry (all reads) pass through unchanged.
 */
export const ackProjections: Record<string, AckProjection> = {
  configure_prose_source: (result) => pick(result, ['id','revision','active_generation','refresh_state']),
  rename_concept: row => pick(row, ['id','entity_id','renamed_at','source_task_id','actor','operation_key']),
  merge_concepts: row => pick(row, ['source_entity_id','target_entity_id','renamed_at','source_task_id','actor','operation_key']),
  capture_surface_record: row => pick(row, ['record_id','captured_at','changed']),
  create_feature_account: row => pick(row, ['account_id','entry_id','current_revision','created_at']),
  propose_feature_amendment: row => pick(row, ['amendment_id','account_id','proposal_event_id','created_at','applied_revision','applied_at']),
  apply_feature_amendment: row => pick(row, ['amendment_id','account_id','applied_revision','applied_at','application_evidence']),
  publish_definition: result => pick(result, ['id', 'concept_id', 'current_revision']),
  // ——— tasks ———
  create_task: (result) => createdTaskAck(result),
  bulk_create_tasks: (result) => {
    if (!Array.isArray(result)) return result;
    return { created: result.map(createdTaskAck), count: result.length };
  },
  update_task: (result, args) => {
    if (!isRecord(result)) return result;
    return {
      ...(pick(result, ['id', 'task_number', 'status', 'workflow_state', 'updated_at']) as Record<
        string,
        unknown
      >),
      changed_fields: changedFields(args, ['task_id']),
    };
  },
  bulk_update_tasks: (result, args) => {
    if (!Array.isArray(result)) return result;
    // `updated` ids are server-computed signal: which of the requested task_ids actually matched.
    return {
      updated: ids(result),
      count: result.length,
      changed_fields: changedFields(args, ['task_ids']),
    };
  },
  subsume_task: (result) =>
    // Already server-computed and compact except the optional caller-echoed `reason` — dropped.
    pick(result, ['task_id', 'subsumed_by_task_id', 'archived', 'already_subsumed']),

  // ——— epics / labels ———
  create_epic: (result) => pick(result, ['id', 'position', 'created_at']),
  update_epic: (result, args) => {
    if (!isRecord(result)) return result;
    return {
      ...(pick(result, ['id', 'updated_at']) as Record<string, unknown>),
      changed_fields: changedFields(args, ['epic_id']),
    };
  },
  create_label: (result) => pick(result, ['id']),

  // ——— comments ———
  add_comment: (result) => pick(result, ['id', 'created_at']),

  // ——— batch child-record managers ———
  manage_checklist_items: batchIdsAck,
  manage_acceptance_criteria: batchIdsAck,
  manage_test_cases: batchIdsAck,
  manage_dependencies: (result) => {
    if (!isRecord(result)) return result;
    // The added dependency-ROW ids are what list_dependencies later returns for `remove` — keep them.
    return { added: ids(result.added), removed: result.removed };
  },
  manage_subtasks: (result) => {
    if (!isRecord(result)) return result;
    // Created children need id + task_number (+ workflow_state when selected): the decompose gate
    // immediately advances each created child via advance_workflow.
    return {
      attached: result.attached,
      created: Array.isArray(result.created) ? result.created.map(createdTaskAck) : result.created,
      detached: result.detached,
    };
  },

  // ——— knowledge entries / decisions / facts / entities ———
  save_knowledge_question: result => pick(result, ['id', 'status', 'updated_at', 'question_state', 'answer', 'resulting_decision_id']),
  create_knowledge_entry: knowledgeCreatedAck,
  register_knowledge_tag: result => pick(result, ['project_id','name']),
  record_decision: knowledgeCreatedAck,
  update_knowledge_entry: (result, args) => {
    if (!isRecord(result)) return result;
    return {
      ...(pick(result, ['id', 'status', 'updated_at']) as Record<string, unknown>),
      // `title` doubles as the identifier when entry_id is absent; `new_title` is the change.
      changed_fields: changedFields(args, ['entry_id', 'title']),
    };
  },
  supersede_knowledge_entry: (result) => {
    if (!isRecord(result)) return result;
    return {
      superseded: supersededAck(result.superseded),
      replacement: knowledgeCreatedAck(result.replacement),
    };
  },
  supersede_decision: (result) => {
    if (!isRecord(result)) return result;
    return {
      superseded: supersededAck(result.superseded),
      // retire-mode (B-534) legitimately has no successor — preserve the null.
      replacement: result.replacement == null ? null : knowledgeCreatedAck(result.replacement),
    };
  },
  assert_fact: (result) =>
    // subject_entity_id is server-computed (the entity was resolved/created from a NAME).
    pick(result, ['id', 'subject_entity_id', 'status', 'valid_from']),
  invalidate_fact: (result) => pick(result, ['id', 'status', 'valid_to']),
  create_entity: (result) => pick(result, ['id', 'created_at', 'collision_warning']),
  update_entity: (result, args) => {
    if (!isRecord(result)) return result;
    return {
      ...(pick(result, ['id']) as Record<string, unknown>),
      // kind + name identify the entity when entity_id is absent; new_kind etc. are the changes.
      changed_fields: changedFields(args, ['entity_id', 'kind', 'name']),
    };
  },
  reconcile_entity: (result) => {
    if (!isRecord(result)) return result;
    // mode / merged_stub_id / repointed are the server-computed value of this call; the surviving
    // entity shrinks to its id (its kind/name were the caller's own arguments).
    return {
      mode: result.mode,
      entity: pick(result.entity, ['id']),
      ...(result.merged_stub_id !== undefined ? { merged_stub_id: result.merged_stub_id } : {}),
      ...(result.repointed !== undefined ? { repointed: result.repointed } : {}),
    };
  },

  // ——— milestones / cycles ———
  create_milestone: (result) => pick(result, ['id', 'status', 'created_at']),
  update_milestone: (result, args) => {
    if (!isRecord(result)) return result;
    return {
      ...(pick(result, ['id', 'updated_at']) as Record<string, unknown>),
      changed_fields: changedFields(args, ['milestone_id']),
    };
  },
  ship_milestone: (result) => {
    if (!isRecord(result)) return result;
    // Entirely server-computed summary (the caller sent only milestone_id) — kept, with the full
    // milestone row trimmed to its identity + transition fields.
    return {
      milestone: pick(result.milestone, ['id', 'name', 'status', 'shipped_at']),
      shipped_task_count: result.shipped_task_count,
      rollup_scan: result.rollup_scan,
      retained_cancelled_count: result.retained_cancelled_count,
      removed_tasks: result.removed_tasks,
    };
  },
  create_cycle: (result) =>
    // sequence_number + end_date are server-computed (duration comes from project config).
    pick(result, ['id', 'sequence_number', 'end_date', 'created_at']),
  update_cycle: (result, args) => {
    if (!isRecord(result)) return result;
    return {
      // start/end confirm the applied window (an end_date change cascades to the next cycle).
      ...(pick(result, ['id', 'sequence_number', 'start_date', 'end_date']) as Record<
        string,
        unknown
      >),
      changed_fields: changedFields(args, ['cycle_id']),
    };
  },

  // ——— briefs ———
  compose_brief: (result) => {
    if (!isRecord(result)) return result;
    // The server-rendered `content` stays — gate skills display the brief verbatim from the compose
    // return. `lint` stays verbatim (soft warnings steer the authoring agent). The `doc` echo,
    // expand_sections, related, and resolved_* fields are dropped.
    return {
      brief: pick(result.brief, [
        'id',
        'reason',
        'status',
        'iteration',
        'pending_activity',
        'decision_ref',
        'content',
      ]),
      lint: result.lint,
    };
  },

  // ——— elicitation ———
  start_elicitation: (result) => elicitationAck(result),
  file_elicitation_round: (result) => elicitationAck(result),
  conclude_elicitation: (result) => elicitationAck(result),
  submit_elicitation_answers: (result) => elicitationAck(result),

  // ——— incident (B-1452) ———
  // The scrubbed what/where/human_steps are the caller's own text (scrubbed) — dropped; the ack keeps
  // the server-computed identity of the round and whether scrubbing changed anything.
  raise_incident: (result) =>
    pick(result, [
      'task_id',
      'kind',
      'exchange_id',
      'round',
      'superseded_exchange_id',
      'cleared_model_handoff',
      'scrubbed',
      'comment_id',
      'comment_error',
    ]),

  // ——— attachments ———
  attach_file: (result) =>
    // content_type/byte_size/status come from the server-side finalize sniff; `filename` is derived
    // from the caller's own file_path — dropped.
    pick(result, ['attachment_id', 'task_id', 'content_type', 'byte_size', 'status']),

  // ——— conductor handoff (B-758) ———
  create_conduction: (result) => {
    if (!isRecord(result)) return result;
    // The conduction row shrinks to its identity + status/mode (the rest — lease/heartbeat/worker
    // fields — is all-null at creation, nothing to strip). `message` is entirely server-authored
    // (the only caller arg is the task_id identifier) and carries the B-758 operator-contract
    // sentence about the duplicate-guard's blind spot — kept verbatim, never trimmed.
    return {
      conduction: pick(result.conduction, ['id', 'task_id', 'status', 'mode', 'created_at']),
      message: result.message,
    };
  },

  // ——— early-reap lever (B-740) ———
  request_conduction_reap: (result) => {
    if (!isRecord(result)) return result;
    // Mirrors create_conduction's shape/rationale directly above: the only caller arg is the
    // conduction_id identifier, so there is no caller-sent body to strip — this shrinks the full
    // conduction row (lease/heartbeat/worker fields, none of it caller-sent) to the identity + the
    // ONE field this call actually changed, plus the server-authored confirmation message.
    return {
      conduction: pick(result.conduction, ['id', 'task_id', 'status', 'reap_requested_at']),
      message: result.message,
    };
  },
};

/**
 * Write tools whose results are ALREADY compact acks of server-computed state — explicitly
 * annotated pass-throughs (value = why), so the pin test can prove every write tool was decided.
 */
export const ACK_PASS_THROUGH: Record<string, string> = {
  set_defined_in: 'Void server acknowledgement; source-pointer payload is not echoed.',
  set_claim_context: 'Server-verified question snapshots and concept names; no caller-authored text echo.',
  publish_source_inventory: 'Server-computed inventory revision, count and replay flag only; no value echo.',
  import_knowledge_questions: 'Server-computed per-source-key outcome and created question ids; no imported prose is echoed.',
  resolve_brief:
    'RPC result is already a compact state-confirming ack ({task_id, brief_id, workflow_state, brief_status, command, idempotent}); skills read workflow_state off it. ' +
    'B-883: when the caller supplied a remark, the ack additionally carries `remark_recorded` (true when it landed, false when the database predated the p_remark parameter and the call was retried without it) — the caller must be able to see that a supplied remark was dropped, so this flag is part of the ack, not something to strip.',
  reshape_brief:
    'B-896: already a compact server-computed ack ({brief_id, task_id, command, reason, provenance}) — the RPC payload plus the gate the reshape was taken at and the provenance recorded on the decision entry. '
    + 'The caller-sent feedback text is not echoed by the handler at all, so there is no record echo to strip.',
  settle_acceptance_criterion:
    "B-1410: already a compact server-computed ack ({status, settlement_id, action, source_task_id, destination_task_id, destination_minted, destination_criterion_id, already_settled} | {status:'refused', code, message} | {status:'unavailable', message}); the refusal sentence is the database's, never the caller's text, and no mint title or reason is echoed.",
  consume_accept_remark:
    'Already a compact server-computed ack ({brief_id, consumed, already?, unsupported?}) — no caller-sent body to strip (the only arg is the identifier).',
  advance_workflow:
    'Already a compact transition summary ({task_id, from_state, to_state, activity, task:{id, workflow_state, workflow_activity}}); skills read to_state / task.workflow_state.',
  reference_knowledge:
    'Already minimal: { task_id, decision_id, linked } — the link confirmation IS the ack.',
  link_ticket_entities:
    'B-977: already minimal — { task_id, decision_id, entity_ids, linked }. entity_ids are server-resolved ' +
    'ids, never an echo of the caller-sent entity_names strings, so there is no record body to strip.',
  manage_labels:
    'Already id-lists only: { added: [label ids], removed: [label ids] } — no record echo to strip.',
  flag_fasttrack_handoff:
    'Compact guarded handoff result: applied/refusal plus the PR identity; no larger object to project.',
  flag_release_approval_pending:
    'Already a compact confirmation of the flag triple it just wrote ({task_id, awaiting_human_input, awaiting_human_reason, awaiting_human_ref}). The ref echoes the caller\'s pr_url (and, since B-745, review_decision when the caller passed it) deliberately: it IS the pause\'s identity, and reading it back is how the caller confirms WHICH PR — and its current GitHub review state — the human was queued against.',
  consume_pending_acceptance_event:
    'B-797: already a compact server-computed summary ({status, event_id?, reason?, applied?, skipped_already_done?, workflow_state?}) — the only caller arg is the task_id identifier, so there is no caller-sent body to strip.',
  consume_acceptance_event:
    'B-797: already a compact server-computed ack ({event_id, task_id, status, workflow_state, idempotent}) — the only caller arg is the event_id identifier, so there is no caller-sent body to strip.',
  write_gate_slot:
    'B-867: already a compact server-computed ack ({task_id, gate, written, applied?, keys?, brief_id?, reason?}). There is no caller-sent body to strip BY CONSTRUCTION — the tool takes only the task_id and gate identifiers and DERIVES the section content from the gate\'s own brief, so nothing the caller sent can be echoed back. `keys` names the content fields landed (never their values) and `reason` explains a written:false no-op; both are the ack, not an echo.',
  clear_answered_question_pause:
    "B-854: already a compact server-computed ack ({task_id, cleared, reason?, message}) — task_id is the server-resolved identifier, reason is the RPC's refusal code and message is server-authored; the only caller arg is the task identifier, so there is no caller-sent body to strip.",
  record:
    'B-1062: already a compact server-computed ack ({task_id, eligibility, refused, refusal_reason?, gates, attestation_recorded, error?}) — no caller-sent DOC body to strip. The caller sends `summary`/`evidence`/`attest_walk`; none of the three is echoed back verbatim — `eligibility.items[].value` is a server-computed READING of them (e.g. a word count, a derived repo list), not a copy, and `gates`/`refusal_reason`/`error` are entirely server-authored outcome reporting.',
};

/**
 * Apply the boundary ack projection for `toolName`. Tools without a projection entry (all reads,
 * plus the annotated pass-throughs above) return the result unchanged.
 */
export function projectAck(
  toolName: string,
  result: unknown,
  args: Record<string, unknown>,
): unknown {
  const projection = ackProjections[toolName];
  return projection ? projection(result, args) : result;
}
