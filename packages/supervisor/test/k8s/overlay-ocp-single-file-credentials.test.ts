import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import { K8S_DIR, NO_KUBECTL, container, find, podSpec, type K8sObject } from './render.js';

/**
 * The ocp-single file credential store component (SH_CREDENTIAL_STORE=file), rendered the way
 * setup.sh's generated overlay lists it: the overlay plus the component, under a namespace
 * transformer. Whether setup.sh lists it is the bash tests' job.
 */
const DIR = resolve(K8S_DIR, '.generated/test-ocp-single-file-credentials');
const NS = 'moca-single';

describe.skipIf(NO_KUBECTL)('overlays/ocp-single/file-credentials', () => {
  let objs: K8sObject[] = [];
  beforeAll(() => {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(
      resolve(DIR, 'kustomization.yaml'),
      'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - ../../overlays/ocp-single\ncomponents:\n  - ../../overlays/ocp-single/file-credentials\nnamespace: moca-single\n',
    );
    const out = execFileSync('kubectl', ['kustomize', DIR], { encoding: 'utf8' });
    objs = parseAllDocuments(out)
      .map((d) => d.toJS() as K8sObject | null)
      .filter((o): o is K8sObject => o !== null);
  });
  afterAll(() => rmSync(DIR, { recursive: true, force: true }));
  const controlPlane = () => find(objs, 'Deployment', 'moca-control-plane', NS);
  const env = () =>
    Object.fromEntries(
      (container(controlPlane(), 'control-plane').env ?? []).map(
        (e: { name: string; value?: string }) => [e.name, e.value],
      ),
    );

  it('switches the control plane to the file store on the PVC', () => {
    expect(env().SH_CREDENTIAL_STORE).toBe('file');
    expect(env().SH_CREDENTIAL_DIR).toBe('/var/lib/moca/credentials');
    expect(container(controlPlane(), 'control-plane').volumeMounts).toContainEqual({
      name: 'credential-store',
      mountPath: '/var/lib/moca/credentials',
    });
    expect(podSpec(controlPlane()).volumes).toContainEqual({
      name: 'credential-store',
      persistentVolumeClaim: { claimName: 'moca-credentials' },
    });
  });

  it('adds a 1 GiB RWO claim in the namespace', () => {
    const pvc = find(objs, 'PersistentVolumeClaim', 'moca-credentials', NS);
    expect(pvc.spec).toEqual({
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: '1Gi' } },
    });
  });

  it('rolls the control plane with Recreate: an RWO volume cannot attach to a surge pod', () => {
    expect(controlPlane().spec.strategy).toEqual({ type: 'Recreate' });
  });

  it('keeps the projected credentials volume and every other env entry of ocp-single', () => {
    const base = execFileSync('kubectl', ['kustomize', resolve(K8S_DIR, 'overlays/ocp-single')], {
      encoding: 'utf8',
    });
    const before = parseAllDocuments(base)
      .map((d) => d.toJS() as K8sObject | null)
      .filter((o): o is K8sObject => o !== null);
    const was = find(before, 'Deployment', 'moca-control-plane', NS);
    const names = (o: K8sObject) =>
      (container(o, 'control-plane').env ?? []).map((e: { name: string }) => e.name);
    // A strategic merge moves the entries it patches, so the order is not the overlay's.
    expect(names(controlPlane()).sort()).toEqual([...names(was), 'SH_CREDENTIAL_DIR'].sort());
    const credentials = (o: K8sObject) =>
      podSpec(o).volumes.find((v: { name: string }) => v.name === 'credentials');
    expect(credentials(controlPlane())).toEqual(credentials(was));
  });
});
