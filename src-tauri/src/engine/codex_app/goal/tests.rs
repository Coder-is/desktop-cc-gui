use super::super::tests::{flushed, test_core, CollectingEmitter};
use super::*;
use crate::db::Db;
use crate::engine::ProcessRegistry;

/// What Codex does with goals, as measured on 0.180.0: it starts the turns of
/// an active goal by itself (after a change, after a turn, when the thread is
/// opened), marks the goal of a failed turn `blocked`, and leaves a goal that
/// reached its budget alone. `turns` scripts what each turn does; the last
/// entry repeats. Every request and turn is noted in a file. A question it is
/// still answering (`guess: 'never'`) keeps it from leaving with its stdin.
const PEER: &str = r#"
const fs = require('node:fs');
const [logPath, raw] = process.argv.slice(1);
const script = JSON.parse(raw);
const threadId = 'thread-123';
let goal = script.goal ?? null, opened = false, running = null, count = 0, made = 100, timer, answering;
const note = (line) => fs.appendFileSync(logPath, line + '\n');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const tell = (method, params) => send({ method, params: { threadId, ...params } });
const report = (turnId = null) =>
  goal ? tell('thread/goal/updated', { turnId, goal }) : tell('thread/goal/cleared', {});
const next = () => {
  clearTimeout(timer);
  if (!opened || running || script.stalls || goal?.status !== 'active') return;
  timer = setTimeout(() => goal?.status === 'active' && !running && begin('by itself'), script.gap ?? 5);
};
const begin = (why) => {
  const step = script.turns[Math.min(count, script.turns.length - 1)];
  const id = `turn-${++count}`;
  running = { id, step };
  note(`(turn ${count} ${why})`);
  tell('turn/started', { turn: { id } });
  if (step.makes) {
    goal = { threadId, objective: step.makes, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: ++made };
    report(id);
  }
  if (step.tool) {
    const item = { type: 'commandExecution', id: `cmd-${count}`, command: step.tool, status: 'completed', exitCode: 0 };
    tell('item/started', { turnId: id, item });
    tell('item/completed', { turnId: id, item });
  }
  if (step.says) tell('item/completed', { turnId: id, item: { type: 'agentMessage', id: `say-${count}`, text: step.says } });
  if (!step.hangs) setTimeout(() => finish('completed'), 5);
};
const finish = (status) => {
  const { id, step } = running;
  if (status === 'completed' && step.fails) status = 'failed';
  if (goal) {
    if (status === 'failed') goal.status = 'blocked';
    else if (status === 'completed' && step.leaves) goal.status = step.leaves;
    goal.tokensUsed += 100;
    report(id);
  }
  tell('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: count, outputTokens: 1, totalTokens: count + 1 } } });
  running = null;
  tell('turn/completed', { turn: { id, status, error: status === 'failed' ? { message: step.fails } : null } });
  next();
};
const brief = {
  'thread/goal/set': (p) => [p.origin, p.status, p.objective && JSON.stringify(p.objective), 'tokenBudget' in p && `budget=${p.tokenBudget}`],
  'thread/goal/clear': (p) => [p.origin],
  'thread/settings/update': (p) => [p.collaborationMode?.mode, p.collaborationMode?.settings.model, p.serviceTier],
  'thread/inject_items': (p) => [p.items[0].role, JSON.stringify(p.items[0].content[0].text)],
  'turn/start': (p) => [JSON.stringify(p.input[0].text)],
  'turn/interrupt': (p) => [p.turnId],
  'thread/sample': (p) => [p.threadId, p.expectedTurnId, p.effort],
};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  const refuse = (message) => send({ id, error: { code: -32600, message } });
  note([method, ...(brief[method]?.(params) ?? [])].filter(Boolean).join(' '));
  if (script.old && method.startsWith('thread/goal/')) {
    return refuse('Invalid request: unknown variant `' + method + '`, expected one of `initialize`');
  }
  if (script.missing && method.startsWith('thread/goal/')) return refuse('thread not found: thread-123');
  switch (method) {
    case 'initialize':
    case 'thread/settings/update':
    case 'thread/inject_items':
      return reply({});
    case 'thread/goal/get':
      return reply({ goal });
    case 'thread/goal/clear': {
      const cleared = goal !== null;
      goal = null;
      reply({ cleared });
      return cleared && report();
    }
    case 'thread/goal/set': {
      if (!goal && !params.objective) return refuse('cannot update goal for thread thread-123: no goal exists');
      goal ??= { threadId, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: ++made };
      if (params.objective) goal.objective = params.objective;
      if ('tokenBudget' in params) goal.tokenBudget = params.tokenBudget;
      const spent = goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget;
      if (params.status) goal.status = params.status === 'active' && spent ? 'budgetLimited' : params.status;
      reply({ goal });
      report();
      return next();
    }
    case 'thread/start':
    case 'thread/resume':
      opened = true;
      reply({ thread: { id: threadId }, model: 'test-model', reasoningEffort: 'low' });
      return next();
    case 'turn/start':
      if (running) {
        reply({ turn: { id: running.id } });
        return tell('item/completed', { turnId: running.id, item: { type: 'userMessage', id: 'told' } });
      }
      reply({ turn: { id: `turn-${count + 1}` } });
      return begin('asked for');
    case 'thread/sample':
      if (script.guess === undefined) break;
      if (script.guess === 'never') return answering = setInterval(() => {}, 1000);
      return reply({ sourceTurnId: params.expectedTurnId, text: script.guess, inputTokens: 9, outputTokens: 1 });
    case 'turn/interrupt':
      reply({});
      return running?.id === params.turnId && finish('interrupted');
  }
  refuse('Invalid request: unknown variant `' + method + '`');
}).on('close', () => { note('(closed)'); if (!answering) process.exit(0); });
"#;

const RUN: &str = "test-run";
const PID: u32 = 4_000_000_099;

/// Files of one test, removed with it.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("ccgui-goal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn peer(&self, script: &Value) -> Command {
        let mut command = Command::new("node");
        command.args(["-e", PEER]);
        command.arg(self.0.join("log"));
        command.arg(script.to_string());
        command
    }

    /// Requests and turns so far, in order.
    fn log(&self) -> Vec<String> {
        std::fs::read_to_string(self.0.join("log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    async fn until(&self, line: &str) {
        for _ in 0..1000 {
            if self.log().iter().any(|noted| noted == line) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("{line} never came: {:?}", self.log());
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(in crate::engine::codex_app) fn request(
    session: Option<&str>,
    goal: Option<GoalRun>,
) -> SendRequest {
    SendRequest {
        session_id: session.map(str::to_string),
        workspace: std::env::temp_dir(),
        prompt: if goal.is_some() { "" } else { "how far are we?" }.into(),
        prompt_contributions: Vec::new(),
        native_compact: false,
        goal,
        images: Vec::new(),
        model: None,
        effort: None,
        service_tier: None,
        permission: Some("auto".into()),
        additional_dirs: Vec::new(),
        provider_id: None,
        computer_use: None,
        memory_bot: None,
        allowed_tools: None,
        no_tools: false,
        append_system_prompt: None,
        browser: None,
    }
}

fn start(objective: &str) -> Option<GoalRun> {
    Some(GoalRun::Start { objective: objective.into(), token_budget: None })
}

fn goal(status: &str) -> Value {
    json!({
        "threadId": "thread-123", "objective": "ship it", "status": status, "tokenBudget": null,
        "tokensUsed": 40, "timeUsedSeconds": 7, "createdAt": 9,
    })
}

pub(in crate::engine::codex_app) struct Stage {
    scratch: Scratch,
    db: Arc<Db>,
    pub(in crate::engine::codex_app) registry: Arc<ProcessRegistry>,
    emitter: Arc<CollectingEmitter>,
    core: TurnCore,
    guess_next: bool,
}

impl Stage {
    pub(in crate::engine::codex_app) fn new() -> Self {
        let scratch = Scratch::new();
        let db = Arc::new(Db::open_at(&scratch.0.join("app.db")).unwrap());
        let (mut core, registry, emitter) = test_core();
        core.db = Some(Arc::clone(&db));
        Self { scratch, db, registry, emitter, core, guess_next: false }
    }

    /// A run that is to guess the next prompt at its end.
    pub(in crate::engine::codex_app) fn guessing() -> Self {
        Self { guess_next: true, ..Self::new() }
    }

    /// Wait until the peer has noted this line.
    pub(in crate::engine::codex_app) async fn until(&self, line: &str) {
        self.scratch.until(line).await;
    }

    fn remembered(&self) -> Option<Goal> {
        codex_goal::load(&self.db, "thread-123")
    }

    /// One whole run, with someone (`during`) acting beside it.
    pub(in crate::engine::codex_app) async fn play(
        &self,
        script: Value,
        req: SendRequest,
        during: impl std::future::Future<Output = ()>,
    ) -> Played {
        let killed = self.registry.get(RUN).unwrap().killed;
        let built = BuiltCommand {
            command: self.scratch.peer(&script),
            stdin_payload: None,
            keep_stdin_open: true,
            cleanup_files: Vec::new(),
            mcp_restore: None,
            preassigned_session_id: None,
        };
        let core = TurnCore {
            sink: Arc::clone(&self.core.sink),
            registry: Arc::clone(&self.registry),
            engine_id: "codex".into(),
            run_id: RUN.into(),
            db: self.core.db.clone(),
            followup: None,
        };
        let run = run_app_server_turn(core, req, built, killed, PID, self.guess_next);
        timeout(Duration::from_secs(30), async { tokio::join!(run, during) })
            .await
            .expect("the run must end by itself");
        let events = flushed(&self.core, &self.emitter);
        Played { events, log: self.scratch.log() }
    }
}

pub(in crate::engine::codex_app) struct Played {
    pub(in crate::engine::codex_app) events: Vec<(String, Value)>,
    pub(in crate::engine::codex_app) log: Vec<String>,
}

impl Played {
    pub(in crate::engine::codex_app) fn of(&self, kind: &str) -> Vec<&Value> {
        self.events
            .iter()
            .filter(|(name, _)| name == kind)
            .map(|(_, data)| data)
            .collect()
    }

    /// The goal's states as the UI saw them, without repetitions.
    fn states(&self) -> Vec<String> {
        let mut states: Vec<String> = self
            .of("goal")
            .into_iter()
            .map(|data| match data["goal"]["status"].as_str() {
                None => "none".to_string(),
                Some(status) => match data["goal"]["pausedBy"].as_str() {
                    None => status.to_string(),
                    Some(reason) => format!("{status} by {reason}"),
                },
            })
            .collect();
        states.dedup();
        states
    }

    fn turns(&self) -> Vec<&str> {
        self.log
            .iter()
            .filter(|line| line.starts_with("(turn"))
            .map(String::as_str)
            .collect()
    }

    /// Everything before the first turn.
    fn opening(&self) -> Vec<&str> {
        self.log
            .iter()
            .take_while(|line| !line.starts_with("(turn"))
            .map(String::as_str)
            .collect()
    }

    fn last_kind(&self) -> &str {
        &self.events.last().unwrap().0
    }
}

/// All a run asks before its first turn: the handshake, on Windows whether the
/// sandbox is set up (see `sandbox_preflight`), then `rest`.
fn opens_with<'a>(rest: &[&'a str]) -> Vec<&'a str> {
    let sandbox = cfg!(windows).then_some("windowsSandbox/readiness");
    ["initialize"].into_iter().chain(sandbox).chain(rest.iter().copied()).collect()
}

async fn nobody() {}

/// The kill flag of the run, set once the peer has noted `line`.
async fn stop_at(stage: &Stage, line: &str) {
    stage.scratch.until(line).await;
    stage.registry.get(RUN).unwrap().killed.store(true, Ordering::SeqCst);
}

#[tokio::test]
async fn one_run_covers_every_turn_until_the_goal_is_met() {
    let stage = Stage::new();
    let script = json!({ "turns": [
        { "tool": "make" }, { "says": "half way", "tool": "make test" }, { "says": "all green", "leaves": "complete" },
    ]});
    let mut req = request(None, start("make it green"));
    req.prompt = "\n\n[CCGUI internal request-tail]\nmind the style".into();
    let played = stage.play(script, req, nobody()).await;
    assert_eq!(
        played.opening(),
        opens_with(&[
            "thread/start",
            "thread/settings/update default test-model",
            "thread/inject_items user \"\\n\\n[CCGUI internal request-tail]\\nmind the style\"",
            "thread/goal/set user active \"make it green\"",
        ])
    );
    assert_eq!(
        played.turns(),
        ["(turn 1 by itself)", "(turn 2 by itself)", "(turn 3 by itself)"]
    );
    assert_eq!(played.states(), ["active", "complete"]);
    let texts: Vec<_> = played
        .of("message")
        .into_iter()
        .filter(|row| row["role"] == "assistant")
        .map(|row| row["text"].clone())
        .collect();
    assert_eq!(texts, ["half way", "all green"]);
    assert_eq!(played.of("done").len(), 1);
    assert_eq!(played.last_kind(), "done");
    assert!(played.of("error").is_empty(), "{:?}", played.of("error"));
    // Every turn's usage, so the UI's sum and gauge do not wait for the end.
    let used: Vec<_> = played.of("usage").into_iter().map(|usage| usage["input_tokens"].clone()).collect();
    assert_eq!(used, [1, 2, 3]);
    let kept = stage.remembered().unwrap();
    assert_eq!((kept.status.as_str(), kept.rounds, kept.tokens_used), ("complete", 3, 300));
}

#[tokio::test]
async fn an_ordinary_message_does_not_restart_the_goal() {
    let stage = Stage::new();
    let script = json!({ "goal": goal("active"), "turns": [{ "says": "nearly" }] });
    let played = stage.play(script, request(Some("thread-123"), None), nobody()).await;
    assert_eq!(
        played.opening(),
        opens_with(&[
            "thread/goal/get",
            "thread/goal/set automatic paused",
            "thread/resume",
            "turn/start \"how far are we?\"",
        ])
    );
    assert_eq!(played.turns(), ["(turn 1 asked for)"]);
    assert_eq!(played.states(), ["paused by message"]);
    // Not one of the goal's rounds, and one usage report, with the end.
    assert_eq!(stage.remembered().unwrap().rounds, 0);
    assert!(played.of("usage").is_empty());
    assert_eq!(played.of("done")[0]["usage"]["input_tokens"], 1);
}

#[tokio::test]
async fn a_goal_that_was_cut_off_goes_on_from_where_it_was() {
    let stage = Stage::new();
    let known = Goal { rounds: 4, ..Goal::from_codex(&goal("active")).unwrap() };
    codex_goal::store(&stage.db, "thread-123", Some(&known)).unwrap();
    let script = json!({ "goal": goal("active"), "turns": [{ "tool": "ls" }, { "leaves": "complete" }] });
    let mut req = request(Some("thread-123"), Some(GoalRun::Resume));
    // Its turns start by themselves: the settings are where the tier can go.
    req.service_tier = Some("priority".into());
    let played = stage.play(script, req, nobody()).await;
    assert_eq!(
        played.opening(),
        opens_with(&[
            "thread/goal/get",
            "thread/goal/set automatic paused",
            "thread/resume",
            "thread/settings/update default test-model priority",
            "thread/goal/set user active",
        ])
    );
    // The pause on the way is no news.
    assert_eq!(played.states(), ["active", "complete"]);
    let kept = stage.remembered().unwrap();
    assert_eq!((kept.status.as_str(), kept.rounds), ("complete", 6));
}

#[tokio::test]
async fn a_new_goal_inherits_nothing_from_the_old_one() {
    let stage = Stage::new();
    let known = Goal { rounds: 4, ..Goal::from_codex(&goal("complete")).unwrap() };
    codex_goal::store(&stage.db, "thread-123", Some(&known)).unwrap();
    let script = json!({ "goal": goal("complete"), "turns": [{ "leaves": "complete" }] });
    let played = stage.play(script, request(Some("thread-123"), start("next one")), nobody()).await;
    assert_eq!(
        played.opening(),
        opens_with(&[
            "thread/goal/get",
            "thread/goal/clear automatic",
            "thread/resume",
            "thread/settings/update default test-model",
            "thread/goal/set user active \"next one\"",
        ])
    );
    let kept = stage.remembered().unwrap();
    assert_eq!((kept.objective.as_str(), kept.rounds, kept.tokens_used), ("next one", 1, 100));
}

#[tokio::test]
async fn stop_pauses_the_goal_before_it_interrupts_the_turn() {
    let stage = Stage::new();
    let script = json!({ "turns": [{ "tool": "make" }, { "says": "on it", "hangs": true }] });
    let played = stage
        .play(script, request(None, start("x")), stop_at(&stage, "(turn 2 by itself)"))
        .await;
    let asked: Vec<_> = played.log.iter().skip_while(|line| *line != "(turn 2 by itself)").collect();
    assert_eq!(
        asked,
        ["(turn 2 by itself)", "thread/goal/set user paused", "turn/interrupt turn-2"]
    );
    assert_eq!(played.states(), ["active", "paused"]);
    assert_eq!(played.last_kind(), "done");
    assert!(played.of("error").is_empty());
}

#[tokio::test]
async fn stop_between_two_turns_keeps_the_next_one_from_starting() {
    let stage = Stage::new();
    let script = json!({ "gap": 400, "turns": [{ "tool": "make" }] });
    let during = async {
        stage.scratch.until("(turn 1 by itself)").await;
        // The turn takes 5 ms; the next one would follow 400 ms later.
        tokio::time::sleep(Duration::from_millis(150)).await;
        stage.registry.get(RUN).unwrap().killed.store(true, Ordering::SeqCst);
    };
    let played = stage.play(script, request(None, start("x")), during).await;
    assert_eq!(played.turns(), ["(turn 1 by itself)"]);
    assert_eq!(played.log.last().unwrap(), "thread/goal/set user paused");
    assert_eq!(played.states(), ["active", "paused"]);
}

#[tokio::test]
async fn a_goal_nobody_works_on_is_paused() {
    let stage = Stage::new();
    // A tool in the third turn starts the count anew.
    let idle = json!({ "says": "still waiting" });
    let script = json!({ "turns": [idle, idle, { "tool": "ls" }, idle] });
    let played = stage.play(script, request(None, start("x")), nobody()).await;
    // Three and five; one more may slip in before the pause arrives.
    assert!((8..=9).contains(&played.turns().len()), "{:?}", played.turns());
    assert!(played.log.contains(&"thread/goal/set automatic paused".to_string()));
    assert_eq!(played.states(), ["active", "paused by idle"]);
    assert!(played.of("error").is_empty());
    assert_eq!(played.last_kind(), "done");
}

#[test]
fn a_turn_of_writing_is_work() {
    let mut watch = Watch::default();
    watch.report(Goal::from_codex(&goal("active")));
    let round = |watch: &mut Watch, text: String| {
        watch.turn_started();
        watch.item(&json!({ "type": "agentMessage", "text": text }), true);
        watch.turn_ended(false);
        watch.idle_rounds
    };
    assert_eq!(round(&mut watch, "嗯".repeat(WORK_IN_CHARS - 1)), 1);
    assert_eq!(round(&mut watch, "好".repeat(WORK_IN_CHARS)), 0);
    // Whatever the user does about it gives the goal a fresh start.
    assert_eq!(round(&mut watch, "…".into()), 1);
    watch.item(&json!({ "type": "userMessage" }), true);
    assert_eq!(watch.idle_rounds, 0);
    assert_eq!(round(&mut watch, "…".into()), 1);
    let mut edited = goal("active");
    edited["objective"] = json!("something else");
    watch.report(Goal::from_codex(&edited));
    assert_eq!(watch.idle_rounds, 0);
}

#[tokio::test]
async fn a_failed_turn_ends_the_run_and_says_so() {
    let stage = Stage::new();
    let script = json!({ "turns": [{ "tool": "make" }, { "fails": "stream disconnected" }] });
    let played = stage.play(script, request(None, start("x")), nobody()).await;
    assert_eq!(played.of("error"), [&json!("stream disconnected")]);
    assert!(played.of("done").is_empty());
    assert_eq!(played.states(), ["active", "blocked", "blocked by failed"]);
    let kept = stage.remembered().unwrap();
    assert_eq!((kept.status.as_str(), kept.paused_by), ("blocked", Some(PausedBy::Failed)));
}

#[tokio::test]
async fn a_spent_budget_ends_the_run_and_has_to_be_raised() {
    let stage = Stage::new();
    let script = json!({ "turns": [{ "tool": "make" }, { "leaves": "budgetLimited" }] });
    let limited = GoalRun::Start { objective: "x".into(), token_budget: Some(200) };
    let played = stage.play(script, request(None, Some(limited)), nobody()).await;
    assert_eq!(played.opening().last(), Some(&"thread/goal/set user active \"x\" budget=200"));
    assert_eq!(played.states(), ["active", "budgetLimited"]);
    assert!(played.of("error").is_empty());
    assert_eq!(stage.remembered().unwrap().token_budget, Some(200));

    let stage = Stage::new();
    let mut spent = goal("budgetLimited");
    spent["tokenBudget"] = json!(40);
    let script = json!({ "goal": spent, "turns": [{}] });
    let played = stage.play(script, request(Some("thread-123"), Some(GoalRun::Resume)), nobody()).await;
    assert_eq!(played.of("error"), [&json!(codex_goal::LIMIT_REACHED)]);
    assert!(played.turns().is_empty());
}

#[tokio::test]
async fn a_goal_the_model_sets_is_followed_too() {
    let stage = Stage::new();
    let script = json!({ "turns": [{ "makes": "tidy up", "says": "ok" }, { "tool": "ls" }, { "leaves": "complete" }] });
    let mut req = request(None, None);
    req.prompt = "set yourself a goal: tidy up".into();
    let played = stage.play(script, req, nobody()).await;
    assert_eq!(
        played.turns(),
        ["(turn 1 asked for)", "(turn 2 by itself)", "(turn 3 by itself)"]
    );
    assert_eq!(played.of("done").len(), 1);
    let kept = stage.remembered().unwrap();
    assert_eq!((kept.objective.as_str(), kept.status.as_str(), kept.rounds), ("tidy up", "complete", 3));
}

#[tokio::test]
async fn a_goal_that_does_not_go_on_is_paused_and_reported() {
    let stage = Stage::new();
    let script = json!({ "stalls": true, "turns": [{}] });
    let played = stage.play(script, request(None, start("x")), nobody()).await;
    assert_eq!(played.of("error"), [&json!(codex_goal::STALLED)]);
    assert_eq!(played.states(), ["active", "paused by failed"]);
    assert_eq!(played.log.last().unwrap(), "thread/goal/set automatic paused");
}

#[tokio::test]
async fn a_cli_without_goals_still_answers_messages() {
    let stage = Stage::new();
    let script = json!({ "old": true, "turns": [{ "says": "nearly" }] });
    let played = stage.play(script, request(Some("thread-123"), None), nobody()).await;
    assert_eq!(played.of("done").len(), 1);
    assert!(played.of("error").is_empty());
    assert!(played.of("goal").is_empty());

    for run in [Some(GoalRun::Resume), start("x")] {
        let stage = Stage::new();
        let script = json!({ "old": true, "turns": [{}] });
        let played = stage.play(script, request(Some("thread-123"), run), nobody()).await;
        assert_eq!(played.of("error"), [&json!(codex_goal::UNSUPPORTED)]);
        assert!(played.turns().is_empty());
    }
}

#[tokio::test]
async fn a_goal_dropped_elsewhere_is_forgotten_here() {
    let stage = Stage::new();
    let known = Goal::from_codex(&goal("active")).unwrap();
    codex_goal::store(&stage.db, "thread-123", Some(&known)).unwrap();
    let script = json!({ "turns": [{}] });
    let played = stage.play(script, request(Some("thread-123"), Some(GoalRun::Resume)), nobody()).await;
    assert_eq!(played.of("error"), [&json!(codex_goal::GONE)]);
    assert_eq!(played.states(), ["none"]);
    assert_eq!(stage.remembered(), None);
    assert!(!played.log.contains(&"thread/resume".to_string()));
}

/// The user's side of a running goal.
async fn change(stage: &Stage, change: GoalChange) -> Result<(), String> {
    let reached = codex_goal::change_in_run(&stage.registry, "thread-123", &change).await?;
    assert!(reached, "the run was over");
    Ok(())
}

#[tokio::test]
async fn a_pause_lets_the_turn_finish_and_can_be_taken_back() {
    let stage = Stage::new();
    let script = json!({ "gap": 60, "turns": [{ "tool": "a" }, { "tool": "b" }, { "tool": "c", "leaves": "complete" }] });
    let during = async {
        stage.scratch.until("(turn 1 by itself)").await;
        change(&stage, GoalChange::Pause).await.unwrap();
    };
    let played = stage.play(script, request(None, start("x")), during).await;
    assert_eq!(played.turns().len(), 1);
    assert_eq!(played.states(), ["active", "paused"]);
    assert_eq!(played.last_kind(), "done");

    let stage = Stage::new();
    let script = json!({ "turns": [{ "tool": "a", "hangs": true }, { "leaves": "complete" }] });
    let during = async {
        stage.scratch.until("(turn 1 by itself)").await;
        change(&stage, GoalChange::Pause).await.unwrap();
        change(&stage, GoalChange::Resume).await.unwrap();
        change(&stage, GoalChange::Edit { objective: Some("y".into()), token_budget: Some(900) }).await.unwrap();
        let end = json!({ "jsonrpc": "2.0", "id": "ui-2", "method": "turn/interrupt", "params": { "turnId": "turn-1" } });
        stage.registry.ask(RUN, "ui-2", end, Duration::from_secs(5)).await.unwrap();
    };
    let played = stage.play(script, request(None, start("x")), during).await;
    assert_eq!(played.turns().len(), 2);
    assert_eq!(played.states(), ["active", "paused", "active", "complete"]);
    let kept = stage.remembered().unwrap();
    assert_eq!((kept.objective.as_str(), kept.token_budget), ("y", Some(900)));
}

#[tokio::test]
async fn a_change_says_when_the_goal_is_gone() {
    let stage = Stage::new();
    let script = json!({ "turns": [{ "hangs": true }] });
    let during = async {
        stage.scratch.until("(turn 1 by itself)").await;
        change(&stage, GoalChange::Clear).await.unwrap();
        let refused = change(&stage, GoalChange::Pause).await.unwrap_err();
        assert_eq!(refused, codex_goal::GONE);
        stage.registry.get(RUN).unwrap().killed.store(true, Ordering::SeqCst);
    };
    let played = stage.play(script, request(None, start("x")), during).await;
    assert_eq!(played.states(), ["active", "none"]);
    assert_eq!(stage.remembered(), None);
}

/// Without a run: written down by a process that never opens the thread.
#[tokio::test]
async fn an_idle_goal_changes_without_opening_the_conversation() {
    let ask = |script: Value, change: GoalChange| async move {
        let scratch = Scratch::new();
        let answer = ask_idle(scratch.peer(&script), &scratch.0, "thread-123", &change).await;
        (answer, scratch.log())
    };
    let edit = GoalChange::Edit { objective: Some("new".into()), token_budget: Some(500) };
    let (changed, log) = ask(json!({ "goal": goal("budgetLimited"), "turns": [{}] }), edit.clone()).await;
    let changed = changed.unwrap().unwrap();
    assert_eq!(
        (changed.objective.as_str(), changed.status.as_str(), changed.token_budget),
        ("new", "paused", Some(500))
    );
    // It ends by itself, after everything it had to write.
    assert_eq!(log, ["initialize", "thread/goal/set user paused \"new\" budget=500", "(closed)"]);

    let (cleared, log) = ask(json!({ "goal": goal("paused"), "turns": [{}] }), GoalChange::Clear).await;
    assert_eq!(cleared, Ok(None));
    assert_eq!(log[1], "thread/goal/clear user");

    // Or the conversation was dropped, and its goal with it.
    let limit = GoalChange::Edit { objective: None, token_budget: None };
    for script in [json!({ "turns": [{}] }), json!({ "missing": true, "turns": [{}] })] {
        let (gone, _) = ask(script, limit.clone()).await;
        assert_eq!(gone, Err(codex_goal::GONE.to_string()));
    }
    let (old, _) = ask(json!({ "old": true, "turns": [{}] }), edit).await;
    assert_eq!(old, Err(codex_goal::UNSUPPORTED.to_string()));
}
