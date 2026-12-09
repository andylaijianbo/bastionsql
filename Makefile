BINARY ?= bastionsql
VERSION ?= 1.1.0
COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || echo none)
BUILD_DATE := $(shell date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo unknown)
LDFLAGS := -s -w -X main.version=$(VERSION) -X main.commit=$(COMMIT) -X main.date=$(BUILD_DATE)

.PHONY: all web build vet fmt fmt-check test test-race bench demo e2e acceptance load docker clean

all: web build

web:
	npm --prefix web ci
	npm --prefix web run typecheck
	npm --prefix web test
	npm --prefix web run build

build: web
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o $(BINARY) ./cmd/bastionsql

vet:
	CGO_ENABLED=0 go vet ./...

fmt:
	gofmt -w cmd internal

fmt-check:
	@unformatted=$$(gofmt -l cmd internal); \
	if [ -n "$$unformatted" ]; then echo "Unformatted Go files:"; echo "$$unformatted"; exit 1; fi

test:
	CGO_ENABLED=0 go test -p 2 -count=1 ./...

test-race:
	CGO_ENABLED=1 go test -race -count=1 ./...

bench:
	CGO_ENABLED=0 go test -run '^$$' -bench . -benchmem -benchtime=500ms ./internal/app ./internal/engine/guardrails ./internal/kernel/... ./internal/store/crypto

demo: build
	./$(BINARY) demo --host 127.0.0.1 --port 4174

e2e: build
	@command -v node >/dev/null 2>&1 || { echo "Node.js 22 is required for browser E2E"; exit 1; }
	npm --prefix tests/e2e-go ci
	cd tests/e2e-go && npx playwright install chromium
	@set -e; \
	./$(BINARY) demo --host 127.0.0.1 --port 4188 >/tmp/bastionsql-e2e.log 2>&1 & pid=$$!; \
	trap 'kill $$pid >/dev/null 2>&1 || true' EXIT; \
	for i in $$(seq 1 60); do \
		./$(BINARY) healthcheck --url http://127.0.0.1:4188/readyz --timeout 1s >/dev/null 2>&1 && break; \
		sleep 1; \
	done; \
	BASTION_BASE_URL=http://127.0.0.1:4188 node tests/e2e-go/workbench.spec.mjs

acceptance:
	./scripts/acceptance/clean-deploy.sh

BASE_URL ?= http://127.0.0.1:4174
CONSUMER_TOKEN ?= bsql_c_demo_ai_assistant_01
API_PATH ?= /svc/commerce/orders
LOAD_DURATION ?= 5m
VUS ?= 20

load:
	@command -v k6 >/dev/null 2>&1 || { echo "k6 is required: https://k6.io/docs/get-started/installation/"; exit 1; }
	k6 run tests/load/k6-consume.js -e BASE_URL=$(BASE_URL) -e CONSUMER_TOKEN=$(CONSUMER_TOKEN) -e API_PATH=$(API_PATH) -e DURATION=$(LOAD_DURATION) -e VUS=$(VUS)

docker:
	docker build -f deploy/Dockerfile --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT) --build-arg BUILD_DATE=$(BUILD_DATE) -t bastionsql:$(VERSION) .

clean:
	rm -f $(BINARY) $(BINARY).exe
	rm -rf web/dist
