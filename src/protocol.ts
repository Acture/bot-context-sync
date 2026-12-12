/** A device tag: lowercase letters, digits and `-` (the `hostTag` setting, or the hostname). */
export type HostTag = string

export type ProvisionFields = {
	desiredOn?: HostTag[]
	purpose?: string
	watches?: string
	does?: string
	reports?: string
	defaultAgentByHost?: Record<HostTag, string>
}

export type Declaration = ProvisionFields & {
	roleId: string
	label: string
	keywords: string[]
	desiredOn: HostTag[]
	purpose: string
}

export type TargetHost = { tag: HostTag; pullOnly: boolean }
export type DeclarationResult = { status: 'synced' | 'local' | 'error'; message: string }
export type CardResult = {
	host: HostTag
	status: 'delivered' | 'present' | 'offline' | 'error' | 'excluded'
	message: string
}

export type SyncOutcome =
	| 'idle'
	| 'synced'
	| 'pushed'
	| 'pulled'
	| 'offline'
	| 'blocked'
	| 'conflict_recovered'
	| 'error'

export type AvatarState = {
	status: 'generated' | 'skipped' | 'invalid' | 'existing' | 'not-generated'
	path: string
}

export type MountEntry = {
	folder: string
	/** Bot id from bot.json. */
	id?: string
	botName: string
	role: string
	sharedLinked: boolean
	/** A host identity file exists (`.host`, or legacy `HOST.md`). Name kept for compatibility. */
	hostMdLinked: boolean
	/** `.host` exists. */
	hostFileOk?: boolean
	/** A legacy `HOST.md` is still present. */
	legacyHostFile?: boolean
	avatar?: AvatarState
	healthy: boolean
	error?: string
}

/** One device instance of a persona, as shown in the panel. */
export type RosterRow = {
	device: HostTag
	/** Empty for a placeholder row (no bot of this role on the device, or not reported). */
	botName: string
	thisDevice: boolean
	/** Plain status words, e.g. `本机`, `共享已挂载`, `.host 正常`, `尚未上报`. */
	words: string[]
	tone: 'ok' | 'warning' | 'pending'
	/** Orca's internal bot folder, shown only in the folder details. */
	folder?: string
	avatar?: AvatarState
	/** When the row's device last changed its manifest (epoch ms); null for this device. */
	reportedAt?: number | null
}

/**
 * Deploying a role that has no bot on this device. `available`: Deploy proposes `name`. `pending`: the
 * proposal waits for a bot to show the owner the card. `offered`: the card is shown; Orca creates the
 * bot when the owner presses Create bot. `refused`: Orca did not show the card (`message` says why).
 * `unavailable`: the role cannot be deployed here (`message` says why).
 */
export type DeployInfo = {
	/** The proposed bot name, `<persona>@<hostTag>`. */
	name?: string
	state: 'available' | 'pending' | 'offered' | 'refused' | 'unavailable'
	message?: string
	/** When the pending proposal was made (epoch ms). */
	since?: number
	/** How the pending proposal travels: handed to the local secretary, or run by hand from a bot's chat. */
	via?: 'secretary' | 'manual'
	/** The command a bot on this device runs to show the card. */
	command?: string
}

export type DeployResult = {
	status: 'proposed' | 'pending' | 'present' | 'manual' | 'cancelled' | 'error'
	message: string
	/** The command a bot on this device runs to show the card, when one is pending. */
	command?: string
}

/** All device instances of one persona/role. */
export type RoleGroup = {
	role: string
	label: string
	rows: RosterRow[]
	targets?: HostTag[]
	/** Present while the role has no bot on this device. */
	deploy?: DeployInfo
}

export type ThisDevice = {
	hostTag: HostTag
	label: string
	/** Where the tag was read: the `.host` file, or the plugin settings when `.host` is unreadable. */
	source: '.host' | 'settings'
}

export type SyncSnapshot = {
	failover?: import('./failover.ts').FailoverState
	hostTag: HostTag
	repoDir: string
	/** No longer sent (a URL can carry credentials); kept so snapshots saved by early versions still type-check. */
	repoUrl?: string
	pullOnly: boolean
	intervalSeconds: number
	/** The `syncOnAgentDone` setting of early versions; no longer sent. */
	syncOnAgentDone?: boolean
	outcome: SyncOutcome
	lastSyncAt: number | null
	commitSha: string | null
	message: string
	conflicts: string[]
	mounts: MountEntry[]
	mountErrors: string[]
	/** Problems the last sync worked around: files not pushed, paths skipped, a blocked secret. */
	syncWarnings?: string[]
	running: boolean
	/** This device, read from `~/.orca/.host`. */
	thisDevice?: ThisDevice
	/** Bots grouped by persona/role, one row per device instance. */
	roles?: RoleGroup[]
	/** User-edited `HOST.md` files that were kept instead of migrated. */
	legacyHostFilesKept?: string[]
	addRoleHosts?: TargetHost[]
}

export type MountResult = {
	hostTag: HostTag
	mounted: MountEntry[]
	errors: string[]
	/** Stale links removed from folders of bots that no longer exist or no longer match a role. */
	pruned?: string[]
	/** Plugin-created legacy `HOST.md` files removed after `.host` was written. */
	legacyHostFilesRemoved?: string[]
}

export type PruneResult = {
	/** Stale `shared` / `shared-fleet` links found (absolute paths). */
	stale: string[]
	/** Links actually removed (empty on a dry run). */
	removed: string[]
	errors: string[]
	dryRun: boolean
}

declare module 'orca' {
	interface PluginRequests {
		'sync.status': { input?: Record<string, never>; output: SyncSnapshot }
		'sync.now': { input?: Record<string, never>; output: SyncSnapshot }
		'sync.mountLinks': { input?: Record<string, never>; output: MountResult }
		'sync.addRole': { input: Omit<Declaration, 'desiredOn'> & { desiredOn?: HostTag[] }; output: DeclarationResult }
		'sync.creationCards': { input: { roleId: string; localOnly: boolean }; output: CardResult[] }
		'sync.deployRole': { input: { roleId: string; resend?: boolean }; output: DeployResult }
		'sync.cancelDeploy': { input: { roleId: string }; output: DeployResult }
		'sync.pruneLinks': { input: { dryRun?: boolean } | undefined; output: PruneResult }
	}
	interface PluginPanelEvents {
		'sync.stateChanged': SyncSnapshot
	}
}
