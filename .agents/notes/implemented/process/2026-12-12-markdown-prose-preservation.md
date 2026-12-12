# Agent Note: Markdown prose preservation

Status: implemented

## Problem

The Markdown-specific Prettier override used `proseWrap: always`, which
reflowed paragraphs to 80 columns. The maintainer wants formatting to preserve
existing line breaks instead of rewriting them and creating wrap-only diffs.

## Decision

Markdown uses the root `proseWrap: preserve` setting; the Markdown override that
forced `always` is removed. Prettier still normalizes other Markdown syntax.
JavaScript and TypeScript retain their 80-column print width. Archived notes and
the upstream README snapshots remain excluded from formatting.

The separate markdownlint 80-column check still covers Agent Notes and the
changelog, and table rows remain capped at 120 characters. Disabling automatic
wrapping does not disable those checks.

## Alternatives considered

**Keep `proseWrap: always`.** Uniform wrapping is useful for some repositories,
but the maintainer does not want Prettier to choose prose line breaks here.

**Ignore every Markdown file.** That would preserve line breaks but also give
up Prettier's other Markdown normalization. Preserving prose is the narrower
change.

**Remove every line-length check.** The request concerns automatic formatter
reflow, not the independent note, changelog, and table limits, so those checks
stay.

## Consequences

Prettier no longer joins or wraps existing prose. Authors control line breaks,
so wrapping may vary between files and paragraphs. Agent Notes and the changelog
must still satisfy markdownlint even though Prettier will not wrap their prose
automatically. All non-ignored repository Markdown was formatted after this
change.
