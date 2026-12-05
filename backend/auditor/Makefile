# Local Docker workflow for the auditor. Run from this folder.

IMAGE ?= auditor:dev
NAME ?= auditor
PORT ?= 8082
# Host address the port is published on. The default suits a TLS proxy on the
# same host; HOST=0.0.0.0 publishes plain HTTP on every interface.
HOST ?= 127.0.0.1
# The registry, mounted read-only into the container.
REGISTRY ?= registry.json
# The volume that keeps the audits and the outbox between containers.
DATA ?= auditor-data
# A Docker network to join, for example one shared with the indexer and the
# reference server.
NETWORK ?=

# Unless DOCKER_CONTEXT is given, use Colima's default profile (context
# "colima") when it is running; otherwise the current Docker context.
ifeq ($(origin DOCKER_CONTEXT),undefined)
DOCKER_CONTEXT := $(shell docker --context colima info >/dev/null 2>&1 && echo colima)
endif

BUILD_ARGS ?=

DOCKER = docker $(if $(DOCKER_CONTEXT),--context $(DOCKER_CONTEXT))

# Where make run looks for /healthz.
PROBE = http://$(if $(filter 0.0.0.0,$(HOST)),127.0.0.1,$(HOST)):$(PORT)/healthz

.PHONY: run build stop logs check

# Rebuild the image, replace the running container and wait for /healthz.
# The -e flags come after --env-file so they win over a .env that sets the
# address or the paths for go run. The start reads the whole receipt log, so
# it is given a minute.
run: .env $(REGISTRY) build
	@$(DOCKER) rm -f $(NAME) >/dev/null 2>&1 || true
	$(DOCKER) run -d --name $(NAME) -p $(HOST):$(PORT):8082 $(if $(NETWORK),--network $(NETWORK)) \
	  --env-file .env -e AUDITOR_ADDR=0.0.0.0:8082 \
	  -e AUDITOR_REGISTRY_FILE=/etc/auditor/registry.json -e AUDITOR_DATA_DIR=/var/lib/auditor \
	  -v "$(abspath $(REGISTRY)):/etc/auditor/registry.json:ro" -v $(DATA):/var/lib/auditor $(IMAGE)
	@for i in $$(seq 1 120); do \
	  if curl -fsS -o /dev/null $(PROBE) 2>/dev/null; then \
	    echo "Auditor is up: $(PROBE:/healthz=/providers)"; exit 0; \
	  fi; \
	  [ "$$($(DOCKER) inspect -f "{{.State.Running}}" $(NAME) 2>/dev/null)" = true ] || break; \
	  sleep 0.5; \
	done; \
	echo "The auditor did not start:" >&2; $(DOCKER) logs --tail 20 $(NAME) >&2; exit 1

# The build context is the repository root: the auditor imports packages/shared.
build:
	$(DOCKER) build $(BUILD_ARGS) -f Dockerfile -t $(IMAGE) ../..

stop:
	$(DOCKER) rm -f $(NAME)

logs:
	$(DOCKER) logs -f $(NAME)

# What CI runs.
check:
	@test -z "$$(gofmt -l .)" || { echo "Run gofmt on:"; gofmt -l .; exit 1; }
	go vet ./...
	go test -race -count=1 ./...

.env:
	@echo "No .env in $(CURDIR): cp .env.example .env and fill it in" >&2; exit 1

$(REGISTRY):
	@echo "No $(REGISTRY) in $(CURDIR): cp registry.example.json $(REGISTRY) and list your models and providers" >&2; exit 1
