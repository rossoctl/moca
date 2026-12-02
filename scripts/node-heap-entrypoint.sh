#!/bin/sh
# Size V8's old-space ceiling to ~75% of the container's cgroup memory limit when
# CONTAINER_MEMORY_LIMIT_MI is exposed (via Kubernetes Downward API resourceFieldRef)
# and the operator has not already pinned --max-old-space-size in NODE_OPTIONS.
# Leaves ~25% headroom for V8 off-heap, native buffers, and spawned helpers (e.g. kubectl).
set -eu

case "${CONTAINER_MEMORY_LIMIT_MI:-}" in
  ''|*[!0-9]*)
    ;;
  *)
    if [ "$CONTAINER_MEMORY_LIMIT_MI" -gt 0 ]; then
      case " ${NODE_OPTIONS:-} " in
        *" --max-old-space-size="*|*" --max-old-space-size "*)
          ;;
        *)
          heap_mb=$((CONTAINER_MEMORY_LIMIT_MI * 3 / 4))
          if [ "$heap_mb" -lt 64 ]; then
            heap_mb=64
          fi
          export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=${heap_mb}"
          ;;
      esac
    fi
    ;;
esac

exec "$@"
