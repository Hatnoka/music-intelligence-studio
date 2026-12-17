# Hardened Non-Root Audio Verification Worker Image
# Recommended runtime limits (docker compose / Kubernetes):
#   cpus: '1.0'
#   mem_limit: 512m
#   read_only: true
#   tmpfs: /tmp:rw,noexec,nosuid,size=256m
#   security_opt: [no-new-privileges:true]

FROM node:22-alpine AS runtime

RUN apk add --no-cache ffmpeg \
  && addgroup -S misworker -g 1001 \
  && adduser -S misworker -u 1001 -G misworker

WORKDIR /app

# Copy compiled API/worker dist and production node_modules (populated by CI build stage)
COPY --chown=misworker:misworker apps/api/dist ./dist
COPY --chown=misworker:misworker node_modules ./node_modules

ENV NODE_ENV=production \
    MEDIA_WORKER_MODE=external \
    MEDIA_FFPROBE_TIMEOUT_MS=15000 \
    MEDIA_WORKER_LEASE_SECONDS=60 \
    TMPDIR=/tmp

USER misworker

CMD ["node", "dist/workers/media-worker.main.js"]
