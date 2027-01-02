# TD-025: Queries and migrations still run on Prisma 7

Status: Open
Found: 2027-01-02, in c01dd02 (no plan), when `dev` moved to the package versions on `main`

## Problem

`prisma` is version 8, but the API still uses the Prisma 7 client (`@prisma/client` 7.10) and
the Prisma 7 CLI (`prisma7`, from `@prisma/prisma7`). Prisma 8 has no `@prisma/client` and no
`prisma generate`: queries use a new API and migrations a new format, so nothing uses the
version 8 CLI yet. Plain `prisma migrate` and `prisma generate` fail with `CLI.V7_COMMAND`.

## Why it was left

Prisma's own upgrade guide starts this way, with both versions on one database. Finishing it
means rewriting every repository, the seed and the tests, replacing Better Auth's Prisma
adapter, and signing every existing database, production included. It also replaces
[ADR-0002](../adr/0002-prisma-over-drizzle.md)'s Prisma 7 choice. That is a feature of its own.

## Fix

Follow https://www.prisma.io/docs/guides/upgrade-prisma-orm/postgresql-incremental from phase 2,
one module at a time. Until then run `bun run db:generate`, `db:migrate` and `db:deploy`, which
call `prisma7`.
