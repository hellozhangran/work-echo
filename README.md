# work-echo

**A local-first work-memory agent for developers.** It ingests the traces you leave while coding with AI assistants (Claude Code / Codex sessions, git commits), distills them into dated *activities*, and answers questions like *"what did I do on billing last week?"* — with citations back to the underlying sessions.

[中文说明](./README.zh-CN.md)

Everything runs on your machine: SQLite for storage, a hand-written agent loop, optional local embeddings via Ollama. The only thing that leaves your machine is the prompt sent to the chat model you configure.

![Chat: the agent searches, reads, and answers with citations](./docs/assets/chat.png)

| Answer with citations | Timeline of distilled activities | Step-by-step trace of a run |
| --- | --- | --- |
| ![Answer](./docs/assets/answer.png) | ![Timeline](./docs/assets/timeline.png) | ![Trace](./docs/assets/trace.png) |

<sub>Screenshots show the bundled synthetic demo data.</sub>

## Why this exists

When most of your code is written with an AI pair, the volume goes up and your recall goes down. A week later you can't say what you shipped, why a decision was made, or how that bug was fixed. The raw material is already on disk — session logs and commits — it just isn't queryable.

work-echo is also a deliberately complete reference for **agent engineering done by hand**: no agent framework, every production concern implemented and tested in the open.

## What's inside

| Concern | What is implemented | Where |
| --- | --- | --- |
| **Agent loop** | Hand-written `while` loop over a model-call layer; tool calling with schema validation; streaming | `src/agent/loop.ts` |
| **Guardrails** | Budgets on steps / tokens / cost with a graceful "wrap-up answer"; duplicate-call loop detection; retries with backoff; abort | `src/agent/loop.ts` |
| **Durability** | Every step is persisted; a killed run resumes from the last completed step | `resumeRun`, [ADR 0004](./docs/design/decisions/0004-work-memory-agent-handwritten-loop.md) |
| **Human-in-the-loop** | Write tools pause the run at a *persisted checkpoint* (`waiting_approval`); approve / edit / reject later — even after a restart — and the run continues | [ADR 0010](./docs/design/decisions/0010-hitl-persistent-checkpoint.md) |
| **Memory** | Session history with summarisation, in-run tool-result trimming, long-term user memory injected into the system prompt (writes need approval) | `src/memory/`, `src/agent/tools/` |
| **Retrieval** | SQLite FTS5 with CJK bigram segmentation + local vector search (sqlite-vec, Ollama embeddings), fused with RRF; degrades to keyword-only when Ollama is down | `src/retrieval/` |
| **Grounding** | Answers cite activities as `[[act:id]]`; citations are validated against what the tools actually returned in this session | `src/agent/citations.ts` |
| **MCP** | The same read-only tools exposed over stdio to Claude Code / Cursor / Claude Desktop | `src/mcp/` |
| **Streaming API** | Local HTTP + SSE with a "snapshot + deltas" protocol so clients can reconnect at any time | `src/server/`, [API](./docs/design/api.md) |
| **Evals** | Synthetic demo dataset; retrieval metrics gated in CI; end-to-end runs with deterministic checks; an LLM judge that is itself calibrated against labelled samples; run-to-run comparison | `src/evals/`, [evals/README.md](./evals/README.md) |
| **Ingest pipeline** | File cursors, settle-then-refine, tiered refinement with a daily backfill budget, failure backoff | `src/ingest/` |
| **Web UI** | React + Vite: chat with live tool steps and citations, timeline, trace viewer, memory, status. English / Chinese | `web/` |

## Architecture

```mermaid
flowchart TB
  subgraph Clients
    W[Web UI]
    CLI[CLI]
    X[Claude Code / Cursor]
  end
  S[HTTP + SSE server]
  MCP[MCP server · stdio]
  subgraph Agent
    L[agent loop<br/>budgets · retries · resume · approvals]
    T[tools]
    M[memory]
  end
  IDX[retrieval<br/>FTS5 + vectors · RRF]
  DB[(SQLite<br/>raw records · activities · runs · memories)]
  subgraph Ingest
    C[collectors<br/>Claude Code · Codex · git] --> F[refiner<br/>LLM or rule fallback]
  end
  E[evals]
  W --> S --> L
  CLI --> L
  X --> MCP --> T
  L --> T
  L --> M
  T --> IDX --> DB
  T --> DB
  M --> DB
  F --> DB
  E -.-> L
  E -.-> IDX
```

Layers depend strictly downward; the loop only talks to tool interfaces and never to SQL, and the web UI, CLI and MCP server all sit on the same tools. Full write-up: [docs/design/architecture.md](./docs/design/architecture.md). Decisions are recorded as [ADRs](./docs/design/decisions/).

## Try it in two minutes (demo data, no personal data needed)

Requirements: Node ≥ 20, pnpm.

```bash
pnpm install
pnpm build

pnpm cli demo init                              # loads a synthetic dataset into ~/.wecho-demo
WECHO_DATA_DIR=~/.wecho-demo pnpm cli serve     # open http://127.0.0.1:4319
```

Browsing and search work without any API key. To ask questions, put a key in `.env` first:

```bash
cp .env.example .env        # set DEEPSEEK_API_KEY or ANTHROPIC_API_KEY
WECHO_DATA_DIR=~/.wecho-demo pnpm cli ask "What happened with the duplicate refund bug?"
```

The demo dataset is entirely fictional: four made-up projects, 26 sessions over three weeks, in a mix of English and Chinese. For a guided tour, see the [5-minute demo walkthrough](./docs/guides/demo-walkthrough.md).

## Use it on your own work

```bash
pnpm cli setup      # one-off backfill: collects ~90 days of sessions and your own git commits
                    # (repos are discovered from session paths), shows a cost estimate
                    # before refining the most recent 7 days with an LLM; older history is
                    # indexed with a free rule-based summary and upgraded in the background
pnpm cli serve      # keeps up with new sessions; refines a session once it has been idle for 30 min
pnpm cli status     # data freshness, pending work, today's spend
pnpm cli ask "what did I ship last week?"
```

Data lives in `~/.wecho/`. Only commits authored by you are collected — message and file stats, never diffs; turn it off with `sources.git.enabled: false` in `~/.wecho/config.json`. See the [getting-started guide](./docs/guides/getting-started.md) (Chinese) for every command and config key.

### Optional: semantic search

```bash
ollama pull qwen3-embedding:0.6b    # ~640 MB, runs locally
pnpm cli index
```

With embeddings available, retrieval becomes keyword + vector with reciprocal-rank fusion — paraphrases and cross-language queries start to hit. Without Ollama everything still works on keyword search alone.

### Optional: use it from Claude Code / Cursor (MCP)

```bash
claude mcp add wecho -- node /absolute/path/to/work-echo/dist/index.js mcp
```

Five read-only tools (`search_activities`, `list_activities`, `get_activity`, `read_raw`, `list_projects`) — the same ones the built-in agent uses. The MCP server never calls an LLM and cannot modify your data.

## Evals

```bash
pnpm cli eval --retrieval-only                  # no LLM calls, deterministic; also runs in `pnpm check`
pnpm cli eval --max-cost 0.5                    # end-to-end: runs the real agent on every case
pnpm cli eval --judge --max-cost 0.5            # adds an LLM judge (faithfulness, relevance, negatives, language)
pnpm cli eval judge-check                       # how often the judge agrees with human labels
pnpm cli eval compare previous latest           # what changed between two runs
```

Measured on the bundled demo set (32 retrieval cases, 21 end-to-end cases; answers by `deepseek-v4-pro`). The set is small and keyword-friendly, so treat these as a regression baseline rather than a claim about real-world quality:

| | Recall@1 | Recall@5 | MRR |
| --- | --- | --- | --- |
| Keyword (FTS5) | 0.81 | 0.94 | 0.93 |
| Hybrid (FTS5 + vectors, RRF) | 0.88 | 1.00 | 0.98 |

End-to-end with keyword retrieval, 21 / 21 cases pass the deterministic checks in the latest runs, at roughly $0.02–0.03 per full run. With hybrid retrieval the two recorded runs scored 20 / 21 (one upstream error, one "not in the data" case) — vector candidates add some noise for out-of-corpus questions, which is recorded as an open item rather than tuned away. Results vary between runs; the eval reports record model, prompt version, retriever and git commit so that runs can be compared.

Two things the evals caught that would otherwise have shipped:

- The model occasionally copied the single-bracket id format from tool output, so a correct answer had no recognised citations. Fixed in the parser, not the prompt.
- English questions were being answered in Chinese because the stored activities are Chinese. The judge measured it (≈ 52–62 % language match), a deterministic language directive fixed it (95–100 %), and the before/after is in [spec 0016](./docs/specs/0016-llm-judge/design.md).

## Privacy

- Sessions, activities, memories, traces and eval reports stay in the local data directory. Nothing in this repository is real data ([ADR 0008](./docs/design/decisions/0008-data-privacy-local-only.md)).
- The server binds to `127.0.0.1` only and rejects cross-site requests.
- What does leave the machine: prompts to the chat / batch model you configure (session excerpts during refinement; retrieved activities and your memories when answering).

## Development

```bash
pnpm check      # lint (Biome) + typecheck + tests (Vitest); includes the retrieval eval gate
pnpm dev:web    # Vite dev server for the UI (run `pnpm cli serve` in another terminal)
```

TypeScript (strict, ESM), SQLite via better-sqlite3, Hono, React. Model calls go through [pi-ai](https://github.com/earendil-works/pi) as a thin provider layer; the agent loop itself is written by hand.

The repository is developed spec-first: each feature has `requirements → design → tasks` under [docs/specs/](./docs/specs/), including what was measured during acceptance and where the implementation deviated from the plan.

## Status

Feature-complete for the planned P0 / P1 scope; see the [roadmap](./docs/product/roadmap.md). Known limitations are tracked in the [backlog](./docs/work/backlog.md). Interface text is bilingual; most design documents are in Chinese.
