# LeafLoom 0.1.11 — Attachment sync and video embeds

Release date: 2026-12-03 · Changes since v0.1.10

[English](../en/RELEASE_NOTES_0.1.11.md) · [中文](../zh-CN/RELEASE_NOTES_0.1.11.md) · [日本語](../ja/RELEASE_NOTES_0.1.11.md)

- **Sync larger product histories.** LeafLoom reads server folders in batches, so histories with more than 20,000 records can sync. After a connection drops, the next attempt reuses previously verified records.
- **See both sync results in one place.** Use **Sync now** to refresh the attachment list and product metadata. Each shows its own result and last successful sync time. Directory controls are under **Advanced operations**.
- **Play dropped MP4 files in a note.** Drop a video into the formatted editor to add an embedded player. A drop inside a table, list or quotation places the player after that block.
- **Updated help.** The guides cover backing up originals on the attachment server, reviewing translations before batch publishing and choosing the installer for your platform.

Back up your vault, metadata and any server-hosted originals before upgrading. Quit LeafLoom, install the package for your platform and reopen the same vault. Windows x64 is unsigned. The macOS 14+ Apple Silicon package is ad-hoc signed and has no Apple notarization. Verify the installer against `SHA256SUMS.txt`.

[User guide](GUIDE.md) · [Full changelog](../../CHANGELOG.md)
