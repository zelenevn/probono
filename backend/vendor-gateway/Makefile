# Local Docker workflow for the vendor gateway. Run from this folder.

IMAGE ?= vendor-gateway:dev
NAME ?= vendor-gateway
PORT ?= 8085

# Unless DOCKER_CONTEXT is given, use Colima's default profile (context
# "colima") when it is running, since the build needs its memory; otherwise
# the current Docker context.
ifeq ($(origin DOCKER_CONTEXT),undefined)
DOCKER_CONTEXT := $(shell docker --context colima info >/dev/null 2>&1 && echo colima)
endif

# The vendor SDKs need about 2.5 GB of compiler memory each; build one at a time.
BUILD_ARGS ?= --build-arg GOFLAGS=-p=1

DOCKER = docker $(if $(DOCKER_CONTEXT),--context $(DOCKER_CONTEXT))

.PHONY: run build stop logs

# Rebuild the image, replace the running container and wait for /healthz.
run: .env build
	@$(DOCKER) rm -f $(NAME) >/dev/null 2>&1 || true
	$(DOCKER) run -d --name $(NAME) -p 127.0.0.1:$(PORT):8085 --env-file .env $(IMAGE)
	@for i in $$(seq 1 30); do \
	  if curl -fsS -o /dev/null http://127.0.0.1:$(PORT)/healthz 2>/dev/null; then \
	    echo "Gateway is up: http://localhost:$(PORT)/docs"; exit 0; \
	  fi; \
	  [ "$$($(DOCKER) inspect -f "{{.State.Running}}" $(NAME) 2>/dev/null)" = true ] || break; \
	  sleep 0.5; \
	done; \
	echo "The gateway did not start:" >&2; $(DOCKER) logs --tail 20 $(NAME) >&2; exit 1

build:
	$(DOCKER) build $(BUILD_ARGS) -t $(IMAGE) .

stop:
	$(DOCKER) rm -f $(NAME)

logs:
	$(DOCKER) logs -f $(NAME)

.env:
	@echo "No .env in $(CURDIR): cp .env.example .env and fill it in" >&2; exit 1
