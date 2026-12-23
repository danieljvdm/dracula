// Copied to src/bin/suite.rs in an isolated agent-rs snapshot by run.py.
// driver.blood is the same program for Dracula. Change both together.
use agent_rs::{
    Agent, Conversation, DurableStore, HistoryEntry, Model, ModelRequest, ModelRequestRef,
    ModelResponse, ModelStream, OperationStatus, Phase, Resolution, RetryPolicy, RunControl, RunId,
    RunState, ScriptedModel, Settlement, ToolCall, ToolOutput, ToolSpec, sqlite::SqliteStore,
    typed_tool,
};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::json;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

// run.py adds this feature to the tuned snapshot only.
#[allow(unexpected_cfgs)]
#[cfg(feature = "suite-mimalloc")]
#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Args {
    n: u64,
}

/// What a model or tool call does before it answers.
#[derive(Clone, Copy, PartialEq)]
enum Work {
    /// Answers at its first poll. agent-rs then skips its deadline without being told to, so
    /// Dracula's "undeclared" case has no separate counterpart here.
    Instant,
    /// Waits for another worker to produce the answer. No engine can skip its deadline here.
    HandOff,
    /// Waits 10 ms, standing in for I/O.
    Sleep,
}

async fn pace(work: Work) {
    match work {
        Work::Instant => {}
        Work::HandOff => assert_eq!(tokio::spawn(async { 1u64 }).await.unwrap(), 1),
        Work::Sleep => tokio::time::sleep(Duration::from_millis(10)).await,
    }
}

/// Wraps the scripted model when a model call has to wait.
struct Paced(ScriptedModel, Work);

#[async_trait::async_trait]
impl Model for Paced {
    async fn stream(
        &self,
        request: ModelRequest,
        cancel: CancellationToken,
    ) -> agent_rs::Result<ModelStream> {
        pace(self.1).await;
        self.0.stream(request, cancel).await
    }
    async fn stream_borrowed(
        &self,
        request: ModelRequestRef<'_>,
        cancel: CancellationToken,
    ) -> agent_rs::Result<ModelStream> {
        pace(self.1).await;
        self.0.stream_borrowed(request, cancel).await
    }
}

fn fixture(rounds: usize, width: usize, gate: bool, work: Work) -> Agent {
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
        move |args: Args, _| async move {
            pace(work).await;
            Ok(ToolOutput::Complete(args.n))
        },
    );
    let scripted = ScriptedModel::new(script);
    // In the sleep case only tools wait, so the ideal time is rounds x 10 ms.
    let model: Arc<dyn Model> = if work == Work::HandOff {
        Arc::new(Paced(scripted, work))
    } else {
        Arc::new(scripted)
    };
    Agent::builder("benchmark", model)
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

#[derive(Clone, Copy)]
struct Shape {
    rounds: usize,
    width: usize,
    seed: usize,
    count: usize,
}

async fn drive(db: &SqliteStore, a: &Agent, id: RunId) -> RunState {
    let mut s = db.claim(id).await.unwrap();
    a.drive(&mut s, db, RunControl::default()).await.unwrap();
    s
}

async fn prime(db: &SqliteStore, primer: &Agent, shape: Shape) {
    let scope = if shape.count == 0 { "primer" } else { "thread" };
    for n in 0..shape.count.max(1) {
        let key = format!("seed-{n}");
        let input = json!("x".repeat(shape.seed));
        let id = db.accept(primer, scope, &key, input, None).await.unwrap();
        let prior = drive(db, primer, id).await;
        assert_eq!(
            prior.phase,
            Phase::Settled(Settlement::Completed(json!("done")))
        );
    }
}

async fn ram(a: &Agent, shape: Shape, history: &[HistoryEntry]) -> Duration {
    let mut c = Conversation::new("thread");
    c.history = history.to_vec();
    let input = json!("go");
    let start = Instant::now();
    let output = a.run(&mut c, input).await.unwrap();
    let elapsed = start.elapsed();
    assert_eq!(output, "done");
    assert_eq!(c.history.len(), shape.seed + shape.rounds + 2);
    check(
        c.last_run.as_ref().unwrap(),
        shape.rounds,
        shape.width,
        shape.seed,
    );
    elapsed
}

/// Time `agents` conversations that start together and share the four workers.
async fn load(a: &Arc<Agent>, shape: Shape, agents: usize) -> Duration {
    let start = Instant::now();
    let runs: Vec<_> = (0..agents)
        .map(|_| {
            let a = a.clone();
            tokio::spawn(async move { ram(&a, shape, &[]).await })
        })
        .collect();
    for run in runs {
        run.await.unwrap();
    }
    start.elapsed()
}

async fn sample(
    mode: &str,
    dir: &str,
    i: usize,
    a: &Arc<Agent>,
    primer: &Agent,
    shape: Shape,
    history: &[HistoryEntry],
) -> Duration {
    if mode == "ram" {
        return ram(a, shape, history).await;
    }
    if mode == "load" {
        return load(a, shape, shape.count).await;
    }
    let path = format!("{dir}/{i}.sqlite");
    let input = json!("go");
    let mut db = SqliteStore::open(&path).await.unwrap();
    let mut lease = db.lease().unwrap();
    prime(&db, primer, shape).await;
    let (id, start) = if mode == "resume" {
        let id = db.accept(a, "thread", "run", input, None).await.unwrap();
        let s = drive(&db, a, id).await;
        assert_eq!(s.operations[0].status, OperationStatus::Approval);
        assert_eq!(s.usage.tool_calls, 0);
        drop(lease);
        db.close().await.unwrap();
        drop(db);
        let start = Instant::now();
        db = SqliteStore::open(&path).await.unwrap();
        lease = db.lease().unwrap();
        db.resolve(id, "r0-0", Resolution::approve()).await.unwrap();
        (id, start)
    } else {
        assert!(mode == "sqlite" || mode == "wal");
        if mode == "wal" {
            std::fs::copy(format!("{path}-wal"), format!("{dir}/before")).unwrap();
        }
        let start = Instant::now();
        let id = db.accept(a, "thread", "run", input, None).await.unwrap();
        (id, start)
    };
    let driven = drive(&db, a, id).await;
    let s = db.status(id).await.unwrap();
    let elapsed = start.elapsed();
    assert_eq!(driven.revision, s.revision);
    if mode == "wal" {
        std::fs::copy(format!("{path}-wal"), format!("{dir}/after")).unwrap();
    }
    check(&s, shape.rounds, shape.width, 2 * shape.count);
    for j in 0..shape.count {
        assert!(
            matches!(&s.prior_context[2 * j], HistoryEntry::Input(v) if v.as_str().unwrap().len() == shape.seed)
        );
    }
    drop(lease);
    db.close().await.unwrap();
    elapsed
}

// workers mode work rounds width seed count warm samples dir
async fn benchmark(args: Vec<String>) {
    assert_eq!(args.len(), 9);
    let mode = args[0].as_str();
    let work = match args[1].as_str() {
        "instant" | "undeclared" => Work::Instant,
        "handoff" => Work::HandOff,
        "sleep" => Work::Sleep,
        other => panic!("unknown work {other}"),
    };
    let [rounds, width, seed, count, warm, reps] =
        std::array::from_fn(|i| args[i + 2].parse::<usize>().unwrap());
    let shape = Shape {
        rounds,
        width,
        seed,
        count,
    };
    assert!(mode != "wal" || (warm, reps) == (0, 1));
    let a = Arc::new(fixture(rounds, width, mode == "resume", work));
    let primer = fixture(0, 0, false, Work::Instant);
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
    let mut samples = Vec::with_capacity(reps);
    for i in 0..(warm + reps) {
        let elapsed = sample(mode, &args[8], i, &a, &primer, shape, &history).await;
        if i >= warm {
            samples.push(elapsed.as_nanos() as u64);
        }
    }
    println!("{}", serde_json::to_string(&samples).unwrap());
}

fn main() {
    let mut args = std::env::args().skip(1);
    let workers = args.next().unwrap().parse().unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .enable_time()
        .build()
        .unwrap();
    // Run on a worker, as a service would. A future driven by `block_on` stays on the main thread,
    // so every wake from a task or the SQLite thread would cost a thread switch.
    runtime
        .block_on(runtime.spawn(benchmark(args.collect())))
        .unwrap();
}
