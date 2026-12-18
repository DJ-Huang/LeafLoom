# LeafLoom 0.1.14 — Markdown section folding and attachment checks

Changes since the last public release, v0.1.12. The v0.1.13 candidate was not published; v0.1.14 includes the corrected native desktop acceptance check.

- Collapse and expand sections at Markdown headings without modifying the note. The toggle appears on hover or keyboard focus; jumping to a hidden target expands its section.
- Opening long Markdown notes now does less work on the UI thread, binds source blocks without repeated scans, and resolves images as they approach the viewport.
- Settings → Attachment servers now offers read-only checks for attachment recovery and for why a particular attachment was not queued. Browsing the server index no longer replaces a pasted checksum manifest.

[GitHub Releases](https://github.com/DJ-Huang/LeafLoom/releases/latest)
