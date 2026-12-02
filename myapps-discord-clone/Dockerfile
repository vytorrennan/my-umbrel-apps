FROM node:24-bookworm-slim AS workspace

RUN npm install --global pnpm@12.18.0
WORKDIR /app
COPY --from=upstream package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --from=upstream apps/server/package.json apps/server/
COPY --from=upstream apps/web/package.json apps/web/
COPY --from=upstream packages/shared/package.json packages/shared/

FROM workspace AS build
RUN pnpm install --frozen-lockfile
COPY --from=upstream apps/server/tsconfig.json apps/server/
COPY --from=upstream apps/server/src apps/server/src
COPY --from=upstream apps/web/index.html apps/web/tsconfig.json apps/web/vite.config.ts apps/web/
COPY --from=upstream apps/web/src apps/web/src
COPY --from=upstream packages/shared/tsconfig.json packages/shared/
COPY --from=upstream packages/shared/src packages/shared/src
RUN pnpm run build

FROM workspace AS dependencies
RUN pnpm --filter @discord/server... install --prod --frozen-lockfile \
    && node --input-type=module -e '\
      import { readFileSync, writeFileSync } from "node:fs"; \
      const path = "packages/shared/package.json"; \
      const manifest = JSON.parse(readFileSync(path, "utf8")); \
      manifest.exports["."].default = "./dist/index.js"; \
      writeFileSync(path, JSON.stringify(manifest));'

FROM node:24-bookworm-slim
WORKDIR /app/apps/server
ENV NODE_ENV=production \
    PORT=3001 \
    DB_PATH=/data/discord.db \
    UPLOADS_DIR=/data/uploads

COPY --from=dependencies --chmod=u=rwX,go=rX /app /app
COPY --from=build --chmod=u=rwX,go=rX /app/packages/shared/dist /app/packages/shared/dist
COPY --from=build --chmod=u=rwX,go=rX /app/apps/server/dist ./dist
COPY --from=build --chmod=u=rwX,go=rX /app/apps/web/dist /app/apps/web/dist
COPY --chmod=0644 server.mjs ./
RUN install -d -o node -g node -m 0700 /data

USER node
EXPOSE 3001
CMD ["node", "server.mjs"]
