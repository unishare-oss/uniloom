import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { apiError } from '@/http.js';
import * as documentService from '@/modules/documents/document.service.js';
import type { DocumentEdit } from '@/modules/documents/document.types.js';
import * as blockerService from '@/modules/items/blocker.service.js';
import * as checklistService from '@/modules/items/checklist.service.js';
import * as itemDocumentService from '@/modules/items/item-document.service.js';
import { createTicketDocumentSchema } from '@/modules/items/item.schema.js';
import * as itemService from '@/modules/items/item.service.js';
import type {
  DocumentKind,
  ItemKind,
  Priority,
} from '@/generated/prisma/enums.js';
import * as labelService from '@/modules/labels/label.service.js';
import * as memberService from '@/modules/members/member.service.js';
import * as projectService from '@/modules/projects/project.service.js';
import * as mcpRepo from './mcp.repository.js';
import type { Agent } from './mcp.types.js';
import {
  toCriteria,
  toDocumentConfirmation,
  toWebsiteUrl,
} from './mcp.utils.js';

/** A project's id from its key prefix, or the same 404 a non-member gets. */
const findProjectId = async (key: string) => {
  const id = await mcpRepo.findProjectIdByKey(key.trim().toUpperCase());
  if (!id) throw apiError(404, 'not_found', 'Project not found');
  return id;
};

/** An item's id from its key (TG-12), or 404. */
const findItemId = async (key: string) => {
  const match = key.trim().match(/^([A-Za-z]+)-(\d+)$/);
  const id = match
    ? await mcpRepo.findItemIdByKey(match[1].toUpperCase(), Number(match[2]))
    : undefined;
  if (!id) throw apiError(404, 'not_found', 'Item not found');
  return id;
};

/** Item keys (TG-3) for item ids, in the same order. */
const findKeys = async (ids: string[]) => {
  const keys = await mcpRepo.findItemKeys(ids);
  return ids.flatMap((id) => keys.find((row) => row.id === id)?.key ?? []);
};

/** The status, code and message of a refused service call, or the error itself if it is no refusal. */
const readRefusal = async (error: unknown) => {
  if (!(error instanceof HTTPException) || !error.res) throw error;
  const body = (await error.res.clone().json()) as {
    code: string;
    message: string;
  };
  return { status: error.status, code: body.code, message: body.message };
};

/**
 * The assignee as an agent writes it: `me`, `none` or a member's email. Returns the user
 * id, or null for `none`. An email that is no member's answers 400 `invalid_assignee`.
 */
const findAssigneeId = async (
  projectId: string,
  value: string,
  userId: string,
) => {
  const text = value.trim().toLowerCase();
  if (text === 'me') return userId;
  if (text === 'none') return null;
  const members = await memberService.listMembers(projectId, userId);
  const member = members.find((m) => m.email.toLowerCase() === text);
  if (!member)
    throw apiError(
      400,
      'invalid_assignee',
      'The assignee must be "me", "none" or the email of a project member',
    );
  return member.userId;
};

/** The project and its state with this name, case-insensitive, or 400 `invalid_state`. */
const findState = async (projectId: string, name: string, userId: string) => {
  const project = await projectService.getProject(projectId, userId);
  const wanted = name.trim().toLowerCase();
  const state = project.states.find((s) => s.name.toLowerCase() === wanted);
  if (!state)
    throw apiError(
      400,
      'invalid_state',
      `No state named "${name}": ${project.states.map((s) => s.name).join(', ')}`,
    );
  return { project, state };
};

/**
 * The projects the person belongs to: their role, the checklist limits, the agent switch and
 * whether GitHub moves merged tickets to Done.
 */
export const listProjects = async (userId: string) => {
  const projects = await projectService.listProjects(userId);
  return Promise.all(
    projects.map(async (project) => {
      const detail = await projectService.getProject(project.id, userId);
      return {
        url: toWebsiteUrl(`/p/${project.id}`),
        key: project.keyPrefix,
        name: project.name,
        mode: project.mode,
        role: detail.role,
        checklistMin: project.checklistMin,
        checklistMax: project.checklistMax,
        agentFullMove: project.agentFullMove,
        githubMovesDone: await itemService.githubMovesDone(project.id),
      };
    }),
  );
};

/** A project's slim item rows, filtered by state name, assignee and parent key. */
export const listItems = async (
  userId: string,
  input: {
    project: string;
    state?: string;
    assignee?: string;
    parent?: string;
  },
) => {
  const projectId = await findProjectId(input.project);
  const all = await itemService.listProjectItems(projectId, userId);
  let items = all;
  if (input.parent) {
    // Looked up among this project's items only, so a key from a private
    // project answers the same not_found as a key that doesn't exist.
    const parentKey = input.parent.trim().toUpperCase();
    const parent = items.find((item) => item.key === parentKey);
    if (!parent) throw apiError(404, 'not_found', 'Item not found');
    items = items.filter((item) => item.parentId === parent.id);
  }
  if (input.state) {
    const state = input.state.toLowerCase();
    items = items.filter((item) => item.state.name.toLowerCase() === state);
  }
  if (input.assignee) {
    const assigneeId = await findAssigneeId(projectId, input.assignee, userId);
    items = items.filter((item) => item.assigneeId === assigneeId);
  }
  const profiles = await mcpRepo.findAssigneeProfiles([
    ...new Set(
      items.flatMap((item) => (item.assigneeId ? [item.assigneeId] : [])),
    ),
  ]);
  return items.map((item) => {
    const profile = profiles.find((person) => person.id === item.assigneeId);
    return {
      key: item.key,
      kind: item.kind,
      title: item.title,
      state: item.state.name,
      priority: item.priority,
      parent: all.find((other) => other.id === item.parentId)?.key ?? null,
      assignee: profile ? { name: profile.name, email: profile.email } : null,
      canMove: item.canMove,
      labels: item.labels.map((label) => ({
        name: label.name,
        color: label.color,
      })),
      url: toWebsiteUrl(`/p/${projectId}/items/${item.id}`),
    };
  });
};

export const getItem = async (userId: string, key: string) => {
  const item = await itemService.getItem(await findItemId(key), userId);
  const [profile] = await mcpRepo.findAssigneeProfiles(
    item.assigneeId ? [item.assigneeId] : [],
  );
  const [parent] = await findKeys(item.parentId ? [item.parentId] : []);
  return {
    key: item.key,
    kind: item.kind,
    title: item.title,
    description: item.description,
    state: item.state.name,
    priority: item.priority,
    parent: parent ?? null,
    assignee: profile ? { name: profile.name, email: profile.email } : null,
    canMove: item.canMove,
    canEdit: item.canEdit,
    blockedBy: await findKeys(item.blockedBy),
    labels: item.labels.map((label) => ({
      name: label.name,
      color: label.color,
    })),
    checklist: toCriteria(item.checklist),
    related: item.related.map((document) => ({
      id: document.id,
      kind: document.kind,
      number: document.number,
      title: document.title,
      status: document.status,
      home: document.home,
      from: document.from,
    })),
    url: toWebsiteUrl(`/p/${item.projectId}/items/${item.id}`),
  };
};

/** A project's states in board order. */
export const listStates = async (userId: string, project: string) => {
  const detail = await projectService.getProject(
    await findProjectId(project),
    userId,
  );
  return detail.states;
};

export const listLabels = async (userId: string, project: string) => {
  return labelService.listLabels(await findProjectId(project), userId);
};

/** An item's done-when checklist, numbered from 1. */
export const getCriteria = async (userId: string, key: string) => {
  const item = await itemService.getItem(await findItemId(key), userId);
  return toCriteria(item.checklist);
};

/**
 * Creates an item (no `key`) or updates one (`key`), adds the `blockedBy` items as blockers,
 * then moves it when `state` is set. The state and the keys are checked first, so a refused
 * state or an unknown key leaves no half-saved item.
 */
export const saveItem = async (
  agent: Agent,
  input: {
    key?: string;
    project?: string;
    kind?: ItemKind;
    title?: string;
    description?: string;
    parent?: string;
    priority?: Priority;
    assignee?: string;
    state?: string;
    blockedBy?: string[];
  },
) => {
  const { userId } = agent;
  const itemId = input.key ? await findItemId(input.key) : null;
  if (!itemId && (!input.project || !input.kind || !input.title))
    throw apiError(
      400,
      'invalid_input',
      'Creating an item needs project, kind and title',
    );
  const existing = itemId ? await itemService.getItem(itemId, userId) : null;
  const projectId = existing
    ? existing.projectId
    : await findProjectId(input.project!);

  const target = input.state
    ? await findState(projectId, input.state, userId)
    : null;
  if (target)
    await itemService.checkAgentMove(
      target.project,
      existing ?? { id: null, kind: input.kind!, state: null, checklist: [] },
      target.state,
    );
  const parentId = input.parent ? await findItemId(input.parent) : undefined;
  const assigneeId =
    input.assignee === undefined
      ? undefined
      : await findAssigneeId(projectId, input.assignee, userId);
  // One entry per item: CC-3 and CC-03 are the same blocker.
  const blockers: { key: string; id: string }[] = [];
  for (const text of input.blockedBy ?? []) {
    const key = text.trim().toUpperCase();
    const blockerId = await findItemId(key);
    if (!blockers.some((blocker) => blocker.id === blockerId))
      blockers.push({ key, id: blockerId });
  }

  const fields = {
    title: input.title,
    description: input.description,
    parentId,
    priority: input.priority,
    assigneeId,
  };
  let id = itemId;
  let saved = '';
  if (!id) {
    const created = await itemService.createProjectItem(
      projectId,
      userId,
      { ...fields, kind: input.kind!, title: input.title! },
      agent,
    );
    id = created.id;
    saved = `${created.key} was created`;
  } else if (Object.values(fields).some((value) => value !== undefined)) {
    await itemService.updateProjectItem(id, userId, fields, agent);
    saved = `${input.key!.trim().toUpperCase()}'s changes are saved`;
  }
  // Blockers come before the move, so a refused move keeps them. Each is its own
  // transaction: when one is refused, say what was already saved, blockers included.
  if (blockers.length > 0) {
    const current = (await itemService.getItem(id, userId)).blockedBy;
    for (const blocker of blockers) {
      if (current.includes(blocker.id)) continue;
      try {
        await blockerService.addBlocker(id, userId, blocker.id);
      } catch (error) {
        const refusal = await readRefusal(error);
        throw apiError(
          refusal.status,
          refusal.code,
          saved
            ? `${saved}, but ${blocker.key} was not added as a blocker: ${refusal.message}`
            : refusal.message,
        );
      }
      saved = saved
        ? `${saved}, ${blocker.key} was added as a blocker`
        : `${blocker.key} was added as a blocker`;
    }
  }
  if (target) {
    // The move is its own transaction: when it fails after anything was saved, say what,
    // so the agent doesn't create the item again.
    try {
      await itemService.moveItem(id, userId, target.state.id, agent);
    } catch (error) {
      if (!saved) throw error;
      const refusal = await readRefusal(error);
      throw apiError(
        refusal.status,
        refusal.code,
        `${saved}, but it was not moved to ${target.state.name}: ${refusal.message}`,
      );
    }
  }
  const item = await itemService.getItem(id, userId);
  const [profile] = await mcpRepo.findAssigneeProfiles(
    item.assigneeId ? [item.assigneeId] : [],
  );
  const parent = item.parentId
    ? await itemService.getItem(item.parentId, userId)
    : null;
  return {
    key: item.key,
    title: item.title,
    state: item.state.name,
    priority: item.priority,
    assignee: profile ? { name: profile.name, email: profile.email } : null,
    parent: parent?.key ?? null,
    blockedBy: await findKeys(item.blockedBy),
    url: toWebsiteUrl(`/p/${item.projectId}/items/${item.id}`),
  };
};

/** Stops `key` waiting on `blocker`; answers the keys it still waits on. */
export const removeBlocker = async (
  agent: Agent,
  key: string,
  blocker: string,
) => {
  const itemId = await findItemId(key);
  await blockerService.removeBlocker(
    itemId,
    agent.userId,
    await findItemId(blocker),
  );
  const item = await itemService.getItem(itemId, agent.userId);
  return {
    key: item.key,
    blockedBy: await findKeys(item.blockedBy),
    url: toWebsiteUrl(`/p/${item.projectId}/items/${item.id}`),
  };
};

export const deleteItem = async (agent: Agent, key: string) => {
  await itemService.removeItem(await findItemId(key), agent.userId, agent);
  return { deleted: key.trim().toUpperCase() };
};

/** Replaces an item's checklist; answers the new list, numbered from 1. */
export const setCriteria = async (
  agent: Agent,
  key: string,
  texts: string[],
) => {
  const entries = await checklistService.replaceChecklist(
    await findItemId(key),
    agent.userId,
    texts,
    agent,
  );
  return toCriteria(entries);
};

/** Ticks one entry, picked by its number from get_criteria or by its exact text. */
export const checkCriterion = async (
  agent: Agent,
  key: string,
  which: number | string,
  evidence?: string | null,
) => {
  const itemId = await findItemId(key);
  const { checklist } = await itemService.getItem(itemId, agent.userId);
  // A string is the exact text; failing that, digits only ("2") count as the number.
  const number =
    typeof which === 'number' ? which : /^\d+$/.test(which) ? Number(which) : 0;
  const entry =
    typeof which === 'string' && checklist.some((row) => row.text === which)
      ? checklist.find((row) => row.text === which)
      : checklist[number - 1];
  if (!entry) throw apiError(404, 'not_found', 'Checklist entry not found');
  await checklistService.updateChecklistEntry(
    itemId,
    entry.id,
    agent.userId,
    { done: true, evidence },
    agent,
  );
  const updatedChecklist = (await itemService.getItem(itemId, agent.userId))
    .checklist;
  const criteria = toCriteria(updatedChecklist);
  const ticked =
    criteria[updatedChecklist.findIndex((row) => row.id === entry.id)];
  if (!ticked) throw apiError(404, 'not_found', 'Checklist entry not found');
  return {
    number: ticked.number,
    text: ticked.text,
    done: ticked.done,
    remaining: criteria.filter((c) => !c.done).map((c) => c.number),
  };
};

/** A Knowledge project's documents as slim rows, newest edit first. */
export const listDocuments = async (
  userId: string,
  input: {
    project: string;
    kind?: DocumentKind;
    query?: string;
    archived?: boolean;
  },
) => {
  const documents = await documentService.listDocuments(
    await findProjectId(input.project),
    userId,
    {
      kind: input.kind,
      q: input.query,
      archived: input.archived ? 'true' : 'false',
    },
  );
  return documents.map((document) => ({
    id: document.id,
    url: toWebsiteUrl(`/p/${document.projectId}/docs/${document.id}`),
    kind: document.kind,
    title: document.title,
    purpose: document.purpose,
    sourceProposalId: document.sourceProposalId,
    sourceProposal: document.sourceProposal && {
      ...document.sourceProposal,
      url: toWebsiteUrl(
        `/p/${document.projectId}/docs/${document.sourceProposal.id}`,
      ),
    },
    number: document.number,
    status: document.status,
    createdFrom: document.createdFrom?.key ?? null,
    archived: document.archivedAt !== null,
    updatedAt: document.updatedAt,
  }));
};

/** One document with its body. A malformed id is the same 404 as a missing one. */
export const getDocument = async (userId: string, id: string) => {
  if (!z.uuid().safeParse(id).success)
    throw apiError(404, 'not_found', 'Document not found');
  const document = await documentService.getDocument(id, userId);
  return {
    id: document.id,
    kind: document.kind,
    number: document.number,
    status: document.status,
    title: document.title,
    purpose: document.purpose,
    body: document.body,
    canEdit: document.canEdit,
    url: toWebsiteUrl(`/p/${document.projectId}/docs/${document.id}`),
    author: document.author?.name ?? null,
    createdFrom: document.createdFrom?.key ?? null,
    homeItem: document.homeItem?.key ?? null,
    fixedBy: document.fixedBy?.key ?? null,
    supersededBy: document.supersededBy && {
      id: document.supersededBy.id,
      title: document.supersededBy.title,
    },
    sourceProposal: document.sourceProposal && {
      id: document.sourceProposal.id,
      title: document.sourceProposal.title,
    },
    derivedSpecs: document.derivedSpecs.map((spec) => ({
      id: spec.id,
      title: spec.title,
    })),
    items: document.items.map((item) => ({
      key: item.key,
      title: item.title,
      state: item.state.name,
    })),
  };
};

/**
 * Creates a document (no `id`: from the project, or from a ticket) or edits one (`id`: title,
 * purpose, body). The services decide who may.
 */
export const saveDocument = async (
  agent: Agent,
  input: {
    id?: string;
    project?: string;
    kind?: DocumentKind;
    title?: string;
    purpose?: string;
    body?: string;
    sourceProposalId?: string | null;
    ticket?: string;
    status?: string;
  },
) => {
  const { userId } = agent;
  if (input.id !== undefined) {
    if (
      input.kind !== undefined ||
      input.ticket !== undefined ||
      input.status !== undefined
    )
      throw apiError(
        400,
        'invalid_input',
        'An existing document only takes title, purpose, body and sourceProposalId: its kind, ticket and status cannot be set',
      );
    if (!z.uuid().safeParse(input.id).success)
      throw apiError(404, 'not_found', 'Document not found');
    return toDocumentConfirmation(
      await documentService.updateDocumentById(input.id, userId, {
        title: input.title,
        purpose: input.purpose,
        body: input.body,
        sourceProposalId: input.sourceProposalId,
      }),
    );
  }
  if (input.status !== undefined)
    throw apiError(
      400,
      'invalid_input',
      'Statuses are for people on the website: leave status out',
    );
  if (!input.project || !input.kind || !input.title)
    throw apiError(
      400,
      'invalid_input',
      'Creating a document needs project, kind and title',
    );
  const fields = {
    title: input.title,
    purpose: input.purpose,
    body: input.body,
    sourceProposalId: input.sourceProposalId,
  };
  if (!input.ticket)
    return toDocumentConfirmation(
      await documentService.createDocument(
        await findProjectId(input.project),
        userId,
        { ...fields, kind: input.kind },
      ),
    );
  if (
    input.ticket.trim().split('-')[0].toUpperCase() !==
    input.project.trim().toUpperCase()
  )
    throw apiError(
      400,
      'invalid_input',
      `The ticket ${input.ticket} is not in project ${input.project}`,
    );
  const kind = createTicketDocumentSchema.shape.kind.safeParse(input.kind);
  if (!kind.success)
    throw apiError(
      400,
      'invalid_input',
      'From a ticket the kind is SPEC, REFERENCE, ADR or TECH_DEBT',
    );
  return toDocumentConfirmation(
    await itemDocumentService.createTicketDocument(
      await findItemId(input.ticket),
      userId,
      {
        ...fields,
        kind: kind.data,
      },
    ),
  );
};

/** Replaces parts of a document's body; the document service decides who may. */
export const editDocument = async (
  agent: Agent,
  input: { id: string; edits: DocumentEdit[] },
) => {
  if (!z.uuid().safeParse(input.id).success)
    throw apiError(404, 'not_found', 'Document not found');
  return toDocumentConfirmation(
    await documentService.editDocumentBody(input.id, agent.userId, input.edits),
  );
};

/** Link an existing Knowledge document using the website's ticket edit rules. */
export const linkDocument = async (agent: Agent, key: string, id: string) => {
  if (!z.uuid().safeParse(id).success)
    throw apiError(404, 'not_found', 'Document not found');
  const item = await itemDocumentService.linkDocument(
    await findItemId(key),
    agent.userId,
    id,
  );
  return {
    key: item.key,
    documentId: id,
    linked: true,
    url: toWebsiteUrl(`/p/${item.projectId}/items/${item.id}`),
  };
};

export const unlinkDocument = async (agent: Agent, key: string, id: string) => {
  if (!z.uuid().safeParse(id).success)
    throw apiError(404, 'not_found', 'Document not found');
  const itemId = await findItemId(key);
  await itemDocumentService.unlinkDocument(itemId, agent.userId, id);
  const item = await itemService.getItem(itemId, agent.userId);
  return {
    key: item.key,
    documentId: id,
    linked: false,
    url: toWebsiteUrl(`/p/${item.projectId}/items/${item.id}`),
  };
};
