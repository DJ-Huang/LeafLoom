# LeafLoom 0.1.12 — Verified attachment originals and a clearer workspace

Changes since v0.1.11.

[English](https://github.com/DJ-Huang/LeafLoom/blob/v0.1.12/docs/en/RELEASE_NOTES_0.1.12.md) · [中文](https://github.com/DJ-Huang/LeafLoom/blob/v0.1.12/docs/zh-CN/RELEASE_NOTES_0.1.12.md) · [日本語](https://github.com/DJ-Huang/LeafLoom/blob/v0.1.12/docs/ja/RELEASE_NOTES_0.1.12.md)

## Attachment originals

- **Review before enabling.** Open **Settings → Attachment servers → Set up auto-upload** to check the destination and eligible files. The first click only previews. New attachments are the default; including existing files is a separate choice. The settings are per device and per vault.
- **See what reached the server.** Attachment management shows original upload and verification separately from list and metadata sync. Counts include only files whose bytes were read back and whose links were saved. After a restart, the app can retry interrupted verification without resending a complete upload.
- **Optionally reclaim space.** Eligible images, playable videos and PDFs can keep a separate local preview after the server original is verified. The original note link still resolves. If the original, range reads, preview, other references or local version cannot be verified, LeafLoom keeps the local file.
- **Check restorations without trusting a cached thumbnail.** Export a SHA-256 list before migration, then verify the server originals against it. Missing originals, bad mappings and mismatched bytes have distinct results.

## Workspaces and projects

- Downloads brings delivery history, saved files and in-progress transfers into the same layout. The first-run screen, search, folders, calendar, database views and settings have clearer actions on small screens and with the keyboard.
- Opening a project outside the vault no longer registers it in the vault. Explicitly enable editing to save to the original directory for the current app session. Previous external entries are preserved but ignored for uploads, dependency checks and vault trash.
- Attachment catalogs with many records use smaller batches. Quick search builds excerpts after ranking. The [benchmark and QA guide](https://github.com/DJ-Huang/LeafLoom/blob/v0.1.12/docs/ATTACHMENT_RECOVERY_QA.md) describes the synthetic workloads and what they do not measure.

## Upgrade safely

Back up the vault, pending files, and server originals **and metadata** before installing. Quit LeafLoom, install the package for your platform, then reopen the same vault. Auto-upload, inclusion of existing files and timed local release are off by default. Keep timed release off for files another tool needs at its original disk path. Verify the installer against `SHA256SUMS.txt`. Windows x64 is unsigned; the macOS 14+ Apple Silicon app is ad-hoc signed, without Apple notarization.

[User guide and supported file types](https://github.com/DJ-Huang/LeafLoom/blob/v0.1.12/docs/en/GUIDE.md#attachment-manager) · [Full changelog](https://github.com/DJ-Huang/LeafLoom/blob/v0.1.12/CHANGELOG.md)
