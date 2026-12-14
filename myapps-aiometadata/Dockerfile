FROM golang:1.24-alpine AS gate-builder
WORKDIR /src
COPY lite/aio-gate/go.mod lite/aio-gate/main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/aio-gate .

FROM redis:8-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2 AS redis-bin

FROM ghcr.io/cedya77/aiometadata:4.2.3@sha256:3e4f0b479de6c58b4ceac513df0b29e0adcd3e26afdc729f2b1f709072becf74

RUN apk add --no-cache zstd-libs openssl

COPY --from=redis-bin /usr/local/bin/redis-server /usr/local/bin/redis-server
COPY --from=redis-bin /usr/local/bin/redis-cli /usr/local/bin/redis-cli
COPY --from=gate-builder /out/aio-gate /usr/local/bin/aio-gate
COPY lite/preload.js /app/lite/preload.js

RUN chmod +x /usr/local/bin/aio-gate /usr/local/bin/redis-server /usr/local/bin/redis-cli \
    && /usr/local/bin/redis-server --version \
    && /usr/local/bin/redis-cli --version

ENTRYPOINT ["/usr/local/bin/aio-gate"]
CMD []
