FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS node-tools
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils libstdc++6 libatomic1 \
  && rm -rf /var/lib/apt/lists/*
COPY deploy/install-build-node.sh /tmp/install-build-node.sh
RUN sh /tmp/install-build-node.sh
ENV npm_config_audit=false npm_config_fund=false

FROM node-tools AS web-build

WORKDIR /app
ENV VITE_DEFAULT_API_URL=__VITE_DEFAULT_API_URL_PLACEHOLDER__

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
# Vite preserves source permissions for files copied from public/.
RUN npm run build:web && chmod -R u=rwX,go=rX /app/dist


FROM node-tools AS server-deps-base

# Native SQLite dependencies can compile locally if prebuilt downloads fail.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
ENV npm_config_nodedir=/usr/local


FROM server-deps-base AS server-build

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci

COPY server ./
RUN npm run build && chmod -R u=rwX,go=rX /app/server/dist


FROM server-deps-base AS server-prod-deps

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
COPY deploy/prune-runtime-deps.mjs /tmp/prune-runtime-deps.mjs
RUN npm ci --omit=dev \
  && node /tmp/prune-runtime-deps.mjs /app/server/node_modules \
  && chmod -R u=rwX,go=rX /app/server/node_modules \
  && npm cache clean --force


FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime-base
WORKDIR /app
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 DATA_DIR=/app/data WEB_DIST_DIR=/app/dist MALLOC_ARENA_MAX=2
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates util-linux libstdc++6 libatomic1 tzdata \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/sh --create-home node

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS media-runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils gcc make libc6-dev pkg-config libdav1d-dev \
  && rm -rf /var/lib/apt/lists/*
COPY --chmod=0644 deploy/build-poster-runtime.sh /tmp/build-poster-runtime.sh
RUN sh /tmp/build-poster-runtime.sh


FROM runtime-base AS production

# Copy only the Node runtime; npm, Yarn and compiler headers stay in build stages.
COPY --from=web-build /usr/local/bin/node /usr/local/bin/node
COPY --from=web-build /usr/local/LICENSE /usr/local/share/licenses/node/LICENSE

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATA_DIR=/app/data
ENV WEB_DIST_DIR=/app/dist
ENV MALLOC_ARENA_MAX=2

COPY --from=media-runtime /opt/ffmpeg /opt/ffmpeg
COPY deploy/ffmpeg-runtime.sh /usr/local/bin/ffmpeg
RUN chmod 755 /usr/local/bin/ffmpeg && ln -s ffmpeg /usr/local/bin/ffprobe
COPY --from=server-prod-deps /app/server/node_modules /app/server/node_modules
COPY --from=server-build /app/server/dist /app/server/dist
COPY --from=server-build --chmod=0644 /app/server/package.json /app/server/package.json
COPY --from=web-build /app/dist /app/dist
COPY --chmod=0644 LICENSE NOTICE /app/
LABEL org.opencontainers.image.title="Pictelier" org.opencontainers.image.source="https://github.com/EttijBaqaee/pictelier" org.opencontainers.image.version="0.3.66.30" org.opencontainers.image.licenses="AGPL-3.0-only"

COPY --chmod=0755 deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Test the shipped entrypoint and its privilege drop, not a root-only import.
RUN --network=none --mount=type=bind,source=deploy/check-runtime.mjs,target=/tmp/check-runtime.mjs \
  mkdir -p /app/data && chown node:node /app/data \
  && /usr/local/bin/docker-entrypoint.sh node --input-type=module < /tmp/check-runtime.mjs

VOLUME ["/app/data"]
EXPOSE 8787

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "/app/server/dist/index.js"]
