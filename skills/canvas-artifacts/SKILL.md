---
name: canvas-artifacts
description: Create, version and review Canvas documents, code Canvases and single-file HTML Sites with inspect-first editing and byte-exact inline suggestions.
---

# Canvas artifacts

Use this skill whenever a conversation produces a durable, versioned artifact: a document, a code Canvas, or a single-file local Site.

## Workflow

1. `canvas_inspect` before every edit. It returns `canvas_id`, `version_id`, and the full `content`. Never edit against a version you have not read in this conversation.
2. `canvas_create` for a new artifact. `kind` is `document`, `code` or `site`; Sites always use `language: html` and must be complete single-file HTML.
3. `canvas_edit` appends a new immutable version. Pass the `base_version_id` you just inspected. Choose exactly one of:
   - `content`: full replacement text, when the change touches most of the document.
   - `operations`: `replace_range` (`start`, `end`, `text`) or `replace_all` (`text`). Ranges are UTF-16 offsets into the base version, must stay inside it, and must not overlap.
4. `canvas_suggest` records a reviewable suggestion against an exact selection. `selected_text` must equal `content.slice(start, end)` of the base version byte for byte; a mismatch is rejected so a stale selection never lands in the document.

## Rules

- A version conflict (`VERSION_CONFLICT`) means the artifact moved on: inspect again, do not retry the same `base_version_id`.
- Suggestions never change content. Apply the accepted suggestion later through `canvas_edit`.
- Keep `change_summary` short and factual; it is the version history shown to the user.
- Sites are single files: inline CSS and scripts, no build step, no external asset directories.
- Do not invent `canvas_id` values; ids only come from `canvas_create` or a prior `canvas_inspect`.
