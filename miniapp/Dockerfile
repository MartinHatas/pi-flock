# TG-7: the flock Mini App relay, serving the web app too. Build context: this directory (miniapp/).
#   docker build -t flock-relay miniapp/                      # or: docker buildx build --platform linux/arm64 …
# Multi-arch: node:alpine is multi-arch and esbuild picks its own platform binary; nothing native ships.
# Runs as the image's non-root `node` user, needs no writable path (read-only root FS works), listens on :8080 (HTTP).

FROM node:22-alpine AS build
# Keep in step with package-lock.json (test/miniapp-web.test.ts checks it).
ARG ESBUILD_VERSION=0.28.2
WORKDIR /build
RUN npm install --no-save --no-package-lock --no-audit --no-fund esbuild@${ESBUILD_VERSION}
COPY shared ./shared
COPY relay ./relay
COPY web ./web
COPY build.mjs ./
RUN node build.mjs

FROM node:22-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build --chown=root:root /build/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/relay.mjs"]
