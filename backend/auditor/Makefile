# Local Docker workflow for the auditor, its Postgres and one worker. Run
# from this folder. The services are in docker-compose.yml.

# The registry and the worker's models file, mounted read-only.
REGISTRY ?= registry.json
MODELS ?= worker-models.json
PORT ?= 8082

# Unless DOCKER_CONTEXT is given, use Colima's default profile (context
# "colima") when it is running; otherwise the current Docker context.
ifeq ($(origin DOCKER_CONTEXT),undefined)
DOCKER_CONTEXT := $(shell docker --context colima info >/dev/null 2>&1 && echo colima)
endif

DOCKER = docker $(if $(DOCKER_CONTEXT),--context $(DOCKER_CONTEXT))
COMPOSE = $(DOCKER) compose

# Where make run looks for /healthz.
PROBE = http://127.0.0.1:$(PORT)/healthz

# The database of docker-compose.yml, for the tests.
TEST_DATABASE_URL ?= postgres://auditor:auditor@127.0.0.1:5433/auditor

.PHONY: run build db stop logs check

# Rebuild the image, start Postgres, the auditor and the worker, and wait for
# the auditor's /healthz. The start reads the whole receipt log, so it is
# given a minute.
run: .env .env.worker $(REGISTRY) $(MODELS)
	AUDITOR_PORT=$(PORT) $(COMPOSE) up -d --build
	@for i in $$(seq 1 120); do \
	  if curl -fsS -o /dev/null $(PROBE) 2>/dev/null; then \
	    echo "Auditor is up: $(PROBE:/healthz=/providers) $(PROBE:/healthz=/models)"; exit 0; \
	  fi; \
	  sleep 0.5; \
	done; \
	echo "The auditor did not start:" >&2; $(COMPOSE) logs --tail 20 auditor >&2; exit 1

# The image with both binaries. The build context is the repository root:
# the auditor imports packages/shared.
build:
	$(COMPOSE) build auditor

# Only the database, for go run and go test.
db:
	$(COMPOSE) up -d postgres

stop:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs -f auditor auditor-worker

# What CI runs. The Postgres-backed tests need the database: make db.
check:
	@test -z "$$(gofmt -l .)" || { echo "Run gofmt on:"; gofmt -l .; exit 1; }
	go vet ./...
	AUDITOR_TEST_DATABASE_URL=$(TEST_DATABASE_URL) go test -race -count=1 ./...

.env:
	@echo "No .env in $(CURDIR): cp .env.example .env and fill it in" >&2; exit 1

.env.worker:
	@echo "No .env.worker in $(CURDIR): cp .env.worker.example .env.worker and fill it in" >&2; exit 1

$(REGISTRY):
	@echo "No $(REGISTRY) in $(CURDIR): cp registry.example.json $(REGISTRY) and list your models and providers" >&2; exit 1

$(MODELS):
	@echo "No $(MODELS) in $(CURDIR): cp worker-models.example.json $(MODELS) and list what the reference server has" >&2; exit 1
