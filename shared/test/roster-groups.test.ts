import { describe, expect, it } from 'vitest';
import { buildGroups, byAttention, byGroupRank, chipName, cleanAgentName, dominant, isGenericTitle, rosterPanes, tabGroups, tabTree, terminalAsPane, treePanes, workspaceTabs } from '../src/roster-groups';
import type { Tab } from '../src/types';
import type { Agent } from '../src/types';

const agent = (partial: Partial<Agent> & { paneId: string }): Agent => ({
  workspaceId: 'ws1',
  tabId: 't1',
  agent: 'claude',
  displayAgent: 'Claude Code',
  label: null,
  title: partial.paneId,
  status: 'idle',
  cwd: '/home/a',
  repoRoot: '/home/a',
  focused: false,
  launchPending: false,
  stateLabels: {},
  revision: 1,
  hasTranscript: true,
  sessionId: null,
  ...partial,
});

describe('buildGroups', () => {
  it('groups by workspace', () => {
    const agents = [
      agent({ paneId: 'p1', workspaceId: 'ws1' }),
      agent({ paneId: 'p2', workspaceId: 'ws2' }),
    ];
    const groups = buildGroups(
      agents,
      [
        {
          workspaceId: 'ws1',
          number: 1,
          label: 'main',
          focused: true,
          status: 'idle',
          worktree: null,
        },
        {
          workspaceId: 'ws2',
          number: 2,
          label: 'other',
          focused: false,
          status: 'idle',
          worktree: null,
        },
      ],
      [],
      'workspace',
    );
    expect(groups).toHaveLength(2);
    expect(groups[0].title).toBe('main');
    expect(groups[0].agents).toHaveLength(1);
  });
});

describe('dominant / cleanAgentName', () => {
  it('dominant picks majority', () => {
    const agents = [
      agent({ paneId: '1', cwd: '/a' }),
      agent({ paneId: '2', cwd: '/a' }),
      agent({ paneId: '3', cwd: '/b' }),
    ];
    expect(dominant(agents, (a) => a.cwd)).toBe('/a');
  });
  it('cleanAgentName sanitizes', () => {
    expect(cleanAgentName('Hello World!!')).toBe('hello-world');
  });
});

describe('chipName', () => {
  it('skips the server-minted auto label for the agent title', () => {
    const a = agent({ paneId: 'w33:p7', label: 'claude-w33p7', title: 'Web UI space grouping' });
    expect(chipName(a)).toBe('Web UI space grouping');
  });

  it('keeps a human label over everything', () => {
    const a = agent({ paneId: 'w33:p7', label: 'grouping-redo', title: 'Web UI space grouping' });
    expect(chipName(a)).toBe('grouping-redo');
  });

  it('falls back to the session title when the terminal title is generic', () => {
    const a = agent({
      paneId: 'w38:p1',
      agent: 'pi',
      displayAgent: 'pi',
      cwd: '/mnt/data/ComfyData',
      title: 'π - ComfyData',
      sessionTitle: 'Wan LoRA sweep',
      firstPrompt: 'look at the sweep',
    });
    expect(chipName(a)).toBe('Wan LoRA sweep');
  });

  it('then the first line of the first prompt', () => {
    const a = agent({ paneId: 'p1', title: 'Claude Code', firstPrompt: 'fix the grouping\nmore detail' });
    expect(chipName(a)).toBe('fix the grouping');
  });

  it('treats path-ish titles as generic', () => {
    expect(isGenericTitle('~/src/herdr-web', agent({ paneId: 'p1' }))).toBe(true);
    expect(isGenericTitle('Regenerating Emmy catsuit variant', agent({ paneId: 'p1' }))).toBe(false);
  });

  it('ends at the auto label when nothing better exists', () => {
    const a = agent({ paneId: 'w1:p2', label: 'claude-w1p2', title: '' });
    expect(chipName(a)).toBe('claude-w1p2');
  });
});

describe('recency ordering', () => {
  const now = 10 * 86_400_000;
  it('recent mode: blocked, working, then newest; stale folds', () => {
    const agents = [
      agent({ paneId: 'old', lastActiveAt: now - 3 * 86_400_000 }),
      agent({ paneId: 'new', lastActiveAt: now - 60_000 }),
      agent({ paneId: 'mid', lastActiveAt: now - 3_600_000 }),
      agent({ paneId: 'busy', status: 'working', lastActiveAt: now - 7_200_000 }),
      agent({ paneId: 'help', status: 'blocked', lastActiveAt: now - 5 * 86_400_000 }),
    ];
    const [live, stale] = buildGroups(agents, [], [], 'recent', now);
    expect(live.flat).toBe(true);
    expect(live.agents.map((a) => a.paneId)).toEqual(['help', 'busy', 'new', 'mid']);
    expect(stale.defaultClosed).toBe(true);
    expect(stale.agents.map((a) => a.paneId)).toEqual(['old']);
  });

  it('cards: freshest project beats a crowd of idle ones, rows newest-first', () => {
    const card = (key: string, agents: Agent[]) => ({ key, agents: [...agents].sort(byAttention) });
    const cards = [
      card('crowd', [
        agent({ paneId: 'c1', lastActiveAt: now - 86_400_000 }),
        agent({ paneId: 'c2', lastActiveAt: now - 7_200_000 }),
        agent({ paneId: 'c3', lastActiveAt: now - 3_600_000 }),
      ]),
      card('fresh', [agent({ paneId: 'f1', lastActiveAt: now - 60_000 })]),
      card('busy', [agent({ paneId: 'b1', status: 'working', lastActiveAt: now - 86_400_000 })]),
    ].sort(byGroupRank);
    expect(cards.map((c) => c.key)).toEqual(['busy', 'fresh', 'crowd']);
    expect(cards[2].agents.map((a) => a.paneId)).toEqual(['c3', 'c2', 'c1']);
  });

  it('space mode: busiest space first, empties last, unnamed tabs never split', () => {
    const ws = (id: string, number: number) => ({
      workspaceId: id, number, label: id, focused: false, status: 'idle' as const, worktree: null,
    });
    const tabs = [
      { tabId: 'a1', workspaceId: 'A', number: 1, label: '1', focused: false, paneCount: 1 },
      { tabId: 'a2', workspaceId: 'A', number: 2, label: '2', focused: false, paneCount: 1 },
    ];
    const groups = buildGroups(
      [
        agent({ paneId: 'p1', workspaceId: 'A', tabId: 'a1', lastActiveAt: now - 9_000_000 }),
        agent({ paneId: 'p2', workspaceId: 'A', tabId: 'a2', lastActiveAt: now - 8_000_000 }),
        agent({ paneId: 'p3', workspaceId: 'B', lastActiveAt: now - 1_000 }),
      ],
      [ws('A', 1), ws('B', 2), ws('C', 3)],
      tabs as never,
      'workspace',
      now,
    );
    expect(groups.map((g) => g.key)).toEqual(['B', 'A', 'C']);
    expect(groups[1].subs).toBeUndefined();
  });

  it('space mode: same-named spaces get their number as a badge', () => {
    const ws = (id: string, number: number) => ({
      workspaceId: id, number, label: '~', focused: false, status: 'idle' as const, worktree: null,
    });
    const groups = buildGroups(
      [agent({ paneId: 'p1', workspaceId: 'A' }), agent({ paneId: 'p2', workspaceId: 'B' })],
      [ws('A', 6), ws('B', 8)],
      [],
      'workspace',
      now,
    );
    expect(groups.map((g) => g.badge).sort()).toEqual(['#6', '#8']);
  });
});

describe('workspaceTabs', () => {
  const tabs = [
    { tabId: 't2', workspaceId: 'ws1', number: 2, label: '2', focused: false, paneCount: 1, status: 'idle' as const },
    { tabId: 't1', workspaceId: 'ws1', number: 1, label: '1', focused: true, paneCount: 2, status: 'idle' as const },
  ];
  it('orders by herdr tab number, then pane order within a split tab', () => {
    const agents = [
      agent({ paneId: 'p3', tabId: 't2' }),
      agent({ paneId: 'p1', tabId: 't1' }),
      agent({ paneId: 'p2', tabId: 't1' }),
      agent({ paneId: 'other', workspaceId: 'ws2', tabId: 'tx' }),
    ];
    expect(workspaceTabs(agents, tabs, 'ws1').map((a) => a.paneId)).toEqual(['p1', 'p2', 'p3']);
  });
  it('keeps hosts apart — the same workspace id on another box is another space', () => {
    const agents = [agent({ paneId: 'p1' }), agent({ paneId: 'p1@blackstar', host: 'blackstar' })];
    expect(workspaceTabs(agents, tabs, 'ws1').map((a) => a.paneId)).toEqual(['p1']);
    expect(workspaceTabs(agents, tabs, 'ws1', 'blackstar').map((a) => a.paneId)).toEqual(['p1@blackstar']);
  });
  it('unknown tabs sort last', () => {
    const agents = [agent({ paneId: 'p9', tabId: 'gone' }), agent({ paneId: 'p1', tabId: 't1' })];
    expect(workspaceTabs(agents, tabs, 'ws1').map((a) => a.paneId)).toEqual(['p1', 'p9']);
  });
});

describe('tabTree / tabGroups', () => {
  const tab = (partial: Partial<Tab> & { tabId: string }): Tab => ({
    workspaceId: 'ws1',
    number: 1,
    label: '1',
    focused: false,
    paneCount: 1,
    status: 'idle',
    ...partial,
  });
  const rect = (paneId: string, x: number, y = 0, w = 77, h = 52) => ({ paneId, x, y, w, h });
  const a = agent({ paneId: 'p1', tabId: 't6' });
  const b = agent({ paneId: 'p2', tabId: 't6', agent: 'pi' });
  const c = agent({ paneId: 'p3', tabId: 't6' });
  const d = agent({ paneId: 'p4', tabId: 't6' });

  it('side by side: a row, left to right, whatever order the roster has them in', () => {
    const t = tab({ tabId: 't6', panes: [rect('p2', 0), rect('p1', 77)] });
    expect(tabTree(t, [a, b])).toEqual({
      dir: 'row',
      size: 0,
      kids: [{ paneId: 'p2', size: 77 }, { paneId: 'p1', size: 77 }],
    });
  });

  it('a gap between them (a plain shell in the middle) is still a row', () => {
    const t = tab({ tabId: 't6', panes: [rect('p1', 0, 0, 50), rect('p2', 100, 0, 54)] });
    expect(treePanes(tabTree(t, [a, b])!)).toEqual(['p1', 'p2']);
  });

  it('top and bottom: a stack', () => {
    const t = tab({ tabId: 't6', panes: [rect('p2', 0, 26, 154, 26), rect('p1', 0, 0, 154, 26)] });
    expect(tabTree(t, [a, b])).toEqual({
      dir: 'col',
      size: 0,
      kids: [{ paneId: 'p1', size: 26 }, { paneId: 'p2', size: 26 }],
    });
  });

  it('one column split again: a row holding a stack', () => {
    // p1 | p2 over p3
    const t = tab({ tabId: 't6', panes: [rect('p1', 0), rect('p2', 77, 0, 77, 26), rect('p3', 77, 26, 77, 26)] });
    expect(tabTree(t, [a, b, c])).toEqual({
      dir: 'row',
      size: 0,
      kids: [
        { paneId: 'p1', size: 77 },
        { dir: 'col', size: 77, kids: [{ paneId: 'p2', size: 26 }, { paneId: 'p3', size: 26 }] },
      ],
    });
  });

  it('a grid nests as deep as herdr split it', () => {
    // top: p1 | p2, bottom: p3 | p4, with the bottom cut somewhere else
    const t = tab({ tabId: 't6', panes: [rect('p1', 0, 0, 77, 26), rect('p2', 77, 0, 77, 26), rect('p3', 0, 26, 50, 26), rect('p4', 50, 26, 104, 26)] });
    const tree = tabTree(t, [a, b, c, d])!;
    expect('dir' in tree && tree.dir).toBe('col');
    expect(treePanes(tree)).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('rects that overlap (a zoomed pane over the rest) do not slice', () => {
    const t = tab({ tabId: 't6', panes: [rect('p1', 0, 0, 154, 52), rect('p2', 77, 0, 77, 52)] });
    expect(tabTree(t, [a, b])).toBeNull();
  });

  it('no layout, one pane, or a pane that left the roster: nothing to lay out', () => {
    expect(tabTree(tab({ tabId: 't6' }), [a, b])).toBeNull();
    expect(tabTree(undefined, [a, b])).toBeNull();
    expect(tabTree(tab({ tabId: 't6', panes: [rect('p1', 0), rect('p2', 77)] }), [a])).toBeNull();
  });

  it('tabGroups keeps herdr tabs together, in tab order', () => {
    const solo = agent({ paneId: 'p0', tabId: 't4' });
    const tabs = [
      tab({ tabId: 't6', number: 6, panes: [rect('p2', 0), rect('p1', 77)] }),
      tab({ tabId: 't4', number: 4 }),
    ];
    const groups = tabGroups([a, b, solo], tabs, 'ws1');
    expect(groups.map((g) => [g.tabId, g.split, g.agents.map((x) => x.paneId)])).toEqual([
      ['t4', false, ['p0']],
      ['t6', true, ['p2', 'p1']],
    ]);
    // flat, it is still every chat in the space
    expect(groups.flatMap((g) => g.agents)).toHaveLength(workspaceTabs([a, b, solo], tabs, 'ws1').length);
  });
});

describe('plain terminals among the panes', () => {
  const term = { paneId: 'p9', workspaceId: 'ws1', tabId: 't1', label: null, title: 'zsh', cwd: '/home/a/src/thing', focused: false };

  it('a terminal is dressed as a quiet pane the strip and the layout can carry', () => {
    const p = terminalAsPane(term);
    expect(p).toMatchObject({ paneId: 'p9', shell: true, status: 'idle', hasTranscript: false, tabId: 't1' });
  });

  it('rosterPanes: agents first, then the terminals; an old server (no list) changes nothing', () => {
    const a = agent({ paneId: 'p1' });
    const agents = [a];
    expect(rosterPanes({ agents })).toBe(agents);
    expect(rosterPanes({ agents, terminals: [] })).toBe(agents);
    expect(rosterPanes({ agents, terminals: [term] }).map((p) => p.paneId)).toEqual(['p1', 'p9']);
    // a pane that became an agent between two polls is the agent, once
    expect(rosterPanes({ agents, terminals: [{ ...term, paneId: 'p1' }] })).toEqual([a]);
  });

  it('a terminal is named by its label, else its program title, else its folder', () => {
    expect(chipName(terminalAsPane({ ...term, label: 'logs' }))).toBe('logs');
    expect(chipName(terminalAsPane(term))).toBe('zsh');
    expect(chipName(terminalAsPane({ ...term, title: '' }))).toBe('thing');
    expect(chipName(terminalAsPane({ ...term, title: '', cwd: null }))).toBe('terminal');
  });

  it('a terminal beside an agent splits the tab like any pane', () => {
    const a = agent({ paneId: 'p1' });
    const tab: Tab = {
      tabId: 't1', workspaceId: 'ws1', label: '1', number: 1, focused: true, paneCount: 2, status: 'idle',
      panes: [{ paneId: 'p1', x: 0, y: 0, w: 80, h: 40 }, { paneId: 'p9', x: 80, y: 0, w: 80, h: 40 }],
    };
    expect(tabTree(tab, [a])).toBeNull();
    expect(treePanes(tabTree(tab, rosterPanes({ agents: [a], terminals: [term] }))!)).toEqual(['p1', 'p9']);
  });
});
