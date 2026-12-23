# Changelog

## 1.0.0 — 2026-12-23

Initial public release.

- Dynamic `SKILL.md` placeholders for tools, paths, environment variables,
  text bindings, probes, and session/machine built-ins.
- `|fallback` values, `\{{` escaping, nested `{{#if:...}}` conditionals, and
  configurable unresolved-placeholder handling.
- Per-Agent skill provider (plus global fallback) so rendered skills win over
  the filesystem provider inside Agent presets.
- Settings page (`Settings → Dynamic skills` and the plugin's Plugins page):
  syntax cheat sheet, bindings editor, automatic machine scan, candidate
  quick-add, inline skill preview with token diagnostics, and Refresh skills.
- Revision-fenced saving, validation feedback, read-only handling, and live
  updates through file watchers and config invalidation.
- Authenticated `POST /dynamic-skills/api/rpc` for scan, preview, and refresh.
- English and Chinese UI/documentation, original icon, demo skill, and test
  suites covering template, discovery, resolver, scanner, RPC, and Client.
