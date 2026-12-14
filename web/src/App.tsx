import { useCallback, useEffect, useMemo, useState } from 'react';
import { rosterPanes } from '@herdr/shared';
import { Columns } from './components/Columns';
import { NewChatDialog } from './components/NewChatDialog';
import { Overview } from './components/Overview';
import { useSignals } from './hooks/useSignals';
import { Sidebar } from './components/Sidebar';
import { TabStrip } from './components/TabStrip';
import { TokenGate } from './components/TokenGate';
import { Chevrons } from './components/ui/Chevrons';
import { Split, SplitHandle, SplitPane } from './components/ui/Split';
import { WIDE, useMediaQuery } from './hooks/useMediaQuery';
import { usePush } from './hooks/usePush';
import { useRoster } from './hooks/useRoster';
import type { SpawnTarget } from './spawn';
import { installFocus } from './focus';

function routeFromHash(): { pane: string | null; file: string | null } {
  const m = location.hash.match(/^#\/agent\/([^/]+)(?:\/file\/(.+))?$/);
  if (!m) return { pane: null, file: null };
  return { pane: decodeURIComponent(m[1]), file: m[2] ? decodeURIComponent(m[2]) : null };
}

const HOME_VIEW_KEY = 'herdr.homeView';
const SIDE_BY_SIDE_KEY = 'herdr.sideBySide';

export default function App() {
  const { roster, connected, authNeeded, syncedAt, refresh, refreshing } = useRoster();
  const sync = { syncedAt, refreshing, onRefresh: refresh };
  const push = usePush();
  const [route, setRoute] = useState(routeFromHash);
  const pane = route.pane;
  const [sideHidden, setSideHidden] = useState(
    () => localStorage.getItem('herdr.sideHidden') === '1',
  );
  // phone home surface: session list or project cards
  const [homeView, setHomeView] = useState<'list' | 'cards'>(() =>
    localStorage.getItem(HOME_VIEW_KEY) === 'cards' ? 'cards' : 'list',
  );
  // a herdr tab's agents side by side (Columns); off = one chat at a time
  const [sideBySide, setSideBySide] = useState(() => localStorage.getItem(SIDE_BY_SIDE_KEY) !== '0');
  // the panes Columns actually has on screen together ([] = one chat)
  const [beside, setBeside] = useState<string[]>([]);
  const toggleSideBySide = () => {
    setSideBySide((on) => {
      localStorage.setItem(SIDE_BY_SIDE_KEY, on ? '0' : '1');
      return !on;
    });
  };
  // stepping between columns of one tab is not a page of history
  const activate = useCallback((paneId: string) => {
    history.replaceState(null, '', `#/agent/${encodeURIComponent(paneId)}`);
    setRoute(routeFromHash());
  }, []);
  const goHome = useCallback(() => {
    location.hash = '';
  }, []);
  const [newChat, setNewChat] = useState<{ open: boolean; target?: SpawnTarget }>({ open: false });

  const pickHomeView = (v: 'list' | 'cards') => {
    localStorage.setItem(HOME_VIEW_KEY, v);
    setHomeView(v);
  };

  const toggleSide = () => {
    setSideHidden((h) => {
      localStorage.setItem('herdr.sideHidden', h ? '0' : '1');
      return !h;
    });
  };

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash());
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  // composer/card is home for the keyboard; Tab steps between regions (focus.ts)
  useEffect(() => installFocus(), []);

  // tab-title badge: blocked count
  useEffect(() => {
    const blocked = roster.agents.filter((a) => a.status === 'blocked').length;
    document.title = blocked ? `(${blocked}) herdr` : 'herdr';
  }, [roster]);

  // every pane the web can open: the agents, and the plain terminals beside
  // them (dressed as agents so the strip and the split layout carry them).
  // The session list, the overview and the badges stay agents only.
  const panes = useMemo(() => rosterPanes(roster), [roster]);
  const paneRoster = useMemo(() => (panes === roster.agents ? roster : { ...roster, agents: panes }), [roster, panes]);
  const agent = pane ? panes.find((a) => a.paneId === pane) : undefined;

  // a pane just split off in the browser: go to it once the roster has it, so
  // its neighbours are laid out around it instead of blinking away (or at
  // once, if herdr is slow to say so)
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    if (!opening) return;
    if (panes.some((p) => p.paneId === opening)) {
      setOpening(null);
      activate(opening);
      return;
    }
    const t = setTimeout(() => {
      setOpening(null);
      activate(opening);
    }, 1500);
    return () => clearTimeout(t);
  }, [opening, panes, activate]);
  // a plain terminal ended: its tab-mate takes over, else the overview
  const paneGone = useCallback(
    (gone: string) => {
      if (routeFromHash().pane !== gone) return;
      const was = panes.find((p) => p.paneId === gone);
      const mate = was && panes.find((p) => p.paneId !== gone && p.tabId === was.tabId && (p.host ?? '') === (was.host ?? ''));
      if (mate) activate(mate.paneId);
      else goHome();
    },
    [panes, activate, goHome],
  );
  const blockedCount = roster.agents.filter((a) => a.status === 'blocked').length;
  const wide = useMediaQuery(WIDE);
  const signals = useSignals(!authNeeded);

  if (authNeeded) return <TokenGate />;

  const select = (paneId: string) => {
    location.hash = `#/agent/${encodeURIComponent(paneId)}`;
  };

  // every ＋ opens the launcher (the confirm step catches stray taps); a
  // bare ＋ aims at the chat you're looking at
  const openNewChat = (target?: SpawnTarget) =>
    setNewChat({
      open: true,
      target: target ?? (agent ? { workspaceId: agent.workspaceId, cwd: agent.cwd ?? undefined, host: agent.host || undefined } : undefined),
    });

  const sidebar = (
    <Sidebar
      roster={roster}
      connected={connected}
      sync={sync}
      selected={pane}
      onSelect={select}
      pushSupported={push.supported}
      pushOn={push.subscribed}
      onTogglePush={push.toggle}
      onCollapse={toggleSide}
      onNewChat={openNewChat}
      onShowCards={!wide ? () => pickHomeView('cards') : undefined}
      onHome={() => {
        location.hash = '';
      }}
    />
  );

  const overview = (onShowList?: () => void) => (
    <Overview
      roster={roster}
      selected={pane}
      onSelect={select}
      onNewChat={openNewChat}
      onShowList={onShowList}
      connected={connected}
      sync={sync}
      signals={signals.snap}
      signalsLive={signals.live}
      act={signals.act}
    />
  );

  const detail = (
    <div className="detail">
      {/* wide only: herdr's tab bar for this space — pills in its tab order */}
      {pane && agent && wide && (
        <TabStrip
          roster={paneRoster}
          agent={agent}
          beside={beside}
          sideBySide={sideBySide}
          onToggleSideBySide={toggleSideBySide}
          onSelect={select}
          onNewChat={openNewChat}
        />
      )}
      {pane ? (
        <Columns
          pane={pane}
          agent={agent}
          roster={paneRoster}
          file={route.file}
          signals={signals.snap}
          act={signals.act}
          sideBySide={sideBySide && wide}
          onActivate={activate}
          onShown={setBeside}
          onBack={goHome}
          onOpened={setOpening}
          onGone={paneGone}
        />
      ) : (
        overview()
      )}
    </div>
  );

  return (
    <div className={`shell ${pane ? 'has-selection' : ''} ${sideHidden ? 'side-hidden' : ''}`}>
      {/* updatedAt gate keeps this from flashing during initial load */}
      {!connected && roster.updatedAt > 0 && (
        <div className="conn-banner">connection lost — reconnecting…</div>
      )}
      {newChat.open && (
        <NewChatDialog
          roster={roster}
          target={newChat.target}
          onClose={() => setNewChat({ open: false })}
          onCreated={(paneId) => {
            setNewChat({ open: false });
            select(paneId);
          }}
        />
      )}
      {wide && !sideHidden ? (
        // desktop, sidebar visible → resizable split
        <Split id="shell" className="shell-split">
          <SplitPane id="side" defaultSize={320} minSize={220} maxSize={480}>
            {sidebar}
          </SplitPane>
          <SplitHandle />
          <SplitPane id="detail" minSize={400}>{detail}</SplitPane>
        </Split>
      ) : (
        // phone (home ↔ detail swap) and collapsed-to-rail desktop —
        // visibility handled by the .shell CSS classes
        <>
          {!wide && homeView === 'cards' ? (
            <div className="home-surface">{overview(() => pickHomeView('list'))}</div>
          ) : (
            sidebar
          )}
          <div className="rail">
            <button className="ghost rail-toggle" aria-label="show session list" onClick={toggleSide}>
              <Chevrons dir="right" />
            </button>
            {blockedCount > 0 && (
              <span className="rail-blocked" title={`${blockedCount} blocked`}>{blockedCount}</span>
            )}
            <span className={`dot rail-dot ${connected ? 'ok' : ''}`} title="daemon connection" />
          </div>
          {detail}
        </>
      )}
    </div>
  );
}
