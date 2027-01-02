import { prisma } from '@/db/prisma.js';
import type { Prisma } from '@/generated/prisma/client.js';
import type { ItemKind, Priority } from '@/generated/prisma/enums.js';

const itemView = {
  project: {
    select: {
      keyPrefix: true,
      mode: true,
      checklistRequired: true,
      checklistMin: true,
      checklistMax: true,
      selfClaimAllowed: true,
      agentFullMove: true,
    },
  },
  state: { select: { id: true, name: true, key: true, category: true } },
  blockedBy: { select: { blockerId: true } },
  checklist: { orderBy: { position: 'asc' } },
  labels: {
    select: { label: { select: { id: true, name: true, color: true } } },
    orderBy: { label: { name: 'asc' } },
  },
} as const;

// Deleted items (deletedAt set) are kept in the table but never returned: every lookup
// below filters them out, so nothing outside this file has to remember.

export const findItem = async (id: string) => {
  return prisma.item.findFirst({
    where: { id, deletedAt: null },
    include: itemView,
  });
};

/** A deleted item: the one lookup that sees them, for restoring. */
export const findDeletedItem = (id: string) => {
  return prisma.item.findFirst({
    where: { id, deletedAt: { not: null } },
    include: itemView,
  });
};

/** The project's trash: deleted items, most recently deleted first. */
export const listDeletedItems = (projectId: string) => {
  return prisma.item.findMany({
    where: { projectId, deletedAt: { not: null } },
    orderBy: { deletedAt: 'desc' },
    include: itemView,
  });
};

export const restoreItem = (tx: Prisma.TransactionClient, id: string) => {
  return tx.item.update({
    where: { id },
    data: { deletedAt: null },
    include: itemView,
  });
};

export const listItems = (projectId: string) => {
  return prisma.item.findMany({
    where: { projectId, deletedAt: null },
    orderBy: { number: 'asc' },
    include: itemView,
  });
};

/** Takes the project's next number and creates the item. Call it in a transaction. */
export const createItem = async (
  tx: Prisma.TransactionClient,
  data: {
    projectId: string;
    kind: ItemKind;
    title: string;
    description?: string;
    stateId: string;
    priority?: Priority;
    assigneeId?: string | null;
    parentId?: string | null;
    createdById: string;
  },
) => {
  // The update locks the project row, so concurrent creates get distinct numbers.
  const { nextItemNumber } = await tx.project.update({
    where: { id: data.projectId },
    data: { nextItemNumber: { increment: 1 } },
    select: { nextItemNumber: true },
  });
  return tx.item.create({
    data: { ...data, number: nextItemNumber - 1 },
    include: itemView,
  });
};

export const updateItem = (
  tx: Prisma.TransactionClient,
  id: string,
  data: {
    title?: string;
    description?: string;
    priority?: Priority;
    assigneeId?: string | null;
    stateId?: string;
    parentId?: string | null;
  },
) => {
  return tx.item.update({ where: { id }, data, include: itemView });
};

/** The names of the users with these ids, for the history of an assignee change. */
export const findUserNames = (ids: string[]) => {
  return prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
};

/** The labels with these ids, whatever project they belong to. */
export const findLabels = (ids: string[]) => {
  return prisma.label.findMany({ where: { id: { in: ids } } });
};

/** Replaces the item's labels with `labelIds`. Call it with the item locked. */
export const setLabels = async (
  tx: Prisma.TransactionClient,
  itemId: string,
  labelIds: string[],
) => {
  await tx.itemLabel.deleteMany({ where: { itemId } });
  await tx.itemLabel.createMany({
    data: labelIds.map((labelId) => ({ itemId, labelId })),
  });
};

/** The live item's kind and state, for the parent of an item that just moved. */
export const findParent = (tx: Prisma.TransactionClient, id: string) => {
  return tx.item.findFirst({
    where: { id, deletedAt: null },
    select: { kind: true, state: { select: { category: true } } },
  });
};

/** A parent's live children with their state category. */
export const findChildren = (
  tx: Prisma.TransactionClient,
  parentId: string,
) => {
  return tx.item.findMany({
    where: { parentId, deletedAt: null },
    select: { state: { select: { category: true } } },
  });
};

/** The project's first Done state: where a finished feature goes. */
export const findFirstDoneState = (
  tx: Prisma.TransactionClient,
  projectId: string,
) => {
  return tx.state.findFirstOrThrow({
    where: { projectId, category: 'DONE' },
    orderBy: { position: 'asc' },
  });
};

/** Soft delete: marks the item deleted and removes its blocked-by links, together. */
export const deleteItem = async (tx: Prisma.TransactionClient, id: string) => {
  await tx.itemBlock.deleteMany({
    where: { OR: [{ blockedId: id }, { blockerId: id }] },
  });
  await tx.item.update({ where: { id }, data: { deletedAt: new Date() } });
};

export const countChildren = (id: string) => {
  return prisma.item.count({ where: { parentId: id, deletedAt: null } });
};

export const findState = (id: string) => {
  return prisma.state.findUnique({ where: { id } });
};

/** The state inside a transaction, for a move made without a user. */
export const findStateInTransaction = (
  tx: Prisma.TransactionClient,
  id: string,
) => {
  return tx.state.findUniqueOrThrow({ where: { id } });
};

/** The first column on the board: where a new item starts. */
export const findFirstState = (projectId: string) => {
  return prisma.state.findFirstOrThrow({
    where: { projectId },
    orderBy: { position: 'asc' },
  });
};

/**
 * Locks the item row until the transaction ends, so concurrent checklist changes on it
 * run one at a time. Call it first, before reading the entries you change.
 */
export const lockItem = (tx: Prisma.TransactionClient, itemId: string) => {
  return tx.$queryRaw`SELECT 1 FROM "item" WHERE "id" = ${itemId}::uuid FOR UPDATE`;
};

/** The item's checklist entries, in order. */
export const findChecklist = (tx: Prisma.TransactionClient, itemId: string) => {
  return tx.checklistEntry.findMany({
    where: { itemId },
    orderBy: { position: 'asc' },
  });
};

/** Re-read the source state and assignee after acquiring the move lock. */
export const findItemForMove = (tx: Prisma.TransactionClient, id: string) => {
  return tx.item.findFirst({
    where: { id, deletedAt: null },
    include: itemView,
  });
};

/**
 * Whether GitHub moves this project's merged tickets to Done: "Move to Done when merged" is on and
 * a mapped repository is still connected. `findDoneCandidates` (`github.repository.ts`) checks the
 * same for GitHub's own move: change both together. Guided is checked only here, because GitHub
 * moves tickets only from In Review, which Standard projects don't have.
 */
export const hasDoneOnMerge = async (
  projectId: string,
  db: Prisma.TransactionClient = prisma,
) => {
  const count = await db.project.count({
    where: {
      id: projectId,
      deletedAt: null,
      mode: 'GUIDED',
      doneOnMerge: true,
      repositories: {
        some: {
          repository: { removedAt: null, installation: { deletedAt: null } },
        },
      },
    },
  });
  return count > 0;
};
