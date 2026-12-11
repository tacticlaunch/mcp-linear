import { LinearService } from '../services/linear-service.js';
import { allToolDefinitions } from '../tools/definitions/index.js';
import { registerToolHandlers } from '../tools/handlers/index.js';

function handlers(client: object) {
  return registerToolHandlers(new LinearService(client as never)) as Record<
    string,
    (args: unknown) => Promise<any>
  >;
}

function issue(id: string, team = 'ONE', parent: string | null = null) {
  return {
    id,
    identifier: `${team}-${id}`,
    title: `Issue ${id}`,
    parent: parent ? { id: parent } : null,
    state: { type: 'completed' },
    updatedAt: '2026-10-01T12:00:00.000Z',
    team: { key: team },
  };
}

function issueHandlers(readPage: jest.Mock) {
  const request = jest.fn(async (_query: string, variables: unknown) => ({
    issues: await readPage(variables),
  }));
  return { tools: handlers({ client: { request } }), request };
}

function page(nodes: object[], endCursor: string | null, hasNextPage: boolean) {
  return { nodes, pageInfo: { endCursor, hasNextPage } };
}

describe('paginated issue reads', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it('registers the additive read tools', () => {
    const tools = handlers({});
    for (const name of ['linear_getTeam', 'linear_listIssues']) {
      expect(typeof tools[name]).toBe('function');
      expect(allToolDefinitions.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(
        true,
      );
    }
  });

  it('preserves a rejected archive acknowledgement', async () => {
    const archive = jest.fn().mockResolvedValue({ success: false });
    const tools = handlers({ issue: jest.fn().mockResolvedValue({ archive }) });
    await expect(tools.linear_archiveIssue({ issueId: 'issue-one' })).resolves.toMatchObject({
      success: false,
    });
  });

  it('follows a real cursor to the second page, preserving topology and dates', async () => {
    const issues = jest.fn(async (args) =>
      args.after === 'cursor-one'
        ? page([issue('2', 'ONE', '1')], 'cursor-two', false)
        : page([issue('1')], 'cursor-one', true),
    );
    const { tools } = issueHandlers(issues);
    const first = await tools.linear_listIssues({ teamId: 'team-one', limit: 1 });
    const second = await tools.linear_listIssues({
      teamId: 'team-one',
      limit: 1,
      after: first.pageInfo.endCursor,
    });
    expect([...first.nodes, ...second.nodes].map((node) => node.id)).toEqual(['1', '2']);
    expect(second.nodes[0]).toEqual({
      id: '2',
      identifier: 'ONE-2',
      title: 'Issue 2',
      parent: { id: '1' },
      state: { type: 'completed' },
      updatedAt: '2026-10-01T12:00:00.000Z',
      team: { key: 'ONE' },
    });
    expect(second.pageInfo).toEqual({ hasNextPage: false, endCursor: 'cursor-two' });
    expect(issues).toHaveBeenLastCalledWith({
      first: 1,
      after: 'cursor-one',
      includeArchived: false,
      filter: { team: { id: { eq: 'team-one' } } },
    });
  });

  it('fetches fifty issues and their relationships in one request', async () => {
    const issues = jest.fn().mockResolvedValue(
      page(
        Array.from({ length: 50 }, (_, index) => issue(String(index))),
        'next',
        true,
      ),
    );
    const { tools, request } = issueHandlers(issues);
    const result = await tools.linear_listIssues({});
    expect(result.nodes).toHaveLength(50);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toContain(
      'parent { id } state { type } updatedAt team { key }',
    );
    expect(request.mock.calls[0][1]).toMatchObject({ first: 50, includeArchived: false });
  });

  it('finds children across teams without imposing a team filter', async () => {
    const issues = jest.fn(async (args) =>
      args.after === 'child-page'
        ? page([issue('outside', 'TWO', 'parent')], null, false)
        : page([issue('inside', 'ONE', 'parent')], 'child-page', true),
    );
    const { tools } = issueHandlers(issues);
    const first = await tools.linear_listIssues({ parentIds: ['parent'] });
    const last = await tools.linear_listIssues({
      parentIds: ['parent'],
      after: first.pageInfo.endCursor,
    });
    expect([...first.nodes, ...last.nodes].map((node) => node.team.key)).toEqual(['ONE', 'TWO']);
    for (const [args] of issues.mock.calls) {
      expect(args.filter).toEqual({ parent: { id: { in: ['parent'] } } });
      expect(args.first).toBe(50);
      expect(args.includeArchived).toBe(false);
    }
  });

  it('returns upstream pageInfo even for an empty nonfinal page and preserves nullable state', async () => {
    const missingState = { ...issue('1'), state: null };
    const issues = jest
      .fn()
      .mockResolvedValueOnce(page([], 'next', true))
      .mockResolvedValueOnce(page([missingState], null, false));
    const { tools } = issueHandlers(issues);
    const first = await tools.linear_listIssues({ includeArchived: true });
    expect(first.pageInfo).toEqual({ hasNextPage: true, endCursor: 'next' });
    expect(issues.mock.calls[0][0].includeArchived).toBe(true);
    const second = await tools.linear_listIssues({ after: 'next' });
    expect(second.nodes[0].state).toBeNull();
  });

  it.each(
    [
      null,
      [],
      { limit: 0 },
      { limit: 251 },
      { limit: 1.5 },
      { limit: NaN },
      { after: '' },
      { after: ' ' },
      { parentIds: [] },
      { parentIds: [''] },
      { parentIds: 'parent' },
      { teamId: '' },
      { includeArchived: 'false' },
    ].map((args) => ({ args })),
  )('rejects invalid list arguments before calling Linear: %p', async ({ args }) => {
    const issues = jest.fn();
    await expect(issueHandlers(issues).tools.linear_listIssues(args)).rejects.toThrow(
      'Invalid arguments',
    );
    expect(issues).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { nodes: [], pageInfo: { hasNextPage: 'false' } },
    { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } },
    { nodes: [], pageInfo: { hasNextPage: false, endCursor: 7 } },
  ])(
    'rejects malformed issue connections instead of claiming completeness: %p',
    async (response) => {
      const issues = jest.fn().mockResolvedValue(response);
      await expect(issueHandlers(issues).tools.linear_listIssues({})).rejects.toThrow(
        'invalid issue connection',
      );
    },
  );

  it('returns the authoritative team count, without counting an issue page', async () => {
    const team = jest
      .fn()
      .mockResolvedValue({ id: 'team-one', key: 'ONE', name: 'One', issueCount: 523 });
    await expect(handlers({ team }).linear_getTeam({ id: 'team-one' })).resolves.toEqual({
      id: 'team-one',
      key: 'ONE',
      name: 'One',
      issueCount: 523,
    });
    expect(team).toHaveBeenCalledWith('team-one');
  });

  it('resolves an exact team key and preserves a zero issue count', async () => {
    const teams = jest.fn().mockResolvedValue({
      nodes: [{ id: 'team-one', key: 'ONE', name: 'One', issueCount: 0 }],
      pageInfo: { hasNextPage: false },
    });
    await expect(handlers({ teams }).linear_getTeam({ key: 'ONE' })).resolves.toMatchObject({
      id: 'team-one',
      issueCount: 0,
    });
    expect(teams).toHaveBeenCalledWith({ first: 2, filter: { key: { eq: 'ONE' } } });
  });

  it.each([
    { nodes: [] },
    { nodes: [{ key: 'OTHER' }] },
    { nodes: [{ key: 'ONE' }, { key: 'ONE' }] },
  ])('rejects unknown or ambiguous team keys: %p', async ({ nodes }) => {
    const teams = jest.fn().mockResolvedValue({ nodes, pageInfo: { hasNextPage: false } });
    await expect(handlers({ teams }).linear_getTeam({ key: 'ONE' })).rejects.toThrow('exactly one');
  });

  it.each(
    [null, [], {}, { id: 'one', key: 'ONE' }, { id: '' }, { key: ' ' }].map((args) => ({ args })),
  )('rejects invalid team selectors: %p', async ({ args }) => {
    const team = jest.fn();
    const teams = jest.fn();
    await expect(handlers({ team, teams }).linear_getTeam(args)).rejects.toThrow(
      'Invalid arguments',
    );
    expect(team).not.toHaveBeenCalled();
    expect(teams).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, undefined, '12'])(
    'rejects invalid authoritative counts: %p',
    async (issueCount) => {
      const team = jest.fn().mockResolvedValue({ id: 'one', key: 'ONE', name: 'One', issueCount });
      await expect(handlers({ team }).linear_getTeam({ id: 'one' })).rejects.toThrow(
        'invalid team issue count',
      );
    },
  );

  it.each([{}, null, { success: 'true' }])(
    'rejects malformed archive acknowledgements: %p',
    async (payload) => {
      const archive = jest.fn().mockResolvedValue(payload);
      await expect(
        handlers({ issue: jest.fn().mockResolvedValue({ archive }) }).linear_archiveIssue({
          issueId: 'one',
        }),
      ).rejects.toThrow('invalid archive acknowledgement');
    },
  );

  it('preserves successful archive acknowledgement', async () => {
    const archive = jest.fn().mockResolvedValue({ success: true });
    await expect(
      handlers({
        issue: jest.fn().mockResolvedValue({ archive, identifier: 'ONE-1' }),
      }).linear_archiveIssue({ issueId: 'one' }),
    ).resolves.toEqual({ success: true, message: 'Issue ONE-1 has been archived' });
  });
});
