import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const BUGS_DIR = path.resolve(import.meta.dirname, '..', 'bugs');

/**
 * One edit that introduces (or removes) a bug in a fresh copy of a template repo.
 *
 * `find` must match, exactly once is not required but at least once is: a mutation that
 * silently matches nothing produces a repo with no bug in it, and the eval would then
 * score a fix the agent never had to make.
 */
export const MutationSchema = z
  .object({
    file: z.string().trim().min(1),
    find: z.string().min(1),
    replace: z.string(),
  })
  .strict();

export const BugSpecSchema = z
  .object({
    name: z.string().trim().min(1),
    /** Path, relative to the repo root, of the template this bug is built from. */
    repoTemplate: z.string().trim().min(1),
    mutations: z.array(MutationSchema).default([]),
    testCommand: z.string().trim().min(1).default('pnpm test'),
    lintCommand: z.string().trim().min(1).optional(),
    typecheckCommand: z.string().trim().min(1).optional(),
    installCommand: z.string().trim().min(1).optional(),
    maxSteps: z.number().int().positive().max(200).default(15),
    maxCostUsd: z.number().positive().max(100).default(2),
    maxMinutes: z.number().int().positive().max(120).default(15),
  })
  .strict();

export type Mutation = z.infer<typeof MutationSchema>;
export type BugSpecFile = z.infer<typeof BugSpecSchema>;

export interface BugSpec extends BugSpecFile {
  /** Absolute path of the bug directory. */
  dir: string;
  /** Contents of description.md — what the agent is actually told. */
  description: string;
}

/**
 * Loads one bug directory.
 *
 * Everything here throws rather than skipping. A malformed entry that quietly dropped out
 * of the set would change the denominator of the fix rate without saying so, which is a
 * worse outcome than a failed run (hard rule 13).
 */
export function loadBug(dir: string): BugSpec {
  const specPath = path.join(dir, 'bug.json');
  const descriptionPath = path.join(dir, 'description.md');

  let raw: string;
  try {
    raw = fs.readFileSync(specPath, 'utf8');
  } catch (err) {
    throw new Error(
      `eval bug ${dir}: cannot read bug.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `eval bug ${dir}: bug.json is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const result = BugSpecSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new Error(`eval bug ${dir}: invalid bug.json: ${result.error.message}`);
  }

  let description: string;
  try {
    description = fs.readFileSync(descriptionPath, 'utf8').trim();
  } catch (err) {
    throw new Error(
      `eval bug ${dir}: cannot read description.md: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (description.length === 0) {
    throw new Error(`eval bug ${dir}: description.md is empty`);
  }

  return { ...result.data, dir, description };
}

/** Loads every bug directory under `bugsDir`, sorted by name for a stable report. */
export function loadBugs(bugsDir: string = BUGS_DIR): BugSpec[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(bugsDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(
      `cannot read the bugs directory ${bugsDir}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const bugs = entries
    .filter((e) => e.isDirectory())
    .map((e) => loadBug(path.join(bugsDir, e.name)))
    .sort((a, b) => a.name.localeCompare(b.name));

  const names = new Set<string>();
  for (const bug of bugs) {
    if (names.has(bug.name)) {
      throw new Error(`duplicate eval bug name: ${bug.name}`);
    }
    names.add(bug.name);
  }

  return bugs;
}

/** Applies the bug's edits to a working copy. Throws if an edit does not apply. */
export function applyMutations(repoPath: string, mutations: readonly Mutation[]): void {
  const root = path.resolve(repoPath);
  for (const mutation of mutations) {
    const target = path.resolve(root, mutation.file);
    const rel = path.relative(root, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `mutation file ${JSON.stringify(mutation.file)} resolves outside the repo`
      );
    }

    let contents: string;
    try {
      contents = fs.readFileSync(target, 'utf8');
    } catch (err) {
      throw new Error(
        `mutation target ${mutation.file} is not readable: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    if (!contents.includes(mutation.find)) {
      throw new Error(
        `mutation for ${mutation.file} did not apply: ${JSON.stringify(mutation.find)} is not in the file`
      );
    }

    fs.writeFileSync(target, contents.replaceAll(mutation.find, mutation.replace));
  }
}
