BINARY ?= bastionsql
VERSION ?= 1.1.0
COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || echo none)
BUILD_DATE := $(shell date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo unknown)
LDFLAGS := -s -w -X main.version=$(VERSION) -X main.commit=$(COMMIT) -X main.date=$(BUILD_DATE)

.PHONY: all web build vet test test-race bench demo docker clean

all: web build

web:
	npm --prefix web ci
	npm --prefix web run typecheck
	npm --prefix web run build

build: web
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o $(BINARY) ./cmd/bastionsql

vet:
	CGO_ENABLED=0 go vet ./...

test:
	CGO_ENABLED=0 go test -p 2 -count=1 ./...

test-race:
	CGO_ENABLED=1 go test -race -count=1 ./...

bench:
	CGO_ENABLED=0 go test -run '^$$' -bench . -benchmem -benchtime=500ms ./internal/app ./internal/engine/guardrails ./internal/kernel/... ./internal/store/crypto

demo: build
	./$(BINARY) demo --host 127.0.0.1 --port 4174

docker:
	docker build -f deploy/Dockerfile --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT) --build-arg BUILD_DATE=$(BUILD_DATE) -t bastionsql:$(VERSION) .

clean:
	rm -f $(BINARY) $(BINARY).exe
	rm -rf web/dist
