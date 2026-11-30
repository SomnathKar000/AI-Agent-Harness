import type { FastifyInstance } from 'fastify';
import { maskAndTruncate } from '@harness/core';
import {
  appendAudit,
  decideApproval,
  getApproval,
  getTask,
  listApprovals,
  setTaskFields,
  transitionTask,
  ConcurrentTransitionError,
} from '@harness/db';
import type { ApiDeps } from '../server.js';
import {
  ApprovalIdParamsSchema,
  DecideApprovalBodySchema,
  ListApprovalsQuerySchema,
} from '../schemas.js';
import { parseOr400, notFound, conflict, sendError, HttpError } from '../errors.js';

const MAX_NOTE_CHARS = 2000;

/**
 * awaiting_approval -> pushing, then the job.
 *
 * The transition happens first so Postgres is the source of truth before any job exists
 * (hard rule 9). If the enqueue then fails, the task is failed immediately rather than left
 * in `pushing` with nothing running it — a stuck task is the worst of the three outcomes.
 */
async function moveToPushing(deps: ApiDeps, taskId: string): Promise<void> {
  try {
    await transitionTask(deps.db, taskId, 'awaiting_approval', 'pushing', 'human');
  } catch (err) {
    if (err instanceof ConcurrentTransitionError) {
      throw conflict('task status changed while approving; retry');
    }
    throw err;
  }

  try {
    await deps.queue.enqueuePush(taskId);
  } catch (err) {
    const reason = `push_enqueue_failed: ${err instanceof Error ? err.message : String(err)}`;
    const masked = maskAndTruncate(reason, [], MAX_NOTE_CHARS);
    await transitionTask(deps.db, taskId, 'pushing', 'failed', 'system', { reason: masked });
    await setTaskFields(deps.db, taskId, { failureReason: masked });
    throw new HttpError(503, 'queue_unavailable', 'could not enqueue the push');
  }
}

/** A rejected diff ends the task. The human's note is why, so it is what gets stored. */
async function failRejectedTask(
  deps: ApiDeps,
  taskId: string,
  note: string | undefined
): Promise<void> {
  const reason = maskAndTruncate(
    note && note.trim().length > 0
      ? `final_diff rejected: ${note}`
      : 'final_diff rejected by a human with no note',
    [],
    MAX_NOTE_CHARS
  );
  try {
    await transitionTask(deps.db, taskId, 'awaiting_approval', 'failed', 'human', { reason });
    await setTaskFields(deps.db, taskId, { failureReason: reason });
  } catch (err) {
    if (err instanceof ConcurrentTransitionError) {
      throw conflict('task status changed while rejecting; retry');
    }
    throw err;
  }
}

export function registerApprovalRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get('/approvals', async (request, reply) => {
    try {
      const query = parseOr400(ListApprovalsQuerySchema, request.query ?? {}, 'query');
      const approvals = await listApprovals(deps.db, query);
      await reply.send({ approvals });
    } catch (err) {
      await sendError(reply, err);
    }
  });

  app.post('/approvals/:id/decide', async (request, reply) => {
    try {
      const { id } = parseOr400(ApprovalIdParamsSchema, request.params, 'params');
      const body = parseOr400(DecideApprovalBodySchema, request.body, 'body');

      const approval = await getApproval(deps.db, id);
      if (!approval) throw notFound('approval');
      if (approval.status !== 'pending') {
        throw conflict(`approval is already '${approval.status}'`);
      }

      // A human-typed note goes into the database like anything else: masked, then
      // truncated, then written (hard rule 14). The API holds no secret registry for this
      // task, so masking has nothing to remove; the truncation bound still applies.
      const note = body.note === undefined ? undefined : maskAndTruncate(body.note, [], MAX_NOTE_CHARS);

      const updated = await decideApproval(
        deps.db,
        id,
        body.approved ? 'approved' : 'rejected',
        note
      );

      await appendAudit(deps.db, {
        taskId: approval.taskId,
        actor: 'human',
        action: 'approval_decided',
        detail: {
          approvalId: id,
          kind: approval.kind,
          decision: body.approved ? 'approved' : 'rejected',
          note: note ?? null,
        },
      });

      // Phase 8. A decided `final_diff` is the human authorisation the push step requires,
      // and it is the only approval kind that moves the task. `tool_call` approvals are
      // resolved by the agent loop's waiter and must not be touched here.
      //
      // Anything other than `awaiting_approval` is left alone deliberately: the decision is
      // still recorded, but a task that is queued, running or already failed has no diff to
      // push, and inventing a transition for it would be worse than doing nothing.
      if (approval.kind === 'final_diff') {
        const task = await getTask(deps.db, approval.taskId);
        if (task?.status === 'awaiting_approval') {
          if (body.approved) {
            await moveToPushing(deps, approval.taskId);
          } else {
            await failRejectedTask(deps, approval.taskId, note);
          }
        }
      }

      await reply.send({ approval: updated });
    } catch (err) {
      await sendError(reply, err);
    }
  });
}
