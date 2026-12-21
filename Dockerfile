ARG BUN_IMAGE=docker.io/oven/bun:1.5-alpine

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM ${BUN_IMAGE}
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Imperium API" \
      org.opencontainers.image.description="The backend for Imperium, the open-source game server panel" \
      org.opencontainers.image.source="https://github.com/imperiumhq/api" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
RUN apk add --no-cache setpriv tini \
 && addgroup -S -g 10001 imperium && adduser -S -D -H -u 10001 -G imperium imperium \
 && mkdir -p /data /run/imperium /app && chown 10001:10001 /data \
 && chown 0:10001 /run/imperium /app && chmod 0750 /run/imperium /app
WORKDIR /app
ENV NODE_ENV=production PORT=3080 DATA_DIR=/data HOME=/tmp BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
COPY --from=deps /app/node_modules ./node_modules
COPY package.json bun.lock tsconfig.json ./
COPY contract ./contract
COPY db ./db
COPY ee ./ee
COPY scripts/imperium.ts scripts/seed.ts scripts/healthcheck.ts ./scripts/
COPY src ./src
COPY src/plugins/runner /runner/runner
COPY src/plugins/sdk/server /runner/sdk/server
USER 10001:10001
VOLUME /data
EXPOSE 3080
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 CMD ["bun", "scripts/healthcheck.ts"]
CMD ["bun", "src/index.ts"]
