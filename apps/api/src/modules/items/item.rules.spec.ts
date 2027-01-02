import {
  agentMoveError,
  checklistError,
  documentKindsFor,
  creatableDocumentKindsFor,
  ticketDocumentKindsFor,
  featureDone,
  guidedOnlyError,
  kindError,
  labelGroupError,
  mayAssign,
  editError,
  mayEdit,
  mayMove,
  mayMoveToDone,
  wouldCreateCycle,
} from './item.rules.js';
import type { AgentMoveItem, AgentMoveTarget } from './item.types.js';

describe('kindError', () => {
  it.each([
    ['GUIDED', 'FEATURE', null],
    ['GUIDED', 'SLICE', 'FEATURE'],
    ['STANDARD', 'TASK', null],
    ['STANDARD', 'SUBTASK', 'TASK'],
  ] as const)('%s allows a %s under %s', (mode, kind, parent) => {
    expect(kindError(mode, kind, parent)).toBeNull();
  });

  it.each([
    ['GUIDED', 'TASK', null], // a Standard kind
    ['STANDARD', 'SLICE', null], // a Guided kind
    ['GUIDED', 'SLICE', null], // a slice needs a feature
    ['GUIDED', 'FEATURE', 'FEATURE'], // two levels only
    ['GUIDED', 'SLICE', 'SLICE'], // a slice can't have slices
    ['STANDARD', 'SUBTASK', null], // a subtask needs a task
    ['STANDARD', 'TASK', 'TASK'], // a task can't be under anything
    ['STANDARD', 'TASK', 'SUBTASK'],
    ['STANDARD', 'SUBTASK', 'SUBTASK'],
  ] as const)('%s refuses a %s under %s', (mode, kind, parent) => {
    expect(kindError(mode, kind, parent)).toEqual(expect.any(String));
  });
});

describe('wouldCreateCycle', () => {
  const link = (blockedId: string, blockerId: string) => ({
    blockedId,
    blockerId,
  });

  it('allows a link with no path back', () => {
    expect(wouldCreateCycle([link('A', 'B')], 'C', 'A')).toBe(false);
  });

  it('refuses a direct loop: A waits on B, then B on A', () => {
    expect(wouldCreateCycle([link('A', 'B')], 'B', 'A')).toBe(true);
  });

  it('refuses a longer loop: A → B → C, then C on A', () => {
    expect(wouldCreateCycle([link('A', 'B'), link('B', 'C')], 'C', 'A')).toBe(
      true,
    );
  });

  it('handles shared blockers without looping forever', () => {
    const links = [link('A', 'C'), link('B', 'C'), link('C', 'D')];
    expect(wouldCreateCycle(links, 'D', 'A')).toBe(true);
    expect(wouldCreateCycle(links, 'E', 'A')).toBe(false);
  });
});

describe('mayAssign', () => {
  it.each(['OWNER', 'MANAGER'] as const)(
    'lets %s set anyone or nobody',
    (role) => {
      expect(mayAssign(role, 'me', null, 'mya', true)).toBe(true);
      expect(mayAssign(role, 'me', 'mya', 'ko', true)).toBe(true);
      expect(mayAssign(role, 'me', 'mya', null, true)).toBe(true);
      expect(mayAssign(role, 'me', null, 'me', true)).toBe(true);
    },
  );

  it('lets a member claim a free ticket and unclaim their own', () => {
    expect(mayAssign('MEMBER', 'me', null, 'me', true)).toBe(true);
    expect(mayAssign('MEMBER', 'me', 'me', null, true)).toBe(true);
  });

  it('refuses a member claim when self-claim is off, but lets them unclaim', () => {
    expect(mayAssign('MEMBER', 'me', null, 'me', false)).toBe(false);
    expect(mayAssign('MEMBER', 'me', 'me', null, false)).toBe(true);
  });

  it('lets owners and managers assign when self-claim is off', () => {
    expect(mayAssign('OWNER', 'me', null, 'mya', false)).toBe(true);
    expect(mayAssign('MANAGER', 'me', null, 'me', false)).toBe(true);
  });

  it.each([
    [null, 'mya'], // assign someone else
    ['mya', 'me'], // take Mya's ticket
    ['mya', null], // unassign someone else
    ['mya', 'ko'], // reassign
    ['me', 'mya'], // hand over their own
  ] as const)('refuses a member changing %s to %s', (from, to) => {
    expect(mayAssign('MEMBER', 'me', from, to, true)).toBe(false);
  });
});

describe('mayEdit', () => {
  it.each(['OWNER', 'MANAGER'] as const)('lets %s edit any ticket', (role) => {
    expect(mayEdit(role, 'me', null)).toBe(true);
    expect(mayEdit(role, 'me', 'mya')).toBe(true);
    expect(mayEdit(role, 'me', 'me')).toBe(true);
  });

  it('lets a member edit only a ticket assigned to them', () => {
    expect(mayEdit('MEMBER', 'me', 'me')).toBe(true);
    expect(mayEdit('MEMBER', 'me', 'mya')).toBe(false);
    expect(mayEdit('MEMBER', 'me', null)).toBe(false);
  });
});

describe('editError', () => {
  it('is null when they may edit', () => {
    expect(
      editError({ selfClaimAllowed: true }, 'MEMBER', 'me', 'me'),
    ).toBeNull();
    expect(
      editError({ selfClaimAllowed: false }, 'MANAGER', 'me', null),
    ).toBeNull();
  });

  it('says to claim it when self-claim is on, to ask a manager when off', () => {
    expect(editError({ selfClaimAllowed: true }, 'MEMBER', 'me', null)).toMatch(
      /claim it first/,
    );
    expect(
      editError({ selfClaimAllowed: false }, 'MEMBER', 'me', 'mya'),
    ).toMatch(/ask an owner or manager/);
  });
});

describe('mayMove', () => {
  it.each(['OWNER', 'MANAGER'] as const)('lets %s move any ticket', (role) => {
    expect(mayMove(role, 'me', null, null)).toBe(true);
    expect(mayMove(role, 'me', 'mya', null)).toBe(true);
    expect(mayMove(role, 'me', 'me', null)).toBe(true);
  });

  it('lets a member move only a ticket assigned to them', () => {
    expect(mayMove('MEMBER', 'me', 'me', null)).toBe(true);
    expect(mayMove('MEMBER', 'me', 'mya', null)).toBe(false);
    expect(mayMove('MEMBER', 'me', null, null)).toBe(false);
  });
});

describe('review handoff', () => {
  it('locks assigned members after review submission, including member no-ops', () => {
    expect(mayMove('MEMBER', 'me', 'me', 'in_review')).toBe(false);
    expect(mayMove('MEMBER', 'me', 'me', 'in_progress')).toBe(true);
  });
  it.each(['OWNER', 'MANAGER'] as const)(
    'allows %s to review their own or another assignee',
    (role) => {
      expect(mayMove(role, 'me', 'me', 'in_review')).toBe(true);
      expect(mayMove(role, 'me', 'other', 'in_review')).toBe(true);
    },
  );
});

describe('mayMoveToDone', () => {
  it('lets owners and managers, not members', () => {
    expect(mayMoveToDone('OWNER')).toBe(true);
    expect(mayMoveToDone('MANAGER')).toBe(true);
    expect(mayMoveToDone('MEMBER')).toBe(false);
  });
});

describe('checklistError', () => {
  const guided = { checklistRequired: true, checklistMin: 3 };
  const entry = (text: string, done: boolean) => ({ text, done });
  const full = [entry('a', true), entry('b', true), entry('c', true)];
  const review = { key: 'in_review', category: 'STARTED' } as const;
  const done = { key: 'done', category: 'DONE' } as const;
  const started = { key: 'in_progress', category: 'STARTED' } as const;

  it('allows a full, ticked checklist into In Review and Done', () => {
    expect(checklistError(guided, 'SLICE', full, review)).toBeNull();
    expect(checklistError(guided, 'SLICE', full, done)).toBeNull();
    expect(checklistError(guided, 'SUBTASK', full, done)).toBeNull();
  });

  it('names how many entries are missing', () => {
    expect(
      checklistError(guided, 'SLICE', [entry('a', true)], review),
    ).toContain('at least 3');
  });

  it('names the unticked entries', () => {
    const error = checklistError(
      guided,
      'SLICE',
      [entry('a', true), entry('Write tests', false), entry('Docs', false)],
      done,
    );
    expect(error).toContain('"Write tests"');
    expect(error).toContain('"Docs"');
    expect(error).not.toContain('"a"');
  });

  it('applies to a Done state without the done key (Standard)', () => {
    expect(
      checklistError(guided, 'SUBTASK', [], { key: null, category: 'DONE' }),
    ).toEqual(expect.any(String));
  });

  it('never gates other states or Canceled, even with unticked entries', () => {
    const open = [entry('x', false)];
    const canceled = { key: 'canceled', category: 'CANCELED' } as const;
    expect(checklistError(guided, 'SLICE', open, started)).toBeNull();
    expect(checklistError(guided, 'SLICE', open, canceled)).toBeNull();
  });

  it.each([
    ['an empty feature', guided, 'FEATURE', done],
    ['an empty task', guided, 'TASK', done],
    [
      'an empty slice when the switch is off',
      { checklistRequired: false, checklistMin: 3 },
      'SLICE',
      done,
    ],
  ] as const)('has no minimum for %s', (_name, project, kind, target) => {
    expect(checklistError(project, kind, [], target)).toBeNull();
  });

  it('wants every entry ticked on any item, even with the switch off', () => {
    const off = { checklistRequired: false, checklistMin: null };
    for (const kind of ['FEATURE', 'TASK', 'SLICE'] as const)
      expect(checklistError(off, kind, [entry('x', false)], done)).toContain(
        '"x"',
      );
    expect(checklistError(off, 'TASK', [entry('x', true)], done)).toBeNull();
  });

  it('has no minimum when checklistMin is null, but still wants ticks', () => {
    const project = { checklistRequired: true, checklistMin: null };
    expect(checklistError(project, 'SLICE', [], done)).toBeNull();
    expect(checklistError(project, 'SLICE', [entry('a', false)], done)).toEqual(
      expect.any(String),
    );
  });
});

describe('agentMoveError', () => {
  const on = {
    mode: 'GUIDED',
    agentFullMove: true,
    checklistRequired: true,
    checklistMin: 3,
  } as const;
  const standard = {
    mode: 'STANDARD',
    agentFullMove: true,
    checklistRequired: false,
    checklistMin: null,
  } as const;
  const ready = {
    id: 'ready',
    key: 'ready',
    name: 'Ready',
    category: 'UNSTARTED',
  } as const;
  const done = {
    id: 'done',
    key: 'done',
    name: 'Done',
    category: 'DONE',
  } as const;
  const progress = {
    id: 'in_progress',
    key: 'in_progress',
    name: 'In Progress',
    category: 'STARTED',
  } as const;
  const review = { ...progress, id: 'in_review', key: 'in_review' };
  const child = (category: 'STARTED' | 'DONE' | 'CANCELED') => ({
    state: { category },
  });
  const slice = {
    kind: 'SLICE',
    state: progress,
    checklist: [{}, {}, {}],
  } as const;
  const codeOf = (
    project: Parameters<typeof agentMoveError>[0],
    item: Omit<AgentMoveItem, 'id'>,
    target: AgentMoveTarget,
    children: ReturnType<typeof child>[] = [],
    githubMovesDone = false,
  ) =>
    agentMoveError(
      project,
      { id: 'item', ...item },
      children,
      target,
      githubMovesDone,
    )?.code ?? null;

  it('never holds back other states, whatever the switch', () => {
    const off = { ...on, agentFullMove: false };
    const canceled = {
      id: 'canceled',
      key: 'canceled',
      name: 'Canceled',
      category: 'CANCELED',
    } as const;
    for (const target of [progress, review, canceled])
      expect(codeOf(off, slice, target)).toBeNull();
  });

  it('answers people_only for Ready and Done while the switch is off, even when already there', () => {
    const off = { ...on, agentFullMove: false };
    expect(codeOf(off, slice, ready)).toBe('people_only');
    expect(codeOf(off, slice, done)).toBe('people_only');
    expect(codeOf(off, { ...slice, state: done }, done)).toBe('people_only');
    expect(
      codeOf({ ...standard, agentFullMove: false }, slice, {
        ...done,
        key: null,
      }),
    ).toBe('people_only');
  });

  it('allows the state it is already in', () => {
    const open = [child('STARTED')];
    expect(codeOf(on, { ...slice, state: done }, done, open)).toBeNull();
    expect(
      codeOf(on, { ...slice, state: ready, checklist: [] }, ready),
    ).toBeNull();
  });

  it('wants a Guided ticket in In Review before Done, a new one included', () => {
    expect(codeOf(on, slice, done)).toBe('review_required');
    expect(codeOf(on, { ...slice, state: null }, done)).toBe('review_required');
    expect(codeOf(on, { ...slice, state: review }, done)).toBeNull();
  });

  it('lets a Standard ticket go straight to Done', () => {
    const target = { ...done, key: null };
    const task = { ...slice, kind: 'TASK', checklist: [] } as const;
    expect(codeOf(standard, task, target)).toBeNull();
    expect(codeOf(standard, { ...task, state: null }, target)).toBeNull();
  });

  it('wants every child Done or Canceled before Done, in both modes', () => {
    const open = [child('DONE'), child('STARTED')];
    const finished = [child('DONE'), child('CANCELED')];
    const feature = { ...slice, kind: 'FEATURE', state: review } as const;
    expect(codeOf(on, feature, done, open)).toBe('children_open');
    expect(codeOf(on, feature, done, finished)).toBeNull();
    expect(codeOf(standard, { ...slice, kind: 'TASK' }, done, open)).toBe(
      'children_open',
    );
  });

  it('does not count open children on a move to Ready', () => {
    const feature = { ...slice, kind: 'FEATURE', checklist: [] } as const;
    expect(codeOf(on, feature, ready, [child('STARTED')])).toBeNull();
  });

  it('leaves Done to GitHub where it makes that move, before asking for In Review or finished children', () => {
    const inReview = { ...slice, state: review };
    const open = [child('STARTED')];
    expect(codeOf(on, inReview, done, [], true)).toBe('done_on_merge');
    expect(codeOf(on, slice, done, open, true)).toBe('done_on_merge');
    expect(codeOf(on, { ...slice, state: null }, done, [], true)).toBe(
      'done_on_merge',
    );
  });

  it('changes nothing else where GitHub moves Done: Ready, already Done, the switch off', () => {
    const off = { ...on, agentFullMove: false };
    expect(codeOf(on, slice, ready, [], true)).toBeNull();
    expect(codeOf(on, { ...slice, state: done }, done, [], true)).toBeNull();
    expect(codeOf(off, slice, done, [], true)).toBe('people_only');
  });

  it('wants the minimum checklist on a slice before Ready, when the project requires one', () => {
    const short = { ...slice, checklist: [{}, {}] };
    expect(codeOf(on, short, ready)).toBe('criteria_incomplete');
    expect(codeOf(on, slice, ready)).toBeNull();
    expect(
      codeOf({ ...on, checklistRequired: false }, short, ready),
    ).toBeNull();
    expect(
      codeOf({ ...on, checklistMin: null }, { ...slice, checklist: [] }, ready),
    ).toBeNull();
    expect(codeOf(on, { ...short, kind: 'FEATURE' }, ready)).toBeNull();
  });
});

describe('featureDone', () => {
  const child = (category: 'BACKLOG' | 'STARTED' | 'DONE' | 'CANCELED') => ({
    state: { category },
  });

  it('is true when every slice is Done or Canceled', () => {
    expect(featureDone([child('DONE'), child('CANCELED')])).toBe(true);
  });

  it('is false while a slice is open, and with no slices', () => {
    expect(featureDone([child('DONE'), child('STARTED')])).toBe(false);
    expect(featureDone([child('BACKLOG')])).toBe(false);
    expect(featureDone([])).toBe(false);
  });
});

describe('labelGroupError', () => {
  it('is null for no labels, free labels and one label per group', () => {
    expect(labelGroupError([])).toBeNull();
    expect(
      labelGroupError([
        { name: 'frontend', group: null },
        { name: 'docs', group: null },
      ]),
    ).toBeNull();
    expect(
      labelGroupError([
        { name: 'bug', group: 'type' },
        { name: 'frontend', group: null },
        { name: 'p1', group: 'priority' },
      ]),
    ).toBeNull();
  });

  it('names the group when two labels share it', () => {
    expect(
      labelGroupError([
        { name: 'bug', group: 'type' },
        { name: 'chore', group: 'type' },
      ]),
    ).toContain('"type"');
  });

  it('names the first group used twice', () => {
    const error = labelGroupError([
      { name: 'a', group: 'size' },
      { name: 'b', group: 'type' },
      { name: 'c', group: 'type' },
      { name: 'd', group: 'size' },
    ]);
    expect(error).toContain('"type"');
  });
});

describe('guidedOnlyError', () => {
  it('allows a Guided project', () => {
    expect(guidedOnlyError({ mode: 'GUIDED' })).toBeNull();
  });

  it('refuses a Standard project with a message', () => {
    expect(guidedOnlyError({ mode: 'STANDARD' })).toEqual(expect.any(String));
  });
});

describe('reliability document kinds', () => {
  it.each(['GUIDED', 'STANDARD'] as const)(
    '%s exposes SLO and SLA only as Knowledge',
    (mode) => {
      expect(documentKindsFor({ mode })).toEqual(
        expect.arrayContaining(['SLO', 'SLA']),
      );
      expect(creatableDocumentKindsFor({ mode })).toEqual(
        expect.arrayContaining(['SLO', 'SLA']),
      );
      expect(ticketDocumentKindsFor({ mode })).not.toEqual(
        expect.arrayContaining(['SLO']),
      );
      expect(ticketDocumentKindsFor({ mode })).not.toEqual(
        expect.arrayContaining(['SLA']),
      );
    },
  );
});
