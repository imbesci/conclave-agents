# conclave-agents

The agents namespace of Conclave, in TypeScript: [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable)
harnesses that run each task's agents, supervised by Temporal, reaching data only through MCP with a fresh task
token per call.

```
edge ──POST /v1/runs──▶ agents-api ──▶ core: create task (pinned to the space's epoch)
                             │
                             └──▶ Temporal: workflow conclave-task-<id>
                                      loop: activate ──▶ worker: open the task's Pi storage under a lease,
                                            │                 run until answered or everything is asleep
                                            └─ asleep? wait (no worker held) for a decision or the next Pi deadline
                                      finish ──▶ core: deliver (flow check, then the space or the requester)
```

## Layout

| Path | What it is |
|---|---|
| `packages/agent-defs` | Agents as code: `lead`, the generic `subagent` it delegates to, and roles such as `researcher` for playbooks, with tools, delegates, instructions and turn limits; registered with core at worker start |
| `packages/harness` | The Conclave extension for Pi Durable, the MCP bridge, models, leases and fencing, the run loop, the OpenTelemetry adapter |
| `services/worker` | The Temporal workflow (`agentTask`), activities, and the worker process |
| `services/api` | The agents API the edge calls |
| `deploy/helm/conclave-agents` | Worker and API Deployments, the EFS volume for task storage, default-deny network policy |

## How it works

**One task, one Pi storage.** Each root task gets a JSONL storage directory (EFS on AWS). Subagents live in the same
storage as conversations owned by the `delegate` call. Pi Durable allows one writer per storage, so an activation
first takes a lease in Postgres; a fencing wrapper refuses every commit once the lease may have passed to another
worker, so a paused or partitioned worker fails instead of corrupting the history.

**Tools are MCP calls with a token each.** Every tool an MCP server declares becomes a Pi tool (`store1__search`).
A call mints a five-minute token from the broker for exactly that tool and this conversation's Conclave task, opens a
connection with it, calls, and closes. The result's `_meta.conclave` labels and artifacts are recorded in the
conversation; core's read log is the record delivery and flow checks trust. Calls are replay-safe: reads are, and
writes are idempotent at the server.

**Approvals hold no process.** When `actions.email_send` answers `approval_required`, the call records which Pi task
waits on which approval, then parks on a signal keyed by the approval id. The activation ends ("asleep"), and the
workflow waits. When the requester decides in the edge, core records it and the edge calls
`POST /v1/approvals/{id}/decided`; the API reads the decision from core (it never trusts the caller), signals the
workflow, and the next activation delivers the Pi signal. The call wakes, makes the same request, and the server
sends or refuses.

**Delegation never widens.** `delegate(title, task, seed_paths?, allowed_tools?, model_tier?)` creates a child Conclave
task for a generic `subagent`, a child conversation owned by the call, and parks until the child's answer settles. The
subagent gets the lead's whole scope, or the part of it `allowed_tools` names (core intersects both; naming a
tool the lead doesn't have starts nothing and tells the lead so), and the lead's model, or the specialist one with `model_tier: "fast"`. `seed_paths` tells it which of the lead's sandbox files to copy
first. Shortly before its turns run out it is told to finish and answer. A subagent's labels always come
back to the lead. Its files come back only if it finished; otherwise the lead is told they were withheld. Each subagent
has its own sandbox, copies files from the lead's with `sandbox.seed_from_parent`, and can't delegate further. At most
`CONCLAVE_MAX_CONCURRENT_SUBAGENTS` (3 by default) of them work at once in a run; the others wait their turn, and one that has
nothing to do but wait for an approval lets the next go ahead. The count is part of the stored history, so it survives a restart.

**Stopped tasks stop.** If the broker refuses a token because the task was cancelled or its epoch revoked, the tool
result tells the model to finish and ends the round.

**Restarts and outages.** A worker that shuts down closes its harnesses without aborting them, and Temporal gives each
run to another worker, which carries on from the stored history. Only a cancel somebody asked for ends a run. A run
doesn't start while a data server it may use is unreachable: it tries again for about ten minutes, then says so. If core
refuses an answer for good, the task ends as failed; if core can't be reached for hours, core's own job for lost runs
ends it.

**Telemetry.** Pi Durable's spans (submit, task phases) and the bridge's spans (`execute_tool store1.search` with
task, role, label count and status) go to OpenTelemetry in one trace per input, which is what the task "maze" view
draws. Attributes carry ids and metadata only, never content.

## Models

`CONCLAVE_MODEL_PROVIDER=bedrock` uses Claude on Amazon Bedrock (`CONCLAVE_MODEL_ID`, default
`us.anthropic.claude-sonnet-5-5`) with the pod's role. The default, `scripted`, is a planner that searches every data
tool it has, emails when asked, and answers from what it found, so the stack runs end to end without a model. It says
so in every answer, and the example charts and files it makes are titled "DEMO DATA, not real figures". Tests script exact turns with pi-ai's faux provider.

Which models people and agents may use is set in Admin → Platform: up to 10 per provider, served by core with each run's
settings. `GET /v1/models` returns the list for the provider in use and `POST /v1/runs` refuses any other `model_id`.
`CONCLAVE_MODEL_ID` and `CONCLAVE_SPECIALIST_MODEL_ID` name the defaults where the admin page leaves them blank; a default
in force can always be used. A queued background run whose model was turned off since uses the default model.

## Run

```sh
pnpm install
pnpm test                      # harness tests, and the workflow against a Temporal dev server if `temporal` is installed
pnpm typecheck
```

Against a running stack (conclave-platform's `make up` starts everything):

```sh
temporal server start-dev &
pnpm worker                    # registers agent definitions, then runs workflows
PORT=8401 pnpm api
```

Environment: `CONCLAVE_SESSION_URL`, `CONCLAVE_BROKER_URL`, `CONCLAVE_MCP_SERVERS` (`name=url,...`), `CONCLAVE_AGENTS_DB_URL`,
`TEMPORAL_ADDRESS`, `CONCLAVE_HARNESS_DIR`, `CONCLAVE_MODEL_PROVIDER`, `CONCLAVE_MODEL_ID`, `OTEL_EXPORTER_OTLP_ENDPOINT`.

Node 22.18+ runs the TypeScript sources directly, so there is no build step; CI type-checks with `tsc`.
