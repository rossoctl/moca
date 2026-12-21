/**
 * The sandbox label limits, shared by the sandbox handlers (labels on a sandbox) and the
 * credential scope model (label selectors on an egress credential), so the two can never disagree
 * about what a valid key or value is.
 */

/** A label key; openapi.yaml's `propertyNames` states the same pattern (openapi-contract.test.ts). */
export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const MAX_LABELS = 16;
export const MAX_LABEL_BYTES = 256;
