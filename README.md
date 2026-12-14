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
