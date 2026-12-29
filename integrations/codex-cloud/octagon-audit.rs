//! Read-only inventory. Never attach, resume or submit a turn.
//! No prompts, conversation previews, tool outputs or account identifiers on stdout.
mod connection;
use anyhow::{Result, ensure};
use codex_app_server_client::AppServerClient;
use codex_app_server_protocol::{
    ClientRequest, RequestId, ThreadListResponse, ThreadStatus, ThreadTurnsListParams,
    ThreadTurnsListResponse, TurnItemsView, TurnStatus,
};
use codex_backend_client::AnalyticsSession;
use codex_features::Feature;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tokio::time::timeout;
use uuid::Uuid;

fn request_id() -> RequestId {
    RequestId::String(Uuid::new_v4().to_string())
}

async fn current_turn(client: &AppServerClient, id: &str) -> Result<Value> {
    let page: ThreadTurnsListResponse = client
        .request_typed(ClientRequest::ThreadTurnsList {
            request_id: request_id(),
            params: ThreadTurnsListParams {
                thread_id: id.to_owned(),
                items_view: Some(TurnItemsView::NotLoaded),
                limit: Some(1),
                sort_direction: None,
                cursor: None,
                defer_images: false,
            },
        })
        .await?;
    let turn = page
        .data
        .first()
        .map(|row| &row.turn)
        .ok_or_else(|| anyhow::anyhow!("No turn"))?;
    ensure!(turn.status == TurnStatus::InProgress);
    Ok(json!({"id":turn.id,"startedAt":turn.started_at}))
}

async fn inventory(client: &AppServerClient) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    let mut ids = HashSet::new();
    for archived in [false, true] {
        let mut cursor: Option<String> = None;
        let mut seen = HashSet::new();
        loop {
            // Deliberately omit originators. The interactive CLI restricts
            // discovery to two origins, hiding otherwise accessible sessions.
            let page: ThreadListResponse = client
                .request_typed(ClientRequest::ThreadList {
                    request_id: request_id(),
                    params: serde_json::from_value(json!({
                        "cursor":cursor,"limit":100,"sortKey":"updated_at","archived":archived,
                        "currentAccountOnly":true,"useStateDbOnly":true
                    }))?,
                })
                .await?;
            for t in page.data {
                if !ids.insert(t.id.clone()) {
                    continue;
                }
                let turn = if matches!(t.status, ThreadStatus::Active { .. }) {
                    timeout(Duration::from_secs(5), current_turn(client, &t.id))
                        .await
                        .ok()
                        .and_then(Result::ok)
                } else {
                    None
                };
                rows.push(json!({
                    "id":t.id,"name":t.name,"model":t.model,"effort":t.reasoning_effort,
                    "updatedAt":t.updated_at,"archived":archived,"origin":t.originator,
                    "status":t.status,"turn":turn
                }));
            }
            let Some(next) = page.next_cursor else { break };
            ensure!(
                !next.is_empty() && seen.insert(next.clone()),
                "Invalid cursor"
            );
            cursor = Some(next);
        }
    }
    Ok(rows)
}

async fn estimates(session: &AnalyticsSession, threads: &[Value]) -> Result<Value> {
    let limits = session
        .request(|client| async move { client.get_rate_limits().await.map_err(Into::into) })
        .await
        .ok();
    let mut amounts = HashMap::new();
    for batch in threads.chunks(100) {
        let ids: Vec<_> = batch.iter().filter_map(|row| row["id"].as_str()).collect();
        let ids = ids.as_slice();
        if let Ok(usage) = session
            .request(|client| async move { client.get_threads_usage(ids).await })
            .await
        {
            for entry in usage {
                amounts.insert(entry.thread_id, entry.estimated_usage_credits_micros);
            }
        }
    }
    Ok(json!({"windows":limits.map(|l|[l.primary,l.secondary]),"creditsMicros":amounts}))
}

async fn audit() -> Result<Value> {
    let (client, config) = connection::connect().await?;
    let session = timeout(
        Duration::from_secs(10),
        AnalyticsSession::from_config(
            &config,
            config.http_client_factory(),
            config
                .features
                .enabled(Feature::RuntimeAgentInstances)
                .then_some(config.runtime_auth_mode),
        ),
    )
    .await
    .ok()
    .and_then(|r| r.ok());
    let threads = inventory(&client).await?;
    let usage = if let Some(session) = session {
        let result = timeout(Duration::from_secs(15), estimates(&session, &threads)).await;
        ensure!(
            session.ensure_identity().await.is_ok(),
            "Account changed during audit"
        );
        result.ok().and_then(Result::ok)
    } else {
        None
    };
    let _ = client.shutdown().await;
    Ok(json!({"threads":threads,"usage":usage}))
}

#[tokio::main]
async fn main() {
    match timeout(Duration::from_secs(75), audit()).await {
        Ok(Ok(report)) => println!("{report}"),
        _ => {
            eprintln!("Unable to verify Codex Cloud inventory. Check network and CLI sign-in.");
            std::process::exit(1);
        }
    }
}
