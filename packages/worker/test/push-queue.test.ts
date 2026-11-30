import { describe, it, expect } from 'vitest';
import { PUSH_QUEUE_NAME, TASK_QUEUE_NAME, parsePushJob } from '../src/queue.js';

describe('push queue', () => {
  it('has a name of its own, separate from the task queue', () => {
    expect(PUSH_QUEUE_NAME).toBe('harness-pushes');
    expect(PUSH_QUEUE_NAME).not.toBe(TASK_QUEUE_NAME);
  });

  it('accepts a well formed job', () => {
    expect(parsePushJob({ taskId: 'task-1' })).toEqual({ taskId: 'task-1' });
  });

  it.each([
    ['an empty payload', {}],
    ['a null payload', null],
    ['a blank task id', { taskId: '   ' }],
    ['a non-string task id', { taskId: 7 }],
    ['an unexpected extra field', { taskId: 'task-1', force: true }],
  ])('throws on %s rather than defaulting anything (hard rule 13)', (_label, payload) => {
    expect(() => parsePushJob(payload)).toThrow();
  });
});
