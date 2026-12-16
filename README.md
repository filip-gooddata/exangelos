<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/mark-on-dark.svg">
  <img src="assets/mark-on-light.svg" width="64" height="64" alt="">
</picture>

# Exangelos

## Agent skill

The [exangelos skill](skills/exangelos/SKILL.md) teaches Claude Code and Codex to watch PRs, Jira issues and conversations with Exangelos. It ships inside the CLI, so its version matches the binary.

```sh
exangelos skill install            # both hosts; --claude or --codex for one
exangelos skill uninstall
exangelos skill show               # print it, for any other harness
```

It installs to `~/.claude/skills/exangelos` and `~/.agents/skills/exangelos`. Rerun `exangelos skill install` after each upgrade. Upgrade the daemon and the tray app together with `brew upgrade exangelos exangelos-app`, so both run the same version (without the tray app, `brew upgrade exangelos`). `brew upgrade` does not restart the running daemon, so follow it with `brew services restart exangelos`. It leaves an `exangelos` skill it did not write alone unless you pass `--force`.

## Official connector updates

The official connectors update without a new daemon: the daemon reads the signed list that every release publishes after it starts and every hour, and installs a newer version of an installed connector that it verifies against the checksum in the list. Subscriptions carry on from their stored cursors. Run `exangelos connector update [name]` to check at once.

## Tray updates

On macOS, the Homebrew tray checks for updates at launch and periodically while it is open. Right-click the tray icon to check for updates, install an update, or opt into automatic installation. The app and daemon formula advance to the same release. The footer shows the app's own version and Settings the daemon's. A tray app older than the daemon shows a notice with both versions and how to update the app. If macOS prompts you, approve the updated tray under System Settings > Privacy & Security.

## Debugging

Exangelos keeps its logs on your machine and sends nothing anywhere.

```sh
exangelos settings set logLevel=debug   # record more detail, applied without a restart
exangelos logs -f                       # follow the logs of the daemon, MCP server and CLI
exangelos debug report                  # write a redacted .tar.gz to attach to an issue
exangelos settings set logLevel=info    # back to the default
```

`exangelos logs` also takes `--level`, `--since 10m`, `--connector <name>`, `--source daemon|mcp|cli`, `-n <count>` and `--json`. The tray menu's "Make a debug report" writes the same archive and shows it in your file manager. Read the archive before you attach it: secrets are removed, but it holds your connector names, paths and recent activity.

## Local API

A browser app on your machine, such as a custom T3 Code frontend, cannot open the daemon's unix socket. The local API serves it one session's subscriptions over HTTP, read-only unless you turn on controls. It is off until you set a port, and it listens on `127.0.0.1` only.

```sh
exangelos settings set localApiPort=8123   # the daemon reads this when it starts
brew services restart exangelos            # or restart the daemon the way you started it
exangelos settings local-api               # the URL, the allowed origins and the token to paste into the app
```

```sh
curl -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8123/v1/subscriptions?harness=t3&session=<thread id>'
```

- `GET /v1/subscriptions?harness=<t3|claude-code|codex>&session=<session id>` answers `{"subscriptions": [...]}`: the subscriptions that wake that session, in every state. Rows use the `exangelos list --json` fields with optional `displayName` and `icon`. Use `displayName` as plain text for a conversation label, Jira issue, or pull request. When available, `icon` carries the same validated artwork as the tray in `{ mediaType, data }`, with `image/png` or `image/svg+xml` and base64 data. Render it as an image element. Connector configuration stays out of these responses, and known secrets in subscription text are redacted.
- `GET /v1/subscriptions/stream?harness=…&session=…` is a server-sent event stream. It sends the same body as an `event: subscriptions` frame at once and again each time the list or its artwork changes, with a `: keep-alive` comment every 25 seconds. Read it with `fetch` and a streaming body, not `EventSource`, which cannot send the `Authorization` header.
- Only an `OPTIONS` preflight with `Access-Control-Request-Method: GET` can omit the token. It must come from an allowed origin, or carry no `Origin` while `t3code://app` is allowed. All other requests need `Authorization: Bearer <token>`. A missing or incorrect token returns 401 after the host and origin checks. The daemon never accepts tokens in the query string.
- The daemon keeps the token in macOS Keychain or Linux Secret Service under `exangelos.local-api.token`, with a separate account per data directory. On first startup it imports a private `local-api-token` file and verifies the credential before removing the file. If the system store is unavailable, the HTTP listener stays off and the socket remains available. To rotate the token, remove the credential from the system store and restart the daemon.
- The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`. A request with an `Origin` header must come from an allowed origin; one without it, such as curl, only needs the token. Any other origin gets 403 and no CORS headers. An allowed origin gets `Access-Control-Allow-Origin` with its own value, never `*`.
- The allowed origins are `t3code://app` and `http://localhost:5173`. The T3 Code desktop app sends no `Origin` header, so while `t3code://app` is allowed, a request without one is answered as `t3code://app`. `exangelos settings set localApiOrigins=http://localhost:3000,t3code://app` replaces that list; `localApiOrigins=default` restores it. `localApiPort=off` turns the API off again. Restart the daemon after any of these.
- `GET /v1/subscriptions?target=t3-workflow:<run>/<workflow>/<channel>` reads the subscriptions of exact wake targets, such as a T3 workflow run's channel; repeat `target` up to 32 times, mixing sessions and runs. Rows also carry `health` (only `watching` means actually watched), `revision` and `actions`. `GET /v1/health` lists the API version, capabilities and connector availability.
- Controls are off by default. `exangelos settings set localApiControl=true` and a restart make a separate control token, shown by `exangelos settings local-api --control`. With it, `POST /v1/subscriptions/<id>/pause|resume|cancel` from an origin in `localApiControlOrigins` (default `t3code://app`) applies the change as you, after checking the `expectedRevision` and `expectedTarget` in the JSON body. The read token cannot control, and the control token cannot read. See `docs/spec.md` for the answers.
- If the port is taken, the daemon logs an error and keeps serving its socket without the API.
- The token is one credential for the whole user: it reads the subscriptions of any session, not only one. Anything that holds it, or that takes the port while the daemon is not listening and receives a request carrying it, can read them. Give the token only to the app you set up, and pick a port other software does not use.
