.PHONY: sync check lint test-blood wasm test dev deploy

ROOT := $(CURDIR)/../../..
WASM_LD := $(CURDIR)/../../worker/scripts/wasm-ld.sh

sync:
	@mkdir -p .build/agent
	@rsync -a --delete $(ROOT)/agent/ .build/agent/

check: sync
	@$(ROOT)/bloodw check

lint: sync
	@$(ROOT)/bloodw lint

test-blood: sync
	@$(ROOT)/bloodw test 'coding_agent.' --engine native --release

wasm: sync
	@BLOOD_WASM_LD="$(WASM_LD)" $(ROOT)/bloodw build blood --target wasm32-unknown-unknown --emit cdylib --release -o worker/src/coding_agent.wasm

test: test-blood wasm
	@cd worker && npm test

dev: wasm
	@cd worker && npx wrangler dev

deploy: wasm
	@cd worker && npx wrangler deploy
