# Upstream sync

This plugin derives from
[V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions)
(npm `dsh-plugin-subscriptions`). The fork rewrote the settings UI, retired the
plugin-level proxy in favor of host-managed network routing, added the OpenCode
Go/Kimi Code integrations, and widened the DSH compatibility window — areas
where a wholesale merge can never apply. Provider protocol fixes, auth-store
robustness, and usage accounting still land upstream, though, and this repo
tracks them selectively.

## Sync point

The machine-readable record is [upstream-ports.json](upstream-ports.json): one
entry per upstream commit since the baseline, with how this fork treated it.
`node scripts/check-upstream-ports.mjs` fails when a commit is unclassified,
when a ported entry names a commit that is not in our history, or when a decline
rests on a host-capability claim the published host package contradicts. This
section is the human summary; the JSON is the source of truth.

- **Baseline:** upstream `v0.9.5` — commit
  `75a83460b27f869d6972c6d0a2b39d76ca49eabb` (2026-09-28).
- **Reviewed up to:** upstream commit `a48f7407` (at `v0.9.16`).
- **Already covered before this ledger existed:** `f6e1b3f1` (the Settings card
  shows the CLI version Codex and Claude present, upstream issue
  [#108](https://github.com/V1ki/dsh-plugin-subscriptions/issues/108)). Ported
  under a fork commit that is not a descendant of the upstream sha, which is why
  the ledger exists. Later review also found independent coverage for the
  WebRuntime adaptation in `f35b3b7b` and the Claude fallback restored by
  `0bd56951`; neither requires another port. The independent RC3 support in
  `8ba471c` and the media-argument port in `4db7609` also cover the integration
  node `48f1fa10`. The provider hardening commit `ce73f63` also covers merge
  integrations `a07407f`, `3de0cc2`, `9e519af`, and `0f32594`. The Claude ID
  normalization commit `d8c5c83` also covers merge integration `8773d74`.
- **Ported since:** Codex reasoning-effort `ultra` handling (`0c65c7d0`,
  `527f4d90`); Codex reset credits, end to end (`62453f2f`, `9c0ae036`,
  `d7a7f752`, `53577040`, `b0c6220a`); the Claude prompt-cache TTL setting
  (`f2622e49`, `8a80d4e4`) and its Manage-dialog picker (`dd3ff272`); the Claude
  image-request budget (`eb429662`); the native-UI restyle (`080450d0`); the
  account-scoped replay and SSE stream cancellation split out of `c5cc37fe`,
  whose release mechanics still do not apply here; the catalog write's `rename`
  retry for Windows (`094f2b0a`, Windows only); pool exhaustion reporting
  (`fafd737c`), whose terminal warning and forced-refresh cooldown clear were
  the parts this fork still lacked; Gemini thought-signature replay (`0b8631ae`,
  `62105ed5`); visible-model Google usage filtering in Settings and the dialog
  (`1eb254ba`, `764d6d60`); exhausted-account pool guards and the Codex warning
  (`be350cd7`); Grok effort ordering (`fde9a6d6`); durable model-bound Speed
  (`c8a81487`); empty-response failover (`faca32c3`); normalized quota pacing in
  its final opt-in form (`f5348e5b`, `43843476`); Antigravity output images and
  thought-sketch exclusion (`38fcb061`, `7bc7fa6b`); BOM-safe stores
  (`2c396189`); Codex retry hints (`27148c03`); Gemini label correction
  (`07e9722e`); and the sidebar companion documentation (`493aa796`). The
  merge/integration nodes `5d89c40e`, `fa7559c2`, `8fe2984a`, `14da5e4e`,
  `9210a4cf`, `be301211`, `732aeba5`, `53cdee13`, `b94f7502`, `20132667`,
  `979675c1`, `5b21b9c9`, `cac7bb3f`, `f03ec8e1`, and `8193df1b` are covered by
  those same ports. Also ported: per-model subagent Speed defaults (`d73a2949`);
  honest empty model states (`8862e454`); the DSH load-check precedence
  clarification (`aedf8592`); and used/remaining quota display with freshness
  guards (`8dfc4870`, `427bc887`), including merge nodes `a01cfe14` and
  `dad6ff1c`; and incremental media tool-call arguments from `59764ff2`, whose
  RC3 window and positioning/error-code adaptations were already covered by this
  fork. The fork deliberately retains its existing observedAt/stale model and
  default-account summaries instead of a second client cache. This sync also
  ports Responses silent output (`6ff264b`), bounded device-flow retry
  (`b561150`), the Claude soft-byte image projection (`e18a269`), redacted
  Antigravity suspension (`7a337f0`), reset feedback and badge visibility state
  (`58b2ac4`, `716a9e5`), and Codex's local budget defaults (`348ea90`). This
  sync also ports Claude tool-call ID normalization (`374f91f`) and the
  independent settings timeout boundary (`29f6c5e`) and silent missing-CLI
  fallback (`a4ffe40`). This sync also ports Copilot cross-provider request
  reconciliation (`648d078`) and Gemini-only schema normalization (`dfd1f20`),
  while preserving redacted diagnostics and `hostFetch`.
- **Deliberately not taken:** upstream's release and CI work (`564be625`,
  `800a08f5`, `69ac9c37`, `74f44a29`, `d8ab13e9`, `9e90ef87`, `a5b01068`,
  `7639ed99`, `b8023110`), its peer-range moves (`867136be`, `e1d3f427`,
  `bfaa9416`, `12bb37dd`), and its lockfile-only host graph repair (`8af1cad6`)
  — this repo versions and releases on its own bounded-range policy. `7bfd30a8`
  types a WebRuntime fixture this fork does not have. `b2a09a09` was reverted
  upstream and must not be absorbed without its revert. `9930c5ee` hardens the
  schedule assertion for the hourly catalog refresh; this fork refreshes
  catalogs on an explicit user action, so it has no schedule to harden.
  `9d1415c0` (credit-funded Codex routing after included-quota exhaustion) is
  declined because the fork has no opt-in for paid spillover and deliberately
  keeps known exhausted accounts blocked. `b5b0605a` is README-only upstream
  content covered by this sync's refreshed snapshots. `e2ed02b9` is a merge-only
  node with no independent change beyond the grouped-registry decision below.
  Also not adopted here: README-only `3d59360`, upstream-local ignore rule
  `b16afd5`, upstream-only screenshots `ef34b71`, and upstream release
  versioning `c58464c`. Also not applicable here: grouped-model legacy
  allowlists (`4a619b3`, `a28ab85`), dashboard-only documentation (`0ac4fa9`),
  upstream release `733c692`, schedule-only test hardening `093569c`, and Codex
  credit-balance/credit-funded routing `f422cb5`. DSH alpha support `b4048c0` is
  outside the RC-only policy, and the upstream documentation reorganization
  `3381cc1` does not replace this fork's own docs structure. Upstream release
  `a48f740` does not affect this fork's independent version or tag policy.
- **Open decisions:** `998cea06` and `a85fb93a` (display names) collide with
  this fork's own localized naming; `f359301e` (hourly catalog refresh) changes
  list freshness. `d5f2b9da` introduces provider-native grouped catalogs and a
  shared quota summary; adopting that architecture requires a separate design,
  not an incremental display-mode fix. `185ab5e9` extends the same grouped
  registry with `xhigh`, so it belongs to that pending design rather than a
  nonexistent fork code path.

  The Claude replay cluster (`78cd40a`, `bd2abd3`, `3faf959`) remains pending:
  the fork currently discards signatures, and upstream's refusal matcher
  conflicts with redacted error messages. A future port needs private response
  classification, prefix/reset handling and the final merge resolution, with no
  raw provider text. Deferred tools (`341709f`, `886fce4`) are an optional
  default-off feature, not a required fix to existing requests. The upstream UI
  redesign (`5fadc07`, `0abbb71`, `0a3458d`, `3b31c12`, `75c8c58`, `46eeb8e`,
  `fc77699`, `bf3c680`, `86a7cac`, `962ea66`) remains pending rather than
  replacing the fork's recent/always contract, external sources and reset/grant
  presentation.

  Grok's context-tier picker (`416e27e`, `d98c9fc`, `a0ca629`) is an optional
  settings feature rather than a default-path protocol fix. The Usage Dashboard
  and its persistence/tracking stack (`63ae200`, `35e8dec`, `aa591d0`,
  `8e036c0`, `6ab555b`, `407256c`) plus the unified settings page (`c743a78`)
  require independent data, UI and migration designs. Antigravity's
  default-disable risk opt-in (`45150ae`) changes existing provider policy and
  must not silently disable current users.

## How the baseline was determined

1. `docs/upstream-README.md` is a snapshot of upstream's README; it diffs
   smallest against the `v0.9.5` tag (11 changed lines: one added header
   comment, one `web_search` wording line, and the Proxy section replaced by the
   fork's Network routing note).
2. `src/auth/store.ts` and `src/client/fast-command.ts` in this repo are
   byte-identical to upstream at `v0.9.5`; every other shared file differs only
   by the fork's mechanical renames (`proxiedFetch` → `hostFetch`, package name)
   or the deliberate proxy-layer removal.
3. This repo's git history contains every upstream commit through `v0.9.5` as a
   literal ancestor (the repo was derived from a full upstream clone);
   `git merge-base --is-ancestor 75a8346 HEAD` confirms it.

## Re-sync procedure

The shared commit graph makes syncs git-native — no patch archaeology:

```sh
git remote add upstream https://github.com/V1ki/dsh-plugin-subscriptions.git
git fetch upstream --tags
git log --oneline 75a8346..v0.9.6   # replace with the new tag
```

Classify each commit: cherry-pick directly when the touched files survive here
mostly intact; re-implement when the commit targets a rewritten area (the
settings section, the RPC surface, the proxy) and only its intent applies. After
porting, update the Sync point section above: move the baseline to the new tag,
list what was ported or re-implemented on top, and note any commits deliberately
skipped with the reason.

The upstream README snapshots (`docs/upstream-README.md`,
`docs/upstream-README.zh.md`) are refreshed only when the baseline moves; their
header comment records which tag each snapshot matches.
