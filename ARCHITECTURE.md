# Architecture

The reference for how herdr-web is put together and the conventions that keep
it from sprawling. The README covers what it does and how to run it; this
covers how to change it without regretting it later.

```
phone / desktop browser
   │  HTTPS (tailscale serve)
   ▼
herdr-web daemon (server.js, zero-dep node)
   ├── unix socket ──► herdr        (roster, status, prompt, send_keys, pane.read)
   ├── session files on disk        (transcript history: ~/.claude/projects/…, ~/.grok/…)
   └── public/                      (built UI, read from disk per request)
```

## The load-bearing decision

Agent TUIs run on the terminal's alternate screen, so screen-scraping can never
recover history — one screenful is all there is. Everything follows from the
split this forces:

- **herdr socket** = *live* state: roster, status, the visible screen, and the
  input path (`agent.prompt`, `agent.send_keys`).
- **Session files** = *history*: each agent's own on-disk log, translated by a
  per-agent adapter into normalized events (an ACP-flavored internal schema).

Corollaries that keep biting people who forget them:

- Claude Code doesn't reliably flush a `tool_use` to its jsonl until the tool
  *resolves*. Pending permission prompts can be invisible in the file — that's
  why the screen-parser tier of blocked-context classification is load-bearing,
  not a fallback. (Grok is better here: its `updates.jsonl` streams the
  pending `tool_call` at permission-request time, so the file tier covers it.)
- Local TUI dialogs (`/model`, `/resume`, …) never appear in the session file
  while open. The web UI mirrors the live screen for those (ScreenMirror) and
  treats the command's record finally landing in the file as the dismiss
  signal.
- For claude, a message/tool block reaches the file only when it *completes* —
  long turns stream on the terminal minutes before the transcript can show
  them. LiveTail (the "live screen" strip while working) is the mitigation,
  not a nicety. Grok's `updates.jsonl` is written per-block during the turn
  (thought/message/tool records land as they finish), so its transcript
  trails much less.
- Grok's `updates.jsonl` mixes TWO envelope method names — `session/update`
  (chat + tool updates) and `_x.ai/session/update` (turn_completed with
  usage, background tasks, recaps). Discriminate on the payload shape
  (`params.update.sessionUpdate`), never the method string.
- The two TUIs draw DIFFERENT menu grammars: claude `❯ 1. Label` cursor
  menus, grok `1 (●) Label  Description` radio menus with an optional
  `z (○)` free-text row. Both parsers live in `lib/screen.js` and normalize
  to one MenuOption shape. On grok a bare digit selects-and-submits
  (permission prompts) or selects (ask menus — `answerGrokMenu` follows with
  Enter only if the menu is still up). Claude answers go through cursor
  navigation (`answerByNav`) because digits type into free-text rows.
- A fresh grok in a directory it hasn't seen opens a full-screen project
  picker that swallows any prompt sent under it — `createChat` auto-answers
  it with option 1 (current dir). This hits every worktree spawn.
- Grok never sees a backtab: the raw CSI Z trick (claude's shift+tab) types
  literal `[Z` into grok's composer. Permission-mode read/set stays
  claude-only.
- Answers are verified: `POST …/answer` sends keys only if the screen still
  shows the `expect` text (409 otherwise). Never send blind keystrokes at a
  menu that may have moved.
- `agent.prompt` acking ≠ delivery. claude sometimes eats the trailing Enter
  (text stranded on the composer); a *fresh* grok TUI can drop the entire
  first prompt — `interactive_ready` flips before its input loop is live, so
  the keys vanish while the launch splash is still up. `verifyPromptLanded`
  heals both (nudge Enter / retype, never when the pane looks touched) —
  route new send paths through it, don't fire raw keystrokes and trust the ok.
- Permission mode is read from the TUI footer (`parseMode`, no herdr rpc has
  it) and set by verified shift+tab cycling (`setMode`: read → press → re-read,
  ≤ a full ring). Refused while blocked: shift+tab is overloaded on prompts
  (plan prompt "approve with feedback", write prompts "allow all edits").
  Shift+tab itself is raw CSI Z — `['Escape','[','Z']` in ONE send_keys call
  (herdr's `Shift+Tab` key name is accepted but claude never sees a backtab).

## Signals (the LCARS layer)

Probes → store → views, and the arrows never skip a step. `lib/probes/*.js`
each answer one question on their own cadence and return a list of signal
records; `lib/signals.js` keeps the current value per key, a capped history
(so the UI gets sparklines and a least-squares rate for free), diffs each
probe's output against its last, and fans the whole snapshot out over SSE.
The web deck (`components/Deck.tsx`) and the sidebar's meanwhile strip are
readers; neither knows a service URL. Conventions:

- A probe module exports `{ id, title, every, run(ctx), act?(), start?(ctx, kick), stop?() }`
  and is auto-loaded by filename. `run` returns records or `{ signals, nextIn }`
  to pace itself. A throwing `run` marks the source failing and keeps its last
  signals — one dead NAS must not blank the deck.
- Keys are `<source>:<thing>`. States are the fixed set `ok warn alarm busy
  idle needs-you down`, ranked in that order of urgency for sorting.
- `attach: {cwd|paneId}` is how a signal becomes plot: the deck links a gaffer
  job back to the session whose cwd launched it.
- Anything can report in with `POST /api/signals` (ttl-expiring). That is the
  job-reporter convention for loops gaffer doesn't run.
- Config is `~/.local/state/herdr-web/signals.json`, one section per probe id;
  `enabled: false` skips a probe. SAB needs `url`+`apiKey`; gaffer reads its
  own `~/.config/gaffer` by default.
- The herd probe's LLM recap goes through the arbiter on :8081 and only ever
  uses a model that is already loaded; it never loads, never swaps, never runs
  while a gaffer gpu job is running or yielded on this box, and only at act
  breaks. Everything about that is in `lib/recap.js`'s header.

## Multi-host

One client, many servers (`PLAN-MULTIHOST.md`). Each machine runs its own
`server.js` against its own herdr and disk; the *client* holds a server
registry and merges the rosters. Ids from non-primary servers carry an
`@<host>` suffix (`w19:p1@laptop`) and `agentPath()` / `apiUrl(path, host)`
in `shared/src/api.ts` route by it — so a pane id is a complete address and
call sites don't care which box it's on. The server's only part: `/api/whoami`
(identity), `/api/link` (its own `capra://` enrolment link), `roster.host`,
and CORS on `/api` for the day the web client talks to a second origin.
Enrol a phone with `npm run link` on the box (QR → "Open in Capra").

## Server (`server.js` + `lib/`)

**Zero runtime dependencies, forever.** `node:` builtins only — the daemon
must run with `node server.js` on a bare node ≥ 22. npm packages are allowed
in `web/` only, where they get compiled away by the build. (The WebSocket
end of the terminal stream is `lib/ws.js` for the same reason; `ws` is a dev
dependency of the e2e mock only. Terminals do need `python3` on the host, for
the pty: without it they say so and everything else works.) This is why Web
Push (VAPID + aes128gcm) is hand-rolled on `node:crypto` rather than pulling
`web-push`.

| file | job |
|---|---|
| `server.js` | HTTP routes (`/api/*`, README has the table), SSE fan-out, static serving, token/cookie auth, keystroke choreography (answer/rewind/mode/spawn) |
| `lib/herdr.js` | herdr unix-socket client |
| `lib/host.js` | who/where this server is: tailscale identity, `--host auto`, the `capra://` enrolment link |
| `lib/adapters.js` | per-agent session-file discovery + translation to normalized events; pane→session correlation; `classifyBlocked` |
| `lib/screen.js` | pure screen-text parsers: claude ❯ menus, grok radio menus, rewind panel, mode footer, composer text, salvage trimming — fixture-tested |
| `lib/notify.js` | blocked-notification lifecycle: debounce, coalesce into one slot, retract on resolve |
| `lib/webpush.js` | RFC 8291/8292/8188 crypto, validated against the RFC test vectors |
| `lib/signals.js` | the signal store (current values + capped history + rate slope), the probe runner (per-probe cadence, failure isolation, `act()` dispatch, pushed-signal expiry), SSE fan-out |
| `lib/probes/*.js` | one module per thing watched: `disk` (statfs + freeing/filling rate), `gpu` (nvidia-smi + holders), `sys` (cpu/mem), `gaffer` (board over its API + SSE kick, verbs), `sab` (usenet queue/history), `services` (systemd/docker/http), `herd` (per-session beats from transcript tails) |
| `lib/recap.js` | two-line session recaps from the local model, under strict rules (resident model only, never while the GPU renders, act breaks only); also the shared `chat()`/`residentModel()`/`gpuBusy()` the director uses |
| `lib/director.js` + `lib/probes/scene.js` | per-session cast: the scene probe finds candidates mechanically (jobs launched from the cwd, disks/services the transcript names), the director ranks and captions ≤3 of them with the local model (same rules as recaps), else a quiet rule (attached + loud only); emitted as `scene:<paneId>` and shown as the chat's scene strip |

Conventions:

- `public/` is read from disk **per request** — UI rebuilds are live without a
  daemon restart. Server-side changes need a restart; the build badge in the
  header (hash of loaded server sources) tells you which world you're in.
- Server tests are `node --test test/*.test.mjs`, no framework. The push stack
  is tested end-to-end against a local fake push service, not mocked.
- New agent support = new adapter in `lib/adapters.js`: locate the session
  file for a pane, translate its records to the normalized event kinds, and
  answer "what is this agent blocked on".

## Terminals (a pane as its terminal)

Any herdr pane can be shown in the browser as a real terminal: xterm.js
drawing the bytes of herdr's own attach stream. Nothing is scraped and the
web owns no pty of its own program: it is one more herdr client.

```
browser  TermScreen.tsx (xterm.js)
   ⇅  WebSocket /api/term/<pane>?cols=&rows=[&takeover=1]
server   serveTerminal (server.js) · lib/ws.js (RFC 6455 on node: builtins)
   ⇅  stdin/stdout + fd 3 for resizes
lib/pty-bridge.py   a pty, because the attach needs a real tty (python3, stdlib)
   ⇅
`herdr terminal attach <terminal_id>`   hidden herdr command (0.9.5)
```

- **Wire.** Binary frames are bytes, both ways. Text frames are JSON:
  client `{t:'r',c,r}` resize, `{t:'w',n}` wheel lines; server `{t:'open'}`,
  `{t:'end',reason,message}` with reason `busy | taken | exited | gone | error`
  (`lib/term.js` `endReason`, read off herdr's parting line).
- **One holder.** herdr allows one attached client per terminal (the TUI does
  not count). A second browser gets `busy` and must ask (`takeover=1`); the
  displaced one gets `taken` and a button. Nothing reconnects by itself into
  a terminal someone else holds.
- **Size.** While attached, the pane's pty has the browser cell's size; on
  detach it snaps back to the TUI's. So a hidden page detaches after 4 s.
- **What does not go through the stream.** herdr turns mouse reporting on for
  every attached client and types the reports into the program, so the
  browser swallows the mouse-mode enables: drag selects text, the wheel goes
  to `pane.scroll` (herdr's scrollback). A lone cursor key goes to
  `pane.send_keys` by name, because the stream does not carry DECCKM and
  `less`/`vim` would not see it otherwise.
- **Auth.** A WebSocket is not bound by the same-origin policy: the upgrade
  needs the token (cookie or `?token=`) and, without `?token=`, an `Origin`
  equal to `Host`. Off entirely in the demo jail.
- **Roster.** Panes without an agent are `roster.terminals`; the web dresses
  them as quiet panes (`rosterPanes`, `shell: true`) for the tab strip and
  the split layout. The session list, overview and Capra stay agents only.
- **HTML | TUI.** `web/src/paneMode.ts`: a plain pane is a terminal; an agent
  pane is its chat unless picked otherwise (per pane, per browser tab). A pane
  the browser watched as a terminal stays one while an agent comes up in it
  (trust and login prompts are TUI things) and turns into the chat when the
  agent is up. An agent kind with no adapter (`chat: false`) is terminal only.
- `POST /api/pane/<id>/split {direction}` and `/close` (plain terminals only)
  are the two pane verbs the web has.

The hidden command is not a public herdr API: if a herdr update breaks
terminals, start at `lib/term.js` (`attachCommand`, `endReason`).

## Web UI (`web/`)

React 19 + TypeScript + Vite. No CSS framework, no state library, no component
framework. `npm run build` type-checks (`tsc --noEmit`) then emits `public/`.

```
web/src/
  main.tsx, App.tsx      shell: hash routing, sidebar/detail layout
  api.ts                 the only fetch helpers (post / errorOf / agentPath)
  types.ts               mirrors the server's JSON shapes
  md.ts                  markdown → HTML for transcript/file rendering
  style.css              ALL styling, one file, section comments
  components/            feature components (Sidebar, Transcript, FileViewer…)
  components/ui/         shared UI primitives (see policy below)
  hooks/                 server-state + browser-state hooks
```

### UI-idiom policy (read before adding a widget or a dependency)

The dividing line: **does the widget contain a state machine** — pointer math,
focus traps, keyboard navigation, collision-aware positioning? Then use a
headless library. **Is it markup + CSS?** Hand-roll it; a library is more API
surface than the component.

Approved headless dependencies (unstyled, we keep our CSS):

- `react-resizable-panels` (**v4 API**: `Group`/`Panel`/`Separator`, not the
  old `PanelGroup`/`PanelResizeHandle` all the tutorials show) — via the
  `Split` wrapper in `components/ui/Split.tsx`. Don't import it directly in
  feature components.
- Radix primitives (`@radix-ui/react-*`, à la carte) — *when* we need menus /
  tooltips / popovers with real focus management. Prefer native `<dialog>` and
  the `popover` attribute first; this app only targets evergreen browsers.
- `@tanstack/react-virtual` — only if transcript length actually starts to
  chug. Not preemptively.

Explicitly out: component frameworks (MUI/Chakra/Mantine), Tailwind/shadcn,
CSS-in-JS. The dark TUI-mirror look is bespoke; fighting a theme system costs
more than it saves.

`components/ui/` is where an idiom gets written **once**: generic, no app
state, no fetching, styled by a matching section in `style.css`. Feature
components in `components/` compose them. If you're about to write a second
slightly-different chip/handle/popover, promote it to `ui/` instead.

### Styling

- One `style.css`, custom properties for the palette (`--bg`, `--surface*`,
  `--hairline`, `--accent`, `--blocked`…), `/* ---------- section ---------- */`
  comments. Find the section before adding rules.
- Phone-first. **The breakpoint is 720/721px** and it exists in two places
  that must agree: the `@media (min-width: 721px)` queries in `style.css` and
  the `WIDE` constant exported from `hooks/useMediaQuery.ts` (used wherever
  JSX branches between phone and desktop layouts). Change both or neither.
- Entrance animations are shared keyframes (`rise`, `slide-in`), ~0.18s.

### Panels & collapse — one model

Desktop is (up to) three panes: sidebar | transcript | file viewer. The rules,
applied uniformly:

- **Dragging a handle changes size.** Both edges are `Split`s
  (`herdr.split.shell` for sidebar/detail, `herdr.split.file` for
  transcript/viewer). Sizes persist per split id; double-click a handle to
  reset. Dragging never hides anything.
- **Buttons change visibility.** Sidebar « collapses to the 46px rail (»
  brings it back); the viewer ✕ closes it. Chrome visibility persists in
  localStorage (`herdr.sideHidden`); *content* visibility lives in the URL
  hash (the viewer is open iff the route says so) — deep links and back
  button stay honest.
- **Collapse state survives reload.** That includes sidebar group fold state
  (`herdr.groupsClosed`).
- On phone nothing splits: the sidebar and detail swap as full-screen pages,
  the viewer is a full-screen overlay. `useMediaQuery(WIDE)` picks the branch
  in JSX; the phone paths never mount split machinery.

### State

- **Routing is the URL hash**: `#/agent/<pane>` and
  `#/agent/<pane>/file/<path>`. Back button closes things for free; deep links
  work from push notifications. New surfaces should extend the hash route, not
  add parallel state.
- **The server is the source of truth.** Hooks wrap fetch + SSE
  (`useRoster` → `/api/roster/stream`, `useAgentSession` → per-pane event
  tail with offset resume); components render what they're given. Optimistic
  local echo (sent bubbles) reconciles against the confirmed record when it
  arrives in the session file.
- **localStorage keys are all `herdr.*`** — current registry:
  `herdr.sideHidden`, `herdr.groupBy`, `herdr.groupsClosed`,
  `herdr.fileHist.<pane>`, `herdr.split.<id>` (resizable-split layouts),
  `herdr.lastKind` (agent kind for one-click spawns), `herdr.homeView`
  (phone home surface: list | cards), `herdr.liveTail` (live TUI tail
  open | closed while an agent works), `herdr.textDraft.<pane>` and
  `herdr.attDraft.<pane>` (composer draft text/attachments — survive iOS
  PWA eviction), `herdr.deckOpen` (signals deck folded on the overview).
  Add new ones to this list.
- SSE cannot report a 401, so auth is probed with a plain fetch first
  (`useRoster`) — keep that pattern for new streams.

## Testing & verification

- Server: `node --test test/*.test.mjs` from the repo root. Screen grammars
  (`test/screen.test.mjs`) and adapter translation (`test/adapters.test.mjs`)
  are fixture-tested against VERBATIM pane captures / session records — when
  a TUI update changes a grammar, capture the new screen and update the
  fixture, don't guess.
- `test/md.test.mjs` covers the web markdown renderer by transpiling
  `web/src/md.ts` through the esbuild vendored under `web/node_modules`
  (skips cleanly when web deps aren't installed).
- UI: `npm run check` (types) is the gate; there's no component test rig yet.
  For visual verification, the daemon at :7683 serves the last build — a
  headless chromium screenshot against a real pane URL works and has been the
  practice (see dev-notes; `--timeout`, not `--virtual-time-budget`: the SSE
  stream never lets the page go idle).
- Dev loop: `cd web && npm run dev` → :5173 with HMR, `/api` proxied to :7683.
  Remember :7683's UI is stale until the next `npm run build`.

## Non-goals

Multi-tenant auth, open-internet hardening, and terminal emulation. It's a
personal daemon on a tailnet that *replaces* the terminal view; anyone who can
reach the port can drive the agents, and that's the documented deal.
