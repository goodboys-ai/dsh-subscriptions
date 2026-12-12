# Agent Note: Route native DSH search through Magpie

Status: archived — superseded by [2026-12-12 Magpie web opt-in](../../implemented/provider/2026-12-12-magpie-web-opt-in.md)

## Problem

DSH's native `web_search` tool selects a provider through `ctx.web`,
independently of the chat model's route. A session using a Magpie model
therefore does not use Magpie for search. Magpie already owns upstream search
selection and vendor credentials, while the subscriptions plugin only read its
quota endpoint.

## Decision

The plugin always registers a `magpie` implementation of DSH's
`WebSearchProvider`; there is no `magpie.web` enablement switch. A user selects
**Magpie** in DSH's web-search settings, and the plugin does not pin that
selection itself. Selecting Magpie attempts the configured gateway directly;
reachability failures are search errors rather than a separate availability
probe or cached online state.

The provider sends one JSON-RPC `tools/call` request to
`/mcp/magpie/web-search`, derived from the existing Magpie base URL by removing
the trailing `/v1` and preserving any reverse-proxy prefix. It reuses the quota
integration's gateway credential reference and loopback exception. Remote
searches require HTTPS and a key with web-search MCP access. Remote `ready()`
checks the key without probing the gateway. JSON and SSE MCP replies are
accepted. Redirects, oversized bodies, malformed envelopes, MCP errors, rate
limits, and missing endpoints have separate fixed diagnostics that do not copy
upstream error text. Credential resolution, request headers, and response-body
reads share the same cancellation and timeout boundary.

Magpie's current MCP reply carries numbered search results as text rather than a
structured source array. The provider preserves the full text and extracts
HTTP(S) citations from numbered plain and Markdown links. Unrecognized layouts
retain the answer with fewer source cards. DSH's seam still enforces its result
cap. The same MCP transport also registers `web_fetch`: the fetch adapter
preserves the reported final URL, Markdown body, and long-page truncation marker
without adding another backend.

## Alternatives considered

**Spawn `magpie tool web_search` for every query.** The CLI already reaches the
same running gateway, but process startup, output limits, cancellation, and
error classification would duplicate concerns that the HTTP MCP endpoint already
exposes. Direct MCP calls also let tests use the existing fetch fakes.

**Register Magpie as an ordinary MCP tool.** This requires no provider adapter,
but leaves DSH's native provider selection and citation UI on another backend.
The native provider keeps one model-facing `web_search` contract; an ordinary
MCP connection remains an option outside this plugin.

**Call Magpie's selected upstream directly.** That would reproduce Magpie's
account choice, credentials, fallback, and quota policy in DSH. The gateway
adapter deliberately leaves those decisions with Magpie.

**Keep an opt-in switch or availability probe.** A separate `magpie.web` switch
would make users enable a provider they already chose to install. An online
probe would add cached state and could wrongly block an explicitly selected
gateway. Always registering the provider and reporting connection errors at call
time is simpler and matches user intent.

**Wait for structured Magpie citations.** The present text response already
contains the answer and URLs. Conservative citation extraction ships that value
now without inventing fields; a future structured response can replace the
parser without changing DSH's provider interface.

## Consequences

Magpie can serve DSH's stock search tool without sharing upstream vendor
credentials with the plugin. Search cost, upstream identity, freshness, and
fallback behavior remain Magpie's responsibility. Remote gateway keys need MCP
permission in addition to quota access. The text-to-citation adapter is tied to
Magpie's current numbered layouts, although the raw answer survives layout
changes. Search availability validates configuration, not gateway reachability;
a stopped or unreachable gateway fails at search time. Profiles that leave
`searchProvider` unset while multiple providers are available must choose one
explicitly because DSH reports `WEB_PROVIDER_AMBIGUOUS`. SSE replies are read to
EOF; a server that keeps the stream open after its matching response reaches the
request timeout instead of completing incrementally.

Unit tests cover MCP request construction, JSON and SSE replies, credential and
proxy-prefix handling, cancellation and timeouts through response-body reads,
response normalization, native seam selection and caps, page-fetch Markdown and
pagination, transport failures, and automatic registration with its configured
endpoint and credential reference. A live local Magpie `0.1.5860` search through
the built provider returned content and a native citation. Live registration in
a restarted DSH profile remains a separate verification step.
