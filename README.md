# Bot Context Sync

An Orca plugin for people who run Orca bots on more than one computer. It keeps a private Git repository of shared bot context (rules, memory, daily logs) in sync on every computer, links each bot's folder to its role's folder in that repository, records which computer each bot runs on, and gives bots a small MCP server for reading and writing that context.

It works on macOS, Linux and Windows.

## How it works

- **One shared repository.** You create a private Git repository. Each computer clones it to `~/.orca/shared-sync` (configurable) and syncs it in the background: fetch, rebase, push, every 5 minutes by default and whenever you press **Sync Now**.
- **Roles.** Each bot belongs to a role, and a role is a folder in the repository: `bots/<role>/`. The plugin links each bot's folder to its role folder as `<bot folder>/shared` (a symlink, or a junction on Windows). Bots in the same role on different computers therefore read the same rules and write to the same log folder.
- **Devices.** Each computer has a device tag (`hostTag`, the hostname by default). A bot belongs to the computer it runs on. Each computer writes the list of its own bots to `hosts/<hostTag>.json` in the repository, so every computer can show every device's bots. A bot that shows up in this Orca but runs on another computer (for example through a paired Orca) is never linked here.
- **`.host`.** Every bot folder of a role gets a hidden `.host` file naming the device it runs on, so a bot can tell where it is.
- **Writes stay separate.** Each computer writes only its own files: `bots/<role>/memory.<hostTag>.md`, dated logs `bots/<role>/log/YYYY-MM-DD-<hostTag>.md`, its manifest, and any root files you list in `rootLedgers`. That keeps rebases conflict-free in normal use.

## Getting started

1. Create a private Git repository and make sure `git` on this computer can reach it (SSH key or credential helper). It can be empty: the first computer with something to push creates its branch. An existing repository is synced on its default branch, whatever its name.
2. Install the plugin in Orca and open **Settings → Bot Context Sync**.
3. Set **Shared Git Repository URL** (`repoUrl`). Until it is set, the plugin stays idle: it runs no git and writes nothing, no `.host`, links, manifest or MCP copy.
4. Optionally set **Device Tag** (`hostTag`) to a short name such as `laptop` or `desktop`, and keep it the same on that computer from then on.
5. Optionally describe your devices and roles once for every computer in `fleet.json` (below). Without roles, each bot is its own role.
6. Press **Sync Now** in the **Bot Sync** panel, then **Repair Links** to create the `shared` links.

Repeat on each computer with the same `repoUrl` and a different `hostTag`.

Sync commits use your git `user.name` and `user.email`. A computer without them commits as `<hostTag> <<hostTag>@bot-context-sync.invalid>`.

**Existing installs are adopted.** When `repoUrl` is empty but `repoDir` already holds a clone, the clone's `origin` URL is used (read from `.git/config`; nothing is guessed). When `hostTag` is `auto` and `~/.orca/.host` (or a legacy `~/.orca/HOST.md`) already names a device, that tag is kept instead of the hostname. A computer that synced with an earlier version therefore keeps working after the update without new settings.

## The panel

The **Bot Sync** panel shows this device (read from `~/.orca/.host`), the last sync, conflicts, and then **Bots by Role**: one card per role, with one row per device in the order of the `devices` setting, then any other device that has reported. Each row shows the device tag, the bot's display name, and its status:

| Status | Meaning |
| --- | --- |
| `本机` | this device |
| `共享已挂载` / `共享缺失` | the `shared` link is in place / missing |
| `.host 正常` / `.host 缺失` | the `.host` file is in place / missing |
| `HOST.md 待迁移` | a hand-edited legacy `HOST.md` is still there (see below) |
| `未配置` | the device has reported, but has no bot of this role |
| `尚未上报` | the device has not written its manifest yet |
| `名称后缀指向 …` | the bot's `@device` name suffix names another device than the one listing it |

Bot folder names are hidden; turn on **Show folders** to see them.

Commands: **Bot Context Sync: Sync Now**, **Repair Shared Links & .host**, **Remove Stale Shared Links**.

## `fleet.json`: configuration shared by every computer

Put an optional `fleet.json` at the root of the shared repository to configure all computers in one place. Every key is optional; key order is display order.

```json
{
  "devices": {
    "laptop": ["lap", "mbp"],
    "desktop": ["pc"],
    "office": []
  },
  "roles": {
    "assistant": { "label": "Assistant", "keywords": ["Assistant"], "fleet": true },
    "research": { "label": "Research", "keywords": ["Research", "Scholar"] }
  },
  "hosts": {
    "laptop": { "rootLedgers": ["laptop-ledger.md"], "hostDescription": "Laptop, daily work" },
    "desktop": { "rootLedgers": ["desktop-ledger.md"], "hostDescription": "GPU desktop, always on" },
    "office": { "pullOnly": true, "excludeBots": ["Local Only"] }
  }
}
```

- `devices`: device tags in order, each with its name-suffix aliases (same as the `devices` setting). An array of tags also works.
- `roles`: the same format as the `roles` setting.
- `hosts`: per-device values, keyed by device tag: `rootLedgers`, `hostDescription`, `pullOnly`, `excludeBots`.

Plugin settings override `fleet.json`: a setting that is set (non-empty) wins, and `pullOnly` is on when either the setting or the device's entry turns it on. A `fleet.json` that cannot be parsed is ignored and reported under Mount Warnings. The file is read from the local clone, so a change reaches each computer with its next sync.

## Settings

All settings are optional except `repoUrl` on a new install.

| Setting | Default | What it does |
| --- | --- | --- |
| `repoUrl` | empty | Shared Git repository. Empty: the origin of an existing clone in `repoDir`, otherwise the plugin stays idle. |
| `repoDir` | `~/.orca/shared-sync` | Local clone. |
| `hostTag` | `auto` | Device tag: lowercase letters, digits and `-`. `auto` keeps the tag recorded in `~/.orca/.host`, else uses the hostname. |
| `hostDescription` | empty | One line written into `.host` after the device line, e.g. `GPU desktop, always on`. |
| `devices` | empty | Ordered, comma-separated device tags shown as fixed rows under every role, e.g. `laptop, desktop`. An entry can list name-suffix aliases: `desktop=pc\|tower` reads a bot named `…@pc` as `desktop`. |
| `roles` | empty | JSON describing roles (below). Empty: each bot is its own role. |
| `intervalSeconds` | `300` | Background sync interval (30–3600). |
| `pullOnly` | `false` | Never commit or push from this computer, and write no manifest. |
| `rootLedgers` | empty | Comma-separated root-level files this computer commits and pushes (each should have one writer). |
| `excludeBots` | empty | Comma-separated bot-name keywords never linked here and never listed in the manifest. |
| `sshKeyPath` | empty | Private key passed to ssh with `-i` and `IdentitiesOnly=yes`. Empty: ssh config and agent. |
| `gitBinary` | empty | Path to git. Empty: auto-detected. |
| `pruneStaleLinks` | `false` | Also remove stale links when repairing links. |

Changing `repoUrl` after the first clone does not switch repositories: the clone keeps syncing with its own `origin`, and the panel warns that the two differ. To switch, move `repoDir` aside; the next sync clones the new repository.

### `roles`

A JSON object. Each key is a role id, which is also its folder name under `bots/` (letters, digits, `.`, `_`, `-`). Each value gives a label and the keywords that place a bot in that role. Key order is the order of the cards in the panel.

```json
{
  "assistant": { "label": "Assistant", "keywords": ["Assistant", "Helper"], "fleet": true },
  "research": { "label": "Research", "keywords": ["Research"] },
  "writer": ["Writer", "Editor"]
}
```

- A bot belongs to the first role with a keyword in its display name (case-insensitive). Bots that match no role are left alone.
- `"fleet": true` also links that role's bots to the whole `bots/` folder as `shared-fleet`. Use it for a coordinator that reads every role.
- The short form `"writer": ["Writer", "Editor"]` is a keyword list with the id as label.
- Without `roles`, each bot is its own role, named after its display name without a trailing `@device` suffix, so `Writer@laptop` and `Writer@desktop` share the role `Writer`.

### Which device a bot belongs to

A bot in this Orca belongs to another device when that device's manifest lists the bot's id. Bot ids are unique, so two different bots with the same display name on two computers each stay on their own computer. Manifests written by early versions of the plugin carry no ids; for those, a matching display name places the bot on that device unless its `@device` suffix names this one. Otherwise, a suffix that names a configured device that has not reported yet places the bot there for now (shown `尚未上报`, not linked here). Everything else belongs to this device.

The `shared` link of a bot placed on another device is removed automatically, except when only a display name placed it there; such a link is left in place and listed under Mount Warnings.

## What gets pushed

A sync stages files by explicit path, never `git add -A`, and commits only:

- `bots/<role>/log/**`
- `bots/<role>/memory.<hostTag>.md`
- `hosts/<hostTag>.json` (written only when this device's bots or their link state change)
- the files listed in `rootLedgers`

Everything else (rules, skills, other devices' files) is pulled but never pushed automatically; commit those by hand.

**Secret check.** Before committing, the added lines are checked for GitHub tokens (`ghp_…`, `github_pat_…`), `sk-…` API keys (long, random-looking), Slack tokens (`xox…-`), private key blocks and `orca://pair?` links. A file with a match is held back: the sync names the file and line, commits the other files, and keeps pulling. Remove the match and the next sync commits the file. Other token formats are not detected.

**File names.** A file whose name Windows cannot check out (one containing `< > : " | ? * \`, ending in a dot or space, or named like `NUL` or `COM1`) is never pushed, so it cannot stop the Windows computers from syncing; the panel lists it under Sync Warnings so you can rename it. If such a path reached the repository anyway (from an older version, or a commit by hand), a Windows computer skips it: the file stays in the repository and on the other computers, everything else keeps syncing, and the panel lists the skipped paths. This needs Git 2.42 or newer on that computer; once the path is renamed, the computer goes back to a full checkout. Don't commit by hand in the sync folder while paths are skipped: git leaves them out of such a commit, and the sync then refuses to push it.

**Conflicts.** A rebase conflict is saved as `<file>.conflict-<hostTag>-<time>.md` next to the file, a `conflict-backup/<hostTag>-<time>` branch is kept for 30 days, and syncing continues. A rebase that fails for another reason (a timeout, an untracked file in the way) is aborted and reported; local commits are kept and nothing is reset.

The plugin runs git with its own config file (`<repoDir>/../git-sync.gitconfig`), which includes your `~/.gitconfig` for your name, email and credentials, and turns on rebase with autostash.

## Giving bots the MCP tools

The plugin ships a dependency-free MCP server (`src/mcp-server.mjs`) with four tools:

- `get_host_identity`: the device tag, the `.host` text, the repository folder, the role folders, pull-only mode, and the files this device may write.
- `read_role_context`: a role's `rules.md`, every device's `memory.<hostTag>.md`, and recent logs.
- `append_role_log`: append a note to this device's log for today.
- `update_host_memory`: append to or replace this device's memory file for a role.

The writing tools write only into a role folder that exists (`get_host_identity` lists them), and only after the first clone. They refuse role names that Windows cannot hold and text that looks like a secret.

Orca names the installed plugin folder by content hash, so bots cannot point at it directly. Once a shared repository is set, the plugin copies the server to `~/.orca/scripts/bot-context-sync/mcp-server.mjs` on start, only when the bytes differ. Give a bot the tools once, from a terminal on that computer:

```sh
# macOS / Linux
orca bot tools add "node $HOME/.orca/scripts/bot-context-sync/mcp-server.mjs" --name bot-context-sync --bot "<bot name>"

# Windows (forward slashes work)
orca bot tools add "node C:/Users/<you>/.orca/scripts/bot-context-sync/mcp-server.mjs" --name bot-context-sync --bot "<bot name>"
```

`orca bot tools --bot "<bot name>"` then lists `bot-context-sync` under the bot's own tools. Plugin updates refresh the copy in place, so the command never changes. Agents that Orca launches also get `BOT_SYNC_HOST`, `BOT_SYNC_DIR` and `BOT_SYNC_PULL_ONLY` in their environment.

## `.host` and legacy `HOST.md`

`.host` starts with `当前设备：<hostTag>（<hostDescription>）` and `hostTag: <hostTag>`, followed by the files this device writes. Once a shared repository is set, the plugin writes `~/.orca/.host` and the `.host` of every role bot that runs on this device, linked or not, on start and after every sync, only when the text differs; on macOS and Linux the bot copies are symlinks to `~/.orca/.host`.

Earlier versions wrote a visible `HOST.md`. It is removed when it is generated text; a `HOST.md` you edited is kept, shown as `HOST.md 待迁移`, and listed under Mount Warnings. Neither file belongs in Git: add `.host` and `HOST.md` to `.gitignore` in any repository that contains bot folders.

## Stale links

**Remove Stale Shared Links** (or `pruneStaleLinks` during repair) removes `shared` and `shared-fleet` links that point into the repository from folders of bots that were removed or no longer match a role. Links in folders of bots that run on another device, or are excluded, are removed automatically. Only links are removed; real folders are never touched.

## Troubleshooting

- **Windows and SSH.** The plugin fills in `ProgramData`, `SystemRoot`, `USERPROFILE`/`HOME` and related variables before running git, because Windows OpenSSH exits silently without them. Git and ssh errors appear in the sync status and the plugin log (`orca plugin logs`).
- **Which ssh.** When nothing else chooses an ssh, the plugin uses the system one in batch mode (Windows OpenSSH on Windows, so keys in the Windows ssh agent work). `core.sshCommand` in your git config, or `GIT_SSH_COMMAND` / `GIT_SSH` in Orca's environment, is used as is; setting `sshKeyPath` always uses the plugin's ssh with that key.
- **Broken clone.** Clones go through `<repoDir>.clone-tmp`. A half-cloned repository is replaced after a fresh clone succeeds and kept as `<repoDir>.broken-<time>`. If the old folder cannot be moved aside (on Windows, a program may have a file open in it), the fresh clone is kept and the next sync tries the swap again without cloning.
- **Credentials in the URL.** A `repoUrl` such as `https://user:token@host/repo.git` works, but the token is hidden in the panel, the plugin log and stored state. A credential helper is the better place for it.

## Development

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

`orca plugin check` runs the worker on this computer against a stand-in host. The worker recognizes the check (Orca sets `ORCA_PLUGIN_CHECK_PANELS`; `ORCA_PLUGIN_CHECK=1` also works) and then runs no git and changes no file, so checking the plugin on a computer that uses it leaves its Orca folders alone.

## License

MIT, see [LICENSE](LICENSE).
