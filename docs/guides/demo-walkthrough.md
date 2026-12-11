# Demo walkthrough (5 minutes)

A script for showing work-echo live — what to run, what to point at, and the design questions it tends to raise.
Everything here uses the bundled synthetic dataset; nothing personal appears on screen.

## Setup (before the call)

```bash
pnpm install && pnpm build
pnpm cli demo init --dir /tmp/wecho-demo          # synthetic data, shifted so the latest activity is "yesterday"
export WECHO_DATA_DIR=/tmp/wecho-demo
pnpm cli serve                                     # http://127.0.0.1:4319 — needs a chat-model key in .env to answer questions
```

Switch the UI to **EN** (top right). Keep a second terminal open with the same `WECHO_DATA_DIR`.

## The five minutes

**1. The problem (20 s).** "Most of my code is now written with an AI pair. A week later I can't say what I shipped or how a bug was fixed. The raw material is already on disk — session logs and commits. This turns it into a memory I can query."

**2. Timeline (30 s).** Open *Timeline*. Each row is an *activity*: an LLM-distilled summary of one coding session, with the original turns kept underneath. Click one to show summary → full detail → raw turns. Point: raw and refined layers are both kept, so summaries can be regenerated when the prompt or model changes.

**3. Ask a question (90 s).** In *Chat*: `What happened with the duplicate refund bug, and how was it fixed?`

While it streams, narrate what is on screen:
- the tool calls appear as they happen (`search_activities` → `get_activity`), each with arguments, hit count and latency;
- the answer carries numbered citations; click one — the side panel shows the activity it came from;
- the footer shows steps, tokens and cost for this run.

Then: `Did I ever work on a GraphQL gateway?` — it says it found nothing rather than inventing something. Citations are validated: an id that never appeared in a tool result for this session is stripped from the answer.

**4. Trace (40 s).** Open the trace link under the answer. Every model call and tool call is a persisted step with tokens, latency and cost. "This table is not a log — it is the state the loop resumes from. Kill the process mid-run and `wecho ask --resume <runId>` continues from the last completed step."

**5. Human-in-the-loop (60 s).** In a new chat: `From now on, write my weekly summaries grouped by project.`

The agent proposes saving a long-term memory and the run **stops** — an approval card appears. Edit the text, save, and the run continues. Point: the pause is a persisted checkpoint, not a promise held in memory. Restart `serve` while the card is showing and it is still there; `wecho approve <runId>` from the terminal works too.

**6. Evals (60 s).** In the terminal:

```bash
pnpm cli eval --retrieval-only        # deterministic, no LLM, runs in CI as a regression gate
pnpm cli eval compare previous latest # if two reports exist: metric deltas and flipped cases
```

"Retrieval has a CI gate. End-to-end runs the real loop on 21 cases with deterministic checks; an LLM judge adds faithfulness / relevance / language scores, and the judge itself is checked against human-labelled samples. The judge is how I found that English questions were being answered in Chinese — language match went from about 52–62 % to 95–100 % after a one-line deterministic fix."

**7. Close (20 s).** Same tools are exposed over MCP, so Claude Code or Cursor can query this memory directly. Everything stays local except the prompt to the chat model.

## If there is more time

- **Budget guardrail**: set `"agent": { "maxSteps": 2 }` in the data directory's `config.json`, ask a broad question, and show the run ending as `budget_exceeded` with a wrap-up answer that says what it could not check.
- **Hybrid retrieval**: with Ollama running, `pnpm cli eval --retrieval-only --retriever keyword` vs `--retriever hybrid`.
- **MCP**: `claude mcp add wecho -- node <repo>/dist/index.js mcp`, then ask Claude Code about past work.

## Design questions and where the answers live

| Question | Short answer | Read more |
| --- | --- | --- |
| Why write the loop by hand instead of using a framework? | The loop is one file; the hard parts (budgets, resumability, approvals, event protocol) are exactly what frameworks hide. A model-call library handles providers and streaming. | [ADR 0004](../design/decisions/0004-work-memory-agent-handwritten-loop.md) |
| How does resume work? | Each model / tool step is written before the next begins. On resume, messages are rebuilt from steps; tool calls without a result are re-executed (read-only tools are safe to replay; writes carry an idempotency key). | [spec 0009](../specs/0009-agent-loop/design.md) |
| How is the approval pause implemented? | The run is marked `waiting_approval`, the request is stored, and the loop returns. The decision is written to the same row and the run goes through the normal resume path. No in-memory waiters. | [ADR 0010](../design/decisions/0010-hitl-persistent-checkpoint.md) |
| What stops runaway cost? | Per-run limits on model calls, tokens and dollars; a duplicate-call detector (2nd identical call is refused, 3rd stops tool use); a final tool-less answer instead of an error. Ingest has its own daily backfill budget. | [spec 0009](../specs/0009-agent-loop/design.md), [spec 0007](../specs/0007-ingest-service/design.md) |
| How do you keep context small? | Session history carries only question + final answer per run, summarised past a threshold; old tool results inside a long run are trimmed in the prompt but kept in storage. | [spec 0009 §7](../specs/0009-agent-loop/design.md) |
| Why FTS *and* vectors? | Keyword search nails ids, names and dates; vectors catch paraphrase and cross-language queries. Fused by rank (RRF), so score scales do not matter. Exact vector scan — a few thousand rows do not need an ANN index. | [ADR 0006](../design/decisions/0006-retrieval-fts5-embedding-rrf.md), [spec 0014](../specs/0014-hybrid-retrieval/design.md) |
| How do clients survive reconnects? | Every SSE connection starts with a full snapshot of the run, then deltas. No event-id replay needed. | [ADR 0005](../design/decisions/0005-service-and-event-protocol.md) |
| How do you know a prompt change did not make things worse? | Deterministic pass/fail per case (reproducible, gateable), plus judge scores as extra signal; reports record model, prompt version, retriever and commit and can be diffed. | [spec 0012](../specs/0012-evals/design.md), [spec 0016](../specs/0016-llm-judge/design.md) |
| What are the known weak spots? | Small, keyword-friendly eval set; judge calibrated on only 20 samples from the same vendor as the answering model; vector candidates add noise on out-of-corpus questions; tested on one chat model. | [backlog](../work/backlog.md) |
