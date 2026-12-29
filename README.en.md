# Lark Tasks for Orca

[简体中文](README.md) · **English** · [Orca directory](https://orca.dev/plugins/tonyflux/orca-lark-plugin) · [Releases](https://github.com/tonyflux/orca-lark-plugin/releases)

Manage Lark and Feishu tasks in the Orca sidebar. Open a task, pick a Git project and launch an agent in a new worktree. To continue work on an existing branch, select its workspace instead.

![Task list in English and Simplified Chinese, using sample data](assets/tasks.png)

## Install

Enable plugins in Orca 1.4.248 or later, then run:

```bash
orca plugin install tonyflux/orca-lark-plugin
```

Review the repository, version and permissions. This is a `trusted-worker` plugin: it runs code with your operating system account's access. If you trust the release, run the full command Orca prints with its `--approve` fingerprint. Open **Lark Tasks** in the right sidebar.

## Connect your account

1. Open the gear menu. **Language / 语言** defaults to **Match Orca**: Chinese locales use Simplified Chinese; other locales use English. You can override the language here or in Orca's plugin settings. This does not translate your task content or change your account region.
2. Select **Lark** or **Feishu** to match the account and app. Save the settings.
3. Choose one authentication method:
   - **Lark CLI:** [Install and configure `lark-cli`](https://github.com/larksuite/cli), then click **Sign in to Lark** and authorize the app in your browser. If Orca cannot find the executable, restart Orca or set the full path in plugin settings. On Windows, npm's `.cmd` launcher requires Node.js on `PATH`.
   - **OpenAPI:** Enter your user access token and save. The token takes precedence over the CLI. Replace it when it expires. Saving an empty token switches back to the CLI.
4. Refresh the task list. Reading and changing remote tasks requires the corresponding app permissions and user consent. Local changes are not proof that the remote task was updated.

## Launch an agent

Search by title or task ID, filter by completion, or use **New** to create a task or import a link. Open a task to edit the description, add a subtask or post a comment.

![Launch an agent in a new worktree or an existing workspace, using sample data](assets/launch.png)

Check the project and branch or choose an existing workspace. Select a configured agent (Codex, Claude Code, OMP, Pi, Grok or OpenCode), add any instructions and launch. If worktree creation fails, the plugin does not silently switch to another workspace.

## Privacy and access

The worker calls the local Lark CLI or your region's OpenAPI endpoints. It uses Orca's CLI and host APIs to read workspaces and agent status, create worktrees, open workspaces, launch agents and display notifications. Manually entered tokens are stored in Orca Secrets. Task content, account status and workspace links are cached locally.

Launching an agent shares task context, including the title, description, link and any additional instructions, with that agent and potentially its model provider. Review third-party task content and company policy first. Keep secrets out of prompts, issue reports and screenshots.

## Develop and release

The manifest is `orca-plugin.json`, the shipped panel is `panel/index.html`, and the worker entry point is `src/worker.ts`. With the Orca CLI and TypeScript installed, run:

```bash
orca plugin types . --json
tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

[GitHub Actions](https://github.com/tonyflux/orca-lark-plugin/actions) validates pull requests and pushes to `main`. To release, update the manifest version, push the commit to `main` and wait for validation to pass. Push a matching `vX.Y.Z` tag on that commit. The tag workflow validates the release and publishes GitHub release notes. Orca indexes **tags**, not GitHub Releases. Never move a published tag; use a new version for changes.

## License

[MIT](LICENSE). See [third-party notices](THIRD-PARTY-NOTICES) for the inline icons. This is an independent community plugin maintained by [tonyflux](https://github.com/tonyflux), not an official Orca, Lark or Feishu product.
