BLOOD ?= ../bloodw
.PHONY: all check test bench

all: check test bench

check:
	$(BLOOD) check
	$(CC) -Wall -Wextra -Werror -fsyntax-only sqlite/journal.c
	BLOOD=$(abspath $(BLOOD)) python3 refusals.py

test:
	$(BLOOD) test --engine native --release core sqlite checks/protocol_tests.blood checks/batch_tests.blood
	$(BLOOD) test --engine vm -k 'virtual deadline' --seeds 16
	mkdir -p build
	$(BLOOD) build trial.process.main --release --opt 3 -o build/process
	python3 recovery.py build/process

bench:
	mkdir -p build
	$(BLOOD) build trial.main --release --opt 3 -o build/components
	python3 ../tests/linkage.py build/components
	build/components > build/components.json
	python3 bench.py
