#!/bin/sh
set -eu
if command -v wasm-ld >/dev/null 2>&1; then
    exec wasm-ld "$@" --allow-undefined
fi
if [ -x /opt/homebrew/opt/lld/bin/wasm-ld ]; then
    exec /opt/homebrew/opt/lld/bin/wasm-ld "$@" --allow-undefined
fi
if [ -x /opt/homebrew/opt/llvm/bin/wasm-ld ]; then
    exec /opt/homebrew/opt/llvm/bin/wasm-ld "$@" --allow-undefined
fi
for candidate in \
    "$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/lib/rustlib/aarch64-apple-darwin/bin/rust-lld" \
    "$HOME/.rustup/toolchains/stable-x86_64-apple-darwin/lib/rustlib/x86_64-apple-darwin/bin/rust-lld" \
    "$HOME/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/rust-lld"
do
    if [ -x "$candidate" ]; then
        exec "$candidate" -flavor wasm "$@" --allow-undefined
    fi
done
echo "error: wasm-ld or rust-lld not found (install via 'brew install lld' or rustup)" >&2
exit 1
