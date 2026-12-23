.PHONY: sync wasm test bench-wasm

WASM_LD := $(CURDIR)/worker/scripts/wasm-ld.sh

sync:
	@mkdir -p .build/agent
	@rsync -a --delete ../agent/ .build/agent/

wasm: sync
	@BLOOD_WASM_LD="$(WASM_LD)" ../bloodw build host --target wasm32-unknown-unknown --emit cdylib --release -o worker/src/dracula.wasm
	@cp worker/src/dracula.wasm sdk/src/dracula.wasm

test: wasm
	@cd worker && npm test
