# CLAUDE.md — architecture map

Orientation for a new person or AI working on **One More Tile: The Emergent Canvas**. It explains how the
code is laid out, how a board goes from image → puzzle → play, the key state, and the invariants you
must not break. Player-facing docs live in [README.md](README.md); the shipped-change log is
[CHANGELOG.md](CHANGELOG.md).

> Anchors below are **function/global names** (stable) with occasional `~line` hints (drift as the
> file changes — search by name, don't trust the number). Everything is in `index.html` unless noted.

---

## 1. The shape of the project

- **`index.html`** — the entire game: HTML + CSS + one big inline `<script>`. No
  modules, no bundler, no dependencies. Open it in a browser and it runs. Boot lands on the **home
  menu** (§10), not a board.
- **`src/*.js`** — the four parts of that script that decide what happens to a player's progress, kept as
  files of their own so they can be read and reviewed: `saves.js` (storage), `boards.js` (replacing a
  board, sharing), `session.js` (online co-op), `versus.js` (matches). `node _build_game.js` copies
  each between its `/* SRC:<name> BEGIN/END */` markers in `index.html`; `--check` says whether they
  match. ⚠ Edit `src/`, not the copy: the next build overwrites it. Everything else is edited in
  `index.html` directly. The page never loads `src/`.
- **`boards/<map>.js`** — baked clue sets, loaded on demand (§7a). A missing `boards/` folder costs
  generation time, never correctness — `index.html` alone still plays.
- **`locked/<map>.js`** — a **private canvas** sealed as one AES-GCM ciphertext (§7e), loaded on
  demand once the player enters its access code. Today: `days-gone-by`.
- **`vendor/peerjs.js`** — peerjs 1.5.4, the project's only third-party code, loaded lazily by
  `loadPeerJS()` and *only* when a player starts an online session. Vendored rather than imported
  from a CDN so that no third party is inside the page at runtime (§7d); the page's CSP pins
  `script-src` to `'self'`, which is what makes that guarantee real. A missing `vendor/` folder costs
  online play only — solo and local co-op are untouched.
- **Dev tools** (not shipped; generated *from* `index.html` so they reuse its exact code):
  - `region-editor.html` ← `node _build_editor.js` (uses `index.html` + `_editor.src.js`) — author
    maps by drawing region borders; exports a `.npxsmap.json`.
  - `region-map.html` ← `node _build_inspector.js` — region inspector (borders + ids).
  - `_release_map.js` — **add a map in one command** (§8.11): runs the four tools below in order,
    resumable.
  - `_bake_map.js` — inserts a `.npxsmap.json` into `index.html` as a built-in map (validated,
    appended to `MAPS`).
  - `_bake_boards.js` — **upserts** `?bake=` payloads into `index.html` + `boards/` (§7a).
  - `_check_map_release.js` — the map-only release gate: byte-isolation vs the live release (§8.11).
  - `_lock_map.js` — seals a plain-text-released map into `locked/<id>.js` (§7e).
  - `_headless.js` — runs `?audit=`/`?bake=`/`?verifybake=` in headless Chrome, one Chrome per map
    in parallel, plus `smoke`: opens every map from the menu on every tier, each in its own browser
    context, and checks that the clues came from the shipped file (`clueSource`) and solve the board.
    Skipped maps are counted apart from passes. `_browser.js` launches the throwaway Chrome,
    `_dev_server.js` serves the page + the bake sink, `_map_lib.js` is the shared parser/validator.
  - `_journeys.js` (+ `_journeys_play.js`, the journeys) — plays through the ways progress could be
    lost, and the co-op, versus, undo, input and drawing rules. **Run it after touching any of those**
    (`node _journeys.js`, or with words from the names; `--from <last release>` adds the upgrade
    journey, which opens saves made by playing that release). Online play runs the real `PeerNet` over a stand-in for peerjs.
  - `_check_tools.js` — builds the inspector and editor and compares them with the game; folds and
    seals a synthetic release and tries to get a private map into the public tables.
  - `verify-puzzle.js`, `inspect-region.js` — **legacy** Castle-only Node harnesses, superseded by
    the in-browser audit (below). Their headers say so.
- **Docs** — `README.md` (players), `CLAUDE.md` (this), `CHANGELOG.md` (per-version history).

### Running / verifying / debugging
- **Play**: open `index.html`. Live: https://tile.thebarbellengineer.com/
- **`?audit=1`**: rebuilds every map × every difficulty and asserts zero pre-filled cells + full
  logical solvability; sets `document.title` to `AUDIT PASS`/`AUDIT FAIL` (headless-friendly). This
  is *the* correctness check — run it after touching generation. Entry: `auditGivens(only)`.
- **`?verifybake=1`**: rebuilds every map × tier for real and asserts the **shipped baked payload is
  byte-identical** (partition, plot geometry, `sol`, `clue`). Title → `BAKE VERIFY PASS`/`FAIL`.
  Run it whenever you re-bake. Entry: `verifyBake(only)`.
- **`?bake=<map>`**: produces the payload for those maps (§7a), **auditing every tier on the bytes it
  ships** (the `?audit=` checks + `clueMatchesSol` + a pack round-trip) and refusing on any failure.
  Title → `BAKE DONE` only once every payload POST was written.
- ⚠ **All three take a comma-separated map list** (`?audit=angels,castle`; `1`/`all` = everything).
  A whole-registry run in one page takes hours — run them with **`node _headless.js <mode> <maps|all>`**,
  which gives each map its own headless Chrome (parallel, `--jobs N`) and exits non-zero on failure.
- **`?nowork=1`**: forces synchronous, worker-free clue generation (headless/debug).
- **`?nocache=1`**: bypasses the IndexedDB board cache **and the bake** (§7/§7a) so you always get a
  real, cold build. `?audit=1`, `?bake=` and `?verifybake=` disable both for the same reason — they
  must never validate bytes they were handed.
- Syntax check: extract the inline `<script>` and `new vm.Script(src)` it under Node.

---

## 2. Lifecycle: boot → menu → openBoard → play

**Boot lands on the home menu, not a board.** At the end of the script (`if (!AUDIT_MODE)`) the render
loop starts, journals left by closed pages are folded in (`recoverPending()`, §7) and `showMenu()`
shows `#menuScreen`; nothing generates until the player picks a canvas (§10). `AUDIT_MODE`
(`?audit=`) skips all of that and lets `auditGivens()` drive the pipeline directly.

**`openBoard({map, seed?, diff?, data?, owner?, quick?})` (`src/boards.js`) is the only way a board is
replaced**: menu, map switch, reweave, share code, co-op snapshot, match, and the way back from them.

```
flushSave()           the player's pending edits are stored first; if that fails, nothing changes and they are asked
recoverPending(key)   a journal left for the target canvas
mapImage(), BAKED     loaded while the old board is still up; a failure leaves it up
── BOARD = null: from here on nothing can be written anywhere ──
sampleImage(img)      image → sol[] (light/dark) + cellCol[] (art) + edge[]
buildLayout()         plots, regions (hand layout / BAKED_LAYOUT / watershed), nbhd[]
boardCacheProbe()     is this map+tier's clue set shipped or banked? (§7/§7a)
beginGen('load', …)   starts the loading animation (§5)
prepareSolution()     sol[] from the bake, else the cache, else weaveInWorker() (weaveTexture → repairTexture)
regenClues()          clues from the bake, else the cache, else the clue Worker
placeBoard()          marks in, regions re-checked, BOARD set: gameplay is live
```

A newer `openBoard` overtakes an older one: each stage checks its `loadToken` and drops out. A build
that throws brings back `HOME`, the last canvas of the player's own. `editsOpen()` is the one test for
"may the board change now". **`auditGivens()` / `verifyBake()` call `weaveTexture()` /
`genRegionClues()` directly and are unaffected** (both run with `BAKED_OFF`).

**Determinism**: everything keys off `SEED = mapDef().seed`. Same map + seed ⇒ identical board.

---

## 3. Key global state

| Global | Type | Meaning |
|---|---|---|
| `GW,GH,N` / `MAXN` / `CELL_TARGET` | numbers | board dims / array ceiling (320×180) / auto-size budget (7680) |
| `SEED` | number | per-map RNG seed (via `mulberry32`) |
| `sol[]` | Uint8Array | **the answer**: 1=light, 0=dark. Frozen after `repairTexture()`. |
| `cellCol[]` | Array | per-cell art colour `rgb(...)`, revealed on completion |
| `clue[]` | Int8Array | fill-a-pix clue per cell: −1 none, else 0..9 |
| `state[]` | Uint8Array | player marks: 0 unknown, 1 light, 2 dark |
| `locked[]` | Uint8Array | pre-stitched givens — **always empty now** (see §4); only the warn-fallbacks write it |
| `edge[]` | Uint8Array | image edge strength, drives the watershed |
| `regionOf[]` | Int16Array | cell → region id (−1 none). Organic ids `0..REG_PIX-1`; plots get appended ids |
| `REG_PIX` / `REG_COUNT` | numbers | organic region count / total incl. plots (`REG_PIX + ZONES + PICROSS`) |
| `regionCells[]`, `regionTint[]` | Arrays | cells per region / background tint per region |
| `regionDone[]`, `regionDoneAt[]` | Arrays | solved flag / solve timestamp (drives the reveal fade) |
| `regionPlots[]` | Array | plot ids touching each pixel region (region reveals only when all are solved) |
| `nbhd[]` | Array | **region-clipped** 3×3 king-move neighbourhood per cell — the clue mechanic |
| `zoneOf[]`, `picrossOf[]` | Int8Array | cell → plot index or −1 |
| `ZONES`, `PICROSS`, `picrossByRegion` | Arrays/Map | plot descriptors (set by `buildLayout`) |
| `DIFF`, `DIFF_ORDER`, `difficulty` | table/…/string | difficulty tiers (see §4); `difficulty` persisted |
| `MAPS`, `currentMap`, `mapDef()`, `HAND_LAYOUTS`, `MAP_QUOTES` | — | maps registry, hand partitions, quotes-by-region-id |
| `MAP_META`, `PREVIEW_RLE`, `MAP_ADDED_ORDER` | objects/array | baked per-map region/square counts + region RLE for menu card previews (watershed maps); git add-order for the sort (see §10) |
| `BAKED_LAYOUT`, `BAKED_SOL`, `BAKED` | objects | shipped precomputed boards: partition+plots (castle/crew/fighters only), `sol` bitmaps, and the lazily-loaded clue registry (§7a) |
| `BOARD_COMPAT`, `GEN_COMPAT` | numbers | **two stamps, two jobs**: co-op/share protocol vs "does this build make the same boards" (§8.6) |
| `BAKED_COMPAT`, `BAKED_OFF` | number/bool | the `GEN_COMPAT` the inline tables were baked at / master switch (audit, bake, verify, `?nocache=1`) |
| `GEN`, `GTL_BASE` | object/const | loading-animation state machine + base timeline (see §5) |
| `players[]`, `dpr`, `needsDraw`, `C`, `TINTS` | — | cameras, DPR, dirty flag, palette (mutated by `buildPalette`), region tints (derived from `themeHue`) |
| `BOARD` | object/null | which canvas the marks in `state[]` belong to and **who owns it** (`solo`/`guest`/`match`/`none`), its save key, what storage held when it was read, edit counters (§7). Null while a board is being replaced |
| `HOME`, `switching`, `loadToken` | — | the player's last own canvas `{map, seed, diff}` / a load in progress / the newest load (§2) |
| `SEED_KEY`, `readSeeds()` | const/fn | stored `{mapId: seed}` for canvases rewoven off-canon (§7b); absent = the canonical seed |
| `clueSource` | string | where the clues on screen came from: `bake`, `cache` or `fresh` |
| `themeHue`, `MENU` | number/obj | current interface hue (see §10) / menu state machine |
| `timerBase`, `timerStart` | numbers | per-map **accumulated** play-time + current run start (see §10) |
| `net`, `onlineRole`, `online`, `coop`, `PROTO_V` | — | multiplayer transport/role/flags |
| `solving`, `solveQueue`, `wrong` | — | auto-solve state / mistake set |

---

## 4. Generation & the "no pre-filled cells" guarantee

- **`sampleImage()`** (~1316): offscreen `GW×GH` draw → `cellCol`, luminance histogram, `edge`
  (local gradient), global **Otsu** threshold, then `sol[i]` = adaptive threshold (Otsu blended
  with a local-mean window, `MIX=0.75`).
- **`buildLayout()`** (~886): `choosePlots` → `fillPlotCells` → `growRegions()` (seeded
  edge-priority watershed) **or** `applyHandPartition(L)` (decode `HAND_LAYOUTS` RLE; organic ids
  used verbatim so they line up 1:1 with `MAP_QUOTES`) → `healRegions()` (each organic region = one
  connected blob, ids unchanged) → `attachPlots()` (each plot's home/`borderRegions`, `regionPlots`)
  → build the **region-clipped `nbhd`** → size `regionDone`.
- **Clue mechanic**: `clue[i]` = number of light cells in `nbhd[i]` (the 3×3 centred on `i`,
  clipped to `i`'s region, self included). Clues never cross a region border or enter a plot.
- **`weaveTexture()`** (~1365): shelter flat 5×5 pockets (the only place 0/9 clues live), sprinkle
  cross-stitch specks into flat fields, **then call `repairTexture()`**; returns a flip count.
- **`repairTexture()` / `repairRegion()` / `repairPicross()`**: THE zero-given mechanism. Runs the
  same counting solver used at clue-gen (basic 3×3 counting) over each region and a line solver over
  each picross patch; wherever they stall on a genuinely ambiguous spot, it **flips a few `sol`
  pixels** (greedy minimal flips, then a provably-terminating "flatten toward the region's majority
  colour" fallback) until every region is basic-counting solvable and every picross line-solvable —
  **with no locked cells**. Because it targets the *weakest* solver (basic counting, all clues
  shown), every difficulty tier is then solvable with zero givens. `sol` is frozen afterward.
- **`regenClues(done)`** (~ mid-file): resets `clue`/`locked`, runs `setupPicross`/`regenZones` on
  the main thread, then generates the per-region fill-a-pix clues in a **Web Worker**
  (`makeClueWorker` serializes `mulberry32` + `genRegionClues` into a Blob; posts `sol`/`regionOf`).
  `syncRegen` is the main-thread fallback (used when Workers are unavailable or `?nowork=1`). The
  worker posts per-region `{progress}` (drives the bar) then the final `clue`/`locked`.
- **`clueSolver(nbL, val, active, pairs)`**: the solver both the repair and the pruner use, counting plus
  (with `pairs`) cross-clue subtraction. Its result does not depend on the order rules are applied in,
  so instead of solving a region again for every trial it keeps the steps of the last solution and
  `attempt()` redoes only those that rested on the changed clue. That makes both roughly ten times
  faster **with identical output**; a change here must keep `verifybake` passing. It runs inside the
  workers, so it may use nothing from outside itself.
- **`genRegionClues(r)`**: compute true `val` per cell, then greedily *thin* clues while
  the region still solves without them (subtraction on Hard+ only). `extremeKeep` re-shows some 0/9 clues on easy tiers. A demoted
  **`console.warn` fallback** would reveal givens if the solver ever stalled — it should never fire
  in-game (repair prevents it); if it does, that's a regression. `setupPicross` has the analogous
  demoted fallback.
- **`DIFF`** (~920) fields per tier: `redundancy` (spare clues kept), `passes`, `extremeKeep`,
  `zGivens` (sudoku givens scale), `zSwaps` (jigsaw irregularity), `pRuns`/`pRounds` (picross patch
  shaping, below), `basicOnly` (true for Very Easy/Easy/Medium = counting only), `label`.
  **`pHelp` was removed** (no picross head-starts). Switching tiers re-runs `regenClues` only —
  `sol` is untouched **outside the picross patches**, so player marks survive.
- **Picross difficulty = `shapePicross()`.** A nonogram's clue strips *are* its answer: there is
  nothing redundant to thin the way `genRegionClues` thins fill-a-pix clues, and pre-filling tiles
  is barred by the zero-given guarantee. So its difficulty lives in the patch's own run structure,
  and the patch interior is reshaped per tier toward `pRuns` (average runs per line) and `pRounds`
  (full row+column propagation sweeps needed from blank — the truer measure; run count and
  propagation depth pull against each other, so `pRuns` plateaus ~2.5 at the top tiers).
  This is safe **only** because a patch is an island: `nbhd` is region-clipped and clues never enter
  a plot, so no clue anywhere reads a patch pixel (assert: 0 clue neighbourhoods touch one), and the
  revealed art comes from `cellCol`, not `sol`.
  - The search is a seeded greedy hill-climb over single-pixel flips that **only ever accepts a
    fully line-solvable grid** — so `?audit=1` still passes at every tier, with `locked` 0.
  - It always starts from **`capturePicBase()`** (the post-`weaveTexture` interiors), never from
    whatever the last tier left in `sol` — otherwise a patch would depend on which tiers you passed
    through and two peers could disagree. Called at every board-build site (`prepareSolution` on both
    hit and miss, and `auditGivens`).
  - **`picTier[]`** = which tier each patch currently sits at. Authoritative on entry to
    `regenClues`; only `setDifficulty` passes `retier` (untouched patches follow the new tier,
    started ones keep their shape). Set by `loadPicTier()` on a fresh board (from `picKey()`, but
    only for patches with saved marks) and by `importCode` from the payload. It rides in
    **`SHARE_VER` 6** because a recipient — including a co-op guest — regenerates locally before
    replaying progress, so it must rebuild the *sender's* patches or every mark inside one reads as
    a mistake.
- **Verification**: `auditGivens()` / `?audit=1` (~2063) rebuilds all maps × tiers and asserts
  `locked` count 0, every region solvable from shipped clues, every picross line-solvable.

---

## 5. The loading animation

Replaces the old progress bar; drawn on the game canvas while the clue worker runs (main thread is
otherwise idle). All state is in **`GEN`** (~1924): `{active, t0, clueReadyAt, done, kind, tl,
progress, _pct, _hdr}`.

- **`beginGen(kind, done, cached, quick)`**: `kind` ∈ `'load' | 'diff'`. `quick` (Continue, coming home
  from a session, reduced motion, or Options → *Open canvases right away*, `QUICK_KEY`) uses
  `GTL_QUICK`: no show, the board appears as soon as the clues are ready. It still waits for them and
  still ends in `genComplete()`. When `cached` is set (this
  map+tier's clues came from the cache, §7) the timeline is `GTL_CACHED` instead — ~901ms total, or
  ~461ms on a `'diff'` switch that skips the bloom — with **no `sc` board-size scaling**, so a cached
  Inferno is no slower than a cached Castle. The shimmer collapses to a flicker because its only job
  is masking worker time. Every `GTL_CACHED` divisor stays non-zero (`drawGen` divides by `regDur`,
  `shimIn`, `settle`). Computes region centroid ranks
  (`genPrep`), a **per-run timeline `GEN.tl`** = `GTL_BASE` with the *initial* phases (bloom,
  shimmer ramp) scaled by board size `sc = clamp(N/7680, 1, 2.5)` (bigger map = slower reveal; the
  thinning/settle phases stay fixed since they're gated on real data), fits the camera (except
  `'diff'`, which keeps the player's view), shows the loader top card, adds `body.generating`, and
  starts the loop. **Skip was removed** — there is no skip listener.
- **`drawGen(now)`**: three staged beats — territories **bloom** in (region tint + borders + plots,
  by centroid order) → **compute-shimmer** (every organic cell shows `genScramble(i,rel)` random
  digits — *not* the true counts, so nothing is spoiled) → **thin** (a sweep where non-clue cells
  fade out and real clues crystallize from `clue[]`). On a `'diff'` switch, already-solved regions
  keep their revealed art (`regionDone[r]` → paint `cellCol`). Numbers only render at cell size ≥ 9.
- **`genThinBeginRel()` / `genDoneNow()`**: completion gating — the thinning can't start (and the
  animation can't finish) before the worker returns (`clueReadyAt`), and there's a minimum
  choreographed duration so fast/cached maps still get a satisfying show.
- **`genComplete()`**: sets `GEN.active=false`, removes `body.generating`, marks the loader done,
  and runs `GEN.done`.
- **`genUpdateHeader(phase, pct)`**: updates the **top card** DOM — `#genPanel` (opaque card so the
  title/subtitle/bar stay readable over the moving board), `#loadBar` width from `GEN.progress`, and
  the subtitle "`phase · NN%`". Loader CSS: `#loader.gen` is transparent + `pointer-events:none` (so
  scroll reaches the canvas to zoom), `body.generating` hides `#hud`/`#controls`/`#toast`.
- **Input during load**: gameplay input is gated on `GEN.active` (`keydown`/`mousedown`/`mousemove`/
  `wheel`), and `BOARD` is null — so a half-generated board is never mutated or persisted. The
  **camera stays live**: wheel, `+`/`−`, `F` zoom/fit, and **middle-button (or space) drag pans**
  the board while it loads (the pan branches sit *above* the `GEN.active` gate in `mousedown`/
  `mousemove`).

---

## 6. Rendering & input

- **`loop(now)`** (~ late file): the single rAF loop (started once via `startLoop()`). If
  `GEN.active` it calls `drawGen` and returns; otherwise it advances camera tweens, runs the
  auto-solve queue / hint pulse, and draws only when `needsDraw` or an animation is in flight.
- **`draw()` → `drawViewport(player, now, …)`**: each pane keeps two cached layers (`paneLayers`) —
  `paintBase` (cells: region tint, light/dark, the pixel-art reveal) and `paintTop` (grid, clue
  numbers, region borders, plots) — and draws only the moving parts (hover, cursors, selection, hint,
  reveal fades) over them, so moving the mouse does not repaint the board. **Anything that changes
  what is on the board must say so**: `markDirty(i)` / `markDirtyRegion(r)` repaint a patch,
  `boardGen++` the lot. A camera or theme change rebuilds them by itself. The *drawing* journey
  compares the cached picture with a full repaint.
- **Camera**: per-player `view {x,y,s}`; `fitView`, `zoomCenter`, wheel zoom (instant), `animateView`
  (450ms cubic tween), pan. `fitScale` may go below the usual minimum zoom so a large canvas fits a
  phone. Solo = one player full-screen; local co-op splits into panes.
- **Edits**: `commitEdits(cells, digits, by, …)` is the single mutation choke point. `setCell`,
  `setZoneDigit`, undo, clearing errors and co-op all end there. `cellOpen(i)` / `digitOpen(z, p)`
  decide what may change: never a solved region, a sudoku given, or a finished board.
- **Input**: `topDialog()` is asked first by keyboard, mouse, touch and pad alike — while a dialog or
  the menu is up, nothing reaches the board. `syncDialogs()` watches every `.overlay` and the menu,
  makes what is underneath `inert`, and moves the focus in and back. The canvas takes focus: arrows
  move a square cursor (`moveCursorTo`), `Z`/`X`/digits/`Delete` act on it, and `#boardLive` reads it
  out (`describeCell`). A touch waits 140 ms (`layTouch`) before it stitches, so a pinch leaves no
  mark; a whole drag is one undo step.

---

## 7. State, sharing, multiplayer, QoL

- ⚠ **The rule above all others: nobody loses progress.** Every write goes through `src/saves.js`; read
  its header before touching it. In short:
  - **`BOARD` says whose marks are on screen.** Only `owner: 'solo'` is ever stored. A borrowed co-op
    board, a match, and a board whose save could not be read are never written, whatever is pressed.
    The save key is taken from `BOARD.key`, fixed when the board became ready, so a switch or a
    disconnect cannot redirect a write.
  - **`commitBoard()` runs under a Web Lock** shared by all tabs (a storage lease where there are
    none), and only if storage still holds what this board was read from (`base`). Otherwise it is a
    conflict: both versions are kept and the player chooses (`resolveConflict`).
  - ⚠ **A lock does not make `localStorage` fresh**: browsers can grant it before the last holder's
    writes are visible in the next tab. `withLock()` therefore ends with a numbered mark (`markWrites`, also held
    as a lock of its own) and starts by waiting until that number can be seen (`seeLastWrites`).
    Never take a `navigator.locks` lock around storage without it.
  - `putSlot()` writes a whole record, reads it back, and restores the old one if any part fails.
    `flushSave()` waits for the outcome; `scheduleSave()` debounces onto it (400 ms). A failure shows
    `#saveNote`, and anything that would replace the board stops and asks (`#saveModal`).
  - ⚠ **A closing page must never ask for a lock**: the browser grants it to a page that no longer runs,
    and no other tab can save for ten seconds. It writes a journal (`proverbs2-pending-<tab>|<key>`:
    pending marks, and play time not banked yet), withdraws its requests and lets go of its tab lock
    (`leaveLocks`). `recoverPending()` folds the journal in under the same rules, at the next visit or,
    through `watchJournal()`, in a tab that is still open on that canvas.
  - **Before anything replaces a stored save** (reset, import, keeping a friend's board, a conflict),
    `keepCopy()` puts the old one under `proverbs2-keep-<map>|<seed>|<stamp>`. No copy, no
    replacement. Copies are listed in ⋯ → Share, can be restored, and are never deleted automatically.
- **Keys** (per map, the same as in every earlier release): `stateKey()` = `proverbs2-<map>-v3` plus
  `-plots`, `-time` (play-time, §10), `-pic` (per-patch picross tier), and two **menu summaries** the grid
  reads without building a board: `-pct` (`boardPercent()`) and `-done` (`regionDone` as one
  `'0'/'1'` per region id, `REG_COUNT` chars — see §10). `-plots` may end with one extra object
  `{t, hid}`: digits an easier tier's givens cover, so they are back on the harder one. Other keys:
  `MAP_KEY` (`proverbs2-map`, last map), `DIFF_KEY` (default tier),
  `THEME_KEY` (`proverbs2-hue`), `MAP_SORT_KEY`, `LAST_SOLO_KEY` (Continue target), `MUSIC_VOL_KEY`,
  `MUSIC_ON_KEY`, `PAD_KEY`, `QUICK_KEY`, `proverbs2-quotes` (per map *and* weave), `proverbs2-advseen`.
- **Board cache** (IndexedDB, `proverbs2-boards`): generated boards, disposable, never a player's
  record. `sol` is keyed by map + seed (**before** picross shaping, so it is tier-independent), `clue` by
  map + seed + tier, `pic` holds the shaped patches. `bcacheTrim()` keeps the 12 most recently used of
  each kind. Every helper resolves to `null`/no-op on any failure, so blocked storage just means no
  cache. **`clueMatchesSol()` and the clue count reject a damaged or truncated entry**, which is then
  generated again. `?nocache=1` bypasses the cache; `?audit=1` disables it (`BCACHE_OFF`).
- **Share**: `exportCode()` / `decodeCode()` / `importCode()`; `SHARE_VER = 7` — the map **id**, the
  board's **seed** (4 bytes, big-endian, §7b), dims, sudoku entries, per-patch **picross tiers** (v6+;
  the recipient regenerates locally) and the marks. v3–v6 still decode, v3/v4 via the **frozen**
  `LEGACY_MAP_IDS` table — never edit it. `decodeCode` accepts only a complete code (exact length,
  legal values) and `payloadFits` checks it against this build's canvas **before** anything changes.
  Digits land only in editable squares.
- **Multiplayer**: `net` transport + `onlineRole` (`'host'|'join'`). A `hello`/`hello-ack` handshake
  requires matching **`BOARD_COMPAT`** (bumped only on share/snapshot-format or net-protocol changes —
  *not* `APP_VERSION`, so UI releases don't break co-op, and *not* `GEN_COMPAT`, see §8.6).
  - **The host decides the order.** A guest never changes its board itself: it sends `edit` and shows
    a preview (`coPend`, read through `shownCell`/`shownDigit`); the host applies edits as they arrive
    and broadcasts `apply` with a revision number (`publishEdit`). A guest that sees a gap asks for a
    fresh `snapshot` (board + who placed what). Undo and *clear my errors* are requests too, carried
    out by the host per player. The tier, the weave and the canvas are fixed while connected.
  - **`endSession(next?)` is the only way out** of a session or a match, for every exit, and ends on
    the player's own canvas (or `next`). `keepSharedBoard()` is the only way a shared board becomes
    the guest's own.
- ⚠ **Peer identity is the connection, never `msg.pid`** — see §7d. Every authorisation
  decision reads `netOrigin(msg, from)`; `msg.pid` is a display hint that the
  sender controls and must never be used for a guard.
- **Undo**: solo = whole-stroke snapshots. Co-op = per-player strokes that remember each square's
  earlier value *and owner* and the edit's revision; a square someone has changed since is skipped.
- **Per-contributor co-op events**: every mark records **who placed it** in `cellOwner[i]`
  (`'me'` = this machine's local player/solo, `'L'+id` = a local split-screen seat, or a peer's
  **pid**; zones use `zone.owner[]`). This drives audience routing so events go only to whoever
  earned them: **mistakes** (`maybeMistakePrompt`) count each owner's own wrong cells — solo/online
  show the shared `#mistakeModal` for *your* four, local split-screen shows a **pane card**; a
  teammate's four raises an online **notice**. **Region quotes** (`dispatchQuote` ← `maybeShowQuote`)
  go to `regionContributors(r)`: contributors get the modal / pane card, online non-contributors get
  a **"Player X finished a region" notice** with a *View quote* button. Pane cards live in
  `#paneCards`; online notices in `#coopNotes`.
- **QoL**: `giveHint(pl)` points at a forced move near the cursor; auto-solve via
  `solving`+`solveQueue` (PIN-gated); mistake handling via the `wrong` set + `checkRegion`/`checkWin` +
  a forgiving modal; the **per-map play timer** and **Options/theming** (§10); gamepad support.
- **Quotes**: `MAP_QUOTES[map][regionId]`; `maybeShowQuote()` fires when a region *and* its
  attached plots are done; clicking a finished region replays it.

### 7a. Baked boards — the pipeline output, shipped

The IndexedDB cache (above) only helps on a *revisit*; the first open of every map × tier still cost
1.1s–35s of clue thinning plus 0.6–2.1s of weave, on every machine, for **identical bytes**. So the
expensive half of generation now ships as data. Three artifacts, produced by `bakeBoards()`:

| Artifact | Where | Scope | Encoding |
|---|---|---|---|
| `BAKED_LAYOUT` | inline, 10.8 KB | **castle/crew/fighters only** — the maps that derive their layout via `growRegions()`/`placePlots()`; the other six already carry a `HAND_LAYOUTS` entry | same shape as `HAND_LAYOUTS` (`regionRLE` with `-2` plot cells, `regPix`, `zones`, `picross`) so `applyHandPartition` consumes it verbatim |
| `BAKED_SOL` | inline, 26.8 KB | per map, **pre-picross-shaping** (so it stays tier-independent, exactly like the cached `sol`) | 1 bit/cell, base64 |
| `boards/<map>.js` | lazy, 26–122 KB (556 KB total) | per map × all 5 tiers, **organic cells only**, plus `n` = the expected clue count per tier | 4 bits/cell (`15` = no clue), base64, wrapped in `BAKED.put(id, compat, …)` |

- **Loaded as a script tag, not `fetch`** (`BAKED.load`): fetch/XHR is CORS-blocked on `file://`,
  script tags are not, so opening `index.html` straight off disk still works. `openBoard()` starts the
  download first thing and waits for it (`BAKED.ready`, at most 8 s, then the board is generated)
  while the old board is still up, so `regenClues` can read the payload synchronously.
- **Seed vs map**: `BAKED_LAYOUT` is keyed by **map only** — the partition, region ids and plot
  geometry are what keep `MAP_QUOTES` keys, `doneKey` masks and the menu card previews valid.
  `BAKED_SOL`/`boards/*.js` are keyed by **map + seed**, so a non-canonical seed simply misses and
  takes the full generation path.
- **Every lookup fails to `null`** on a missing file, wrong dims, stale `BAKED_COMPAT` or corrupt
  base64, and the restored clue set still goes through `clueMatchesSol()` before it is trusted. A
  bad bake costs a wait; it cannot produce a wrong board. All three failure modes were exercised
  by hand when this landed — tampered clue value → `clueMatchesSol` rejects; truncated set → the
  `n` check rejects; missing `boards/<map>.js` → `BAKED.load` resolves `null` — and each fell
  through to real generation with the inline `sol` still serving.
- ⚠ **`clueMatchesSol()` alone is not enough**, which is why the payload carries `n`: it only proves
  the clues *present* are correct, so a truncated set (all `-1`) passes it vacuously and would ship
  an unsolvable board. The count check is what closes that.
- **It also closes the pipeline's one non-deterministic seam.** `sampleImage()` depends on the
  browser's `drawImage` downscale, and that fed both `sol` and `edge[]` → `regionOf`. With the
  partition and solution baked, nothing about the puzzle depends on the local browser; only
  `cellCol` (revealed artwork) is still sampled per machine.
- **Workflow**: `node _headless.js bake <maps>` → `node _bake_boards.js .scratch/bake` →
  `node _headless.js verifybake <maps>`. (A new map uses `_release_map.js` instead, §8.11.) The
  payload is produced *in the browser* on purpose: the first pipeline stage is a canvas draw, so any
  Node reimplementation would defeat the point that the shipped bytes are what the shipped code makes.
- **Private maps never go through the fold** (§7e): `_bake_boards.js` refuses a payload, a record or a
  `boards/` file of one, needs every *public* map for a full fold, and names the maps to re-seal.
- **`_bake_boards.js` upserts.** It replaces or adds only the maps it is handed and keeps every other
  inline record byte-for-byte. `BAKED_COMPAT` is **one** stamp for every inline record, so when it
  differs from `GEN_COMPAT` the fold is FULL: it demands a payload for every map and refuses
  otherwise (re-stamping a partial set would pass the rest off as current). It validates every
  payload — dims, seed, tier set, the partition, the clue rule, the bake-time audit — before writing
  anything. (Until 0.34.1 it rebuilt both tables from whatever payloads it found: folding Silver Steel
  alone deleted the other nine maps' inline records.)

### 7b. Custom seeds — reweaving a canvas

`reweaveCanvas(seed)` (⋯ → **🎲 New weave**, `#reweaveModal`) rebuilds the current canvas at a
different seed; `reweaveCanvas(null)` puts it back on the canonical one. `SEED_KEY` stores the player's
choice per map; `seedFor(id)` reads it when *their* canvas opens. The board on screen has `SEED`.

**The one idea that makes this cheap: a seed changes the puzzle, never the layout.**

- `layoutSeed(id)` is *always* `mapDef(id).seed`. The partition normally comes from
  `HAND_LAYOUTS`/`BAKED_LAYOUT` (keyed by map, not seed) so no RNG runs at all — but
  `growRegions()` and the `placePlots()` fallback are pinned to `layoutSeed()` as well, so even a
  missing or stale bake can't shift region ids. ⚠ Never wire either of them to `SEED`.
- Because region ids, `REG_COUNT` and plot geometry are therefore identical across weaves,
  `MAP_QUOTES` keys, `doneKey` masks, `MAP_META` counts and the menu card previews (`PREVIEW_RLE`,
  `menuPlotRects`) all stay valid on a rewoven board with no extra work.
- **Saves**: `stateKey()` grows a `-s<seed>` suffix via `seedSuffix()`, and the other five keys
  derive from it — so each weave has its own slot and a canonical board's key is byte-for-byte what
  it always was (nothing to migrate). `resetGame()` clears only the current weave's slot.
- **The bake is seed-gated**: `bakedSol()`/`bakedClueStr()` bail when `SEED !== mapDef().seed`, so a
  rewoven canvas misses the shipped payload and takes the full generation path — the long loading
  screen, which is the point of asking for one. The IDB
  cache keys already carried `SEED`, so rewoven boards cache separately for free.
- **Share/co-op**: a code carries the seed. A recipient rebuilds locally before replaying, so a code that
  didn't name its weave would have them rebuild the canonical board and read every mark as a mistake.
- **A borrowed weave is never recorded as yours.** `SEED_KEY` is written by `recordSeed()` only when the
  player's own board is placed or they keep a shared one. Recording a peer's seed would give the map's
  save keys that weave's suffix, and the player's own canvas would seem to be gone.
- Refused while `online` or in a match: everyone in a session shares one board.

### 7c. Versus (PVP) — competitive matches

Two shapes, chosen to fit each transport's *information model*. All state hangs off the **`PVP`**
global (declared next to `gameWon`, so it is in scope for `setCell`/`checkRegion` far above the rest
of the feature). `PVP.active` is the master gate; `pvpLive()` = active **and** `phase === 'live'`.

| | Shape | Why |
|---|---|---|
| `PVP.mode === 'local'` | **Territory** on ONE shared board; each region claimed by whoever placed the most correct tiles | You cannot stop someone reading the other half of a shared screen, so the same canvas is the *design*, not a leak. Also avoids duplicating the global board arrays. |
| `PVP.mode === 'online'` | **Race** on SEPARATE boards, same puzzle | Every client already builds identical bytes from map+seed+difficulty+picTier, so this is nearly free: send no edits, exchange summaries instead. |

- **Local versus rides on `coop = true`** (`startPvpLocal`). Seats, panes,
  per-seat undo and the `'L'+id` owner tokens are already exactly what territory scoring needs, so
  nothing else in the codebase has to learn about a third mode.
- **Scoring** (`regionOwnerTally` → `claimRegion`): most correct tiles takes the region, a tie goes to
  the last to edit it. Wrong tiles count for nobody. `pvpStat`/`pvpCompare`/`pvpLeader` are the **one**
  ranking behind the bar, the referee and the result: regions, then correct tiles; level is a draw.
- **Starting together.** The host sends `pvp-setup` (a blank `exportCode(true)`), each guest builds the
  board, exchanges `pvp-ping`/`pvp-pong` to learn the difference between the two clocks, and reports
  `pvp-ready`. Only when everyone in the room is ready can the host send `pvp-start` with a moment on
  its own clock and the final roster. Nobody joins after that.
- **The host is the referee.** A guest that meets the rule sends `pvp-done` with the time and *waits*;
  the host allows `PVP_CLAIM_MS` for an earlier finisher still in transit. A timed match ends for
  everyone at the same moment, input stops, and final tallies are collected (`PVP_TALLY_MS`) before
  `pvpDeclare`. A client displays nothing but `pvp-result`.
- **The decided mask never encodes colour.** `pvpEncodeMask` keys on `state[i] !== 0` alone, and
  `pvpRenderMini` paints it over `regionOf`/`regionTint` and **never reads `sol` or `cellCol`** — that is
  the whole leak-proof argument. Cursor presence is suppressed in a match for the same reason.
- **A match never persists** — the single most important property. `pvpBegin` opens its board through
  `openBoard({owner: 'match'})`, which first stores the player's pending edits (no match if that
  fails) and then has a board nothing may save. `endSession()` reopens their own canvas from storage.
- **UI**: `#pvpBar` (shared scoreboard strip), `#pvpPanel` + `#pvpMini` (online opponents +
  minimap), `#pvpLobbyModal`, `#pvpResultModal` — all **static markup**, because the `.overlay`
  scrim listener runs once at parse time.

### 7d. The online trust model — who is allowed to say what

Added in 0.33.0, after a review found that every "only the host may do this" guard was checking a
field the sender wrote. The rule now, in one line: **identity is the connection a frame arrived on.**

- **`netEnvelope` still ships `pid`**, but it is a display hint only. `netOrigin(msg, from)` is the
  authority and every guard reads it. ⚠ Any new message type must do the same — a single
  `msg.pid` comparison re-opens the whole class.
- **The host is the identity authority**, because it is the only node with a direct connection to
  everyone. It talks to each guest directly, so for the host `origin === from`, full stop.
- **A guest hears everything over its one connection to the host**, so `from` alone cannot separate
  "the host said this" from "the host forwarded this from another guest". `PeerNet.wire` therefore
  **stamps `src = c.peer` on every frame the host relays**, overwriting whatever the sender put
  there. A stamped frame is by definition not the host's own. This stamp is the linchpin: remove it
  and every host-only guard silently passes for any guest. `LoopbackNet` is a broadcast bus with no
  relay, so `from` is already the true sender and no frame carries `src`.
- **`hostPid` is bound once**, at the first *unrelayed* `hello`, to that connection — never
  reassigned. It used to be set by any `hello` at any time, which was a one-frame takeover.
- **The roster (`coopPeers`) is only written for real connections.** The host requires
  `coopPeers[origin]` to already exist (created in `net.on('peer')`); a guest accepts only
  host-attested origins, capped at `NET_MAX_PEERS`. `peerLabel()` keeps its numbering in a separate
  `peerNums` map so that *naming* a peer can never enrol it.
- **A versus match refuses `edit`/`apply`/`snapshot`** — the boards are independent, so nothing
  about them may cross the wire. The host forwards only `NET_RELAYED` types between guests.
- **What this does not fix, and cannot**: online versus scoring. Each client scores its own board
  and reports it (`pvp-done`/`pvp-progress`), and the host has nothing to check that against — every
  client already holds `sol[]`, which is what makes independent generation possible in the first
  place. The lobby says so out loud. Don't add a check that looks like verification but isn't.
- Bounds live next to the constants: `NET_MAX_CODE` (board payloads, checked before `atob`),
  `NET_MAX_PENDING` (moves buffered while a joiner imports), `NET_MAX_PEERS`.
- **The page carries a CSP** (meta tag, top of `<head>`) pinning `script-src` to `'self'` +
  `'unsafe-inline'` + `blob:`. `'unsafe-inline'` is forced by the single inline script block and
  there is no build step to replace it with a nonce — but `'self'` is the half that matters: it is
  why peerjs is vendored under `vendor/` instead of imported from esm.sh at connect time, which
  would have handed that CDN full reach over every save key. ⚠ If you ever add a remote
  subresource, the CSP will block it silently in production and work fine in your editor — add the
  directive in the same commit. Today the page fetches nothing off-origin except peerjs signalling
  (`*.peerjs.com`), and all artwork is `data:`.

### 7e. Private canvases — a map behind an access code

Added in 0.35.0 for **Days Gone By** (a personal photo collage). The repo is public and the site is
static, so a "type the PIN" screen on its own would hide nothing: the photo, the region quotes and
the baked `sol` (a 1-bit silhouette of the picture) would all still be in `index.html` and
`boards/`. So a private map ships **only as ciphertext**.

- **What is public**: the `MAPS` row (`src: null`, `locked: true`, id/name/seed/dims/layout key),
  `MAP_META` counts and `MAP_ADDED_ORDER`. Nothing else for that id exists in `index.html`, and
  there is **no** `boards/<id>.js`.
- **What is sealed** in `locked/<id>.js` as `LOCKED.put(id, {v, id, iter, salt, iv, ct})`: the image
  data URI, the `HAND_LAYOUTS` record, the `MAP_QUOTES` record, the `BAKED_SOL` record (+ the
  `GEN_COMPAT` it was baked at) and the `boards/<id>.js` clue payload. AES-256-GCM, key =
  PBKDF2-SHA256(code, random salt, 600k rounds), AAD = the map id. **The code is stored nowhere in
  the repo.**
- **Unlock = decrypt + install** (`unlockMap` → `lockPrompt`/`lockDecrypt` → `lockInstall`): the
  pieces go back into `mapDef(id).src`, `HAND_LAYOUTS`, `MAP_QUOTES`, `BAKED_SOL`, `BAKED.clue`, and
  from then on the map is an ordinary map — generation, saves, share codes, co-op, versus all run
  unchanged. A stale half (sealed at an older `GEN_COMPAT`) is skipped, so the board just generates.
- **The gate is `mapLockedOut(id)`**, and it must stand in front of anything that reads those tables
  for a map: `menuPlay` (cards, Continue), `openBoard`, `importCode`, `takeSnapshot`, `pvpGuestSetup`, `menuJoin`
  (picks an open map rather than asking), the card renderer (`menuLockedCard`, `menuLoadImg`,
  `menuPreloadCards`) and the three harness loops. ⚠ A new path that builds a board from a map id
  needs the same check, or it will try to load `src: null`.
- **Remembered per device**: "Remember on this device" stores the derived AES key (not the code)
  under `LOCK_KEY` (`proverbs2-unlocked`); `unlockMapQuietly` uses it without prompting, and drops
  it if it no longer decrypts (the map was re-sealed).
- **A co-op guest or share-code recipient needs the code too** — they rebuild the board locally, so
  they need the content. That is by design.
- **Tooling**: the harnesses skip locked maps unless given the code — `?audit=/?bake=/?verifybake=`
  take `&pin=<code>` (honoured only in those modes), and `_headless.js` reads it from the
  **`LOCK_PIN`** env var (hooks refuse a locked map without it; `smoke` skips it and says so).
- **Re-sealing** (new art, or a `GEN_COMPAT` bump): release the map the ordinary way, in plain text,
  in a throwaway worktree (`node _release_map.js <src>.npxsmap.json --id <id> --name "…"` — insert,
  audited bake, fold, gate), then from the real checkout
  `LOCK_PIN=… node _lock_map.js <id> --from <worktree>` writes `locked/<id>.js`, and
  `--check` proves the shipped file decrypts to exactly that release, baked at the current `GEN_COMPAT`. Then
  `LOCK_PIN=… node _headless.js verifybake <id>` and `smoke`. The plain-text source
  (`*.npxsmap.json`, the photos) is gitignored — never commit it.
- **What this does not protect**: a 12-digit code is ~40 bits; PBKDF2 makes guessing slow, not
  impossible, and anyone who has the code can of course save the picture.

---

## 8. Invariants & gotchas (don't break these)

1. **`sol` is frozen after `weaveTexture()`/`repairTexture()` — except inside picross patches.**
   A difficulty switch re-runs `regenClues` only and re-derives everything from `sol`, so player
   marks persist. Never rebuild `sol` on a difficulty change. The one carve-out is `shapePicross()`
   (§4), which rewrites *patch interiors* per tier; that is safe because no clue can see a patch
   pixel and the art comes from `cellCol`, and it never touches a patch the player has started.
   Everything the cache stores is the **pre-shaping** `sol`, so the cached bytes stay
   tier-independent.
2. **`nbhd` is region-clipped** — that clipping *is* the clue rule. Changing it changes every clue.
3. **`locked[]` must stay empty.** The zero-given guarantee comes from `repairTexture`; the given
   loops in `genRegionClues`/`setupPicross` are demoted `console.warn` fallbacks — if they ever fire
   in-game it's a regression. `?audit=1` is the guardrail.
4. **The clue Worker must stay self-contained.** `makeClueWorker` serializes `genRegionClues` (and
   any helper it calls, today `clueSolver`; `weaveInWorker` does the same for the weave) by `.toString()`; a new dependency that isn't serialized breaks *only* the
   worker path (the sync fallback masks it). Keep `genRegionClues` closure-free re: worker.
5. **Hand-layout region ids are used verbatim** (not recompacted) so they align with `MAP_QUOTES`
   keys and saved region-done flags. Don't renumber them.
6. **Three version numbers, three jobs — don't conflate them.**
   | Constant | Bump when | Gates |
   |---|---|---|
   | `APP_VERSION` | any shipped change | the label bottom-right; keep `CHANGELOG.md` in sync |
   | `BOARD_COMPAT` | the **share/snapshot format** (`SHARE_VER`) or the **net protocol** changes | the online co-op handshake — peers must match |
   | `GEN_COMPAT` | **generation output** changes: `sampleImage`, `buildLayout`, `weaveTexture`/`repairTexture`, `genRegionClues`, `shapePicross`, the `DIFF` table | the IndexedDB cache keys (§7) and the bake stamp (§7a) |

   `BOARD_COMPAT` and `GEN_COMPAT` were **one number until 0.31.0**, which meant every share-format
   change threw away a perfectly good bake and forced a ~35-minute re-bake that produced
   byte-identical bytes. Splitting them is only safe while each keeps its own job — if you find
   yourself bumping `BOARD_COMPAT` "to be safe" after a generation change, bump `GEN_COMPAT` instead,
   that's the one that matters. Leave `LEGACY_MAP_IDS` frozen forever.
   ⚠ A generation change without a `GEN_COMPAT` bump hands players a stale board. `clueMatchesSol()`
   catches most of that automatically, but it *cannot* catch a clue set thinned by a **stronger**
   solver than the current code has (i.e. if you weaken the solver).
7. **The dev tools are generated** from `index.html` via string-marker extraction. `_build_editor.js`
   splits on Block A (`'use strict';` → `// ---------- canvas / view ----------`), Block B
   (`function sampleImage(image){` → `function weaveTexture(){`), Block C
   (`function genRegionClues(r){` → `function applyGivens(){`). If you rename those boundary
   functions, update the builders and rerun them.
   ⚠ Block A contains `choosePlots`/`buildLayout` but **not** the baked tables (§7a), which sit down
   in the generation section. That is why both call `bakedLayoutIfAny()` — a `typeof` guard, so a
   generated tool falls back to growing/placing the layout instead of dying on an undefined name.
   Adding any other cross-block dependency will break the tools the same way.
   ⚠ The checked-in `region-editor.html` / `region-map.html` are **stale relative to master** (they
   predate the Inferno map), so rerunning a builder emits a large diff that has nothing to do with
   your change — mostly `IMG_SRC_8`. Only rebuild when you actually touched a block boundary or the
   editor's own source, and `git checkout --` them otherwise; refreshing them is its own commit.
8. **Pages deploys one at a time.** Don't trigger concurrent deployments (empty re-trigger commits /
   forced builds) — the deploy job fails with "Deployment failed, try again later." One clean push;
   re-run the *failed run* if it flakes.
9. **Change generation ⇒ re-bake.** The shipped `boards/` + inline tables are pipeline *output*
   (§7a). After any change to the functions listed under `GEN_COMPAT` above: bump `GEN_COMPAT`,
   re-run `?bake=` for every map, `node _bake_boards.js`, and then **`?verifybake=` must pass** — it
   is the only thing that proves the shipped bytes still equal what the code produces. Bumping
   `GEN_COMPAT` without re-baking is safe (the payload is ignored, boards just generate slowly);
   re-baking without bumping is safe only when output did not change. `?verifybake=` catches both
   mistakes. A `BOARD_COMPAT` bump on its own needs **no** re-bake — that is the whole point of the
   split.
10. **`msg.pid` is not an identity.** Every guard in `onNetMessage` must read
   `netOrigin(msg, from)` (§7d). `pid` is written by the sender, so a single comparison against it
   re-opens guest-impersonates-host for the whole protocol. The host's relay stamp (`src` in
   `PeerNet.wire`) is what makes `netOrigin` work on the guest side — don't drop it when touching the
   transport, and don't add a transport that relays without it.
11. **A new map is a map-only release.** `node _release_map.js <map>.npxsmap.json` inserts it, bakes it
   once headless (the bake *is* the audit), upserts it, gates it and smoke-boots every map. The gate,
   `_check_map_release.js <id> --payload .scratch/bake`, proves that every byte of `index.html`
   outside the map's own records equals the live release (only `APP_VERSION`'s value may change),
   that each of those records is pure canonical data (regenerated by `_map_lib.js`'s `canon` and
   compared), that no file but `index.html`, `boards/<id>.js`, docs and a source `.npxsmap.json`
   differs, and that the shipped bytes equal the audited payload. Under that proof every other map still runs the same code on the same data,
   so its earlier `?audit=`/`?verifybake=` passes still hold — **don't re-run them for a map add**.
   Ship tooling or code changes in their own release first; the gate fails on them by design.
   - New maps are **appended** to `MAPS` (`MAPS[0]` is `mapDef()`'s fallback) and to
     `MAP_ADDED_ORDER`. Ids key saves, share codes (≤64 chars) and the bake: **never reuse one**.
   - A shipped map's partition is permanent — region ids are quote keys and saved `doneKey` masks.
   - An older client still on the same `BOARD_COMPAT` can join a host who is playing the new map and
     will fail to decode the snapshot (unknown id). Expected; don't bump `BOARD_COMPAT` for it, which
     would split co-op on every map.

12. **One way in, one way out.** Never replace the board except through `openBoard()`, never end a session
   except through `endSession()`, never write a save except through `src/saves.js`. Each of the bugs
   that once cost progress was a second path around one of these.

---

## 9. Where to change X

| Task | Where |
|---|---|
| Add a map | the editor's `.npxsmap.json` → `node _release_map.js <file> --id <slug> --name "…"` → bump `APP_VERSION` + CHANGELOG → `node _check_map_release.js <id> --payload .scratch/bake --ship` → PR (§8.11) |
| Add/adjust quotes | `MAP_QUOTES[mapId]` keyed by region id |
| Tune difficulty | the `DIFF` table (`redundancy`/`extremeKeep`/`zGivens`/`zSwaps`/`basicOnly`) |
| Tune picross difficulty | `DIFF[tier].pRuns`/`.pRounds` + `shapePicross`/`picrossProfile` (§4). Verify with `?audit=1` — the shaping must never make a patch unsolvable |
| Tune the loading animation | `GTL_BASE` (timeline), the `sc` scale in `beginGen`, `drawGen`; `GTL_CACHED` for the short cache-hit beat (keep every divisor non-zero — `drawGen` divides by `regDur`/`shimIn`/`settle`) |
| Board caching / eviction | the board-cache block just above `startGeneration` (§7); `BCACHE_CLUE_MAX`, `clueMatchesSol`, `prepareSolution`, `regenCluesFresh` |
| Re-bake after a generation change | §7a — `node _headless.js bake all` → `node _bake_boards.js .scratch/bake` (FULL fold: needs every map) → **`node _headless.js verifybake all` must pass** |
| Custom seeds / reweaving | §7b — `seedFor`/`layoutSeed`/`recordSeed`, `saveKeyFor`, `reweaveCanvas`, `#reweaveModal` |
| Baked-board plumbing | §7a — the baked-boards block above the cache (`BAKED*`, `packBits`/`packNibbles`), and the seams in `buildLayout`/`prepareSolution`/`regenClues`/`boardCacheProbe` |
| Saving, conflicts, earlier versions | §7 — `src/saves.js`, then `node _build_game.js` and `node _journeys.js save guest import` |
| Co-op edits / ordering | §7 — `src/session.js` (`askEdit`, `hostEdit`, `publishEdit`, `applyConfirmed`); a protocol change bumps `BOARD_COMPAT` |
| Add / change a UI icon | the `#icSprite` `<symbol>`s at the top of `<body>` (24px grid, 2px round stroke, duotone = `fill="currentColor" fill-opacity=".2"`) + a `.ic-<name>{--ih;--is;--il}` colour rule in the icon-set CSS block (omit it to follow the theme hue). Markup: `<i class="ic [tile]" data-ic="name">` (swapped by `hydrateIcons()` at boot); JS: `ic(name, cls)`; canvas: `drawIconOnCanvas`. The helpers live in a small `"use strict"` script right after the sprite — keep its double quotes, the dev-tool builders key on the main script's first `'use strict';` (§8.7). No emoji in UI chrome |
| Change colours / theme | edit `:root` HSL vars (CSS chrome) **and** `buildPalette()` (canvas `C` + `TINTS`) together; both key off `--hue`/`themeHue`. Add/adjust theme swatches in `THEME_PRESETS` (§10) |
| The home menu / map grid | §10 — `#menuScreen` markup, `showMenu`/`menuShowView`/`menuOpenGrid`/`menuPlay`, sort in `menuSortedIds` |
| Map-card thumbnails / unlocked-region previews | §10 — `menuRenderCard`/`menuCardNode`/`menuArtCols`/`menuPlotRects`/`menuRefreshCards`, warmed by `menuPreloadCards`; the unlocked set is `doneKey()` (§7) |
| The play timer | §10 — `timerTotal`/`timerTouch`/`timerFold`/`timerPause` |
| Versus rules / scoring | §7c — `PVP`, `regionOwnerTally`/`claimRegion` `pvpCompare`, `pvpCheckEnd`, `pvpTick` |
| Versus protocol | §7c — `onPvpMessage` (⚠ keep the `asHost`/`asGuest` guard on every type), `pvpEncodeMask`/`pvpDecodeMask`, `pvpClaim`/`pvpDeclare` |
| A private (access-code) canvas | §7e — `_lock_map.js`, `LOCKED`/`unlockMap`/`lockInstall`, the `mapLockedOut` gates; `LOCK_PIN` for the harnesses |
| Any new net message type | §7d — authorise on `netOrigin(msg, from)`, **never** `msg.pid`; decide whether it is legal during a match; bound anything it can make grow |
| Versus UI | §7c — `#pvpBar`/`#pvpPanel`/`#pvpLobbyModal`/`#pvpResultModal` (static markup — the scrim listener runs once at parse time), `buildPvpBar`/`pvpRenderMini`/`openPvpLobby` |
| Anything that writes progress | don't: change `src/saves.js`, which knows whose board it is (§7) |
| Change the clue rule | `nbhd` construction in `buildLayout` (⚠ affects everything) |
| Solvability logic | `repairTexture`/`repairRegion`/`repairPicross` and the `genRegionClues` solver |
| Verify a change | `node _journeys.js`; `node _headless.js audit all` (all maps × tiers, parallel); `node _headless.js verifybake all` if generation moved; `node _headless.js smoke` for a real boot of every map; syntax-check the inline script under Node |
| Ship it | bump `APP_VERSION`, add a `CHANGELOG.md` entry, re-bake if generation changed, rebuild dev tools if blocks changed, one clean push |

---

## 10. Home menu, Options, theming & the play timer

Everything here is chrome around the generation core — none of it touches `sol`/`clue`/`nbhd`, so
`?audit=1` is unaffected.

### Home menu (`#menuScreen`)
- **Landing screen** (see §2). A vertical button stack — **Single Player · Co-op · Continue · Options ·
  Credits** — over swappable sub-views. `MENU = {view, mode, stepVal, …}` is the state; `menuShowView(v)`
  toggles the `.menuView` divs (`home`/`credits`/`coopMode`/`onlineChoice`/`grid`).
- **Map grid**: `menuOpenGrid(mode)` (`'solo'|'local'|'host'`) configures the title + player/guest
  stepper and shows cards built once by `menuBuildGrid()`. Each card's thumbnail is drawn by
  `menuRenderCard(id)` (region tint fill + gold borders, cached per `id@hue@doneMask`);
  `menuPaintCards()` repaints them on a theme change. Card **counts** come from `MAP_META[id]`
  (`regions`/`cells`), baked once from the deterministic pipeline (watershed maps also bake
  `PREVIEW_RLE`; hand maps reuse `HAND_LAYOUTS[id].regionRLE`).
  ⚠ `menuRenderCard` returns the **cached canvas element**, and one element can only sit in one place
  in the DOM — the resume map appears on both its own card and the Continue card. Always insert via
  **`menuCardNode(id)`**, which hands out a copy.
- **Unlocked-region previews**: a card paints the map's *real artwork* into every region the player has
  finished (flat region tint elsewhere), mirroring the in-game reveal. Nothing is generated — the
  partition comes from the baked RLE, the unlocked set from `doneKey(id)` (§7), and the colours from
  `menuArtCols(id)`, which samples the map image into a `gw×gh` offscreen exactly the way
  `sampleImage()` fills `cellCol`. `menuRefreshCards()` (called by `menuOpenGrid`) drives this and the
  per-card progress row (`.mapCardProg`, `NN% · unlocked/total`), which is hidden for maps with no save.
  ⚠ The two RLE bakes differ: `PREVIEW_RLE` (watershed maps) already carries **final** region ids
  including plots, while a hand layout's `regionRLE` marks plot cells `-2` — those get their plot region
  ids stamped in by `menuPlotRects(id, regPix)`, which reads the same tables `choosePlots()` does
  (`HAND_LAYOUTS[id].zones/.picross`, `CASTLE_ZONES`/`CASTLE_PICROSS`, or `placePlots(seed, gw, gh)`)
  and returns `null` if the numbering doesn't reconcile with `MAP_META[id].regions`, so a bad
  assumption just costs the art rather than mis-colouring regions. Verified identical to the live
  `regionOf` on both bake styles.
- **Idle preload**: `menuPreloadCards()` runs at boot (after the music idle task) and, during idle
  slots, decodes + renders the cards for maps that have unlocked regions — resume map first, one per
  slot — so the grid is already painted when Single Player is pressed. Maps with no save cost nothing.
- **Sort**: `#mapSort` → `menuSortedIds()` (A–Z/Z–A via `name.localeCompare` — map names now end with
  their emoji so this sorts naturally; newest/oldest via `MAP_ADDED_ORDER`; most/fewest via
  `MAP_META.cells`), reordered in the DOM by `menuApplySort()`, persisted to `MAP_SORT_KEY`.
- **Launch**: `menuPlay(id)` ends any live session, opens the canvas (`openBoard`), records
  `LAST_SOLO_KEY` (solo only) and then starts the co-op session if one was asked for. **Continue** (`menuContinue`) resumes
  `LAST_SOLO_KEY`. Online host/join **delegate to the existing `#onlineModal`** so all code-sharing UI
  is reused. Reopened mid-game via the header **🏠 Menu** button.

### Options (`#optionsModal`) — opened from 🏠 menu footer and the toolbar **⚙ Options**
- **Interface colour**: `THEME_PRESETS` swatches + a hue slider both call `applyTheme(hue, persist)`,
  which sets the CSS custom property `--hue`, runs `buildPalette()` (recomputes the canvas `C` palette
  and `TINTS` from `themeHue` via `hsl2rgb`/`themed`), re-runs `assignRegionTints()` on a live board,
  and repaints menu cards. **Only the purple/accent family + accent2 + region tints shift**; gold
  (sudoku, and the 3×3 hover wash), teal (picross) and red (errors) are intentionally fixed. Persisted to `THEME_KEY`.
  ⚠ CSS chrome (`:root`) and the JS palette are two halves of one system — change both together.
- **Music**: `toggleMusic()`/`setMusicVol()` are shared by the header control (`#musicCtl`, right of
  🏠 Menu: click = mute/unmute, hover/focus slides out `#musicVol`) and the Options controls;
  `setMusicUI()` updates both. Moving either volume slider while muted unmutes. **Default difficulty**: `setDefaultDifficulty()` (reweaves if a board is
  live, else just sets `difficulty`). **Controller**: `openPad()` opens the same `#padModal` (the 🎮
  header button moved into Options).

### Play timer (per map, persistent)
- Total = `timerBase` (banked ms, loaded from `timerKey()`) + live delta (`Date.now() - timerStart`,
  `-1` = paused). `timerTotal()` reads it; `updateTimer()` renders in the `loop`.
- **Starts/resumes** on the first edit, tile or digit (`timerTouch()`). **Stops** (`timerFold()` banks the
  delta into `timerBase`; `timerPause()` also saves) on: finishing the canvas, opening the menu, any
  board switch, tab hidden and page close. It never runs in a match, during auto-solve or on a
  finished canvas, and is stored only with the player's own board.
