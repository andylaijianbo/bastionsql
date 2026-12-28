# Stage 1: Build embedded React 19 Workbench UI (zero sourcemaps)
# Base images are pinned by digest for reproducible builds; Dependabot
# (docker ecosystem, /deploy) proposes digest updates.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS ui-builder
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run typecheck && npm run build
RUN if find dist -name '*.map' | grep -q .; then echo "sourcemap leaked into dist"; exit 1; fi

# Stage 2: Build static zero-CGO Go binary embedding web/dist, migrations, config & ADR
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS go-builder
ARG TARGETARCH=amd64
ARG VERSION=dev
ARG COMMIT=none
ARG BUILD_DATE=unknown
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY config/ ./config/
COPY docs/adr/ ./docs/adr/
COPY internal/ ./internal/
COPY web/embed.go ./web/embed.go
COPY --from=ui-builder /src/web/dist ./web/dist
RUN mkdir -p /out/data && chown 65532:65532 /out/data
RUN CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} go build -trimpath \
  -ldflags="-s -w -X main.version=${VERSION} -X main.commit=${COMMIT} -X main.date=${BUILD_DATE}" \
  -o /out/bastionsql ./cmd/bastionsql

# Stage 3: Minimal Distroless static runtime (~45MB total image)
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=go-builder /out/bastionsql /bastionsql
COPY --from=go-builder --chown=65532:65532 /out/data /data
WORKDIR /data
EXPOSE 4174
USER nonroot:nonroot
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 CMD ["/bastionsql", "healthcheck", "--url", "http://127.0.0.1:4174/readyz"]
ENTRYPOINT ["/bastionsql"]
CMD ["server", "--listen", "0.0.0.0:4174", "--store", "sqlite", "--store-dsn", "/data/bastionsql-meta.db"]
