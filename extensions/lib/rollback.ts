/**
 * Tree rollback on provider input-overflow.
 *
 * A request whose projection exceeds the provider input budget is rejected outright.
 * The recovery is not a deeper fold, it is a rollback: move the session leaf back to
 * just before the entry that failed, let the retried request's own projection pass do
 * the ordinary fold commit, and tell the agent what happened. Everything here is pure:
 * the surface probes, the error-entry search and the replayability test. The lane that
 * uses them lives in `active-context.ts`, because it is the only place that owns the
 * session handle and the event stream.
 *
 * The whole file is written against pi 0.83+ and pi 1.12 internals (including
 * `_omitRecoveryAttempt` context edits and recoverable-length overflow stops) that the
 * extension contract does not promise. That is deliberate and it is why the probes exist:
 * a surface that moved is a lane that refuses to arm, loudly, rather than a rollback that
 * half runs.
 */

/** One probed surface: what was asked of it, and whether it answered. */
export interface RollbackProbe {
  name: string;
  present: boolean;
  arity: number | null;
  expectedArity: number | null;
  required: boolean;
}

export interface RollbackProbeReport {
  probes: RollbackProbe[];
  failures: string[];
  armed: boolean;
}

const SESSION_MANAGER_PROBES: ReadonlyArray<{ name: string; arity: number | null; required: boolean }> = Object.freeze([
  { name: "branch", arity: 1, required: true },
  { name: "resetLeaf", arity: 0, required: true },
  { name: "getLeafId", arity: 0, required: true },
  { name: "getEntry", arity: 1, required: true },
  { name: "getBranch", arity: 0, required: true },
  { name: "buildContextEntries", arity: 0, required: true },
  { name: "appendLabelChange", arity: 2, required: true },
]);

export function probeRollbackSurfaces(sessionManager: unknown): RollbackProbeReport {
  const probes: RollbackProbe[] = [];
  const failures: string[] = [];
  const host = sessionManager as Record<string, unknown> | null | undefined;
  for (const expected of SESSION_MANAGER_PROBES) {
    const member = host && typeof host === "object" ? host[expected.name] : undefined;
    const present = typeof member === "function";
    const arity = present ? (member as (...args: unknown[]) => unknown).length : null;
    probes.push({
      name: `sessionManager.${expected.name}`,
      present,
      arity,
      expectedArity: expected.arity,
      required: expected.required,
    });
    if (!present) {
      if (expected.required) failures.push(`sessionManager.${expected.name} is missing`);
      continue;
    }
    if (expected.arity !== null && arity !== null && arity < expected.arity && expected.required) {
      failures.push(`sessionManager.${expected.name} takes ${arity} argument(s), the lane passes ${expected.arity}`);
    }
  }
  return { probes, failures, armed: failures.length === 0 };
}

const OVERFLOW_EVENT_KEYS: ReadonlyArray<string> = Object.freeze([
  "reason", "willRetry", "branchEntries", "signal",
]);

export function overflowEventShape(event: unknown): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const record = event as Record<string, unknown> | null | undefined;
  for (const key of OVERFLOW_EVENT_KEYS) {
    if (!record || typeof record !== "object" || !Object.prototype.hasOwnProperty.call(record, key)) {
      missing.push(key);
    }
  }
  return { ok: missing.length === 0, missing };
}

function entryMessage(entry: unknown): Record<string, unknown> | null {
  const record = entry as Record<string, unknown> | null | undefined;
  if (!record || typeof record !== "object" || record.type !== "message") return null;
  const message = record.message;
  return message && typeof message === "object" ? message as Record<string, unknown> : null;
}

export type OverflowStopReason = "error" | "length";

/**
 * Entry types that carry metadata/state only, project zero model-visible messages, and do
 * not alter earlier entries. Trailing entries of other types (e.g. `custom_message`,
 * `branch_summary`, `compaction`, `model_change`, `thinking_level_change`, or non-recovery
 * `context_edit`) must prevent rollback so moving the leaf never silently drops unrelated
 * model-visible content or edits to surviving entries.
 */
const INERT_TRAILING_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "custom",
  "label",
  "session_info",
]);

function latestContextEdits(branchEntries: unknown[]): Map<string, Record<string, unknown>> {
  const latest = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(branchEntries)) return latest;
  for (const entry of branchEntries) {
    const record = entry as Record<string, unknown> | null | undefined;
    if (!record || typeof record !== "object" || record.type !== "context_edit") continue;
    const targetId = typeof record.targetId === "string" ? record.targetId : "";
    if (!targetId) continue;
    latest.set(targetId, record);
  }
  return latest;
}

/**
 * Entry ids whose latest `context_edit` on the branch replaces them with `null`
 * (matching Pi's `buildSessionProjection`). Pi 1.x `_omitRecoveryAttempt` appends
 * these before emitting `session_before_compact` for overflow and recoverable-length
 * retries, so those entries already project to zero messages before the branch moves.
 */
export function omittedEntryIds(branchEntries: unknown[]): Set<string> {
  const omitted = new Set<string>();
  for (const [targetId, edit] of latestContextEdits(branchEntries)) {
    if (edit.replacement === null) omitted.add(targetId);
  }
  return omitted;
}

function inspectOverflowTail(branchEntries: unknown[]):
  | { ok: true; entry: { id: string; parentId: string | null; index: number; stopReason: OverflowStopReason } }
  | { ok: false; reason: string } {
  if (!Array.isArray(branchEntries) || !branchEntries.length) {
    return { ok: false, reason: "the branch has no entries" };
  }
  const omitted = omittedEntryIds(branchEntries);
  let index = branchEntries.length - 1;
  while (index >= 0) {
    const candidate = branchEntries[index] as Record<string, unknown> | null | undefined;
    const type = typeof candidate?.type === "string" ? candidate.type : "";
    if (INERT_TRAILING_ENTRY_TYPES.has(type) || type === "context_edit") {
      index -= 1;
      continue;
    }
    const message = entryMessage(candidate);
    if (!message) {
      const id = typeof candidate?.id === "string" && candidate.id ? candidate.id : "missing-id";
      return {
        ok: false,
        reason: `the branch tail contains unrelated ${type || "unknown"} entry (${id}) that rollback would abandon`,
      };
    }
    const candidateId = typeof candidate?.id === "string" ? candidate.id : "";
    if (message.role === "toolResult" && candidateId && omitted.has(candidateId)) {
      index -= 1;
      continue;
    }
    break;
  }
  if (index < 0) {
    return { ok: false, reason: "the branch has no message entries" };
  }
  const entry = branchEntries[index] as Record<string, unknown>;
  const message = entryMessage(entry)!;
  const role = typeof message.role === "string" ? message.role : "unknown";
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : "none";
  const id = typeof entry.id === "string" && entry.id ? entry.id : "";
  const trailingEntries = branchEntries.slice(index + 1);
  if (role !== "assistant" || (stopReason !== "error" && stopReason !== "length")) {
    const trailingTypes = trailingEntries.map((item) => {
      const record = item as Record<string, unknown> | null | undefined;
      return typeof record?.type === "string" ? record.type : "unknown";
    });
    const trailing = trailingTypes.length ? ` followed by [${trailingTypes.join(", ")}]` : "";
    return {
      ok: false,
      reason: `the branch tail is ${role} (stopReason: ${stopReason}, id: ${id || "missing-id"}${trailing}), ` +
        'not an assistant entry with stopReason "error" or "length"',
    };
  }
  if (!id) {
    return { ok: false, reason: "the rejected assistant entry has no id" };
  }
  const assistantToolCallIds = new Set(
    contentParts(message)
      .filter((part) => part.type === "toolCall" && typeof part.id === "string")
      .map((part) => String(part.id)),
  );
  const abandonedIds = new Set<string>([id]);
  const trailingEdits: Record<string, unknown>[] = [];
  for (const trailing of trailingEntries) {
    const record = trailing as Record<string, unknown> | null | undefined;
    const trailingId = typeof record?.id === "string" ? record.id : "";
    const trailingMessage = entryMessage(record);
    if (trailingMessage) {
      const callId = typeof trailingMessage.toolCallId === "string" ? trailingMessage.toolCallId : "";
      if (trailingMessage.role !== "toolResult" || !trailingId || !omitted.has(trailingId) ||
          !callId || !assistantToolCallIds.has(callId)) {
        return {
          ok: false,
          reason: `the rejected assistant entry (${id}) is followed by an unrelated message ` +
            `(${trailingId || "missing-id"}) that rollback would abandon`,
        };
      }
      abandonedIds.add(trailingId);
      continue;
    }
    const type = typeof record?.type === "string" ? record.type : "unknown";
    if (type === "context_edit") {
      trailingEdits.push(record!);
      continue;
    }
    if (!INERT_TRAILING_ENTRY_TYPES.has(type)) {
      return {
        ok: false,
        reason: `the rejected assistant entry (${id}) is followed by unrelated ${type} entry ` +
          `(${trailingId || "missing-id"}) that rollback would abandon`,
      };
    }
  }
  for (const edit of trailingEdits) {
    const targetId = typeof edit.targetId === "string" ? edit.targetId : "";
    if (edit.replacement !== null || !targetId || !abandonedIds.has(targetId)) {
      return {
        ok: false,
        reason: `the rejected assistant entry (${id}) is followed by a context_edit targeting ` +
          `${targetId || "unknown"} that rollback would undo`,
      };
    }
  }
  const parentId = typeof entry.parentId === "string" ? entry.parentId : null;
  return { ok: true, entry: { id, parentId, index, stopReason } };
}

export function findOverflowErrorEntry(branchEntries: unknown[]): {
  id: string;
  parentId: string | null;
  index: number;
  stopReason: OverflowStopReason;
} | null {
  const inspected = inspectOverflowTail(branchEntries);
  return inspected.ok ? inspected.entry : null;
}

export function describeOverflowTail(branchEntries: unknown[]): string {
  const inspected = inspectOverflowTail(branchEntries);
  return inspected.ok ? "the branch tail is a recoverable failed assistant entry" : inspected.reason;
}

/**
 * Count how many projected messages the abandoned slice contributed to
 * `buildSessionContext()` BEFORE `branch()` moved the leaf. Entries already replaced with
 * `null` by a `context_edit` (Pi 1.x `_omitRecoveryAttempt`) contributed 0 messages before
 * branching, whereas Pi 0.83 / mock branches without `context_edit` contributed their raw
 * message count.
 */
export function abandonedProjectedMessageCount(
  branchEntries: unknown[],
  fromIndex: number,
  entryMessageCount: (entry: unknown) => number,
): number {
  if (!Array.isArray(branchEntries) || fromIndex < 0 || fromIndex >= branchEntries.length) return 0;
  const omitted = omittedEntryIds(branchEntries);
  let count = 0;
  for (let index = fromIndex; index < branchEntries.length; index += 1) {
    const entry = branchEntries[index] as Record<string, unknown> | null | undefined;
    const id = typeof entry?.id === "string" ? entry.id : "";
    if (id && omitted.has(id)) continue;
    count += entryMessageCount(entry);
  }
  return count;
}

function contentParts(message: Record<string, unknown>): Record<string, unknown>[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is Record<string, unknown> =>
    Boolean(part) && typeof part === "object");
}

export function unansweredToolCallsInMessages(messages: unknown[]): string[] {
  if (!Array.isArray(messages) || !messages.length) return [];
  const called: string[] = [];
  const seen = new Set<string>();
  const answered = new Set<string>();
  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const message = item as Record<string, unknown>;
    if (message.role === "assistant") {
      for (const part of contentParts(message)) {
        if (part.type === "toolCall" && typeof part.id === "string" && part.id && !seen.has(part.id)) {
          seen.add(part.id);
          called.push(part.id);
        }
      }
      continue;
    }
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      answered.add(message.toolCallId);
    }
  }
  return called.filter((id) => !answered.has(id));
}

export function unansweredToolCalls(branchEntries: unknown[]): string[] {
  if (!Array.isArray(branchEntries) || !branchEntries.length) return [];
  const edits = latestContextEdits(branchEntries);
  const projected: Record<string, unknown>[] = [];
  for (const entry of branchEntries) {
    const message = entryMessage(entry);
    if (!message) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    const edit = id ? edits.get(id) : undefined;
    if (edit) {
      if (edit.replacement === null) continue;
      if (edit.replacement && typeof edit.replacement === "object" &&
          Object.prototype.hasOwnProperty.call(edit.replacement, "content")) {
        const replacement = edit.replacement as Record<string, unknown>;
        const content = (message.role === "assistant" || message.role === "toolResult") &&
          typeof replacement.content === "string"
          ? [{ type: "text", text: replacement.content }]
          : replacement.content;
        projected.push({ ...message, content });
        continue;
      }
    }
    projected.push(message);
  }
  return unansweredToolCallsInMessages(projected);
}

export function preStripHolds(input: {
  sessionMessagesBefore: number;
  sessionMessagesAfter: number;
  errorEntryMessages: number;
}): boolean {
  return input.sessionMessagesAfter === input.sessionMessagesBefore - input.errorEntryMessages;
}

export function rollbackNoticeText(input: {
  brandNoun: string;
  toolName: string;
  tokensRolledBack: number;
  entriesAbandoned: number;
  replayed: boolean;
  replaySkipReason: string | null;
  stopReason?: OverflowStopReason;
}): string {
  const cause = input.stopReason === "length"
    ? "The last response stopped early at a length limit under context pressure. "
    : "The provider rejected the last request because the context exceeded its input limit. ";
  const head = `${cause}` +
    `${input.brandNoun} rolled the session back past that request (${input.entriesAbandoned} entry(s), ` +
    `about ${input.tokensRolledBack} tokens, kept in the tree as an abandoned branch).`;
  if (input.replayed) {
    return `${head} The request is being reissued now. Its context pass will attempt to fold eligible stale ` +
      "material; the recovery receipt will report the result. Original entries remain in the session tree, " +
      `and folded material is still readable through ${input.toolName}.`;
  }
  return `${head} The request was NOT reissued: ${input.replaySkipReason ?? "the rolled-back tail is not replayable"}. ` +
    "Reissue the work yourself from the state you can see.";
}
