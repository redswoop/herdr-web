# herdr-web TODO

Working list for batching fixes. Each item: what's wrong, the shape of the
fix, where it lives, what's still undecided. Pick a handful, do them in one
pass, strike them off (move to Done with the commit sha).

Status tags: `[idea]` not yet shaped · `[shaped]` ready to build · `[wip]` · `[blocked]`

---

## 1. Command deck → status bar `[done 9e3bdb0 + 65c5044]` — header sub line is the status bar; deck row + Alt+digit gone (#2 revives chords)

**Problem.** The F-key deck (`1new 2rewind 3resume 4compact 5effort 6perms
7model 8context`) is a full row of buttons parked above the composer on every
claude chat. Most of the time it's noise. And half of it repeats what the
header already says: the sub line shows `model · effort · ctx · cwd`, the
AUTO chip *is* perms, and the IDLE chip is session state.

**Shape.** Collapse the deck into a thin status line whose readouts are the
controls:

| segment | shows | tap | long-press |
|---|---|---|---|
| model | `fable` | model pick list | — |
| effort | `high` | effort pick list | — |
| context | `100k ctx` | context breakdown (today's `/context`) | **compact now**, with a confirm |
| cwd | `~/src/herdr-web` | open the file browser at cwd | — |

- **perms slot goes away.** The AUTO / YOLO mode chip up top already does it.
- **new / rewind / resume** are versions of the session, not settings. They
  move under the status chip (IDLE / WORKING): tap it → small menu
  `new · rewind · resume`. That chip's already "the session's state", so the
  session's lifecycle verbs living there reads right.
- Alt+digit gets freed up for session switching (see #2); deck verbs get
  their own bindings there.
- Header sub line: once the status bar carries model/effort/ctx/cwd, the sub
  line drops them (or the status bar *is* the sub line — see open questions).

**Where.**
- web: `web/src/components/CommandDeck.tsx`, `web/src/components/AgentView.tsx`
  (header `.sub` ~L397, mode chip, status chip, deck mount ~L504)
- Capra: `mobile/src/components/CommandDeck.tsx`, `mobile/src/components/AgentHeader.tsx`
- shared: `shared/src/commands.ts` (`DECK_VERBS`, `sessionReadout`)
- manifests: `lib/adapters.js` `CLAUDE_COMMANDS`
- e2e: `e2e/tests/command-deck.spec.ts` (mock only — never test effort/model
  against real claude, it saves a default to settings.json)

**Open.**
- Status bar where: bottom (above composer, where the deck is now) or fold it
  into the header sub line and kill the bottom row entirely? Bottom is closer
  to the thumb on the phone; header saves a row.
- Phone has no long-press discoverability — does compact also need to be
  reachable from the context breakdown sheet? (Probably yes: a "compact now"
  button inside it, long-press is the shortcut.)
- Context readout could carry a fill hint (e.g. tint as it nears the window)
  so it earns its space as a status light.
- Same treatment for pi / codex / grok once their manifests land.

---

## 2. Keyboard shortcuts `[idea]`

**Want.** Alt+1…9 jumps between sessions (sidebar order), not deck slots.
Then a real keymap for the common actions: interrupt, toggle mirror, open
file browser at cwd, focus composer, new chat, the deck verbs
(model/effort/compact/rewind/resume).

**Where.** Today's Alt+digit lives in `web/src/components/CommandDeck.tsx`;
session order comes from `Sidebar.tsx`.

**Open.** A `?` cheat-sheet overlay. Don't fight the browser/OS (Alt+digit
is tab-switch in some Linux browsers? check), and nothing fires while the
composer has a modifier-free keystroke.

---

## 3. Composer button sizing `[done 5dec5a2]` — web only; Capra was already even

**Problem.** The keyboard toggle is tiny next to the huge send button; the
attach button is bigger but also off. Three buttons, three unrelated sizes.

**Shape.** One hit-target size for the secondary buttons (kbd, attach), send
stays primary but in proportion. Check web + Capra together.

**Where.** `web/src/components/Composer.tsx` (`.kbd-toggle`, `.attach`, send),
`web/src/style.css`; Capra composer in `mobile/src/components/`.

---

## 4. Model pick doesn't commit `[done a5d3266]` — bug

**Problem.** Picking a model from the deck sends `/model <alias>`, and claude
then asks which model / to confirm — but no prompt card shows up. Had to drop
to the key pad and hit Return to commit it.

**Shape.** Capture the confirm screen claude shows after `/model <alias>`
(2.1.312+) and either render it as a prompt card or auto-answer it if it's a
pure "are you sure". Use the e2e mock or snapshot/restore
`~/.claude/settings.json` — `/model` saves a default.

**Where.** `lib/adapters.js` (`CLAUDE_COMMANDS`, claude prompt detection),
`web/src/components/BlockedCard.tsx`.

---

## 5. Raw TTY from the browser/phone `[idea]`

**Want.** A real terminal on a herdr pane (xterm.js) for the stuff agents
can't do — `sudo`, interactive logins, a quick `htop`. From the phone.

**Shape.** ScreenMirror already shows the pane's screen; this is the
interactive version: xterm.js wired to the pane's pty over a websocket, or a
fresh shell pane spawned through herdr and opened in that view.

**Open — big decision.** `ARCHITECTURE.md` lists "terminal emulation" as a
**non-goal** ("a personal daemon … that *replaces* the terminal view"), so
this reverses a written decision; update the doc whichever way it goes.
Security is the other half — a shell over the network is root via sudo.
Token-required already holds off-loopback (and :7683 is on Funnel); want a
separate opt-in flag on top, maybe tailnet-only even when Funnel is on.
Phone keyboard: needs the key pad (Ctrl/Esc/Tab/arrows), which we have.

---

## 6. Desktop mode: visual compression `[idea]`

**Problem.** Desktop (wide) layout is good but loose — too much padding/
chrome for a big screen.

**Shape.** Density pass at the `WIDE` breakpoint: tighter transcript bubbles,
header, sidebar rows, docked file viewer. Needs a screenshot walkthrough
together to pick the targets.

---

## 7. File viewer: sticky headers `[done 13112d1]`

**Problem.** In a directory listing, the header (path + sort controls)
scrolls away.

**Shape.** Header row `position: sticky` (web); split it out of the
ScrollView (Capra).

**Where.** `web/src/components/FileViewer.tsx`, `mobile/src/components/FileViewer.tsx`.

---

## 8. File viewer: swipe between videos `[done 867d6a6 web, a2fb7cd Capra]` — Capra checked on Android emulator, not iOS

**Want.** Swipe to the next video in the same folder, like images.

**Shape.** Capra already has an image gallery (siblings filtered by
`IMG_RE`, swipe moves the card). Generalise it to videos (own sibling list,
pause the outgoing player). Web: arrow keys / swipe the same way.

**Where.** `mobile/src/components/FileViewer.tsx` (~L77–135 gallery),
web FileViewer.

---

## 9. File viewer: folders-first as a preference `[done 13112d1]` — in the sort menu

**Problem.** Folders always sort to the top. Armen hates it; others won't.

**Shape.** A toggle next to the name/size/date sort controls, stored with the
existing order key (`DirOrder` already round-trips through kv, same key on web
and Capra).

---

## 10. File viewer: sort by kind `[done 13112d1]` — sort is one menu (no 4th column on a phone)

**Shape.** Fourth sort key: extension/type (images, video, text, …), name
within. Goes with #9 — same `DirOrder` plumbing.

---

## 11. Markdown + code rendering in the viewer `[idea]`

**State.** `.md`/`.markdown` already render pretty by default (with a raw
toggle) on web and Capra. What's missing is syntax highlighting — in fenced
code in markdown, and for source files viewed raw.

**Shape.** A highlighter (Shiki or highlight.js) in the web viewer + the
transcript's fenced blocks; Capra needs something RN-friendly. Theme it from
the cyber palette, not the library's.

**Open.** Did a markdown file show up raw for you? If so, which one — maybe
an extension we don't sniff (`.mdx`, `README` without extension).

---

## 12. Apple Watch app — first real run `[wip]` — big

**State.** Not a branch: it's untracked `watch/` in the main checkout
(XcodeGen SwiftUI project, built 2026-10-25). Verified only in the simulator
on blackstar (`watch/sim.sh`): roster, pane tail, all 5 blocked-card kinds
from fixtures, one real send into a live claude pane. Polls (watchOS allows
no long-lived sockets), server `?lite=1` transcript keeps a poll ~14 KB.
Never been on Armen's wrist.

**To get it on the watch.**
1. Commit `watch/` (own branch or main — it touches nothing else).
2. Device install from blackstar's Xcode (signing, Series 8 paired to the
   phone). Today it's WKWatchOnly; that's fine for a first run.
3. Enrolment: today it needs server + token typed in. Real path is Capra
   handing them over via WatchConnectivity (native Swift in `mobile/ios`).
4. Then: does it feel right — crown scroll, dictation, quick replies, stop.

**Later.** Fold into Capra's EAS build as a companion target; notifications.

---

## 13. Out-of-band status: gaffer integration `[shaped]` — big; gaffer side moved 10-26 → 11-01, herdr-web side not started

**Want.** Long work an agent kicks off (renders, training, copies) lives on
gaffer's board, not in the transcript. herdr-web should show it next to the
session that started it.

**Gaffer as of 2026-11-03.** v0 (10-26), then observers, actions, `gaffer
wait`, host hold/drain + the shutdown hook, leases with yield, and priority
preemption (11-01). Lease `--pid` and `kinds/hf` are still uncommitted in
`~/src/gaffer`. One controller for both boxes, on stormer's tailnet IP
(`listen = "auto:8097"`). Mospeada's agent reports to it, so herdr-web needs
one gaffer address, not one per host. The manual is `~/src/gaffer/README.md`.
- **API:** `GET /api/status`, `GET /api/stream` (SSE), `GET /api/items/{id}`
  + `/log`, `POST /api/items/{id}/{verb}` (pause, resume, cancel, retry, ack,
  and actions like ship).
- **States:** needs-you, review, failed, stalled, running, **yielded** (gave
  the card to a lease: says to whom, comes back by itself), queued (with a
  reason), paused, held.
- **Board header per host:** slots, plus who holds a resource and how long
  it's been idle (`stormer gpu 1/1 (qwen llm, idle 19m)`). ComfyUI's queue is
  already a gaffer observer.
- **Agents already use it:** the global `CLAUDE.md` tells every session to
  start long work with `gaffer run` and quote the id, then `gaffer wait ID` in
  the background. So transcripts already carry `#341 queued  <title>` lines
  from Bash calls.
- **Gaffer's "Not yet" list wants this:** a web board, plus ntfy action
  buttons wired to `POST /api/items/ID/do`. Layer 3 below could be that board.
- **The reverse direction was tried and dropped:** `observers/herdr`
  (10-26, removed in gaffer-private `b5f66aa` on 11-01) put herdr sessions on
  gaffer's board. So data flows one way, gaffer → herdr-web.

**Shape, in layers.**
1. **Chip it.** Parse item ids only from Bash calls whose command is
   `gaffer run|submit|wait|show`, and from their `#N queued` / `#N ...`
   output. A bare `#341` in prose means too many other things (PRs, issues).
   The chip opens an item card: state, progress bar, ETA, log tail, live over
   `/api/stream`. Ready to build.
2. **Badge the session.** Items from a pane show as a badge on its roster row
   and header ("2 jobs · 43%", or "yielded to qwen"). The link is now a
   one-liner in gaffer: herdr sets `HERDR_PANE_ID` / `HERDR_TAB_ID` /
   `HERDR_WORKSPACE_ID` in every pane, and `gaffer run` copies only
   `PATH VIRTUAL_ENV CONDA_PREFIX` into the item's `Env`
   (`~/src/gaffer/internal/cli/cli.go:295`). Add the three `HERDR_*` vars
   there and the item records its pane; items already record `cwd`. Until
   then, the ids from layer 1 link the items a transcript mentions.
3. **Board panel.** A gaffer view in herdr-web, in `gaffer ls` order (needs
   you, review, failed, stalled, running, yielded, queued), with the host
   header. Actions as buttons; ship only ever on Armen's tap.
4. **Push.** Gaffer already alerts over ntfy, and herdr-web pushes blocked
   agents. Leave it, unless ntfy's lack of action buttons gets annoying.

**Decided by the gaffer work.** Generic "status source" vs gaffer-specific:
gaffer has become the aggregation point (ComfyUI arrives as an observer, and
upq was folded into the `upscale` kind), so herdr-web talks to gaffer only.

**Open.**
- **Auth:** the controller has a token. Proxy it through herdr-web's
  `server.js` (a `/api/gaffer/*` pass-through, token server-side) so the
  browser and Capra never hold it.
- **Pane ids are per host:** a mospeada item's `HERDR_PANE_ID` has to be
  matched against mospeada's roster, not stormer's. The item's `host` field
  carries that.
- **Capra:** the card for layer 1 and the badge for layer 2 are cheap; the
  board panel for layer 3 is a web-first job.

---

## 14. Multi-host on the web client `[shaped]` — big

**State.** `PLAN-MULTIHOST.md` phases 1–3 are done (blackstar node, server
whoami/link/CORS, shared + Capra). Phase 4 — web — never happened. The
plumbing it needs is mostly already shared: `shared/src/api.ts` has the
server registry, `splitHost`/`joinHost` (`w19:p1@blackstar`),
`apiUrl(path, host)`, host colours; the server answers cross-origin `/api`
with open CORS (token-gated, cookie never crosses — `server.js` ~L1610).

**What web is missing.**
- A registry the web can hold: primary = the origin it was served from
  (cookie auth, as today); extra hosts = `{baseUrl, token}` in
  `getPlatform().kv` (localStorage). Tokens in localStorage is the price.
- Settings UI: server list (add / remove / re-probe / colour) + per-host QR
  via `/api/link` — Capra's `ServerList.tsx` is the reference.
- Enrolment: paste a `capra://settings?…` link, or a "add this host" button
  when you open another host's web UI directly.
- Every web call site that still builds a bare `/api/...` URL instead of
  going through `apiUrl(path, host)`: grep `fetch(`/`EventSource(` in `web/src`.
  `FileViewer`'s `fileUrl` is one.
- SSE: `EventSource` can't send headers, so other hosts' streams go
  `?token=` — same as Capra.
- Host chip / `host` group mode / host step in the launcher (hidden with one
  server) — shared launcher model may already carry it.

**Watch for.** Mixed content — the web is served over HTTPS (Funnel/serve),
so every peer has to be HTTPS too (blackstar is, via `tailscale serve`).
The DNS-rebinding Host check (`faf129d`) is fine with a token but verify a
cross-origin no-token loopback host fails cleanly, not silently.

---

## 15. Web: rename / close sessions and workspaces `[done 96797a9]` — small

**State.** Server endpoints exist and are e2e-tested
(`POST /api/agent/:pane/rename|close`, `/api/workspace/:id/rename|close`),
and the client calls are already in `shared/src/api.ts` (`renameAgent`,
`renameWorkspace`, close…). Capra wires them to long-press on a row /
workspace header and a tap on the agent header name. Web has no UI for any
of it.

**Shape.** Click the agent name in the header → inline rename. Sidebar row
and workspace header get a `⋯` menu (and right-click) with rename / close;
close asks first. Maybe F2 = rename the current session (goes with #2).

**Where.** `web/src/components/Sidebar.tsx`, `AgentView.tsx` header,
`Overview.tsx` cards. Copy the confirm wording from `mobile/src/manage.ts`.

**Capra leftover (uncommitted since 10-31).** Long-press on an agent row in
Capra's project-card overview (`mobile/src/components/Overview.tsx`) opens
the same `agentMenu` as the list rows. Wants its own commit.

---

## 16. File viewer: lightbox for images + video (web) `[done 867d6a6]` — small

**Want.** An image or video in the docked side-rail viewer is postage-stamp
sized on a big screen. Click it → full-window lightbox (dimmed backdrop, Esc /
click-out closes). Pairs with #8: arrow keys step through siblings inside the
lightbox.

**Where.** `web/src/components/FileViewer.tsx` (`.file-img`, `.file-video`),
`web/src/style.css`. Video keeps its playhead when it moves into the lightbox
(reparent the element or hand over `currentTime`).

---

## 17. File viewer: home + pinned places `[done fc906d5]` — pins server-side per host (state dir), Capra ⌂ sits in the places row not the bar

**Want.** Two jumps in the viewer's header bar, always one tap away:
- **⌂ home** = the session's project root. Server resolves it: the git
  toplevel of the session cwd, falling back to the cwd itself (a session
  started in `src/foo/lib` still lands on `src/foo`). Dimmed when you're
  already there.
- **pins** = places you always want, e.g. `~/Sync` (the syncthing drop,
  present on every box). A ☆ on the current folder pins/unpins it; pins show
  as a short row/menu next to ⌂. Stored as `~/`-relative paths so one pin
  means the right folder on each host.

**Where.** `web/src/components/FileViewer.tsx`, `mobile/src/components/FileViewer.tsx`,
server for the root lookup (`git rev-parse --show-toplevel`, cached per cwd).

**Open.** Pins per device (kv, zero server work) or per host server-side
(`~/.config/herdr-web/`) so web and Capra share them. Leaning server-side:
you pin on the desktop and expect it on the phone.

---

## 18. Agent instructions: land + widen the herdr context hook `[wip — 1+3 done 591cc77; 2 blackstar install + 4 pi/codex/grok open]`

**State.** Built 2026-10-28 in another session, **uncommitted**:
`docs/agent-context.md` (path-chip rules, viewer media kinds, SendUserFile
presence, markdown that renders, phone input) and
`scripts/agent-context-hook.py` (SessionStart hook, fires when `HERDR_ENV=1`,
skips subagents, branches on the claude.ai bridge id). Installed in
`~/.claude/settings.json` on stormer and working (this session got it).
README section written too.

**To do.**
1. Commit it (docs + script + README + the `server.js` MIME comment).
2. Install on blackstar (`--install` there).
3. Teach it the things that ship next: pins/⌂ (#17), gaffer chips (#13),
   lightbox (#16) — the doc is the only place agents learn client features.
4. pi / codex / grok get nothing today. Each harness has its own
   instructions hook (pi extensions, codex `AGENTS.md`/hooks, grok ?) —
   find the equivalent or fall back to a generated `AGENTS.md` snippet.

---

## 19. Capra lanes: many JS builds in flight on one phone `[idea]` — medium

**Want.** Several work lanes (worktrees/branches: `scene`, `mobile`, main…)
each with their own Capra JS, all installable on the phone, switching
between them in a tap, without one lane's push clobbering another's.

**Today.** One TestFlight build follows one EAS channel (`production`);
`ios-update.yml` publishes only from main. A second lane means either
pushing over main's bundle or a dev client tethered to Metro.

**Shape.** Lanes = EAS Update branches, one installed native build.
- **Publish.** `ios-update.yml` on any pushed branch → `eas update --branch
  <git branch>` (channel per lane, created on first publish). Main stays
  `production`. A local `npm run lane` for unpushed worktrees.
- **Switch.** Settings → Lane picker (production + known lanes) and a deep
  link `capra://lane?branch=scene` (QR from the web, like enrolment). Uses
  expo-updates' runtime channel override, then fetch + reload. "Back to
  production" always there.
- **See it.** A lane badge in the header when you're off production, so a
  stale lane never passes for main. About row shows lane + update id.
- **Server too.** A lane usually has its own herdr-web instance (rail ran on
  :7693). The lane link can carry `server=` so switching lane also points
  at the right backend; multi-host already holds several servers.

**Limits.** Every lane must share the installed build's `runtimeVersion`.
A lane that adds a native dep can't ride OTA — it needs a `[build]`, and
until main catches up, that build breaks the others. Escape hatch for a
native-heavy lane: a second app variant (`dev.redswoop.capra.dev`, own
icon) — costs native builds against the 30/month.

**Verify first.** That expo-updates 57 lets a release build switch channel
at runtime without `disableAntiBrickingMeasures` (the API has moved across
SDKs: `setUpdateURLAndRequestHeadersOverride` vs
`setUpdateRequestHeadersOverride`). If it can't, the fallback is the
variant app or a dev-client lane.

---

## 20. Web: some chats repaint much slower than others `[idea]` — bug

**Problem.** Certain chats are visibly slow to repaint in the web UI. Example:
the ArmenSCAD setup chat (a screenful of prose dense with inline code chips).
Not reproduced or profiled yet. Armen sees it on switching into the chat too,
so it isn't only scroll paint: trace the switch (React + markdown + first
paint) as well.

**Not size.** Session file stats, 2026-10-31:

| session | file | prompts | tool_use | assistant text | `code` spans |
|---|---|---|---|---|---|
| armenscad (slow) | 4.4 MB | 2 | 69 | 5k chars | 56 |
| herdr-web | 23.2 MB | 50 | 653 | 38k | 173 |
| homarr | 22.6 MB | 76 | 387 | 62k | 187 |
| minecraft | 27.6 MB | 4 | 264 | 12k | 34 |

The slow one is the smallest on every count, so history length, tool steps and
payload don't explain it. What stands out is density: ~11 code spans per 1k
chars against 3–5 for the rest.

**Suspect (unmeasured).** Paint cost of glow on what's in the viewport. In
`web/src/theme-cyber.css` every `.msg code` gets `--glow` (two shadows, 3px +
14px blur, L479) on top of `--phosphor` on all of `.msg.assistant` (1px + 12px,
L475). A viewport of prose + chips is the worst case; chats that are mostly
collapsed pills barely pay it. Also in the mix: the 14fps rain canvas under
`.detail`, which is 93% opaque, and `backdrop-filter: blur(14px)` on the bars.
Those are the same for every chat, so they'd only amplify it.

**Measure first.** Playwright chromium with a performance trace on the mock:
one chip-dense message vs one plain, same viewport, then again with
`.msg code { text-shadow: none }`, then rain off. Paint/raster ms per frame
tells us which it is. Armen's slow case was on Brave on the Mac; check there
too, headless won't match his GPU.

**Candidate fixes.**
- Lighter chip glow (one small shadow, or none). Changes the look: Armen's call.
- `content-visibility: auto` on transcript turns. No rule like it exists today.

**Separate find.** Web never passes `tail`: `AgentView.tsx:46` calls
`useAgentSession` with no opts, so it loads the whole transcript on every open
even though the server windows it (`?tail=`, turn-aligned). Doesn't explain
this bug, since the big chats would be the slow ones, but it's a cheap win for
the 20 MB+ sessions.

---

## 21. Web: a way back to the overview `[done a1ac38f]` — the HERD mark goes home; `g h` waits on #2

**Problem.** The overview shown on first load (no chat open) has no way back
once a chat is open, short of editing the URL or reloading to `#`.

**Shape.** Make the HERD logo in the sidebar header go home (`location.hash =
''`, the path the mobile back button already takes in `web/src/App.tsx:116`).
Maybe `g h` or similar once #2 gives us a keymap.

**Where.** `web/src/components/Sidebar.tsx`, `web/src/App.tsx`.

**Fallout (open).** The button's `aria-label="overview"` renamed the h1's
accessible name from "herd" to "overview", so two phone e2e tests that look
for the "herd" heading fail every run: `e2e/tests/auth.spec.ts:16` and
`e2e/tests/roster.spec.ts:41`. Fix: drop the aria-label (the button's text
already names it) or update the tests; check `home.spec.ts` first.

---

## 22. Web: tabs for the chats in a workspace `[wip — strip landed 2026-10-31; keep-alive + sidebar next]` — big

**Want.** A browser-style tab strip over the chat: every chat in the current
workspace is one click away, the way it is in the herdr TUI. Armen calls this
huge for the web client.

**State.** The data's already here: `Agent` carries `workspaceId` + `tabId`,
the roster carries `tabs` and `workspaces`, and tab create/close/rename events
already drive it (`server.js` ~L302). The sidebar shows tab sub-rows in `space`
grouping. What's missing is the strip, and chat views that survive a switch.

**Landed (uncommitted, 2026-10-31).** `web/src/components/TabStrip.tsx` above
`AgentView` in `App.tsx`, wide only, shaped like herdr's own tab bar: dim
space name at the left (click: rename/close space), then one pill per chat in
herdr's tab order (`workspaceTabs()` in `shared/src/roster-groups.ts`,
host-scoped) — tab number + name cut at 18 chars, the full name/agent/status/
cwd on hover, the open one lit, blocked ones red. Order never shifts. ＋ aims
the launcher at the space. Right-click: rename/close; closing the open chat
lands on its neighbour. Always shown, even for a one-chat space.
Two earlier shapes rejected: a fat 34px row (too much room) and the mates
trailing the title inline (title floats, tabs reflow on switch).
Alongside: the header's `model · effort · ctx · cwd` line moved behind a
**details chip** (model + ctx on it, heat-tinted), so the bar is one line
and the `.bar` height dropped from 60 to 48px. Readouts inside are
unchanged (nested Pop). e2e: `tabstrip.spec.ts`, `command-deck.spec.ts`.
No keep-alive yet — switching still remounts.

**Since `584c991` (uncommitted, live on stormer since the 11-01 08:41
bounce).** Each pill has a × (shown on hover and on the lit tab; it keeps
its width so pills don't jump), middle-click closes a pill, and pills take
keyboard focus (Enter/Space opens). A pill is now a `div role=tab` because
the × is a button and buttons can't nest. The close flow is one function,
`confirmCloseAgent()` in `web/src/manage.ts`, shared with the context menu.
Two new tests in `e2e/tests/tabstrip.spec.ts` (× confirm/decline/neighbour,
middle-click closes the pill, not the chat you're reading).

**Shape.**
- Strip at the top of `.detail`, wide layout only: status dot, name, blocked
  marker that's loud enough to catch from another tab. Order = herdr's tab
  order, so it matches the TUI.
- `+` = new tab in this space, skipping the place picker (`SpawnTarget` with
  `workspaceId`). `×` closes, with the confirm from #15. Double-click renames.
- Sidebar click picks the workspace's last-viewed tab, or that exact chat if
  the row is a chat (see open question).
- Each tab keeps its scroll position, composer draft, and docked file.

**Keep-alive.** Today `AgentView` is `key={pane}`, so every switch tears it
down and refetches. Tabs should stay mounted so switching is instant, which
also sidesteps most of #20's slow switch. Bound it: LRU of ~4 mounted views,
and hide the rest off-DOM. Each mounted view holds an SSE stream, and plain
HTTP/1.1 caps a host at 6 connections (fine over HTTPS/h2 via `tailscale
serve`, tight on direct :7683). Wants `tail` from #20 as well.

**Where.** New `web/src/components/TabStrip.tsx`, `web/src/App.tsx` (the
`detail` block, route), `AgentView.tsx`, `Sidebar.tsx`, a pure tab-order helper
in `shared/src/roster-groups.ts` so Capra can use it later.

**Open.**
- Does the sidebar change? Either it stays as is, or it becomes a list of
  workspaces with chats living in the strip. The second is the real payoff
  and the bigger redesign.
- A strip entry per chat (agent pane) or per herdr tab? A herdr tab can hold
  several split panes. Leaning per chat, non-agent panes skipped.
- `Alt+digit`: #2 gives it to sessions in sidebar order; with tabs it should
  mean tabs in this workspace.
- Chats with no workspace mates (a one-chat space) probably hide the strip.
- Should clicking a tab also focus it in the TUI? Leaning no.

**Depends on / touches.** #15 (rename/close), #2 (keys), #20 (switch speed),
#21 (overview), #1 (the deck sits right below the strip, so count the rows).

---

## 23. Select, quote and highlight in the transcript `[idea]` — medium

**Want.** Select part of a message and do something with it: copy it, quote
it back to the agent, keep it highlighted. Armen: no AI chat client does
this well, so it's a place herdr-web can be better than the native apps.

**State.**
- **Web:** native selection works. Bubbles are `user-select: text`, and the
  click handler in `web/src/components/Transcript.tsx` (~L66) already
  steps aside when a drag-select ends on a chip, so a drag never opens a file
  or copies a chip by accident. Nothing acts on a selection beyond the
  browser's own copy.
- **Capra:** no partial selection at all. `selectable` is off on transcript
  text since the iOS black-box bug (`mobile/src/components/MdView.tsx:79`):
  selectable Text inside FlatList cells renders blank under Fabric. Long-press
  copies the whole bubble (`CopyBubble`, `mobile/src/components/Transcript.tsx:343`).

**Shape, in layers.**
1. **Selection bar (web).** A small floating bar over a live selection:
   Copy · Quote · Highlight. Quote drops `> the selection` plus a blank line
   into the composer, with the cursor after it, so you write the follow-up
   right there. Also on a key: `q` quotes the selection (goes with #2).
2. **Select mode (Capra).** Long-press bubble → "Select text" opens the
   message on its own screen as selectable text in a plain ScrollView, not
   in a FlatList cell, so it stays clear of the black-box bug. Native iOS
   selection handles, with the same Copy · Quote · Highlight on top.
   Claude's iOS app does roughly this; the quote-to-composer part is ours.
3. **Highlights that stick.** A marker pass you can come back to: saved
   server-side per session (session id + event uuid + text offsets, plus the
   quoted text so it survives a re-render), painted in the transcript, and
   listed in a "highlights" sheet per chat that jumps to each one. This is
   the part nobody else does.

**Open.**
- **Layer 3 anchors:** transcripts window (`tail` / paging), so a highlight
  in an old turn may point at an event that isn't loaded. The sheet has to
  page the turn in before it can jump to it.
- **Quote format:** a plain `>` quote for every agent, or also tell the
  agent which turn it came from? Plain `>` reads fine to all of them.
- **Highlights per device or shared?** Shared is the point: mark it on the
  phone, find it on the desktop. That means storing them on the server, the
  same call as the #17 pins.
- **Highlight → agent:** "send all my highlights from this chat as a quote
  block" might be the real killer feature (a reading pass, then one reply).

**Where.** `web/src/components/Transcript.tsx`, `Composer.tsx` (an insert
hook), `mobile/src/components/Transcript.tsx` + a new select screen, and
`server.js` + a small store for layer 3.

---

## 24. Closing a chat isn't scary: no alert, undo instead `[shaped]` — medium

**Want.** Armen: closing a tab should feel like closing a browser tab.
- No browser `confirm()` popup. It's ugly and blocks the page.
- A "don't warn me again". With it on, a close just closes.
- After a close, a notice with **reopen**, which resumes the session.

With undo, the warning stops being the safety net, so turning it off is safe.

**State.**
- **Web:** `confirmCloseAgent()` and the workspace close both use
  `confirm()` (`web/src/manage.ts:57`, `:74`).
- **Capra:** `Alert.alert` (`mobile/src/manage.ts:81`, `:106`).
- **Server:** close is a hard `pane.close` (`server.js` ~L1989).
- **Resume already works:** `createChat({ kind, cwd, workspaceId, name,
  resume })` accepts a session id for claude, grok, codex and pi
  (`server.js:1006`), and the roster's `Agent.sessionId` has the id. So
  reopen is mostly client work.

**Shape.**
1. **Inline confirm (web).** The first click on × turns that pill's × into a
   red "close?" for ~3 s, and a second click closes. Context-menu close: a
   confirm row inside the same `Pop`. Workspace close: a small `Pop` with
   the pane count and a "don't ask again" checkbox.
2. **Don't warn me again.** The checkbox in that confirm, plus a toggle in
   prefs. Stored in `lib/prefs.js` (server-side), so phone and desktop agree.
3. **Closed → reopen.** Before closing, the client keeps `{kind, cwd,
   workspaceId, name, sessionId}`. Afterwards: a toast "closed fix-auth ·
   reopen" for ~10 s, plus a short "recently closed" list (Ctrl+Shift+T on
   web, a row in Capra's list). Reopen = `createChat` with `resume`. With no
   `sessionId` there's no reopen button; the toast says it can't come back.
4. **Capra:** replace the `Alert.alert` with the same flow. Capra's
   `toast.tsx` is text-only today, so it needs an action button.

**Open.**
- Reopen lands as a new tab at the end of the space, not where it was.
  Fine, or move it back (does herdr have `tab.move`?).
- Workspace close: reopen all of its chats, or reopen nothing?
- A chat closed while it's working: still warn, even with warnings off? I
  lean yes; see #25.

**Where.** `web/src/manage.ts`, `TabStrip.tsx`, `ui/ContextMenu`/`Pop`, a web
toast; `mobile/src/manage.ts`, `mobile/src/toast.tsx`; `lib/prefs.js`.

---

## 25. Closing a chat with background tasks still running `[idea]`

**Want.** Armen: an agent with background tasks asks about them when it's
closed, and we need to handle that.

**State.** Our close is `pane.close`, a hard kill with no `/exit`, so today
nothing gets the chance to ask. Background work dies with the pane, or, for
claude 2.1.310+, may get parked into a bg worker (see the parked-sessions
notes in memory). Not reproduced; needs a test on a throwaway claude pane
with a background `sleep 300` running.

**Shape.**
- **Know before closing.** Find live background work for the pane: claude
  background Bash/agents started in the transcript with no finish, and
  gaffer items started from the pane (#13, layer 2). Show it in the confirm:
  "2 background tasks still running: close anyway / cancel". This warning
  ignores #24's "don't warn me again".
- **If close goes graceful** (`/exit` first, `pane.close` as the fallback),
  the agent's own "background tasks are running" prompt would show as a
  blocked card in the chat instead of leaving the pane hanging.
- **Park instead of kill?** If claude can hand background work to its bg
  worker, offer "close, keep tasks running". Reopen (#24) then resumes into
  the parked session.

**Open.** What claude, codex, grok and pi actually do on exit with
background work. Repro each before building any of this.

---

## 26. Capra: question and plan cards are too big, and all at once `[shaped]` — bug

**Want.** Armen: on the phone the cards for AskUserQuestion, plan approval
and menus take up the whole screen, and they show every question at once
instead of one after another. Wants a fixture so they can be worked on
without a live agent.

**State.**
- **Every question at once, which also answers the wrong one.** The ask card
  maps every question in one card (`mobile/src/components/BlockedCard.tsx:68`;
  web does the same at `web/src/components/BlockedCard.tsx:60`). Each option
  sends just its digit (`i+1`), but the TUI shows one question at a time. So
  tapping an answer on question 2 while the TUI is on question 1 answers
  question 1.
- **Too tall.** The plan card prints up to 24 lines of plan text
  (`numberOfLines={24}`, BlockedCard ~L179) before the buttons. With the
  hazard tape and option descriptions, it fills the screen on Armen's Extra
  Large text size.
- **No fixture for most of them.** The only fixtures are `blocked-ask.json`
  (one question, two options) and `blocked-permission.json`. There's nothing
  for a multi-question ask, a multiSelect, a plan, a menu with a free-text
  row, or grok's plan dialect.

**Shape.**
1. **One question at a time.** The card shows question `n/N`, with a dot
   stepper. After an answer, advance to the next question. The card is built
   from the tool call's input (`lib/adapters.js:1350`), not from the screen,
   so it doesn't know which question the TUI is on. Teaching
   `lib/screen.js` to read that would keep the card from drifting; until
   then, advance locally and re-sync on the next screen read. A final
   "submit" step if the TUI has one. Same fix on web.
2. **A height budget.** Cap the card at ~45% of the screen, so the
   transcript stays visible above it. Plan text collapses to ~6 lines plus
   "read plan", which opens it full-screen in `MdView` on its own screen
   (not a ScrollView inside the card, per the black-box rule). Descriptions
   go one line each, with a tap to expand. The tape and brackets get thinner
   on phone.
3. **Fixtures.** New `e2e/fixtures/blocked-*.json`: a 3-question ask (one
   multiSelect, long descriptions), a long-markdown plan, a menu with a
   free-text row, and a grok plan. Each gets a matching `screen-*.txt` of
   what the TUI shows, so the parse is tested too. Web e2e uses them as they
   are. For Capra, a "cards" mode on the lab screen (`mobile/app/lab.tsx`,
   `capra://lab`) draws each fixture in a fake chat, for the
   simulator/emulator loop and screenshots at Extra Large.

**Where.** `mobile/src/components/BlockedCard.tsx`,
`web/src/components/BlockedCard.tsx`, `lib/adapters.js` + `lib/screen.js`,
`e2e/fixtures/`, `mobile/app/lab.tsx`.

---

## 27. Signals: a real wall between the board and the agent remote `[shaped]` — medium

**Problem.** herdr-web is two products in one process. The agent remote
(roster, transcripts, blocked cards, composer) mirrors herdr. The home-lab
board (disk, gpu, gaffer, printers, sab, services, trackers, the push door)
knows nothing about herdr and takes input from other systems and from any
script that POSTs JSON. They share one event loop, one libuv pool, one page
and one restart, so a board problem becomes a remote problem. On 2026-12-09
three of the six review fixes were exactly that: a hung `statfs` on the NAS
could freeze transcript reads, one malformed tracker face blanked the chat,
and the signals stream was the phone's biggest battery cost. Bouncing the
server to ship a printer tweak also re-notifies the phone about agents.

**Shape.** Split the backend, keep one UI (Armen agreed 2026-12-09; one home
page showing both is the point).

- **Signals daemon**: its own process and systemd user unit. Owns
  `lib/probes/*`, `SignalStore`/`SignalRunner`, acks (`acks.json`), the push
  door and `signals.json`.
- **herdr-web proxies `/api/signals*`** to it (snapshot, stream, act, push).
  Clients, token auth, Capra and `scripts/signal.mjs` change nothing.
- **`herd` beats and workspace recaps stay in herdr-web** (they read the
  roster and session files) and push into the daemon through the same door
  as everything else. The push door becomes the one contract.
- **Session attachment** (`attach.cwd` → pane, `provenanceOf`) needs the
  roster: it stays on the herdr-web side of the proxy or on the client,
  where it already is.
- **Client treats the daemon as untrusted**: `shared/src/normalize-signal.ts`
  and the web `Guard` boundary (both 2026-12-09) are the start; Capra has the
  normaliser but no boundary yet.

**Where.**
- server: `lib/signals.js`, `lib/probes/*`, `lib/recap.js`, `lib/director.js`,
  `lib/probes/herd.js`, `lib/probes/scene.js`, signals routes in `server.js`
  (~L1890), `systemd/`
- clients: `shared/src/hooks/useSignals.ts`, `shared/src/rows.ts` (no change
  expected if the proxy is faithful)
- tests: `test/signals.test.mjs`, `test/bambu.test.mjs` move with the daemon;
  the HTTP side of `/api/signals` has no tests today

**Open.**
- Proxy, or let clients connect to the daemon as one more "host" (the
  multi-host fan-out already exists)? Proxy keeps auth in one place.
- Recap's GPU gate reads gaffer signals from the store in-process
  (`lib/recap.js` `gpuBusy`); across a process boundary it must ask the
  daemon, and fail closed when it can't.
- Do the frame-size fix here: changed keys only, history on the first frame.
  The 2026-12-09 fix only coalesces whole-store frames to one per 2 s.
- The demo instance (`lib/demo.js`, `DEMO_PROBES`): does it run its own
  daemon or none?
- Notifications on restart (`server.js` boot roster diff re-fires "N agents
  done") is a separate bug, but the split makes it rarer.

---

## Harvested from the repo docs `[triage]`

Pulled from `PLAN.md`, `PLAN-MOBILE-REFRESH.md`, `docs/PARITY.md`, the
README roadmap and the 2026-08-06 review backlog. Spot-checked against the
code where cheap; the rest may already be done — triage before building.

**Still open (checked)**
- Push on Capra (APNs) — no `expo-notifications` in mobile. PARITY's last
  unchecked box, PLAN-MOBILE-REFRESH phase 5. Needs an APNs key.
- Collie steals from the README roadmap: triage buckets (Needs you /
  Ready·unseen / Working / Recent), "Sent ✓" trust loop, snooze,
  destructive-input confirm (pattern-match `rm`/`sudo`/force-push before
  send). None in the code.
- Capra sends `?token=` in URLs, never an `Authorization` header. Hygiene,
  not a leak: the URLs only go app → own server over HTTPS, and the server
  doesn't log them (the share-sheet leak is fixed, see Done).
- `ARCHITECTURE.md` pre-dates the monorepo (one mention of `shared/` /
  `mobile/`). (README routes: done 109f42d.)

**Probably open (from docs, not checked)**
- New-chat redesign shared by web and Capra.
- Disk cache of the last panes for Capra cold launches.
- Motion setting (full / calm / off) on Capra.
- Non-agent panes in the roster.
- Web keyboard pass leftovers — folds into #2.
- Server: adapter capabilities object (collapse the `kind === 'grok'`
  branches); session-binding memoize; tail-read for classifyBlocked on big
  session files.
- EAS: cancel-in-progress doesn't cancel queued builds; `shared/**` pushes
  burn builds.
- `committed mobile/ios` means `app.json` version/infoPlist are dead config.
- Capra alt icon / splash, chamfers, ticker / scramble leftovers (cyber skin).

---

## Done

- **Markdown emphasis in the transcript** — `8e170a6` (2026-11-03, outside
  this list): `*em*`/`_em_` render (snake_case, `__init__`, `a*b*c` stay
  literal), bold carries nested inlines (em, code, links; `***both***`),
  headings strip inner `**` instead of doubling them. Capra uses the Chakra
  Petch italic faces (iOS won't slant a custom font). Web + Capra.
- **Capra paragraphs broke mid-sentence** — `34f01f2` (2026-11-03): the
  segmenter's soft cap (end at the next newline) and hard cap were both 2000
  chars, so the hard cut always won. Soft cap is now 1200; a hard cut that's
  still needed lands on the last space within 200 chars.

- **Capra share sheet leaked the token** — already fixed in `9c1af7b`
  (FileViewer downloads to cache, shares the local file). Only tokened share
  left is ServerList's `capra://settings` enrolment link, which is the point.
- **Capra `useRoster()` ×6 → 6 SSE streams** — already fixed in `9c1af7b`:
  one `RosterProvider` in `boot.tsx`, every screen reads the context.
