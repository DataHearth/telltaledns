//! REQ: UPS-014 (ADR-277) — the failover test of an upstream group on this node. For 15 to 300
//! seconds a group with backup upstreams asks its backups first and its regular upstreams only
//! when a backup is slow or fails ([`Group::begin_failover_test`]: one deadline in the group, read
//! with a relaxed load on the order of attempts, never on any other path). This module is the
//! controller around that deadline: the preconditions, the one test a node runs, the task that
//! ends it when the router is rebuilt or the node enters maintenance, the exact figures between
//! the start and the end, the audit and the change markers, and the peer call that carries a
//! request to the node it is for.
//!
//! A test is the node's own state: nothing is written to the configuration, a restart ends it
//! (and leaves no end entry), and DNS never depends on this module: if the task or a lock here
//! fails, the group's own deadline ends the effect at its time.

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use telltale_api::FailoverTestWrite;
use telltale_api::model::{
    ActiveFailoverTest, FailoverTestCheck, FailoverTestResult, FailoverTestStart,
    FailoverTestState, FailoverTestUpstream,
};
use telltale_api::problem::{Code, Problem};
use telltale_cluster::net::Cluster;
use telltale_upstream::health::{Breaker, HealthSnapshot, Outcome};
use telltale_upstream::{Group, TestRefusal, Upstream};
use tracing::info;

use crate::http::Sources;
use crate::maintenance::{label, now_ms};

/// The cluster channel's call.
pub(crate) const KIND: &str = "failover_test";

/// A request older than this is dropped (the node that sent it gave up on it).
const STALE_MS: u64 = 30_000;
/// How long a start or an end waits for the node it is for.
const WRITE_DEADLINE: Duration = Duration::from_secs(5);
/// How long a read waits.
const READ_DEADLINE: Duration = Duration::from_secs(2);
/// Results kept in memory.
const KEEP: usize = 5;
/// How often the task looks at the running test.
const TICK: Duration = Duration::from_secs(1);

/// The audit entries' actor when no one acted: the test's time ran out, or a change ended it.
const SYSTEM: &str = "failover test";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Why a test ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Why {
    /// Its time ran out.
    Expired,
    /// Someone ended it.
    EndedEarly,
    /// The router was rebuilt: an upstream, an upstream group, a route or a listener changed.
    ConfigChanged,
    /// The node entered maintenance.
    Maintenance,
}

impl Why {
    /// The result's `endedBy`.
    fn code(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::EndedEarly => "ended_early",
            Self::ConfigChanged => "config_changed",
            Self::Maintenance => "maintenance",
        }
    }

    fn words(self) -> &'static str {
        match self {
            Self::Expired => "its time ran out",
            Self::EndedEarly => "it was ended early",
            Self::ConfigChanged => "the upstream settings changed",
            Self::Maintenance => "the node entered maintenance",
        }
    }
}

/// The test this node runs: the group and its upstreams as they were handed in, and the counters
/// at the start.
struct Running {
    id: String,
    name: String,
    group: Arc<Group>,
    members: Vec<Arc<Upstream>>,
    backups: Vec<Arc<Upstream>>,
    /// Health counters at the start: the members, then the backups.
    base: Vec<HealthSnapshot>,
    /// Per upstream (members, then backups): the other groups it belongs to.
    shared: Vec<Vec<String>>,
    base_answers: u64,
    /// `maintenance.starts()` at the start: a window opened since ends the test.
    maintenance_starts: u64,
    since_ms: u64,
    until_ms: u64,
    deadline: Instant,
    for_secs: u32,
    by: String,
    /// The watching task.
    abort: Option<tokio::task::AbortHandle>,
}

/// REQ: UPS-014 (ADR-277) — this node's failover tests: the one it runs, the last results, and
/// counters.
#[derive(Default)]
pub(crate) struct FailoverTests {
    running: Mutex<Option<Running>>,
    /// Newest first.
    recent: Mutex<VecDeque<FailoverTestResult>>,
    started: AtomicU64,
    completed: AtomicU64,
    ended_early: AtomicU64,
    interrupted: AtomicU64,
}

impl std::fmt::Debug for FailoverTests {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FailoverTests")
            .field("running", &lock(&self.running).is_some())
            .finish_non_exhaustive()
    }
}

/// REQ: UPS-014 — `/metrics`: how many tests ended each way. (The per-group seconds left are
/// beside the group's other series, `http::render_backup_groups`.)
pub(crate) fn render(src: &Sources, w: &mut telltale_telemetry::prom::PromWriter) {
    let t = &src.failover_tests;
    w.family(
        "telltale_failover_tests_total",
        "counter",
        "Failover tests of an upstream group this node ran since it started, by result.",
    )
    .sample(
        "telltale_failover_tests_total",
        &[("result", "started")],
        t.started.load(Ordering::Relaxed),
    )
    .sample(
        "telltale_failover_tests_total",
        &[("result", "completed")],
        t.completed.load(Ordering::Relaxed),
    )
    .sample(
        "telltale_failover_tests_total",
        &[("result", "ended_early")],
        t.ended_early.load(Ordering::Relaxed),
    )
    .sample(
        "telltale_failover_tests_total",
        &[("result", "interrupted")],
        t.interrupted.load(Ordering::Relaxed),
    );
}

// ---- Words ----

/// `a`, `a and b`, `a, b and c`.
fn list_text(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// What a test will do, in plain words.
fn preview(secs: u32, node: &str, group: &str, backups: &[String], members: &[String]) -> String {
    let (b, m) = (list_text(backups), list_text(members));
    let (backup_noun, member_noun, order, trigger) = (
        if backups.len() == 1 {
            "backup"
        } else {
            "backups"
        },
        if members.len() == 1 {
            "regular upstream"
        } else {
            "regular upstreams"
        },
        if backups.len() == 1 {
            ""
        } else {
            ", in that order"
        },
        if backups.len() == 1 {
            "the backup is slow or fails"
        } else {
            "a backup is slow or fails"
        },
    );
    format!(
        "For {secs} seconds the group `{group}` on {node} asks its {backup_noun} ({b}) first{order}, and its {member_noun} ({m}) only when {trigger}. The names this node looks up through `{group}` go to {b} meanwhile, and the answers it gives are cached as usual. Nothing is saved to the configuration. The test ends by itself, or when you end it."
    )
}

/// The change marker's text at the start. The reason is never in it.
fn started_text(node: &str, group: &str, secs: u32) -> String {
    format!("failover test of group {group} on {node} for {secs} s")
}

/// The change marker's text at the end.
fn ended_text(node: &str, group: &str, ran_secs: u64, why: Why) -> String {
    format!(
        "failover test of group {group} on {node} ended after {ran_secs} s: {}",
        why.words()
    )
}

/// Seconds from now to `ms`, rounded up.
fn ceil_secs(d: Duration) -> u64 {
    d.as_secs() + u64::from(d.subsec_nanos() > 0)
}

fn time_text(ms: u64) -> String {
    telltale_api::time::format_us(ms.saturating_mul(1000))
}

fn names(ups: &[Arc<Upstream>]) -> Vec<String> {
    ups.iter().map(|u| u.name.clone()).collect()
}

/// The names of the upstreams whose breaker is not closed (half-open counts: it is a probe).
fn not_closed(ups: &[Arc<Upstream>]) -> Vec<String> {
    ups.iter()
        .filter(|u| u.health.snapshot().breaker != Breaker::Closed)
        .map(|u| u.name.clone())
        .collect()
}

// ---- Preconditions ----

/// Every precondition of a test of `group` now, from the node's state and the breakers' snapshots:
/// no query is sent and nothing is changed (a dry run is this).
fn checks(src: &Sources, group: &Group, at_ms: u64) -> Vec<FailoverTestCheck> {
    let check = |code: &str, ok: bool, yes: String, no: String| FailoverTestCheck {
        code: code.to_owned(),
        ok,
        detail: if ok { yes } else { no },
    };
    let maintenance = src.maintenance.current(at_ms).is_some();
    let running = lock(&src.failover_tests.running)
        .as_ref()
        .map(|r| r.name.clone());
    let benched = not_closed(group.members());
    let backups_down = not_closed(group.backups());
    let backup_up = backups_down.len() < group.backups().len();
    let g = &group.name;
    vec![
        check(
            "maintenance",
            !maintenance,
            "This node is not in maintenance.".into(),
            "This node is in maintenance: a test needs it serving.".into(),
        ),
        check(
            "no_test",
            running.is_none(),
            "No failover test runs on this node.".into(),
            format!(
                "A failover test of group `{}` already runs on this node.",
                running.unwrap_or_default()
            ),
        ),
        check(
            "members_closed",
            benched.is_empty(),
            format!("Every regular upstream of `{g}` is up (its circuit breaker is closed)."),
            format!(
                "{} of `{g}` {} not up (circuit breaker not closed): the group already asks its backups.",
                list_text(&benched),
                if benched.len() == 1 { "is" } else { "are" }
            ),
        ),
        check(
            "backup_closed",
            backup_up,
            format!("A backup of `{g}` is up (its circuit breaker is closed)."),
            format!(
                "No backup of `{g}` is up (circuit breaker not closed): {}.",
                list_text(&backups_down)
            ),
        ),
    ]
}

/// The group a test is for: `422` for an unknown group or one without backups.
fn find_group(src: &Sources, name: &str) -> Result<Arc<Group>, Problem> {
    let router = Arc::clone(&src.pipeline.current().router);
    let with_backups: Vec<String> = router
        .groups()
        .iter()
        .filter(|g| !g.backups().is_empty())
        .map(|g| g.name.clone())
        .collect();
    let Some(group) = router.group(name) else {
        return Err(Problem::new(
            Code::FailoverTestRequest,
            format!("no upstream group `{name}`"),
        )
        .hint(if with_backups.is_empty() {
            "No upstream group has backup upstreams: list them in `backup` under `[[upstream_group]]`."
                .to_owned()
        } else {
            format!("Groups with backup upstreams: {}.", with_backups.join(", "))
        }));
    };
    if group.backups().is_empty() {
        return Err(Problem::new(
            Code::FailoverTestRequest,
            format!("the group `{name}` has no backup upstreams: there is nothing to test"),
        )
        .hint(if with_backups.is_empty() {
            "List backups in `backup` under `[[upstream_group]]`.".to_owned()
        } else {
            format!("Groups with backup upstreams: {}.", with_backups.join(", "))
        }));
    }
    Ok(Arc::clone(group))
}

/// The groups other than `group` that `up` belongs to (its counters count their queries too).
fn shared_with(router: &telltale_upstream::Router, group: &Group, up: &Upstream) -> Vec<String> {
    router
        .groups()
        .iter()
        .filter(|g| g.name != group.name)
        .filter(|g| g.members().iter().chain(g.backups()).any(|m| m.id == up.id))
        .map(|g| g.name.clone())
        .collect()
}

fn active_problem(this: &str, group: &str) -> Problem {
    Problem::new(
        Code::FailoverTestActive,
        format!("{this} is already running a failover test of group `{group}`"),
    )
    .hint("End it with DELETE /api/v1/nodes/{id}/failover-test, or wait for it to finish.")
}

// ---- Starting ----

/// REQ: UPS-014 (ADR-277) — starts (or dry-runs) a test on this node; the API checked the
/// request.
#[allow(clippy::too_many_lines)] // the checks, the refusals, the record and the marker: one sequence
pub(crate) async fn start_here(
    src: Arc<Sources>,
    w: FailoverTestWrite,
) -> Result<FailoverTestStart, Problem> {
    // A test whose time ran out (or whose group was rebuilt) but wasn't settled yet isn't running.
    reap(&src).await;
    let at_ms = now_ms();
    let this = label(&src);
    let group = find_group(&src, &w.group)?;
    let (backups, members) = (names(group.backups()), names(group.members()));
    let checks = checks(&src, &group, at_ms);
    let until_ms = at_ms.saturating_add(u64::from(w.for_secs) * 1000);
    let mut out = FailoverTestStart {
        id: String::new(),
        node: this.clone(),
        group: group.name.clone(),
        dry_run: w.dry_run,
        since: time_text(at_ms),
        until: time_text(until_ms),
        for_secs: w.for_secs,
        preview: preview(w.for_secs, &this, &group.name, &backups, &members),
        backups,
        members,
        checks: checks.clone(),
    };
    if w.dry_run {
        return Ok(out);
    }
    if checks.iter().any(|c| c.code == "no_test" && !c.ok) {
        let running = lock(&src.failover_tests.running)
            .as_ref()
            .map(|r| r.name.clone())
            .unwrap_or_default();
        return Err(active_problem(&this, &running));
    }
    let failing: Vec<&FailoverTestCheck> = checks.iter().filter(|c| !c.ok).collect();
    if !failing.is_empty() {
        return Err(Problem::new(
            Code::FailoverTestRefused,
            failing
                .iter()
                .map(|c| c.detail.as_str())
                .collect::<Vec<_>>()
                .join(" "),
        )
        .hint(format!(
            "Precondition{} {}. A dry run (?dryRun=true) lists them all.",
            if failing.len() == 1 { "" } else { "s" },
            failing
                .iter()
                .map(|c| format!("`{}`", c.code))
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }
    let id = new_id(at_ms);
    let router = Arc::clone(&src.pipeline.current().router);
    let all: Vec<Arc<Upstream>> = group
        .members()
        .iter()
        .chain(group.backups())
        .cloned()
        .collect();
    let by = w.by.clone();
    {
        let mut slot = lock(&src.failover_tests.running);
        if let Some(r) = slot.as_ref() {
            return Err(active_problem(&this, &r.name));
        }
        let deadline = group
            .begin_failover_test(Instant::now(), Duration::from_secs(u64::from(w.for_secs)))
            .map_err(|refusal| refused(&this, &group.name, refusal))?;
        let running = Running {
            id: id.clone(),
            name: group.name.clone(),
            group: Arc::clone(&group),
            members: group.members().to_vec(),
            backups: group.backups().to_vec(),
            base: all.iter().map(|u| u.health.snapshot()).collect(),
            shared: all
                .iter()
                .map(|u| shared_with(&router, &group, u))
                .collect(),
            base_answers: group.backup_answers(),
            maintenance_starts: src.maintenance.starts(),
            since_ms: at_ms,
            until_ms,
            deadline,
            for_secs: w.for_secs,
            by: by.clone(),
            abort: Some(spawn_watch(Arc::clone(&src), id.clone())),
        };
        *slot = Some(running);
    }
    src.failover_tests.started.fetch_add(1, Ordering::Relaxed);
    info!(%id, group = %group.name, for_secs = w.for_secs, "failover test started");
    // REQ: OBS-033 — a change marker. The reason stays in the audit log.
    crate::annotations::record(telltale_api::model::Annotation {
        actor: Some(by),
        until: Some(out.until.clone()),
        href: Some("#/upstreams".into()),
        ..crate::annotations::marker(
            "failover_test.started",
            at_ms,
            started_text(&this, &group.name, w.for_secs),
        )
    });
    out.id = id;
    Ok(out)
}

/// What the group's own refusal says (it checked again under the node's lock).
fn refused(this: &str, group: &str, r: TestRefusal) -> Problem {
    match r {
        TestRefusal::NoBackups => Problem::new(
            Code::FailoverTestRequest,
            format!("the group `{group}` has no backup upstreams: there is nothing to test"),
        ),
        TestRefusal::AlreadyRunning => active_problem(this, group),
        TestRefusal::MemberNotClosed(n) => Problem::new(
            Code::FailoverTestRefused,
            format!(
                "{} of `{group}` {} not up (circuit breaker not closed): the group already asks its backups.",
                list_text(&n),
                if n.len() == 1 { "is" } else { "are" }
            ),
        )
        .hint("Precondition `members_closed`. A dry run (?dryRun=true) lists them all."),
        TestRefusal::NoBackupClosed(n) => Problem::new(
            Code::FailoverTestRefused,
            format!(
                "No backup of `{group}` is up (circuit breaker not closed): {}.",
                list_text(&n)
            ),
        )
        .hint("Precondition `backup_closed`. A dry run (?dryRun=true) lists them all."),
    }
}

fn new_id(at_ms: u64) -> String {
    let r: u32 = rand::random();
    format!("ft{at_ms}-{r:08x}")
}

// ---- Watching and ending ----

/// The task that looks at the running test once a second: it ends it at its time, when the router
/// was rebuilt, or when the node entered maintenance. It never touches the query path.
fn spawn_watch(src: Arc<Sources>, id: String) -> tokio::task::AbortHandle {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(TICK);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        every.tick().await;
        loop {
            every.tick().await;
            if !tick_for(&src, &id, Instant::now(), now_ms()).await {
                return;
            }
        }
    })
    .abort_handle()
}

/// What ends the running test now, if anything: its ID and why.
fn verdict(src: &Sources, now: Instant, at_ms: u64) -> Option<(String, Why)> {
    let slot = lock(&src.failover_tests.running);
    let r = slot.as_ref()?;
    let why = if now >= r.deadline {
        Why::Expired
    } else if !src
        .pipeline
        .current()
        .router
        .group(&r.name)
        .is_some_and(|g| Arc::ptr_eq(g, &r.group))
    {
        Why::ConfigChanged
    } else if src.maintenance.starts() != r.maintenance_starts
        || src.maintenance.current(at_ms).is_some()
    {
        Why::Maintenance
    } else {
        return None;
    };
    Some((r.id.clone(), why))
}

/// One look at the running test (the steps take the time so a test needs no sleep): ends it when
/// something did. Returns whether test `id` still runs.
pub(crate) async fn tick_for(src: &Arc<Sources>, id: &str, now: Instant, at_ms: u64) -> bool {
    if let Some((running, why)) = verdict(src, now, at_ms) {
        if running != id {
            return false;
        }
        settle(src, Some(id), why, None, at_ms, false).await;
        return false;
    }
    lock(&src.failover_tests.running)
        .as_ref()
        .is_some_and(|r| r.id == id)
}

/// Ends whatever has already ended: a test whose time ran out, whose router was rebuilt, or whose
/// node entered maintenance, before the task looked.
async fn reap(src: &Arc<Sources>) {
    if let Some((id, why)) = verdict(src, Instant::now(), now_ms()) {
        settle(src, Some(&id), why, None, now_ms(), true).await;
    }
}

/// REQ: UPS-014 — ends this node's test at once (an `ended early` by `by`, who is named in the
/// result). `via` is the node a user asked on, when it isn't this one.
pub(crate) async fn end_now(
    src: Arc<Sources>,
    by: String,
    via: Option<&str>,
) -> Result<FailoverTestResult, Problem> {
    let by = match via {
        Some(v) => format!("{by} via {v}"),
        None => by,
    };
    settle(&src, None, Why::EndedEarly, Some(by), now_ms(), true)
        .await
        .ok_or_else(|| {
            Problem::not_found(format!("no failover test runs on {}", label(&src)))
                .hint("The last results are in GET /api/v1/nodes/{id}/failover-test.")
        })
}

/// Takes the running test (the one with `id`, or whichever runs) and ends it: the group asks in
/// its usual order from this moment. Whoever takes it is the one that ends it; the audit entry of
/// a test nobody ended is written here (`by` is `None`), the one of an `ended early` by the API's
/// caller.
async fn settle(
    src: &Arc<Sources>,
    id: Option<&str>,
    why: Why,
    by: Option<String>,
    at_ms: u64,
    abort_task: bool,
) -> Option<FailoverTestResult> {
    let res = finish(src, id, why, by.as_deref(), at_ms, abort_task)?;
    if by.is_none()
        && let Some(auth) = src.auth.get().cloned()
    {
        let r = res.clone();
        let _ = tokio::task::spawn_blocking(move || {
            auth.record(
                &telltale_api::auth::Actor::system(SYSTEM),
                "failover_test.end",
                &r.node,
                &serde_json::json!({
                    "id": r.id,
                    "group": r.group,
                    "endedBy": r.ended_by,
                    "ranSecs": r.ran_secs,
                }),
            );
        })
        .await;
    }
    Some(res)
}

/// The synchronous part of ending: take the test, end the group's deadline, build the result,
/// keep it, count it, and write the change marker.
fn finish(
    src: &Sources,
    id: Option<&str>,
    why: Why,
    by: Option<&str>,
    at_ms: u64,
    abort_task: bool,
) -> Option<FailoverTestResult> {
    let r = {
        let mut slot = lock(&src.failover_tests.running);
        match (slot.as_ref(), id) {
            (None, _) => return None,
            (Some(r), Some(id)) if r.id != id => return None,
            _ => {}
        }
        slot.take()?
    };
    r.group.end_failover_test();
    if abort_task && let Some(h) = &r.abort {
        h.abort();
    }
    let ended_ms = at_ms.min(r.until_ms);
    let res = result_of(src, &r, why, ended_ms);
    {
        let mut recent = lock(&src.failover_tests.recent);
        recent.push_front(res.clone());
        recent.truncate(KEEP);
    }
    let counter = match why {
        Why::Expired => &src.failover_tests.completed,
        Why::EndedEarly => &src.failover_tests.ended_early,
        Why::ConfigChanged | Why::Maintenance => &src.failover_tests.interrupted,
    };
    counter.fetch_add(1, Ordering::Relaxed);
    info!(id = %r.id, group = %r.name, ended_by = why.code(), "failover test ended");
    crate::annotations::record(telltale_api::model::Annotation {
        actor: Some(by.map_or_else(|| SYSTEM.to_owned(), str::to_owned)),
        href: Some("#/upstreams".into()),
        ..crate::annotations::marker(
            "failover_test.ended",
            ended_ms,
            ended_text(&res.node, &r.name, res.ran_secs, why),
        )
    });
    Some(res)
}

// ---- The result ----

/// One upstream's figures: the change of its counters since the start.
fn upstream_row(
    up: &Upstream,
    role: &str,
    base: &HealthSnapshot,
    shared: &[String],
) -> FailoverTestUpstream {
    let now = up.health.snapshot();
    let mut by_kind = BTreeMap::new();
    for (kind, (a, b)) in Outcome::FAILURES
        .iter()
        .zip(now.failures_by_kind.iter().zip(&base.failures_by_kind))
    {
        let d = a.saturating_sub(*b);
        if d > 0 {
            by_kind.insert(kind.label().to_owned(), d);
        }
    }
    let opens = now
        .opens
        .iter()
        .sum::<u64>()
        .saturating_sub(base.opens.iter().sum());
    FailoverTestUpstream {
        name: up.name.clone(),
        role: role.to_owned(),
        won: now.won.saturating_sub(base.won),
        failures: now.failures.saturating_sub(base.failures),
        failures_by_kind: by_kind,
        opens,
        breaker_opened: opens > 0,
        ewma_ms: now
            .ewma
            .map(|d| (d.as_secs_f64() * 10_000.0).round() / 10.0),
        shared_with: shared.to_vec(),
    }
}

/// The household's line: how many of the names that reached the group a regular upstream
/// answered while the backup was asked first.
fn household(members_won: u64, backup_answers: u64, backups: usize, shared: bool) -> String {
    let all = members_won.saturating_add(backup_answers);
    if all == 0 {
        return "No name reached the group while the test ran.".to_owned();
    }
    let mut s = format!(
        "A regular upstream answered {members_won} of the {all} names that reached the group while the {} asked first.",
        if backups == 1 {
            "backup was"
        } else {
            "backups were"
        }
    );
    if shared {
        s.push_str(" A regular upstream is also used by another group, and its count includes that group's names.");
    }
    s
}

fn result_of(src: &Sources, r: &Running, why: Why, ended_ms: u64) -> FailoverTestResult {
    let (nm, nb) = (r.members.len(), r.backups.len());
    let mut upstreams = Vec::with_capacity(nm + nb);
    for (i, up) in r.members.iter().enumerate() {
        upstreams.push(upstream_row(up, "member", &r.base[i], &r.shared[i]));
    }
    for (i, up) in r.backups.iter().enumerate() {
        upstreams.push(upstream_row(
            up,
            "backup",
            &r.base[nm + i],
            &r.shared[nm + i],
        ));
    }
    // Backups first: the order they are asked.
    upstreams.rotate_left(nm);
    let backup_answers = r.group.backup_answers().saturating_sub(r.base_answers);
    let members_won: u64 = upstreams
        .iter()
        .filter(|u| u.role == "member")
        .map(|u| u.won)
        .sum();
    let shared = upstreams
        .iter()
        .any(|u| u.role == "member" && !u.shared_with.is_empty());
    let opened: Vec<String> = upstreams
        .iter()
        .filter(|u| u.role == "backup" && u.breaker_opened)
        .map(|u| u.name.clone())
        .collect();
    let household = household(members_won, backup_answers, nb, shared);
    let node = label(src);
    let ran_secs = (ended_ms.saturating_sub(r.since_ms) + 500) / 1000;
    let breaker = if opened.is_empty() {
        "No backup's circuit breaker opened.".to_owned()
    } else {
        format!(
            "A backup's circuit breaker opened during the test: {}.",
            list_text(&opened)
        )
    };
    FailoverTestResult {
        id: r.id.clone(),
        summary: format!(
            "Group `{}` on {node}: the failover test ran for {ran_secs} s ({}). Its backups answered {backup_answers} names. {household} {breaker}",
            r.name,
            why.words()
        ),
        node,
        group: r.name.clone(),
        since: time_text(r.since_ms),
        ended: time_text(ended_ms),
        for_secs: r.for_secs,
        ran_secs,
        ended_by: why.code().to_owned(),
        by: r.by.clone(),
        backup_answers,
        upstreams,
        backup_breaker_opened: !opened.is_empty(),
        household,
    }
}

// ---- Reading ----

fn active_view(src: &Sources, r: &Running, now: Instant) -> ActiveFailoverTest {
    let left = r.group.failover_test_left(now).map_or(0, ceil_secs);
    let node = label(src);
    ActiveFailoverTest {
        id: r.id.clone(),
        status_line: format!("Failover test on {node}: {}, {left} s left.", r.name),
        node,
        group: r.name.clone(),
        since: time_text(r.since_ms),
        until: time_text(r.until_ms),
        for_secs: r.for_secs,
        seconds_left: left,
        backups: names(&r.backups),
        members: names(&r.members),
        by: r.by.clone(),
        backup_answers: r.group.backup_answers().saturating_sub(r.base_answers),
    }
}

/// REQ: UPS-014 — the running test and the last results.
pub(crate) async fn status(src: &Arc<Sources>) -> FailoverTestState {
    reap(src).await;
    let now = Instant::now();
    let active = lock(&src.failover_tests.running)
        .as_ref()
        .map(|r| active_view(src, r, now));
    let recent = lock(&src.failover_tests.recent).iter().cloned().collect();
    FailoverTestState {
        node: label(src),
        active,
        recent,
    }
}

// ---- The peer call ----

/// One request on [`KIND`].
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum Op {
    /// Start (or dry-run) a test on the node called (a user acted elsewhere).
    Start {
        write: FailoverTestWrite,
        sent_ms: u64,
    },
    /// End the test on the node called.
    End { by: String, sent_ms: u64 },
    /// The test the node runs and its last results.
    Status,
}

/// A cluster member as people know it: its pod, site, or ID.
fn via_label(cluster: &Cluster, peer: &str) -> String {
    cluster
        .members()
        .into_iter()
        .find(|m| m.node_id == peer)
        .map_or_else(|| peer.to_owned(), |m| crate::drill::member_label(&m))
}

/// A peer's call: a start or an end (a user acted there; never through an ephemeral member), or a
/// read.
pub(crate) async fn handle(
    src: Arc<Sources>,
    cluster: Arc<Cluster>,
    peer: String,
    body: Vec<u8>,
    ephemeral: bool,
) -> Result<Vec<u8>, String> {
    let op: Op =
        serde_json::from_slice(&body).map_err(|e| format!("bad failover test call: {e}"))?;
    let write_guard = |sent_ms: u64| -> Result<(), String> {
        if ephemeral {
            return Err("an ephemeral member can't change this node's state".into());
        }
        if now_ms() > sent_ms.saturating_add(STALE_MS) {
            return Err("the request is too old; the node that sent it gave up on it".into());
        }
        Ok(())
    };
    match op {
        Op::Status => crate::forward::encode_answer(Ok::<_, Problem>(status(&src).await)),
        Op::Start { write, sent_ms } => {
            write_guard(sent_ms)?;
            let via = via_label(&cluster, &peer);
            let reason = write.reason.clone();
            let r = apply(Arc::clone(&src), write, Some(&via)).await;
            if let (Ok(res), Some(auth)) = (&r, src.auth.get())
                && !res.dry_run
            {
                auth.record(
                    &peer_actor(&via, &peer),
                    "failover_test.start",
                    &res.node,
                    &serde_json::json!({
                        "id": res.id,
                        "group": res.group,
                        "forSecs": res.for_secs,
                        "until": res.until,
                        "reason": reason,
                        "probes": false,
                    }),
                );
            }
            crate::forward::encode_answer(r)
        }
        Op::End { by, sent_ms } => {
            write_guard(sent_ms)?;
            let via = via_label(&cluster, &peer);
            let r = end_now(Arc::clone(&src), by, Some(&via)).await;
            if let (Ok(res), Some(auth)) = (&r, src.auth.get()) {
                auth.record(
                    &peer_actor(&via, &peer),
                    "failover_test.end",
                    &res.node,
                    &serde_json::json!({
                        "id": res.id,
                        "group": res.group,
                        "endedBy": res.ended_by,
                        "ranSecs": res.ran_secs,
                    }),
                );
            }
            crate::forward::encode_answer(r)
        }
    }
}

fn peer_actor(via: &str, peer: &str) -> telltale_api::auth::Actor {
    telltale_api::auth::Actor {
        name: format!("via {via}"),
        kind: "cluster",
        remote: Some(format!("node {peer}")),
        reason: None,
    }
}

/// REQ: UPS-014 — a start (or dry run) for this node, from the API or a peer (`via`).
pub(crate) async fn apply(
    src: Arc<Sources>,
    w: FailoverTestWrite,
    via: Option<&str>,
) -> Result<FailoverTestStart, Problem> {
    let for_secs = telltale_api::failover_test_api::check_secs(Some(w.for_secs))?;
    let by = via.map_or_else(|| w.by.clone(), |v| format!("{} via {v}", w.by));
    start_here(src, FailoverTestWrite { for_secs, by, ..w }).await
}

/// A request for a peer, over its cluster stream.
async fn call<T: serde::de::DeserializeOwned>(
    cluster: Arc<Cluster>,
    peer: String,
    label: String,
    op: Op,
    deadline: Duration,
) -> Result<T, Problem> {
    let body = serde_json::to_vec(&op).map_err(|e| Problem::internal(e.to_string()))?;
    let reply = cluster
        .call(&peer, KIND, body, deadline)
        .await
        .map_err(|e| unreachable(&label, &e))?;
    crate::forward::decode_answer(&reply)
}

/// What a failed call to a peer comes to: `node_unreachable`, and for a node that doesn't know the
/// call (an older version, during a rolling upgrade) the version to upgrade it to.
fn unreachable(label: &str, error: &str) -> Problem {
    let older = error.contains("unknown call");
    Problem::new(
        Code::NodeUnreachable,
        if older {
            format!("{label} runs a version without the failover test")
        } else {
            format!("{label} isn't reachable over the cluster channel: {error}")
        },
    )
    .hint(if older {
        "Upgrade it first."
    } else {
        "A failover test is the node's own state, so the node must be up to take it. Check the Cluster page."
    })
}

/// REQ: UPS-014 — a start (or dry run) for a peer.
pub(crate) async fn send_start(
    cluster: Arc<Cluster>,
    peer: String,
    label: String,
    w: FailoverTestWrite,
) -> Result<FailoverTestStart, Problem> {
    let op = Op::Start {
        write: w,
        sent_ms: now_ms(),
    };
    call(cluster, peer, label, op, WRITE_DEADLINE).await
}

/// REQ: UPS-014 — an end for a peer.
pub(crate) async fn send_end(
    cluster: Arc<Cluster>,
    peer: String,
    label: String,
    by: String,
) -> Result<FailoverTestResult, Problem> {
    let op = Op::End {
        by,
        sent_ms: now_ms(),
    };
    call(cluster, peer, label, op, WRITE_DEADLINE).await
}

/// REQ: UPS-014 — a peer's running test and last results.
pub(crate) async fn send_status(
    cluster: Arc<Cluster>,
    peer: String,
    label: String,
) -> Result<FailoverTestState, Problem> {
    call(cluster, peer, label, Op::Status, READ_DEADLINE).await
}

#[cfg(test)]
mod tests;
