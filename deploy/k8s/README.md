# Moca Harness on Kubernetes (Kind and OpenShift)

> **Preview, and the first target for Stable.** Moca Harness on Kubernetes is implemented but not yet
> declared Stable; interfaces and limits may change.

**How to install, run, scale, secure, troubleshoot and tear down Moca Harness on Kubernetes** (Kind,
OpenShift, the single-namespace target, microVM hosts outside the cluster, test users, async fan-out)
is on the documentation site: [Kubernetes and OpenShift](../../docs/operate/harness/kubernetes.md).
Comments in `setup.sh` and the manifests link to its sections by anchor.

## CI

`.github/workflows/k8s-e2e.yml` runs the Kind end-to-end path. It is not a required check until it
has passed ten consecutive runs on `main`.
