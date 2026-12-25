.PHONY: check lint test all

check:
	@../bloodw check

lint:
	@../bloodw lint theme.blood markdown.blood widgets.blood ui_tests.blood

test:
	@../bloodw test --engine native --release

all: check lint test
