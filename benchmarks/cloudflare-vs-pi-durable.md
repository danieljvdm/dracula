# Dracula vs. `@earendil-works/pi-durable` Cloudflare DO Benchmark

- **Timestamp**: 2026-12-23T05:39:10.658Z
- **Run prefix**: `bench-1798004322073-178bdc`
- **Shape**: 8 fresh DO pairs (AB/BA interleaved), cold 8-tool turn -> seed 30 history turns -> 5 warm 8-tool turns
- **Dracula URL**: `https://dracula-bench.danieljmerwe.workers.dev`
- **Pi URL**: `https://pi-bench.danieljmerwe.workers.dev`
- **Transcript fingerprints**: 56/56 matched byte-for-byte

| Metric | Dracula p50 | Pi p50 | Ratio (D/P) | Dracula p90 | Pi p90 | Dracula mean | Pi mean | Dracula min..max | Pi min..max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold 8-tool turn — DO server (ms) | 0.0 | 0.0 | n/a | 0.0 | 0.0 | 0.0 | 0.0 | 0.0..0.0 | 0.0..0.0 |
| Cold 8-tool turn — HTTP wall (ms) | 275.0 | 594.9 | 0.46x | 387.8 | 693.3 | 290.0 | 567.0 | 153.7..473.8 | 380.6..699.7 |
| Warm 8-tool turn (after 30h) — DO server (ms) | 0.0 | 0.0 | n/a | 0.0 | 0.0 | 0.0 | 0.0 | 0.0..0.0 | 0.0..0.0 |
| Warm 8-tool turn (after 30h) — HTTP wall (ms) | 77.4 | 195.3 | 0.40x | 133.8 | 326.5 | 88.3 | 224.0 | 45.5..179.1 | 112.6..532.8 |
| SQLite databaseSize (bytes) | 151,552 | 303,104 | 0.50x | 151,552 | 303,104 | 151,552 | 303,104 | 151,552..151,552 | 303,104..303,104 |

*(Lower ratio = Dracula faster / smaller than Pi; e.g. `0.50x` means 2.0x faster or half the SQLite size.)*

## Sample SQLite Tables (last DO pair)

- **Dracula** (151,552 bytes): `{"agent_entries":140,"agent_records":72}`
- **Pi** (303,104 bytes): `{"conversations":1,"document_revisions":5,"documents":5,"durable_metadata":1,"durable_schema":1,"entries":209,"record_ids":423,"submissions":36,"tasks":172}`
- **Dracula Wasm pool**: `{"pooled":1,"memory":[2424832]}`
