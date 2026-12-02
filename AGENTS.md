# Agent Guide — @icodenet/eval-dashboards

Instructions for coding agents working in this repository.

## Mission

This package is the **NYC/Istanbul-style reporting layer for agent/LLM evals**:

1. Runners emit a versioned JSON artifact (`eval-report/v1`).
2. This package validates, reports, gates, histories, and publishes.
3. The long-term product is the **shared schema + taxonomy**, not only HTML chrome.

Read before large changes:

- `docs/artifact-format.md` — contract
- `docs/taxonomy.md` — what makes a report complete
- `docs/ARCHITECTURE.md` — module structure

## Non-negotiables

- **Runner-agnostic core.** No dependency on a single eval harness, LLM vendor, or cloud.
- **Artifact-first.** Prefer improving the contract and emitters over one-off dashboard hacks.
- **Do not break `eval-report/v1` lightly.** Prefer additive optional fields; new `schemaVersion` only for breaking changes.
- **Escape all user/model text in HTML.** No raw interpolation of inputs, outputs, or judge reasoning.
- **Offline by default.** Static reports must work without a server.
- **Honest claims.** Describe a feature as done only when code + tests exist.

## Taxonomy (always prefer these fields)

When emitting or documenting artifacts, prefer taxonomy-complete rows/suites:

| Area | Prefer |
|------|--------|
| Row | `kind`, `severity`, `category`, stable `id`, evidence fields appropriate to kind |
| Agent | `toolCalls` / turns, `agentVersion`, `promptVersion` |
| LLM judge | `judgeModel`, `judgeVerdict`, `judgeReasoning`, `axisScores` |
| Suite | `riskArea`, `datasetVersion`, `rubricVersion`, `gate.mode`, graders |
| Cross-run | baseline compatibility, stable ids for new/persistent failures |

Minimal `{ id, suite, passed }` is valid but incomplete. Teach completeness via examples, lint, and UI cues.

## Repo map

```text
src/
  cli/          CLI entry and commands
  config/       config loading
  gates/        quality gates
  history/      trends / comparison
  io/           artifact discovery and load
  model/        eval-report types and validation
  publish/      publish adapters
  reporters/    text, json, markdown, html
  utils/
docs/           product + contract docs
examples/       runnable emitters and CI snippets
test/           vitest tests
```

## Engineering norms

- **Language:** TypeScript, Node `>=20`, ESM.
- **Package manager:** pnpm.
- **Test:** `pnpm test` (vitest). Prefer focused tests next to behaviour you change.
- **Build:** `pnpm build` (tsup). **Check:** `pnpm check` when available.
- **CLI:** keep exit codes meaningful (`0` pass, `1` gates failed, `2` invalid config/artifact, `3` no reports) unless docs say otherwise.
- **Examples must stay runnable.** If you change the artifact shape, update examples and tests together.

## Completion checks (mandatory)

Before marking work complete, run `pnpm check` and the checks in `docs/commit-quality.md`.
Always include raw GitHub Actions log verification for workflows touched by your change; do not rely only on green status badges.

## How to take work

1. Pick one focused issue.
2. Prefer taxonomy completeness (schema, `docs/taxonomy.md`, `init` fixtures, HTML cues) over decorative features.
3. Implement with tests.
4. Preserve the portable offline core. Do not build a new eval harness.

## Safe change patterns

| Task | Approach |
|------|----------|
| New optional artifact field | Add to model + schema docs + example; keep optional; validate leniently |
| New reporter | Follow existing reporter interface; consume normalized report context |
| New gate | Config + CLI flag + tests; document in `docs/gates.md` |
| HTML change | Taxonomy-aware grouping/cues over decorative charts |
| Publish adapter | dry-run first; never log secrets |

## Do not

- Rename the package or CLI without an explicit human decision.
- Commit secrets, tokens, or real production eval payloads with PII.
- Describe work as complete without tests.
- Add heavy UI frameworks if static HTML already meets the need.
- Couple core to Azure/GitHub APIs beyond publish adapters.

## Plain English

Use everyday language in PR titles, descriptions and replies, documentation,
CLI and UI messages, and progress updates. Start with the person's problem and
one concrete example before technical detail. Explain a necessary technical
term when it first appears; keep exact field and command names where they are
needed to use the change. Before publishing or merging, read the wording as
someone who has not seen the chat. They should understand what went wrong,
what changes and how to use it. Passing a template check does not prove this.

## Writing pull requests

- Use `.github/pull_request_template.md` for every PR description.
- Write in simple English for a reviewer who has not read the chat. Explain the problem, show the same example before and after, include observed evidence, and give the everyday workflow.
- Distinguish test results from benchmarks and code inspection. State when a baseline or measurement was not run; never invent evidence.
- Improve the versioned template when reviewer feedback reveals a clearer approach. Keep it proportionate to the change rather than adding boilerplate by default.

- `lint-description` checks the seven template sections and requires content. Renovate uses the same structure; CodeRabbit summaries belong in review comments. Passing structure does not prove clear wording or valid evidence.

## Delivery loop

- Requirements accumulate: keep docs, schema and examples in sync, use simple
  English and the PR template, and run the completion checks for
  implementation, review fixes and integration changes alike.
- Finish one focused task, verify it, raise a PR, then monitor checks and
  review comments through completion. Opening a PR does not finish the task.
- Refresh the PR head, base, CI, reviews and discussion before each pass. Work
  conflicts first, active review findings next, and CI failures after that.
- Reproduce valid review findings, make the smallest correct fix, run required
  checks, and push. Reply on the original thread with the fix commit and
  evidence, then resolve it. For invalid findings, reply with the concrete
  reason before resolving. Never resolve an unaddressed issue to clear a badge.
- Read actual failing logs; inspect raw logs for workflows touched by the
  change. A skipped check is not passing evidence. Do not weaken checks to get
  a green result.
- Merge when the current head is mergeable, applicable checks pass, and no
  actionable review comments or change requests remain. Releases follow
  `docs/npm-publishing.md`.

## Useful commands

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm build
pnpm dev -- help
pnpm example:llm-agent-report   # if script exists
```
