import { prisma } from '@/db/prisma.js';
import { MCP_RESOURCE, startTestApi, read } from './support/test-app.js';

const freshPrefix = () =>
  Array.from({ length: 5 }, () =>
    String.fromCharCode(65 + Math.floor(Math.random() * 26)),
  ).join('');

describe('mcp (e2e)', () => {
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

  /** A JSON-RPC request to /mcp with a Bearer token (none when `token` is null). */
  const rpc = (token: string | null, method: string, params?: unknown) =>
    api.call('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });

  /** Calls a tool; returns whether it failed and its text. */
  const tool = async (
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const res = await rpc(token, 'tools/call', { name, arguments: args });
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return { isError: result.isError === true, text: result.content[0].text };
  };

  /** A signed-in owner with a Guided project TG-style and one slice with a checklist. */
  const setup = async () => {
    const owner = await api.signInReady();
    const keyPrefix = freshPrefix();
    const created = await api.send('POST', '/api/projects', owner.cookie, {
      name: 'M',
      keyPrefix,
      mode: 'GUIDED',
    });
    const { id } = (await read(created)) as { id: string };
    const feature = (await read(
      await api.send('POST', `/api/projects/${id}/items`, owner.cookie, {
        kind: 'FEATURE',
        title: 'Parent',
      }),
    )) as { id: string; key: string };
    const slice = (await read(
      await api.send('POST', `/api/projects/${id}/items`, owner.cookie, {
        kind: 'SLICE',
        title: 'Child',
        parentId: feature.id,
      }),
    )) as { id: string; key: string };
    await api.send('POST', `/api/items/${slice.id}/checklist`, owner.cookie, {
      text: 'It works',
    });
    const token = await api.uniauth.signAgentToken(
      owner.profile.sub,
      MCP_RESOURCE,
    );
    return { projectId: id, keyPrefix, feature, slice, token, owner };
  };

  it('creates, reads, replaces and clears spec provenance through MCP', async () => {
    const w = await setup();
    const proposal = JSON.parse(
      (
        await tool(w.token, 'save_document', {
          project: w.keyPrefix,
          kind: 'PROPOSAL',
          title: 'Source',
        })
      ).text,
    ) as { id: string };
    const spec = JSON.parse(
      (
        await tool(w.token, 'save_document', {
          project: w.keyPrefix,
          ticket: w.feature.key,
          kind: 'SPEC',
          title: 'Derived',
          sourceProposalId: proposal.id,
        })
      ).text,
    ) as { id: string; sourceProposalId: string | null };
    expect(spec.sourceProposalId).toBe(proposal.id);
    const detail = JSON.parse(
      (await tool(w.token, 'get_document', { id: spec.id })).text,
    ) as { sourceProposal: { id: string; title: string } };
    expect(detail.sourceProposal).toEqual({ id: proposal.id, title: 'Source' });
    const inverse = JSON.parse(
      (await tool(w.token, 'get_document', { id: proposal.id })).text,
    ) as { derivedSpecs: { id: string; title: string }[] };
    expect(inverse.derivedSpecs).toEqual([{ id: spec.id, title: 'Derived' }]);
    expect(
      JSON.parse(
        (
          await tool(w.token, 'save_document', {
            id: spec.id,
            body: 'Preserve',
          })
        ).text,
      ).sourceProposalId,
    ).toBe(proposal.id);
    const replacement = JSON.parse(
      (
        await tool(w.token, 'save_document', {
          project: w.keyPrefix,
          kind: 'PROPOSAL',
          title: 'Replacement',
        })
      ).text,
    ) as { id: string };
    expect(
      JSON.parse(
        (
          await tool(w.token, 'save_document', {
            id: spec.id,
            sourceProposalId: replacement.id,
          })
        ).text,
      ).sourceProposalId,
    ).toBe(replacement.id);
    expect(
      JSON.parse(
        (
          await tool(w.token, 'save_document', {
            id: spec.id,
            sourceProposalId: null,
          })
        ).text,
      ).sourceProposalId,
    ).toBeNull();
    expect(
      (
        await tool(w.token, 'save_document', {
          id: proposal.id,
          sourceProposalId: null,
        })
      ).text,
    ).toContain('invalid_source_proposal');
    expect(
      (
        await tool(w.token, 'save_document', {
          id: spec.id,
          sourceProposalId: spec.id,
        })
      ).text,
    ).toContain('invalid_source_proposal');
    expect(
      (
        await tool(w.token, 'save_document', {
          id: spec.id,
          sourceProposalId: '00000000-0000-7000-8000-000000000000',
        })
      ).text,
    ).toContain('not_found');
    await api.send('PATCH', `/api/documents/${proposal.id}`, w.owner.cookie, {
      archived: true,
    });
    expect(
      (
        await tool(w.token, 'save_document', {
          id: spec.id,
          sourceProposalId: proposal.id,
        })
      ).text,
    ).toContain('document_archived');
    const standalone = JSON.parse(
      (
        await tool(w.token, 'save_document', {
          project: w.keyPrefix,
          kind: 'SPEC',
          title: 'Knowledge',
          sourceProposalId: replacement.id,
        })
      ).text,
    ) as { id: string };
    const listed = JSON.parse(
      (
        await tool(w.token, 'list_documents', {
          project: w.keyPrefix,
          kind: 'SPEC',
        })
      ).text,
    ) as {
      id: string;
      sourceProposalId: string;
      sourceProposal: { url: string };
    }[];
    expect(listed.find((d) => d.id === standalone.id)?.sourceProposalId).toBe(
      replacement.id,
    );
    expect(
      listed.find((d) => d.id === standalone.id)?.sourceProposal.url,
    ).toContain(replacement.id);
  });

  describe('discovery and auth', () => {
    it('publishes the protected-resource metadata at both paths', async () => {
      for (const path of [
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-protected-resource/mcp',
      ]) {
        const res = await api.call(path);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          resource: MCP_RESOURCE,
          authorization_servers: [api.uniauth.issuer],
          bearer_methods_supported: ['header'],
        });
      }
    });

    it('answers 401 with a resource_metadata challenge without a token', async () => {
      const res = await rpc(null, 'tools/list');
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe(
        `Bearer resource_metadata="http://127.0.0.1:3013/.well-known/oauth-protected-resource/mcp"`,
      );
      expect((await res.json()).code).toBe('unauthorized');
    });

    it('refuses a token for another audience', async () => {
      const w = await setup();
      const token = await api.uniauth.signAgentToken(
        w.owner.profile.sub,
        'http://127.0.0.1:3000/mcp',
      );
      expect((await rpc(token, 'tools/list')).status).toBe(401);
    });

    it('refuses an expired token', async () => {
      const w = await setup();
      const token = await api.uniauth.signAgentToken(
        w.owner.profile.sub,
        MCP_RESOURCE,
        {},
        '-1m',
      );
      expect((await rpc(token, 'tools/list')).status).toBe(401);
    });

    it('refuses a sub that never signed in to Uniloom', async () => {
      const token = await api.uniauth.signAgentToken('u_unknown', MCP_RESOURCE);
      expect((await rpc(token, 'tools/list')).status).toBe(401);
    });

    it('refuses a person who has not accepted the terms', async () => {
      const profile = api.newProfile({ sharedTerms: false });
      await api.signIn(profile);
      const token = await api.uniauth.signAgentToken(profile.sub, MCP_RESOURCE);
      const res = await rpc(token, 'tools/list');
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('consent_required');
    });
  });

  describe('server', () => {
    it('sends instructions and the read and write tools', async () => {
      const w = await setup();
      const init = await rpc(w.token, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      const { result } = (await init.json()) as {
        result: { instructions: string };
      };
      expect(result.instructions).toContain('3 to 6');
      expect(result.instructions).toContain('TG-12');
      expect(result.instructions).toContain('people_only');

      const list = await rpc(w.token, 'tools/list');
      const tools = (
        (await list.json()) as {
          result: { tools: { name: string; description: string }[] };
        }
      ).result.tools;
      expect(
        tools.every(
          (tool) => !tool.description.includes('Uniloom is a project tracker'),
        ),
      ).toBe(true);
      const names = tools.map((t) => t.name);
      expect(names.sort()).toEqual([
        'check_criterion',
        'delete_item',
        'edit_document',
        'get_criteria',
        'get_document',
        'get_item',
        'link_document',
        'list_documents',
        'list_items',
        'list_labels',
        'list_projects',
        'list_states',
        'remove_blocker',
        'save_document',
        'save_item',
        'set_criteria',
        'unlink_document',
      ]);
    });
  });

  describe('read tools', () => {
    it("lists the person's projects", async () => {
      const w = await setup();
      const { isError, text } = await tool(w.token, 'list_projects');
      expect(isError).toBe(false);
      expect(JSON.parse(text)).toContainEqual(
        expect.objectContaining({
          key: w.keyPrefix,
          agentFullMove: false,
          githubMovesDone: false,
        }),
      );
    });

    it('lists slim items and filters by state and parent', async () => {
      const w = await setup();
      const all = JSON.parse(
        (await tool(w.token, 'list_items', { project: w.keyPrefix })).text,
      );
      expect(all.map((i: { key: string }) => i.key).sort()).toEqual(
        [w.feature.key, w.slice.key].sort(),
      );
      expect(all[0].description).toBeUndefined();

      const children = JSON.parse(
        (
          await tool(w.token, 'list_items', {
            project: w.keyPrefix,
            parent: w.feature.key,
          })
        ).text,
      );
      expect(children.map((i: { key: string }) => i.key)).toEqual([
        w.slice.key,
      ]);

      const none = JSON.parse(
        (
          await tool(w.token, 'list_items', {
            project: w.keyPrefix,
            state: 'Done',
          })
        ).text,
      );
      expect(none).toEqual([]);
    });

    it('gets an item by key, case-insensitively', async () => {
      const w = await setup();
      const doc = (await read(
        await api.send(
          'POST',
          `/api/projects/${w.projectId}/documents`,
          w.owner.cookie,
          { kind: 'REFERENCE', title: 'Stack' },
        ),
      )) as { id: string };
      await api.send(
        'POST',
        `/api/items/${w.slice.id}/documents`,
        w.owner.cookie,
        { documentId: doc.id },
      );
      const { text } = await tool(w.token, 'get_item', {
        key: w.slice.key.toLowerCase(),
      });
      const item = JSON.parse(text);
      expect(item.key).toBe(w.slice.key);
      expect(item.checklist).toHaveLength(1);
      expect(item.related).toHaveLength(1);
      expect(item.related[0]).toMatchObject({
        id: doc.id,
        title: 'Stack',
        home: 'project',
      });
    });

    it('answers list_items rows with exactly the trimmed shape', async () => {
      const w = await setup();
      const labels = (await read(
        await api.send(
          'GET',
          `/api/projects/${w.projectId}/labels`,
          w.owner.cookie,
        ),
      )) as { id: string; name: string; color: string }[];
      const bug = labels.find((label) => label.name === 'bug')!;
      await api.send('PATCH', `/api/items/${w.slice.id}`, w.owner.cookie, {
        labelIds: [bug.id],
      });
      const all = JSON.parse(
        (await tool(w.token, 'list_items', { project: w.keyPrefix })).text,
      );
      const row = (key: string) =>
        all.find((i: { key: string }) => i.key === key);
      expect(row(w.slice.key)).toEqual({
        key: w.slice.key,
        kind: 'SLICE',
        title: 'Child',
        state: 'Triage',
        priority: 'NONE',
        parent: w.feature.key,
        assignee: null,
        canMove: true,
        labels: [{ name: 'bug', color: bug.color }],
        url: expect.stringContaining(`/p/${w.projectId}/items/${w.slice.id}`),
      });
      expect(row(w.feature.key).parent).toBeNull();
    });

    it('answers get_item with exactly the trimmed shape', async () => {
      const w = await setup();
      const labels = (await read(
        await api.send(
          'GET',
          `/api/projects/${w.projectId}/labels`,
          w.owner.cookie,
        ),
      )) as { id: string; name: string; color: string }[];
      const bug = labels.find((label) => label.name === 'bug')!;
      await api.send('PATCH', `/api/items/${w.slice.id}`, w.owner.cookie, {
        labelIds: [bug.id],
      });
      const doc = (await read(
        await api.send(
          'POST',
          `/api/projects/${w.projectId}/documents`,
          w.owner.cookie,
          { kind: 'REFERENCE', title: 'Stack' },
        ),
      )) as { id: string };
      await api.send(
        'POST',
        `/api/items/${w.slice.id}/documents`,
        w.owner.cookie,
        { documentId: doc.id },
      );
      const item = JSON.parse(
        (await tool(w.token, 'get_item', { key: w.slice.key })).text,
      );
      expect(item).toEqual({
        key: w.slice.key,
        kind: 'SLICE',
        title: 'Child',
        description: expect.any(String),
        state: 'Triage',
        priority: 'NONE',
        parent: w.feature.key,
        assignee: null,
        canMove: true,
        canEdit: true,
        blockedBy: [],
        labels: [{ name: 'bug', color: bug.color }],
        checklist: [
          { number: 1, text: 'It works', done: false, evidence: null },
        ],
        related: [
          {
            id: doc.id,
            kind: 'REFERENCE',
            number: null,
            title: 'Stack',
            status: null,
            home: 'project',
            from: null,
          },
        ],
        url: expect.stringContaining(`/p/${w.projectId}/items/${w.slice.id}`),
      });
    });

    it('answers get_document with exactly the trimmed shape', async () => {
      const w = await setup();
      const proposal = JSON.parse(
        (
          await tool(w.token, 'save_document', {
            project: w.keyPrefix,
            kind: 'PROPOSAL',
            title: 'Source',
          })
        ).text,
      ) as { id: string };
      const doc = JSON.parse(
        (
          await tool(w.token, 'save_document', {
            project: w.keyPrefix,
            ticket: w.feature.key,
            kind: 'SPEC',
            title: 'Shape',
            body: 'Text',
            sourceProposalId: proposal.id,
          })
        ).text,
      ) as { id: string };
      await tool(w.token, 'link_document', {
        key: w.slice.key,
        id: proposal.id,
      });
      const proposalRead = JSON.parse(
        (await tool(w.token, 'get_document', { id: proposal.id })).text,
      );
      expect(proposalRead.items).toEqual([
        { key: w.slice.key, title: 'Child', state: 'Triage' },
      ]);
      expect(proposalRead.derivedSpecs).toEqual([
        { id: doc.id, title: 'Shape' },
      ]);
      const read1 = JSON.parse(
        (await tool(w.token, 'get_document', { id: doc.id })).text,
      );
      expect(read1).toEqual({
        id: doc.id,
        kind: 'SPEC',
        number: null,
        status: null,
        title: 'Shape',
        purpose: expect.any(String),
        body: 'Text',
        canEdit: true,
        url: expect.stringContaining(`/p/${w.projectId}/docs/${doc.id}`),
        author: w.owner.profile.name,
        createdFrom: w.feature.key,
        homeItem: w.feature.key,
        fixedBy: null,
        supersededBy: null,
        sourceProposal: { id: proposal.id, title: 'Source' },
        derivedSpecs: [],
        items: [],
      });
    });

    it('answers get_document with fixedBy and supersededBy as keys and titles', async () => {
      const w = await setup();
      const save = async (kind: string, title: string) =>
        JSON.parse(
          (
            await tool(w.token, 'save_document', {
              project: w.keyPrefix,
              ticket: w.slice.key,
              kind,
              title,
            })
          ).text,
        ) as { id: string; number: number | null };
      const debt = await save('TECH_DEBT', 'Slow');
      const oldAdr = await save('ADR', 'Old');
      const newAdr = await save('ADR', 'New');
      await prisma.document.update({
        where: { id: debt.id },
        data: { status: 'FIXED', fixedByItemId: w.slice.id },
      });
      await prisma.document.update({
        where: { id: oldAdr.id },
        data: { status: 'SUPERSEDED', supersededById: newAdr.id },
      });
      const get = async (id: string) =>
        JSON.parse((await tool(w.token, 'get_document', { id })).text);
      expect(await get(debt.id)).toEqual({
        id: debt.id,
        kind: 'TECH_DEBT',
        number: debt.number,
        status: 'FIXED',
        title: 'Slow',
        purpose: expect.anything(),
        body: expect.any(String),
        canEdit: true,
        url: expect.stringContaining(`/p/${w.projectId}/docs/${debt.id}`),
        author: w.owner.profile.name,
        createdFrom: w.slice.key,
        homeItem: null,
        fixedBy: w.slice.key,
        supersededBy: null,
        sourceProposal: null,
        derivedSpecs: [],
        items: [{ key: w.slice.key, title: 'Child', state: 'Triage' }],
      });
      expect(await get(oldAdr.id)).toMatchObject({
        status: 'SUPERSEDED',
        supersededBy: { id: newAdr.id, title: 'New' },
      });
    });

    it('lists states and labels', async () => {
      const w = await setup();
      const states = JSON.parse(
        (await tool(w.token, 'list_states', { project: w.keyPrefix })).text,
      );
      expect(states.map((s: { name: string }) => s.name)[0]).toBe('Triage');
      const labels = JSON.parse(
        (await tool(w.token, 'list_labels', { project: w.keyPrefix })).text,
      );
      expect(labels.map((l: { name: string }) => l.name)).toContain('bug');
    });

    it('numbers the checklist from 1', async () => {
      const w = await setup();
      const entries = JSON.parse(
        (await tool(w.token, 'get_criteria', { key: w.slice.key })).text,
      );
      expect(entries).toEqual([
        { number: 1, text: 'It works', done: false, evidence: null },
      ]);
    });

    it('answers a non-member the same not_found as the website', async () => {
      const w = await setup();
      const stranger = await api.signInReady();
      const token = await api.uniauth.signAgentToken(
        stranger.profile.sub,
        MCP_RESOURCE,
      );
      expect(await tool(token, 'list_items', { project: w.keyPrefix })).toEqual(
        {
          isError: true,
          text: 'not_found: Project not found',
        },
      );
      // An existing item in someone else's project answers like a key that doesn't exist.
      expect(await tool(token, 'get_item', { key: w.slice.key })).toEqual({
        isError: true,
        text: 'not_found: Item not found',
      });
      expect(await tool(token, 'get_criteria', { key: w.slice.key })).toEqual({
        isError: true,
        text: 'not_found: Item not found',
      });
      expect(await tool(token, 'get_item', { key: 'nonsense' })).toEqual({
        isError: true,
        text: 'not_found: Item not found',
      });
    });

    it('answers a parent key from a private project like one that does not exist', async () => {
      const mine = await setup();
      const hidden = await setup();
      const notFound = { isError: true, text: 'not_found: Item not found' };
      expect(
        await tool(mine.token, 'list_items', {
          project: mine.keyPrefix,
          parent: hidden.feature.key,
        }),
      ).toEqual(notFound);
      expect(
        await tool(mine.token, 'list_items', {
          project: mine.keyPrefix,
          parent: `${mine.keyPrefix}-999`,
        }),
      ).toEqual(notFound);
    });
  });
});
