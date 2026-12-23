# syntax=docker/dockerfile:1.7
# One image runs the API (default), the worker (`node dist/worker.js`) and migrations.

FROM node:22-alpine AS build
WORKDIR /app
# Skip the MongoDB test binary download that mongodb-memory-server does on install.
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=4000
WORKDIR /app
# Patched OS packages (base images lag security fixes); tini forwards SIGTERM and reaps
# zombies. The package managers aren't needed at runtime;
# removing them takes their bundled dependencies out of the runtime (and of scanner reports).
RUN apk upgrade --no-cache && apk add --no-cache tini \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/corepack
# Application files stay owned by root: the `node` user can read but not modify them.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json migrate-mongo-config.js ./
COPY migrations ./migrations
COPY legal ./legal
COPY assets ./assets
# Published content for `node dist/cli/import-content.js` (run as a one-off job after migrations).
COPY content/exercises.json content/foods.json content/recipes.json content/achievements.json ./content/
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
