---
sidebar_position: 11
title: KVM host tuning and sampling
description: The snapshot read-ahead a Moca Sandbox worker install sets, and the host sampler that records each KVM host's load.
---

# KVM host tuning and sampling

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

Every worker install on a KVM host sets the disk read-ahead for snapshots and installs a sampler
that records the host's load. This page says what each does, how to check it, and how to change or
turn it off.

## Snapshot read-ahead

A worker's cold start reads its snapshot's memory file (4 GiB for a 4 GiB guest) from `/srv/sbx`.
On a network block volume whose largest request is 128 KiB (`max_hw_sectors_kb`), the kernel's
default read-ahead of 128 KiB keeps too few reads in flight to reach the volume's throughput.

One measurement, on one KVM host with a network volume rated 750 MiB/s and 3,000 IOPS, page cache
dropped:

| Test                                     | `read_ahead_kb` 128                   | 512                                                         | 1024         |
| ---------------------------------------- | ------------------------------------- | ----------------------------------------------------------- | ------------ |
| One reader of the memory files           | 227 MiB/s                             | 730 MiB/s                                                   | ~850 MiB/s   |
| Four readers                             | 435 MiB/s                             | ~779 MiB/s                                                  | not measured |
| Eight cold worker starts, four at a time | all active after 100.7 s (~420 MiB/s) | all active after 62.2 s (736-742 MiB/s, the volume's limit) | not measured |

Each cold start read the same 4.0 GiB. Every read stayed 128 KiB, at about 5,900-6,900 reads/s at
512 and above. What limited throughput was the number of reads in flight, not IOPS.

So `install-host.sh` sets the read-ahead of the device holding `/srv/sbx` to `SBX_READ_AHEAD_KB`
(default 512 KiB, at most 16384). It also installs `sbx-read-ahead.service`, a oneshot enabled at
boot (a sysfs write does not survive a reboot) that the workers start after. It is enabled whatever
`SBX_WORKER_AT_BOOT` says, so on a host whose workers a host agent starts, the boot still sets the
read-ahead first.

- **How it finds the device.** By path, at every run: a partition's read-ahead is its disk's; an
  LVM or dm device has its own.
- **The earlier value** is kept in `/etc/sbx/read-ahead.orig`, and the last worker's uninstall
  writes it back.
- **No block device.** A `/srv/sbx` on no block device (tmpfs, overlay), or a value the device does
  not take, is a warning in the install output and in `journalctl -u sbx-read-ahead`, never a
  failed install.
- **Check it.** `findmnt -no SOURCE --target /srv/sbx` names the device. For a disk or a dm device,
  `cat /sys/block/<dev>/queue/read_ahead_kb` (for a partition, its disk's).
- **It is device-wide.** Everything else on that volume (another Moca tier, other sandboxes, the
  host's own files if `/srv/sbx` is on the root disk) reads ahead as much. Read-ahead changes the
  size of the reads, not how many bytes a cold start reads. On local NVMe a smaller value may do.
- **Turn it off.** Re-run a worker's install with `SBX_READ_AHEAD_KB=0`. That writes the recorded
  value back and removes the unit. A later install without `SBX_READ_AHEAD_KB=0` sets it again.

## The host sampler

Every worker install also installs `sbx-sampler.timer`, so a KVM host with a worker samples its own
load from then on. Every `SBX_SAMPLER_INTERVAL_S` seconds (default 15; 5-3600, set at the install;
in practice every 15-16 s, with the timer's 1 s accuracy), a oneshot, `sbx-sampler.service`, runs
`/usr/local/libexec/sbx-sampler.sh` (from `deploy/sbx/sampler.sh`), which writes one JSON line to
the journal.

It reads `/proc` and the cgroup files. It also starts `df` twice, 3 s each at most: after one that
does not answer (a hung filesystem), it skips the second and reports `workspaces` as null. For each
worker that runs with `SH_DIAG_STATS_ADDR`, it makes one `curl` of that worker's `/stats` on this
host, 1 s at most; an address that is neither loopback nor a wildcard is refused, never curled. It
never fails its unit. It needs no bundle and has no flag; it is shared like the worker template
unit.

A sample, shortened:

```json
{
  "sampler": "sample",
  "ts": "2026-11-17T10:30:00Z",
  "load": { "avg1": 3.1, "avg5": 2.8, "avg15": 2.2 },
  "mem_kb": {
    "total": 65536000,
    "available": 40000000,
    "swap_total": 0,
    "swap_free": 0,
    "swap_used": 0
  },
  "psi": {
    "memory": { "some_avg10": 0.2, "some_avg60": 0.1, "full_avg10": 0.1, "full_avg60": 0.05 },
    "…": "cpu, io"
  },
  "workspaces": {
    "bytes_total": 214748364800,
    "bytes_used": 96636764160,
    "…": "bytes_avail, inodes_total, inodes_used, inodes_free"
  },
  "slice": {
    "cpu_usage_usec": 9000000,
    "cpu_nr_throttled": 0,
    "memory_current": 6442450944,
    "memory_peak": 8589934592,
    "io_rbytes": 1024,
    "…": "…"
  },
  "workers": [
    {
      "wrk": "sbx_default",
      "vms": 3,
      "memory_current": 4294967296,
      "budget_mb": 17536,
      "reserve_mb": 1024,
      "stats": {
        "committedBytes": 3221225472,
        "standbyCommittedBytes": 268435456,
        "refusals": { "memory-budget": 2 }
      }
    }
  ],
  "errors": []
}
```

- **`load`, `mem_kb`, `psi`** are the host's: `/proc/loadavg`, `/proc/meminfo` (kB; `swap_used` is
  SwapTotal minus SwapFree) and `/proc/pressure/{cpu,memory,io}` (the share of time some or all
  tasks waited, over 10 and 60 s, in percent).
- **`workspaces`** is the filesystem holding `/srv/sbx/workspaces`, in bytes and inodes.
- **`slice`** is `sbx.slice`: every worker and its VMs. It holds `cpu.stat`, `memory.current`,
  `memory.peak` (null before Linux 5.19) and `io.stat` summed over devices. The CPU, throttling and
  I/O figures are counters since the slice was made: the use in a window is the difference between
  two samples (below). `memory.current` counts page cache too.
- **`workers`**, one per `/etc/sbx/workers/<id>.env`:
  - `vms` is the VM cgroups in that worker's slice that hold a process, running and paused standby
    VMs alike (a stopped worker has 0).
  - `memory_current` is its slice's (null when it is not running).
  - `budget_mb` and `reserve_mb` are its `SH_MAX_COMMITTED_MB` and `SH_MEMORY_RESERVE_MB`, from the
    running worker's environment (the process named `microvm-worker` in its unit's cgroup), else
    its env file. A VM is admitted while `committedBytes` stays within `budget_mb` minus
    `reserve_mb`.
  - `stats` is from the worker's `/stats`, named as the worker names them. It is null unless the
    worker runs with `SH_DIAG_STATS_ADDR`, which is off by default. To turn it on for one worker,
    add a drop-in (an install rewrites the env file, never a drop-in), with a port of its own per
    worker: `sudo systemctl edit sbx-worker@<id>`, then `[Service]` and
    `Environment=SH_DIAG_STATS_ADDR=127.0.0.1:9901`, and `sudo systemctl restart sbx-worker@<id>`.
    The restart ends that worker's running commands. The listener serves the pool's counters only.
- **`errors`** names each field group the sample could not read; their values are null. The first
  sample in which a kind fails is preceded by one `{"sampler":"error","kind":…,"why":…}` line, and
  the first in which it reads again by one `{"sampler":"recovered","kind":…}` line. A lasting
  failure (a kernel without PSI, a worker's `/stats` not answering) is one line in the journal, not
  one every 15 s.

The unit logs at `notice` and drops anything below it, so systemd's own lines about each run stay
out of the journal. On the host:

```bash
sudo journalctl -u sbx-sampler.service -o cat --since -5min | jq -c 'select(.sampler == "sample")'
# How loaded was it at 10:30 UTC: the samples around it.
sudo journalctl -u sbx-sampler.service -o cat --since '2026-11-17 10:29:30 UTC' \
  --until '2026-11-17 10:30:30 UTC' | jq -c 'select(.sampler == "sample") | {ts, load, mem_kb, psi}'
# sbx.slice's CPU in cores, between consecutive samples.
sudo journalctl -u sbx-sampler.service -o cat --since -10min | jq -sc '[.[] | select(.sampler == "sample")]
  | . as $s | range(1; length) as $i | {ts: $s[$i].ts, slice_cores: (($s[$i].slice.cpu_usage_usec
  - $s[$i - 1].slice.cpu_usage_usec) / ((($s[$i].ts | fromdate) - ($s[$i - 1].ts | fromdate)) * 1e6))}'
```

These run `jq` on the host. On a host without it, run the `journalctl` over ssh and `jq` on your
machine, as [Diagnose a user's issue](diagnose-issues.md) does. The journal keeps the samples as
long as the host's journald settings keep anything. A sample is about 1 KB with a few workers,
about 6-8 MB a day at the default 15 s. `sudo <checkout>/deploy/sbx/status.sh --host` prints one
sample now as its `host sample` line ([Status](runbook.md#8-status-and-the-audit-lines)).

- **Its own cost.** The target is under 1% of one core. To measure it on the host, time 200 runs as
  the timer runs them, then divide the CPU time per run by the interval:

  ```bash
  sudo env SBX_ENV_DIR=/etc/sbx SBX_SRV=/srv/sbx SBX_SAMPLER_STATE_DIR= bash -c \
    'time (for i in $(seq 200); do /usr/local/libexec/sbx-sampler.sh >/dev/null; done)'
  sudo systemd-run --wait -p CPUAccounting=yes /usr/local/libexec/sbx-sampler.sh   # one run, as a unit
  ```

  (user + sys) / 200 / 15 s is the share of one core; `systemd-run --wait` prints one run's
  `CPU time consumed`.

- **Change the interval, or turn it off.** Re-run a worker's install with
  `SBX_SAMPLER_INTERVAL_S=60` (or `0`, which removes it). The last worker's uninstall removes it;
  `--keep-shared` keeps it.
