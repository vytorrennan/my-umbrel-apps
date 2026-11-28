FROM node:22-bookworm-slim AS build

RUN apt-get update \
    && apt-get install --yes --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=upstream package.json package-lock.json ./
RUN npm ci

COPY --from=upstream . .
RUN npm run build \
    && npm run build:server \
    && npm prune --omit=dev

# The source archive can inherit a restrictive umask when unpacked.
RUN chmod a+r package.json LICENSE && chmod -R a+rX dist

FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data

COPY --from=build /app/package.json /app/LICENSE ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
RUN install -d -o node -g node /data

USER node
EXPOSE 8787
CMD ["node", "dist-server/index.mjs"]
