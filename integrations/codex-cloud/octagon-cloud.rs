//! One attached cloud thread per Octagon wake. Build against the pinned Codex
//! workspace with build.sh. No provider transcript or credentials cross stdout.
use anyhow::{Result, bail, ensure};
use codex_app_server_client::{
    AppServerClient, AppServerEvent, AppServerRequestHandle, CloudUserMessageReceipt,
};
use codex_app_server_protocol::{
    ClientRequest, RequestId, ServerNotification, ThreadResumeParams, ThreadResumeResponse,
    ThreadStatus, ThreadTurnsListParams, ThreadTurnsListResponse, TurnItemsView, TurnStartParams,
    TurnStartResponse, TurnStatus, UserInput,
};
use serde::Deserialize;
use serde_json::json;
use std::io::{BufRead, Write};
use std::time::Duration;
use tokio::sync::mpsc;
use uuid::Uuid;

mod connection;

async fn connect() -> Result<AppServerClient> {
    Ok(connection::connect().await?.0)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    thread: String,
    prompt: String,
}

// A status request has no message and cannot create, resume or steer a turn.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    thread: String,
    turn: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Steer {
    id: String,
    expected: String,
    prompt: String,
}

impl Start {
    fn message(&self, id: String, prompt: String) -> TurnStartParams {
        TurnStartParams {
            thread_id: self.thread.clone(),
            client_user_message_id: Some(id),
            turn_trigger: Some("exec".into()),
            input: vec![UserInput::Text {
                text: prompt,
                text_elements: vec![],
            }],
            ..Default::default()
        }
    }
}

fn emit(event: serde_json::Value) -> Result<()> {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{event}")?;
    out.flush()?;
    Ok(())
}

// Read only recent turn headers. No untrusted transcript data goes to Octagon.
async fn recent(client: &AppServerClient, thread: &str) -> Result<ThreadTurnsListResponse> {
    Ok(client
        .request_typed(ClientRequest::ThreadTurnsList {
            request_id: RequestId::Integer(3),
            params: ThreadTurnsListParams {
                thread_id: thread.to_owned(),
                items_view: Some(TurnItemsView::NotLoaded),
                limit: Some(8),
                sort_direction: None,
                cursor: None,
                defer_images: false,
            },
        })
        .await?)
}

async fn lookup(client: &AppServerClient, thread: &str, turn: &str) -> Result<&'static str> {
    let page = recent(client, thread).await?;
    let status = page
        .data
        .into_iter()
        .find(|row| row.turn.id == turn)
        .map(|row| row.turn.status);
    Ok(match status {
        Some(TurnStatus::Completed) => "completed",
        Some(TurnStatus::InProgress) => "running",
        Some(TurnStatus::Failed | TurnStatus::Interrupted) => "failed",
        None => "missing",
    })
}

async fn status() -> Result<()> {
    let Lookup { thread, turn } = serde_json::from_reader(std::io::stdin().lock())?;
    Uuid::parse_str(&thread)?;
    ensure!(!turn.is_empty());
    let client = connect().await?;
    let state = lookup(&client, &thread, &turn).await?;
    emit(json!({"type":state, "thread":thread, "turn":turn}))
}

// Exit codes describe only the failure category. The parent can check the
// recorded turn independently, even after the attached client has exited.
fn lost(code: i32) -> ! {
    std::process::exit(code)
}

async fn run() -> Result<()> {
    let (tx, mut commands) = mpsc::channel(1);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let start: Start = serde_json::from_str(
        &commands
            .recv()
            .await
            .ok_or_else(|| anyhow::anyhow!("missing start"))?,
    )?;
    let thread = &start.thread;
    Uuid::parse_str(thread)?;
    ensure!(!start.prompt.trim().is_empty());
    let mut client = connect().await?;
    let AppServerRequestHandle::Cloud(cloud) = client.request_handle() else {
        bail!("expected a cloud client")
    };
    let resumed: ThreadResumeResponse = client
        .request_typed(ClientRequest::ThreadResume {
            request_id: RequestId::Integer(1),
            params: ThreadResumeParams {
                thread_id: thread.clone(),
                exclude_turns: true,
                ..Default::default()
            },
        })
        .await?;
    ensure!(
        resumed.thread.id == *thread
            && !matches!(
                resumed.thread.status,
                ThreadStatus::Active { .. } | ThreadStatus::SystemError
            )
    );
    // Normal admission is StartIfIdle. Never join somebody else's active turn.
    let started: TurnStartResponse = client
        .request_typed(ClientRequest::TurnStart {
            request_id: RequestId::Integer(2),
            params: start.message(Uuid::new_v4().to_string(), start.prompt.clone()),
        })
        .await?;
    let mut turn = started.turn.id;
    ensure!(!turn.is_empty());
    emit(json!({"type":"started","thread":thread,"turn":turn,"canCheck":true}))?;
    let mut check = tokio::time::interval(Duration::from_secs(90));
    check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    check.tick().await;
    loop {
        tokio::select! {
            biased;
            // A stream can also silently miss the terminal event.
            _ = check.tick() => {
                match tokio::time::timeout(Duration::from_secs(10), lookup(&client, thread, &turn)).await {
                    Ok(Ok("completed")) => {
                        emit(json!({"type":"completed","thread":thread,"turn":turn,"source":"history"}))?;
                        break;
                    }
                    Ok(Ok("failed")) => lost(23),
                    _ => {}
                }
            }
            event = client.next_event() => {
                let notification = match event {
                    Some(AppServerEvent::ServerNotification(n) | AppServerEvent::CloudInventoryChanged(Some(n))) => *n,
                    Some(AppServerEvent::CloudInventoryChanged(None) | AppServerEvent::ThreadStreamReconnected(_)) => continue,
                    Some(AppServerEvent::ThreadStreamDisconnected(_)) => lost(20),
                    Some(AppServerEvent::Lagged { .. }) => lost(21),
                    Some(AppServerEvent::Disconnected { .. }) | None => lost(22),
                    Some(AppServerEvent::ServerRequest(_)) => lost(24),
                };
                match notification {
                    ServerNotification::TurnCompleted(n) if n.thread_id == *thread && n.turn.id == turn => {
                        if n.turn.status != TurnStatus::Completed { lost(23); }
                        emit(json!({"type":"completed","thread":thread,"turn":turn}))?;
                        break;
                    }
                    ServerNotification::Error(n) if n.thread_id == *thread && n.turn_id == turn && !n.will_retry => lost(25),
                    ServerNotification::ThreadStatusChanged(n) if n.thread_id == *thread && matches!(&n.status,
                        ThreadStatus::Active { active_flags } if !active_flags.is_empty()
                    ) => lost(24),
                    _ => {}
                }
            }
            line = commands.recv() => {
                let Some(line) = line else { bail!("parent disconnected") };
                let Steer { id, expected, prompt } = serde_json::from_str(&line)?;
                Uuid::parse_str(&id)?;
                ensure!(turn == expected && !prompt.trim().is_empty());
                let active = recent(&client, thread).await.is_ok_and(|page| {
                    page.data.first().is_some_and(|row| row.turn.id == turn && row.turn.status == TurnStatus::InProgress)
                });
                if !active {
                    emit(json!({"type":"inactive","id":id,"thread":thread,"turn":turn}))?;
                    continue;
                }
                // Cloud's native submission can start if the turn just ended.
                // Octagon only submits reminders with BOTH grants. Submit once.
                match cloud.submit_user_message(start.message(id.clone(), prompt)).await? {
                    CloudUserMessageReceipt::Steered(t) if t.id == expected => {
                        emit(json!({"type":"steered","id":id,"thread":thread,"turn":turn}))?;
                    }
                    CloudUserMessageReceipt::Started(t) if t.id != expected && !t.id.is_empty() => {
                        // Follow the authorized successor through completion. A
                        // missing or failed predecessor still needs review.
                        ensure!(recent(&client, thread).await?.data.iter().any(|row|
                            row.turn.id == expected && row.turn.status == TurnStatus::Completed));
                        turn = t.id;
                        emit(json!({"type":"continued","id":id,"thread":thread,"turn":turn,"previous":expected}))?;
                    }
                    _ => bail!("unconfirmed submission"),
                }
            }
        }
    }
    let _ = client.shutdown().await;
    Ok(())
}

#[tokio::main]
async fn main() {
    let result = match std::env::args().nth(1).as_deref() {
        Some("--status") => status().await,
        None => run().await,
        _ => std::process::exit(1),
    };
    if result.is_err() {
        // Provider errors can include private data. Never relay them.
        std::process::exit(1);
    }
}
