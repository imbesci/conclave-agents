# Working in conclave-agents

What runs the agents: their definitions, the run itself and the workflows around it. How it works is in the [README](README.md); this file is how to write code here.

## The rules

These rules are required for every change, whether a person or an agent makes it. Someone who has never seen this repo should find the right file from the folder names and understand it in one read.

**Files and folders**

- One file does one job, and its name says which. If you need "and" to describe it, split it.
- Aim for under 300 lines. Split a file before it reaches 500. Tests may be a little longer.
- Group by what the product does (`approvals/`, `documents/`), not by kind of code. When a folder has more than about 12 files, give the topics inside it folders of their own.
- Use plain, specific names. Never `utils`, `misc`, `common`, `helpers2`, `part1` or `new_`, and no abbreviation the product itself doesn't use.
- Import from the file that defines the thing. No re-export files and no compatibility aliases; when something moves, update every caller in the same change.

**Functions**

- One function is one step. Aim for under 40 lines, and split it before it reaches 100. `packages/harness/test/house-rules` fails at 100. Tests are not counted.
- A long job reads as a short list of named steps. Return early instead of nesting.
- State that several steps need is one named object, not ten parameters that travel together.
- Name each shared shape once and import it. Don't write the same type out twice.

**Comments**

- Don't write comments. Make the name or the structure say it instead.
- The exceptions are lines a tool reads (`// @ts-expect-error`) and configuration files.

**Changes**

- Tidying and changing behaviour are separate commits. A tidying commit changes no result, message, route, log event or stored value.
- Leave no dead code, unused options or commented-out lines.
- Fix the rule break you touch; don't copy it because the file next door does it.
- When a file moves or is renamed, correct the README and this file in the same change.

## Where things go

| Path | What belongs there |
| --- | --- |
| `packages/agent-defs/src/` | Who the agents are: roles, instructions, which tools they get |
| `packages/harness/src/run/` | One run from start to finish. `run-harness.ts` lists the stages and each stage has its own file |
| `packages/harness/src/extension/` | The tools and hooks an agent gets, including handing work to a subagent |
| `packages/harness/src/core/` | Calls to core (`client/`) and what they return (`records/`) |
| `packages/harness/src/<topic>/` | Models, memory, tool search, questions, compaction and so on |
| `packages/harness/eval/` | Measuring how well agents choose tools |
| `services/worker/src/` | Temporal workflows and activities |
| `services/api/src/` | The API that starts and steers runs |
| `packages/harness/test/`, `services/*/test/` | Tests, in folders named like the source |

## TypeScript

- Strict TypeScript, run directly by Node, so an import has its `.ts` ending. Prettier with 110 columns.
- Files are kebab-case and named after what they do (`root-conversation.ts`, not `helpers.ts`).
- More than four parameters means one object with a named type. A run's shared state is `Assignment`, `OpenRun`, `RunConversation` or `AnsweredRun` from `run/state.ts`, depending on how far the run is. Take the smallest one that has what you need.
- What core returns is a named type in `core/records/`.
- No `any`. Narrow an unknown value where it comes in.

## Rules of this repo

- **Workflows replay.** Temporal runs a workflow's code again from its history, so a change to what it does, or in which order, breaks runs in progress. Put such a change behind `patched(...)`, test it with a recorded history, and keep clocks, randomness and network calls in activities.
- `workflows.ts`, `activities.ts`, the worker's `index.ts` and the packages' `index.ts` are entry points, and the only files that re-export.
- A tool may be run again after a crash. It remembers what it did with `api.memo` and checkpoints, and the names of those are stored data: don't rename them.
- What an agent reads (instructions, tool descriptions, refusals) is behaviour. Don't reword it while tidying.

## Tests

- Vitest. Use the stand-ins in `packages/harness/test/fakes` instead of writing new ones.
- A test passes alone and in any order, and never calls a real model.

## Before you say it is done

```bash
pnpm install --frozen-lockfile
pnpm format
pnpm typecheck
pnpm test   # needs the Temporal CLI
```

All of it must pass. If something can't be run, say so.
