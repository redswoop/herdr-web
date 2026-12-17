import { describe, expect, it } from 'vitest';
import { answerAsked, buildNodes, fmtDur, fmtTok, liveStep, picStream, stepFile, stepLabel, stepSummary, turnTexts, type Asked } from '../src/transcript';
import type { Item, TEvent } from '../src/types';

describe('buildNodes', () => {
  // 2026-12-14: a 5-minute Bash sat under "Bash… 25s" — the span between the
  // group's first and last records, frozen the moment the call was written
  it('a running group names the step in flight and when it began', () => {
    const ev = (key: number, e: TEvent): Item => ({ type: 'event', ev: e, key, at: 1e12 + key * 1000 });
    const live = (items: Item[]) => {
      const g = buildNodes(items, true).at(-1)!;
      if (g.type !== 'group') throw new Error('no group at the tail');
      return liveStep(g);
    };
    const grep = [
      ev(1, { kind: 'user', text: 'yes' }),
      ev(2, { kind: 'tool_use', name: 'Bash', text: '', id: 'a', input: { command: 'grep -rn x deck' } }),
      ev(3, { kind: 'tool_result', text: 'deck/a.py:1', id: 'a' }),
    ];
    // between steps: counting from the last record
    expect(live(grep)).toEqual({ name: 'thinking', gist: '', since: 1e12 + 3000 });
    // the agent's own description beats the first line of a heredoc
    const roll = ev(28, { kind: 'tool_use', name: 'Bash', text: '', id: 'b', input: { command: "cat > r.py <<'EOF'\nimport json", description: 'Testing three ways of saying nobody speaks' } });
    expect(live([...grep, roll])).toEqual({ name: 'Bash', gist: 'Testing three ways of saying nobody speaks', since: 1e12 + 28000 });
    // parallel calls: the one still out, not the one that answered last
    const pair = [
      ev(30, { kind: 'tool_use', name: 'Read', text: '', id: 'c', input: { file_path: '/a/b/slow.py' } }),
      ev(31, { kind: 'tool_use', name: 'Read', text: '', id: 'd', input: { file_path: '/a/b/fast.py' } }),
      ev(32, { kind: 'tool_result', text: 'ok', id: 'd' }),
    ];
    expect(live([ev(29, { kind: 'user', text: 'go' }), ...pair])).toMatchObject({ name: 'Read', gist: 'b/slow.py', since: 1e12 + 30000 });
    // no ids (results are their own steps): the call before a result is not "still out"
    expect(live([ev(40, { kind: 'user', text: 'go' }), ev(41, { kind: 'tool_use', name: 'bash', text: 'ls' }), ev(42, { kind: 'tool_result', text: 'a b' })]).name).toBe('thinking');
  });

  // pi: a tool that returned pictures, a prompt with a paste (lib/media.js
  // turned the inline base64 into paths)
  it('inline pictures become a thumbnail card where they happened', () => {
    const ev = (key: number, e: TEvent): Item => ({ type: 'event', ev: e, key, at: 1e12 + key });
    const nodes = buildNodes(
      [
        ev(1, { kind: 'user', text: 'like this [image]', images: ['/m/s/a-1.png'] }),
        ev(2, { kind: 'tool_use', name: 'mcp__desk__spray', text: '', id: 's', input: {} }),
        ev(3, { kind: 'tool_result', text: 'rolled 2', id: 's' }),
        ev(4, { kind: 'tool_use', name: 'mcp__desk__look', text: '', id: 'l', input: {} }),
        ev(5, { kind: 'tool_result', text: 'picture 1\n[image]', id: 'l', images: ['/m/s/b-1.jpg', '/m/s/b-2.jpg'] }),
        ev(6, { kind: 'assistant', text: 'the second one' }),
      ],
      false,
    );
    expect(nodes.map((n) => n.type)).toEqual(['item', 'files', 'group', 'files', 'item']);
    const [, pasted, group, looked] = nodes;
    expect(pasted.type === 'files' && pasted.files).toEqual(['/m/s/a-1.png']);
    expect(looked.type === 'files' && looked.files).toEqual(['/m/s/b-1.jpg', '/m/s/b-2.jpg']);
    expect(looked.type === 'files' && looked.attach).toBe(false);
    // the look step still has its text result inside the group
    expect(group.type === 'group' && group.steps.map((s) => s.type === 'tool' && s.result)).toEqual(['rolled 2', 'picture 1\n[image]']);
  });

  it('parallel calls: the picture card waits for the group, results never strand', () => {
    const ev = (key: number, e: TEvent): Item => ({ type: 'event', ev: e, key, at: 1e12 + key });
    const nodes = buildNodes(
      [
        ev(1, { kind: 'user', text: 'compare' }),
        ev(2, { kind: 'tool_use', name: 'look', text: '', id: 'a', input: {} }),
        ev(3, { kind: 'tool_use', name: 'look', text: '', id: 'b', input: {} }),
        ev(4, { kind: 'tool_result', text: 'A', id: 'a', images: ['/m/s/a.jpg'] }),
        ev(5, { kind: 'tool_result', text: 'B', id: 'b', images: ['/m/s/b.jpg'] }),
      ],
      true,
    );
    // …and both results' pictures share one card
    expect(nodes.map((n) => n.type)).toEqual(['item', 'group', 'files']);
    expect(nodes[2].type === 'files' && nodes[2].files).toEqual(['/m/s/a.jpg', '/m/s/b.jpg']);
    const g = nodes[1];
    expect(g.type === 'group' && g.steps.map((s) => s.type === 'tool' && s.result)).toEqual(['A', 'B']);
  });

  it('groups thoughts and tools', () => {
    const items: Item[] = [
      { type: 'mine', mine: { key: 1, text: 'hi', state: 'confirmed' }, at: 1e12 },
      {
        type: 'event',
        ev: { kind: 'thought', text: 'thinking' },
        key: 2,
        at: 1e12 + 100,
      },
      {
        type: 'event',
        ev: { kind: 'tool_use', name: 'Bash', text: 'ls', id: 't1', input: { command: 'ls' } },
        key: 3,
        at: 1e12 + 200,
      },
      {
        type: 'event',
        ev: { kind: 'tool_result', text: 'file.txt', id: 't1' },
        key: 4,
        at: 1e12 + 300,
      },
      {
        type: 'event',
        ev: { kind: 'assistant', text: 'done' },
        key: 5,
        at: 1e12 + 400,
      },
    ];
    const nodes = buildNodes(items, false);
    expect(nodes[0].type).toBe('item');
    expect(nodes[1].type).toBe('group');
    if (nodes[1].type === 'group') {
      expect(nodes[1].steps).toHaveLength(2);
      const tool = nodes[1].steps.find((s) => s.type === 'tool');
      if (tool && tool.type === 'tool') expect(tool.result).toBe('file.txt');
    }
    expect(nodes.some((n) => n.type === 'item' && n.item.type === 'event')).toBe(true);
  });
});

describe('buildNodes: grok usage events', () => {
  // regression: usage is pure accounting — it must fold into the turn footer,
  // never render as a stray item, and never count as work on its own
  const items: Item[] = [
    { type: 'mine', mine: { key: 1, text: 'hi', state: 'confirmed' }, at: 1e12 },
    { type: 'event', ev: { kind: 'assistant', text: 'reply' }, key: 2, at: 1e12 + 2000 },
    { type: 'event', ev: { kind: 'usage', text: '', usage: { out: 42, ctx: 9000 } }, key: 3, at: 1e12 + 2100 },
  ];

  it('never renders a usage item', () => {
    const nodes = buildNodes(items, false);
    expect(
      nodes.some((n) => n.type === 'item' && n.item.type === 'event' && n.item.ev.kind === 'usage'),
    ).toBe(false);
  });

  it('folds usage into the turn meta footer', () => {
    const nodes = buildNodes(items, false);
    const meta = nodes.find((n) => n.type === 'meta');
    expect(meta).toBeDefined();
    if (meta?.type === 'meta') {
      expect(meta.tok).toBe(42);
      expect(meta.ctx).toBe(9000);
    }
  });

  it('usage alone is not sawWork — an interrupted no-op turn gets no footer', () => {
    const noWork: Item[] = [
      { type: 'mine', mine: { key: 1, text: 'hi', state: 'stopped' }, at: 1e12 },
      { type: 'event', ev: { kind: 'usage', text: '', usage: { out: 1, ctx: 10 } }, key: 2, at: 1e12 + 50 },
    ];
    expect(buildNodes(noWork, false).some((n) => n.type === 'meta')).toBe(false);
  });
});

describe('buildNodes: SendUserFile', () => {
  const ev = (key: number, e: TEvent): Item => ({
    type: 'event',
    ev: e,
    key,
    at: 1e12 + key,
  });
  const items: Item[] = [
    { type: 'mine', mine: { key: 1, text: 'show me', state: 'confirmed' }, at: 1e12 },
    ev(2, { kind: 'tool_use', name: 'Bash', text: 'make', id: 'b1', input: { command: 'make' } }),
    ev(3, { kind: 'tool_result', text: 'ok', id: 'b1' }),
    ev(4, {
      kind: 'tool_use',
      name: 'SendUserFile',
      text: '',
      id: 's1',
      input: { files: ['/tmp/a.png', '/tmp/b.csv'], caption: 'round 1', status: 'proactive', display: 'render' },
    }),
    ev(5, { kind: 'tool_result', text: '2 files delivered to user.', id: 's1' }),
    ev(6, { kind: 'assistant', text: 'there you go' }),
  ];

  it('breaks the send out of the activity group as a files card', () => {
    const nodes = buildNodes(items, false);
    expect(nodes.map((n) => n.type)).toEqual(['item', 'group', 'files', 'item']);
    const f = nodes[2];
    if (f.type !== 'files') throw new Error('expected files');
    expect(f.files).toEqual(['/tmp/a.png', '/tmp/b.csv']);
    expect(f.caption).toBe('round 1');
    expect(f.proactive).toBe(true);
    expect(f.attach).toBe(false);
  });

  it('swallows the delivery receipt instead of opening a stray group', () => {
    const nodes = buildNodes(items, false);
    const g = nodes[1];
    if (g.type !== 'group') throw new Error('expected group');
    expect(g.steps).toHaveLength(1);
  });

  it('a malformed call stays an ordinary tool step', () => {
    const nodes = buildNodes(
      [ev(1, { kind: 'tool_use', name: 'SendUserFile', text: '', id: 'x', input: { files: [] } })],
      false,
    );
    expect(nodes.map((n) => n.type)).toEqual(['group']);
  });
});

describe('helpers', () => {
  it('stepFile / stepSummary (claude CamelCase)', () => {
    expect(stepFile('Read', { file_path: '/a/b/c.ts' })).toBe('/a/b/c.ts');
    expect(stepSummary('Bash', { command: 'echo hi\nmore' }, '')).toBe('echo hi');
  });
  it('stepFile / stepSummary know grok snake_case tools', () => {
    // regression: these lived only in the web copy — mobile showed raw JSON
    expect(stepFile('read_file', { target_file: '/a/b/c.ts' })).toBe('/a/b/c.ts');
    expect(stepFile('search_replace', { file_path: '/x/y.js' })).toBe('/x/y.js');
    expect(stepSummary('run_terminal_command', { command: 'make -j8\nrest' }, '')).toBe('make -j8');
    expect(stepSummary('read_file', { target_file: '/a/b/c.ts' }, '')).toBe('b/c.ts');
    expect(stepSummary('list_dir', { target_directory: '/home/x/proj' }, '')).toBe('x/proj');
    expect(stepSummary('grep', { pattern: 'foo', glob: '/src/lib' }, '')).toBe('foo in src/lib');
    expect(stepSummary('web_fetch', { url: 'https://x.dev' }, '')).toBe('https://x.dev');
    expect(stepSummary('todo_write', {}, '')).toBe('update todo list');
    expect(
      stepSummary('ask_user_question', { questions: [{ question: 'which one?' }] }, ''),
    ).toBe('which one?');
    expect(stepSummary('spawn_subagent', { description: 'audit captions' }, '')).toBe('audit captions');
  });
  it('fmtDur / fmtTok', () => {
    expect(fmtDur(5000)).toBe('5s');
    expect(fmtTok(1500)).toBe('1.5k');
  });
});

describe('turnTexts', () => {
  const ev = (key: number, kind: string, text: string, at = 1e12 + key * 1000): Item => ({
    type: 'event', ev: { kind, text } as Item extends { ev: infer E } ? E : never, key, at,
  });
  it('one block per turn: prompt + replies, tools left out, keyed by every member', () => {
    const items: Item[] = [
      ev(1, 'user', 'first ask'),
      ev(2, 'assistant', 'looking'),
      { type: 'event', ev: { kind: 'tool_use', name: 'Bash', text: 'ls', id: 't', input: {} }, key: 3, at: 1e12 + 3000 },
      ev(4, 'assistant', 'found it'),
      ev(5, 'user', 'second ask'),
      ev(6, 'assistant', 'sure'),
    ];
    const nodes = buildNodes(items, false);
    const map = turnTexts(nodes);
    const first = '**You:** first ask\n\nlooking\n\nfound it';
    expect(map.get('e1')).toBe(first);
    expect(map.get('e4')).toBe(first);
    const meta = nodes.find((n) => n.type === 'meta');
    expect(meta && map.get(meta.key)).toBe(first);
    expect(map.get('e6')).toBe('**You:** second ask\n\nsure');
    expect([...map.values()].some((v) => v.includes('ls'))).toBe(false);
  });
});

describe('buildNodes: /compact', () => {
  it('joins the stdout to its pill across the compaction note', () => {
    const ev = (key: number, e: TEvent): Item => ({
      type: 'event',
      ev: e,
      key,
      at: 1e12 + key,
    });
    const nodes = buildNodes(
      [
        ev(1, { kind: 'command', name: '/compact', text: 'keep the auth notes' }),
        ev(2, { kind: 'note', name: 'compact', text: 'context compacted' }),
        ev(3, { kind: 'command_out', text: 'Compacted (ctrl+o to see full summary)' }),
      ],
      false,
    );
    const cmds = nodes.filter((n) => n.type === 'command');
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ name: '/compact', args: 'keep the auth notes', out: 'Compacted (ctrl+o to see full summary)' });
    expect(nodes.some((n) => n.type === 'item' && n.item.type === 'event' && n.item.ev.kind === 'note')).toBe(true);
  });

  it('does not reach back over any other note', () => {
    const ev = (key: number, e: TEvent): Item => ({ type: 'event', ev: e, key, at: 1e12 + key });
    const nodes = buildNodes(
      [
        ev(1, { kind: 'command', name: '/model', text: 'opus' }),
        ev(2, { kind: 'note', name: 'task', text: 'background task finished' }),
        ev(3, { kind: 'command_out', text: 'stray output' }),
      ],
      false,
    );
    const cmds = nodes.filter((n) => n.type === 'command');
    expect(cmds).toHaveLength(2);
    expect(cmds[0]).toMatchObject({ name: '/model', out: '' });
    expect(cmds[1]).toMatchObject({ name: '', out: 'stray output' });
  });
});

describe('asked: a question and its answer', () => {
  const ask = (questions: unknown[], id = 'q1'): TEvent => ({
    kind: 'tool_use', name: 'AskUserQuestion', text: '', id, input: { questions },
  });
  const run = (...evs: TEvent[]) =>
    buildNodes(
      [
        { type: 'mine', mine: { key: 1, text: 'go', state: 'confirmed' }, at: 1e12 },
        ...evs.map((ev, i): Item => ({ type: 'event', ev, key: 10 + i, at: 1e12 + 100 * (i + 1) })),
      ],
      false,
    );
  const TEA = { question: 'Which tea?', header: 'Tea', options: [], multiSelect: false };

  it('breaks out of the activity group with the structured answer', () => {
    const nodes = run(
      { kind: 'tool_use', name: 'Bash', text: 'ls', id: 'b1', input: { command: 'ls' } },
      { kind: 'tool_result', text: 'x', id: 'b1' },
      ask([TEA]),
      { kind: 'tool_result', text: 'Your questions have been answered: "Which tea?"="Green".', id: 'q1', answers: { 'Which tea?': 'Green' } },
      { kind: 'assistant', text: 'Green it is.' },
    );
    expect(nodes.map((n) => n.type)).toEqual(['item', 'group', 'asked', 'item']);
    const a = nodes[2] as Asked;
    expect(a.state).toBe('answered');
    expect(a.qa).toEqual([{ header: 'Tea', q: 'Which tea?', a: 'Green' }]);
    // the receipt is not a stray "result" step anywhere
    expect(nodes.filter((n) => n.type === 'group')).toHaveLength(1);
  });

  it('reads the answers back out of the result text when nothing structured came', () => {
    const nodes = run(
      ask([{ question: 'Which "noise" goes?' }, { question: 'And the rest?' }]),
      {
        kind: 'tool_result',
        id: 'q1',
        text: 'The user answered: "Which "noise" goes?"="NAS alerts (~77), Login codes", "And the rest?"="keep, "mostly"". You can now continue with these answers in mind.',
      },
    );
    const a = nodes.find((n) => n.type === 'asked') as Asked;
    expect(a.qa.map((x) => x.a)).toEqual(['NAS alerts (~77), Login codes', 'keep, "mostly"']);
  });

  it('a refusal is declined, with what the user said instead', () => {
    const nodes = run(
      ask([TEA]),
      {
        kind: 'tool_result',
        id: 'q1',
        error: true,
        text: "The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\nneither, coffee\n\nNote: …",
      },
    );
    const a = nodes.find((n) => n.type === 'asked') as Asked;
    expect(a.state).toBe('declined');
    expect(a.note).toBe('neither, coffee');
    expect(a.qa[0].a).toBeNull();
  });

  it('stays pending until a result lands (grok, older claude)', () => {
    const nodes = buildNodes(
      [{ type: 'event', ev: { kind: 'tool_use', name: 'ask_user_question', text: '', id: 'g1', input: { questions: [TEA] } }, key: 1, at: 1e12 }],
      true,
    );
    expect((nodes[0] as Asked).state).toBe('pending');
  });

  it('an unfamiliar result shape still shows something for a single question', () => {
    const node: Asked = { type: 'asked', key: 'q', state: 'pending', qa: [{ header: '', q: 'Which tea?', a: null }], note: '' };
    answerAsked(node, 'Green\nmore', undefined, false);
    expect(node.qa[0].a).toBe('Green');
  });

  it('the copied turn carries the exchange', () => {
    const nodes = run(
      ask([TEA]),
      { kind: 'tool_result', text: '', id: 'q1', answers: { 'Which tea?': 'Green' } },
      { kind: 'assistant', text: 'Green it is.' },
    );
    expect([...turnTexts(nodes).values()][0]).toBe('**You:** go\n\nWhich tea? → Green\n\nGreen it is.');
  });
});

describe('step labels and summaries for the long tail of tools', () => {
  it('shortens MCP tool names', () => {
    expect(stepLabel('mcp__claude_ai_Gmail__search_threads')).toBe('Gmail · search_threads');
    expect(stepLabel('mcp__claude_ai_Google_Calendar__list_events')).toBe('Google Calendar · list_events');
    expect(stepLabel('mcp__easel__chart')).toBe('easel · chart');
    expect(stepLabel('Bash')).toBe('Bash');
  });
  it('a tool with no arguments has no gist, not "{}"', () => {
    expect(stepSummary('ListAgents', {}, '{}')).toBe('');
    expect(stepSummary('EnterPlanMode', {}, '{}')).toBe('');
    expect(stepSummary('Mystery', {}, 'raw args')).toBe('raw args');
  });
  it('messages, feedback and plans say what they carry', () => {
    expect(stepSummary('SendMessage', { to: 'herdr-web-91', summary: 'build is green', message: 'long' }, '')).toBe('→ herdr-web-91 · build is green');
    expect(stepSummary('SendFeedback', { type: 'bug', title: 'card never drew' }, '')).toBe('card never drew');
    expect(stepSummary('ExitPlanMode', { plan: '# Plan: create hello.txt\n\n1. …' }, '')).toBe('Plan: create hello.txt');
  });
});

describe('picStream', () => {
  const ev = (key: number, e: Partial<TEvent>): Item => ({ type: 'event', key, at: key, ev: { text: '', ...e } as TEvent });
  const sent = (key: number, files: string[], extra: Record<string, unknown> = {}) =>
    ev(key, { kind: 'tool_use', name: 'SendUserFile', id: `s${key}`, input: { files, ...extra } });

  it('lists the drawn pictures in reading order with their turn around them', () => {
    const pics = picStream(
      buildNodes(
        [
          ev(1, { kind: 'user', text: 'first ask\nmore' }),
          sent(2, ['/t/a.png', '/t/notes.csv', '/t/b.jpg'], { caption: 'pass one' }),
          sent(3, ['/t/hidden.png'], { display: 'attach' }),
          ev(4, { kind: 'user', text: 'second ask' }),
          ev(5, { kind: 'assistant', text: 'here you go\ndetails' }),
          sent(6, ['/t/a.png']),
        ],
        false,
      ),
    );
    expect(pics.map((p) => p.path)).toEqual(['/t/a.png', '/t/b.jpg', '/t/a.png']);
    expect(new Set(pics.map((p) => p.id)).size).toBe(3); // the repeat is its own stop
    expect(pics[1]).toMatchObject({ prompt: 'first ask', note: 'pass one' });
    expect(pics[2]).toMatchObject({ prompt: 'second ask', note: 'here you go' });
  });
});
