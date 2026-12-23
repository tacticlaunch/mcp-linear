import { LinearService } from '../services/linear-service.js';

// Pages of workflow states, served the way the SDK connection does (fetchNext appends).
function createService(...pages: { id: string; name: string }[][]) {
  const issues = jest.fn().mockResolvedValue({ nodes: [] });
  const workflowStates = jest.fn().mockImplementation(async () => {
    let page = 0;
    const connection = {
      nodes: [...pages[0]],
      pageInfo: { hasNextPage: pages.length > 1 },
      fetchNext: async () => {
        connection.nodes.push(...pages[++page]);
        connection.pageInfo.hasNextPage = page < pages.length - 1;
        return connection;
      },
    };
    return connection;
  });
  const service = new LinearService({ issues, workflowStates } as any);
  return { service, issues, workflowStates };
}

describe('searchIssues state filter', () => {
  it('finds a state beyond the first page of a team', async () => {
    const { service, issues, workflowStates } = createService(
      [{ id: 's1', name: 'Todo' }],
      [{ id: 's2', name: 'Done' }],
    );

    await service.searchIssues({ teamId: 't', states: ['done'] });

    expect(workflowStates).toHaveBeenCalledWith({
      first: 250,
      filter: { team: { id: { eq: 't' } } },
    });
    expect(issues.mock.calls[0][0].filter.state).toEqual({ id: { in: ['s2'] } });
  });

  it('matches the name in every team with one lookup when there is no teamId', async () => {
    const { service, issues, workflowStates } = createService(
      [{ id: 'a', name: 'Done' }],
      [{ id: 'b', name: 'Done' }],
    );

    await service.searchIssues({ states: ['Done'] });

    expect(workflowStates).toHaveBeenCalledTimes(1);
    expect(workflowStates).toHaveBeenCalledWith({ first: 250, filter: undefined });
    expect(issues.mock.calls[0][0].filter.state).toEqual({ id: { in: ['a', 'b'] } });
  });

  it.each([
    ['no name matches', ['Canceled'], 'Canceled'],
    ['only some names match', ['Done', 'Canceled', 'Blocked'], 'Canceled, Blocked'],
  ])('rejects the search when %s', async (_case, states, unknown) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { service, issues } = createService([
      { id: 'a', name: 'Done' },
      { id: 'b', name: 'Done' },
      { id: 'c', name: 'Todo' },
    ]);

    await expect(service.searchIssues({ states })).rejects.toThrow(
      `Unknown workflow state(s): ${unknown}. Valid states: Done, Todo`,
    );
    expect(issues).not.toHaveBeenCalled();
  });
});
