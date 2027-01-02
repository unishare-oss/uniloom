import { HTTPException } from 'hono/http-exception';
import { prisma } from '@/db/prisma.js';
import { MCP_RESOURCE, startTestApi, read } from './support/test-app.js';

const freshPrefix = () =>
  Array.from({ length: 5 }, () =>
    String.fromCharCode(65 + Math.floor(Math.random() * 26)),
  ).join('');

describe('mcp write tools (e2e)', () => {
  let api: Awaited<ReturnType<typeof startTestApi>>;

  beforeAll(async () => {
    api = await startTestApi();
  });

  afterAll(async () => {
    await prisma.project.deleteMany({
      where: {
        members: {
          some: { user: { email: { endsWith: `@${api.emailDomain}` } } },
        },
      },
    });
    await prisma.user.deleteMany({
      where: { email: { endsWith: `@${api.emailDomain}` } },
    });
    await prisma.$disconnect();
    await api?.close();
  });

  /** Calls a tool through /mcp; returns whether it failed and its text. */
  const tool = async (
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const res = await api.call('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return { isError: result.isError === true, text: result.content[0].text };
  };

  /** A tool call that must succeed; returns its parsed answer. */
  const ok = async (
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const result = await tool(token, name, args);
    expect(result).toMatchObject({ isError: false });
    return JSON.parse(result.text);
  };

  const agentToken = (sub: string) =>
    api.uniauth.signAgentToken(sub, MCP_RESOURCE, {
      client_name: 'Claude Code',
    });

  /** A project with an owner and a Member, each with an agent token. */
  const setup = async (mode: 'GUIDED' | 'STANDARD' = 'GUIDED') => {
    const owner = await api.signInReady();
    const member = await api.signInReady();
    const keyPrefix = freshPrefix();
    const { id } = (await read(
      await api.send('POST', '/api/projects', owner.cookie, {
        name: 'W',
        keyPrefix,
        mode,
      }),
    )) as { id: string };
    expect(
      (
        await api.send('POST', `/api/projects/${id}/members`, owner.cookie, {
          email: member.profile.email,
          role: 'MEMBER',
        })
      ).status,
    ).toBe(201);
    return {
      id,
      keyPrefix,
      owner,
      member,
      ownerToken: await agentToken(owner.profile.sub),
      memberToken: await agentToken(member.profile.sub),
    };
  };

  /** A feature and a slice under it, made through the tool. */
  const withSlice = async () => {
    const w = await setup();
    const feature = await ok(w.ownerToken, 'save_item', {
      project: w.keyPrefix,
      kind: 'FEATURE',
      title: 'Feature',
    });
    const slice = await ok(w.ownerToken, 'save_item', {
      project: w.keyPrefix,
      kind: 'SLICE',
      title: 'Slice',
      parent: feature.key,
    });
    return { ...w, feature, slice };
  };

  describe('save_item and delete_item', () => {
    it('creates, updates and deletes an item', async () => {
      const w = await setup();
      const feature = await ok(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'FEATURE',
        title: 'Feature',
        description: 'Why',
        priority: 'HIGH',
        assignee: 'none',
      });
      expect(feature).toMatchObject({
        title: 'Feature',
        priority: 'HIGH',
        assignee: null,
        state: 'Triage',
      });

      const updated = await ok(w.ownerToken, 'save_item', {
        key: feature.key,
        title: 'Renamed',
      });
      expect(updated).toMatchObject({
        key: feature.key,
        title: 'Renamed',
      });
      expect(updated.description).toBeUndefined();
      expect(
        await ok(w.ownerToken, 'get_item', { key: feature.key }),
      ).toMatchObject({ description: 'Why' });

      expect(
        await ok(w.ownerToken, 'delete_item', { key: feature.key }),
      ).toEqual({ deleted: feature.key });
      expect(
        await tool(w.ownerToken, 'get_item', { key: feature.key }),
      ).toEqual({ isError: true, text: 'not_found: Item not found' });
    });

    it('needs project, kind and title to create, and applies the website limits', async () => {
      const w = await setup();
      expect(
        await tool(w.ownerToken, 'save_item', { project: w.keyPrefix }),
      ).toEqual({
        isError: true,
        text: 'invalid_input: Creating an item needs project, kind and title',
      });
      const long = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'FEATURE',
        title: 'x'.repeat(201),
      });
      expect(long.isError).toBe(true);
    });

    it('returns the service rule errors with their code', async () => {
      const w = await setup();
      const slice = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SLICE',
        title: 'No feature',
      });
      expect(slice.isError).toBe(true);
      expect(slice.text).toMatch(/^invalid_kind:/);
    });

    it("refuses a Member's agent to create or delete, with the service's 403", async () => {
      const w = await withSlice();
      expect(
        await tool(w.memberToken, 'save_item', {
          project: w.keyPrefix,
          kind: 'FEATURE',
          title: 'Mine',
        }),
      ).toEqual({
        isError: true,
        text: 'forbidden: Your role cannot do this',
      });
      expect(
        await tool(w.memberToken, 'delete_item', { key: w.slice.key }),
      ).toEqual({ isError: true, text: 'forbidden: Your role cannot do this' });
    });

    it("answers a non-member's agent not_found", async () => {
      const w = await withSlice();
      const stranger = await api.signInReady();
      const token = await agentToken(stranger.profile.sub);
      expect(
        await tool(token, 'save_item', { key: w.slice.key, title: 'Mine' }),
      ).toEqual({ isError: true, text: 'not_found: Item not found' });
      expect(
        await tool(token, 'save_item', {
          project: w.keyPrefix,
          kind: 'FEATURE',
          title: 'Mine',
        }),
      ).toEqual({ isError: true, text: 'not_found: Project not found' });
    });
  });

  describe('assignee', () => {
    it('takes me, none and a member email, and filters list_items the same way', async () => {
      const w = await withSlice();
      const mine = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        assignee: 'me',
      });
      expect(mine.assignee).toEqual({
        name: w.owner.profile.name,
        email: w.owner.profile.email,
      });

      const theirs = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        assignee: w.member.profile.email.toUpperCase(),
      });
      expect(theirs.assignee).toEqual({
        name: w.member.profile.name,
        email: w.member.profile.email,
      });

      const byEmail = await ok(w.ownerToken, 'list_items', {
        project: w.keyPrefix,
        assignee: w.member.profile.email,
      });
      expect(byEmail.map((i: { key: string }) => i.key)).toEqual([w.slice.key]);
      const byMe = await ok(w.memberToken, 'list_items', {
        project: w.keyPrefix,
        assignee: 'me',
      });
      expect(byMe.map((i: { key: string }) => i.key)).toEqual([w.slice.key]);
      const none = await ok(w.ownerToken, 'list_items', {
        project: w.keyPrefix,
        assignee: 'none',
      });
      expect(none.map((i: { key: string }) => i.key)).toEqual([w.feature.key]);

      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        assignee: 'none',
      });
    });

    it('answers invalid_assignee for an email that is no member', async () => {
      const w = await withSlice();
      const stranger = await api.signInReady();
      for (const assignee of ['nobody@example.com', stranger.profile.email]) {
        const result = await tool(w.ownerToken, 'save_item', {
          key: w.slice.key,
          assignee,
        });
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/^invalid_assignee:/);
      }
      const filter = await tool(w.ownerToken, 'list_items', {
        project: w.keyPrefix,
        assignee: 'nobody@example.com',
      });
      expect(filter.text).toMatch(/^invalid_assignee:/);
    });
  });

  describe('state', () => {
    it('moves an item by state name, case-insensitively', async () => {
      const w = await withSlice();
      const moved = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'in progress',
      });
      expect(moved.state).toBe('In Progress');
      const bad = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'Nowhere',
      });
      expect(bad.text).toMatch(/^invalid_state:/);
    });

    it('refuses Ready and Done with people_only while the switch is off, even for an owner, and saves nothing', async () => {
      const w = await withSlice();
      for (const state of ['Ready', 'Done']) {
        const result = await tool(w.ownerToken, 'save_item', {
          key: w.slice.key,
          title: 'Not saved',
          state,
        });
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/^people_only:/);
      }
      const item = await ok(w.ownerToken, 'get_item', { key: w.slice.key });
      expect(item).toMatchObject({ title: 'Slice', state: 'Triage' });
      const created = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'FEATURE',
        title: 'Born done',
        state: 'Done',
      });
      expect(created.text).toMatch(/^people_only:/);
      const all = await ok(w.ownerToken, 'list_items', {
        project: w.keyPrefix,
      });
      expect(all).toHaveLength(2);
    });

    it('applies the checklist gate and the Member rules to a move', async () => {
      const w = await withSlice();
      await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['One', 'Two', 'Three'],
      });
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'In Progress',
        assignee: w.member.profile.email,
      });
      const early = await tool(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'In Review',
      });
      expect(early.text).toMatch(/^criteria_incomplete:/);
      for (const number of [1, 2, 3])
        await ok(w.memberToken, 'check_criterion', {
          key: w.slice.key,
          which: number,
        });
      const moved = await ok(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'In Review',
      });
      expect(moved.state).toBe('In Review');
      const locked = await tool(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'In Progress',
      });
      expect(locked.text).toMatch(/^review_locked:/);
    });

    it('says what was saved when the move after a create or an edit fails', async () => {
      const w = await withSlice();
      // No checklist yet, so In Review is refused after the item is created.
      const created = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SLICE',
        title: 'Created, then refused',
        parent: w.feature.key,
        state: 'In Review',
      });
      expect(created.isError).toBe(true);
      expect(created.text).toMatch(
        new RegExp(
          `^criteria_incomplete: ${w.keyPrefix}-\\d+ was created, but it was not moved to In Review: `,
        ),
      );

      const edited = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        title: 'Renamed, then refused',
        state: 'In Review',
      });
      expect(edited.text).toMatch(
        new RegExp(
          `^criteria_incomplete: ${w.slice.key}'s changes are saved, but it was not moved to In Review: `,
        ),
      );
      const after = await ok(w.ownerToken, 'get_item', { key: w.slice.key });
      expect(after.title).toBe('Renamed, then refused');
    });
  });

  describe('agent moves to Ready and Done, switch on', () => {
    /** Turns "Agents can move to Ready and Done" on or off, as the owner on the website. */
    const setSwitch = async (
      w: { id: string; owner: { cookie: string } },
      on: boolean,
    ) => {
      const res = await api.send(
        'PATCH',
        `/api/projects/${w.id}`,
        w.owner.cookie,
        { agentFullMove: on },
      );
      expect(res.status).toBe(200);
    };

    const withOpenSlice = async () => {
      const w = await withSlice();
      await setSwitch(w, true);
      return w;
    };

    const withTask = async () => {
      const w = await setup('STANDARD');
      await setSwitch(w, true);
      const task = await ok(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'TASK',
        title: 'Task',
      });
      return { ...w, task };
    };

    /** Gives the item three entries, ticked when asked. */
    const giveChecklist = async (token: string, key: string, tick: boolean) => {
      await ok(token, 'set_criteria', { key, texts: ['One', 'Two', 'Three'] });
      if (!tick) return;
      for (const which of [1, 2, 3])
        await ok(token, 'check_criterion', { key, which });
    };

    /** The item's title and state now, to show what a refused call saved. */
    const now = async (token: string, key: string) => {
      const { title, state } = await ok(token, 'get_item', { key });
      return { title, state };
    };

    it('moves a slice to Ready once it has the minimum checklist, ticked or not', async () => {
      const w = await withOpenSlice();
      await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['One', 'Two'],
      });
      const early = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        title: 'Not saved',
        state: 'Ready',
      });
      expect(early.text).toMatch(/^criteria_incomplete:/);
      expect(await now(w.ownerToken, w.slice.key)).toEqual({
        title: 'Slice',
        state: 'Triage',
      });

      await giveChecklist(w.ownerToken, w.slice.key, false);
      const moved = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'Ready',
      });
      expect(moved.state).toBe('Ready');
    });

    it('creates a feature in Ready, but no slice in Ready and nothing in Done', async () => {
      const w = await withOpenSlice();
      const feature = await ok(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'FEATURE',
        title: 'Born ready',
        state: 'Ready',
      });
      expect(feature.state).toBe('Ready');

      const slice = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SLICE',
        title: 'Born ready',
        parent: w.feature.key,
        state: 'Ready',
      });
      expect(slice.text).toMatch(/^criteria_incomplete:/);
      const done = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'FEATURE',
        title: 'Born done',
        state: 'Done',
      });
      expect(done.text).toMatch(/^review_required:/);
      const all = await ok(w.ownerToken, 'list_items', {
        project: w.keyPrefix,
      });
      expect(all.map((i: { key: string }) => i.key)).toEqual([
        w.feature.key,
        w.slice.key,
        feature.key,
      ]);
    });

    it("keeps a Member's agent to the Member's rights", async () => {
      const w = await withOpenSlice();
      await giveChecklist(w.ownerToken, w.slice.key, true);
      const notTheirs = await tool(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'Ready',
      });
      expect(notTheirs.text).toMatch(/^forbidden:/);

      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        assignee: w.member.profile.email,
      });
      const ready = await ok(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'Ready',
      });
      expect(ready.state).toBe('Ready');
      await ok(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'In Review',
      });
      const done = await tool(w.memberToken, 'save_item', {
        key: w.slice.key,
        state: 'Done',
      });
      expect(done.text).toMatch(/^review_locked:/);
      expect((await now(w.ownerToken, w.slice.key)).state).toBe('In Review');
    });

    it('moves a Guided ticket to Done only from In Review', async () => {
      const w = await withOpenSlice();
      await giveChecklist(w.ownerToken, w.slice.key, true);
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'In Progress',
      });
      const skipped = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        title: 'Not saved',
        state: 'Done',
      });
      expect(skipped.text).toMatch(/^review_required:/);
      expect(await now(w.ownerToken, w.slice.key)).toEqual({
        title: 'Slice',
        state: 'In Progress',
      });

      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'In Review',
      });
      const done = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'Done',
      });
      expect(done.state).toBe('Done');
      // The last slice finishing still finishes its feature.
      expect((await now(w.ownerToken, w.feature.key)).state).toBe('Done');
      // Already there: nothing to refuse, nothing to change.
      const again = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'Done',
      });
      expect(again.state).toBe('Done');
    });

    it('keeps a feature out of Done while a slice is open', async () => {
      const w = await withOpenSlice();
      await ok(w.ownerToken, 'save_item', {
        key: w.feature.key,
        state: 'In Review',
      });
      const open = await tool(w.ownerToken, 'save_item', {
        key: w.feature.key,
        title: 'Not saved',
        state: 'Done',
      });
      expect(open.text).toMatch(/^children_open:/);
      expect(await now(w.ownerToken, w.feature.key)).toEqual({
        title: 'Feature',
        state: 'In Review',
      });
    });

    it('moves a Standard task straight to Done, once its entries and subtasks allow it', async () => {
      const w = await withTask();
      await ok(w.ownerToken, 'set_criteria', {
        key: w.task.key,
        texts: ['One'],
      });
      const unticked = await tool(w.ownerToken, 'save_item', {
        key: w.task.key,
        state: 'Done',
      });
      expect(unticked.text).toMatch(/^criteria_incomplete:/);
      await ok(w.ownerToken, 'check_criterion', { key: w.task.key, which: 1 });

      const subtask = await ok(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SUBTASK',
        title: 'Subtask',
        parent: w.task.key,
      });
      const open = await tool(w.ownerToken, 'save_item', {
        key: w.task.key,
        title: 'Not saved',
        state: 'Done',
      });
      expect(open.text).toMatch(/^children_open:/);
      expect(await now(w.ownerToken, w.task.key)).toEqual({
        title: 'Task',
        state: 'To Do',
      });

      for (const key of [subtask.key, w.task.key])
        expect(
          (await ok(w.ownerToken, 'save_item', { key, state: 'Done' })).state,
        ).toBe('Done');
    });

    it("refuses Done to a Member's agent in a Standard project", async () => {
      const w = await withTask();
      await ok(w.ownerToken, 'save_item', {
        key: w.task.key,
        assignee: w.member.profile.email,
      });
      // The role is checked by the move, after the edit: the error says what was saved.
      const done = await tool(w.memberToken, 'save_item', {
        key: w.task.key,
        title: 'Saved',
        state: 'Done',
      });
      expect(done.text).toMatch(
        new RegExp(
          `^forbidden: ${w.task.key}'s changes are saved, but it was not moved to Done: `,
        ),
      );
      expect(await now(w.ownerToken, w.task.key)).toEqual({
        title: 'Saved',
        state: 'To Do',
      });
    });

    it('goes back to people_only when the switch is turned off, even for a ticket already Done', async () => {
      const w = await withTask();
      await ok(w.ownerToken, 'save_item', { key: w.task.key, state: 'Done' });
      await setSwitch(w, false);
      const again = await tool(w.ownerToken, 'save_item', {
        key: w.task.key,
        title: 'Not saved',
        state: 'Done',
      });
      expect(again.text).toMatch(/^people_only:/);
      expect((await now(w.ownerToken, w.task.key)).title).toBe('Task');
    });

    // save_item checks first and moveItem checks again under the lock. Only a direct call can
    // show the second check: the ticket or the switch changed after the first one passed.
    it('checks again inside the move: the switch went off, or the ticket left In Review', async () => {
      const w = await withOpenSlice();
      const { moveItem } = await import('@/modules/items/item.service.js');
      const me = (await read(
        await api.send('GET', '/api/me', w.owner.cookie),
      )) as { id: string };
      const agent = { clientId: 'claude-code', clientName: 'Claude Code' };
      const states = await prisma.state.findMany({
        where: { projectId: w.id },
      });
      const stateId = (key: string) =>
        states.find((state) => state.key === key)!.id;
      const { id: featureId } = await prisma.item.findFirstOrThrow({
        where: { projectId: w.id, kind: 'FEATURE' },
      });
      const { id: sliceId } = await prisma.item.findFirstOrThrow({
        where: { projectId: w.id, kind: 'SLICE' },
      });
      /** The refusal as "status code", or null when the move went through. */
      const refusal = async (itemId: string, key: string) => {
        try {
          await moveItem(itemId, me.id, stateId(key), agent);
          return null;
        } catch (error) {
          if (!(error instanceof HTTPException) || !error.res) throw error;
          const { code } = (await error.res.json()) as { code: string };
          return `${error.status} ${code}`;
        }
      };

      await giveChecklist(w.ownerToken, w.slice.key, true);
      await moveItem(sliceId, me.id, stateId('in_review'), agent);
      // Someone else holds the slice's row and takes it out of In Review. The agent's move
      // started while it was still there, waits for the row, and must see the new state.
      let waiting: ReturnType<typeof refusal> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.item.update({
          where: { id: sliceId },
          data: { stateId: stateId('in_progress') },
        });
        waiting = refusal(sliceId, 'done');
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      expect(await waiting).toBe('409 review_required');

      await moveItem(featureId, me.id, stateId('in_review'), agent);
      expect(await refusal(featureId, 'done')).toBe('409 children_open');

      await setSwitch(w, false);
      expect(await refusal(sliceId, 'ready')).toBe('403 people_only');
      // A person on the website is held to none of this.
      await moveItem(sliceId, me.id, stateId('done'));
      expect((await now(w.ownerToken, w.slice.key)).state).toBe('Done');
    });
  });

  describe('blockedBy', () => {
    /** A feature and three slices under it. */
    const withSlices = async () => {
      const w = await withSlice();
      const make = (title: string) =>
        ok(w.ownerToken, 'save_item', {
          project: w.keyPrefix,
          kind: 'SLICE',
          title,
          parent: w.feature.key,
        });
      return { ...w, second: await make('Second'), third: await make('Third') };
    };

    it('adds blockers on create and answers them as keys', async () => {
      const w = await withSlice();
      const created = await ok(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SLICE',
        title: 'Waits',
        parent: w.feature.key,
        blockedBy: [w.slice.key],
      });
      expect(created.blockedBy).toEqual([w.slice.key]);
      const read = await ok(w.ownerToken, 'get_item', { key: created.key });
      expect(read.blockedBy).toEqual([w.slice.key]);
    });

    it('adds on update, keeps existing blockers and skips repeats', async () => {
      const w = await withSlices();
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key],
      });
      const again = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key, w.third.key],
      });
      expect(again.blockedBy).toHaveLength(2);
      expect(again.blockedBy).toContain(w.second.key);
      expect(again.blockedBy).toContain(w.third.key);
    });

    it('treats two spellings of one key as one blocker', async () => {
      const w = await withSlices();
      const [prefix, number] = w.second.key.split('-');
      const saved = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key, `${prefix}-0${number}`],
      });
      expect(saved.blockedBy).toEqual([w.second.key]);
    });

    it('keeps blockers when the move after them is refused, and says so', async () => {
      const w = await withSlices();
      // No checklist yet, so In Review is refused after the blocker is added.
      const moved = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key],
        state: 'In Review',
      });
      expect(moved.text).toMatch(
        new RegExp(
          `^criteria_incomplete: ${w.second.key} was added as a blocker, but it was not moved to In Review: `,
        ),
      );
      const item = await ok(w.ownerToken, 'get_item', { key: w.slice.key });
      expect(item.blockedBy).toEqual([w.second.key]);
    });

    it('leaves blockers alone when blockedBy is left out', async () => {
      const w = await withSlices();
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key],
      });
      const renamed = await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        title: 'Renamed',
      });
      expect(renamed.blockedBy).toEqual([w.second.key]);
    });

    it('removes one blocker and answers the rest; a missing link is fine', async () => {
      const w = await withSlices();
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key, w.third.key],
      });
      const removed = await ok(w.ownerToken, 'remove_blocker', {
        key: w.slice.key,
        blocker: w.second.key,
      });
      expect(removed.blockedBy).toEqual([w.third.key]);
      const again = await ok(w.ownerToken, 'remove_blocker', {
        key: w.slice.key,
        blocker: w.second.key,
      });
      expect(again.blockedBy).toEqual([w.third.key]);
    });

    it('answers not_found for an unknown key and saves nothing', async () => {
      const w = await withSlice();
      const created = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SLICE',
        title: 'Never saved',
        parent: w.feature.key,
        blockedBy: [w.slice.key, `${w.keyPrefix}-999`],
      });
      expect(created.text).toMatch(/^not_found:/);
      const edited = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        title: 'Not renamed',
        blockedBy: [`${w.keyPrefix}-999`],
      });
      expect(edited.text).toMatch(/^not_found:/);
      const all = await ok(w.ownerToken, 'list_items', {
        project: w.keyPrefix,
      });
      expect(all).toHaveLength(2);
      const item = await ok(w.ownerToken, 'get_item', { key: w.slice.key });
      expect(item.title).toBe('Slice');
      const unknown = await tool(w.ownerToken, 'remove_blocker', {
        key: w.slice.key,
        blocker: `${w.keyPrefix}-999`,
      });
      expect(unknown.text).toMatch(/^not_found:/);
    });

    it('refuses what the website refuses, and says what was saved', async () => {
      const w = await withSlices();
      const self = await tool(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.slice.key],
      });
      expect(self.text).toMatch(/^self_block:/);

      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        blockedBy: [w.second.key],
      });
      const cycle = await tool(w.ownerToken, 'save_item', {
        key: w.second.key,
        title: 'Renamed',
        blockedBy: [w.slice.key],
      });
      expect(cycle.text).toMatch(
        new RegExp(
          `^blocking_cycle: ${w.second.key}'s changes are saved, but ${w.slice.key} was not added as a blocker: `,
        ),
      );

      const other = await setup();
      const stranger = await ok(other.ownerToken, 'save_item', {
        project: other.keyPrefix,
        kind: 'FEATURE',
        title: 'Elsewhere',
      });
      const created = await tool(w.ownerToken, 'save_item', {
        project: w.keyPrefix,
        kind: 'SLICE',
        title: 'Created, then refused',
        parent: w.feature.key,
        blockedBy: [stranger.key],
      });
      expect(created.text).toMatch(
        new RegExp(
          `^invalid_blocker: ${w.keyPrefix}-\\d+ was created, but ${stranger.key} was not added as a blocker: `,
        ),
      );

      const forbidden = await tool(w.memberToken, 'save_item', {
        key: w.third.key,
        blockedBy: [w.slice.key],
      });
      expect(forbidden.text).toMatch(/^forbidden:/);
      const removeForbidden = await tool(w.memberToken, 'remove_blocker', {
        key: w.slice.key,
        blocker: w.second.key,
      });
      expect(removeForbidden.text).toMatch(/^forbidden:/);
    });
  });

  describe('criteria', () => {
    it('replaces the checklist in order and enforces the maximum', async () => {
      const w = await withSlice();
      const first = await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['A', 'B', 'C'],
      });
      expect(first).toEqual([
        { number: 1, text: 'A', done: false, evidence: null },
        { number: 2, text: 'B', done: false, evidence: null },
        { number: 3, text: 'C', done: false, evidence: null },
      ]);
      const second = await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['D', 'E', 'F', 'G'],
      });
      expect(second.map((e: { text: string }) => e.text)).toEqual([
        'D',
        'E',
        'F',
        'G',
      ]);

      const over = await tool(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['1', '2', '3', '4', '5', '6', '7'],
      });
      expect(over.isError).toBe(true);
      expect(over.text).toMatch(/^checklist_max_exceeded:/);
      const kept = await ok(w.ownerToken, 'get_criteria', { key: w.slice.key });
      expect(kept.map((e: { text: string }) => e.text)).toEqual([
        'D',
        'E',
        'F',
        'G',
      ]);
    });

    it('ticks one entry by number or by exact text, with evidence', async () => {
      const w = await withSlice();
      await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['A', 'B', 'C'],
      });
      const byNumber = await ok(w.ownerToken, 'check_criterion', {
        key: w.slice.key,
        which: 2,
        evidence: 'commit 1a2b3c4',
      });
      expect(byNumber).toEqual({
        number: 2,
        text: 'B',
        done: true,
        remaining: [1, 3],
      });
      const byText = await ok(w.ownerToken, 'check_criterion', {
        key: w.slice.key,
        which: 'C',
      });
      expect(byText).toEqual({
        number: 3,
        text: 'C',
        done: true,
        remaining: [1],
      });
      const asString = await ok(w.ownerToken, 'check_criterion', {
        key: w.slice.key,
        which: '1',
      });
      expect(asString).toEqual({
        number: 1,
        text: 'A',
        done: true,
        remaining: [],
      });
      const full = await ok(w.ownerToken, 'get_criteria', { key: w.slice.key });
      expect(full).toEqual([
        { number: 1, text: 'A', done: true, evidence: null },
        { number: 2, text: 'B', done: true, evidence: 'commit 1a2b3c4' },
        { number: 3, text: 'C', done: true, evidence: null },
      ]);
      for (const which of [9, 4, 'c']) {
        expect(
          await tool(w.ownerToken, 'check_criterion', {
            key: w.slice.key,
            which,
          }),
        ).toEqual({
          isError: true,
          text: 'not_found: Checklist entry not found',
        });
      }
    });
  });

  describe('members edit only their own tickets', () => {
    it("answers forbidden to a Member's agent on a ticket that is not theirs", async () => {
      const w = await withSlice();
      await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['A', 'B', 'C'],
      });
      const forbidden =
        /^forbidden: Members can only edit tickets assigned to them/;

      const edit = await tool(w.memberToken, 'save_item', {
        key: w.slice.key,
        title: 'Rewritten',
      });
      expect(edit.isError).toBe(true);
      expect(edit.text).toMatch(forbidden);
      const set = await tool(w.memberToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['X', 'Y', 'Z'],
      });
      expect(set.isError).toBe(true);
      expect(set.text).toMatch(forbidden);
      const tick = await tool(w.memberToken, 'check_criterion', {
        key: w.slice.key,
        which: 1,
      });
      expect(tick.isError).toBe(true);
      expect(tick.text).toMatch(forbidden);

      // Claiming and editing in one call works, and then the checklist is theirs.
      const claimed = await ok(w.memberToken, 'save_item', {
        key: w.slice.key,
        assignee: 'me',
        title: 'Mine',
      });
      expect(claimed).toMatchObject({ title: 'Mine' });
      expect(
        await ok(w.memberToken, 'get_item', { key: w.slice.key }),
      ).toMatchObject({ canEdit: true });
      const ticked = await ok(w.memberToken, 'check_criterion', {
        key: w.slice.key,
        which: 1,
      });
      expect(ticked).toMatchObject({ number: 1, done: true });
    });
  });

  describe('activity', () => {
    it('names the agent on every write', async () => {
      const w = await withSlice();
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        priority: 'HIGH',
      });
      await ok(w.ownerToken, 'set_criteria', {
        key: w.slice.key,
        texts: ['A', 'B', 'C'],
      });
      await ok(w.ownerToken, 'check_criterion', { key: w.slice.key, which: 1 });
      await ok(w.ownerToken, 'save_item', {
        key: w.slice.key,
        state: 'In Progress',
      });
      await ok(w.ownerToken, 'delete_item', { key: w.slice.key });

      const rows = await prisma.activity.findMany({
        where: { projectId: w.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(rows.map((r) => r.action)).toEqual([
        'item.create',
        'item.create',
        'item.update',
        'checklist.replace',
        'checklist.tick',
        'item.move',
        'item.delete',
      ]);
      for (const row of rows) {
        expect(row.clientId).toBe('claude-code-test');
        expect(row.agentName).toBe('Claude Code');
      }
      const replace = rows.find((r) => r.action === 'checklist.replace');
      expect(replace?.detail).toEqual({ count: 3 });
    });
  });

  describe('list_projects', () => {
    it('returns key, name, mode, role, the checklist limits, the agent switch and whether GitHub moves Done', async () => {
      const w = await setup();
      const asOwner = await ok(w.ownerToken, 'list_projects');
      expect(asOwner).toEqual([
        {
          key: w.keyPrefix,
          name: 'W',
          mode: 'GUIDED',
          role: 'OWNER',
          checklistMin: 3,
          checklistMax: 6,
          agentFullMove: false,
          githubMovesDone: false,
          url: `http://127.0.0.1:3013/p/${w.id}`,
        },
      ]);
      const asMember = await ok(w.memberToken, 'list_projects');
      expect(asMember[0].role).toBe('MEMBER');
    });
  });
});
