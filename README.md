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

Writing code here? Follow [AGENTS.md](AGENTS.md).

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

**Tools are found by need, name or domain.** A conversation starts with the common tools, the ways into the firm's data
among them (`EAGER_LEAD_TOOLS`). The others are named in its prompt, by domain, and `tool_search` (`packages/harness/src/tool-search`) loads
them: by what the work is, by exact names, or a domain at a time. It ranks by a tool's name, description and parameters
and by the description an admin wrote of its connector (their guidance, if they wrote no description), so a vendor's "List records" is found by "vendor invoices" if the
connector's description says invoices. It also says when the right tool is there already, and lists the domains when
nothing matches. A tool that a skill's instructions name (`store1.get`, `store1__get` or `store1.*`) loads with the skill,
and one that a subagent's brief names is there when it starts. A connector that needs the person's own account and has
none is named in the prompt with what to do about it. Each search is a step of the run, with its words and what it loaded.
`packages/harness/test/tool-choice/tool-discovery.test.ts` holds requests and the tools they must find, over what the real servers say of their tools:
run `packages/harness/test/catalog/export.py` after a description changed in conclave-data or conclave-sandbox. The search matches words, in
English as the descriptions are, not meanings: what it can't match, the model picks from the names in its prompt.
`pnpm tool-report [days]` prints which searches missed and which loaded tools were used, in people's own words.
`pnpm eval:tools` asks a real model a set of requests and checks which tools it calls; it costs money.

**Approvals hold no process.** When `actions.email_send` answers `approval_required`, the call records which Pi task
waits on which approval, then parks on a signal keyed by the approval id. The activation ends ("asleep"), and the
workflow waits. When the requester decides in the edge, core records it and the edge calls
`POST /v1/approvals/{id}/decided`; the API reads the decision from core (it never trusts the caller), signals the
workflow, and the next activation delivers the Pi signal. The call wakes, makes the same request, and the server
sends or refuses.

**Questions wait the same way, with a signal of their own.** A lead can ask the people in its room with one tool,
`questions.ask`: nine kinds of question behind one `kind` field, checked by core, which tells the model what to correct.
It is offered only when `POST /v1/runs` said `can_ask` (the edge does for messages written in the web app) and core
agrees; never to subagents, nor to background runs, workflows and scheduled playbooks (`unattended`), which are told to
assume and to list their assumptions. The
call names its question by its Pi task id and a hash of its arguments, so a rerun after a restart finds the same
question. It then sleeps until core has settled it, for at most three days, and the time asleep doesn't count towards the
run's limit. Core keeps every settled question on a list until this service confirms that the workflow has been told. The
launcher reads that list every 1.5 s, and `POST /v1/questions/{id}/answered` only saves that wait, so an answer given
while this service was away still arrives. The signal says no more than that the question is settled: the call reads the
outcome from core. A message sent to a waiting run (`/steer`) is offered to core first; if it settles the question, the
run gets it as the answer. When nobody answers, the run goes on with the recommended answer, or fails with the question as
the reason when there was none. An answer approves nothing.

**Delegation never widens.** `delegate(title, task, …)` creates a child Conclave task for a generic `subagent`, a child
conversation owned by the call, and parks until the child's answer settles. The subagent gets the lead's whole scope, or
the part of it `allowed_tools` names (core intersects both; naming a tool the lead doesn't have starts nothing and tells
the lead so). `seed_paths` tells it which of the lead's sandbox files to copy first. A subagent's labels always come back
to the lead. Its files come back if it finished or merely ran out of turns; otherwise the lead is told they were withheld.
Each subagent has its own sandbox, copies files from the lead's with `sandbox.seed_from_parent`, and can't delegate further.
At most `max_concurrent_subagents` of the runtime config, else `CONCLAVE_MAX_CONCURRENT_SUBAGENTS` (3 by default), work at
once in a run; the others wait their turn, and one that has nothing to do but wait for an approval lets the next go ahead.
The count is part of the stored history, so it survives a restart.

**A lead suggests, the harness decides.** Everything else a lead may ask for is optional and held to what the run allows
(`packages/harness/src/delegation`); a value that isn't allowed is replaced and noted, never an error:

| Parameter | Default | Held to |
|---|---|---|
| `effort` low, medium, high | the person's level, else `subagent_thinking_level`, else medium | the person's level if they set one, and what the model supports |
| `size` small, medium, large: 12, 25, 40 turns | medium | `max_subagent_turns`, else 40 |
| `model` | the lead's | the enabled pool, listed in the tool's description |
| `preload_tools` | what the lead has loaded with `tool_search`, and what `task` names | the subagent's scope |
| `deliverables` | none | 20 file names |

Each result ends with a `<subagent_status>`: turns used, time, effort and model, the files exported, the deliverables that
are missing, and notes. A subagent is reminded of missing deliverables before its turns run out, and one it saved but never
exported is exported for it when it ends. With `continue` a lead gives a finished subagent a follow-up, in a copy of its
conversation and with its task, tools and sandbox; with `sandbox.copy_from_subagent` it takes a file out of that sandbox.
Both work until the lead's own answer is finished. `model_tier: "fast"`, which `model` replaced, is still accepted.

**Stopped tasks stop.** If the broker refuses a token because the task was cancelled or its epoch revoked, the tool
result tells the model to finish and ends the round.
The API also looks every 15 s for open workflows whose run was stopped in core, tells them again, and ends those that
haven't ended by themselves 45 s after the stop: their worker is gone, or their agent hangs. An agent that hangs and
ignores this still takes up its place in the worker until that call returns or the worker restarts.

**Core's long jobs have a workflow each.** Approvals in stages (features, calculators), answer checks, review grids and
monitor checks live in core's database. `supervisor.ts` reads the open ones from `GET /v1/supervised` every 2 s and sees
to it that each has its workflow, so one that failed to start, or was lost, is started again. An approval's workflow
reminds, applies, expires and reverts; every other job has a `superviseJob` workflow, which asks core for the next step
(`/tend`) and waits as long as core says. Core decides everything; the workflows only keep time and try again.

**Widgets are read without a model.** `POST /v1/widgets/refresh {viewer}` reads the data behind one person's board again
(`widgets.ts`). Core says which widgets are due and opens a short task in that person's own workspace that may use
`store1.query` and nothing else; each read takes a token from the broker like any tool call, four at a time, and core stores
the answers. A preview is read the same way and stored nowhere.

**Schedules and answers don't get lost.** A scheduled playbook that finds its room full waits up to three hours for a
place. A finished answer is delivered to core for up to a day, however often core refuses.

**Changing a workflow.** Runs that wait at that moment go on with the new code. `services/worker/test/histories` holds
recordings of earlier versions, and `replay.test.ts` replays them. If it fails, guard the change with `patched(...)`.
After a change, add a recording with `record-histories.ts`; never replace the old ones.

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
Once a provider is chosen there, nothing outside its list is listed or run: a blank specialist model is the lead model,
and a default or a queued run's model that is off or malformed gives way to an enabled one. A run fails, and says why,
when there is none, or when the provider refuses the model. `unavailable` in `GET /v1/models` names the malformed ids.

On Bedrock a model is an ID, also one pi-ai's catalog doesn't have, or the ARN of a foundation model, inference profile,
application inference profile, provisioned model or custom model deployment (`packages/harness/src/models/bedrock/ids.ts`). An ARN is called in its
own region. For an ARN that doesn't say its model, an admin can add the base model. Without that, and for a model the
catalog doesn't have, there is no thinking, no images, at most 4,096 tokens an answer, and no price, so its spend shows as 0.

`CONCLAVE_MODEL_ID` and `CONCLAVE_SPECIALIST_MODEL_ID` name the defaults only while no provider is chosen there, and can
always be used then. `CONCLAVE_TITLE_MODEL_ID` names the model for session titles, if it is one of the enabled ones.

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
