# Original recovery, rendering and performance checks

**Source-build QA, not release notes.** No installer, release tag, live NAS or production vault is required. The opt-in original queue is not in the 0.1.11 installer. See the product instructions in [English](en/GUIDE.md#attachment-manager), [简体中文](zh-CN/GUIDE.md#附件管理) and [日本語](ja/GUIDE.md#添付ファイルの管理). The source baseline for the comparison below is `c58647d` (0.1.11).

## Run a safe copy

Use Python 3.12, uv, Node 22.13+ (tested with Node 24), npm and a sandbox-capable Chromium browser. Run from the repository root. The following uses a POSIX shell; Windows users can set the same variables in PowerShell and use `.venv\Scripts\python.exe`. Use an empty, private directory and a drive with several GiB of free space for the upload fixtures.

```sh
uv sync --locked --python 3.12 --extra publish
npm ci --prefix web
npm ci --prefix desktop
export VAULT_RAG_HOME="$(mktemp -d)"
export LEAFLOOM_TEST_PYTHON="$PWD/.venv/bin/python"
export CHROMIUM_PATH="$(command -v chromium)"
export PYTHONPATH="$PWD"
"$LEAFLOOM_TEST_PYTHON" scripts/compile_locales.py
npm run build --prefix web
npm test --prefix desktop
uv pip install --target .cache/qa-only pytest WsgiDAV==4.4.1
export PYTHONPATH="$PWD:$PWD/.cache/qa-only"
"$LEAFLOOM_TEST_PYTHON" -m pytest -q -rs
```

If Chromium has a different name, set `CHROMIUM_PATH` to its executable. To include the optional publishing-browser tests, put a supported browser on PATH and set `LEAFLOOM_PUBLISH_BROWSER_TESTS=1`. Do not start a second frontend build while testing: Vite replaces the static directory. The optional test-only packages above are outside the application lock and package.

For a manual web check, start `npm run dev --prefix web -- --host 127.0.0.1 --port 5173 --strictPort` in one terminal. In another, run `uv run --locked python scripts/dev-browser.py --home "$(mktemp -d)" --port 36229 --loopback-ui`. Open the **printed backend address**, not Vite's port, in a dedicated browser profile. Attach an empty **separate** test folder. Quit both processes when finished. For the native development entry and platform constraints, see [Desktop](DESKTOP.md#source-development). Never point QA at an installed profile, a live vault or an existing server.

## What counts as an original

1. A note link, thumbnail, green catalog status, upload receipt, cached range and cached full file are **not** proof of a server original. Use the original relative path and an independently preserved SHA-256. Back up the vault, outstanding local originals, remote data tree and the companion metadata namespace together; keep them independently recoverable. Protect any device staging until pending work is complete.
2. The optional HTTP fixture starts a real WsgiDAV server on loopback. It backs up and restores the vault and server separately, never the source app state. Each browser case has its own backend, target vault, state directory and browser context. The target alias is absent before startup and again immediately before the click; the full/range cache tables are empty. This matters because opening even a small range can materialize the entire original back into the vault.
3. The automatically released image and the manually migrated image both reopen through the **unchanged note link**. The test follows resolution and the actual media request, checks HTTP 200, SHA-256 and decoded width. The missing-original case retains catalog metadata and ID, but must return HTTP 404 and an explicit missing result. An independent equal-length corruption case checks the manifest before rendering and must return a mismatch. A separate mock-provider case removes the mapping instead of the bytes.
4. The timer is opt-in, distinct from upload consent. It never authorizes removal based on a past receipt alone. The implementation rereads the remote member and reference records and full SHA-256, checks the local version and references again, and prepares a separate WebP preview. It takes an exclusive same-directory claim before the final hash and restores an interrupted claim rather than replacing a new file. Ordinary cache eviction cannot discard a managed original. Reopening a released original restarts retention.
5. Transfer journals are per device and original path. Retrying a verified remote object resumes metadata publication rather than uploading another file. A partial object is not overwritten or deleted. After prefix verification a fresh remote path is reserved under the same asset ID. This device excludes known fragments from discovery. An untracked server-side fragment may still be visible to another device or an external file manager. This is file-level resume, not in-place byte-range upload continuation or cross-device deduplication.

```sh
"$LEAFLOOM_TEST_PYTHON" -m pytest -q tests/test_attachment_automation.py tests/test_attachment_recovery.py
"$LEAFLOOM_TEST_PYTHON" tests/webdav_restore_loopback.py -v
node tests/frontend_restore_originals.cjs
node tests/frontend_automation.cjs
node tests/frontend_upload_setup.cjs
"$LEAFLOOM_TEST_PYTHON" -m pytest -q tests/test_external_project_scope.py
node tests/frontend_standalone_project.cjs
node tests/frontend_attachment_progress.cjs
node tests/frontend_media_posters.cjs
# Optional: use a Chromium build that can record and play H.264.
LEAFLOOM_H264_TEST=1 node tests/frontend_media_posters.cjs
```

The WebDAV integration covers Skill note creation/update and explicit MCP/editor uploads with automation off, background discovery after opt-in, an independent upload-and-restore round trip, and real HTTP reads around the 64 MiB threshold. A plain disk copy or a Skill-authored link is not an explicit upload. The background-worker case only shortens scheduling delays; it does **not** call the worker manually. Unit cases deliberately control time and inject faults, including an unchanged-size and unchanged-mtime replacement across restart, a partial PUT, lost publication, offline recovery, stale consent, collisions, removed sources, unsupported dependencies, shared references, unresolved basename links, CSS URLs, possible plain-text and database references, active reads and conflicting claims. Conservative checks during local release do not expand permission to upload.

### Setting up without transferring anything

With a saved synthetic target, leave the optional folders empty. On the original screen, bad folders, missing credentials and review limits shared a generic error; another message combined project and vault changes. An online badge does not certify the local review, and zero candidates is not itself an error. The fixture uses a functioning server double and the real browser/HTTP settings entry path, not a physical NAS or installed profile. A successful first click returns only a 15-minute review. No server object or consent is created on failures. A retry invalidates any previous preview; even a late result cannot overwrite a newer decision.

| Scenario | What to verify |
| --- | --- |
| Empty optional list, empty managed folder (including a new vault without this folder) | Destination and setup action above the fold. Zero backlog can be confirmed for new files. |
| One old managed file | No automatic upload until confirmation; old-file and release options start off. A new settled file is eventually verified. |
| Invalid second folder, unreadable project source | Show the bad entry or first vault-relative source only. Correct or clear the extra folders, fix the source, retry. Never return the provider URL, absolute path, exception text or credentials as a diagnostic. |
| Folder occupied by a file or excluded, unsupported extension list, no credentials, stale root, review limit, missing read access, interrupted scan | Typed errors keep uploads off. Do not bypass dependency checks; restore permissions or correct the setting first. Skipped server cache files do not consume the review budget. |
| Navigation | Keyboard activation from Downloads opens the same setting as the original-progress panel in Attachments. Confirming enables new-file checks; stopping never deletes a file. |

### Standalone projects are not attachment registrations

Earlier versions could save a Design Studio preview's absolute path with the
active vault ID. Passing that path to a relative-only dependency check could
make a *successful* connection test look like invalid attachment settings.
Do not reset credentials or delete old registries to work around this. Update
the web bundle and backend together, restart the app, then review again with
the optional directory list empty. A valid outside record is ignored without
touching it. A malformed or linked vault path still blocks the review.

The API regression covers stale and offline entries, unchanged files and IDs,
activation and undo, older HTML screens and layer transforms, isolation of
imported image paths, in-vault history, Windows spelling and POSIX boundaries.
The web drill substitutes the native directory picker and WebDAV transport,
not the design API, editor runtime or scope review. Open the standalone
project, return to the vault, run the connection test and review. Only the
managed PNG qualifies. Check for **zero original PUTs**, no project names in
remote data, no new registry or workspace entry, and an unchanged disabled
policy. A separate metadata bootstrap may create the server catalog manifest;
that PUT is reported separately and is not proof of an original upload.

### Separate preview and original checks

The media fixture uses an actual renderer to create a small video, a larger one padded above 64 MiB with a valid container element, and a PDF. It runs twice for VP8/WebM and H.264/MP4. Padding tests the storage boundary, not sustained decoding performance. A local, on-demand PDF.js worker renders the first page of PDFs up to 32 MiB. A supported video decoder must produce a visible frame. Only a local, approved session can claim a short-lived preview job. For both media types, the backend compares independent first and last range reads with local bytes as well as rereading the full remote hash. A blank or unsupported preview leaves the local file intact. The separate WebP must be associated with this original and survive a restart. Drawing the grid must not restore originals. A new browser profile and separately restored state must still resolve the original links, stream the larger video and reproduce all three original hashes.

The progress fixture holds the first read-back and the second PUT of two differently sized ZIPs over loopback HTTP. Verify 0/2, then 1/2. A deliberate 503 on the second read-back must stay at 1/2 after a real backend restart. Retry from the UI must reach 2/2 with two total PUTs, matching server and local hashes and no unrelated files. The summary endpoint reads the queue and bounded batch, not the vault filesystem. Only automatic uploads use this denominator. Paused or disabled automation, conflict, discovery, pending retry and completed work are distinct from catalog sync.

The small-original path can materialize files up to the smaller of the configured cache budget and 64 MiB. Larger cold WebDAV reads use bounded ranges and require the correct 206 and Content-Range. The loopback test checks one byte below and above 64 MiB. A proxy that ignores Range, an expired account, an inaccessible share or a missing mapping is not fixed by clearing the browser cache. Protect the last copy, check server access and validate against a separate manifest before any cleanup. SMB coverage here uses an in-process filesystem-backed protocol double, not a physical SMB appliance.

## Renderer matrix

```sh
node tests/frontend_browser_entry.cjs
node tests/frontend_render_audit.cjs
node tests/frontend_workspace_tasks.cjs
node tests/frontend_settings_tasks.cjs
node tests/frontend_database_design.cjs
node tests/frontend_database_view_order.cjs
node tests/frontend_download_center.cjs
node tests/frontend_attachments.cjs
node tests/frontend_attachment_modes.cjs
LEAFLOOM_ATTACHMENT_SYNC_TEST=1 node tests/frontend_attachment_modes.cjs
node tests/frontend_attachment_redesign.cjs
node tests/frontend_site_render.cjs
desktop/node_modules/.bin/electron --ozone-platform=headless --disable-dev-shm-usage tests/electron_render_audit.cjs
```

The audit scripts write PNGs and JSON reports below `.cache/render-audit/` (ignored by Git). Linux was used for the headless Electron command. Check the report for the current run, not leftover PNGs. Counts below are **states and viewport samples**, not unique product pages or claims that every workflow was exercised.

| Surface | Checked entry points and states | Scope / limitations |
| --- | --- | --- |
| Browser development launch | Start, scope selection, ready, connected home and Downloads | Real Vite + Python, dedicated home, 1440 and 390 px; 10 states |
| Product shell | Startup loading, session failure, reconnect, no-folder welcome; home, folder, quick search, file tools and AI chat | 1440×960 and 390×844; injected errors are labeled and expected, not network incidents |
| Documents | Rich Markdown, source, plain text, image decode, audio metadata, PDF viewer or explicit fallback, unsupported archive; HTML setup, nested preview and fullscreen | Synthetic local content. Does not prove native PDF plugin support, external sites or model inference |
| Workspaces | Calendar, knowledge and estimation, graph, Web, Design Studio, Downloads, attachment setup, grid, preview and list | Actual built SPA; page visibility, layout, selected interactions and unexpected network, console and page exceptions |
| Settings | General, AI connection, attachments, original verification, templates, index, Skill, history and trash | Includes empty and failed verification results, not real account or operating-system integration |
| Databases | Table, gallery, list, timeline, sparse data and board | These and the preceding four SPA rows total 45 states × 2 widths = 90 |
| Standalone project | Chinese 1440/390, English 1280, Japanese 390 | 12 captures: embedded runtime, project home and attachment review. Chinese desktop also exercises editing, image import and legacy authorization. |
| Upload setup | Chinese 1440/390, English 1280, Japanese 390 | 20 captures: top action, invalid folder, project blocker, confirmation, enabled. Clear and retry, keyboard entry, separate consent and no-backlog flows. |
| Original queue | Chinese desktop and narrow, English desktop, Japanese narrow | 8 captures; real UI consent, keyboard activation, preview, default-off choices, limits, queue, pause and repeat preview against synthetic DAV |
| Original progress | Off, verifying, sending, collapsed toolbar, offline/retry, restart and completion | 28 captures across Chinese desktop and narrow, English desktop and Japanese narrow; delayed HTTP requests and a restarted backend |
| Video and PDF | Persistent preview grid and both cold video players, WebM and MP4 runs | 6 captures; independent PDF and video hash, bounded Range and playback checks using synthetic media |
| Downloads | Transfers, AI deliveries, archive and settings; long titles, loading, empty and failed states, keyboard, retry, cancel and clear | 29 samples at 320, 390, 768, 1024 and 1440 px; synthetic responses and recorded actions, not all languages at every width |
| Recovery | Automatic and manual originals, missing original, corrupt original | Isolated HTTP restore cases; 7 captures. Corrupt bytes are not deliberately rendered |
| Electron | Start/error/retry in three locales; home, folder, document, calendar, knowledge, graph, Web, Design, Downloads, attachments, grid, eight settings pages and two audience states | 30 real BrowserWindow states with production preloads and simulated IPC, not an installed application |
| Public site | Every generated HTML route, including all three language trees, help, guides and release references | 139 paths × 2 widths = 278 renders. Local build and synthetic release data; checks titles, headings, HTTP status, images, lightbox, internal links and fragments, overflow and exceptions. No deployment or live download verification |

Windows/macOS installers, tray, native keychain, file pickers, actual multiple monitors, hardware playback, non-loopback networking, production model/AI services, and real NAS credentials were **not** tested. For a hardware drill, use a disposable share and a separately restorable backup. Never test absence or corruption by modifying a production backup.

### What actually changed at each SPA entry

The separate settings task pass checks six states at English desktop and 320 px, Simplified Chinese 390 px and Japanese 390 px (24 captures). It does not save settings, install a Skill, grant permissions or restore or clear real records. The filename stem below matches `web/1440-<stem>.png` and `web/390-<stem>.png` in the audit output. **Task** means a change to that workflow or its controls in this PR. **Frame** means shared UI changes (including the parent tool or settings frame), not a rewrite of the underlying editor or data model. **Check** is a regression sample only. **Fixture** identifies a controlled session condition rather than a distinct feature.

| Stem | Scope | Visible behavior or acceptance boundary |
| --- | --- | --- |
| `home` | Task | Separate file lookup from knowledge search; browse folders from the empty history. |
| `folder` | Task | Filter only the loaded folder, clear a miss, open the sole match with Enter and keep creation visible. |
| `quick-search` | Frame | File picker and results; test the Home shortcut and Escape. Search scoring is benchmarked separately. |
| `file-tools` | Task | Jump to create, upload or templates with one destination. Keep Close reachable and show the actual target at selection. |
| `ai-chat` | Task | Reconnect next to the missing-CLI hint; no active note means no checked context. Prompt suggestions populate an editable draft, never send. |
| `calendar` | Task | Month controls no longer enter day detail. Navigate the grid with arrows and return to the day with focus. |
| `knowledge` | Task | Dedicated search scope and entry controls, distinct from file lookup. No production AI inference. |
| `knowledge-estimation` | Task | Estimation-specific prompts, empty state and a path to the search scope. |
| `graph` | Task | Show visible notes, links and group counts. Reduce label collisions with nodes on small maps; keep forced labels. |
| `web` | Task | Offer website and local HTML entry paths rather than disabled browser controls on a blank screen. |
| `design` | Task | Prioritize new, open and import. Keyboard view tabs, context-specific empty states and filter recovery. This is the project hub, not the canvas. |
| `downloads` | Task | Unify delivery and download rows, statuses and actions; link to original upload settings. |
| `attachments-uninitialized` | Frame | Catalog setup and initial build entry, separate from original upload permission. |
| `attachments-grid` | Task | Separate original verification counts and catalog status, expose filters and sorting on narrow screens. |
| `attachments-list` | Task | Use the same source, sorting, view and progress controls with compact rows. |
| `attachments-preview` | Task | Keep the narrow preview reachable. Original checks and durable video/PDF posters have separate drills. |
| `settings-general` | Task | Revert only the mistaken folder or start note. Retain another draft and focus; no folder switch. |
| `settings-connection` | Task | Keep the permission control beside its description, including on a phone. Check keyboard focus without changing credentials. |
| `settings-files` | Task | Upload target and review first, specific blockers, independent opt-ins and retry. |
| `verify-originals` | Task | Inspect original availability independently of local files; exercise empty and failed verification. |
| `settings-templates` | Task | Revert a template or daily folder without cancelling other draft paths. |
| `settings-index` | Task | Distinguish pending or updated search index from original transfers on the sidebar and here. |
| `settings-ai` | Task | Distinguish the Skill install target from installation status. Reveal the path with Enter; no installation. |
| `settings-history` | Task | Show the specific path with no saved versions. Clear the filter and return focus to the input. |
| `settings-trash` | Task | Do not present a permanent action in empty Trash. Cancel both confirmation dialogs on a synthetic nonempty list. |
| `document` | Frame | Rich Markdown toolbar and surrounding panels. Content editing behavior retained. |
| `document-source` | Check | Switch the Markdown document to its existing source editor. |
| `document-text` | Check | Open plain text through the existing editor. |
| `document-image` | Task | Decode the original and show retry on failure. Missing and mismatched originals are tested separately. |
| `document-audio` | Frame | Responsive media heading and audio metadata. No sound or hardware assertion. |
| `document-pdf-shell` | Task | Use the browser viewer when supported or a visible fallback; the audit does not assert plugin pixels. |
| `document-no-preview` | Frame | Unsupported archive state and available file actions. |
| `document-html` | Frame | Local HTML setup and the responsive preview toolbar. |
| `document-html-preview` | Task | Compact, named controls for narrow HTML toolbars. The nested document keeps its own styling. |
| `document-html-fullscreen` | Task | Keep fullscreen reading controls in one row on this phone fixture. Exit with Escape; this is not OS display switching. |
| `database-table` | Task | Keyboard view navigation and narrow view picker. Preserve the horizontal data region. |
| `database-gallery` | Frame | Same view controls, card surfaces and preview images. Gallery data behavior retained. |
| `database-list` | Frame | Shared view navigation and existing record list. |
| `database-timeline` | Frame | Reach the timeline directly from the narrow picker; date scrolling remains local to this view. |
| `database-sparse` | Frame | Sparse record with unset properties; no schema or record change. |
| `database-board` | Frame | Shared view navigation and card focus; retain horizontal columns and ordering. |
| `loading-injected` | Fixture | Delay the session and show a loading panel, not an empty dashboard. |
| `offline-injected` | Fixture | Inject a session 503 and expose reconnect and separate diagnostics without a stale loading skeleton. |
| `home-reconnected` | Fixture | Resume the session by keyboard from the injected error and return to Home. |
| `welcome-no-folder-injected` | Fixture | Keep the demo and folder controls above the fold at both widths. No OS picker. |

The separate workspace interaction run saves 11 states each for English 1440/320, Chinese 390 and Japanese 390. It opens file lookup and the folder browser from Home, checks folder filtering without another tree fetch, and follows the estimate, Web, project hub, calendar and attachment actions. It also verifies import destination and close-button visibility. AI availability is simulated: a prompt populates a draft, and any AI write fails this test. No model, CLI login or external website is required. The database audit checks keyboard focus separately from selection and reaches the timeline through the narrow picker; view order contracts cover the separate drag and keyboard reordering controls.

## Reproduce the comparison

Run the same script against each checkout, from that checkout's root. For a baseline without this script, reference the script by its absolute path in the updated checkout; it imports application modules from the current working directory. Use the same Python environment and hardware, no competing builds, and save stdout as JSON Lines. The script creates its own temporary vault, SQLite catalogs and HTTPX transport.

```sh
"$LEAFLOOM_TEST_PYTHON" tests/benchmark_attachment_catalog.py --sizes 100 2000 20480 --repeat 5
"$LEAFLOOM_TEST_PYTHON" tests/benchmark_attachment_catalog.py --sizes 100 2000 20480 --repeat 9 --notes-only
"$LEAFLOOM_TEST_PYTHON" tests/benchmark_attachment_catalog.py --sizes 100 20480 --repeat 5 --with-references
```

Linux x86-64, Python 3.12.16, SQLite 3.55.0. Baseline → optimized → optimized → baseline for the member-only workload. Each cold/warm number is the median of two independent runs per revision; interactive medians pool five samples from each run. The optimized implementation here is the catalog/search change, **not a benchmark of the new background queue**. Numbers are milliseconds, baseline → optimized.

| Synthetic records | Cold metadata pull | Warm pull | First 100 items | Filter one filename | Resolve 20 IDs | Manifest opens, cold / warm |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 564.34 → 188.89 | 428.83 → 68.44 | 33.06 → 22.56 | 12.00 → 6.66 | 28.73 → 25.34 | 103 / 101 → 4 / 2 |
| 2,000 | 11,934.06 → 3,658.56 | 7,638.97 → 1,382.01 | 178.84 → 57.60 | 141.53 → 53.05 | 33.33 → 27.64 | 2,003 / 2,001 → 19 / 17 |
| 20,480 | 115,068.33 → 40,917.07 | 89,780.40 → 14,008.62 | 1,979.09 → 411.63 | 1,633.26 → 594.11 | 391.90 → 26.41 | 20,483 / 20,481 → 163 / 161 |

Cold pulls fetched each member once. Warm pulls performed no member GETs; they still listed and checked the catalog. The optional reference mode also writes one immutable identity record per member and checks representative old IDs. Do not compare a doubled record count to the member-only timings above. No large media bodies or WAN latency are part of this workload.

A separate, unpaired run with 20,480 members and 20,480 identity records fetched all 40,960 metadata bodies in 90.86 s on the cold pull, then zero in 21.51 s on refresh. Manifest opens were 165 and 163. This measures the additional identity workload, not a speedup relative to the table.

A separate 20,480-note search run (nine queries of each kind) measured title lookup 112.56 → 17.92 ms, English body 115.81 → 56.14 ms, Chinese body 103.06 → 13.44 ms and no match 70.80 → 53.36 ms. Ranking and excerpt behavior have separate regression tests. Full note indexing did **not** consistently improve: in the paired run, median scan was 7,950.73 → 8,520.55 ms. These local samples do not establish NAS throughput, startup speed or an across-the-board speedup.
