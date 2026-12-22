import {
  Metadata,
  Server,
  credentials,
  makeGenericClientConstructor,
  status,
  type ServerUnaryCall,
  type ServiceDefinition,
} from '@grpc/grpc-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HintKind,
  LeaseHintRequest,
  LeaseKeepaliveRequest,
  LeaseOp,
  LeaseStatus,
  SandboxExecClient,
  SandboxExecService,
  SandboxMode,
  type LeaseControlResponse,
} from '@moca/k8s-sandbox';
import { LEASE_CONTROL_MAX_INFLIGHT, makeAudit, makeSandboxCaller } from '../src/sandbox-caller.js';
import { makeSandboxTokenVerifier, makeSetModeTokenVerifier } from '../src/sandbox-auth.js';
import {
  LEASE_HINTS_CAPABILITY,
  LEASE_HINT_MAX_BYTES,
  LEASE_SESSION_ID_MAX_BYTES,
  type Relay,
} from '../src/relay.js';
import {
  HARNESS,
  ISS,
  K,
  REQ_ID_KEY,
  abort,
  closeAll,
  exec,
  manualTimers,
  now,
  reasons,
  relay,
  release,
  setModeToken,
  token,
  tokenB,
  worker,
  type LeaseReply,
} from './helpers/sandbox-relay.js';

// Lease-mode spec §8.2: LeaseControl and LeaseKeepalive act on a sandbox's lease, not on one Exec.
// Only a sandbox-token caller may make them, only on its own worker and workspace; set_mode also
// needs a set-mode token for that same sandbox, and the frame's mode and epoch come from it. Every
// LeaseControl ends: on the worker's answer, at the relay's per-op timeout (an old worker ignores
// the frame), or when the worker goes away.

afterEach(closeAll);

/** Per-op timeouts (ruling R4), which the tests that reach them fire through manualTimers. */
const SHORT = { leaseTimeoutsMs: { status: 300, mutate: 300 } };

const ACTIVE = LeaseStatus.fromPartial({
  mode: SandboxMode.SANDBOX_MODE_LEASE,
  epochKnown: true,
  state: 'active',
  ageMs: 1234,
  idleTimeoutS: 300,
});
const answers: LeaseReply = () => ({ status: ACTIVE });

interface CallResult {
  code: number;
  details: string;
  res?: LeaseControlResponse;
}

type LeaseControlOpts = { sandboxId?: string; setModeToken?: string };

/** One LeaseControl call that the test may cancel. */
function leaseControlCall(
  addr: string,
  t: string | undefined,
  op: LeaseOp,
  opts: LeaseControlOpts = {},
): { done: Promise<CallResult>; cancel: () => void } {
  const client = new SandboxExecClient(addr, credentials.createInsecure());
  const md = new Metadata();
  if (t !== undefined) md.set('authorization', `Bearer ${t}`);
  let cancel = () => {};
  const done = new Promise<CallResult>((resolve) => {
    const call = client.leaseControl(
      {
        sandboxId: opts.sandboxId ?? 'sbx_default',
        op,
        setModeToken: opts.setModeToken ?? '',
      },
      md,
      (err, res) =>
        resolve(
          err ? { code: err.code, details: err.details } : { code: status.OK, details: '', res },
        ),
    );
    cancel = () => call.cancel();
  }).finally(() => client.close());
  return { done, cancel };
}

const leaseControl = (
  addr: string,
  t: string | undefined,
  op: LeaseOp,
  opts: LeaseControlOpts = {},
): Promise<CallResult> => leaseControlCall(addr, t, op, opts).done;

function leaseKeepalive(
  addr: string,
  t: string | undefined,
  sandboxId = 'sbx_default',
): Promise<CallResult> {
  const client = new SandboxExecClient(addr, credentials.createInsecure());
  const md = new Metadata();
  if (t !== undefined) md.set('authorization', `Bearer ${t}`);
  return new Promise<CallResult>((resolve) =>
    client.leaseKeepalive(LeaseKeepaliveRequest.fromPartial({ sandboxId }), md, (err) =>
      resolve(err ? { code: err.code, details: err.details } : { code: status.OK, details: '' }),
    ),
  ).finally(() => client.close());
}

/** The workspace each keepalive frame names (the LeaseHint describe below checks the bytes). */
const wsOf = (ks: Array<{ workspaceKey: string }>) => ks.map((k) => k.workspaceKey);

const leaseLines = (lines: string[]) =>
  reasons(lines).filter((l) => l.audit === 'sandbox_lease_control') as unknown as Array<
    Record<string, unknown>
  >;

describe('LeaseControl (lease-mode §8.2)', () => {
  it('status round-trips: the worker gets the token workspace, the caller its status', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    expect(got.code).toBe(status.OK);
    expect(got.res?.status).toEqual(ACTIVE);
    expect(w.controls).toHaveLength(1);
    expect(w.controls[0]).toMatchObject({
      workspaceKey: 'sbx-aaaa',
      op: LeaseOp.LEASE_OP_STATUS,
      mode: SandboxMode.SANDBOX_MODE_UNSPECIFIED,
      modeEpoch: 0,
    });
    expect(w.controls[0]!.ctlId).toBeGreaterThan(0);
    const [line] = leaseLines(r.lines);
    expect(line).toMatchObject({
      audit: 'sandbox_lease_control',
      sub: 'github:1',
      sbx: 'sbx-aaaa',
      wrk: 'sbx_default',
      op: 'status',
      outcome: 'ok',
    });
    expect(line).not.toHaveProperty('mode');
  });

  it('each call gets its own ctl_id, and each answer reaches its own caller', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const a = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    const b = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_RESET);
    await w.untilLength(w.controls, 2);
    expect(w.controls[0]!.ctlId).not.toBe(w.controls[1]!.ctlId);
    // Answered out of order: the reset first.
    const byOp = (op: LeaseOp) => w.controls.find((c) => c.op === op)!.ctlId;
    w.answerControl(byOp(LeaseOp.LEASE_OP_RESET), {
      status: LeaseStatus.fromPartial({ state: 'none' }),
    });
    w.answerControl(byOp(LeaseOp.LEASE_OP_STATUS), { status: ACTIVE });
    expect((await a).res?.status?.state).toBe('active');
    expect((await b).res?.status?.state).toBe('none');
  });

  it('set_mode with a valid token: the worker gets the token mode and epoch', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, {
      setModeToken: setModeToken({ mode: 'lease+processes', modeEpoch: 7 }),
    });
    expect(got.code).toBe(status.OK);
    expect(w.controls).toEqual([
      expect.objectContaining({
        workspaceKey: 'sbx-aaaa',
        op: LeaseOp.LEASE_OP_SET_MODE,
        mode: SandboxMode.SANDBOX_MODE_LEASE_PROCESSES,
        modeEpoch: 7,
      }),
    ]);
    expect(leaseLines(r.lines)).toEqual([
      expect.objectContaining({
        op: 'set_mode',
        outcome: 'ok',
        mode: 'lease+processes',
        modeEpoch: 7,
      }),
    ]);
  });

  it("refuses another sandbox's set-mode token, and sends the worker nothing", async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    for (const over of [{ sbx: 'sbx-bbbb' }, { wrk: 'sbx_other' }, { wsk: 'sbx-bbbb' }]) {
      const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, {
        setModeToken: setModeToken(over),
      });
      expect(got.code).toBe(status.PERMISSION_DENIED);
    }
    expect(w.controls).toEqual([]);
    expect(leaseLines(r.lines).map((l) => [l.op, l.outcome])).toEqual([
      ['set_mode', 'refused'],
      ['set_mode', 'refused'],
      ['set_mode', 'refused'],
    ]);
  });

  it('every set-mode token refusal tells the client the same thing', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    const got = await Promise.all(
      [
        setModeToken({ now: now() - 1000 }), // expired
        setModeToken({ sbx: 'sbx-bbbb' }), // verified, another sandbox
        token({ mode: 'lease' }), // a sandbox token
        '', // none
      ].map((t) => leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, { setModeToken: t })),
    );
    expect(got.map((g) => g.code)).toEqual(Array(4).fill(status.PERMISSION_DENIED));
    expect(new Set(got.map((g) => g.details)).size).toBe(1);
    // The reasons differ, in the audit line alone.
    expect(new Set(leaseLines(r.lines).map((l) => l.reason)).size).toBe(4);
    expect(w.controls).toEqual([]);
  });

  it('refuses an expired set-mode token', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    // Minted 1000 s ago with a 300 s TTL: past exp plus the 30 s leeway.
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, {
      setModeToken: setModeToken({ now: now() - 1000 }),
    });
    expect(got.code).toBe(status.PERMISSION_DENIED);
    expect(w.controls).toEqual([]);
    expect(leaseLines(r.lines)[0]).toMatchObject({ outcome: 'refused', reason: 'token expired' });
  });

  it('refuses a sandbox token presented as the set-mode token', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, {
      setModeToken: token({ mode: 'lease', modeEpoch: 9 }),
    });
    expect(got.code).toBe(status.PERMISSION_DENIED);
    expect(w.controls).toEqual([]);
  });

  it('refuses set_mode without a set-mode token', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE);
    expect(got.code).toBe(status.PERMISSION_DENIED);
    expect(w.controls).toEqual([]);
  });

  it('refuses a harness caller, an unauthenticated one, and another worker', async () => {
    const r = await relay({ MOCA_RELAY_EXEC_TOKEN: HARNESS });
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    expect((await leaseControl(r.exec, HARNESS, LeaseOp.LEASE_OP_STATUS)).code).toBe(
      status.PERMISSION_DENIED,
    );
    expect((await leaseControl(r.exec, 'not-a-token', LeaseOp.LEASE_OP_STATUS)).code).toBe(
      status.UNAUTHENTICATED,
    );
    expect(
      (
        await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS, {
          sandboxId: 'sbx_other',
        })
      ).code,
    ).toBe(status.PERMISSION_DENIED);
    expect(w.controls).toEqual([]);
  });

  it('refuses an unspecified op', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_UNSPECIFIED);
    expect(got.code).toBe(status.INVALID_ARGUMENT);
    expect(w.controls).toEqual([]);
  });

  it("maps the worker's error to FAILED_PRECONDITION with its message", async () => {
    const r = await relay();
    await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, () => ({
      error: 'lease_unsupported: the container tier has no leases',
    }));
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_RESET);
    expect(got).toMatchObject({
      code: status.FAILED_PRECONDITION,
      details: 'lease_unsupported: the container tier has no leases',
    });
    expect(leaseLines(r.lines)[0]).toMatchObject({
      op: 'reset',
      outcome: 'failed',
      reason: 'lease_unsupported: the container tier has no leases',
    });
  });

  it('the worker never answers: DEADLINE_EXCEEDED at the per-op timeout', async () => {
    const t = manualTimers();
    const r = await relay({}, { ...SHORT, timers: t.timers });
    const w = await worker(r.attach, 'sbx_default');
    const call = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, 1);
    expect([...t.armed.values()].map((a) => a.ms)).toEqual([SHORT.leaseTimeoutsMs.status]);
    t.fireAll();
    const got = await call;
    expect(got.code).toBe(status.DEADLINE_EXCEEDED);
    expect(w.controls).toHaveLength(1);
    expect(leaseLines(r.lines)[0]).toMatchObject({ op: 'status', outcome: 'timeout' });
  });

  it('the worker disconnects mid-call: UNAVAILABLE', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const call = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_RESET);
    await w.untilLength(w.controls, 1);
    w.close();
    const got = await call;
    expect(got.code).toBe(status.UNAVAILABLE);
    expect(leaseLines(r.lines)[0]).toMatchObject({ op: 'reset', outcome: 'error' });
  });

  it('a late answer, after the timeout, and a duplicate are dropped', async () => {
    const t = manualTimers();
    const r = await relay({}, { ...SHORT, timers: t.timers });
    const w = await worker(r.attach, 'sbx_default');
    const first = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, 1);
    t.fireAll();
    const timedOut = await first;
    expect(timedOut.code).toBe(status.DEADLINE_EXCEEDED);
    const late = w.controls[0]!.ctlId;
    w.answerControl(late, { status: ACTIVE });
    const next = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, 2);
    const id = w.controls[1]!.ctlId;
    w.answerControl(id, { status: ACTIVE });
    w.answerControl(id, { error: 'duplicate' });
    w.answerControl(late, { error: 'late again' });
    expect(await next).toMatchObject({ code: status.OK, res: { status: ACTIVE } });
    // The worker stays attached and serves the next call.
    const after = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, 3);
    w.answerControl(w.controls[2]!.ctlId, { status: ACTIVE });
    expect((await after).code).toBe(status.OK);
  });

  it(`at most ${LEASE_CONTROL_MAX_INFLIGHT} in flight per sandbox: the next is RESOURCE_EXHAUSTED`, async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const pending = Array.from({ length: LEASE_CONTROL_MAX_INFLIGHT }, () =>
      leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS),
    );
    await w.untilLength(w.controls, LEASE_CONTROL_MAX_INFLIGHT);
    const busy = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    expect(busy.code).toBe(status.RESOURCE_EXHAUSTED);
    expect(w.controls).toHaveLength(LEASE_CONTROL_MAX_INFLIGHT);
    expect(leaseLines(r.lines).at(-1)).toMatchObject({ op: 'status', outcome: 'busy' });
    // Another sandbox on the same worker has its own slots.
    const other = leaseControl(r.exec, tokenB(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, LEASE_CONTROL_MAX_INFLIGHT + 1);
    for (const c of w.controls) w.answerControl(c.ctlId, { status: ACTIVE });
    for (const p of [...pending, other]) expect((await p).code).toBe(status.OK);
    // Answered, the slots are free again.
    const again = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, LEASE_CONTROL_MAX_INFLIGHT + 2);
    w.answerControl(w.controls.at(-1)!.ctlId, { status: ACTIVE });
    expect((await again).code).toBe(status.OK);
  });

  it('saturated, a set_mode is busy whether or not its set-mode token verifies', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const pending = Array.from({ length: LEASE_CONTROL_MAX_INFLIGHT }, () =>
      leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS),
    );
    await w.untilLength(w.controls, LEASE_CONTROL_MAX_INFLIGHT);
    // The cap is checked before the set-mode token, so saturation tells a prober nothing about it.
    const bogus = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, {
      setModeToken: 'not-a-token',
    });
    const valid = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SET_MODE, {
      setModeToken: setModeToken(),
    });
    expect(bogus).toEqual(valid);
    expect(bogus.code).toBe(status.RESOURCE_EXHAUSTED);
    expect(leaseLines(r.lines).slice(-2)).toEqual([
      expect.objectContaining({ op: 'set_mode', outcome: 'busy' }),
      expect.objectContaining({ op: 'set_mode', outcome: 'busy' }),
    ]);
    expect(w.controls).toHaveLength(LEASE_CONTROL_MAX_INFLIGHT);
    for (const c of w.controls) w.answerControl(c.ctlId, { status: ACTIVE });
    for (const p of pending) expect((await p).code).toBe(status.OK);
  });

  it('a cancelled call frees its slot at once', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const calls = Array.from({ length: LEASE_CONTROL_MAX_INFLIGHT }, () =>
      leaseControlCall(r.exec, token(), LeaseOp.LEASE_OP_RESET),
    );
    await w.untilLength(w.controls, LEASE_CONTROL_MAX_INFLIGHT);
    calls[0]!.cancel();
    expect((await calls[0]!.done).code).toBe(status.CANCELLED);
    await r.until(() => leaseLines(r.lines).length > 0);
    expect(leaseLines(r.lines).at(-1)).toMatchObject({ op: 'reset', outcome: 'cancelled' });
    // The slot is free before the worker answers: a new call is sent, not refused.
    const fresh = leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    await w.untilLength(w.controls, LEASE_CONTROL_MAX_INFLIGHT + 1);
    // The cancelled call's answer is dropped; the others still reach their callers.
    for (const c of w.controls) w.answerControl(c.ctlId, { status: ACTIVE });
    expect((await fresh).code).toBe(status.OK);
    for (const c of calls.slice(1)) expect((await c.done).code).toBe(status.OK);
  });

  it('sandbox_deleted reaches the worker as LEASE_OP_SANDBOX_DELETED and is audited', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, () => ({
      status: LeaseStatus.fromPartial({ state: 'none' }),
    }));
    // A set-mode token sent with it is ignored: the op takes no mode and no epoch.
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_SANDBOX_DELETED, {
      setModeToken: setModeToken({ mode: 'lease+processes', modeEpoch: 7 }),
    });
    expect(got.code).toBe(status.OK);
    expect(got.res?.status?.state).toBe('none');
    expect(w.controls).toEqual([
      expect.objectContaining({
        workspaceKey: 'sbx-aaaa',
        op: LeaseOp.LEASE_OP_SANDBOX_DELETED,
        mode: SandboxMode.SANDBOX_MODE_UNSPECIFIED,
        modeEpoch: 0,
      }),
    ]);
    const [line] = leaseLines(r.lines);
    expect(line).toMatchObject({
      audit: 'sandbox_lease_control',
      sub: 'github:1',
      sbx: 'sbx-aaaa',
      wrk: 'sbx_default',
      op: 'sandbox_deleted',
      outcome: 'ok',
    });
    expect(line).not.toHaveProperty('mode');
  });

  it('no live worker: UNAVAILABLE', async () => {
    const r = await relay();
    const got = await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS);
    expect(got.code).toBe(status.UNAVAILABLE);
  });
});

describe("LeaseControl's cancel listener (review #4559538392)", () => {
  /**
   * Wraps the exec service's leaseControl handler as the relay registers it, to see each server
   * call: its 'cancelled' listeners when the handler is entered, and after the call settled.
   */
  function watchLeaseCalls() {
    const seen: Array<{ call: ServerUnaryCall<unknown, unknown>; before: number }> = [];
    const add = Server.prototype.addService;
    const spy = vi.spyOn(Server.prototype, 'addService').mockImplementation(function (
      this: Server,
      service,
      impl,
    ) {
      const lc = (impl as Record<string, unknown>).leaseControl as
        ((call: ServerUnaryCall<unknown, unknown>, cb: unknown) => void) | undefined;
      const wrapped = lc
        ? {
            ...impl,
            leaseControl: (call: ServerUnaryCall<unknown, unknown>, cb: unknown) => {
              seen.push({ call, before: call.listenerCount('cancelled') });
              lc(call, cb);
            },
          }
        : impl;
      return add.call(this, service, wrapped);
    });
    return { seen, restore: () => spy.mockRestore() };
  }

  it('is removed once the call settles, on an answer and on an error', async () => {
    const w = watchLeaseCalls();
    let r: Awaited<ReturnType<typeof relay>>;
    try {
      r = await relay();
    } finally {
      w.restore();
    }
    // An error: no worker is attached.
    expect((await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS)).code).toBe(
      status.UNAVAILABLE,
    );
    // An answer.
    await worker(r.attach, 'sbx_default', 'auto', undefined, undefined, answers);
    expect((await leaseControl(r.exec, token(), LeaseOp.LEASE_OP_STATUS)).code).toBe(status.OK);
    expect(w.seen).toHaveLength(2);
    for (const { call, before } of w.seen) {
      expect(call.listenerCount('cancelled')).toBe(before);
    }
  });
});

describe('LeaseControl per-op timeouts', () => {
  it('defaults to 15 s for status and LeaseGraceLimit + 60 s for the mutate ops', async () => {
    const timeouts: number[] = [];
    const fake = {
      routeLeaseControl: async (_s: string, _f: unknown, timeoutMs: number) => {
        timeouts.push(timeoutMs);
        return { ctlId: 1, status: ACTIVE, error: '' };
      },
    } as unknown as Relay;
    const env = { SH_SANDBOX_TOKEN_PUBLIC_KEYS: K.keyset, SH_SANDBOX_TOKEN_ISSUER: ISS };
    const caller = makeSandboxCaller(fake, {
      maxInflight: 2,
      leewayS: 30,
      drainGraceS: 60,
      reqIdKey: REQ_ID_KEY,
      audit: makeAudit(undefined, false),
      verifySetMode: makeSetModeTokenVerifier(env),
    });
    const claims = makeSandboxTokenVerifier(env)!(token()).claims!;
    const req = (op: LeaseOp) => ({
      sandboxId: 'sbx_default',
      op,
      setModeToken: op === LeaseOp.LEASE_OP_SET_MODE ? setModeToken() : '',
    });
    for (const op of [
      LeaseOp.LEASE_OP_STATUS,
      LeaseOp.LEASE_OP_RESET,
      LeaseOp.LEASE_OP_SET_MODE,
      LeaseOp.LEASE_OP_SANDBOX_DELETED,
    ])
      await caller.leaseControl(claims, req(op), Date.now());
    expect(timeouts).toEqual([15_000, 31 * 60_000, 31 * 60_000, 31 * 60_000]);
  });
});

describe('LeaseControl refused by the relay route', () => {
  it("the workload check's PERMISSION_DENIED is a refused line, not an error", async () => {
    const fake = {
      routeLeaseControl: async () => {
        throw Object.assign(new Error('lease control not permitted'), {
          code: status.PERMISSION_DENIED,
        });
      },
    } as unknown as Relay;
    const env = { SH_SANDBOX_TOKEN_PUBLIC_KEYS: K.keyset, SH_SANDBOX_TOKEN_ISSUER: ISS };
    const lines: string[] = [];
    const caller = makeSandboxCaller(fake, {
      maxInflight: 2,
      leewayS: 30,
      drainGraceS: 60,
      reqIdKey: REQ_ID_KEY,
      audit: makeAudit((l) => lines.push(l), false),
    });
    const claims = makeSandboxTokenVerifier(env)!(token()).claims!;
    await expect(
      caller.leaseControl(
        claims,
        { sandboxId: 'sbx_default', op: LeaseOp.LEASE_OP_STATUS, setModeToken: '' },
        Date.now(),
      ),
    ).rejects.toMatchObject({ code: status.PERMISSION_DENIED });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ op: 'status', outcome: 'refused' }),
    ]);
  });
});

describe('LeaseKeepalive (lease-mode §4)', () => {
  it("reaches the worker with the token's workspace, unaudited", async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const got = await leaseKeepalive(r.exec, token());
    expect(got.code).toBe(status.OK);
    await w.untilLength(w.keepalives, 1);
    expect(wsOf(w.keepalives)).toEqual(['sbx-aaaa']);
    expect(r.lines).toEqual([]);
  });

  it('with no worker connected: OK, and nothing breaks', async () => {
    const r = await relay();
    expect((await leaseKeepalive(r.exec, token())).code).toBe(status.OK);
    const w = await worker(r.attach, 'sbx_default');
    expect((await leaseKeepalive(r.exec, token())).code).toBe(status.OK);
    await w.untilLength(w.keepalives, 1);
    expect(wsOf(w.keepalives)).toEqual(['sbx-aaaa']);
  });

  it('ten keepalives in 100 ms reach the worker once; one after 1 s reaches it again', async () => {
    let clock = 1_000_000;
    const r = await relay({}, { now: () => clock });
    const w = await worker(r.attach, 'sbx_default');
    for (let i = 0; i < 10; i++) {
      // Every call is answered OK, the coalesced ones too.
      expect((await leaseKeepalive(r.exec, token())).code).toBe(status.OK);
      clock += 10;
    }
    // Per workspace: another workspace's keepalive inside the same window is its own.
    expect((await leaseKeepalive(r.exec, tokenB())).code).toBe(status.OK);
    // Frames on one stream keep their order: any coalesced keepalive would have come before this.
    await w.until(() => w.keepalives.some((k) => k.workspaceKey === 'sbx-bbbb'));
    expect(wsOf(w.keepalives)).toEqual(['sbx-aaaa', 'sbx-bbbb']);
    clock = 1_000_000 + 1_000;
    expect((await leaseKeepalive(r.exec, token())).code).toBe(status.OK);
    await w.untilLength(w.keepalives, 3);
    expect(wsOf(w.keepalives)).toEqual(['sbx-aaaa', 'sbx-bbbb', 'sbx-aaaa']);
    expect(r.lines).toEqual([]);
  });

  it('refuses a harness caller, an unauthenticated one, and another worker', async () => {
    const r = await relay({ MOCA_RELAY_EXEC_TOKEN: HARNESS });
    const w = await worker(r.attach, 'sbx_default');
    expect((await leaseKeepalive(r.exec, HARNESS)).code).toBe(status.PERMISSION_DENIED);
    expect((await leaseKeepalive(r.exec, undefined)).code).toBe(status.UNAUTHENTICATED);
    expect((await leaseKeepalive(r.exec, token(), 'sbx_other')).code).toBe(
      status.PERMISSION_DENIED,
    );
    // One let through comes after any refused one would have, on the same stream.
    expect((await leaseKeepalive(r.exec, token())).code).toBe(status.OK);
    await w.until(() => w.keepalives.length > 0);
    expect(wsOf(w.keepalives)).toEqual(['sbx-aaaa']);
  });
});

// Lease hints spec §3.3: LeaseHint and LeaseKeepalive reach the worker as the client sent them, so a
// field the relay does not know still arrives; the workspace comes only from the token; a hint goes
// only to a worker with the capability; both are capped at LEASE_HINT_MAX_BYTES; keepalives coalesce
// per (workspace, session).

/** Field 99, varint 1: a field no generated code here knows, as a newer client would send. */
const UNKNOWN_FIELD = [0x98, 0x06, 0x01];

const hintBytes = (over: Partial<LeaseHintRequest> = {}, extra: number[] = UNKNOWN_FIELD) =>
  Uint8Array.from([
    ...LeaseHintRequest.encode(
      LeaseHintRequest.fromPartial({
        sandboxId: 'sbx_default',
        sessionId: 'session-1',
        kind: HintKind.HINT_KIND_TURN_END,
        seq: 7,
        ...over,
      }),
    ).finish(),
    ...extra,
  ]);

const keepaliveBytes = (over: Partial<LeaseKeepaliveRequest> = {}, extra = UNKNOWN_FIELD) =>
  Uint8Array.from([
    ...LeaseKeepaliveRequest.encode(
      LeaseKeepaliveRequest.fromPartial({ sandboxId: 'sbx_default', ...over }),
    ).finish(),
    ...extra,
  ]);

/** A request whose conversation_id pads it to exactly `size` encoded bytes. */
function sized(size: number, encode: (over: { conversationId: string }) => Uint8Array): Uint8Array {
  // conversation_id (field 10) adds a 1-byte tag, its length as a varint, and its bytes: solve for
  // the length directly, as a search over every length is too slow for a loaded CI runner.
  const base = encode({ conversationId: '' }).length;
  const varintLen = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);
  for (let len = 1; len <= 3; len++) {
    const n = size - base - 1 - len;
    if (n < 0 || varintLen(n) !== len) continue;
    const b = encode({ conversationId: 'x'.repeat(n) });
    if (b.length === size) return b;
  }
  throw new Error(`no padding gives ${size} bytes`);
}

// A client that sends the bytes it is given, unchanged: what a newer client puts on the wire.
const raw = (b: Uint8Array) => Buffer.from(b);
const RAW_EXEC = {
  leaseHint: { ...SandboxExecService.leaseHint, requestSerialize: raw },
  leaseKeepalive: { ...SandboxExecService.leaseKeepalive, requestSerialize: raw },
} as unknown as ServiceDefinition;
const RawExecClient = makeGenericClientConstructor(RAW_EXEC, 'SandboxExec');

interface Answer {
  code: number;
  details: string;
}

function send(
  addr: string,
  method: 'leaseHint' | 'leaseKeepalive',
  bytes: Uint8Array,
  /** The bearer token; null sends none. */
  t: string | null = token(),
): Promise<Answer> {
  const client = new RawExecClient(addr, credentials.createInsecure()) as unknown as Record<
    string,
    (b: Uint8Array, md: Metadata, cb: (err: Answer | null) => void) => void
  > & { close: () => void };
  const md = new Metadata();
  if (t !== null) md.set('authorization', `Bearer ${t}`);
  return new Promise<Answer>((resolve) =>
    client[method](bytes, md, (err) =>
      resolve(err ? { code: err.code, details: err.details } : { code: status.OK, details: '' }),
    ),
  ).finally(() => client.close());
}

/** A worker with the hint capability, on the default sandbox. */
const hintWorker = (addr: string) =>
  worker(addr, 'sbx_default', 'auto', undefined, undefined, undefined, [LEASE_HINTS_CAPABILITY]);

describe('LeaseHint (lease hints §3.3)', () => {
  it("reaches a worker with the capability as the client sent it, with the token's workspace", async () => {
    const r = await relay();
    const w = await hintWorker(r.attach);
    const sent = hintBytes();
    expect(await send(r.exec, 'leaseHint', sent)).toEqual({ code: status.OK, details: '' });
    await w.untilLength(w.hints, 1);
    // The token's workspace, not anything the request could name; the bytes exactly as sent.
    expect(w.hints[0]!.workspaceKey).toBe('sbx-aaaa');
    expect(Array.from(w.hints[0]!.hint)).toEqual(Array.from(sent));
    expect(LeaseHintRequest.decode(w.hints[0]!.hint)).toMatchObject({
      sessionId: 'session-1',
      kind: HintKind.HINT_KIND_TURN_END,
      seq: 7,
    });
    // Not audited: a client sends several per turn.
    expect(r.lines).toEqual([]);
  });

  it('a worker without the capability gets no hint, and the caller is still answered OK', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    expect((await send(r.exec, 'leaseHint', hintBytes())).code).toBe(status.OK);
    // A keepalive sent after it arrives after it would have, on the same stream.
    expect((await send(r.exec, 'leaseKeepalive', keepaliveBytes())).code).toBe(status.OK);
    await w.untilLength(w.keepalives, 1);
    expect(w.hints).toEqual([]);
  });

  it('with no worker attached: OK', async () => {
    const r = await relay();
    expect((await send(r.exec, 'leaseHint', hintBytes())).code).toBe(status.OK);
  });

  it('refuses another worker, a harness caller and an unauthenticated one; the worker sees none', async () => {
    const r = await relay({ MOCA_RELAY_EXEC_TOKEN: HARNESS });
    const w = await hintWorker(r.attach);
    const other = await send(r.exec, 'leaseHint', hintBytes({ sandboxId: 'sbx_other' }));
    expect(other.code).toBe(status.PERMISSION_DENIED);
    expect(other.details).toMatch(/not this token's worker/);
    expect((await send(r.exec, 'leaseHint', hintBytes(), HARNESS)).code).toBe(
      status.PERMISSION_DENIED,
    );
    expect((await send(r.exec, 'leaseHint', hintBytes(), null)).code).toBe(status.UNAUTHENTICATED);
    // One let through comes after any refused one would have.
    expect((await send(r.exec, 'leaseHint', hintBytes({ seq: 8 }))).code).toBe(status.OK);
    await w.untilLength(w.hints, 1);
    expect(LeaseHintRequest.decode(w.hints[0]!.hint).seq).toBe(8);
  });

  it('refuses a hint with no session or kind, and a session id over the cap or with a NUL', async () => {
    const r = await relay();
    const w = await hintWorker(r.attach);
    const refused = async (method: 'leaseHint' | 'leaseKeepalive', b: Uint8Array) => {
      const a = await send(r.exec, method, b);
      expect(a.code).toBe(status.INVALID_ARGUMENT);
      return a.details;
    };
    expect(await refused('leaseHint', hintBytes({ sessionId: '' }))).toBe(
      'lease hint: session_id is required',
    );
    expect(await refused('leaseHint', hintBytes({ kind: HintKind.HINT_KIND_UNSPECIFIED }))).toBe(
      'lease hint: kind is required',
    );
    const long = 'x'.repeat(LEASE_SESSION_ID_MAX_BYTES + 1);
    expect(await refused('leaseHint', hintBytes({ sessionId: long }))).toMatch(/session_id over/);
    expect(await refused('leaseKeepalive', keepaliveBytes({ sessionId: long }))).toMatch(
      /^lease keepalive: session_id over/,
    );
    expect(await refused('leaseHint', hintBytes({ sessionId: 'a\u0000b' }))).toMatch(/NUL/);
    // A kind this relay does not know is a newer client's: it goes through, at the cap's length.
    const unknownKind = hintBytes({
      kind: 99 as HintKind,
      sessionId: 'y'.repeat(LEASE_SESSION_ID_MAX_BYTES),
    });
    expect((await send(r.exec, 'leaseHint', unknownKind)).code).toBe(status.OK);
    await w.untilLength(w.hints, 1);
    expect(LeaseHintRequest.decode(w.hints[0]!.hint).kind).toBe(99);
  });

  it(`forwards ${LEASE_HINT_MAX_BYTES} bytes and refuses one more, for hints and keepalives`, async () => {
    const r = await relay();
    const w = await hintWorker(r.attach);
    const hintAt = (n: number) => sized(n, (o) => hintBytes(o, []));
    const keepaliveAt = (n: number) =>
      sized(n, (o) =>
        Uint8Array.from([
          ...LeaseKeepaliveRequest.encode(
            LeaseKeepaliveRequest.fromPartial({ sandboxId: 'sbx_default', sessionId: 'big' }),
          ).finish(),
          // A conversation_id is no keepalive field: carried as an unknown one, as a newer client's.
          ...LeaseHintRequest.encode(LeaseHintRequest.fromPartial(o)).finish(),
        ]),
      );
    // Authentication comes first: an unauthenticated caller learns nothing about the cap.
    expect((await send(r.exec, 'leaseHint', hintAt(LEASE_HINT_MAX_BYTES + 1), null)).code).toBe(
      status.UNAUTHENTICATED,
    );
    const overHint = await send(r.exec, 'leaseHint', hintAt(LEASE_HINT_MAX_BYTES + 1));
    expect(overHint.code).toBe(status.INVALID_ARGUMENT);
    expect(overHint.details).toBe(
      `lease hint too large: ${LEASE_HINT_MAX_BYTES + 1} bytes (at most ${LEASE_HINT_MAX_BYTES})`,
    );
    const overKeepalive = await send(
      r.exec,
      'leaseKeepalive',
      keepaliveAt(LEASE_HINT_MAX_BYTES + 1),
    );
    expect(overKeepalive.code).toBe(status.INVALID_ARGUMENT);
    expect(overKeepalive.details).toMatch(/^lease keepalive too large/);
    const atHint = hintAt(LEASE_HINT_MAX_BYTES);
    expect((await send(r.exec, 'leaseHint', atHint)).code).toBe(status.OK);
    const atKeepalive = keepaliveAt(LEASE_HINT_MAX_BYTES);
    expect((await send(r.exec, 'leaseKeepalive', atKeepalive)).code).toBe(status.OK);
    // Only the two at the cap reached the worker, in order after any refused one would have.
    await w.untilLength(w.keepalives, 1);
    expect(w.hints.map((h) => h.hint.length)).toEqual([LEASE_HINT_MAX_BYTES]);
    expect(Array.from(w.keepalives[0]!.keepalive)).toEqual(Array.from(atKeepalive));
  });
});

describe('LeaseKeepalive carries the request (lease hints §3.3)', () => {
  it('reaches the worker unchanged, its session fields and an unknown field included', async () => {
    const r = await relay();
    const w = await worker(r.attach, 'sbx_default');
    const sent = keepaliveBytes({ sessionId: 's1', agent: 'claude-code', sessionKind: 'attended' });
    expect((await send(r.exec, 'leaseKeepalive', sent)).code).toBe(status.OK);
    await w.untilLength(w.keepalives, 1);
    expect(w.keepalives[0]!.workspaceKey).toBe('sbx-aaaa');
    expect(Array.from(w.keepalives[0]!.keepalive)).toEqual(Array.from(sent));
  });

  it("coalesces per session: two sessions' keepalives in one window both arrive, a repeat does not", async () => {
    let clock = 1_000_000;
    const r = await relay({}, { now: () => clock });
    const w = await worker(r.attach, 'sbx_default');
    // Each keepalive's agent names it, so a coalesced one would show if it got through.
    const ka = (sessionId: string, agent: string) =>
      send(r.exec, 'leaseKeepalive', keepaliveBytes({ sessionId, agent }));
    expect((await ka('s1', 'first')).code).toBe(status.OK);
    clock += 10;
    expect((await ka('s2', 'other-session')).code).toBe(status.OK);
    clock += 10;
    expect((await ka('s1', 'coalesced')).code).toBe(status.OK); // inside s1's window
    clock = 1_000_000 + 1_000;
    expect((await ka('s1', 'next-window')).code).toBe(status.OK);
    expect((await ka('s3', 'sentinel')).code).toBe(status.OK); // after any coalesced one would be
    await w.untilLength(w.keepalives, 4);
    const agents = w.keepalives.map((k) => LeaseKeepaliveRequest.decode(k.keepalive).agent);
    expect(agents).toEqual(['first', 'other-session', 'next-window', 'sentinel']);
  });
});

describe('hint-only tokens (lease hints §7)', () => {
  const SCOPE = 'token scope does not include exec';

  it('reach routeHint with their scope, so the relay counts them apart from exec tokens', () => {
    const scopes: string[] = [];
    const fake = {
      routeHint: (_s: string, _w: string, _r: Uint8Array, scope: string) => void scopes.push(scope),
    } as unknown as Relay;
    const caller = makeSandboxCaller(fake, {
      maxInflight: 2,
      leewayS: 30,
      drainGraceS: 60,
      reqIdKey: REQ_ID_KEY,
      audit: makeAudit(undefined, false),
    });
    const verify = makeSandboxTokenVerifier({
      SH_SANDBOX_TOKEN_PUBLIC_KEYS: K.keyset,
      SH_SANDBOX_TOKEN_ISSUER: ISS,
    })!;
    const req = LeaseHintRequest.fromPartial({
      sandboxId: 'sbx_default',
      sessionId: 'session-1',
      kind: HintKind.HINT_KIND_TURN_END,
    });
    for (const t of [token(), token({ scope: 'lease-hint' })]) {
      caller.leaseHint(verify(t).claims!, req, hintBytes());
    }
    expect(scopes).toEqual(['exec', 'lease-hint']);
  });

  it('reach LeaseHint, and every other route answers PERMISSION_DENIED, audited where it audits', async () => {
    const r = await relay();
    const w = await hintWorker(r.attach);
    const t = token({ scope: 'lease-hint' });
    expect(await send(r.exec, 'leaseHint', hintBytes(), t)).toEqual({
      code: status.OK,
      details: '',
    });
    await w.untilLength(w.hints, 1);

    const refused = [
      await exec(r.exec, { token: t }).done,
      await abort(r.exec, t, 1),
      await leaseControl(r.exec, t, LeaseOp.LEASE_OP_STATUS),
      await leaseKeepalive(r.exec, t),
      await release(r.exec, t),
    ];
    for (const got of refused) {
      expect(got).toMatchObject({ code: status.PERMISSION_DENIED, details: SCOPE });
    }
    expect([w.execs, w.aborts, w.controls, w.keepalives, w.releases]).toEqual([[], [], [], [], []]);
    // Each audited route logs one refusal; the Exec line has no `wid`: nothing was routed.
    const lines = reasons(r.lines);
    const execLine = JSON.parse(r.lines[0]!);
    expect(execLine).toMatchObject({ sub: 'github:1', req_id: expect.any(Number) });
    expect(execLine).not.toHaveProperty('wid');
    expect(lines.map((l) => [l.audit, l.outcome, l.reason, l.sbx])).toEqual([
      ['sandbox_exec', 'refused', SCOPE, 'sbx-aaaa'],
      ['sandbox_abort', 'refused', SCOPE, 'sbx-aaaa'],
      ['sandbox_lease_control', 'refused', SCOPE, 'sbx-aaaa'],
      ['sandbox_workspace_release', 'refused', SCOPE, 'sbx-aaaa'],
    ]);
  });
});
