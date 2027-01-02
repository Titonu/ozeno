# Ozeno 2-Container Self-Hosting Image (AGPLv3)
# Serves both @ozeno/server (/api/*) and compiled @ozeno/web SPA from a single Node 24 container.

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS manifests
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.0.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/kernel/package.json packages/kernel/package.json
COPY packages/zenui/package.json packages/zenui/package.json
COPY modules/accounting/package.json modules/accounting/package.json
COPY modules/crm/package.json modules/crm/package.json
COPY modules/inventory/package.json modules/inventory/package.json
COPY modules/purchase/package.json modules/purchase/package.json
COPY modules/pulse/package.json modules/pulse/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json

FROM manifests AS builder
RUN pnpm install --frozen-lockfile

COPY packages packages
COPY modules modules
COPY apps apps

RUN pnpm --filter @ozeno/web run build

# Only what the server needs, so that the tools that build the web app are not in the image.
FROM manifests AS server
RUN pnpm install --frozen-lockfile --filter "@ozeno/server..."

COPY packages packages
COPY modules modules
COPY apps/server apps/server

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runner
WORKDIR /app

# Alpine's own fixes since the base image was built. The server starts with node, so npm, corepack and yarn go.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

ENV NODE_ENV=production
ENV PORT=4000
ENV STATIC_DIR=/app/apps/web/dist

COPY --from=server --chown=node:node /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=server --chown=node:node /app/node_modules ./node_modules
COPY --from=server --chown=node:node /app/packages ./packages
COPY --from=server --chown=node:node /app/modules ./modules
COPY --from=server --chown=node:node /app/apps/server ./apps/server
COPY --from=builder --chown=node:node /app/apps/web/dist ./apps/web/dist

USER node
EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["./apps/server/node_modules/.bin/tsx", "apps/server/src/main.ts"]
