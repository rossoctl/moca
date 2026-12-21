/**
 * Which sandboxes a credential command means (#1411, spec §4.2): this worktree's project, a label
 * selector typed out, or the project of one sandbox. The result is a selector for the credential's
 * `scope`; a refusal is usage text for the caller to print, never a value echoed from a label.
 */
import type { CredentialSelector } from '../api/types.js';
import { sanitizeRemote } from '../core/sanitize.js';
import { failed, resolveSandboxName, SANDBOX_NAME_RE, type SbxCtx } from './commands.js';
import { LABEL_KEY_RE, parseLabelPairs, selectorProblem } from './credential-scope.js';
import { repoId, repoRoot } from './push.js';
import { readBinding, SANDBOX_ID_RE } from './state.js';

export interface TargetFlags {
  here: boolean;
  labels: string[];
  sandbox?: string;
}

export interface ResolvedTarget {
  selector: CredentialSelector;
  /** `--sandbox`: every label the sandbox carries, for telling which selectors cover it. */
  labels?: Record<string, string>;
  /** Printed on stderr before the write: the bound sandbox will not match the selector. */
  warning?: string;
}

/** Whether the caller named a target at all (a caller that must not default to `--here` checks). */
export function targetGiven(f: TargetFlags): boolean {
  return f.here || f.labels.length > 0 || f.sandbox !== undefined;
}

export async function resolveTarget(
  c: SbxCtx,
  f: TargetFlags,
  cwd: string,
): Promise<ResolvedTarget | { usage: string } | { exit: number }> {
  const kinds = [f.here, f.labels.length > 0, f.sandbox !== undefined].filter(Boolean).length;
  if (kinds > 1) {
    return { usage: 'give one of --here, --label or --sandbox, not several' };
  }
  if (f.labels.length > 0) return fromLabels(f.labels);
  if (f.sandbox !== undefined) return fromSandbox(c, f.sandbox);
  return fromWorktree(c, cwd);
}

function fromLabels(raw: string[]): ResolvedTarget | { usage: string } {
  const parsed = parseLabelPairs(raw);
  // The refusal names the rule, never what was typed.
  if ('refused' in parsed) {
    return {
      usage:
        parsed.refused === 'malformed'
          ? '--label must be key=value'
          : parsed.refused === 'key'
            ? `scope label keys must match ${LABEL_KEY_RE}`
            : '--label gives the same key twice',
    };
  }
  const selector: CredentialSelector = parsed.labels;
  const problem = selectorProblem(selector);
  return problem ? { usage: problem } : { selector };
}

async function fromWorktree(c: SbxCtx, cwd: string): Promise<ResolvedTarget | { usage: string }> {
  let root: string;
  let project: string;
  try {
    root = await repoRoot(cwd);
    project = await repoId(root);
  } catch {
    return { usage: '--here needs a git worktree (or use --label or --sandbox)' };
  }
  const selector = { project };
  // A sandbox bound before this worktree's label changed keeps its old project label, so the
  // credential would not match it. A lookup that fails just skips the hint.
  const bound = readBinding(root);
  if (bound && SANDBOX_ID_RE.test(bound.id)) {
    try {
      const s = await c.api.getSandbox(bound.id);
      const old = s.labels?.project;
      if (s.state === 'ready' && old !== undefined && old !== project) {
        return {
          selector,
          warning:
            `the bound sandbox ${sanitizeRemote(bound.id)} carries project=${sanitizeRemote(old)}, ` +
            `not this worktree's project=${project}: it will not get the credential until it is ` +
            "replaced ('mocactl sbx down', then 'mocactl sbx up')",
        };
      }
    } catch {
      // no warning
    }
  }
  return { selector };
}

async function fromSandbox(
  c: SbxCtx,
  given: string,
): Promise<ResolvedTarget | { usage: string } | { exit: number }> {
  const shown = sanitizeRemote(given);
  let id = given;
  if (!SANDBOX_ID_RE.test(given)) {
    if (!SANDBOX_NAME_RE.test(given)) {
      return { usage: `--sandbox wants a sandbox id (sbx-...) or name, got '${shown}'` };
    }
    const r = await resolveSandboxName(c, given, { expired: true });
    if (typeof r === 'number') return { exit: r };
    id = r;
  }
  try {
    const labels = (await c.api.getSandbox(id)).labels;
    const project = labels?.project;
    if (typeof project !== 'string' || project === '') {
      return { usage: `sandbox ${shown} has no project label: use --label instead` };
    }
    return { selector: { project }, labels };
  } catch (err) {
    return { exit: failed(c, err) };
  }
}
