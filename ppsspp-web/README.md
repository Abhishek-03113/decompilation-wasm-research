# PPSSPP Web

[PPSSPP](https://github.com/hrydgard/ppsspp) (the PSP emulator) compiled to WebAssembly and served
by a [Bun](https://bun.sh) server, behind a dark, controller-first console UI. Games come from the
server's library or from the player's own computer, are kept in the browser's storage (OPFS), show their
titles and art read from each disc, and boot straight into the game. Players can play together over
**PSP ad hoc multiplayer**: the Bun server hosts the lobby and a packet relay. First target game: **Tekken 6**.

| Home | Server library | PPSSPP: your own games |
|---|---|---|
| ![Home](docs/ui-home.jpg) | ![Library](docs/ui-library.jpg) | ![PPSSPP page](docs/ui-ppsspp.jpg) |

## Pages

| Route | What it is |
|---|---|
| `/` | **Home**: continue the last game, the four ways to play, who's online. |
| `/library/` | **Library**: the server's games, synced into the browser, played with the full PPSSPP build. |
| `/ppsspp/` | **PPSSPP**: add an ISO / CSO / CHD / PBP from your computer and play it with the full PPSSPP build (settings, save states, multiplayer). `PPSSPP menu` opens PPSSPP's own menu. |
| `/play.html` | **Quick play**: the same uploaded games on PPSSPP's libretro core, with this site's own menu and instant save states. Single player. |

All pages share one design system, `public/ui/console.css` + `public/ui/console.js`: the top bar (pages,
players online, gamepad, clock), a hint bar, toasts, and moving around with the arrow keys or a gamepad
(D-pad or left stick moves focus, Cross / A picks, Circle / B goes back to Home, Start plays). The
emulator code is shared too: `public/classic.js` runs the PPSSPP build for the Library (`public/library.js`)
and the PPSSPP page (`public/ppsspp.js`). The server answers `/library` with a redirect to `/library/`,
as Vercel does.

## Run it

```sh
sh build.sh          # ~30-40 min the first time: Emscripten SDK, SDL3, PPSSPP at 7710606 + patches/
                     # (sh build.sh core: the libretro core for Quick play; sh build.sh all: both)
cp /path/to/Tekken6.iso memstick/ISO/   # games go on the server's memory stick
bun install
bun start            # http://localhost:8080  (bun --watch: bun run dev)
```

Open `http://localhost:8080/library/`, wait for the game's card to say **Ready**, and click it (or **Play** for the
last game played). `/library/?menu` opens PPSSPP's own menu instead, with no game; the menu test tools use it.
To play your own files instead, open `/ppsspp/` and add one.

## Multiplayer (PSP ad hoc)

![Two browsers in Tekken 6's Battle Lobby, each seeing the other](docs/adhoc-lobby.jpg)

A PSP finds other players nearby over Wi-Fi ad hoc. PPSSPP replaces that with a server: a **lobby**
(the "adhocctl" protocol, TCP 27312) that groups players by game and by the room a game opens, and,
in relay mode, a **relay** ([aemu_postoffice](https://github.com/Kethen/aemu_postoffice), TCP 27313) that
carries every packet, so nobody needs open ports. Browsers have neither TCP nor UDP sockets, so:

- **In the emulator** (`patches/adhoc-web.patch`, `patches/aemu_postoffice-wasm.patch`): aemu_postoffice's
  socket layer gets a WebSocket implementation, `client/sock_impl_web.c`. Each "TCP connection" to port
  27312 or 27313 becomes a WebSocket to `/adhoc/<port>` carrying the same bytes; WebSockets live on the
  page's main thread and the emulator's threads read and write through buffers. Two smaller fixes:
  `getaddrinfo` without `AI_ADDRCONFIG` (musl probes with a socket, so every lookup failed), and each
  player's own address is `10.x.y.z` from their MAC, as the lobby reports it.
- **On the server** (`server/adhoc.ts`, `server/postoffice.ts`): Bun speaks both protocols directly on the
  WebSockets. `GET /adhoc/status` lists who is online (nicknames, games and rooms), for the pages.
  `ADHOC_UPSTREAM=host` forwards the WebSockets to another server's TCP ports instead, for example a
  public aemu_postoffice server, so browser players meet native PPSSPP players there.
- **On the pages** (`public/net.js`): a Multiplayer panel (on/off, nickname, rooms open now). Before PPSSPP
  starts, the settings are written to `/opfs/web-net.ini` and passed with `--appendconfig`, which PPSSPP
  merges over its own settings, even a game's own settings file: networking on, relay mode on, chat on,
  the nickname. Cards show "N online" for games people are playing.

To play: both players open the same game with multiplayer on and pick its ad hoc mode (Tekken 6:
**Network → Battle Lobby**). `tools/adhoc-protocol.ts` checks both servers with fake players.

Tested (2 Dec 2026), two separate headless Chromium profiles on one 4-core machine without a GPU, Tekken 6 from
`/ppsspp/`: both log in to the lobby, join the `BTLLOBBY` room, see each other's profile in the Battle
Lobby (packets relayed both ways), one challenges, the other gets "wishes to challenge you" and accepts,
and both reach the shared Battle Settings screen. Starting the fight then timed out with "A network error has
occurred": one emulator was running at 15% speed (two software-rendered emulators on 4 shared cores).
A full match needs testing on real machines with GPUs.

The relay is GPL-3.0-only, like aemu_postoffice whose protocol it implements (`server/LICENSE-GPL-3.0.txt`);
the rest of the project is GPL-2.0-or-later. aemu_postoffice's client is already part of the PPSSPP build.

### Games on the server

`memstick/` (or `MEMSTICK_DIR`) uses the PSP memory stick layout. Only two folders are sent to players:

| Server folder | Shows up in PPSSPP as |
|---|---|
| `memstick/ISO/` (`.iso`, `.cso`, `.chd`) | **Games** tab |
| `memstick/PSP/GAME/<name>/EBOOT.PBP` | **Homebrew & Demos** tab |

- On each visit the page fetches `memstick/manifest.json` and downloads only new or changed files
  (by size and modification time). A worker writes each file in place in OPFS and saves every 64 MB,
  so a closed tab resumes where it stopped. Files you delete on the server are deleted from players' storage too.
- Players' saves and settings (`PSP/SAVEDATA`, `PSP/SYSTEM`, ...) stay in their own browser and are never
  synced or overwritten. Nothing else on the server's memory stick is served.
- In PPSSPP, the Games tab is fixed to `ms:/ISO`: no browsing to other folders, no upload, pin, store,
  "how to get games" links or Exit button. Settings stay available.
- Game files are git-ignored. Only host games you have the right to share, and put the server behind a password
  if it's reachable from the internet.
Use current Chrome or Edge first; Firefox and Safari are untested so far. The page has to be served
with the COOP/COEP headers that `server.ts` sends, from `localhost` or HTTPS, or threads are disabled
and PPSSPP won't start.

## Quick play: the libretro core (`play.html`)

**Quick play** (`/play.html`, called Your games before the console UI) plays disc images the player picks from their own computer,
with **PPSSPP's libretro core** driven by our own runtime instead of RetroArch. There are no PPSSPP menus:
picking a game boots it.

```sh
sh build.sh core     # libretro core + core/host.c -> public/build/ppsspp-core.{js,wasm,data}
bun start            # http://localhost:8080/play.html
```

- **Adding a game:** choose or drop an ISO, CSO or CHD. It's copied into the browser's private storage
  (OPFS) under `uploads/`, never sent to a server, and listed with the title, disc ID and art read from
  the disc (`public/psp-meta.js`, shared with the server library page). `uploads/` sits outside
  `memstick/`, so the server library's sync never prunes it. Saves go to `memstick/PSP/SAVEDATA`, shared
  by both pages.
- **Fast copy:** up to 4 workers (`public/copy-worker.js`, one per core) each copy their own 8 MB pieces of
  the chosen file into the same OPFS file, through sync access handles opened in `readwrite-unsafe` mode
  (several writers on one file, Chrome and Edge 121+); without that mode one worker copies everything.
  Tekken 6 (816 MB) on a 4-core test machine, measured with `tools/copy-bench.js`, every copy byte-identical:
  previous single stream on the page 3.1-3.5 s; 1 worker 1.8-1.9 s; 2 workers 1.3-1.4 s; 3 workers 1.3 s;
  4 workers 1.1-1.2 s. `?copyworkers=N` sets the count for measuring.
- **Build:** `build.sh core` configures PPSSPP with `-DLIBRETRO=ON` on the same patched tree as the Classic
  build (`patches/libretro-wasm.patch` makes the core a static library and links it with `core/host.c` into
  `ppsspp-core.js`). PPSSPP's assets are preloaded at `/system/PPSSPP`, the core's system directory.
- **Host shim (`core/host.c`):** implements every libretro callback in C. Video: the core draws into the
  canvas's WebGL2 context (default framebuffer). Audio: the same ring buffer and AudioWorklet as Classic, with
  ~60 ms queued before playing because the core hands over a frame of audio at a time. Input: a 20-entry array
  the page writes each frame (joypad + two sticks). Settings: core options, defaults from the core's own
  definitions, overridable from the page (`host_set_option`, `host_options_json` for a settings screen).
  Storage: `/opfs` mounted from a helper thread.
- **Runtime (`public/core/runtime.js`, `PSPCore`):** loads the module, runs `retro_run` once per PSP frame
  from `requestAnimationFrame` (skipping frames on faster screens), keyboard and standard-mapping gamepads,
  pause, stats.
- **Threads:** the core's GL path runs emulation on its own `EmuThread` and replays the recorded GL commands
  in `retro_run` on the page's main thread, the same split as Classic; the non-blocking
  `GLRenderManager::ThreadFrame()` patch covers both.
- **Status (1 Dec 2026):** Tekken 6 copied in (816 MB, 6 s), boots in 1.5 s, and plays from the logo through
  the title screen to profile creation with keyboard input (`tools/play-upload.js`). Menus at 59 fps; 25-40 fps
  in 3D scenes on this GPU-less test machine (SwiftShader), like Classic. The 16:9 crop is on (960x540).
- **In-game menu (`public/overlay.js`):** Esc, the HUD's Menu button or a gamepad's Home / PS button pauses the
  game and opens Resume, Save state, Load state, Settings, Fullscreen and Quit. Arrow keys / D-pad move,
  Enter / Cross picks, Esc / Circle goes back; left and right change a setting.
  - **Save states:** 4 slots per game (by disc ID), the core's own `retro_serialize` data gzip-compressed in
    OPFS `states/<DISC_ID>/<slot>.state.gz`, with the frame from when the menu opened (`.webp`) and the time.
    The host saves between frames on the main thread; the core parks its emulation thread first, replaying
    any GL work it queued, so nothing waits on the page.
  - **Settings:** generated from the core's options (`host_options_json`: labels, help text, values,
    categories Video / System / Input / Speed hacks; options the core hides, and networking and VR, are left
    out). Changes apply on the next frame through `RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE` and are saved in
    OPFS `options/global.json`; this page defaults to 2x rendering (960x544). The canvas follows the core's
    output size.
  - Tested with `tools/play-menu.js` (open, save slot 1, set 1x resolution, play on, load slot 1, reload).
- **Not yet:** controller remapping, touch controls, per-game settings, quitting to the list without a reload.
- **Startup:** the emulator (29 MB) preloads in the background as soon as the game list is up, so Play only
  boots the game: click to first frame ~0.1-0.15 s locally (was ~0.35 s; ~1.1-1.4 s on production before).
  The game's cover art stays up, dimmed, until the game's first non-black frame, instead of a black screen.
  Games open with black frames of their own (Tekken 6: 68 frames, ~1.1 s at 60 fps; native PPSSPP shows them
  too); extra frames are run per animation frame until the first picture ("fast boot"), which only helps
  where the page itself isn't the limit (here 1.8 -> 1.6 s). `tools/start-bench.js` times every step, cold
  and warm, and the page logs "Started in ... ms" with the same breakdown.
- **CPU core:** upstream's libretro code forces PPSSPP's plain interpreter under Emscripten; the patch uses the
  IR interpreter instead (what Classic uses). Tekken 6 fight, emulation work per frame 23 ms -> 13.5 ms.
- **Benchmark (`tools/core-bench.js`):** boots the game, loads a save-state slot (`--state 1`) so every run is
  the same scene, and logs speed, fps and per-frame time on each thread once a second: on the emulation thread
  begin (mostly waiting for the page), run (PSP CPU + GPU commands), end, present (core counters
  `PPSSPPWebCore_Stat`); on the page, time in `retro_run` (`host_run_ms`). `--option key=value` sets core
  settings, `--profile` records a CPU profile of every thread (build with `WASM_PROFILE=ON` for C++ names),
  `--gpu` uses the machine's GPU instead of SwiftShader.
- **Baseline (1 Dec 2026, 4-core container, SwiftShader, Tekken 6 demo fight from a save state, 2x):** 22-24%
  speed (13-14 fps) with either interpreter. The page thread gets only ~14 animation frames a second because
  WebGL is drawn in software; the emulation thread needs 13.5 ms per frame (IR) and waits ~58 ms for the page.
  1x resolution: 38% (22.6 fps). Skipping GPU readbacks or buffering 2 frames: no change. Measure with `--gpu`
  on a real GPU before optimising rendering. See the plan: https://claude.ai/artifact/UjBPbwprYV2KnbqJEWA4Vi

## Touch controls (both pages)

`public/touch-controls.js` + `touch-controls.css` draw PSP controls over the game on touch screens: D-pad,
analog stick, the four face buttons, L, R, Start, Select and a menu button. Both pages use the same module.

- **Automatic:** shown in game when the device's main pointer is a touch screen (`pointer: coarse`), hidden on
  desktops; a gamepad connecting hides them until the next touch. "Show: on touch screens / always / never"
  in the editor. Touch devices go fullscreen when a game starts.
- **Feel:** SVG, so sharp at any pixel density; multi-touch through Pointer Events (several buttons at once);
  fingers slide between buttons; between two face buttons both press; the stick is relative to where the
  thumb lands, full tilt at 70% of its radius, 12% dead zone; a short vibration on press where supported.
- **Layout editor:** hold the menu button (or Quick play's Menu → Edit touch controls, or the server library's
  "Touch controls" button): drag to move, tap a control to resize it or remap it, opacity, "Add button" for
  combo buttons (any set of PSP buttons), Reset. Landscape and portrait layouts are separate; everything is
  saved in localStorage (`ppsspp-touch-v1`) on that device. In portrait the game sits at the top.
- **Quick play (libretro):** the runtime ORs the touch state into the host's input array each frame
  (`PSPCore.setTouch`); the menu button opens the page's menu.
- **Server library (SDL build):** `PPSSPPWeb_SetTouchInput(buttons, x, y, stickChanged)` (in
  `patches/ppsspp-wasm.patch`) sets the PSP controller state with `__CtrlUpdateButtons` / `__CtrlSetAnalogXY`,
  as PPSSPP's own on-screen controls do; the menu button calls `PPSSPPWeb_PressBack` (Escape: PPSSPP's pause
  menu). The overlay hides outside the game, where PPSSPP's menus take touches themselves.
- Tested with `tools/touch-test.js` in an emulated Pixel 7 with real multi-touch events: Quick play 12/12,
  server library 10/10, plus a check that a touch on Cross dismisses Tekken 6's notice and the menu button opens
  PPSSPP's pause menu.

## Playing

- **Keyboard** (PPSSPP's defaults): arrow keys = D-pad, I/J/K/L = analog stick, Z/X/A/S = Cross/Circle/Square/Triangle,
  Q/W = L/R, Space/Enter = Start/Select, Esc = pause menu, hold Tab = fast forward.
- **DualShock 4 / DualSense** (USB or Bluetooth, Chrome or Edge): works with no setup. Face buttons, D-pad and left
  stick map one to one, L1/R1 = L/R, Options = Start, Share/Create = Select, PS button or L2 = pause menu.
  Press any button once after plugging in so the browser exposes the pad. Remap in Settings → Controls.
- **F2** shows or hides the stats overlay (hidden by default); **Copy stats** copies it with your browser version, for reporting speed.

## Measuring speed (for Tekken 6)

1. Play, press **F2**, and note the overlay in a fight:
   `Game: <fps> fps · speed <n>%` (100% = full speed), `Threads: page / emulator Hz`, `Audio: ms buffered · silent frames`.
   Silent frames that keep rising mean the emulator can't keep up.
2. For a profile, build with `WASM_PROFILE=ON sh build.sh`, open Chrome DevTools → Performance, record 10 s of a
   fight, and look at the **Worker** track named after the emulator thread: the C++ function names show where time goes.

## How it works

- **CPU:** PPSSPP's IR interpreter (no JIT can run in WebAssembly). Emscripten is now its own
  architecture (`PPSSPP_ARCH_WASM32`) instead of pretending to be x86.
- **Threads:** the emulator runs on a pthread (a Web Worker). Once per animation frame the page's
  main thread handles input and replays the GL commands the emulator recorded, with WebGL2. It never
  waits for the emulator.
- **Files:** OPFS is mounted at `/opfs` with Emscripten's WASMFS before `main()` runs. Games go in
  `/opfs/games`; the memory stick (saves, settings) is `/opfs/memstick`, so both persist.
- **Memory:** PSP addresses are masked into one 256 MB block.
- **SIMD:** built with `-msimd128 -msse4.1`; Emscripten turns PPSSPP's SSE code into WebAssembly SIMD.
- **Video:** PPSSPP's bundled FFmpeg 3.0.2 (pure C) is compiled in, for PMF/MPEG cutscenes.
- **Audio:** a mixer thread calls PPSSPP's `NativeMix` and fills a ring buffer in WebAssembly memory; an AudioWorklet
  (`public/audio-worklet.js`) reads it through the shared memory on the browser's audio thread, ~50 ms ahead.
  SDL's own browser audio (a deprecated ScriptProcessorNode on the main thread) is not used.
- **Gamepads:** SDL3's built-in mapping for the browser's "standard" gamepad layout. On the web build, L1/R1 are sent
  as the buttons PPSSPP's default pad map expects for L/R (stock SDL builds need a manual remap for them).

## Status (20 Nov 2026)

| Check | Result |
|---|---|
| PSP CPU tests (pspautotests `cpu/`, headless in Node) | 38/61 pass. Native PPSSPP passes 41; the only differences are 3 FPU rounding-mode tests (WebAssembly has no rounding modes). The other 20 failures are upstream. |
| Speed, same CPU test run | WebAssembly 6.5 s vs native 3.3 s (same interpreter), roughly 2× slower |
| PSP GPU tests (`gpu/`, software renderer) | 104/114 pass |
| PSP video tests (`video/`, with FFmpeg) | 20/39 pass, the same 20 as native PPSSPP with FFmpeg (15 without FFmpeg) |
| SIMD on vs off | Same results in every suite; CPU and GPU suites ~6-10% faster |
| `build.sh` from a fresh clone | Works: patches apply to upstream `7710606`, and the output boots `cube.iso` at 60 fps |
| PPSSPP UI in headless Chromium | Works, 60 fps |
| Audio (AudioWorklet) | Consumes audio in real time (2.97 s in ~3 s), ~50 ms buffered, 0 gaps after boot |
| Simulated DualShock 4 (Chrome's id, standard mapping) | `controller.pbp` reports L, R, Cross, Triangle, Start and Up correctly |
| Server memstick → OPFS → game list → boot | Works (`cube.iso`: first visit downloads, second downloads nothing, server-side delete/change pruned/re-fetched) |
| Tekken 6 (`ULUS-10466`), 23 Nov 2026 | **Plays.** Boots to the autosave notice in ~1 s, then Bandai Namco logo, opening movie (FFmpeg), title, menus, Arcade, VS screen and a full fight with correct graphics; audio streams with no gaps (not listened to). Menus at 100% speed. In fights 35-40% speed here, but this test machine has no GPU (Chromium draws with SwiftShader on 4 shared CPU cores and the page thread is the bottleneck); real numbers need a real GPU. |
| 816 MB game sync | ~5 s from a local server; a download closed at 304 MB resumes and the stored file matches the server's |

## Bugs fixed on the way (in `patches/ppsspp-wasm.patch` unless noted)

1. Emscripten was treated as x86, so the x86 JIT would be used. Added a WebAssembly architecture.
2. `sleep` used `emscripten_sleep`, which needs Asyncify. Pthreads can use `usleep`.
3. **Memory corruption:** with `NO_MMAP` PPSSPP reserved 160 MB for PSP memory, but masked
   addresses reach 256 MB (64 MB Slim RAM ends at `0x0C000000`). Writes past the end overwrote the
   heap, including thread structures. Now 256 MB, allocated once.
4. **Frozen at the intro screen:** browsers report a 0 Hz refresh rate, and the menu frame limiter
   computed `1/0` → a sleep of ~35 minutes. Found by pausing the workers through the Chrome DevTools
   protocol (`tools/stacks.js`).
5. **Big games never finished syncing (page side, `public/`):** each 64 MB piece was saved by closing an
   OPFS writable stream, and Chrome copies the whole file on every close. For an 816 MB ISO that is
   gigabytes of copying; the download stalled and Bun closed the idle connection after 10 s. Now a
   worker (`sync-worker.js`) writes in place with a sync access handle, retries with Range requests,
   and the server's idle timeout is 120 s. Sync state is now `.sync-state-v2.json`, so every browser
   downloads its games once more, replacing any incomplete copy the old code left behind.
6. **Black screen on Macs (Chrome and Brave):** SDL asks for an 8-bit alpha channel by default, so the
   WebGL canvas was translucent, and PPSSPP leaves the backbuffer's alpha at 0. A GPU compositor shows
   such a canvas as fully transparent (black page behind it); headless Chromium's software compositor
   still showed the colours, which hid it from the tests. The canvas is now opaque (`SDL_GL_ALPHA_SIZE`
   0), and `tools/boot-game.js` tests on a white page so a transparent canvas shows up as white.
   The web build also offers only FIFO presentation, so the main loop always stays on
   `requestAnimationFrame` (vsync off used to switch it to `setTimeout`).
7. If PPSSPP aborts after Start, the page goes back to the launcher with the error in the log instead of
   leaving a black screen.
8. Browser main loop for the SDL frontend, non-blocking GL replay, OPFS mount, build fixes for
   armips, OpenXR headers, ad hoc networking sockets and missing includes.

## Next for Tekken 6

1. Measure on real hardware (M1 Pro, i5-10500H + GTX 1650): play a fight with the stats overlay on
   (F2) and send **Copy stats**. PPSSPP's compat list already sets `RequireDefaultCPUClock` and
   `ForceMax60FPS` for it.
2. If it's slow: profile with Chrome DevTools, then
   - tune the IR passes for the hottest blocks,
   - later, a JIT that compiles PSP code to WebAssembly modules.
3. SDL3_ttf for nicer UI text.

## Hosting: app on Vercel, games in a private Supabase bucket

The app (`public/` + `public/build/`) is static, so it runs on Vercel
(`tools/vercel-branch.sh` puts it on the `vercel-web` branch with the COOP/COEP headers). Games never
go to Vercel. They live in a **private** Supabase Storage bucket, `ppsspp-games`, in the same layout
as `memstick/` (`ISO/`, `PSP/GAME/`, `PSP/TEXTURES/`, `PSP/SYSTEM/<GAMEID>_ppsspp.ini`).

- The free plan caps files at 50 MB, so big files are stored as `<name>.part000`, `.part001`, ...
  (`split -b 48M -d -a 3 game.iso game.iso.part`). Free also means 1 GB storage and ~10 GB of
  downloads a month for the whole organisation: roughly 6 to 12 full downloads of an 816 MB game.
- The Edge Function `supabase/functions/games` (deployed with JWT verification off) checks the games
  key (`Authorization: Bearer <key>`) and returns the manifest with
  6-hour signed links for each part. Only the Vercel origin and `http://localhost:8080` may call it
  from a browser. The key is the `GAMES_KEY` Edge Function secret, or, if that isn't set, the key whose
  SHA-256 is stored in `public.ppsspp_settings` (row `games_key_sha256`; row-level security on, no
  policies, so only the function reads it). To change the key without the dashboard:
  `update public.ppsspp_settings set value = encode(sha256('<new key>'), 'hex') where name = 'games_key_sha256';`
- The page asks players for the key once, downloads the parts straight from Storage and joins them in
  browser storage. Build the Vercel branch with
  `MANIFEST_URL=https://<project>.supabase.co/functions/v1/games sh tools/vercel-branch.sh`.

Your own `server.ts` can serve games the same way: `GAMES_KEY=... ALLOWED_ORIGINS=<app origin> bun start`,
and `GAMES_SERVER=<its https URL>` for `tools/vercel-branch.sh`.

Vercel can't hold WebSockets, so multiplayer needs `server.ts` running somewhere with HTTPS:
`ALLOWED_ORIGINS=<app origin> bun start` there, and `ADHOC_SERVER=<its https URL>` for `tools/vercel-branch.sh`
(written to `config.json` as `adhocServer`).

## Texture packs from GitHub (`tools/remote_pack.py`)

A pack published on GitHub (for Tekken 6, [Kharij's HD Texture Pack](https://github.com/kharij/Tekken-6-HD-Texture-Pack),
whose author distributes it only on GitHub and the PPSSPP forums) is served to players straight from
GitHub instead of from our bucket. `python3 -I tools/remote_pack.py <clone> ULUS10466 out.json` lists
its files and sizes, pinned to the clone's commit; upload the JSON to the bucket as
`remote/<name>.json` and the games function lists every file under `PSP/TEXTURES/<GAMEID>/` with a
`raw.githubusercontent.com` link (CORS and Range supported). A remote pack replaces anything in the
bucket for the same game folder. The page downloads with 24 parallel worker threads for packs of many small files (measured: 110 s for the 524 MB Tekken pack, against 207 s with 6 and 175 s with 48), 4 for big files.

Downloads are cached in each player's browser storage: a file is fetched again only when the
server's copy changes. Finished files are marked done and the whole list is fingerprinted, so a
return visit to an unchanged server checks nothing per file (about 4 s to ready with 8,651 files,
and no downloads). Clearing site data, or the browser evicting storage when the disk is nearly
full, means downloading again; the page asks for persistent storage to make eviction unlikely.

## HD texture packs (`tools/texture_pack.py`)

PPSSPP replaces a game's textures with files from `PSP/TEXTURES/<GAMEID>/` (or a `textures.zip`
there), matched by hash name. The server and the Supabase bucket sync that folder to players.

1. Dump: set `SaveNewTextures = True` under `[Graphics]` in the game's `PSP/SYSTEM/<GAMEID>_ppsspp.ini`
   and play; PPSSPP writes `PSP/TEXTURES/<GAMEID>/new/<hash>.png`. (Do this on a test browser profile:
   the game sync prunes `PSP/TEXTURES` to what the server has, so dumps in a player's browser vanish.)
2. Upscale: `pip install torch spandrel pillow numpy` (CPU wheels: `--index-url
   https://download.pytorch.org/whl/cpu`), get Real-ESRGAN weights (e.g. Hugging Face
   `ai-forever/Real-ESRGAN`, `RealESRGAN_x4.pth`), then
   `python tools/texture_pack.py <new dir> RealESRGAN_x4.pth <pack dir> [--zip]`.
   It keeps file names, upscales alpha separately, skips tiny, single-colour and render-target-sized
   images, and writes `textures.ini`.
3. Ship: copy the pack into `memstick/PSP/TEXTURES/<GAMEID>/` (and the bucket's `PSP/TEXTURES/...`).

The pack is derived from the game: keep it out of git and only give it to people who own the game.

## Mapping a game's code (`tools/psp_map.py`)

Builds a map of a PSP game from its *decrypted* executable: module info, every imported system
function (named from PPSSPP's HLE tables), functions found from call instructions, strings, C++ class
names recovered from RTTI, and the disc's files. Its output is derived from the game: keep it out of
git and don't share it.

1. Dump the decrypted executable: in PPSSPP (desktop, or this web build via the game's
   `PSP/SYSTEM/<GAMEID>_ppsspp.ini` with `[General]` `DumpFileTypes = 1`), boot the game once. It lands in
   `PSP/SYSTEM/DUMP/<GAMEID>_EBOOT.BIN`.
2. `pip install capstone pycdlib`, then
   `python3 -I tools/psp_map.py <GAMEID>_EBOOT.BIN <ppsspp source dir> <out dir> [game.iso]`.

For decompiled C, load the same file into Ghidra with the
[ghidra-allegrex](https://github.com/kotcrab/ghidra-allegrex) processor module (it also decodes the
Allegrex VFPU vector instructions that a plain MIPS disassembler can't).

## Runtime

- **Server:** Bun 1.4 (`Bun.serve` in `server.ts`, no dependencies). It sets COOP/COEP/CORP on every
  response, serves `.wasm` as `application/wasm`, and only serves files inside `public/`.
- **Browser tests** (`tools/*.js`, Playwright + Chromium) run under Bun too: `bun tools/server-sync.js memstick`.
- **Exception: the headless PSP test runner** (`PPSSPPHeadless.js`, built with `-sENVIRONMENT=node`)
  still needs **Node.js**. Under Bun 1.4 it hangs before its first output: Emscripten's Node runtime
  starts pthreads with `worker_threads` and blocks on `Atomics.wait`, which Bun's Node compatibility
  doesn't handle yet. Run it with `node build-wasm/PPSSPPHeadless.js ...`.

## Tools

- `tools/adhoc-protocol.ts [ws://host:port]`: the multiplayer lobby and relay, with two fake players (`bun start` first).
- `tools/core-bench.js <game.iso> --state 1 [--seconds 20] [--option k=v] [--profile] [--gpu]`: libretro runtime benchmark (see above).
- `tools/start-bench.js <game.iso> [rounds] [url] [delay ms]`: click-to-first-picture timing, cold and warm cache.
- `tools/touch-test.js play <game.iso> | classic - [outdir] [url] [profile]`: touch controls in an emulated phone.
- `tools/copy-bench.js <game.iso> [runs] [url]`: times adding a game on Quick play and checks the stored copy is byte-identical.
- `tools/play-menu.js <game.iso> [outdir] [url]`: the in-game menu: save state, change a setting, load state, reload.
- `tools/play-upload.js <game.iso> [outdir] [seconds] [keys]`: adds a game on **Quick play** through the file picker,
  boots it with the libretro core, presses keys on a schedule and saves screenshots with the stats.
- `tools/server-sync.js <memstick-dir>`: first visit, repeat visit, then server-side delete and change; screenshots the game list.
- `tools/boot-game.js ISO/<file> [outdir] [seconds] [keys]`: boots a server game directly with `?boot=`,
  presses keys on a schedule (e.g. `'[[15,"z"],[40,"Space"]]'`), saves a screenshot and the stats every 5 s, and the console log.
- `tools/remote_pack.py`: list a GitHub-hosted texture pack for players to download from GitHub (see above).
- `tools/texture_pack.py`: HD texture pack from dumped textures with Real-ESRGAN (see above).
- `tools/psp_map.py`: map of a PSP game's code and disc as JSON and CSV (see above).
- `tools/vercel-branch.sh`: puts the static web build (no games) on the `vercel-web` branch for Vercel.
- `tools/smoke2.js`: opens the PPSSPP menu and prints frame counters.
- `tools/input-audio.js`: checks the menu reacts to the simulated pad and the stats overlay.
- `tools/stacks.js`: pauses every worker and prints its call stack (build with `WASM_DEBUG=ON`).

PPSSPP is GPL-2.0-or-later, and so is this folder's patch set. Never commit or host game files.
