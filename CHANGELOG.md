# Changelog

[English](CHANGELOG.md) · [中文](docs/zh-CN/CHANGELOG.md) · [日本語](docs/ja/CHANGELOG.md)

## 0.1.13 - 2026-12-18

- Fold or expand a Markdown body section at its heading without changing the note or undo history. Jumps reveal hidden targets.
- Avoid repeated source-block scans when opening Markdown notes with thousands of blocks.
- Open long Markdown notes with less UI-thread work and resolve inline images when they approach the visible area.
- Add a read-only check for the auto-upload status of a vault-relative attachment path.
- Keep a pasted attachment recovery manifest when browsing or paging through the server index.
- Add a scoped attachment recovery report that separates server-dependent links, saved-manifest matches, index-only matches and uncleared items.

## 0.1.12 - 2026-12-15

- Open outside projects as standalone sessions instead of vault registrations. Preserve explicit in-place edits and keep stale external entries out of attachment scope reviews, uploads, release and trash.
- Revert one changed folder field without losing other drafts. Keep permission boxes by their labels, collapse the Skill install path, clear a history filter and show Empty Trash only when there are records.
- Keep the first-run folder actions visible on phones, separate loading from connection failures and compact the HTML toolbar.
- Separate file and knowledge search, keep the import destination visible, and add keyboard or narrow-screen controls for folders, calendars, databases and design projects. Clarify index status and AI drafts.
- Put **Set up auto-upload** and its destination at the top of Attachment servers. The first step only reviews; confirm new files even when the backlog is empty. Invalid folders, blocked projects and expired reviews now have specific recovery steps.
- Add a device-local, opt-in original upload queue for the managed folder and explicitly linked media in approved folders. Existing files require a preview and separate selection.
- Show verified files per batch, the active original and failed items separately from catalog sync. Recover a pending verification across restart without uploading the same bytes again.
- Optionally release idle local images, playable videos and PDFs after checking the original, mapping, local version, activity and a separate preview. Unsupported or unverified files stay local. Do not release a local original when a short link, embedded style, text note or database entry may also depend on that file.
- Distinguish list and metadata sync from original transfers and manual migration. Refine the Downloads layout, settings, workspace status messages and narrow-screen controls.
- Speed up quick search by scoring matches before building excerpts. Keep the same ranking, tie order and excerpts.
- Save a SHA-256 list from the migration preview and check originals directly on the selected server. Missing mappings, missing files, conflicting checksums and unavailable servers have distinct results.
- Revalidate interrupted migrations before releasing local originals. Keep changed vault files during cache cleanup and isolate queued uploads from subsequent edits.
- Apply server attachment catalog records in bounded batches and restore older link identities. Handle weak WebDAV ETags without sending an invalid strong precondition.

## 0.1.11 - 2026-12-03

- Embed MP4 files as playable videos when dropped into a note.
- Fix product metadata sync for large histories. LeafLoom checks one server folder at a time and reuses verified records after an interruption.
- Use one **Sync now** button for attachments and product metadata. Each shows its own result and last successful sync time. Directory controls are under **Advanced operations**.

## 0.1.10 - 2026-11-19

- Open existing Design Studio projects outside the vault as read-only, and explicitly enable editing to write to their folders. Remove an external project from the list without deleting its files. Copy external projects into the vault.

- Export projects as ZIP packages and import them as independent vault projects without overwriting existing folders. Import validates archive paths and contents, assigns a new project identity, and preserves project assets.

- Add a recovery workflow for verified desktop release artifacts and validate version-specific release note headings.

## 0.1.9 - 2026-11-12

- Fix Windows legacy Calendar migration failing while flushing its SQLite backup; keep the verified backup and calendar data.

- Fix attachment reference synchronization treating membership-catalog child records as references. Resuming migration preserves confirmed mapping and cleanup stages, avoids re-uploading already verified transfers, and stops rather than removing a locally changed replacement file.

- LeafLoom skill on Windows: add a PowerShell entry point that selects Python 3.11+, skips Microsoft Store aliases and passes UTF-8 JSON through stdin, preserving Unicode, quotes, paths and nested arguments without manual escaping; also accept UTF-8 BOM input from Windows PowerShell 5.1.

- Attachment sources now load independently, preserving filters and pagination when the server catalog is unavailable. All attachments merge under the selected sort order. Previews use valid local file and range caches immediately while checking server versions in the background; active reads retain consistent content. Error messages are shorter and provide retry actions. Download status reads no longer race with updates on Windows.

- Show note image right-click actions in one vertical menu (copy, comment, and the other selection actions) instead of two overlapping bars.

- Copy images from notes to the system clipboard: right-click **Copy image**, or select an image and press `Ctrl/⌘+C` (also available when opening an image file). Reuses the desktop PNG clipboard path so pastes work in other apps and notes.

- Fix attachment hub “all files” listing crashing with `Internal Server Error` / invalid JSON after the directory-group speed-up (enrichment table was skipped when no group was selected).

- Speed up note paste and open with a remote attachment default: stage uploads without holding the attachment lock during copy/hash, prefer a same-volume hard link (or a single-pass hash+copy), and keep note-sized pasted images as local vault cache after promote so embeds do not rematerialize from the NAS. Larger and non-image staging still drops to thumbnails.

- Lengthen automatic attachment-server directory checks: the upload tree and related discovery cadence move from about 30 minutes to about **2 hours** (stable archives still back off up to one week; **Sync now** / **Check all directories** stay immediate).

- Speed up restart listing for directory-rule groups such as **Unity Asset**: filter membership from the local manifest in SQL and skip reloading the whole asset library for the grid (covers/tags still load in the detail pane).

- Attachment servers can use an app-written **membership catalog** on the NAS (`LeafLoomCatalog/.../attachments/v1/members/`): import existing server files once, then stop automatic full-tree discovery. Central paste/upload and migration promote to the server; **note-sized images stay as vault cache** for embeds, while larger/non-image staging **drops** so the grid keeps lightweight thumbnails/previews. Catalog import still does not download originals; use **Cache locally** or open for other full files. Slow networks and disconnects keep retrying until work finishes (auth failures still pause). Sync status shows membership mode and **Import existing files into catalog**.

- Speed up attachment browsing with NAS servers: stop mid-scan list refresh storms, keep **Local** listings off the remote scan lock, reuse a short-lived presence digest, prefer ranged thumbnail fetches before full materialize, and add **Cache locally** plus connection round-trip latency hints (prefer Tailscale direct / LAN WebDAV; listing does not use ZSpace Sync).

- Keep HTML project and Design Studio assets inside the project folder; they no longer participate in attachment-server migration. For older registered projects still under `_attachments`, use the one-off script `scripts/localize_html_attachments.py` (dry-run by default; `--apply` writes). Attachment servers remain optional: without one, prepare the local catalog on **Attachments** to browse and upload into local `_attachments`.

- Restore attachment-server migration under **Settings → Attachment servers**: optional path batches, resume the same job after interruption, and remove migrated local originals after upload/verification, retaining lightweight previews; use **Cache locally** or open a file when full local content is needed (clearing downloaded cache does not delete NAS originals). Prefer LAN URLs at home; on slow remote links use the Tailscale `100.x` address with small batches and resume instead of a single full-library run. While transferring, the job card shows completed/total counts, byte progress, transfer speed, phase (hash/probe/upload/verify) and the current file; slow-link PUT/readback timeouts are extended so DERP transfers are less likely to stall at 0 B/s during probing. Server readback verification reports its own download progress/speed (it re-downloads the file to hash).

- LeafLoom skill: treat「全天／半天」as `daily_hours` when recording; hours reports must not say “no data” if activities exist but only lack numeric hours.

- LeafLoom skill: when recording work, dual-write the structured activity and the human-readable period log under `工作目录/` (configured via `work_hub.human_work_log`).

- LeafLoom skill: weekly reports default to a manager audience—summarize outcomes, risks, and support needs; ban diary-style date logs and screenshots in the report body. Ship a default weekly-report template asset and prefer the hub template when present.

- LeafLoom skill: ask for actual hours before saving a work record when none were given; write weekly reports as Markdown only and do not create Word copies.

- Installing the LeafLoom skill retires superseded `wiki-search` and `work-hub` skill folders beside it, keeping their contents as local backups.

- Fix top path-bar copy failing when the browser clipboard API is unavailable; reuse the shared clipboard helper and keep the menu open until the write finishes.

- Add Calendar notebook with month/day/agenda views, shared daily notes, database-task completion, recurring items, recoverable deletion, per-vault reminders and desktop tray notifications.
- Add calendar sync through immutable `Calendar/LeafLoom` files: merge independent edits, choose conflicting versions, preserve deletion history, and migrate existing calendars with a verified backup. Reminder preferences and delivery history stay on each device; keep `.vault-rag` excluded from Resilio.

- Unify local knowledge search, task management, work capture and Design Studio guidance in the installable `leafloom` skill. Its helper calls the running app directly with local AI permissions and version checks.

- Support standard public website hyperlinks on text and SVG icons in Design Studio preview, comparison and presentation. Relay trusted clicks to the desktop browser opener without enabling sandbox popups; keep edit and exported HTML behavior.

- Fix stale Miaoda publication refreshes after the initial release advances to uploads or a terminal state; retry temporary status-read failures and allow interrupted uploads to resume after a complete exact-name check confirms the file is absent.
- Use Miaoda's canonical published content route, wait for course readiness and offer loading recovery; document how to sync a stale editor preview without losing cloud changes.

- Accept valid external Design Studio source edits as one undoable history step without rewriting the file. Keep stale-save protection, ignore formatting-only changes, and show a failed-load status with retry instead of indefinite loading.

## 0.1.8 — 2026-11-05

- Fix Design Studio image copying on Electron 44 by using the asynchronous PNG ClipboardItem API; verify the actual preload/IPC/system clipboard path with transparent image readback.

- Add an Image source card and native source-image copying in Design Studio. Single-image Copy shortcuts preserve original dimensions/transparency, respect bindings and variants, and paste as PNG into apps and notes without changing the project.

- Add a borderless left-hand outline for Markdown notes: collapse/expand in place, fold individual heading subtrees by clicking the title or arrow, follow the current section in blue, jump near the top in page/source modes, update headings while editing and use an overlay in narrow panes.

- Group the Design Studio page list into collapsible folders with page counts. Add or move multiple pages, rename/merge folders and ungroup pages using existing page groups and undo history.

- Design Studio’s left layers panel and right properties panel can now be collapsed and restored independently in Edit and Compare modes, preserving panel state.

- Add Design Studio **Compare** mode: edit on the left and run an independent interactive preview on the right, refreshed after saved changes.

- Reduce repeated attachment-server scans with per-directory adaptive intervals (30 minutes to one week), prompt upload-tree checks and targeted upload invalidation. Back off idle metadata/group pulls to six hours and failed retries to one hour, retain schedules across restart, and recover when a cached directory was deleted externally. Manual full checks remain immediate.

- Add Cmd+C / Ctrl+C copying of compact element locations for single and multiple selections in Design Studio, including native Edit → Copy commands. Preserve normal text/input/source copying and preview behavior.

- Support copying locations for multiple selected elements with shared file/page information and a compact `node_ids` array. Canvas/layer context menus preserve an existing selection, and the inspector supports copying it directly.

- Shorten copied element locations to the absolute source file path and stable page/component and element IDs; include variant and pending-save information only when applicable.

- Fix element-location copying blocked by desktop web clipboard permissions. Use a trusted main-frame system clipboard bridge, retain focus during copying, and provide a selection-based fallback for older desktop sessions and restricted browsers.

## 0.1.7 — 2026-11-02

- Add **Copy element location** to canvas/layer context menus and the single-element inspector, including canonical source paths, stable IDs, hierarchy, revision and HTML/resource references for pasting into external AI chats.
- Allow multiple office platforms in work-hub settings and chat, with immediate checkbox saves, exclusive automatic/local-only modes and backward-compatible reading of single selections. Preserve multi-selections against old scalar clients.

- Add work-hub office preferences in Settings and chat, backed by the same version-checked configuration note. Support automatic/local-only defaults, preserve custom hub folders, and clearly distinguish unimplemented platform preferences from connected integrations.

- Decouple work-hub work records, local tasks and reports from office platforms; load optional Feishu/GitLab adapters on demand, use generic source/task fields with legacy Feishu compatibility, and add a backward-compatible v2 task comparison protocol.

- Mirror selected Feishu pages and child pages into a local work directory through work-hub, with verified attachment-server storage for images/videos, streaming large uploads, resumable checkpoints and protection for local edits.

- Add the installable `work-hub` Skill with a file-backed multi-project workspace, Feishu source archiving, task conflict comparison and report workflows; Settings installs and updates its complete bundle in the user's `.agents/skills` directory.
- Let work-hub use a workspace weekly report template for weekly and biweekly reports when available.

- Add a menu to each folder and filename in the top path bar to copy its vault-relative or absolute path, with keyboard access and clipboard feedback.

- Fetch up to three official Unity pages or covers concurrently while committing matches serially; stop starting new requests on rate limits or access challenges and preserve unfinished work for recovery.

- Speed up Unity catalog collection by projecting local changes per item and reading only the requested item; interrupted collections can resume with a different delay without losing their checkpoint.

- Avoid repeatedly listing entire WebDAV cover directories when verifying metadata upload folders; uploaded objects still require exact readback before synchronization is acknowledged.

- Retry transient Unity Asset Store connection failures with a short backoff, and recognize the official empty-search page as a valid no-match result.

- Extend the Unity Asset Store collection script with group-scoped previews, batch limits, pacing and refreshes of linked products missing covers, tags or descriptions. Preserve known facts and personal metadata, propose title-only matches for review, report partial results truthfully and display collected excerpts in attachment cards.


- Add a reproducible DUFS symlink-isolation patch, a disposable multi-account verification harness and three-language single-container setup/migration guides; preserve existing passwords, attachment identities and read-only originals.

## 0.1.6 — 2026-10-30

- Add Markdown note databases with table, list, board, gallery and timeline views, per-view filters/layouts and stable editable embeds.
- Add basic task boards, cross-column moves, manual ordering, recoverable group removal and undo; fix repeated dragging and delayed record feedback.
- Add compact record details and direct record/property menus, view ordering and select/multi-select option editing while preserving original note content.
- Expose complete version-checked database workflows through MCP, including body reads, fields, views, groups and board moves.
- Unify sidebar, home, editor, attachment, graph, Design Studio and dialog styling, including narrow screens; add selected-page HTML exports and Miaoda publishing.
- Add attachment extension allowlists, scoped scans, persistent pause/resume and approximately 30-minute background checks; preserve originals, references and pending metadata.

## 0.1.5 — 2026-10-29

- Connect multiple generic WebDAV/SMB2/3 attachment servers from simplified address/account/password cards; preserve existing roots, identities and metadata bindings when changing the new-upload destination.
- Discover directories automatically after connection recovery; persist per-directory checkpoints across disconnection/restart, reuse ten-minute caches, revalidate expired descendants and bound readers to two per server. Missing files require a complete scan and not-found confirmation.
- Put files first with scoped manual/rule groups, compact controls, collapsible information, on-demand overview and existing-cover previews. Fix stalled initial reads, stale group contents and lingering recovered-connection errors while preserving background browsing and drafts.
- Add a dedicated Downloads page, verified original-file preparation and configurable staging. Move file creation/import to directory actions; hide migration/organization entry points while retaining records, recovery materials and ordinary file operations.
- Add opt-in group-scoped AI asset metadata search, real previews, optional local semantic ranking and verified delivery to a stable local directory; keep note retrieval scope separate.
- Enrich existing Unity packages with verified official product identities, multiple versions, personal curation and real covers. Support resumable batch collection, partial Chinese metadata and bounded metadata transfers without automatic Unity import or purchase verification.
- Synchronize groups, references and metadata through verified immutable server records with explicit conflicts; keep live SQLite catalogs, pending queues and caches device-private and preserve legacy recovery snapshots.
- Restore desktop credentials asynchronously; back off transient NAS failures, pause rejected credentials and support numeric private VPN HTTP addresses without weakening public HTTPS requirements.
- Extend HTTP/MCP attachment tools with shared source filtering, revision-checked group/metadata operations and SHA-256-verified single-request Base64 uploads up to 2 MiB. Preserve existing tool names, chunk transfers, old IDs and references.
- Add full-screen Design Studio preview and desktop presenter mode with independent audience output, live controller, private notes, step navigation and connection-loss handling.
- Add targeted/paginated Design MCP reads, compact mutation receipts and server-side asset imports; fix note-save response deadlocks by queueing background metadata after committed saves.
- Repair localized help structure and update the release/upgrade documentation in English, Chinese and Japanese.

## 0.1.4 — 2026-10-19

- Fix Design Studio rejecting projects synced between computers with different vault root paths, including Windows-to-Mac transfers. Preserve document IDs and history ownership on reads, retain duplicate-directory/content-conflict guards, and support synced project moves, restore and trash cleanup.


- Add **Clear highlight** to the floating toolbar and text context menu. Clear only selected highlight ranges, preserve outside colors and comment threads, and undo/redo a multi-highlight clear as one action.

- Support undo/redo for highlights, comments, replies, edits, resolve/reopen, relinking and deletion in the shared rich/source document history. Add toolbar controls and guard replay against concurrent annotation changes.

- Add local-first Markdown text highlights and threaded inline/page comments with reply, edit, resolve/reopen, source decorations, quoted-text reattachment and a right comment panel. Store durable annotations separately from Markdown in per-vault SQLite and preserve comment identity across LeafLoom note moves/trash/restore, including MCP operations. Add explicit permission-gated MCP annotation tools.
- Add a three-language public help center with 39 task guides and four guide/release references per language, full-text search, grouped navigation, article contents, previous/next links, image zoom and copyable examples. Link the website and app sidebar to localized help and publish documentation changes through Pages.

- Add **Restart LeafLoom** to the application and tray menus, preserving draft checks and orderly backend shutdown. Dev keeps Vite running, refreshes locked Python dependencies and reopens the current source; canceling the unsaved-content prompt cancels restart.

- Replace the attachment dialog with a dedicated gallery/list workspace, global filename/path search, filters, sorting and inline media previews. Add one-click setup, clear background progress, safe duplicate-preserving uploads, reference-aware rename/move/recycle with recovery, and asynchronous ZIP downloads; keep project resources read-only and support narrow screens.

- Keep HTML/source projects and their shared resources in place during attachment migration; retain literal dependency directories and configuration references, stop treating engineering binaries as text, and allow independent attachments to migrate with drift checks and rollback.

- Distinguish blocked attachment migration previews from index initialization, localize common blocker reasons, and show displayed/total counts for blockers and exclusions.

- Show the LeafLoom logo and application name in the macOS Dock when launching Dev, using a cached branded runtime.

- Unify attachment index initialization/upgrade and directory migration into one workflow: automatic index preparation, preview, then one confirmation for copy, reference rewrite, recoverable original retirement and final index rebuild. Keep index-only maintenance under collapsed advanced options. Opening the manager remains read-only; HTML projects remain excluded from migration.

- Add explicit, asynchronous attachment migration previews with persisted progress, safety blockers, cancellation, journal-based recovery and confirmed rollback. Preserve original assets and note backups; completed migrations select the central folder for future uploads.

- Add a metadata-only SQLite attachment index and sidebar attachment manager with paginated name/path search, original-file downloads, refresh, cancellation and retry. Keep original files, HTML projects and existing URLs unchanged.

- Avoid duplicate Pages deployments when a GitHub Release is published, and refuse stale latest-version builds until the public Release API catches up.

## 0.1.3 — 2026-10-18

- Refine the Design Studio workbench hierarchy, group page actions, and introduce a focused publishing workspace with persistent actions and expandable results. Add the editable ATELIER lighting campaign with three artboards and complete English/Chinese/Japanese variants.

- Add stable text/image data bindings, reviewable language/general variants, per-variant layout overrides, text/resource preflight and bounded fitting, plus selected-page/variant PNG ZIP and multi-page PDF publishing with progress and retry. Preserve interactive HTML export and undo/conflict protection.

- Add an explicit Edit / Preview switch with a distraction-free interactive canvas, page picker and replay. Wait for the latest edits to save before preview, retain failed saves, and restore the original editing page, selection and camera on return.

- Add the playable Motion Playground built-in template with editable native animation and JavaScript examples, a touch layout and in-project guide. Respect live reduced-motion settings, support focus/touch hover feedback, and avoid accumulating animations on repeated interaction.

- Polish everyday Design Studio editing with marquee selection, snapping guides, keyboard nudging, rendered-coordinate alignment/distribution, selection scaling and auto-layout reordering. Add visual sizing, typography, effects, image crop, linked reusable styles and component overrides/reset; show import fidelity and pending-save recovery explicitly. Extend isolated acceptance with content-sized cards, FORMA rebranding and edited HTML ZIP replay.

- Fix directory browsing accidentally submitting Design Studio creation. Require explicit creation, show parent and target paths, validate folder names and guard repeated clicks for blank and FORMA projects.

- Add the built-in FORMA editorial studio template to new design projects with a preview, four editable artboards and 328 layers. Each creation gets independent document history, bundled artwork and overwrite protection.

- Improve Design Studio navigation with persistent pan/zoom, Select and Hand tools, fit-to-page/selection, collapsible layers, selection breadcrumbs and grouped inspector sections. Show canvas connection failures with retry. Preserve more HTML document context, mixed text and responsive resources during conversion; keep original source and isolated preview boundaries.

- Add permanent deletion and emptying to the design project recycle bin with confirmation, revision checks and resumable cleanup. Remove affected project recovery records while preserving unrelated history and shared libraries.

- Show a restart diagnostic when a newer project homepage meets an older backend. Disable management actions until workspace state loads, expose retry, and prevent delete from silently doing nothing.
- Add the existing English demo video to all three website homepages with native playback controls, localized screenshot posters and a direct video link.

- Add an optional browser developer launcher with an explicitly isolated state directory and Vite frontend. Opt-in `--loopback-ui` uses literal `localhost` for managed-browser compatibility while preserving authentication and separate HTML-project origins; project previews may still be affected. Normal desktop launches and supported installer platforms are unchanged.

- Build Windows x64 and Mac arm64 installers on GitHub when a matching version tag is pushed; prepare a manually published Release draft with verified SHA-256 checksums. Keep manual artifact-only builds and protect published releases from replacement. Certificate-free Mac builds use ad-hoc signing without notarization.

- Rename the settings sidebar entry and page title from AI integration to Skill.

- Add English, Chinese and Japanese About pages with the creator’s GitHub and X profiles, linked from website navigation and footers.

- Keep the latest available stable Windows and Mac website downloads independently, with matching versions, release notes and checksums. Allow `v*` tags in the Pages environment so Release events can deploy automatically.

- Expand Design Studio into a visual HTML game-screen workbench: project home and recycle bin, asset metadata/replacement, reusable components and embedded pages, versioned personal shared libraries, and standalone ZIP export. Keep legacy 1.1.0 projects and convert authored DOM/CSS into a separate copy, adapting recognized navigation, switches and context-dependent page states; original scripts remain in the copied source and other runtime behavior needs new scripts.

- Share durable transaction undo/redo across pages, source edits, assets and directly applied AI batches, including after restart. Add version checks, idempotent retries, pending-save recovery and external-change protection. Offer animation presets and per-element/page `mount(ctx)` scripts with editable parameters, isolated preview, tracked cleanup and console/error attribution. Canvas gestures update selected nodes per frame and commit once; real-project and pressure-test budgets remain explicit acceptance targets.

- Expand the combined HTTP MCP surface to 42 tools: 23 note tools, 14 Design Studio tools and five optional Feishu tools, retaining independent note and Feishu permissions. Refresh client tools after updating; managed designs use document, operation, history, asset, shared-library and export interfaces.

## 0.1.2 — 2026-10-16

- Replace the four Feishu document/Base adapters with installed lark-cli discovery, generic read/write execution and credential-scoped attachment transfer. Support XML block edits, preserve document revision prechecks, and add separate local/Tunnel high-risk permission with explicit per-operation confirmation. Refresh client tools after upgrading.

- Unify Dev and installed Tunnel startup: reuse the installed runtime when available, enforce one owner per shared state directory, and always release the owned process job on quit. Distinguish LeafLoom MCP authorization errors from invalid Feishu table references.

- Fix inconsistent MCP permissions across ChatGPT conversations: authenticate the owned Tunnel runtime independently of connector Authorization headers, preserving resource grants and immediate revocation.

- Add optional Feishu/Lark settings backed by an externally installed and authorized lark-cli, with account verification and a unified CLI MCP bridge. Separate local/Tunnel Feishu permissions from note access; preserve CLI credential ownership and require read-time revisions for document edits.
- Preserve CLI pagination and reject document revision mismatches before writing. The upstream revision parameter is not an atomic cross-client edit guard.

- Add Settings → General → App updates with current/latest versions, verified installer downloads, a progress bar and installer launch after a normal quit. macOS opens the DMG; source Dev checks versions only.

- Unify Dev and the installed app on the same user data directory, settings, models, AI/MCP credentials, desktop profile and backend port; retain separate development dependencies and safely reuse old Dev models when the shared model directory is absent.

- Display the actual model storage path and add Open folder in model settings and setup, including before the first download.

- Show persistent model preparation stages, download volume/speed, elapsed time, waiting hints and retry details in search settings and setup. Avoid duplicate preparation requests, premature ten-minute download timeouts and duplicate weight hashing.

- Add a responsive English, Chinese and Japanese product website on GitHub Pages, with real screenshots, direct latest-stable Windows/Mac downloads, release notes and checksum links. Website content and download links refresh on relevant main-branch changes and Release events.

- Strengthen ignore rules for private configuration, credentials and local state; anonymize personal paths and private commit emails in repository history while preserving public author names.

- Remove the old repository launchers; manage installed apps directly and use Dev for source development.

- Add `Dev.cmd` (Windows) and `Dev.command` / `Dev.sh` (Mac) for source desktop development with automatic frontend updates, a dedicated Python environment and the shared application settings.

- Expand HTTP MCP to 23 tools for full-folder note discovery, Markdown/TXT/HTML editing, properties, folders, link-aware moves, recoverable deletion, history, templates, daily notes and index synchronization.
- Add separate local/ChatGPT MCP credentials and write switches, defaulting to read-only; preserve legacy retrieval scope and the internal assistant's proposal workflow.
- Check workspace/file/operation versions, preserve BOM and line endings, and retain external edits during failed move rollback.

## 0.1.1 — 2026-10-15

- Add built-in Secure MCP Tunnel settings, encrypted saved credentials and connection lifecycle handling.
- Improve note editing and add multilingual starter examples.
- Publish the macOS Apple Silicon installer; unsigned and not notarized, matching 0.1.0.
- Run local HTML projects with a chosen resource root, SPA routes, isolated persistent origins, navigation and downloads; open existing HTTP/HTTPS websites or development servers.
- Migrate browser drafts and view state from legacy loopback addresses, preserving conflicting values with recovery backups; add scoped Safari compatibility setup for macOS 14/15.
- Edit Markdown directly on the formatted page with slash commands, block dragging, tables, links, equations, diagrams and pasted or dropped attachments.
- Share undo history between formatted and source editing, retain unchanged source and properties, and preserve drafts on save conflicts.

## 0.1.0

- Introduce LeafLoom, a shared book-and-connections logo, website icon and desktop assets.
- Add Chinese, English and Japanese user interfaces, shared desktop catalogs and saved language preferences.
- Add a fictional demo folder, explicit search-scope setup and a resumable beginner checklist.
- Keep existing configurations and technical identifiers compatible. Language changes do not rebuild the index.
- Extend keyword tokenization to Japanese kana.
- Add multilingual user guides, community files, public screenshots and an English promotional video.

The macOS menu must be rebuilt from the updated source; see the dedicated build workflow. Platform validation is recorded separately from release notes.
