/**
 * The API's only contact with the queue. Injected, so route tests need no Redis, and so
 * the API never imports @harness/worker (hard rule 1).
 */
export interface TaskQueuePort {
  enqueue(taskId: string): Promise<void>;
  /**
   * Phase 8: a human approved the final diff, so the branch is ready to be pushed. The push
   * runs on its own queue so it never queues behind a long agent run.
   */
  enqueuePush(taskId: string): Promise<void>;
}
