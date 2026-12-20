# Local development. `make` lists the targets.
#
# `make devdep` starts the services the bridge talks to as containers:
#   spool     http://$(HOST):$(SPOOL_PORT)     (bridge.yaml spool_url, leads' spool MCP)
#   weftline  http://$(HOST):$(WEFTLINE_PORT)  (both listen on 8787 inside, so weftline moves)
# HOST is the host address the ports are published on: 127.0.0.1 by default, 0.0.0.0 for the LAN.
# The bridge itself runs on the host: it needs hc / herdr, git worktrees and .omh/.
# The weftline plugins also run on the host: `make plugin-scribe`, `make plugin-discord`.

SPOOL_IMAGE    ?= spool:latest
WEFTLINE_IMAGE ?= weftline:latest
HOST           ?= 127.0.0.1
SPOOL_PORT     ?= 8787
SPOOL_ROOT     ?= omh
WEFTLINE_PORT  ?= 8788
SPOOL_SRC      ?= ../../spool
WEFTLINE_SRC   ?= ../../weftline

# Where to reach the published ports from this machine (0.0.0.0 / :: are not addresses to connect to).
REACH         := $(if $(filter 0.0.0.0 ::,$(HOST)),127.0.0.1,$(HOST))
REACH_URL     := $(if $(findstring :,$(REACH)),[$(REACH)],$(REACH))
SPOOL_NAME    := omh-dev-spool
WEFTLINE_NAME := omh-dev-weftline

SHELL       := bash
.SHELLFLAGS := -euo pipefail -c
MAKEFLAGS   += --no-print-directory

.DEFAULT_GOAL := help
.PHONY: help devdep devdep-down devdep-logs devdep-status images spool weftline check check-tokens env-update plugin-scribe plugin-discord plugin-test test e2e image image-test

help: ## List the targets
	@awk -F':.*## ' '/^[a-z0-9.-]+:.*## /{printf "  %-14s %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@echo "  Options: HOST=$(HOST) SPOOL_PORT=$(SPOOL_PORT) WEFTLINE_PORT=$(WEFTLINE_PORT) SPOOL_ROOT=$(SPOOL_ROOT)"
	@echo "           SPOOL_IMAGE=$(SPOOL_IMAGE) WEFTLINE_IMAGE=$(WEFTLINE_IMAGE)"

.env: ## Create .env: fresh tokens, LLM_* copied from $(WEFTLINE_SRC)/.env if it has them
	@umask 077; { \
	  for v in SPOOL_ADMIN_TOKEN SPOOL_BRIDGE_TOKEN SPOOL_LEAD_TOKEN SPOOL_WEFTLINE_TOKEN SCRIBE_TOKEN DISCORD_PLUGIN_TOKEN; do \
	    echo "$$v=$$(openssl rand -hex 24)"; done; \
	  if [ -f $(WEFTLINE_SRC)/.env ] && grep -q '^LLM_' $(WEFTLINE_SRC)/.env; then \
	    grep '^LLM_' $(WEFTLINE_SRC)/.env; \
	  else \
	    printf 'LLM_BASE_URL=\nLLM_API_KEY=\nLLM_DEFAULT_MODEL=\n'; fi; \
	} > $@
	@echo "wrote .env"; grep -q '^LLM_BASE_URL=.' .env || echo "fill in LLM_* in .env before 'make devdep'"

env-update: ## Add tokens missing from an existing .env
	@test -f .env || { echo "no .env; run 'make .env' first" >&2; exit 1; }
	@umask 077; for v in SPOOL_ADMIN_TOKEN SPOOL_BRIDGE_TOKEN SPOOL_LEAD_TOKEN SPOOL_WEFTLINE_TOKEN SCRIBE_TOKEN DISCORD_PLUGIN_TOKEN; do \
	  grep -q "^$$v=" .env || { echo "$$v=$$(openssl rand -hex 24)" >> .env; echo "added $$v to .env"; }; \
	done

check-tokens: .env
	@for v in SCRIBE_TOKEN DISCORD_PLUGIN_TOKEN; do \
	  grep -q "^$$v=" .env || { echo "missing $$v in .env; run 'make env-update' first" >&2; exit 1; }; \
	done

images: ## Build the spool and weftline images from the sibling checkouts if missing
	@docker image inspect $(SPOOL_IMAGE) >/dev/null 2>&1 || docker build -t $(SPOOL_IMAGE) $(SPOOL_SRC)
	@docker image inspect $(WEFTLINE_IMAGE) >/dev/null 2>&1 || docker build -t $(WEFTLINE_IMAGE) $(WEFTLINE_SRC)

check: .env check-tokens images ## Validate the weftline config in its image
	@docker run --rm --env-file .env -v "$$PWD/dev/weftline:/etc/weftline:ro" \
	  $(WEFTLINE_IMAGE) --check --config /etc/weftline/weftline.yaml

devdep: .env check-tokens images check spool weftline ## Start spool and weftline containers in the background
	@echo "spool     http://$(REACH):$(SPOOL_PORT)   (UI: /ui, token SPOOL_ADMIN_TOKEN in .env)"
	@echo "weftline  http://$(REACH):$(WEFTLINE_PORT)   (then: make plugin-scribe, make plugin-discord)"

# start <name> <port> <docker run args...>: replace the container, wait for /healthz
define start
	docker rm -f $(1) >/dev/null 2>&1 || true
	docker run -d --name $(1) --env-file .env -p $(if $(findstring :,$(HOST)),[$(HOST)],$(HOST)):$(2):8787 $(3) >/dev/null
	for _ in $$(seq 50); do curl -fsS http://$(REACH_URL):$(2)/healthz >/dev/null 2>&1 && exit 0; sleep 0.2; done; \
	  docker logs --tail 30 $(1); echo "$(1) did not become healthy on port $(2)" >&2; exit 1
endef

spool: .env images
	@$(call start,$(SPOOL_NAME),$(SPOOL_PORT),-v omh-dev-spool-data:/data -v "$$PWD/dev/spool.yaml:/etc/spool/spool.yaml:ro" $(SPOOL_IMAGE))

weftline: .env images
	@$(call start,$(WEFTLINE_NAME),$(WEFTLINE_PORT),--add-host=host.docker.internal:host-gateway -v omh-dev-weftline-data:/data -v "$$PWD/dev/weftline:/etc/weftline:ro" $(WEFTLINE_IMAGE))

plugin-scribe: .env check-tokens ## Run the scribe MCP tool server on the host (foreground), for DISCORD_PROJECTS' projects
	@set -a; . ./.env; set +a; \
	  SCRIBE_PROJECTS="$${SCRIBE_PROJECTS:-$$(printf '%s' "$${DISCORD_PROJECTS:-}" | tr ';' '\n' | sed -n 's/^ *\([^= ]*\) *=.*/\1/p' | paste -sd, -)}"; \
	  if [ -z "$$SCRIBE_PROJECTS" ]; then \
	    echo "SCRIBE_PROJECTS is required: set DISCORD_PROJECTS (or SCRIBE_PROJECTS) in .env" >&2; exit 1; \
	  fi; \
	  SCRIBE_PROJECTS="$$SCRIBE_PROJECTS" SPOOL_ROOT="$(SPOOL_ROOT)" \
	  SPOOL_URL=http://$(REACH_URL):$(SPOOL_PORT) SCRIBE_HOST=0.0.0.0 \
	  uv run weftline/scribe.py

plugin-discord: .env check-tokens ## Run the Discord front end on the host (foreground); needs DISCORD_* in .env and plugin-scribe
	@mkdir -p .omh-dev
	@set -a; . ./.env; set +a; \
	  SPOOL_ROOT="$(SPOOL_ROOT)" SPOOL_URL=http://$(REACH_URL):$(SPOOL_PORT) \
	  WEFTLINE_URL=ws://$(REACH_URL):$(WEFTLINE_PORT)/plugin/v1 \
	  SCRIBE_URL=http://127.0.0.1:$${SCRIBE_PORT:-8790}/mcp DISCORD_STATE_DIR=.omh-dev/discord \
	  uv run weftline/discord_bot.py

# The Discord tests run with pytest; their dependencies are discord_bot.py's.
DISCORD_TEST := cd weftline && PYTHONPATH=. uv run --quiet --no-project --python 3.12 \
	--with pytest --with "discord.py>=2.7,<3" --with "anyio>=4.10" --with httpx --with pyyaml --with "mcp>=1.30,<2" \
	--with "websockets>=15,<18" --with $(WEFTLINE_SRC:../%=../../%)/plugins/client pytest -q tests/discord

plugin-test: ## Run the scribe, trigger and Discord front end tests
	uv run weftline/tests/test_scribe.py && uv run weftline/tests/test_trigger.py
	$(DISCORD_TEST)

devdep-down: ## Stop the devdep containers (data volumes are kept; `docker volume rm omh-dev-spool-data omh-dev-weftline-data` clears them)
	@docker rm -f $(SPOOL_NAME) $(WEFTLINE_NAME) >/dev/null 2>&1 || true
	@echo "stopped $(SPOOL_NAME) $(WEFTLINE_NAME)"

devdep-logs: ## Follow both containers' logs
	@docker logs -f $(SPOOL_NAME) 2>&1 | sed 's/^/[spool] /' & \
	 docker logs -f $(WEFTLINE_NAME) 2>&1 | sed 's/^/[weftline] /'; wait

devdep-status: ## Show the devdep containers and their health
	@docker ps -a --filter name=omh-dev- --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
	@for p in $(SPOOL_PORT) $(WEFTLINE_PORT); do \
	  printf '$(REACH):%s/healthz  ' $$p; curl -fsS -m 2 http://$(REACH_URL):$$p/healthz || printf 'down'; echo; done

test: ## cargo test (fake hc / herdr)
	cargo test --workspace

e2e: ## End-to-end tests on a real herdr-core server with the fake lead
	OMH_BRIDGE_E2E=1 cargo test -p omh-bridge --test e2e_hc

image: ## Build the omh-weftline image (weftline core + scribe + trigger) as omh-weftline:dev
	docker build -f docker/Dockerfile -t omh-weftline:dev .

image-test: image ## Build the image and smoke-test it against a spool container
	docker/test-image.sh omh-weftline:dev
