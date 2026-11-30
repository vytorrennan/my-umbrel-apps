FROM node:22-alpine

ARG APP_VERSION=dev
ENV NODE_ENV=production \
    APP_VERSION=${APP_VERSION} \
    PORT=8080 \
    CONFIG_FILE=/config/config.env

WORKDIR /app
COPY server.js ./
COPY public ./public
RUN chmod -R a+rX,go-w /app

# uid 1000 matches the Umbrel host user that owns the config file
USER node
EXPOSE 8080
CMD ["node", "server.js"]
