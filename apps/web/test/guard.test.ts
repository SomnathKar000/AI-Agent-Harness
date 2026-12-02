import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC_DIR = path.resolve(import.meta.dirname, '../src');

/**
 * Comments are not code. A guard that fires on the word `localStorage` in a sentence
 * explaining why localStorage is not used would push the explanation out of the file,
 * which is the opposite of what it is for. So comments are stripped before matching — and
 * stripping them makes the remaining check stricter, not weaker: any mention left is real.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function srcFiles(): { file: string; content: string }[] {
  const out: { file: string; content: string }[] = [];
  const walk = (dir: string, prefix = ''): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (/\.(ts|vue)$/.test(entry.name))
        out.push({ file: rel, content: stripComments(fs.readFileSync(full, 'utf8')) });
    }
  };
  walk(SRC_DIR);
  return out;
}

describe('Web guard tests', () => {
  it('has source files to guard (an empty src would make every guard below vacuous)', () => {
    expect(srcFiles().length).toBeGreaterThan(1);
  });

  it('talks to the API over HTTP only — no harness package is imported (hard rule 1)', () => {
    // The same rule the CLI is held to in packages/cli/test/guard.test.ts. A browser app
    // reaching into @harness/db would not even run, but the import is the thing to stop:
    // it is how the boundary erodes.
    const banned =
      /from\s+['"`]@harness\/(db|worker|sandbox|policy|verifier|agent|github|api|core|evals)['"`]/;
    const violations = srcFiles().filter((f) => banned.test(f.content)).map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('never touches a database driver or a queue', () => {
    const banned = /from\s+['"`](drizzle-orm|postgres|bullmq|ioredis|dockerode|execa)['"`]/;
    const violations = srcFiles().filter((f) => banned.test(f.content)).map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('attaches the bearer token in exactly one module', () => {
    const attaching = srcFiles()
      .filter((f) => /[Aa]uthorization/.test(f.content))
      .map((f) => f.file);
    expect(attaching).toEqual(['api/client.ts']);
  });

  it('hardcodes no token or secret-shaped literal', () => {
    const secretish =
      /(sk-ant-[A-Za-z0-9-]{8,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/;
    const violations = srcFiles().filter((f) => secretish.test(f.content)).map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('keeps the token out of localStorage — it must not outlive the tab', () => {
    const violations = srcFiles()
      .filter((f) => /\blocalStorage\b/.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('the comment stripper has not made the guards vacuous', () => {
    // If stripComments ever ate real code, every guard above would pass trivially.
    const client = srcFiles().find((f) => f.file === 'api/client.ts');
    expect(client).toBeDefined();
    expect(client!.content).toContain('sessionStorage');
    expect(client!.content).toContain('Authorization'.toLowerCase());
  });

  it('logs nothing: a console call is how a token reaches a browser log', () => {
    const violations = srcFiles()
      .filter((f) => /\bconsole\s*\.\s*(log|info|warn|error|debug)\s*\(/.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });
});
