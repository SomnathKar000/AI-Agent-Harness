import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC_DIR = path.resolve(import.meta.dirname, '../src');
const PACKAGES_DIR = path.resolve(import.meta.dirname, '../..');

function tsFilesIn(dir: string): { file: string; content: string }[] {
  const out: { file: string; content: string }[] = [];
  const walk = (current: string, prefix = ''): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.name.endsWith('.ts')) {
        out.push({ file: rel, content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(dir);
  return out;
}

/** Every packages/<name>/src tree in the monorepo. */
function allPackageSrcFiles(): { file: string; content: string }[] {
  const out: { file: string; content: string }[] = [];
  for (const entry of fs.readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const srcDir = path.join(PACKAGES_DIR, entry.name, 'src');
    if (!fs.existsSync(srcDir)) continue;
    for (const f of tsFilesIn(srcDir)) {
      out.push({ file: `${entry.name}/src/${f.file}`, content: f.content });
    }
  }
  return out;
}

describe('GitHub package guard tests', () => {
  it('has source files to guard (an empty src would make every guard below vacuous)', () => {
    expect(tsFilesIn(SRC_DIR).length).toBeGreaterThan(0);
  });

  it('sees every package src tree (the merge guard below is worthless otherwise)', () => {
    const packages = new Set(allPackageSrcFiles().map((f) => f.file.split('/')[0]));
    for (const expected of ['github', 'worker', 'api', 'sandbox', 'policy', 'agent']) {
      expect(packages).toContain(expected);
    }
  });

  it('no raw git calls in packages/github/src — host git goes through runGit (hard rule 6)', () => {
    const rawGitCallRegex =
      /(execa|execFile|execFileSync|execSync|spawnSync|spawn|fork|exec)\s*\(\s*['"`]git['"`]/;
    const violations = tsFilesIn(SRC_DIR)
      .filter((f) => rawGitCallRegex.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('does not import node:child_process or execa (hard rule 7)', () => {
    const banned =
      /from\s+['"`](node:)?child_process['"`]|require\(\s*['"`](node:)?child_process['"`]\s*\)|from\s+['"`]execa['"`]/;
    const violations = tsFilesIn(SRC_DIR)
      .filter((f) => banned.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('does not import the database, the cli or the api (dependency direction, hard rule 1)', () => {
    const banned = /from\s+['"`]@harness\/(db|cli|api|worker)['"`]/;
    const violations = tsFilesIn(SRC_DIR)
      .filter((f) => banned.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('never reads a token out of process.env — the caller passes it in (hard rule 4)', () => {
    const violations = tsFilesIn(SRC_DIR)
      .filter((f) => /process\.env/.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('logs nothing: a console call is how a token reaches a log file (hard rule 4)', () => {
    const violations = tsFilesIn(SRC_DIR)
      .filter((f) => /\bconsole\s*\.\s*(log|info|warn|error|debug)\s*\(/.test(f.content))
      .map((f) => f.file);
    expect(violations).toEqual([]);
  });

  it('there is no merge function anywhere in the codebase (the harness never merges)', () => {
    // `merge-base` and `mergeBase` are diff plumbing, not merging, and are excluded by the
    // shapes below: this looks for a call or a definition of a merge operation.
    const mergeCall = /\bmerge(PullRequest|PullRequests|PR|Pr|Branch|Ref)?\s*\(/;
    const mergeMember = /\.\s*merge\s*\(|pulls\s*\.\s*merge|['"`]merge['"`]\s*:/;
    const mergeDefinition = /(function|const|async)\s+merge[A-Za-z]*\s*[=(]/;
    const violations: string[] = [];
    for (const f of allPackageSrcFiles()) {
      for (const [name, regex] of [
        ['call', mergeCall],
        ['member', mergeMember],
        ['definition', mergeDefinition],
      ] as const) {
        if (regex.test(f.content)) {
          violations.push(`${f.file}: ${name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
