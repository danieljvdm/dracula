// Copied to src/bin/matched.rs in an isolated agent-rs snapshot by compare.py.
use agent_rs::{
    Agent, Conversation, DurableStore, HistoryEntry, ModelResponse, OperationStatus, Phase,
    Resolution, RetryPolicy, RunControl, RunId, RunState, ScriptedModel, Settlement, ToolCall,
    ToolOutput, ToolSpec, sqlite::SqliteStore, typed_tool,
};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Instant};

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Args {
    n: u64,
}

fn fixture(rounds: usize, width: usize, gate: bool) -> Agent {
    let mut script: Vec<_> = (0..rounds)
        .map(|r| {
            ModelResponse::tools(
                (0..width)
                    .map(|i| ToolCall {
                        id: format!("r{r}-{i}"),
                        name: "echo".into(),
                        arguments: json!({"n": r * width + i}),
                    })
                    .collect(),
            )
        })
        .collect();
    script.push(ModelResponse::final_output(json!("done")));
    let tool = typed_tool(
        ToolSpec::new("echo", "1")
            .with_description("Return an integer")
            .with_retry(RetryPolicy::ReadOnly)
            .with_requires_approval(gate),
        |args: Args, _| async move { Ok(ToolOutput::Complete(args.n)) },
    );
    Agent::builder("benchmark", Arc::new(ScriptedModel::new(script)))
        .instructions("Return the scripted result.")
        .tool(tool)
        .build()
        .unwrap()
}

fn check(s: &RunState, rounds: usize, width: usize, prior: usize) {
    assert_eq!(
        s.phase,
        Phase::Settled(Settlement::Completed(json!("done")))
    );
    assert_eq!(s.usage.model_calls as usize, rounds + 1);
    assert_eq!(s.usage.tool_calls as usize, rounds * width);
    assert_eq!(s.prior_context.len(), prior);
    assert_eq!(s.history.len(), rounds + 2);
    assert!(matches!(&s.history[0], HistoryEntry::Input(v) if v == "go"));
    for r in 0..rounds {
        let HistoryEntry::Exchange { response, results } = &s.history[1 + r] else {
            panic!("missing round")
        };
        assert_eq!(response.tools.len(), width);
        assert_eq!(results.len(), width);
        for (i, result) in results.iter().enumerate() {
            assert_eq!(result.call_id, format!("r{r}-{i}"));
            assert_eq!(response.tools[i].id, result.call_id);
            assert_eq!(result.value, json!(r * width + i));
            assert!(!result.is_error);
        }
    }
}

async fn drive(db: &SqliteStore, a: &Agent, id: RunId) -> RunState {
    let mut s = db.claim(id).await.unwrap();
    a.drive(&mut s, db, RunControl::default()).await.unwrap();
    s
}

async fn benchmark() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let mode = args[0].as_str();
    let [rounds, width, seed, warm, reps] =
        std::array::from_fn(|i| args[i + 1].parse::<usize>().unwrap());
    let count = args[7].parse::<usize>().unwrap();
    let gate = mode == "resume";
    let a = fixture(rounds, width, gate);
    let primer = fixture(0, 0, false);
    let mut samples = Vec::with_capacity(reps);
    let history: Vec<_> = (0..if mode == "ram" { seed } else { 0 })
        .map(|i| {
            if i % 2 == 0 {
                HistoryEntry::Input(json!(format!("prior question {i}")))
            } else {
                HistoryEntry::Exchange {
                    response: ModelResponse::final_output(json!(format!("prior answer {i}"))),
                    results: vec![],
                }
            }
        })
        .collect();
    for i in 0..(warm + reps) {
        let input = json!("go");
        let elapsed;
        if mode == "ram" {
            let mut c = Conversation::new("thread");
            c.history = history.clone();
            let start = Instant::now();
            let output = a.run(&mut c, input).await.unwrap();
            elapsed = start.elapsed();
            assert_eq!(output, "done");
            assert_eq!(c.history.len(), seed + rounds + 2);
            check(c.last_run.as_ref().unwrap(), rounds, width, seed);
        } else {
            // A fresh database per sample. Materialize a completed run before starting the clock.
            let path = format!("{}/{i}.sqlite", args[6]);
            let db = SqliteStore::open(&path).await.unwrap();
            let lease = db.lease().unwrap();
            let scope = if count == 0 { "primer" } else { "thread" };
            for n in 0..count.max(1) {
                let key = format!("seed-{n}");
                let first = db
                    .accept(&primer, scope, &key, json!("x".repeat(seed)), None)
                    .await
                    .unwrap();
                let prior = drive(&db, &primer, first).await;
                assert_eq!(
                    prior.phase,
                    Phase::Settled(Settlement::Completed(json!("done")))
                );
            }
            let (db, lease, id, start) = if gate {
                let id = db.accept(&a, "thread", "run", input, None).await.unwrap();
                let s = drive(&db, &a, id).await;
                assert_eq!(s.operations[0].status, OperationStatus::Approval);
                assert_eq!(s.usage.tool_calls, 0);
                drop(lease);
                db.close().await.unwrap();
                drop(db);
                let start = Instant::now();
                let reopened = SqliteStore::open(&path).await.unwrap();
                let second_lease = reopened.lease().unwrap();
                reopened
                    .resolve(id, "r0-0", Resolution::approve())
                    .await
                    .unwrap();
                (reopened, second_lease, id, start)
            } else {
                if mode == "wal" {
                    assert_eq!((warm, reps), (0, 1));
                    std::fs::copy(format!("{path}-wal"), format!("{}/before", args[6])).unwrap();
                } else {
                    assert_eq!(mode, "sqlite");
                }
                let start = Instant::now();
                let id = db.accept(&a, "thread", "run", input, None).await.unwrap();
                (db, lease, id, start)
            };
            let driven = drive(&db, &a, id).await;
            let s = db.status(id).await.unwrap();
            elapsed = start.elapsed();
            assert_eq!(driven.revision, s.revision);
            if mode == "wal" {
                std::fs::copy(format!("{path}-wal"), format!("{}/after", args[6])).unwrap();
            }
            check(&s, rounds, width, 2 * count);
            for j in 0..count {
                assert!(
                    matches!(&s.prior_context[2 * j], HistoryEntry::Input(v) if v.as_str().unwrap().len() == seed)
                );
            }
            drop(lease);
            db.close().await.unwrap();
        }
        if i >= warm {
            samples.push(elapsed.as_nanos() as u64);
        }
    }
    println!("{}", serde_json::to_string(&samples).unwrap());
}

fn main() {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_time()
        .build()
        .unwrap()
        .block_on(benchmark());
}
