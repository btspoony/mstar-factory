//! `mstar-factory-mind`: the Factory Mind stdio MCP companion binary.
//!
//! It composes the crates.io `mindcore-cli` builder with an `agents-hub`-backed `Reasoner` and
//! adds the `factory_mind_ask` custom tool. Every tool call opens the target Factory Mind with
//! `OpenMode::Auto`, reads authorized context (`frame`, `recall_context`, `search`), synthesizes
//! a cited answer through `agents-hub`, and closes the Mind before returning. Nothing is cached
//! across calls, and there is no daemon, socket, or listening port: `mstar-factory-mind mcp` is
//! line-delimited JSON-RPC over stdin/stdout only.

use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agents_hub::discovery::Discovered;
use agents_hub::{
    AgentsHub, RuntimeHandle, SessionOptions, SessionProfile, StructuredShotTask, TurnFrame,
    TurnRequest, collapse_verdicts,
};
use async_trait::async_trait;
use mindcore_cli::context::{block_on, open_mind_with, MindConfig, RuntimeComposition};
use mindcore_cli::error::{CliError, EXIT_INTERNAL};
use mindcore_cli::meta::{
    ENV_AUTHORITY_ROOT, ENV_JOURNAL_DIR, ENV_MIND_ID, ENV_PRINCIPAL_ID, ENV_TENANT,
};
use mindcore_cli::ops::{self, FrameParams, RecallContextParams, RecallParams};
use mindcore_cli::{CustomTool, MindcoreApp, MindcoreCliBuilder};
use mindcore_runtime::{
    is_tenant_token, OpenMode, Reasoner, SpiError, StructuredReasonRequest,
};
use serde_json::{json, Value};

/// Tool name exposed over MCP.
pub const TOOL_NAME: &str = "factory_mind_ask";
/// Environment override naming an explicit StructuredShot harness executable (used by tests).
pub const ENV_HARNESS: &str = "MSTAR_FACTORY_MIND_HARNESS";

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CITATIONS: usize = 24;
const RECALL_MAX_ITEMS: u64 = 20;
const RECALL_MAX_TOKENS: usize = 2048;
const SEARCH_LIMIT: usize = 5;

/// Resolved Factory Mind connection. Overrides come from explicit tool arguments, else env.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Connection {
    pub authority_root: PathBuf,
    pub journal_dir: Option<PathBuf>,
    pub tenant: String,
    pub mind_id: String,
    pub principal_id: String,
}

impl Connection {
    /// Reads the connection from explicit arguments first, then the `MINDCORE_*` environment.
    pub fn resolve(args: &Value) -> Result<Self, CliError> {
        let authority_root = arg_or_env(args, "authority_root", ENV_AUTHORITY_ROOT)?;
        let tenant = arg_or_env(args, "tenant", ENV_TENANT)?;
        let mind_id = arg_or_env(args, "mind_id", ENV_MIND_ID)?;
        let principal_id = arg_or_env(args, "principal_id", ENV_PRINCIPAL_ID)?;
        let journal_dir = match opt_arg_or_env(args, "journal_dir", ENV_JOURNAL_DIR)? {
            Some(value) => Some(PathBuf::from(value)),
            None => None,
        };
        if !is_tenant_token(&tenant) {
            return Err(CliError::invalid_input(format!(
                "invalid tenant '{tenant}': must match ^[a-z0-9][a-z0-9_-]{{0,62}}$"
            )));
        }
        if mind_id.is_empty() || mind_id.chars().any(char::is_control) {
            return Err(CliError::invalid_input(
                "invalid mind_id: must be non-empty with no control characters",
            ));
        }
        if principal_id.is_empty() || principal_id.chars().any(char::is_control) {
            return Err(CliError::invalid_input(
                "invalid principal_id: must be non-empty with no control characters",
            ));
        }
        Ok(Self {
            authority_root: PathBuf::from(authority_root),
            journal_dir,
            tenant,
            mind_id,
            principal_id,
        })
    }

    /// The per-call Mind config: always `OpenMode::Auto`.
    ///
    /// The journal directory is read from the environment but omitted here: it is only needed
    /// for two-phase write settlement, and attaching it to a shared-SQLite read would force
    /// exclusive ownership. This tool only reads.
    pub fn mind_config(&self) -> MindConfig {
        MindConfig {
            authority_root: self.authority_root.clone(),
            journal_dir: None,
            tenant: self.tenant.clone(),
            mind_id: self.mind_id.clone(),
            principal_id: self.principal_id.clone(),
            mode: OpenMode::Auto,
            allow_admin_writes: false,
        }
    }
}

fn arg_or_env(args: &Value, arg: &str, env: &str) -> Result<String, CliError> {
    opt_arg_or_env(args, arg, env)?.ok_or_else(|| {
        CliError::invalid_input(format!(
            "missing required {arg} argument (or {env} environment variable)"
        ))
    })
}

fn opt_arg_or_env(args: &Value, arg: &str, env: &str) -> Result<Option<String>, CliError> {
    match args.get(arg) {
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(Some(value.clone())),
        Some(Value::Null) | None => Ok(std::env::var(env)
            .ok()
            .filter(|value| !value.trim().is_empty())),
        Some(_) => Err(CliError::invalid_input(format!(
            "argument '{arg}' must be a non-empty string"
        ))),
    }
}

/// Authorized context gathered from one opened Mind, plus the citations the reasoner may use.
#[derive(Clone, Debug)]
pub struct ContextBundle {
    pub frame: Value,
    pub recall: Value,
    pub search: Value,
    pub citations: Vec<Value>,
}

/// One synthesized answer: prose plus the citation ids the model actually cited.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Synthesis {
    pub answer: String,
    pub cited_ids: Vec<String>,
}

/// Bridges the tool handler to a reasoning backend; tests inject a deterministic stand-in.
pub trait Synthesizer: Send + Sync {
    fn synthesize(&self, question: &str, context: &ContextBundle) -> Result<Synthesis, SpiError>;
}

/// `agents-hub`-backed reasoning: one sandboxed StructuredShot turn per call, no session reuse.
pub struct AgentsHubReasoner {
    timeout: Duration,
}

impl Default for AgentsHubReasoner {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentsHubReasoner {
    pub fn new() -> Self {
        Self {
            timeout: DEFAULT_TIMEOUT,
        }
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self { timeout }
    }

    fn run_structured(
        &self,
        instructions: Option<&str>,
        prompt: &str,
        output_schema: Value,
    ) -> Result<Value, SpiError> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| SpiError::ReasonerFailed(format!("HARNESS_RUNTIME: {error}")))?;
        let cwd = std::env::current_dir()
            .map_err(|error| SpiError::ReasonerFailed(format!("HARNESS_CWD: {error}")))?;
        runtime.block_on(async {
            let hub = AgentsHub::new().with_cwd(cwd.clone());
            let handle = resolve_harness(&hub).await?;
            let options = SessionOptions::new(cwd)
                .with_profile(SessionProfile::StructuredShot)
                .with_timeout(Some(self.timeout));
            let task = StructuredShotTask::new(prompt, output_schema)
                .with_instructions(instructions.map(str::to_owned));
            let mut frames: Vec<TurnFrame> = Vec::new();
            hub.run_once(&handle, options, TurnRequest::StructuredShot(task), &mut frames)
                .await
                .map_err(refused_to_spi)?;
            let text: String = frames
                .iter()
                .filter_map(|frame| match frame {
                    TurnFrame::Text { delta } => Some(delta.as_str()),
                    _ => None,
                })
                .collect();
            if text.trim().is_empty() {
                return Err(SpiError::InvalidReasonerOutput(
                    "harness returned no structured output".to_owned(),
                ));
            }
            serde_json::from_str(&text).map_err(|error| {
                SpiError::InvalidReasonerOutput(format!(
                    "harness structured output is not valid JSON: {error}"
                ))
            })
        })
    }
}

fn refused_to_spi(refused: agents_hub::Refused) -> SpiError {
    SpiError::ReasonerFailed(format!("{}: {}", refused.code.as_str(), refused.message))
}

async fn resolve_harness(hub: &AgentsHub) -> Result<RuntimeHandle, SpiError> {
    if let Ok(explicit) = std::env::var(ENV_HARNESS) {
        let explicit = explicit.trim();
        if !explicit.is_empty() {
            let manifest = hub
                .manifest()
                .map_err(|error| SpiError::ReasonerFailed(format!("HARNESS_MANIFEST: {error}")))?;
            let entry = manifest
                .entries
                .iter()
                .find(|entry| entry.id == "omp")
                .ok_or_else(|| {
                    SpiError::ReasonerFailed(
                        "HARNESS_MANIFEST: built-in manifest has no omp entry".to_owned(),
                    )
                })?;
            let runtime =
                agents_hub::VerifiedRuntime::verify("omp".to_owned(), entry.bindings.clone(), None, explicit.as_ref())
                    .map_err(|error| {
                        SpiError::ReasonerFailed(format!(
                            "HARNESS_UNTRUSTED: {}: {}",
                            error.code.as_str(),
                            error.message
                        ))
                    })?;
            return Ok(hub.registry().issue(runtime));
        }
    }
    let manifest = hub
        .manifest()
        .map_err(|error| SpiError::ReasonerFailed(format!("HARNESS_MANIFEST: {error}")))?;
    let report = hub
        .discover_default()
        .await
        .map_err(|error| SpiError::ReasonerFailed(format!("HARNESS_DISCOVERY: {error}")))?;
    let verdicts = collapse_verdicts(&manifest, &report.candidates);
    for entry in &manifest.entries {
        if let Some(Discovered::Verified(handle)) = verdicts.get(&entry.id) {
            let supports = hub
                .supported_profiles(handle)
                .map(|profiles| profiles.contains(&SessionProfile::StructuredShot))
                .unwrap_or(false);
            if supports {
                return Ok(handle.clone());
            }
        }
    }
    Err(SpiError::ReasonerFailed(
        "HARNESS_UNAVAILABLE: no installed harness supports structured reasoning".to_owned(),
    ))
}

const SYNTH_SYSTEM_PROMPT: &str = "You answer questions about a Factory Mind strictly from the supplied citations. \
Reply with JSON only: {\"answer\": string, \"cited_ids\": [citation ids]}. \
Never invent facts or citation ids that are not present in the input. \
If the citations are insufficient, say so in answer and cite only what you rely on.";

#[async_trait]
impl Reasoner for AgentsHubReasoner {
    async fn reason_structured(
        &self,
        request: StructuredReasonRequest<'_>,
    ) -> Result<Value, SpiError> {
        let envelope = json!({
            "task_kind": request.task_kind,
            "user_payload": request.user_payload,
            "output_schema": request.output_schema,
        });
        let prompt = serde_json::to_string(&envelope)
            .map_err(|error| SpiError::InvalidInput(error.to_string()))?;
        let instructions = format!(
            "{}\n\nReply with one JSON value matching output_schema.",
            request.system_prompt
        );
        self.run_structured(Some(&instructions), &prompt, request.output_schema.clone())
    }
}

/// Builds the structured synthesis prompt payload from the authorized context.
/// Rules live under `frame.m1` / `frame.m1_proc`; `frame.m0` is only the Mind id.
pub fn synthesis_payload(question: &str, context: &ContextBundle) -> Value {
    let frame_rules = json!({
        "m1": context.frame.get("m1").cloned().unwrap_or(Value::Null),
        "m1_proc": context.frame.get("m1_proc").cloned().unwrap_or(Value::Null),
    });
    json!({
        "question": question,
        "frame_rules": frame_rules,
        "citations": context.citations,
    })
}

impl Synthesizer for AgentsHubReasoner {
    fn synthesize(&self, question: &str, context: &ContextBundle) -> Result<Synthesis, SpiError> {
        let schema = json!({
            "type": "object",
            "properties": {
                "answer": { "type": "string" },
                "cited_ids": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["answer", "cited_ids"],
            "additionalProperties": false
        });
        let payload = synthesis_payload(question, context);
        let prompt = serde_json::to_string(&payload)
            .map_err(|error| SpiError::InvalidInput(error.to_string()))?;
        let value = self.run_structured(Some(SYNTH_SYSTEM_PROMPT), &prompt, schema)?;
        parse_synthesis(&value)
    }
}

fn parse_synthesis(value: &Value) -> Result<Synthesis, SpiError> {
    let answer = value
        .get("answer")
        .and_then(Value::as_str)
        .filter(|answer| !answer.trim().is_empty())
        .ok_or_else(|| {
            SpiError::InvalidReasonerOutput("synthesis is missing a non-empty answer".to_owned())
        })?
        .to_owned();
    let cited_ids = value
        .get("cited_ids")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .ok_or_else(|| {
            SpiError::InvalidReasonerOutput("synthesis is missing cited_ids".to_owned())
        })?;
    Ok(Synthesis { answer, cited_ids })
}

fn spi_to_cli(error: SpiError) -> CliError {
    let (code, message) = match error {
        SpiError::ReasonerUnavailable => (
            "REASONER_UNAVAILABLE",
            "no agents-hub reasoner is available".to_owned(),
        ),
        SpiError::ReasonerFailed(message) => ("REASONER_FAILED", message),
        SpiError::InvalidReasonerOutput(message) => ("INVALID_REASONER_OUTPUT", message),
        other => ("REASONER_FAILED", other.to_string()),
    };
    CliError::new(code, message, None, EXIT_INTERNAL)
}

/// Runs one `factory_mind_ask` call: read env/args, open the Mind in `auto`, gather context,
/// synthesize, and close the Mind on every path.
pub fn run_factory_mind_ask(args: &Value, synth: &dyn Synthesizer) -> Result<Value, CliError> {
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|question| !question.is_empty())
        .ok_or_else(|| CliError::invalid_input("factory_mind_ask requires a non-empty question"))?
        .to_owned();
    let conn = Connection::resolve(args)?;
    let subject = match args.get("subject") {
        Some(Value::String(subject)) if !subject.trim().is_empty() => subject.clone(),
        Some(Value::Null) | None => format!("subj_{}", conn.mind_id),
        Some(_) => {
            return Err(CliError::invalid_input(
                "argument 'subject' must be a non-empty string",
            ));
        }
    };
    let config = conn.mind_config();
    let runtime = RuntimeComposition::default();
    let mind_id = config.mind_id.clone();
    let tenant = config.tenant.clone();

    block_on(Box::pin(async {
        let opened = open_mind_with(&config, &runtime).await?;
        let result = async {
            let frame_args = ops::build_frame_arguments(
                &opened.mind,
                FrameParams {
                    subject: &subject,
                    counterparty_id: "",
                    scene_ctx: "",
                    query: &question,
                    selection: json!({ "mode": "subject_all" }),
                    max_items: RECALL_MAX_ITEMS,
                    k: 10,
                    per_document_cap: 5,
                    budget: 2048,
                    min_reserve: 0,
                    now: None,
                    host_ext: None,
                    watermark: None,
                },
            )?;
            let frame = ops::frame(&opened.mind, frame_args, &runtime.providers).await?;
            let recall_context = ops::recall_context(
                &opened.mind,
                RecallContextParams {
                    recall: RecallParams {
                        subject: &subject,
                        selection: json!({ "mode": "subject_all" }),
                        max_items: RECALL_MAX_ITEMS,
                        max_bytes: None,
                        query: Some(&question),
                        cursor: None,
                    },
                    max_tokens: NonZeroUsize::new(RECALL_MAX_TOKENS)
                        .expect("RECALL_MAX_TOKENS is non-zero"),
                    knowledge_reserve: None,
                },
            )
            .await?;
            let search = ops::search(&opened.mind, &question, SEARCH_LIMIT).await?;
            let citations = collect_citations(&frame, &recall_context, &search);
            let context = ContextBundle {
                frame,
                recall: recall_context,
                search,
                citations,
            };
            let synthesis = synth.synthesize(&question, &context).map_err(spi_to_cli)?;
            let citations = resolve_cited(&context.citations, &synthesis.cited_ids);
            Ok(json!({
                "tool": TOOL_NAME,
                "question": question,
                "subject": subject,
                "tenant": tenant,
                "mind_id": mind_id,
                "mode": "auto",
                "opened_per_call": true,
                "closed": true,
                "answer": synthesis.answer,
                "citations": citations,
                "context_counts": {
                    "frame_citations": context.citations.iter().filter(|c| c.get("source").and_then(Value::as_str) == Some("frame")).count(),
                    "search_hits": context.search.get("hits").and_then(Value::as_array).map_or(0, Vec::len),
                },
            }))
        }
        .await;
        opened.close().await;
        result
    }))
}

fn resolve_cited(supplied: &[Value], cited_ids: &[String]) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in cited_ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        if let Some(found) = supplied
            .iter()
            .find(|citation| citation.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            out.push(found.clone());
        }
    }
    out
}

fn collect_citations(frame: &Value, recall: &Value, search: &Value) -> Vec<Value> {
    let mut citations = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |id: String, source: &str, value: Value, text: Option<String>| {
        if citations.len() >= MAX_CITATIONS || !seen.insert(id.clone()) {
            return;
        }
        let mut citation = json!({ "id": id, "source": source, "citation": value });
        if let Some(text) = text {
            citation["text"] = Value::String(text);
        }
        citations.push(citation);
    };

    for key in ["m1", "m1_proc"] {
        if let Some(rules) = frame.get(key).and_then(Value::as_array) {
            for rule in rules {
                let Some(entry_id) = rule.get("entry_id").and_then(Value::as_str) else {
                    continue;
                };
                let collection = rule
                    .get("collection")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let section = rule.get("section_id").and_then(Value::as_str);
                let id = knowledge_id(collection, entry_id, section);
                let text = rule.get("body").and_then(snippet);
                push(id, "frame", rule.clone(), text);
            }
        }
    }
    for key in ["m2", "fact_knowledge"] {
        if let Some(items) = frame.get(key).and_then(Value::as_array) {
            for item in items {
                match item.get("source").and_then(Value::as_str) {
                    Some("knowledge") => {
                        let entry_id = item
                            .get("entry_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let collection = item
                            .get("collection")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown");
                        let section = item.get("section_id").and_then(Value::as_str);
                        let id = knowledge_id(collection, entry_id, section);
                        push(id, "frame", item.clone(), None);
                    }
                    Some("memory") => {
                        let record_id = item
                            .get("record_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        if record_id.is_empty() {
                            continue;
                        }
                        let text = item.get("body").and_then(snippet);
                        push(
                            format!("memory:{record_id}"),
                            "frame",
                            item.clone(),
                            text,
                        );
                    }
                    _ => {}
                }
            }
        }
    }
    if let Some(records) = recall.get("records").and_then(Value::as_array) {
        for record in records {
            let Some(record_id) = record.get("record_id").and_then(Value::as_str) else {
                continue;
            };
            let text = record.get("content").and_then(snippet);
            push(
                format!("memory:{record_id}"),
                "recall",
                record.clone(),
                text,
            );
        }
    }
    if let Some(entries) = recall.get("knowledge").and_then(Value::as_array) {
        for entry in entries {
            let Some(entry_id) = entry.get("entry_id").and_then(Value::as_str) else {
                continue;
            };
            let id = knowledge_id("unknown", entry_id, None);
            push(id, "recall", entry.clone(), entry.get("body").and_then(snippet));
        }
    }
    if let Some(hits) = search.get("hits").and_then(Value::as_array) {
        for hit in hits {
            let Some(handle) = hit.get("handle") else {
                continue;
            };
            let entry_id = handle
                .get("document")
                .and_then(|doc| doc.get("entry_id"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if entry_id.is_empty() {
                continue;
            }
            let collection = handle
                .get("document")
                .and_then(|doc| doc.get("collection"))
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let section = handle.get("section").and_then(Value::as_str);
            let id = knowledge_id(collection, entry_id, section);
            push(id, "search", hit.clone(), None);
        }
    }
    citations
}

fn knowledge_id(collection: &str, entry_id: &str, section: Option<&str>) -> String {
    match section {
        Some(section) if !section.is_empty() => {
            format!("knowledge:{collection}:{entry_id}:{section}")
        }
        _ => format!("knowledge:{collection}:{entry_id}"),
    }
}

fn snippet(value: &Value) -> Option<String> {
    let raw = match value {
        Value::String(text) => text.clone(),
        Value::Object(map) => ["text", "summary", "description"]
            .iter()
            .find_map(|key| map.get(*key).and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| value.to_string()),
        Value::Null => return None,
        other => other.to_string(),
    };
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.chars().take(400).collect())
}

fn tool_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "question": {
                "type": "string",
                "description": "The question to answer from this Factory Mind's authorized context."
            },
            "subject": {
                "type": "string",
                "description": "Optional Mind subject; defaults to subj_<mind_id>."
            },
            "authority_root": {
                "type": "string",
                "description": "Optional authority root override (default: MINDCORE_AUTHORITY_ROOT)."
            },
            "tenant": {
                "type": "string",
                "description": "Optional tenant override (default: MINDCORE_TENANT)."
            },
            "mind_id": {
                "type": "string",
                "description": "Optional Mind id override (default: MINDCORE_MIND_ID)."
            },
            "principal_id": {
                "type": "string",
                "description": "Optional principal override (default: MINDCORE_PRINCIPAL_ID)."
            }
        },
        "required": ["question"],
        "additionalProperties": false
    })
}

/// Builds the composed Mindcore stdio MCP application exposing `factory_mind_ask`.
pub fn build_app(synthesizer: Arc<dyn Synthesizer>) -> MindcoreApp {
    let reasoner: Arc<dyn Reasoner> = Arc::new(AgentsHubReasoner::new());
    let handler = Arc::clone(&synthesizer);
    MindcoreCliBuilder::new()
        .server_name("mstar-factory-mind")
        .server_version(env!("CARGO_PKG_VERSION"))
        .mcp_command("mstar-factory-mind")
        .reasoner(reasoner)
        .skill_addendum(
            "## mstar-factory-mind\n\nUse `factory_mind_ask` to query one Factory Mind with citations. \
             Each call opens the Mind in `auto` mode and closes it before returning; pass the connection \
             through `MINDCORE_AUTHORITY_ROOT`, `MINDCORE_TENANT`, `MINDCORE_MIND_ID`, and \
             `MINDCORE_PRINCIPAL_ID`.",
        )
        .custom_tool(CustomTool::new(
            TOOL_NAME,
            "Ask one Factory Mind a question: opens the Mind per call in auto mode, gathers authorized \
             frame/recall/search context, synthesizes a cited answer through agents-hub, and closes it.",
            tool_schema(),
            move |args| run_factory_mind_ask(args, handler.as_ref()),
        ))
        .build()
}

/// Entry point used by `main.rs`.
pub fn default_app() -> MindcoreApp {
    build_app(Arc::new(AgentsHubReasoner::new()))
}

/// Initializes a Mind for tests and returns the init summary.
pub fn init_for_tests(conn: &Connection, subject: &str) -> Result<Value, CliError> {
    let connection = mindcore_cli::cli::ConnectionArgs {
        authority_root: Some(conn.authority_root.clone()),
        journal_dir: None,
        tenant: Some(conn.tenant.clone()),
        mind_id: Some(conn.mind_id.clone()),
        principal_id: Some(conn.principal_id.clone()),
        mode: mindcore_cli::cli::ModeArg::ReadWrite,
        json: true,
        allow_admin_writes: true,
    };
    block_on(Box::pin(ops::init(
        &connection,
        &RuntimeComposition::default(),
        ops::InitParams {
            display_name: None,
            subject,
            mode: "read_write",
            server_name: "mstar-factory-mind",
            command: "mstar-factory-mind",
        },
    )))
}
