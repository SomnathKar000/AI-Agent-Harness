import { describe, it, expect } from 'vitest';
import { assertPushableBranch, UnsafeBranchError } from '../src/branch.js';

/**
 * Phase 8 hard rule: the harness pushes `harness/<taskId>` and nothing else.
 *
 * This is the only thing standing between an agent-authored change and a repo's default
 * branch, so it is checked here on its own, before any of the code that uses it.
 */
describe('assertPushableBranch', () => {
  const DEFAULT = 'main';

  it('accepts the branch shape the harness creates', () => {
    expect(assertPushableBranch('harness/3f0b1c2d-4e5f-6a7b-8c9d-0e1f2a3b4c5d', DEFAULT)).toBe(
      'harness/3f0b1c2d-4e5f-6a7b-8c9d-0e1f2a3b4c5d'
    );
    expect(assertPushableBranch('harness/api-task-1a2b3c4d', DEFAULT)).toBe(
      'harness/api-task-1a2b3c4d'
    );
  });

  it.each([
    ['the default branch itself', 'main'],
    ['master', 'master'],
    ['HEAD', 'HEAD'],
    ['a bare name', 'fix-login'],
    ['another namespace', 'feature/harness-like'],
    ['a harness-looking prefix that is not the namespace', 'harnessx/abc'],
    ['uppercase in the task id', 'harness/ABC'],
    ['a path traversal', 'harness/../main'],
    ['a nested path', 'harness/a/b'],
    ['an empty task id', 'harness/'],
    ['the namespace alone', 'harness'],
    ['leading whitespace', ' harness/abc'],
    ['trailing whitespace', 'harness/abc '],
    ['an embedded newline', 'harness/abc\nmain'],
    ['a refspec', 'harness/abc:main'],
    ['an option-looking branch', '--force'],
    ['an empty string', ''],
  ])('refuses %s', (_label, branch) => {
    expect(() => assertPushableBranch(branch, DEFAULT)).toThrow(UnsafeBranchError);
  });

  it('refuses a branch that equals the default branch even when the default is harness-shaped', () => {
    expect(() => assertPushableBranch('harness/abc', 'harness/abc')).toThrow(UnsafeBranchError);
  });

  it('is case-insensitive about matching the default branch', () => {
    expect(() => assertPushableBranch('harness/abc', 'HARNESS/ABC')).toThrow(UnsafeBranchError);
  });

  it.each([
    ['a missing default branch', undefined],
    ['an empty default branch', ''],
    ['a whitespace default branch', '   '],
  ])('fails closed on %s rather than pushing anyway (hard rule 13)', (_label, def) => {
    expect(() => assertPushableBranch('harness/abc', def as unknown as string)).toThrow(
      UnsafeBranchError
    );
  });

  it.each([
    ['a non-string branch', 42],
    ['null', null],
    ['undefined', undefined],
  ])('fails closed on %s', (_label, branch) => {
    expect(() => assertPushableBranch(branch as unknown as string, DEFAULT)).toThrow(
      UnsafeBranchError
    );
  });

  it('names the branch it refused without claiming it was pushed', () => {
    try {
      assertPushableBranch('main', DEFAULT);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(UnsafeBranchError);
      expect((err as Error).message).toContain('main');
    }
  });
});
