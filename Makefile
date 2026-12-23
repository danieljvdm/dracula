BLOOD ?= ./bloodw
.PHONY: check test integration all demo build

all: check test integration

check:
	$(BLOOD) check
	$(BLOOD) lint
	$(CC) -Wall -Wextra -Werror -fsyntax-only native/*/bindings.c

test:
	$(BLOOD) test --engine native --release

demo:
	$(BLOOD) run examples.main

build:
	mkdir -p build
	$(BLOOD) build examples.main -o build/calculator
	$(BLOOD) build examples.workflow.main -o build/workflow
	$(BLOOD) build examples.chat.main -o build/chat
	$(BLOOD) build examples.together.main -o build/together

integration: build
	python3 tests/linkage.py build/calculator build/workflow build/chat build/together
	test "$$(build/calculator)" = "2 + 3 = 5"
	python3 tests/recovery.py build/workflow
	python3 tests/providers.py build/chat
	python3 tests/together.py build/together
