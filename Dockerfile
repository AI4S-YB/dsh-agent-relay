FROM node:22-alpine AS base
WORKDIR /app

FROM base AS toolchain
ARG APK_MIRROR=https://dl-cdn.alpinelinux.org
RUN sed -i "s|https://dl-cdn.alpinelinux.org|$APK_MIRROR|g" /etc/apk/repositories \
    && apk add --no-cache g++ make python3
ARG npm_config_registry=https://registry.npmjs.org
RUN npm install --global pnpm@12.4.2
ENV npm_config_build_from_source=true \
    npm_config_nodedir=/usr/local

FROM toolchain AS build
COPY . .
RUN pnpm --filter agent-relay --filter @local/agent-relay-web... --filter @local/agent-relay-server... install --frozen-lockfile
RUN pnpm --filter @local/agent-relay-web... --filter @local/agent-relay-server... build

FROM toolchain AS production-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
RUN pnpm --filter @local/agent-relay-server... install --prod --frozen-lockfile

FROM base
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8090 \
    SQLITE_PATH=/data/relay.sqlite \
    STORAGE_ROOT=/data/files \
    WEB_DIST_DIR=/app/packages/web/dist
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=production-deps /app/packages/shared ./packages/shared
COPY --from=production-deps /app/packages/server ./packages/server
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/web/dist ./packages/web/dist
RUN mkdir /data && chown node:node /data
USER node
RUN cd packages/server && node --input-type=module -e "import assert from 'node:assert/strict'; import Database from 'better-sqlite3'; const db = new Database(':memory:'); assert.equal(db.prepare('SELECT 1').pluck().get(), 1); db.close()"
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=3s CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "packages/server/dist/main.js"]
