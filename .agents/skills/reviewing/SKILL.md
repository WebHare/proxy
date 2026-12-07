---
name: reviewing
description: "Review a change to the WebHare nginx proxy (a diff, branch or pull request in this repository). Lists the proxy-specific things to check on top of a general code review: the scope of a commit, configuration that registered WebHare servers send, generated nginx configuration, the container image and its scripts, CI workflows and secrets, tests and the changelog. Use when reviewing, re-reviewing or self-reviewing proxy code, eg. before or after creating a PR."
---

# Reviewing changes to the WebHare proxy

This skill adds what is specific to the proxy to a general code review (eg. the built-in `code-review`, or a team
skill that posts a review on a pull request). It doesn't replace one: look for bugs as usual, and check these points too.

The repository's instructions apply to a review as well: [AGENTS.md](../../../AGENTS.md),
[CONTRIBUTING.md](../../../CONTRIBUTING.md) and [DEVELOPERS.md](../../../DEVELOPERS.md).

## Who reviews

Review code that this session wrote in a fresh subagent. A session that wrote a change tends to confirm its own
reasoning, and misses what it missed while writing.

- Give the subagent the diff (or the branch and its base) and this skill. Don't give it your conclusions, what you think
  is risky, or why the change is right.
- Its findings are claims, not facts. Check each one against the code before you report or fix it.
- A change someone else wrote can be reviewed in the session itself: there is no earlier reasoning to be anchored on.

## Scope of the change

- A commit or PR does one thing. Report changes that have nothing to do with its subject, especially when they come
  without tests: they belong in their own commit or PR.
- A refactoring that the change needs goes in a separate commit before it.
- When the reason for a change isn't clear, ask what real problem it solves. Don't accept a new capability or a
  workaround only because it could be useful.
- Check what the commit message or PR description claims against the diff, eg. that behaviour is "unchanged". Ask to
  correct a claim that isn't true.
- A finding that isn't critical can be left for a follow-up, if the author says so on the PR.

Only suggest rewriting code that already works when the result is clearly easier to read.

## Configuration sent by WebHare servers

`registerProxyClient` and the other RPCs in `src/rpc.ts` accept configuration from any WebHare that knows the proxy
key, and that configuration ends up in the generated nginx configuration for *all* clients. One client must not be
able to break or take over another.

- Values that go into the nginx configuration (server names, ports, cipher strings, certificate names, paths) must be
  validated or escaped. A `;`, `{`, `}`, quote or newline in a value can inject nginx directives.
- Certificate and key names that become file names must not contain path separators or `..`.
- A client must not be able to claim a server name or port that another client already uses, unless that is intended.
- The `lastset` check that refuses older configurations (zombie or restored WebHares) and the reverse address
  verification must keep working on every path that changes a client.
- A configuration that fails `testNginxConfig` must leave the running configuration untouched.
- Data from outside (an RPC argument, an HTTP response from a WebHare) can have any shape. Check that it's an object
  with the expected members before using it.

## Generated nginx configuration

- Check the generated configuration, not only the TypeScript that builds it: whitespace, missing `;`, directives
  placed in the wrong context (`http`, `server`, `location`).
- A directive added for one host or port type must be added for all of them, or blocked for the others: plain HTTP,
  SSL, IPv4 and IPv6 listeners, the admin host and the service gateway.
- Security-related settings (TLS versions, ciphers, `server_tokens`, headers, HTTP/2 or HTTP/3) need a reason in the
  commit and an entry in the changelog.
- Check that the nginx version installed in the image supports a new directive (we install nginx from nginx.org, see
  `setup-imagebase.sh`).

## Container image and scripts

- Shell scripts: quote variables, use `set -e` (or check exit codes) where a failing step must stop the script, and
  don't assume GNU-only flags in scripts that also run on macOS (`proxy.sh`, `test.sh`).
- Runtime configuration lives in `fsroot/opt/container/`. Services under `services/*/run` must stay in the foreground
  and exit on failure so the supervisor restarts them.
- Data that must survive a container restart goes in the data volume (`/opt/webhare-proxy-data/`), not in the image.
- Don't add packages or downloads without pinning or verifying where they come from (repository GPG keys, checksums).
- Image tags follow the branch or tag name (`proxy.sh`, CI). A change there affects every server that pulls the image.

## CI workflows

- Fork pull requests run untrusted code. They must not get secrets or a token that can write, and must not run in
  `pull_request_target` with a checkout of the PR's code.
- Values from the event (branch names, PR titles) must not be expanded directly into a `run:` script: pass them
  through `env:`.
- A workflow that publishes images to Docker Hub must only do so for pushes to `main`, release branches and tags, not
  for PRs or scheduled runs. GHCR is different: every branch push publishes a branch image and a temporary
  `<slug>-<sha>` image there, and an external process cleans them up. Don't report those as leftovers.
- Third-party actions that receive tokens should be pinned to a commit.
- GitLab CI (`.gitlab-ci.yml`) and GitHub Actions should build, test and tag images the same way.

## Robustness

- A task or loop that handles several clients must not let one bad client fail or block the others, eg. one invalid
  certificate must not stop the configuration for every other client from being applied.
- An action must check the current state before it writes, not trust a flag computed when the admin UI loaded.
- Writes to configuration and key files must be atomic (write to a temporary file, then rename).
- A user interface that shows something as loading needs a visible state for when loading fails.

## Leftovers

- Comments, docs (README, DEVELOPERS.md, CONTRIBUTING.md, AGENTS.md) and messages that still describe the old
  behaviour, eg. Docker instead of Podman, or old paths.
- Code, dependencies, imports and options the change no longer uses.
- Code where the obvious way to write it is the bug needs a comment saying so, or the next change will reintroduce it.

## Tests

- The integration tests (`tests/runtest.ts`, run by `./test.sh` against a built image) should cover a change in
  behaviour of the generated configuration or the RPCs.
- A new test must fail without the change. A check that can pass without doing anything proves nothing.
- Search the tests for assertions on the old behaviour, not only the tests the change touches.
- A test must run on any developer's machine with Podman, not only in CI.

## Changelog

A change that people running the proxy, or WebHare servers registering with it, must know about needs an entry under
`## Unreleased` in [CHANGELOG.md](../../../CHANGELOG.md): changes in behaviour, security settings, the base image or
nginx version, and new or removed options. Internal refactorings and tooling changes don't need one.
