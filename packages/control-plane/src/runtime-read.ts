import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';

/**
 * The `runtime` block of the admin settings read (`GET /v1/admin/settings`, effective settings spec
 * §2, #1332): the V8 heap ceiling this replica runs with, its heap use, and its own cgroup's
 * memory limit and charge. Point-in-time measurements of the replica that answers, NOT settings:
 * they are not rows of SETTINGS (so neither the secret rule nor PUBLIC_SETTINGS applies; nothing
 * here is a secret), they enter no settings hash and no policy digest, and reading them changes
 * nothing.
 *
 * Read whatever set the values: the image's entrypoint (`scripts/node-heap-entrypoint.sh`), an
 * operator's own `NODE_OPTIONS`, or the pod's resources. A cgroup file that cannot be read answers
 * null, never an error.
 */

/** Where the cgroup filesystem is mounted in the container. */
export const CGROUP_DIR = '/sys/fs/cgroup';

/** Where procfs is mounted: this process's cgroup (`self/cgroup`) and mounts (`self/mountinfo`). */
export const PROC_DIR = '/proc';

/**
 * cgroup v1 writes "no limit" as the page counter's maximum (9223372036854771712 on 4 KiB pages),
 * past a safe integer; any value at or above 2^62 is read as no limit.
 */
const V1_NO_LIMIT = 2 ** 62;

export interface RuntimeRead {
  /** Bytes, from v8.getHeapStatistics(). */
  heap: { heapSizeLimit: number; usedHeapSize: number; totalHeapSize: number };
  /**
   * Bytes, of the process's own cgroup (resolved from /proc/self/cgroup and /proc/self/mountinfo,
   * not assumed to be /sys/fs/cgroup): cgroup v2's `memory.max` and `memory.current` (v1's
   * `memory.limit_in_bytes` and `memory.usage_in_bytes` where v2's are absent). `memoryCurrent` is
   * the cgroup's whole charge, page cache and kernel memory included, not the process's RSS.
   * `memoryMax` is `'max'` for no limit; either is null when it cannot be read or told apart from
   * the node's root cgroup.
   */
  cgroup: { memoryMax: number | 'max' | null; memoryCurrent: number | null };
  /** Epoch seconds when the values were taken. */
  readAt: number;
}

/** One cgroup file's content, trimmed; undefined when it cannot be read (absent, not a cgroup). */
async function readCgroupFile(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return undefined;
  }
}

/** A byte count as the kernel writes it; null for anything else or past a safe integer. */
function bytes(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** A mountinfo field as the kernel escapes it (space, tab, newline, backslash as \ooo). */
const unescape = (f: string) =>
  f.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));

/** One line of /proc/self/mountinfo: the mount's root within its hierarchy, where, and its type. */
interface Mount {
  root: string;
  at: string;
  fstype: string;
  superOptions: string[];
}

function mounts(text: string): Mount[] {
  const out: Mount[] = [];
  for (const line of text.split('\n')) {
    const f = line.split(' ');
    const sep = f.indexOf('-', 6);
    if (sep < 0 || f.length < sep + 4) continue;
    out.push({
      root: unescape(f[3]!),
      at: unescape(f[4]!),
      fstype: f[sep + 1]!,
      superOptions: f[sep + 3]!.split(','),
    });
  }
  return out;
}

/**
 * The directory of this process's own cgroup in one hierarchy (the v2 mount, or v1's memory
 * controller's), or undefined when it cannot be told. `path` is the cgroup from /proc/self/cgroup,
 * relative to the cgroup namespace's root; `mount` is where that hierarchy is mounted, from
 * /proc/self/mountinfo. A runtime may mount the whole hierarchy (the mount's root `/`) or only the
 * container's own subtree (root `/docker/<id>`, as Docker does on cgroup v1 with the host's
 * namespace): the files are at the mount point plus the path below the mount's root. A path outside
 * the mount (`/..`, another subtree) cannot be read. `/sys/fs/cgroup` itself is the container's
 * cgroup only when the path resolves to the mount point.
 *
 * Path `/` is the namespace's root. With a private cgroup namespace (runc's default on cgroup v2)
 * that root is the container's own cgroup; with the host's namespace it is the host's root cgroup,
 * whose figures are the whole node's. /proc/self/cgroup and mountinfo read the same in both.
 * - cgroup v2 tells them apart by itself: per the kernel's cgroup v2 documentation, `memory.max`
 *   and `memory.current` exist only on non-root cgroups. So at path `/` a `memory.max` is the
 *   container's own (a private namespace), and its absence is the true root, which answers null.
 * - cgroup v1's root does have `memory.limit_in_bytes` (the page counter's maximum, no limit) and
 *   `memory.usage_in_bytes` (the node's use), so the files cannot tell. By choice, `/` on v1
 *   (`hierarchyRootIsNull`) answers null: that gives up the rare private v1 namespace, so the
 *   root's unlimited counter is never reported as the container's `max`.
 */
function ownCgroupDir(
  path: string | undefined,
  mount: Mount | undefined,
  hierarchyRootIsNull: boolean,
): string | undefined {
  if (path === undefined || mount === undefined || !path.startsWith('/')) return undefined;
  if (path.split('/').includes('..') || mount.root.split('/').includes('..')) return undefined;
  if (path === '/' && hierarchyRootIsNull) return undefined;
  const root = mount.root.replace(/\/+$/, '');
  if (path !== root && !path.startsWith(`${root}/`)) return undefined;
  return join(mount.at, path.slice(root.length));
}

async function cgroupMemory(dir: string, proc: string): Promise<RuntimeRead['cgroup']> {
  const none = { memoryMax: null, memoryCurrent: null };
  const self = await readCgroupFile(join(proc, 'self', 'cgroup'));
  const info = await readCgroupFile(join(proc, 'self', 'mountinfo'));
  if (self === undefined || info === undefined) return none;
  // `<id>:<controllers>:<path>`; v2's line is `0::<path>`, v1's memory line `<id>:memory:<path>`.
  const lines = self.split('\n').map((l) => {
    const i = l.indexOf(':');
    const j = l.indexOf(':', i + 1);
    return { controllers: l.slice(i + 1, j).split(','), path: j < 0 ? undefined : l.slice(j + 1) };
  });
  // Last first: with mounts stacked on one mount point, the visible one is mountinfo's last line
  // for it, so a lookup takes the last match.
  const all = mounts(info).reverse();

  // cgroup v2: the `0::<path>` line, under the cgroup2 mount at `dir`. At the true root there is no
  // memory.max, so the read goes on to v1 and, on a v2-only node, answers null.
  const v2 = ownCgroupDir(
    lines.find((l) => l.controllers.length === 1 && l.controllers[0] === '')?.path,
    all.find((m) => m.fstype === 'cgroup2' && m.at === dir),
    false,
  );
  const v2Max = v2 === undefined ? undefined : await readCgroupFile(join(v2, 'memory.max'));
  if (v2 !== undefined && v2Max !== undefined) {
    return {
      memoryMax: v2Max === 'max' ? 'max' : bytes(v2Max),
      memoryCurrent: bytes(await readCgroupFile(join(v2, 'memory.current'))),
    };
  }
  // cgroup v1: the memory controller's line, under its mount below `dir` (`memory`, or a
  // co-mounted `cpu,memory`).
  const v1 = ownCgroupDir(
    lines.find((l) => l.controllers.includes('memory'))?.path,
    all.find(
      (m) =>
        m.fstype === 'cgroup' && m.superOptions.includes('memory') && m.at.startsWith(`${dir}/`),
    ),
    true,
  );
  const v1Max =
    v1 === undefined ? undefined : await readCgroupFile(join(v1, 'memory.limit_in_bytes'));
  if (v1 !== undefined && v1Max !== undefined) {
    const noLimit = /^\d+$/.test(v1Max) && Number(v1Max) >= V1_NO_LIMIT;
    return {
      memoryMax: noLimit ? 'max' : bytes(v1Max),
      memoryCurrent: bytes(await readCgroupFile(join(v1, 'memory.usage_in_bytes'))),
    };
  }
  return none;
}

/**
 * The block, read now; `readAt` is the caller's clock in epoch seconds. `cgroupDir` and `procDir`
 * are test seams (CpDeps.cgroupDir, CpDeps.procDir), CGROUP_DIR and PROC_DIR by default.
 */
export async function runtimeRead(
  readAt: number,
  cgroupDir = CGROUP_DIR,
  procDir = PROC_DIR,
): Promise<RuntimeRead> {
  const h = getHeapStatistics();
  return {
    heap: {
      heapSizeLimit: h.heap_size_limit,
      usedHeapSize: h.used_heap_size,
      totalHeapSize: h.total_heap_size,
    },
    cgroup: await cgroupMemory(cgroupDir, procDir),
    readAt,
  };
}
