# Reliable SDK

The browser SDK for [Reliable](https://reliable.ziloris.com) — a
unified observability platform for frontend errors, web vitals,
network failures, WebSocket health, session replay, and intelligent
on-call paging.

## Packages

| Package | Description | npm |
|---|---|---|
| [`@reliableapp/frontend-core`](./core) | Framework-agnostic browser SDK | [![npm](https://img.shields.io/npm/v/@reliableapp/frontend-core?style=flat&color=blue)](https://www.npmjs.com/package/@reliableapp/frontend-core) |
| [`@reliableapp/react`](./react) | React bindings (Provider, ErrorBoundary, hooks, routers) | [![npm](https://img.shields.io/npm/v/@reliableapp/react?style=flat&color=blue)](https://www.npmjs.com/package/@reliableapp/react) |
| [`@reliableapp/frontend-cli`](./frontend-cli) | Sourcemap upload CLI for de-minified stacks | [![npm](https://img.shields.io/npm/v/@reliableapp/frontend-cli?style=flat&color=blue)](https://www.npmjs.com/package/@reliableapp/frontend-cli) |

## Quick start

```bash
pnpm add @reliableapp/react        # most users
# or
pnpm add @reliableapp/frontend-core # framework-agnostic
```

```tsx
import { ReliableProvider } from '@reliableapp/react';

<ReliableProvider config={{ publicKey: 'pk_live_rl_xxxxxxxxxxxxxxxx' }}>
    <App />
</ReliableProvider>
```

Full guide at [reliable.ziloris.com/docs](https://reliable.ziloris.com/docs).

## Development

```bash
pnpm install           # install workspace
pnpm build             # build every package
pnpm typecheck         # typecheck every package
pnpm dev               # watch-mode build for every package
```

### Shipping a release

The release loop is fully driven by Changesets + GitHub Actions. There
is no manual `npm publish`, no version bumping by hand, no long-lived
npm token in the publish path.

**1. Branch + code.**

```bash
git checkout -b feat/network-timing-percentiles
# ...edit core/src/...
```

**2. Author a changeset alongside the code change.**

```bash
pnpm changeset
```

The interactive prompt asks for:

- *Which packages changed?* Space-select. `@reliableapp/frontend-core`
  and `@reliableapp/react` are *linked*: picking one bumps only that
  one, but when both are bumped in the same release they land on the
  same version. `@reliableapp/react` depends on `^` the core version, so
  a core-only patch reaches React users without a React release.
  `@reliableapp/frontend-cli` is versioned on its own.
- *Bump type?* `patch` for fixes, `minor` for new features, `major` for
  breaking API changes. When in doubt, `patch` — cheap insurance.
- *Summary.* One line that lands in `CHANGELOG.md`. Write it for SDK
  consumers, not for the team.

Commit the generated `.changeset/*.md` alongside the code:

```bash
git add -A
git commit -m "feat(core): network timing p50/p95/p99"
```

**3. Open a PR.**

```bash
git push -u origin feat/network-timing-percentiles
gh pr create --fill
```

CI runs automatically on the PR: typecheck, build, and `npm publish
--dry-run` for every changed package. All three must pass — branch
protection on `main` blocks the merge otherwise. Reviewers see the
proposed CHANGELOG entry in the diff.

**4. Merge to main → bot opens "Version Packages" PR.**

The Release workflow sees the pending `.changeset/*.md` file and opens
a PR titled `chore(release): version packages`. This PR:

- Bumps each affected package's `version` in `package.json`
- Regenerates each `CHANGELOG.md`
- Updates the internal `workspace:^` pins (e.g. `@reliableapp/react`'s
  dep on `@reliableapp/frontend-core`)
- Deletes the consumed `.changeset/*.md` files

CI runs against this PR too (the workflow uses `CHANGESETS_PAT`, so
the bot's PR isn't blocked by GitHub's bot-PR-no-CI rule). Review the
version bumps + changelog, then merge.

**Merge it promptly.** Nothing reaches npm until this PR is merged, but
`main`, the READMEs and the website docs already describe the new
behaviour. A Version PR left open is how 1.5.1 sat unpublished for 2.5
months while the docs told users to upgrade to it. The
`Stale release PR` workflow fails every day the Version PR has been
open for more than 3 days, so GitHub emails about it.

**5. Merge the Version PR → publish.**

The Release workflow re-runs. With no pending changesets, it executes
`pnpm release`: build, `pnpm -r publish` to npm, then `changeset tag`.
Each artifact is signed with sigstore provenance; npmjs.com renders a
verified badge linking the published tarball to this exact workflow run
+ commit. `changeset tag` creates a git tag per published version and
prints `New tag: <package>@<version>`, which is what the changesets
action reads to push the tags and create a GitHub Release per package
from its CHANGELOG entry. (`pnpm -r publish` alone prints no such
lines, so without the tag step npm gets the release but GitHub does
not.)

#### Auth model for the publish

(Every package, `frontend-cli` included, needs a trusted publisher on
npmjs.com: package → Settings → Trusted publishing → GitHub Actions,
`ziloris-project` / `reliable-sdk` / `release.yml`. A package without
one fails to publish; there is no token to fall back to.)


The workflow does **not** use a long-lived npm token for publishing.
Each publish call presents a fresh GitHub OIDC token to npm; npm
verifies the `repository`, `workflow_ref`, and `environment` claims
against the trusted publisher configured on each package
(`ziloris-project/reliable-sdk` / `release.yml` / no environment). A
mismatch — wrong fork, wrong branch, manually-triggered run — is
rejected. The workflow sets no `NPM_TOKEN`: changesets/action writes
one to `~/.npmrc` whenever it is set, and npm could then fall back to
it, so leaving it out makes OIDC the only way to publish.

#### When to skip a changeset

Some changes don't ship — docs typos, CI tweaks, internal refactors
with no consumer-facing impact. For those, open the PR without
`pnpm changeset`. The Release workflow will run on the merge, see no
pending changesets, and exit cleanly. Nothing publishes.

## Privacy

Review what the SDK sends before you deploy it to customers. By default
it reports every `fetch`/XHR with its headers, attaches the request and
response bodies (up to 2 KB) to failed requests only, and attaches the
page's cookies and `localStorage` to every error. From 1.6.0, values
under sensitive keys (passwords, tokens, OTPs, session ids, phone
numbers, card fields, …) in bodies, form fields, headers and query
params are sent as `[redacted]`, socket.io frames included, and JWTs,
emails and Luhn-valid card numbers are replaced anywhere in a string.
WebSocket frame contents are never captured (counts and shape only).
Use `captureRequestBodies`, `ignoreUrls`, `redactKeys`,
`captureAllRequests: false` and `beforeSend` to send less. See
[`core/README.md#privacy`](./core/README.md#privacy) for the full
list.

## Contributing

Issues, discussions, and PRs are welcome. The project uses Changesets
(see above) for versioning, Apache 2.0 for licensing, and a single
PR-to-`main` flow for all changes.

## License

[Apache 2.0](./LICENSE) © [Ziloris](https://ziloris.com)
