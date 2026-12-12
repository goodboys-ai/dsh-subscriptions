# Agent Note: Markdown prose unwrapping

Status: implemented

## Problem

The Markdown-specific Prettier override used `proseWrap: always`, which reflowed paragraphs to 80 columns. The maintainer wants existing paragraphs unwrapped onto single lines instead.

## Decision

Markdown uses the root `proseWrap: never` setting; the Markdown override that forced `always` is removed. Prettier still normalizes other Markdown syntax. JavaScript and TypeScript retain their 80-column print width. Archived notes and the upstream README snapshots remain excluded from formatting.

The former markdownlint 80-column check is disabled because it conflicts with single-line paragraphs. Table rows remain capped at 120 characters.

CI runs `node scripts/check-markdown-prose.mjs` after `pnpm format:check`. It resolves the effective configuration and requires a wrapped fixture to become one line, so changing the policy back to `preserve` cannot pass silently.

## Alternatives considered

**Keep `proseWrap: always` or `preserve`.** Uniform or preserved wrapping is useful for some repositories, but the maintainer explicitly wants existing paragraphs unwrapped.

**Ignore every Markdown file.** That would avoid reflow but also give up Prettier's other Markdown normalization and leave existing wrapping in place.

**Keep the 80-column markdownlint check.** That check rejects the single-line paragraphs this decision requires. The independent 120-character table limit stays.

## Consequences

Prettier joins each prose paragraph onto one line and does not wrap it at 80 columns. Long paragraphs are therefore expected in repository Markdown. All non-ignored repository Markdown was reformatted after this change.
