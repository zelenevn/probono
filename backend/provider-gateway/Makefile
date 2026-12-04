# Local Docker workflow for the provider gateway. Run from this folder.

IMAGE ?= provider-gateway:dev
NAME ?= provider-gateway
PORT ?= 8083
# Host address the port is published on. The default suits a TLS proxy on the
# same host; HOST=0.0.0.0 publishes plain HTTP on every interface.
HOST ?= 127.0.0.1
# The price file, mounted read-only into the container.
PRICES ?= prices.json
# A Docker network to join, for example one shared with the upstream.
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

.PHONY: run build stop logs

# Rebuild the image, replace the running container and wait for /healthz.
# The -e flags come after --env-file so they win over a .env that sets the
# address or the price file for go run.
run: .env $(PRICES) build
	@$(DOCKER) rm -f $(NAME) >/dev/null 2>&1 || true
	$(DOCKER) run -d --name $(NAME) -p $(HOST):$(PORT):8083 $(if $(NETWORK),--network $(NETWORK)) \
	  --env-file .env -e PROVIDER_GATEWAY_ADDR=0.0.0.0:8083 \
	  -e PROVIDER_GATEWAY_PRICES_FILE=/etc/provider-gateway/prices.json \
	  -v "$(abspath $(PRICES)):/etc/provider-gateway/prices.json:ro" $(IMAGE)
	@for i in $$(seq 1 60); do \
	  if curl -fsS -o /dev/null $(PROBE) 2>/dev/null; then \
	    echo "Gateway is up: $(PROBE:/healthz=/v1/models)"; exit 0; \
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

$(PRICES):
	@echo "No $(PRICES) in $(CURDIR): cp prices.example.json $(PRICES) and set your prices" >&2; exit 1
