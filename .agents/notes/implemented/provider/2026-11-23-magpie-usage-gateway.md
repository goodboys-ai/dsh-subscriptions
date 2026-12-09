# Agent Note: Read Magpie allowances through its gateway

Status: implemented

## Problem

Magpie aggregates subscription and key-plan allowances that DSH does not hold
credentials for. Reading each vendor again would duplicate sign-ins, quota cache
policy, and provider-specific parsers. The integration still needs to fit the
existing external-provider cards and status-bar dialog without sending a gateway
key to the browser or mistaking text and balances for percentages.

## Decision

The external-usage controller treats Magpie as another source and reads
`GET /v1/magpie/quotas`. A loopback hello probe discovers the default local
gateway without a key. Remote gateways require HTTPS and `MAGPIE_GATEWAY_KEY`;
plugin config can replace the base URL and credential reference. Endpoint and
credential-reference values are snapshotted together before credential
resolution so a configuration change cannot pair an old key with a new host.
Requests reject redirects and URLs containing credentials, queries, or
fragments. The hello endpoint preserves any reverse-proxy prefix instead of
replacing it with an origin-root path.

The RPC groups cards by Magpie's actual provider id, then by account or key
plan. Account keys use exact-collision suffixes so plan names and duplicate
identities cannot produce duplicate client keys. Each account owns its plan,
observation, stale flag, and fixed read-failure state. `asOf` is a fallback
observation timestamp, not an automatic stale marker; only a failed read forces
stale, while the ordinary age policy uses `observedAt`. A finite window's scope
names only its model or pool; five-hour and seven-day names map to the existing
session and weekly kinds. Settings renders one card per provider with every
account below it. The badge turns the same reply into dynamic provider groups
and reuses the preloaded account usage rather than requesting the whole gateway
report once per account. The most recently serving provider and account come
first for a current Magpie model's compact pill.

Settings previews four rows per account and puts the rest in a disclosure.
Balances, split credits, text statuses, and counted allowances remain as text in
Settings and the badge, including credit-only accounts with no percentage
window. Unlimited and invalid-percentage rows have no meter. Read errors never
copy Magpie's free text into RPC errors. No synthetic default account or plan is
assigned. A failed gateway poll preserves previous dynamic providers as stale; a
successful or explicitly unconfigured poll replaces or clears the previous set.

A reported `startsAt` remains a real interval input. Explicit numeric periods
supply fixed-window duration metadata for both the cursor and pace coloring.
Month alone uses `displayStartsAt`: its assumed 30-day interval draws a cursor
without entering `elapsedPercent`. Relative `resetSecs` becomes an absolute
reset when `resetsAt` is absent. Custom windows with no disclosed or named
duration deliberately have no cursor rather than an invented interval.

The ordinary quotas endpoint is used for polling instead of the `kept=1`
status-line variant. Manual Refresh adds `asked=1`, while Magpie continues to
own upstream caching and vendor access. An old gateway answering 404 is
unsupported rather than malformed.

## Alternatives considered

**Read vendor usage directly.** This would reproduce Magpie's account discovery,
credentials, cache, and provider-specific shapes. It lost because the gateway
already exposes the combined allowance contract without sharing vendor keys.

**Always use `kept=1`.** Cached reads avoid vendor work and suit frequent status
lines, but the plugin's Refresh button could not request a newer reading. The
ordinary endpoint leaves cache policy to Magpie and supports both polling and
manual refreshes.

**Flatten every card into one synthetic Magpie provider.** This initially reused
the fixed external-source path, but it misrepresented the gateway's provider and
account boundaries and repeated identity in every window label. The dynamic
provider hierarchy replaces it; Magpie remains only the transport and source
suffix. Refresh still reads the gateway report as a whole because that is the
available endpoint.

**Turn balances and text rows into meters.** These values do not define a used
share, so fabricated percentages lost. They remain visible as text beside the
finite percentage windows instead.

## Consequences

Local Magpie users get settings and status-bar quota without duplicating gateway
configuration. Remote users must configure both the reachable base URL and a key
permitted to read quotas. The integration inherits Magpie's freshness and
partial-read behavior; it does not independently prove a vendor reading is
current. Account labels are visible in the browser, but gateway and vendor keys
remain on the host.

Offline tests cover response mapping, key handling, malformed payloads, RPC
routing, and badge enrollment. The host E2E supplies a fabricated remote
gateway. The reader also parsed a local Magpie `0.1.4340` reply successfully;
remote authentication, restricted keys, and every upstream provider's live
refresh behavior remain unverified.
