<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.svg">
    <img src=".github/assets/logo-light.svg" alt="AI Development Environment" width="296">
  </picture>
</p>

<p align="center">A self-hosted control plane for AI-assisted development across your Macs.</p>

<p align="center">
  <a href="https://ai-development-environment.mintlify.app/">Documentation</a> ·
  <a href="https://ai-development-environment.mintlify.app/quickstart">Quickstart</a> ·
  <a href="https://ai-development-environment.mintlify.app/reference/development">Local development</a> ·
  <a href="https://github.com/bludesign/ai-development-environment/issues">Issues</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/worktrees-dark.png">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/worktrees-light.png">
    <img src=".github/assets/worktrees-light.png" alt="The Worktrees page" width="100%">
  </picture>
</p>

## Documentation

Everything lives at [ai-development-environment.mintlify.app](https://ai-development-environment.mintlify.app/).

- [Introduction](/) — What the product does and how the pieces fit together
- [Quickstart](/quickstart) — Install via Homebrew, npm, or from source, and enroll an agent
- [Local development](/reference/development) — Run from source, browse commands, and use the screenshot pipeline
- [APIs](/reference/api) — GraphQL, codebase REST endpoints, and MCP
- [Database](/reference/database) — Prisma, migrations, and reclaiming space
- [Hosting and networking](/reference/hosting) — Public HTTPS, Cloudflare Access, and reverse proxies

## Install

```bash
brew tap bludesign/ai-development-environment
brew install ai-development-environment
brew services start ai-development-environment
```

On macOS, the Homebrew server uses Keychain credential storage by default. When
`APP_SECRET` is unset or blank, the server loads it from your login Keychain and
generates it on first startup. All server installations under the same macOS
account share this secret. An explicit `APP_SECRET` takes precedence and is never
copied into Keychain. Run `brew services` without `sudo`.

The secret lives under service `com.bludesign.ai-development-environment.app-secret`,
account `APP_SECRET`, separately from integration credentials. Back up this entry.
If Keychain access fails, unlock your login Keychain and grant server access, or
configure `APP_SECRET` explicitly in the server's environment. Restore the original
value if the entry is malformed. Removing an environment override switches to the
Keychain secret and can invalidate existing sessions and signed download links.

Or from npm:

```bash
npm install -g --allow-scripts=better-sqlite3,prisma,re2,@prisma/engines \
  @ai-development-environment/server @ai-development-environment/control-agent
ai-development-environment
```

Or from docker:

```bash
docker run --name ai-development-environment \
  --publish 3090:3090 \
  --publish 3091:3091 \
  --volume ./data:/data \
  ghcr.io/bludesign/ai-development-environment:latest
```

Full instructions, including enrolling a control agent, are in the [Quickstart](https://ai-development-environment.mintlify.app/quickstart).

## Console and analytics retention

Open **Observability settings** from any telemetry timeline, or go to
**Settings → Tools → Telemetry Collection** on iOS. Each limit applies to all
devices on that server. Both fields start blank for unlimited history.

After you confirm a new or lower limit, the server immediately deletes excess
rows and keeps the newest events by event time as more arrive. Highlights and
filters do not protect rows from deletion. Separators stay in place and do
not count toward either limit. Clearing a limit stops future trimming without
restoring deleted rows.

For source installations, apply the `20261224000000_telemetry_row_limits`
migration with `npm run db:deploy` and start the updated server before
updating the iOS client. The migration preserves existing history.

## Handoff and universal links for iPhone and iPad

The server publishes the official AI Dev app's [Apple association file](https://developer.apple.com/documentation/xcode/supporting-associated-domains)
at `/.well-known/apple-app-site-association`. To enable website-to-app Handoff
and universal links on a deployment you control, include its exact HTTPS base
URL in the iOS build's comma-separated `AIDE_ASSOCIATED_BASE_URLS` before
generating the Xcode project. The signed app must include both `applinks`
and `activitycontinuation` for that host. Changing the server in the app
doesn't change the signed domains.

Allow **public, unauthenticated GET and HEAD** requests to this exact path on
each associated host, including through any reverse proxy or access gateway.
Keep dashboard authentication in place. For a deployment under a path prefix,
serve the file at the **host root** and prepend the deployment prefix to each
path pattern in `applinks.details[].components` at the proxy. Merge the rules
with any existing associations on a shared host.

```sh
curl -i https://control.example.com/.well-known/apple-app-site-association
```

Check for a direct HTTP 200 response with `application/json`, no redirects,
and the signed application identifier `B88BRQ88KH.com.bludesign.aidevelopmentenvironment`.
After Apple's CDN refreshes, test a localized build link from Messages and
resume a Safari page on a second signed-in device. Sign-in on the receiving
device uses its own session. Enrollment, new and edit forms, and unsupported
detail pages stay in the browser.

## Homebrew releases

The `update-homebrew` job in `release.yml` runs on `main` in the `homebrew`
environment. Set the repository variable `HOMEBREW_APP_CLIENT_ID` to the client
ID of BluDesign Homebrew Publisher. Its GitHub Actions federation policy allows
pushes and manual runs. The job requests an installation token scoped to
`homebrew-ai-development-environment` and updates both formulas. To replay an
existing tag, run **Release** from `main` with the tag as input.

## Local Ruby and Fastlane tools

`.tool-versions` pins Node.js and Ruby 4.0.9. `Gemfile` and `Gemfile.lock` pin
Fastlane 2.241.2, the Firebase App Distribution plugin 1.0.0, and their dependencies.
With asdf and its Node.js and Ruby plugins installed, run from the repository root:

```bash
asdf install
gem update --system 4.0.24
gem install bundler --version 4.0.24
bundle install
bundle exec fastlane --version
```

Skip the RubyGems and Bundler commands if both are already version 4.0.24. Use
`bundle exec fastlane` for this repository's pinned tools; no Fastlane lanes are
configured here.

For intentional upgrades, update Ruby in `.tool-versions` and the direct gem
versions in `Gemfile`, then run `asdf install` and `bundle update` to refresh the
lockfile. Commit the version files together.

## License

MIT. See [`LICENSE.md`](LICENSE.md).

## App Intents for iPhone and iPad

Deploy the control plane before enabling the updated iOS app. Back up the
configured SQLite database, regenerate the Prisma client during the build,
then run the normal production migrations against that database before
starting the new server. The additive `20261212000000_ios_intent_receipts`
migration stores one confirmation receipt per user and request ID.

```sh
npm run generate:prisma
npm run db:deploy
```

Verify that `GET /api/auth/config` advertises `appIntentsVersion: 1`.
Keep the intent endpoints behind normal user-session authentication.
They accept a signed-in user's bearer token or same-origin session cookie.
API keys, agent credentials and anonymous requests cannot execute intents.

- `GET /api/ios/intents` returns the contract version and supported actions.
- `POST /api/ios/intents/entities` resolves up to 100 saved keys in request
  order, omitting missing records. Searches accept `query`, `limit` and
  comma-separated `kind` and `status` filters. The response contains display
  metadata and relative links. It omits prompts, comments, commands, logs
  and credentials. Request GitHub threads or GitLab discussions explicitly
  to query those providers. Build configurations, crash reports, dSYMs, SSE
  endpoints, enrolled devices, signing assets and operations, installed skills
  and Actions cache entries require an explicit kind or key. Simulator UDIDs
  are excluded. Use `optionsFor` with `target` to look up Jira
  assignees, transitions or eligible worktree reviewers.
- `POST /api/ios/intents` with `phase` set to `preview` checks one action
  against the current target. The client sends the same request ID and
  inputs with the returned token and `phase` set to `commit`. It shows the
  effect and outgoing values for confirmation before committing changes
  other than immediate single-notification dismissal. Previews expire after
  five minutes. A change of session, target revision or inputs requires a
  new preview. Receipts store digests, outcome and an optional result ID.
  Subsequent previews prune receipts older than 30 days.

Retrying a commit with the same token and request ID cannot dispatch it
twice. A submitted action can still be running. For a partial or uncertain
result, check the item and its provider in AI Dev before starting another
request. A cancelled workflow can also stop linked runs and commands.
Dismissing a sidebar notification affects everyone and preserves history.
Assigning reviewers can update Jira. Build retry requires a failed saved
build or test, a clean checkout and a compatible agent. Each failed build
can have one retry through App Intents. If the retry fails, target that
new build. Builds with additional scripts or automatic export require
review in the app.

GitLab comments post independently of pending drafts. Finish any pending
drafts in GitLab before approving or requesting changes. If a decision
succeeds but the accompanying comment fails, the result is partial.
Approvals apply to the reviewed commit. A change to a configured GitLab
pipeline script or a required Jira transition default needs a new preview.

Run the endpoint tests against an isolated database with
`npx vitest run src/app/api/auth/config/route.test.ts src/app/api/ios/intents/route.test.ts`.
They cover authentication, privacy, migration, confirmation expiry,
stale targets, concurrent commits and uncertain provider results.
