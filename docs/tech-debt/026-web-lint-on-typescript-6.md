# TD-026: The web app lints through TypeScript 6

Status: Open
Found: 2027-01-02, in c01dd02 (no plan), when `dev` moved to the package versions on `main`

## Problem

In `apps/web`, `typescript` is an alias for `@typescript/typescript6`, and TypeScript 7 is
installed as `@typescript/native`. `bun run typecheck` runs 7, while ESLint and `next build` load
6, so two compilers have to agree. The script names 7's `tsc` by its path, because Bun 1.4.2, which
CI uses, doesn't link the command of an aliased package.

## Why it was left

`typescript-eslint` stops with "does not support TS 7.0" on anything newer than 6.0. This setup is
the one the TypeScript 7 announcement recommends until it does. `apps/api` lints with oxlint and
uses 7 only.

## Fix

When `typescript-eslint` supports TypeScript 7 (typescript-eslint issue 10940), set `typescript`
back to `^7`, remove `@typescript/native` and make the script `tsc --noEmit` again.
