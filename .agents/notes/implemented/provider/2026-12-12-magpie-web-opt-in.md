# Agent Note: Keep Magpie's web providers opt-in

Status: implemented

## Problem

DSH's web seam selects a search and fetch provider at execution time. When a
profile pins no `searchProvider`, the host uses a route-preferred provider when
one is usable, then exactly one usable provider, and otherwise fails with
`WEB_PROVIDER_AMBIGUOUS`. `dsh-base` pins `searchProvider` on `0.1.7-rc.2`,
`0.2.0-rc.2`, and `0.2.1-rc.5`, but `0.2.2-rc.5` pins only `fetchProvider`, so
on the newest supported host nothing short-circuits selection. This plugin
already registers a `codex` search provider that is available by default for a
logged-in account, so a second always-available provider turns a working
single-provider profile into a permanent ambiguity error while `web_search`
stays declared to the model. The superseded
[Magpie native web search](../../archived/provider/2026-12-09-magpie-native-web-search.md)
note chose always-on registration without that host fact.

## Decision

Magpie's search and fetch providers stay registered but report unavailable
unless the profile sets `magpie.web: true`. `available()` and `ready()` both
read that flag on every call, so a profile that never enabled Magpie leaves the
host's selection exactly as it was. Enabling it keeps the earlier behaviour: the
gateway is attempted directly, reachability failures surface as search errors,
and a profile with several usable providers still has to choose one explicitly.
Quota reads are unaffected by the switch.

## Alternatives considered

**Always register and report available.** That is what the superseded note
chose. It breaks native `web_search` on `0.2.2-rc.5` for logged-in Codex
accounts without DeepSeek web credentials, and the host's own settings page
offers no in-product path to configure a plugin provider.

**Probe the gateway and derive availability from reachability.** An online probe
adds cached state and can block a provider the user explicitly selected; the
opt-in flag states intent without a network dependency.

**Pin the host's provider selection from the plugin.** The plugin must not
decide which provider serves every other route; pinning would take `web_search`
away from providers the user already relies on.

## Consequences

Existing profiles upgrade with no change to search or fetch behaviour, and
Magpie's web providers cost nothing until a profile opts in. Users who enable
`magpie.web` on a host that pins no `searchProvider` still have to choose a
provider explicitly when several are usable. The switch is profile-level
configuration with no Settings UI, so enabling it is a config edit.
