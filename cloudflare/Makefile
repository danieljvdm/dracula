.PHONY: sync wasm test

WASM_LD := $(CURDIR)/scripts/wasm-ld.sh

sync:
	@mkdir -p .build/agent
	@rsync -a --delete ../agent/ .build/agent/

wasm: sync
	@BLOOD_WASM_LD="$(WASM_LD)" ../bloodw build host --target wasm32-unknown-unknown --emit cdylib --release -o packages/effect/src/dracula.wasm

test: wasm
	@cd packages/cf && npm test
