import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';

/**
 * The `runtime` block of the admin settings read (`GET /v1/admin/settings`, effective settings spec
 * §2, #1332): the V8 heap ceiling this replica runs with, its heap use, and its container's memory
 * limit and use. Point-in-time measurements of the replica that answers, NOT settings: they are not
 * rows of SETTINGS (so neither the secret rule nor PUBLIC_SETTINGS applies; nothing here is a
 * secret), they enter no settings hash and no policy digest, and reading them changes nothing.
 *
 * Read whatever set the values: the image's entrypoint (`scripts/node-heap-entrypoint.sh`), an
 * operator's own `NODE_OPTIONS`, or the pod's resources. A cgroup file that cannot be read answers
 * null, never an error.
 */

/** Where the cgroup filesystem is mounted in the container. */
export const CGROUP_DIR = '/sys/fs/cgroup';

/**
 * cgroup v1 writes "no limit" as the page counter's maximum (9223372036854771712 on 4 KiB pages),
 * past a safe integer; any value at or above 2^62 is read as no limit.
 */
const V1_NO_LIMIT = 2 ** 62;

export interface RuntimeRead {
  /** Bytes, from v8.getHeapStatistics(). */
  heap: { heapSizeLimit: number; usedHeapSize: number; totalHeapSize: number };
  /**
   * Bytes, from cgroup v2's `memory.max` and `memory.current` (v1's `memory.limit_in_bytes` and
   * `memory.usage_in_bytes` where v2's are absent). `memoryMax` is `'max'` for no limit; either is
   * null when it cannot be read.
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

async function cgroupMemory(dir: string): Promise<RuntimeRead['cgroup']> {
  // With the host's cgroup namespace on v2, /sys/fs/cgroup is the root, which has no memory.max:
  // the read falls to v1's files, finds none, and answers null.
  const v2Max = await readCgroupFile(join(dir, 'memory.max'));
  if (v2Max !== undefined) {
    return {
      memoryMax: v2Max === 'max' ? 'max' : bytes(v2Max),
      memoryCurrent: bytes(await readCgroupFile(join(dir, 'memory.current'))),
    };
  }
  const v1Max = await readCgroupFile(join(dir, 'memory', 'memory.limit_in_bytes'));
  if (v1Max !== undefined) {
    const noLimit = /^\d+$/.test(v1Max) && Number(v1Max) >= V1_NO_LIMIT;
    return {
      memoryMax: noLimit ? 'max' : bytes(v1Max),
      memoryCurrent: bytes(await readCgroupFile(join(dir, 'memory', 'memory.usage_in_bytes'))),
    };
  }
  return { memoryMax: null, memoryCurrent: null };
}

/**
 * The block, read now; `readAt` is the caller's clock in epoch seconds, `cgroupDir` a test seam
 * (CpDeps.cgroupDir), CGROUP_DIR by default.
 */
export async function runtimeRead(readAt: number, cgroupDir = CGROUP_DIR): Promise<RuntimeRead> {
  const h = getHeapStatistics();
  return {
    heap: {
      heapSizeLimit: h.heap_size_limit,
      usedHeapSize: h.used_heap_size,
      totalHeapSize: h.total_heap_size,
    },
    cgroup: await cgroupMemory(cgroupDir),
    readAt,
  };
}
