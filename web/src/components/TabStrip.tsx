/* herdr's tab bar for the open chat's space, over the chat (TODO #22): the
   space name, then one pill per chat in herdr's tab order — number + a short
   name, the full story on hover — so it reads like the TUI's. The pill
   you're reading is lit; order never shifts under you. Agents that share a
   split herdr tab are one joined group under one number, in reading order; while they are on screen together (Columns) the whole
   group is lit and the switch after it goes back to one chat at a time. Wide only; the phone
   has the list. Lives in App so it survives the switch it causes. */
import { useCallback, useState, type MouseEvent } from 'react';
import { STATUS_WORD, chipName, tabGroups, type Agent, type Roster } from '@herdr/shared';
import type { SpawnTarget } from '../spawn';
import { agentMenuItems, confirmCloseAgent, renameAgentTo, workspaceMenuItems } from '../manage';
import { shortPath } from '../util';
import { ContextMenu, menuAt, type MenuState } from './ui/ContextMenu';

const SHORT = 18;
const short = (s: string) => (s.length > SHORT ? `${s.slice(0, SHORT - 1).trimEnd()}…` : s);

export function TabStrip({
  roster,
  agent,
  beside = [],
  sideBySide = true,
  onToggleSideBySide,
  onSelect,
  onNewChat,
}: {
  roster: Roster;
  /** the chat being read — its workspace is the strip */
  agent: Agent;
  /** panes on screen side by side right now ([] = one chat) */
  beside?: string[];
  /** the side-by-side switch, and its setter */
  sideBySide?: boolean;
  onToggleSideBySide?: () => void;
  onSelect: (paneId: string) => void;
  onNewChat: (target: SpawnTarget) => void;
}) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const sameHost = (h: string | undefined) => (h ?? '') === (agent.host ?? '');
  const space = (roster.workspaces ?? []).find((w) => w.workspaceId === agent.workspaceId && sameHost(w.host));
  const tabNo = new Map((roster.tabs ?? []).filter((t) => sameHost(t.host)).map((t) => [t.tabId, t.number]));
  const groups = tabGroups(roster.agents, roster.tabs ?? [], agent.workspaceId, agent.host);
  const tabs = groups.flatMap((g) => g.agents);
  const title = space?.label || `workspace ${space?.number ?? '?'}`;
  const spawn: SpawnTarget = {
    workspaceId: agent.workspaceId,
    cwd: space?.worktree?.checkoutPath ?? agent.cwd ?? undefined,
    host: agent.host || undefined,
  };

  // closing the chat you're reading lands you on its neighbour, not the overview
  const afterClose = (closed: Agent) => {
    if (closed.paneId !== agent.paneId) return;
    const i = tabs.findIndex((t) => t.paneId === closed.paneId);
    const next = tabs[i + 1] ?? tabs[i - 1];
    if (next) onSelect(next.paneId);
    else location.hash = '';
  };
  const tabMenu = (a: Agent) => (e: MouseEvent<HTMLElement>) =>
    setMenu(menuAt(e, chipName(a), agentMenuItems(a, { onClosed: () => afterClose(a) })));
  const spaceMenu = (e: MouseEvent<HTMLElement>) =>
    setMenu(menuAt(e, title, workspaceMenuItems(agent.workspaceId, title, tabs.length)));

  // the hover card, until there's a richer one
  const hover = (a: Agent) =>
    [
      chipName(a),
      a.shell ? 'terminal' : `${a.displayAgent ?? a.agent} · ${STATUS_WORD[a.status] ?? a.status}`,
      a.cwd ? shortPath(a.cwd) : null,
      a.shell ? 'right-click or ×: close' : 'right-click: rename / close · middle-click or ×: close',
    ]
      .filter(Boolean)
      .join('\n');

  const pill = (a: Agent, lead: boolean) => {
    const current = a.paneId === agent.paneId;
    // number once per tab: a group's later pills ride under the first
    const n = lead ? tabNo.get(a.tabId) : undefined;
    const close = () => void confirmCloseAgent(a, () => afterClose(a));
    // a div, not a button: the × is a button of its own and buttons can't nest
    return (
      <div
        key={a.paneId}
        role="tab"
        tabIndex={0}
        aria-selected={current}
        className={`pill ${a.status} ${a.shell ? 'is-term' : ''} ${current ? 'current' : ''} ${!current && beside.includes(a.paneId) ? 'beside' : ''}`}
        title={hover(a)}
        onClick={() => !current && onSelect(a.paneId)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return; // the × has its own Enter/Space
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!current) onSelect(a.paneId); }
        }}
        onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); close(); } }}
        onContextMenu={tabMenu(a)}
        onDoubleClick={() => {
          if (a.shell) return;
          const t = prompt('Rename — the tab and the agent both take the new name.', chipName(a));
          if (t != null) void renameAgentTo(a, t);
        }}
      >
        {n != null && <span className="pill-n">{n}</span>}
        {a.shell ? <span className="pill-shell" aria-hidden="true">❯_</span> : <span className={`status-dot ${a.status}`} />}
        <span className="pill-name">{short(chipName(a))}</span>
        <button
          className="pill-x"
          title={`close ${chipName(a)}`}
          aria-label={`close ${chipName(a)}`}
          onClick={(e) => { e.stopPropagation(); close(); }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          ×
        </button>
      </div>
    );
  };

  return (
    <div className="tab-strip" role="tablist" aria-label={`chats in ${title}`}>
      <button
        className="strip-space"
        title={`space ${title}${space?.worktree?.isLinked ? ` · ⎇ ${space.worktree.repoName ?? 'worktree'}` : ''}\nclick: rename / close`}
        onContextMenu={spaceMenu}
        onClick={spaceMenu}
      >
        {title}
      </button>
      {groups.map((g) => {
        if (!g.split) return g.agents.map((a) => pill(a, true));
        const mine = g.agents.some((a) => a.paneId === agent.paneId);
        return (
          <div key={g.tabId} className={`pill-group ${mine && beside.length ? 'beside' : ''}`} title="split in herdr">
            {g.agents.map((a, i) => pill(a, i === 0))}
            {mine && onToggleSideBySide && (
              <button
                className={`pill-split ${sideBySide ? 'on' : ''}`}
                aria-pressed={sideBySide}
                aria-label="side by side"
                title={sideBySide
                  ? (beside.length ? 'side by side · click for one chat at a time' : 'side by side is on, but the window is too narrow for it')
                  : 'one chat at a time · click for side by side'}
                onClick={onToggleSideBySide}
              >
                {sideBySide ? '◫' : '▢'}
              </button>
            )}
          </div>
        );
      })}
      <button className="ghost strip-new" title={`new chat in ${title}`} aria-label={`new chat in ${title}`} onClick={() => onNewChat(spawn)}>
        ＋
      </button>
      <ContextMenu menu={menu} onClose={closeMenu} />
    </div>
  );
}
