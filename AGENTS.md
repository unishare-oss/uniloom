# Uniloom Repository Guide

## Scope

This file applies to the whole repository. Read the closer guide when working in
`apps/api` or `apps/web`. Keep instructions in exactly these three `AGENTS.md` files
unless the project grows enough to need another scope.

## Folder Structure

```text
uniloom/
├── apps/
│   ├── api/             # Hono API on Bun, Prisma schema and migrations
│   └── web/             # Next.js App Router application
├── skill/               # Agent skill files (SKILL.md, DESIGN.md, ARCH-REVIEW.md, SPEC-REVIEW.md, ...), written after the MCP server
├── docs/                # Plans, ADRs and tech debt (see docs/README.md)
├── .github/workflows/   # CI, image builds, release (see README.md)
├── docker-compose.yml   # Docker: PostgreSQL, migrations, API and web
├── MVP.md               # Product spec and build order
├── SETUP.md             # Local setup from scratch (Windows, macOS, Linux)
└── AGENTS.md            # Repository-wide instructions
```

This is a Bun workspace. Use the root `package.json` scripts and the committed Bun
lockfile. Keep API implementation in `apps/api` and browser UI in `apps/web`. Share
contracts only when both workspaces actually need them.

## Working Rules

- Do not create a git commit or push changes unless the user explicitly asks.
- Do not credit Claude or any other AI tool as an author or contributor: no
  `Co-Authored-By` trailers in commits and no "Generated with" lines in PRs.
- Write commit messages as Conventional Commits (`feat(api): ...`, `fix(web): ...`,
  `chore: ...`); commitlint rejects others, and semantic-release versions from them.
- Branch from `dev` and open pull requests into `dev`. `main` is for releases.
- Preserve unrelated local changes. Do not add secrets or print `.env` values.
- Follow the nearest app guide and existing code patterns. Prefer direct, readable
  changes over speculative layers.
- Keep it simple. Don't over-engineer: pick the plainest way the language, framework
  or library already offers (e.g. Hono's `app.get('/path', handler)`), and avoid clever
  abstractions, factories, generics or wrappers that a reader has to decode. If the
  simple way and the fancy way both work, use the simple way.
- Write functions as arrow functions (`const name = () => {}`), never `function name()`.
  Lint enforces it (`func-style`, `prefer-arrow-callback`).
- Make code reusable only when it repeats: once something is written the same way three
  times, extract a shared function or component. Not before.
- Don't write your own functions that take another function as a parameter (callbacks,
  `withX(fn)` wrappers, higher-order helpers) unless I explicitly ask. Write the steps
  in order in one function, so it reads top to bottom. Passing a callback to a library
  (`.map`, event handlers, `prisma.$transaction(async (tx) => ...)`) is fine.
- `MVP.md` is the spec. Build in the order of its §14 and do not pull later slices
  forward.
- The API owns Uniloom data, authorization and the workflow rules. The website and the
  MCP server call the same rule checks; never duplicate a rule in the web app.
- For database work, follow `README.md`: day-to-day team work uses PostgreSQL in
  Docker on the Oracle VM, reached over Tailscale
  (`oracle.tailcb9a25.ts.net:5434`). A fresh setup instead follows `SETUP.md`,
  which runs both databases locally. Do not start a local database by default
  outside `SETUP.md`.

## Independent review

When a subagent finishes implementing a plan, run the `code-reviewer` agent
(`.claude/agents/code-reviewer.md`) on its work. Give it the base branch to diff against
and the plan's path, nothing about how or why it was built. Fix minor findings you agree
with and rerun the checks; stop and tell me about any critical finding before going on.
Report its verdict and every finding (fixed or not, and why), critical ones first.

Otherwise, don't run a review yourself: I run the `code-reviewer` or another reviewer such
as Codex when I want one, or ask you to, and the same steps apply.

## Reporting finished work

When you finish implementing something, end with a summary that always includes:

- **Architecture decisions:** each decision made, and who made it (the user, you, or
  both), e.g. "you chose soft delete for items; I kept the membership check in services".
- **Trade-offs:** what each decision gives up, and what was left out on purpose.
- **What was built, by priority:** group the list into P0 (the feature can't be used
  without it), P1 (needed soon, but the main flow works without it) and P2 (safety net or
  rarely used), with one line on why each sits where it does:
  - backend: every new or changed endpoint (method, path, who may call it) with a
    one-line description and its main error codes;
  - frontend: every new or changed page or feature (route, what the user sees and can do);
  - which ones to build on next (e.g. which the web app or MCP tools need first).
- **Features and dependencies:** every feature the work adds (there can be more than
  one), each with:
  - **depends on:** the existing code it calls or reads (modules, shared functions,
    tables, rules), e.g. `items.moveItemBySystem`, `members.requireRole`, `activity`;
  - **changes:** the existing code it edits, or that now calls into it;
  - **review depth:** **deep** when it touches existing shared code (uniAuth sign-in,
    membership and role checks, workflow rules and gates, item moves, existing tables or
    a migration that changes rows), **skim** when it is new and self-contained (a new
    module, new tables only, UI behind a new route). Say why in one line.

  A short text or Mermaid diagram per feature is enough. Then name the **most important
  part to review**, the one where a mistake costs the most, as a `file:line` link with one
  line on why, so I know where to read closely first.

- **Status:** checks run and their results, what is committed or pushed, and anything
  still open.
- **Proof per done-when item:** each done-when item of the plan, with the test or check
  that proves it. Flag any item proved only by hand or not at all.
- **Try it yourself:** three to five steps to see the feature working in the app.
- **Look here:** the few risky spots (uniAuth sign-in, membership and role checks,
  workflow rules and gates, soft delete, migrations), as `file:line` links.
- **Changed from the plan:** each small change recorded in the plan's Changes, and each
  critical change I approved, or "none".
- **New dependencies, environment variables, schema or migration changes**, or "none".
- **Rules bent:** any exception to these guides and any tech debt added in
  `docs/tech-debt/`, or "none".
- **Not tested or unsure:** said plainly, or "none".
- **Review:** the reviewer's verdict and findings, as Independent review requires.

## Checks

Run the checks relevant to changed files. Root commands are `bun run lint`,
`bun run typecheck`, `bun run test`, and `bun run build`.

## Tracking: `docs/`

There is no issue tracker. Plans, ADRs and tech debt are Markdown files in `docs/`;
`docs/README.md` has the formats.

Flow for a plan: Aligning → Ready → In Progress → Blocked → In Review → Done → Canceled.

Rules:

- Ask me to confirm the scope before you write a new plan.
- Keep each plan small: at most 6 done-when items. If a feature I propose needs more,
  don't squeeze it into one plan: propose splitting it into two or three smaller
  features, each its own plan, and let me confirm the split. One big plan makes an AI
  agent lose track and invent things.
- Write the plan in `docs/plans/` before any code: scope, a done-when checklist of 3 to
  6 items derived from the spec (no generic items), and a design with the meaningful
  functions, what each does and why, and Mermaid flows.
- Do not start code until I set the plan to Ready. Editing a Ready plan's design sends it
  back to Aligning.
- When building shows a Ready plan should change:
  - **Critical change: stop and ask me first.** A change is critical when it touches a
    done-when item or the scope; an ADR or another decision I made; uniAuth sign-in,
    membership or role checks, or a workflow rule or gate; the Prisma schema or a
    migration that changes existing rows; the API contract (routes, the envelope, error
    `code`s) or an MCP tool's inputs, outputs or rules; what users see or can do; or a
    new dependency or service. If I agree, update the design and the plan goes back to
    Aligning for me to set Ready again.
  - **Small change: do it yourself.** Internal names, file layout, splitting a
    function, an extra check or test, clearer error wording, layout details that don't
    change what users can do. Don't edit the design; record each one under planned vs
    actual in the plan's Changes.
  - **When unsure, treat it as critical.**
- Tick each item the moment it is met. Do not wait for the end.
- Every item must be ticked before In Review. If you cannot finish without me, set
  Blocked and write the reason in the plan.
- I review all code. Never set a plan to Done. Stop at In Review.
- When you finish, fill in Changes: commits, what changed and how, planned vs actual.
- Write an ADR in `docs/adr/` when a choice outlives one slice, as Proposed. I accept
  it. Reference ADRs from plans instead of repeating the reasoning.
- When you take a shortcut or find a problem you are not fixing now, add a file to
  `docs/tech-debt/` and mention it in the plan.
- A plan that adds a rule also adds its cases to the seed (`apps/api/scripts/seed.ts`),
  with item titles that say what to try and what should happen.
