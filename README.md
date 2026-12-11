# Bot Context Sync

An Orca plugin for people who run Orca bots on more than one computer. It keeps a private Git repository of shared bot context (rules, memory, daily logs) in sync on every computer, links each bot's folder to its role's folder in that repository, records which computer each bot runs on, and gives bots a small MCP server for reading and writing that context.

It works on macOS, Linux and Windows.

Current version: **0.0.4**. See the [release notes](RELEASE-NOTES.md) for host identity migration and local avatar generation.

## How it works

- **One shared repository.** You create a private Git repository. Each computer clones it to `~/.orca/shared-sync` (configurable) and syncs it in the background: fetch, rebase, push, every 5 minutes by default and whenever you press **Sync Now**.
- **Roles.** Each bot belongs to a role, and a role is a folder in the repository: `bots/<role>/`. The plugin links each bot's folder to its role folder as `<bot folder>/shared` (a symlink, or a junction on Windows). Bots in the same role on different computers therefore read the same rules and write to the same log folder.
- **Devices.** Each computer has a device tag (`hostTag`, the hostname by default). A bot belongs to the computer it runs on. Each computer writes the list of its own bots to `hosts/<hostTag>.json` in the repository, so every computer can show every device's bots. A bot that shows up in this Orca but runs on another computer (for example through a paired Orca) is never linked here.
- **`.host`.** Local role bots can read `.host/identity.md` to tell which device they run on.
- **Writes stay separate.** Computers sync their own memory, manifests and configured ledgers, dated logs, and the two shared PNG asset paths described below. Generated avatars stay local.

## Getting started

1. Create a private Git repository and make sure `git` on this computer can reach it (SSH key or credential helper). It can be empty: the first computer with something to push creates its branch. An existing repository is synced on its default branch, whatever its name.
2. Install the plugin in Orca and open **Settings → Bot Context Sync**.
3. Set **Shared Git Repository URL** (`repoUrl`). Until it is set, the plugin stays idle: it runs no git and writes nothing, no `.host`, links, manifest or MCP copy.
4. Optionally set **Device Tag** (`hostTag`) to a short name such as `laptop` or `desktop`, and keep it the same on that computer from then on.
5. Optionally describe your devices and roles once for every computer in `fleet.json` (below). Without roles, each bot is its own role.
6. Press **Sync Now** in **Bot Sync**. Existing local bots whose role folders are already present get `shared` and `.host` automatically. For a legacy role with no shared directory yet, use **Repair Links** from a writable device.

Repeat on each computer with the same `repoUrl` and a different `hostTag`.

Sync commits use your git `user.name` and `user.email`. A computer without them commits as `<hostTag> <<hostTag>@bot-context-sync.invalid>`.

**Existing installs are adopted.** When `repoUrl` is empty but `repoDir` already holds a clone, the clone's `origin` URL is used (read from `.git/config`; nothing is guessed). When `hostTag` is `auto` and `~/.orca/.host/identity.md` or an older identity file already names a device, that tag is kept instead of the hostname. A computer that synced with an earlier version therefore keeps working after the update without new settings.

## The panel

The **Bot Sync** panel shows this device (read from `~/.orca/.host/identity.md` or an older identity file), the last sync, conflicts, and then **Bots by Role**: one card per role, with one row per device in the order of the `devices` setting, then any other device that has reported. Each row shows the device tag, the bot's display name, and its status:

| Status | Meaning |
| --- | --- |
| `本机` | this device |
| `共享已挂载` / `共享缺失` | the `shared` link is in place / missing |
| `.host 正常` / `.host 缺失` | the hidden host identity is readable / missing |
| `HOST.md 待迁移` | a hand-edited legacy `HOST.md` is still there (see below) |
| `待在本机创建` | this role targets the local device, but no matching local bot exists |
| `待主人确认` | a **Deploy** proposal for this device waits for you to press Create bot (see below) |
| `未配置` | the device has reported, but no bot is configured for this role |
| `尚未上报` | the device has not written its manifest yet |
| `名称后缀指向 …` | the bot's `@device` name suffix names another device than the one listing it |

Bot folder names are hidden; turn on **Show folders** to see them. The local sync folder is folded under **Local folder** in Repository Status.

A role with no bot on this device shows **Deploy to this device** on its card (see [Deploy a role to this device](#deploy-a-role-to-this-device)).

Commands: **Bot Context Sync: Sync Now**, **Repair Shared Links & .host**, **Remove Stale Shared Links**.

## `fleet.json`: configuration shared by every computer

Put an optional `fleet.json` at the root of the shared repository to configure all computers in one place. Every key is optional; key order is display order.

```json
{
  "devices": {
    "laptop": ["mbp"],
    "desktop": ["pc"],
    "backup": ["backup"],
    "office": []
  },
  "roles": {
    "assistant": { "label": "Assistant", "keywords": ["Assistant"], "fleet": true },
    "research": {
      "label": "Research",
      "keywords": ["Research", "Scholar"],
      "purpose": "Review and summarize research notes.",
      "watches": "The shared reading list",
      "does": "Flags new sources by topic",
      "reports": "A short summary in the owner chat",
      "desiredOn": ["laptop", "desktop", "backup"],
      "defaultAgentByHost": { "laptop": "codex", "desktop": "codex", "backup": "claude" }
    }
  },
  "hosts": {
    "laptop": { "rootLedgers": ["laptop-ledger.md"], "hostDescription": "Laptop, daily work" },
    "desktop": { "hostDescription": "GPU desktop, always on" },
    "backup": { "hostDescription": "Backup desktop" },
    "office": { "pullOnly": true, "excludeBots": ["Local Only"] }
  }
}
```

- `devices`: device tags in order, each with its name-suffix aliases (same as the `devices` setting). An array of tags also works.
- `roles`: the same format as the `roles` setting.
- `hosts`: per-device values, keyed by device tag: `rootLedgers`, `hostDescription`, `pullOnly`, `excludeBots`, and an optional `logo` path (see below).

Plugin settings override `fleet.json`: a setting that is set (non-empty) wins, and `pullOnly` is on when either the setting or the device's entry turns it on. A `fleet.json` that cannot be parsed is ignored and reported under Mount Warnings. The file is read from the local clone, so a change reaches each computer with its next sync.

## Declare a role and deploy it

1. On a writable device with an initialized shared clone and no local `roles` override, open **Add Role**. Enter a cross-platform ID, a label, one or more keywords, and a one-line purpose. `watches`, `does`, `reports`, and per-device default agent IDs are optional metadata. Hosts from the configured device list, `fleet.json` devices/hosts, and this device are selectable; known pull-only hosts are not selected by default. Set `pullOnly` per device in the shared fleet if other devices should know about it.
2. **Declare & Sync** writes `fleet.json` and initializes only absent rules, targeted memory, log README and skills README files. It publishes a single scoped commit, not the normal sync batch. Any staged change, dirty `fleet.json`, diverged checkout, existing role ID, or unsafe path stops the operation. Run **Sync Now** first if the clone has no upstream yet. Unrelated unstaged files stay untouched. If transport fails after the local commit, retry the unchanged form; it verifies the existing commit and sends exactly that commit. If the remote changed in the meantime, inspect and reconcile the local declaration manually; regular sync will not automatically rebase a divergent pending declaration.
3. After a pull, missing targeted local roles show **待在本机创建**, with one aggregate notification for newly missing roles. Notifications are remembered across worker reloads. On this device, press **Deploy to this device** on the role card (next section). For the other targeted devices, **Send to missing targets** checks the reachable bot roster for each target and requests only missing roles. It does not create a bot. **Delivered** means the secretary got a handoff, not that a card is already visible or a bot was created. Offline targets can pull later and deploy locally; configuration/permission errors require attention. When delivery is unconfirmed, check the secretary chat before trying again.
4. To enable handoffs (and one-click Deploy), configure **Creation Card Sender Terminal** to the live `term_…` handle of your own dedicated local Orca terminal (for example, print `$ORCA_TERMINAL_HANDLE` in that terminal) and **Creation Card Routes** to local settings JSON. This is explicit sender authorization, not a search for a pane to speak as. Use the bot ID from `orca bot list --json`; for a paired Orca server use the saved server selector shown by Orca. For example, from the laptop:

   ```json
   {
     "laptop": { "secretary": "laptop-secretary-id" },
     "desktop": { "server": "desktop-server", "secretary": "desktop-secretary-id" },
     "backup": { "server": "backup-server", "secretary": "backup-secretary-id" }
   }
   ```

   These settings are not shared. Each device omits `server` for its own local route and sets its own sender. No paired-client or SSH route is guessed. If `orca` is not available to the worker or Orca cannot authorize the sender or remote bot, copy the offer command and run it **from the receiving secretary's bot chat**, or ask that secretary to run it. The documented `bot create --offer` command creates nothing until an owner accepts the card. The handoff uses only a strict role ID, device tag, and fixed purpose; free-text fleet metadata is not put into agent prompts. Review the declaration and edit the offer if needed. Orca's offer CLI does not select an agent, so `defaultAgentByHost` is advisory; set the agent in Orca rather than relying on the handoff.

The plugin still uses its existing `trusted-worker` approval (settings, storage and notifications); there are no new host API capabilities or contributed commands. The explicitly clicked handoff uses the official CLI and the configured terminal, subject to Orca's own routing and permissions.

## Deploy a role to this device

Every configured role that has no bot on this device shows **Deploy to this device** on its card, with the name it proposes: `<persona>@<device>`, after the role's label (for example `Analyst@laptop`), or after the role ID when a name after the label would not map back to the role (the label contains `@`, is too long for Orca's 64-character names, or another role would claim it).

1. **Deploy to this device** writes the proposal to `~/.orca/scripts/bot-context-sync/offers/`: the name, and the SOUL lines from the role declaration (`purpose`, `watches`, `does`, `reports`; a role declared without a purpose gets a fixed first line that names it). On a writable device it also creates the role's folder in the shared repository when it is missing.
2. With **Creation Card Routes** and **Creation Card Sender Terminal** set for this device, the plugin hands this device's secretary one fixed command, in a new chat:

   ```sh
   node "<home>/.orca/scripts/bot-context-sync/propose-bot.mjs" <role-id> <token>
   ```

   Without a route, the role card shows that command; paste it into any bot's chat on this device, for example your secretary's. The secretary runs it from its own chat. The script passes the proposal to Orca's `orca bot create --offer` as plain arguments (no shell), so the declaration's text never becomes a command or an instruction to the secretary.
3. Orca shows you a **Create bot** card in that chat. Nothing is created until you press Create bot; you can edit the card first. Keep the proposed name: if you change it, the bot is linked only when the new name still belongs to the role (see [`roles`](#roles) for how names map to roles).
4. As soon as the bot exists, the plugin links `shared` (a junction on Windows, a symlink elsewhere) and mounts `.host`, as for any local role bot, and the role card shows the new bot with its status. A notification says whether linking worked. If it failed (for example a real `shared` folder is already there), the bot is listed with `共享缺失` and the reason is under Mount Warnings; fix it and press **Repair Links**.

While a proposal waits, the local row shows `待主人确认` and the card tells where it is: handed to the secretary, waiting for the command, card shown, or refused by Orca (for example because the name is taken). Pressing Deploy again sends nothing. Each command asks Orca at most once, whatever the outcome, even when two bots run it. **Resend offer** (or **Try again** after a refusal) makes a new proposal, and the older command then does nothing, unless a bot is already running it (as with Cancel below, that card may still appear); a proposal handed to the secretary is sent again only after two minutes. **Cancel** withdraws the proposal, so its command does nothing from then on. Orca cannot take back a card: one already shown stays in the chat until you dismiss it, and if a bot was already running the command, Orca may still show its card (Cancel says so). Nothing is created unless you press Create bot. A proposal is dropped when no bot of its role answered within a day, or when the role's declaration changes (its label, keywords or SOUL lines) so that the proposal no longer matches it; Deploy then proposes the current one.

Instead of a Deploy button the card says why, when a bot with the proposed name already exists here but is not this role's bot (excluded, or counted as another device's), when the name matches **Bots Excluded on This Device**, or on a pull-only device that has not pulled the role's folder yet. When Orca already lists a bot with the proposed name, Deploy says so and proposes nothing. A role excluded on this device shows no Deploy at all.

Known limits:

- Orca's plugin API cannot create a bot, and Orca lets only a bot propose one, from its own chat (`orca bot create --offer` answers "Run this from a bot's chat" anywhere else). Creating a bot always takes your Create bot press; the plugin never bypasses it.
- One-click Deploy needs a local secretary route and a live sender terminal. The secretary needs `node` and `orca` in its shell.
- The bot that runs the command must be able to write to `~/.orca/scripts/bot-context-sync/offers/`, where each command records that it ran. If it cannot, it says so and proposes nothing.
- Deploy does not choose the bot's agent. Newer Orca versions accept `--agent` on `orca bot create --offer`, but this plugin still supports versions without it, so `defaultAgentByHost` stays advisory: set the agent in Orca.
- The plugin finds the new bot in `~/.orca/bots`, as it finds every bot.

## Settings

All settings are optional except `repoUrl` on a new install.

| Setting | Default | What it does |
| --- | --- | --- |
| `repoUrl` | empty | Shared Git repository. Empty: the origin of an existing clone in `repoDir`, otherwise the plugin stays idle. |
| `repoDir` | `~/.orca/shared-sync` | Local clone. |
| `hostTag` | `auto` | Device tag: lowercase letters, digits and `-`. `auto` keeps the tag recorded in the local host identity, else uses the hostname. |
| `hostDescription` | empty | One line written into the generated `.host/identity.md` after the device tag. |
| `devices` | empty | Ordered, comma-separated device tags shown as fixed rows under every role, e.g. `laptop, desktop`. An entry can list name-suffix aliases: `desktop=pc\|tower` reads a bot named `…@pc` as `desktop`. |
| `roles` | empty | JSON describing roles (below). Empty: each bot is its own role. |
| `intervalSeconds` | `300` | Background sync interval (30–3600). |
| `pullOnly` | `false` | Never commit or push from this computer, and write no manifest. |
| `failoverEnabled` | `false` | Opt in to local Slack automation failover; ordinary context sync is independent. |
| `priorityOrder` | empty | Comma-separated host tags, highest priority first, e.g. `laptop, desktop, backup`. |
| `failoverAutomationPrefix` | `Slack｜` | Exact name prefix for controlled Slack message automations; empty is refused. |
| `peerProbeIntervalSeconds` | `30` | Direct peer probe / heartbeat cycle, integer 1–3600 seconds. |
| `failoverThreshold` | `3` | Consecutive unreachable cycles before fetching public heartbeats, integer 1–100. |
| `publicHeartbeatTtlSeconds` | `180` | Maximum fresh heartbeat age, integer 1–86400 seconds. |
| `peerHostMap` | empty | Local JSON host/address overrides; otherwise use saved paired environments. |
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

- A bot named exactly for a provisioned role ID (optionally followed by `@device`) belongs to that role. Otherwise the first keyword match in its display name wins (case-insensitive). Bots that match no role are left alone.
- `"fleet": true` also links that role's bots to the whole `bots/` folder as `shared-fleet`. Use it for a coordinator that reads every role.
- The short form `"writer": ["Writer", "Editor"]` is a keyword list with the id as label.
- Without `roles`, each bot is its own role, named after its display name without a trailing `@device` suffix, so `Writer@laptop` and `Writer@desktop` share the role `Writer`.

### Which device a bot belongs to

A bot in this Orca belongs to another device when that device's manifest lists the bot's id. Bot ids are unique, so two different bots with the same display name on two computers each stay on their own computer. Manifests written by early versions of the plugin carry no ids; for those, a matching display name places the bot on that device unless its `@device` suffix names this one. Otherwise, a suffix that names a configured device that has not reported yet places the bot there for now (shown `尚未上报`, not linked here). Everything else belongs to this device.

The automatic pass leaves excluded and paired bots untouched. A stale link is listed under Mount Warnings; use the explicit link maintenance commands if it should be removed.

## What gets pushed

A sync stages files by explicit path, never `git add -A`, and commits only:

- `bots/<role>/log/**`
- `bots/<role>/memory.<hostTag>.md`
- `hosts/<hostTag>.json` (written only when this device's bots or their link state change)
- the files listed in `rootLedgers`
- regular, validated PNGs at `bots/<role>/avatar.png` and `hosts/logos/<name>.png` (no nested asset folders)

Everything else (rules, skills, other devices' files) is pulled but never pushed by a regular sync. **Add Role** is the only one-shot exception for its explicit declaration and newly initialized skeleton files.

**Secret check.** Before committing, the added lines are checked for GitHub tokens (`ghp_…`, `github_pat_…`), `sk-…` API keys (long, random-looking), Slack tokens (`xox…-`), private key blocks and `orca://pair?` links. A file with a match is held back: the sync names the file and line, commits the other files, and keeps pulling. Remove the match and the next sync commits the file. Other token formats are not detected.

**File names.** A file whose name Windows cannot check out (one containing `< > : " | ? * `, ending in a dot or space, or named like `NUL` or `COM1`) is never pushed, so it cannot stop the Windows computers from syncing; the panel lists it under Sync Warnings so you can rename it. If such a path reached the repository anyway (from an older version, or a commit by hand), a Windows computer skips it: the file stays in the repository and on the other computers, everything else keeps syncing, and the panel lists the skipped paths. This needs Git 2.42 or newer on that computer; once the path is renamed, the computer goes back to a full checkout. Don't commit by hand in the sync folder while paths are skipped: git leaves them out of such a commit, and the sync then refuses to push it.

**Conflicts.** A rebase conflict is saved as `<file>.conflict-<hostTag>-<time>.md` next to the file, a `conflict-backup/<hostTag>-<time>` branch is kept for 30 days, and syncing continues. A rebase that fails for another reason (a timeout, an untracked file in the way) is aborted and reported; local commits are kept and nothing is reset.

The plugin runs git with its own config file (`<repoDir>/../git-sync.gitconfig`), which includes your `~/.gitconfig` for your name, email and credentials, and turns on rebase with autostash.

## Giving bots the MCP tools

The plugin ships a dependency-free MCP server (`src/mcp-server.mjs`) with four tools:

- `get_host_identity`: the device tag, the `.host/identity.md` text (or compatible older identity), the repository folder, the role folders, pull-only mode, and the files this device may write.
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

`.host/identity.md` starts with `当前设备：<hostTag>（<hostDescription>）` and `hostTag: <hostTag>`, followed by the files this device writes. A valid new identity takes precedence over the old `.host` file and `HOST.md`. The plugin mounts the local `.host` directory into role bots using a directory symlink on macOS and Linux or a directory junction on Windows (no symlink privilege needed for junctions). User directories, hand-written bot files, and unrelated links stay in place. Old generated bot copies whose bytes differ from the host identity are kept as per-bot `.host/identity.md` files. If a bot copy names a different device, the reader uses the root identity and Bot Sync warns about the mismatch. Matching bot identities retain their own text.

**Rolling upgrade:** update the plugin on each device independently, then Sync Now or Repair Links. The device's old `.host` file is moved byte-for-byte into `.host/identity.md`. A `.host.bot-context-sync-migration` backup is readable during the transition and the next pass completes an interrupted move; do not delete it until the identity is back. A conflict with an existing identity or unrelated backup stops migration without replacing either. If a bot link cannot be made, the root identity remains readable and the next pass retries. Older plugin binaries on the same device cannot read the new directory layout. Before a downgrade, back up the directory (including `logo.png`), restore `identity.md` as the old root `.host` regular file, and restore any bot link or file expected by that version. Do not recursively delete or move through a bot junction to do this.

Earlier versions wrote a visible `HOST.md`. A generated one is removed only after a valid hidden identity for this device is available. A hand-edited file, a needed fallback, or a root file that still has bot links is kept and listed under Mount Warnings. Keep `.host`, `HOST.md`, migration backups and local avatar files out of any repository that contains bot profiles.

### Local bot avatars

1. Put a public base image in the shared clone at `bots/<role>/avatar.png`. For a badge, set a local `.host/logo.png` or point the shared `fleet.json` at a public asset, for example `{"hosts":{"host-demo":{"logo":"hosts/logos/host-demo.png"}}}`. Use the exact device tag as the `hosts` key. The plugin copies the registered badge only if the local logo is missing; it never refreshes that copy automatically. Replace it locally or remove it to copy the current registered version on the next sync. Absolute paths, traversal, symlinks and unsafe path components are rejected.
2. Sync Now or Repair Links. The plugin writes a 512×512 PNG to the bot profile's `avatar.png`. Without a badge it fits the base image on a transparent canvas. PNG support: non-interlaced 8-bit RGBA, RGB, grayscale and grayscale+alpha, and 1/2/4/8-bit indexed color, including `tRNS`. Animated PNG, 16-bit samples and interlace are unsupported. Inputs are limited to 8 MiB each, 4,194,304 pixels and 4096 pixels per side. The plugin checks PNG checksums and bounds decompression. Bad assets leave any previous avatar in place and do not stop ordinary sync.
3. The role card reports generated, skipped, invalid, existing, or not generated. Enable **Show folders** to see the local file path. Select the PNG manually using Orca's own avatar picker; the plugin does not change the avatar setting. It never changes `shared/avatar.png`.

An avatar is managed only when its digest matches the plugin's local `.bot-context-sync-avatar.json` record. If you replace it by hand, the plugin will leave it alone; if you delete it and the inputs are valid, it is regenerated. Never add this state file, the bot profile's `avatar.png`, or any `.host` files to the shared clone. Only the two shared asset paths above sync automatically; use them for public artwork, not private photos or metadata. Sync checks the mode and PNG bytes in the outgoing Git commits, not just files on disk. Invalid assets or private identity files in unpublished history block the push, even if a later commit removed or fixed them. Ordinary deletions of shared assets are allowed. Conflicting shared PNG edits retain the local Git commit for manual resolution rather than writing a broken conflict image.

Sync verifies at most 64 distinct PNG blobs and 32 MiB of PNG data per push, and up to 8 MiB of Git path records. For a large import, publish the shared repository before adding artwork and wait for each batch to sync before adding the next. If unpublished history already exceeds a limit, retrying the same history will not help. Keep the original clone and its local data as a backup. Start with a clean clone of the remote (or initialize the empty remote without artwork), then reapply the intended public changes as separate batches. Do not force-push or remove the original clone to recover.

## Stale links

**Remove Stale Shared Links** (or `pruneStaleLinks` during repair) removes `shared` and `shared-fleet` links that point into the repository from folders of bots that were removed or no longer match a role. Explicit repair can replace a wrong link already managed by this repository; mismatched or unmanaged paths are only reported by automatic linking. Only recognized links are removed during explicit maintenance; real folders are never touched.

## Optional priority failover for Slack message automations

Failover is **off by default**. With `failoverEnabled: false`, the plugin does not probe peers, publish election heartbeats or take control of new automations. A durable obligation from an earlier enabled session is still recovered by disabling those recorded entries, unless this host is excluded. Existing Markdown sync continues as before. Configure the same `priorityOrder` on participating machines, for example `laptop, desktop, backup`, and initialize the shared clone with **Sync Now** before enabling failover. The clone must track an existing `origin` branch. No central server is required.

Priority tags are trimmed and lowercased, unique, 1–40 letters/digits/hyphens, with an alphanumeric first and last character. Empty entries, duplicates, paths, more than 32 tags, and a local tag absent from the list suppress leadership with a panel error. The local `hostTag` also receives Unicode compatibility normalization. `ant` and `pullOnly: true` never become leader, probe peers, enter failover Git (including its lock/fetch), or edit any automation, including disable and restart cleanup. Ordinary pull-only context synchronization still works. A retained recovery obligation is reported for manual resolution while excluded; it is not silently cleared. Leave known pull-only devices out of the priority list; a lower node cannot infer another machine's local pull-only setting. `ant` is always excluded from eligible priorities.

The highest eligible local host starts as `leader`. Every other participant probes only the earlier eligible hosts, concurrently, with a 1.5-second TCP timeout on their Orca port. One reachable higher host immediately produces `standby` and resets the failed-cycle counter. Three consecutive all-unreachable cycles (the default) are required before a fresh Git check. With 30-second cycles, that is three samples roughly 60–90 seconds after a failure, depending on its timing; a successful sample between failures resets the count. Manual sync cannot accelerate this counter.

At the threshold and on subsequent failed cycles, the plugin fetches the tracked remote branch and reads every higher host's `.heartbeat/<host>.json` from that fetched commit, never from the working copy or an earlier cached tip. A heartbeat within the 180-second default TTL produces `partition-standby`. Only successfully confirmed missing or expired heartbeats permit `failover-leader`. Fetch/authentication/network errors, unreadable blobs, invalid timestamps or host tags, and timestamps over 30 seconds in the future suppress promotion. A timestamp up to 30 seconds ahead is treated as fresh until its TTL expires. A local backward clock step suppresses leadership for that evaluation. Keep clocks synchronized; choose a TTL comfortably longer than the heartbeat interval and expected scheduling/Git delays. TTL and the failed-cycle threshold are independent gates, so a fresh heartbeat may suppress takeover well after the third failure.

The address override is local JSON:

```json
{
  "laptop": { "hostname": "laptop.example", "port": 6768 },
  "desktop": { "hostname": "desktop.example" }
}
```

Use an actual paired/Tailscale hostname or address in your own settings. `port` is optional, default 6768. Without an override, the plugin calls `orca environment list --json`, matches the normalized saved environment `name` to the priority tag, and uses its preferred supported `endpoints[].endpoint` URL (then other supported endpoints). This command reads only the local pairing store and accepts no environment-routing flag. Duplicate matching names, unknown endpoints or missing addresses suppress promotion until corrected. Endpoint credentials are refused; addresses and pairing data never enter the heartbeat or MCP output. A successful TCP connect proves that the configured port accepts connections, not application-level health; check the mapping carefully.

Only local bot automations whose names start with `failoverAutomationPrefix` (default `Slack｜`) are controlled. A comma-separated setting is a list of literal prefixes; a value with no comma keeps its spaces. Each task must be non-empty and have exclusively `on` triggers with `source: "slack"` and `event: "message"`, no one-shot trigger, no cron, and explicit public CLI `rrule: null` and `dtstart: null` (missing or any other value is not taken over). The list must contain exactly one `items[].selector.kind: "self"` for that id, with `executionTargetType: "local"`, `executionTargetId: "local"` and `schedulerOwner: "local_host_service"`. `bot.botId` must occur once in `orca bot list` with no `server`, `client` or `onClient` placement. Scheduled tasks, cron, mentions, reactions, other events, mixed triggers, SSH/paired targets, duplicate ids and unknown ownership are excluded. Empty prefixes are invalid. The plugin uses argv calls to `orca bot list --environment local --json`, `orca automations list --environment local --json` and `orca automations edit <id> --enabled|--disabled --environment local --json`, removing inherited remote pairing and agent environment selectors first. It never invokes an automation run or posts to Slack. Checking that roster is a local owner fence, not cross-machine fencing.

A host with higher-priority peers rechecks their heartbeats and publishes its own before enabling. The highest-priority host enables first and publishes only after that enable is confirmed. A machine that enabled the Slack tasks remembers across later ticks that it still holds them while it waits for a valid enable confirmation. An expired heartbeat, a missing heartbeat, or a failed heartbeat read is not that confirmation, and those ticks do not disable the tasks just because the desired role is already standby. After the recovered host's enable is confirmed, the holding machine disables on its next probe. The ordinary fixture measured 30 seconds of overlap at the default probe interval, with duplicate replies possible; failures or delays can extend that overlap. This process does not run before a Slack message or an automation execution. Failed publication never enables a new entry for a host that still has higher-priority peers. An enable failure attempts rollback and leaves the **desired role** visible with `automationStatus: error` and `activeLeader: null`. Applied local enable/disable commands confirm only this instance's state, not remote execution. Failed list/edit operations retry with 60-second exponential backoff capped at five minutes.

The plugin's local storage key `failover.ledger.v1` records managed IDs, their prefix scopes, local bot ids, and pending enable/disable obligations outside the shared repository. Enable intent is persisted before issuing the CLI edit. Configuration changes, restart (even default-off), and unload use the same pure-Slack guard as a normal tick. A matching local Slack message obligation is still disabled to settle it. If any ledger entry points at a schedule, cron, once, other or mixed event, a missing or ambiguous field, an unknown or mismatched bot, or a task that is no longer listed, recovery does not edit that task, does not forget the entry, and does not start a new takeover. A failed cleanup keeps the ledger and reports an error. A default-off installation with no ledger never lists or edits automations. Observed entries that were already enabled are recorded but are not claimed as this instance's enable ownership.

Unload immediately invalidates the published snapshot, stops new cycles, and waits up to 30 seconds for pending work and cleanup. An enable acknowledged later is still compensated while the process survives; the next activation in that process waits for the old controller to settle. Default-off recovery failures receive bounded periodic retries. Hard process termination cannot recall a command already accepted externally: the persisted intent allows a later eligible startup to retry cleanup, but an externally delayed command can still outlive a restart check. Excluded ant/pull-only hosts retain the obligation without any automation edit or failover Git operation.

Leaders publish small `{ "hostTag": "laptop", "timestamp": "2026-12-01T12:00:00.000Z" }` heartbeats each probe cycle and after regular sync. The worker serializes heartbeat Git work with context/declaration sync and shares its repository lock. Heartbeat commits use a temporary index based on the fetched remote tree, changing only that host's JSON, leaving the working tree, real index, local HEAD and Markdown untouched. A branch-level publication race gets one fresh-fetch retry (two attempts maximum), including a renewed higher-heartbeat check. Failed publication is reported; the desired leader retreats to `partition-standby` and attempts to disable its controlled entries. Configuration changes/unload fence pending callbacks before further commands; no new heartbeat is scheduled after demotion, disablement or exclusion. Slow CLI/Git operations can delay a cycle.

**This is priority and heartbeat failure detection, not a distributed lock.** Asynchronous networks, host suspension, clock skew, automation API failures and non-atomic enable/disable calls can still leave both automations enabled. The 30-second overlap measured in the ordinary fixture is not a hard upper bound under failures, delayed commands or suspended processes, and duplicate replies remain possible. A holding machine does not turn its tasks off until a later tick sees a fresh heartbeat confirming that enable. An expired heartbeat, a missing heartbeat, or a failed heartbeat read is not that confirmation, and those ticks keep the standby enabled. This process does not run before a Slack message or an automation execution. There is no fencing token. The local bot-roster check does not fence another machine. These notes are not a type-check result.

The panel/status bar distinguish the desired role from confirmed local `activeLeader`, with higher-peer observations and CLI/sync errors. The read-only MCP tool `get_active_leader` reads the same sanitized, versioned worker snapshot from `~/.orca/scripts/bot-context-sync/failover-state.json` (`BOT_SYNC_FAILOVER_STATE` overrides the path). The launch hook supplies the current host, pull-only flag, enabled flag, priority order and configuration identity through `BOT_SYNC_*` environment variables. The MCP process validates these against the snapshot, as well as lifecycle, candidate ordering/observations, role consistency and freshness (three probe intervals, at least 60 seconds). Existing agents with outdated launch configuration must relaunch before trusting a new configuration.

Missing, stale, excluded, disabled, malformed or contradictory snapshots return `status: "uncertain"` and no confirmed active leader. Automation errors may report a valid `desiredRole` but never a confirmed takeover. Online candidates are observations of higher peers and the local participant, not claims that their Slack automations are enabled; lower/unknown peers are not invented. ant/pull-only nodes perform no election observation and their local MCP state is uncertain. The tool performs no probe, election, Git operation or automation edit.

Windows temporary-index cleanup retries EPERM/EBUSY three times with short delays. A deletion failure after acknowledged publication is a visible `cleanupWarning`; it never reverses that publication or forces a false demotion. Subsequent publication cycles reclaim only registered plugin-owned orphan directories under the resolved Git directory, excluding live stages and symlinks. Persistent sync-lock deletion failure is also visible and can delay later sync; inspect the warning before manual recovery.


Once failback waiting has started, later unreachable or unknown peer probes and heartbeat-read failures keep the incumbent standby enabled until fresh confirmation. Before that waiting phase, startup and unreachable-partition suppression retain their existing behavior. The wait does not override configuration or clock fences, explicit disablement, unload, failed heartbeat publication, ownership checks or recovery obligations. Fresh higher-peer heartbeat evidence still withdraws the standby even if the direct probe is unreachable.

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
npx tsc -p .
```

`orca plugin check` runs the worker on this computer against a stand-in host. The worker recognizes the check (Orca sets `ORCA_PLUGIN_CHECK_PANELS`; `ORCA_PLUGIN_CHECK=1` also works) and then runs no git and changes no file, so checking the plugin on a computer that uses it leaves its Orca folders alone.

Tests inject CLI/probe/time/heartbeat dependencies. Git regressions use temporary local bare repositories with a test-only transport that simulates push through local object/ref updates, preserves fast-forward rejection, allows only the file protocol and never starts `git push`. No test contacts paired hosts, a real shared repository or production automations. TypeScript is checked separately; Orca loads the TypeScript sources directly without a build step.

## License

MIT, see [LICENSE](LICENSE).
