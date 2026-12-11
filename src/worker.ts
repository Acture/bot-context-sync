import { createHash, randomUUID } from 'node:crypto'
import * as os from 'node:os'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseConfig, type PluginConfig } from './config.ts'
import { createFailoverController, failoverConfigurationId, probePeer, type FailoverDeps, type FailoverState } from './failover.ts'
import { failoverStatePath, writeFailoverState } from './failover-state.ts'
import { readFleetFile, resolveConfig, targetHosts } from './fleet.ts'
import { runOrcaCli, sendCreationCards, sendDeployHandoff, type OrcaCli } from './cards.ts'
import {
	createRoleDir,
	deployBlocker,
	deployBody,
	deployProposal,
	describeDeploy,
	folderSignature,
	listOffers,
	OFFER_TTL_MS,
	offersDir,
	proposeCommand,
	readOffer,
	readOfferResult,
	removeOffer,
	RESEND_AFTER_MS,
	roleDirState,
	sameProposal,
	withdrawOffer,
	writeOffer,
	type Offer
} from './deploy.ts'
import { parseDeclaration } from './provision.ts'
import { listConflictFiles, runGitSync, type SyncOptions, type SyncResult } from './git-sync.ts'
import {
	buildRoster,
	makeIsExcluded,
	makeOwnership,
	manifestBotsFrom,
	readHostManifests,
	readThisDevice,
	writeHostManifest,
	type ManifestSet
} from './hosts.ts'
import {
	ensureHostFiles,
	inspectBotLinks,
	listBots,
	mountBotLinks,
	pruneStaleLinks,
	type HostFileSyncResult,
	type OwnershipOptions,
	type PairedBot
} from './links.ts'
import {
	bundledMcpServerPath,
	bundledProposeScriptPath,
	stableMcpServerPath,
	stableProposeScriptPath,
	stableScriptDir,
	syncMcpServerCopy
} from './mcp-copy.ts'
import { redactCredentials } from './paths.ts'
import type {
	CardResult,
	DeclarationResult,
	DeployResult,
	HostTag,
	MountEntry,
	MountResult,
	PruneResult,
	RoleGroup,
	SyncSnapshot
} from './protocol.ts'

const STORAGE_SNAPSHOT_KEY = 'sync.snapshot'
const STORAGE_PENDING_ROLES = 'sync.notifiedMissingRoles'
/** `sync.snapshot` is written at most this often, and only when its content changed. */
export const PERSIST_MIN_INTERVAL_MS = 60_000
/** A panel opening asks for fresh link state; repeated opens within this window reuse the last scan. */
const LOCAL_REFRESH_MIN_INTERVAL_MS = 5_000

export type SyncTrigger = 'manual' | 'timer'

/**
 * Shown until the `repoUrl` setting names a shared repository (or an existing clone is adopted).
 * Until then the plugin runs no git and writes nothing: no `.host`, links, manifest or MCP copy.
 */
export const NO_REPO_MESSAGE = 'Set a shared repository URL in Settings → Bot Context Sync to start syncing'

/** Shown under `orca plugin check`, which must never touch this computer's Orca folders. */
export const PLUGIN_CHECK_MESSAGE = 'Inactive under orca plugin check: no git, no file changes'

export type WorkerDeps = {
	probePeer?: FailoverDeps['probe']
	writeFailoverState?: typeof writeFailoverState
	/** Injectable timer for deterministic lifecycle checks. */
	setFailoverInterval?: (callback: () => void, ms: number) => () => void
	runSync?: (options: SyncOptions) => Promise<SyncResult>
	orcaCli?: OrcaCli
	mountLinks?: (
		options: { orcaRoot?: string; repoDir: string; hostTag: HostTag; pruneStale?: boolean; pullOnly?: boolean; platform?: NodeJS.Platform } & Omit<OwnershipOptions, 'hostTag'>
	) => MountResult
	pruneLinks?: (options: { orcaRoot?: string; repoDir: string; dryRun?: boolean } & OwnershipOptions) => PruneResult
	inspectLinks?: (options: { orcaRoot?: string; repoDir: string } & OwnershipOptions) => {
		mounts: SyncSnapshot['mounts']
		errors: string[]
		paired?: PairedBot[]
	}
	/** Idempotent `.host` migration (tests). */
	ensureHost?: typeof ensureHostFiles
	readManifests?: (repoDir: string) => ManifestSet
	writeManifest?: typeof writeHostManifest
	listConflicts?: (repoDir: string) => string[]
	orcaRoot?: string
	platform?: NodeJS.Platform
	hostname?: string
	homeDir?: string
	disableTimers?: boolean
	/** Clock used for the storage write throttle (tests). */
	now?: () => number
	/** Called after each background sync settles (tests). */
	onSyncSettled?: (snapshot: SyncSnapshot) => void
	/** The plugin's own mcp-server.mjs to keep copied to ~/.orca/scripts (tests); null skips the copy. */
	mcpServerSource?: string | null
	/** The plugin's own propose-bot.mjs to keep copied next to it (tests); null skips the copy. */
	proposeScriptSource?: string | null
	/** How often a pending deploy checks for its new bot, in ms; 0 never (default 2000, 0 with disableTimers). */
	deployWatchMs?: number
	/** Token for a new deploy proposal (tests). */
	newToken?: () => string
	/** Running under `orca plugin check` (default: see underPluginCheck): no git and no file changes at all. */
	pluginCheck?: boolean
}

/**
 * Whether this worker runs under `orca plugin check`, which mounts it against a stand-in host on the
 * real computer. The check sets `ORCA_PLUGIN_CHECK_PANELS` (Orca 1.4.282); `ORCA_PLUGIN_CHECK=1` is
 * honored too.
 */
export function underPluginCheck(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.ORCA_PLUGIN_CHECK === '1' || (env.ORCA_PLUGIN_CHECK_PANELS ?? '') !== ''
}

type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
type StatusBarIcon = 'refresh' | 'check' | 'warning' | 'error' | 'cloud'

function statusBarProps(snapshot: SyncSnapshot): {
	id: string
	text: string
	icon: StatusBarIcon
	tone: StatusBarTone
	tooltip: string
} {
	const modeSuffix = snapshot.pullOnly ? ' (RO)' : ''
	const failover = snapshot.failover
	let icon: StatusBarIcon = 'refresh'
	let tone: StatusBarTone = 'neutral'
	let label: string = snapshot.hostTag

	if (snapshot.running) {
		icon = 'refresh'
		tone = 'accent'
		label = `${snapshot.hostTag}...`
	} else if (snapshot.outcome === 'blocked' || snapshot.outcome === 'error') {
		icon = 'error'
		tone = 'danger'
		label = `${snapshot.hostTag}!`
	} else if (snapshot.outcome === 'conflict_recovered' || snapshot.conflicts.length > 0) {
		icon = 'warning'
		tone = 'warning'
		label = `${snapshot.hostTag} (${snapshot.conflicts.length})`
	} else if (snapshot.outcome === 'offline') {
		icon = 'cloud'
		tone = 'warning'
		label = `${snapshot.hostTag} offline`
	} else if (
		snapshot.outcome === 'synced' ||
		snapshot.outcome === 'pushed' ||
		snapshot.outcome === 'pulled'
	) {
		icon = 'check'
		tone = 'success'
	}

	return {
		id: 'sync-status',
		text: `Sync: ${label}${modeSuffix}${failover?.enabled ? ` · ${failover.activeLeader ? `active ${failover.activeLeader}` : `desired ${failover.desiredRole}`}${failover.errors.length ? ' !' : ''}` : ''}`,
		icon,
		tone,
		tooltip: `${snapshot.message}${failover?.enabled ? ` · ${failover.automationStatus}${failover.errors.length ? `: ${failover.errors.join('; ')}` : ''}` : ''} — click to sync now`
	}
}

/**
 * The part of a snapshot worth persisting or re-rendering. Timestamps and the transient
 * `running` flag are left out, so a sync that changes nothing produces the same key.
 */
export function snapshotContentKey(snapshot: SyncSnapshot): string {
	const { lastSyncAt: _lastSyncAt, running: _running, ...rest } = snapshot
	return JSON.stringify(rest)
}

/** Config the panel shows. The repository URL is left out: it can carry credentials. */
function configFields(cfg: PluginConfig): Pick<SyncSnapshot, 'hostTag' | 'repoDir' | 'pullOnly' | 'intervalSeconds'> {
	return {
		hostTag: cfg.hostTag,
		repoDir: cfg.repoDir,
		pullOnly: cfg.pullOnly,
		intervalSeconds: cfg.intervalSeconds
	}
}

/** A snapshot built without touching the filesystem; link and conflict state is filled in later. */
function initialSnapshot(config: PluginConfig, pluginCheck: boolean): SyncSnapshot {
	return {
		...configFields(config),
		outcome: 'idle',
		lastSyncAt: null,
		commitSha: null,
		message: pluginCheck ? PLUGIN_CHECK_MESSAGE : config.repoUrl ? 'Ready' : NO_REPO_MESSAGE,
		conflicts: [],
		mounts: [],
		mountErrors: [],
		running: false
	}
}

/** A snapshot read back from storage, without fields older versions saved that are no longer sent. */
function savedSnapshotFields(saved: unknown): Partial<SyncSnapshot> {
	if (!saved || typeof saved !== 'object') {
		return {}
	}
	const { repoUrl: _repoUrl, syncOnAgentDone: _syncOnAgentDone, failover: _failover, ...rest } = saved as Partial<SyncSnapshot>
	return rest
}

/** Let pending Orca requests run before synchronous filesystem work. */
function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve))
}

function ago(ms: number): string {
	if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s ago`
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min ago`
	return `${Math.round(ms / 3_600_000)} h ago`
}

let activeCleanup: (() => Promise<void>) | null = null
let cleanupBarrier: Promise<void> = Promise.resolve()

export function createWorkerActivator(deps: WorkerDeps = {}): (orca: OrcaWorkerApi) => void {
	return function activateWorker(orca: OrcaWorkerApi): void {
		void activeCleanup?.()
		const previousCleanup = cleanupBarrier

		const platform = deps.platform ?? process.platform
		const hostname = deps.hostname ?? os.hostname()
		const homeDir = deps.homeDir ?? os.homedir()
		const orcaRoot = deps.orcaRoot ?? path.join(homeDir, '.orca')
		const now = deps.now ?? Date.now
		let gitQueue: Promise<unknown> = Promise.resolve()
		const syncRunner = (options: SyncOptions): Promise<SyncResult> => {
			const result = gitQueue.then(async () => {
				if (disposed || options.heartbeat && !options.heartbeat.active()) throw new Error('Operation cancelled')
				gitRunning = true
				try { return await (deps.runSync ?? runGitSync)(options) } finally { gitRunning = false }
			})
			gitQueue = result.catch(() => undefined)
			return result
		}
		const linkMounter = deps.mountLinks ?? mountBotLinks
		const linkPruner = deps.pruneLinks ?? pruneStaleLinks
		const linkInspector = deps.inspectLinks ?? inspectBotLinks
		const conflictLister = deps.listConflicts ?? listConflictFiles
		const hostEnsurer = deps.ensureHost ?? ensureHostFiles
		const manifestReader = deps.readManifests ?? readHostManifests
		const manifestWriter = deps.writeManifest ?? writeHostManifest
		const pluginCheck = deps.pluginCheck ?? underPluginCheck()
		const loggedNotes = new Set<string>()
		let lastLoggedError: string | null = null
		let lastNotified: string | null = null

		let currentConfig: PluginConfig = parseConfig({}, platform, hostname, homeDir)
		let snapshot: SyncSnapshot = initialSnapshot(currentConfig, pluginCheck)
		/** True while git runs on the shared repository; nothing else writes into it meanwhile. */
		let gitRunning = false
		let declaring = false
		let sendingCards = false
		let deploying = false
		const proposeScript = stableProposeScriptPath(orcaRoot)
		const offerDir = offersDir(stableScriptDir(orcaRoot))
		const newToken = deps.newToken ?? (() => randomUUID().replace(/-/g, ''))
		/** When the earliest pending proposal expires (epoch ms), so the watcher refreshes then. */
		let nextDeployDeadline = Number.POSITIVE_INFINITY
		/**
		 * Commands confirmed delivered to the secretary, by role. The proposal file records it too, but
		 * if writing that note failed, this keeps the cooldown and the panel right (and the note is retried).
		 */
		const handedOver = new Map<string, { token: string; to?: string }>()

		/**
		 * Whether the plugin may touch git and the filesystem: only once a shared repository is set or
		 * adopted, and never under `orca plugin check`. Before that, everything it does is read-only.
		 */
		const isActive = (cfg: PluginConfig): boolean => !pluginCheck && cfg.repoUrl !== ''
		let intervalHandle: ReturnType<typeof setInterval> | null = null
		let disposed = false
		let stopFailoverTimer: (() => void) | null = null
		let failoverStateWritten = !pluginCheck && fs.existsSync(failoverStatePath(orcaRoot))

		// ---- UI and storage: only on change -------------------------------------------------

		let lastStatusBarKey: string | null = null
		let lastPanelKey: string | null = null
		let lastPersistedKey: string | null = null
		let lastPersistAt = Number.NEGATIVE_INFINITY
		let persistHandle: ReturnType<typeof setTimeout> | null = null
		let pendingPersist: SyncSnapshot | null = null

		const updateStatusBar = (next: SyncSnapshot): void => {
			const props = statusBarProps(next)
			const key = JSON.stringify(props)
			if (key === lastStatusBarKey) {
				return
			}
			lastStatusBarKey = key
			orca.host.call('statusBar.update', props).catch(() => {
				// Status bar is desktop-only; ignore when unsupported in tests/headless
			})
		}

		const notify = (title: string, body: string): void => {
			if (pluginCheck || disposed) return
			const key = `${title}\n${body}`
			if (key === lastNotified) {
				return
			}
			lastNotified = key
			orca.host.call('notifications.show', { title, body }).catch(() => {
				// Ignore if notifications are unavailable
			})
		}

		const writeSnapshot = (next: SyncSnapshot): void => {
			// A write supersedes any older queued one; leaving it queued would overwrite newer state later.
			pendingPersist = null
			if (persistHandle) {
				clearTimeout(persistHandle)
				persistHandle = null
			}
			lastPersistedKey = snapshotContentKey(next)
			lastPersistAt = now()
			orca.storage.set(STORAGE_SNAPSHOT_KEY, { ...next, running: false }).catch(() => {
				// Ignore storage failures during teardown
			})
		}

		const persist = (next: SyncSnapshot): void => {
			if (next.running) {
				return
			}
			if (snapshotContentKey(next) === lastPersistedKey) {
				// Back to what storage already holds: nothing to write, drop any queued write.
				pendingPersist = null
				if (persistHandle) {
					clearTimeout(persistHandle)
					persistHandle = null
				}
				return
			}
			const wait = lastPersistAt + PERSIST_MIN_INTERVAL_MS - now()
			if (wait <= 0) {
				writeSnapshot(next)
				return
			}
			pendingPersist = next
			if (!persistHandle && !disposed) {
				persistHandle = setTimeout(() => {
					persistHandle = null
					const queued = pendingPersist
					pendingPersist = null
					if (queued && !disposed) {
						writeSnapshot(queued)
					}
				}, wait)
				persistHandle.unref?.()
			}
		}

		/** Keep the in-memory snapshot current; tell the panel, status bar and storage only on change. */
		const publish = (next: SyncSnapshot): void => {
			snapshot = next
			if (disposed || pluginCheck) {
				return
			}
			const panelKey = `${next.running ? 1 : 0}${snapshotContentKey(next)}`
			if (panelKey !== lastPanelKey) {
				lastPanelKey = panelKey
				orca.panels.post('sync.stateChanged', next)
			}
			updateStatusBar(next)
			persist(next)
		}

		const heartbeat = async (hosts: string[], active: () => boolean, write: boolean): Promise<{ values: Record<string, unknown>; warnings: string[] }> => {
			const cfg = currentConfig
			if (!isActive(cfg) || !cfg.failoverEnabled || cfg.pullOnly || cfg.hostTag === 'ant' || !active()) throw new Error('Heartbeat inactive')
			const res = await syncRunner({ repoUrl: cfg.repoUrl, repoDir: cfg.repoDir, hostTag: cfg.hostTag, pullOnly: cfg.pullOnly,
				gitBinary: cfg.gitBinary, sshKeyPath: cfg.sshKeyPath || undefined, platform,
				heartbeat: { hostTag: cfg.hostTag, hosts, publish: write, pullOnly: cfg.pullOnly, ttlSeconds: cfg.publicHeartbeatTtlSeconds, now, active } })
			for (const warning of res.warnings ?? []) {
				if (!loggedNotes.has(`heartbeat:${warning}`)) { loggedNotes.add(`heartbeat:${warning}`); orca.log(`heartbeat warning: ${warning}`) }
			}
			if (!res.heartbeats || res.outcome !== 'synced') throw new Error('Heartbeat Git check failed')
			return { values: res.heartbeats, warnings: res.warnings ?? [] }
		}
		const onFailoverState = (state: FailoverState): void => {
			if (pluginCheck) return
			if (!state.enabled && !failoverStateWritten && !snapshot.failover && !state.errors.length) return
			if (state.enabled || failoverStateWritten || state.errors.length) {
				try { (deps.writeFailoverState ?? writeFailoverState)(failoverStatePath(orcaRoot), state); failoverStateWritten = true }
				catch {
					// Do not leave a previously fresh leader snapshot trusted after invalidation failed.
					try { if (fs.existsSync(failoverStatePath(orcaRoot))) fs.unlinkSync(failoverStatePath(orcaRoot)) }
					catch { orca.log('Local MCP snapshot invalidation failed; filesystem repair required') }
					state = { ...state, errors: [...state.errors, 'Local MCP state could not be saved'] }
					orca.log('Local MCP state could not be saved; leadership snapshot is uncertain')
				}
			}
			if (!disposed) publish({ ...snapshot, failover: state })
		}
		const failover = createFailoverController({
			cli: deps.orcaCli ?? runOrcaCli, probe: deps.probePeer ?? probePeer, now, onState: onFailoverState,
			loadLedger: async () => { await previousCleanup; return pluginCheck ? null : orca.storage.get('failover.ledger.v1') },
			saveLedger: async (ledger) => { if (!pluginCheck) await orca.storage.set('failover.ledger.v1', ledger) },
			readHeartbeats: async (hosts, active) => (await heartbeat(hosts, active, false)).values,
			publishHeartbeat: async (active) => {
				const cfg = currentConfig
				return (await heartbeat(cfg.priorityOrder.slice(0, cfg.priorityOrder.indexOf(cfg.hostTag)).filter((h) => h !== 'ant'), active, true)).warnings
			}
		})
		const configureFailover = (cfg: PluginConfig): void => {
			if (pluginCheck || disposed) return
			failover.configure({ hostTag: cfg.hostTag, pullOnly: cfg.pullOnly, repoUrl: cfg.repoUrl,
				failoverEnabled: cfg.failoverEnabled, priorityOrder: cfg.priorityOrder, failoverAutomationPrefix: cfg.failoverAutomationPrefix,
				peerProbeIntervalSeconds: cfg.peerProbeIntervalSeconds, failoverThreshold: cfg.failoverThreshold,
				publicHeartbeatTtlSeconds: cfg.publicHeartbeatTtlSeconds, peerHostMap: cfg.peerHostMap, failoverErrors: cfg.failoverErrors,
				// Changing the repository or credentials invalidates outstanding heartbeat callbacks too.
				scope: JSON.stringify([cfg.repoDir, cfg.gitBinary, cfg.sshKeyPath])
			})
		}
		const restartFailoverTimer = (): void => {
			stopFailoverTimer?.()
			stopFailoverTimer = null
			if (disposed || pluginCheck || deps.disableTimers || !currentConfig.failoverEnabled && !failover.needsRecovery()) return
			const callback = (): void => { void failover.tick().then(() => {
				if (!currentConfig.failoverEnabled && !failover.needsRecovery()) { stopFailoverTimer?.(); stopFailoverTimer = null }
			}) }
			if (deps.setFailoverInterval) stopFailoverTimer = deps.setFailoverInterval(callback, currentConfig.peerProbeIntervalSeconds * 1000)
			else {
				const timer = setInterval(callback, currentConfig.peerProbeIntervalSeconds * 1000)
				timer.unref?.()
				stopFailoverTimer = () => clearInterval(timer)
			}
		}

		// ---- config ------------------------------------------------------------------------

		let configRead = 0
		const loadConfig = async (): Promise<PluginConfig> => {
			const read = ++configRead
			try {
				const raw = await orca.settings.get()
				if (disposed || read !== configRead) return currentConfig
				currentConfig = pluginCheck
					? parseConfig(raw as Record<string, unknown>, platform, hostname, homeDir)
					: resolveConfig(raw as Record<string, unknown>, { orcaRoot, platform, hostname, homeDir })
				const adoptedKey = currentConfig.adopted.join(',')
				if (adoptedKey && !loggedNotes.has(`adopted:${adoptedKey}`)) {
					loggedNotes.add(`adopted:${adoptedKey}`)
					orca.log(
						`kept from the existing install: ${currentConfig.adopted.join(', ')} (repoUrl=${redactCredentials(currentConfig.repoUrl)}, hostTag=${currentConfig.hostTag})`
					)
				}
			} catch {
				if (disposed || read !== configRead) return currentConfig
				currentConfig = parseConfig({}, platform, hostname, homeDir)
			}
			configureFailover(currentConfig)
			return currentConfig
		}

		// ---- stable MCP server copy for `orca bot tools add` --------------------------------

		let mcpCopyChecked = false

		/** Copy propose-bot.mjs next to the MCP server copy when its bytes differ; an error message, or null. */
		const installProposeScript = (): string | null => {
			const source = deps.proposeScriptSource === undefined ? bundledProposeScriptPath() : deps.proposeScriptSource
			if (source === null) return null
			const res = syncMcpServerCopy(source, proposeScript)
			if (res.status === 'written') orca.log(`propose script copy updated: ${res.target}`)
			return res.status === 'error' ? res.error : null
		}

		/**
		 * Copy the bundled mcp-server.mjs (and propose-bot.mjs) to ~/.orca/scripts/bot-context-sync/ when
		 * their bytes differ, once per start, and only once the plugin is active.
		 */
		const keepMcpServerCopyCurrent = (cfg: PluginConfig): void => {
			if (mcpCopyChecked || disposed || !isActive(cfg)) {
				return
			}
			mcpCopyChecked = true
			const source = deps.mcpServerSource === undefined ? bundledMcpServerPath() : deps.mcpServerSource
			if (source !== null) {
				const res = syncMcpServerCopy(source, stableMcpServerPath(orcaRoot))
				if (res.status === 'written') {
					orca.log(`MCP server copy updated: ${res.target}`)
				} else if (res.status === 'error') {
					orca.log(`MCP server copy failed (${res.target}): ${res.error}`)
				}
			}
			const proposeError = installProposeScript()
			if (proposeError) orca.log(`propose script copy failed (${proposeScript}): ${proposeError}`)
		}

		// ---- this device's bots: .host migration, link state, manifest, roster --------------

		const ownershipFor = (cfg: PluginConfig, manifests: ManifestSet): OwnershipOptions => ({
			hostTag: cfg.hostTag,
			ownershipOf: makeOwnership({ hostTag: cfg.hostTag, devices: cfg.devices }, manifests),
			isExcluded: makeIsExcluded(cfg.excludeBots),
			roles: cfg.roles
		})

		const logHostFileChanges = (res: HostFileSyncResult): void => {
			for (const file of res.written) orca.log(`.host written: ${file}`)
			for (const file of res.legacyRemoved) orca.log(`removed generated legacy HOST.md (replaced by .host): ${file}`)
			for (const link of res.linksRemoved) orca.log(`removed shared link of a bot that does not run here: ${link}`)
			for (const file of res.legacyKept) {
				const note = `kept user-edited HOST.md: ${file}`
				if (!loggedNotes.has(note)) {
					loggedNotes.add(note)
					orca.log(note)
				}
			}
		}

		type LocalState = Pick<SyncSnapshot, 'mounts' | 'mountErrors' | 'roles' | 'thisDevice' | 'legacyHostFilesKept' | 'addRoleHosts'>

		// ---- deploying a role to this device ------------------------------------------------

		/** A proposal is done once a bot of its role runs here: say whether linking it worked. */
		const finishDeploy = (offer: Offer, instance: MountEntry, linkErrors: readonly string[]): void => {
			removeOffer(offerDir, offer.roleId)
			if (instance.healthy) {
				orca.log(`deployed ${instance.botName} for ${offer.roleId}: shared context and .host linked`)
				notify('Bot Context Sync: bot deployed', `${instance.botName} runs here, linked to the shared ${offer.roleId} context.`)
				return
			}
			const prefix = `${instance.folder}:`
			const why = linkErrors.find((e) => e.startsWith(prefix))?.slice(prefix.length).trim() ?? (instance.sharedLinked ? '.host is missing' : 'the shared link is missing')
			orca.log(`deployed ${instance.botName} for ${offer.roleId}, but linking failed: ${why}`)
			notify('Bot Context Sync: deployed bot needs Repair Links', `${instance.botName} was created, but linking it failed: ${why}`)
		}

		/**
		 * Settle pending proposals (done once a bot of the role runs here; dropped after a day, or when the
		 * role or this device changed) and describe Deploy for each configured role with no bot here.
		 * Returns whether a proposal is still waiting for its bot.
		 */
		const applyDeployState = (
			cfg: PluginConfig,
			roles: RoleGroup[],
			mounts: readonly MountEntry[],
			linkErrors: readonly string[],
			ownership: OwnershipOptions
		): boolean => {
			const pending = new Map<string, Offer>()
			let waiting = false
			for (const offer of listOffers(offerDir)) {
				const instance = mounts.find((m) => m.role === offer.roleId)
				if (instance) {
					// While git runs nothing is linked; settle after the sync.
					if (gitRunning) waiting = true
					else finishDeploy(offer, instance, linkErrors)
					continue
				}
				const role = offer.hostTag === cfg.hostTag ? cfg.roles.find((r) => r.id === offer.roleId) : undefined
				const current = role ? deployProposal(role, cfg.hostTag, cfg.roles) : null
				// A proposal must still say what the declaration says: a renamed label or keyword, or new SOUL lines, retire it.
				const why = !role
					? 'the role or this device changed'
					: !current || !('proposal' in current) || !sameProposal(offer, current.proposal)
						? 'the role declaration changed'
						: now() - offer.createdAt > OFFER_TTL_MS
							? 'no bot of the role appeared within a day'
							: null
				if (why) {
					removeOffer(offerDir, offer.roleId)
					orca.log(`deploy proposal for ${offer.roleId} dropped: ${why}`)
					continue
				}
				const delivered = handedOver.get(offer.roleId)
				if (offer.via === 'manual' && delivered?.token === offer.token) {
					// The secretary has this command; retry the note that failed after the handoff.
					const noted: Offer = { ...offer, via: 'secretary', ...(delivered.to ? { deliveredTo: delivered.to } : {}) }
					try {
						writeOffer(offerDir, noted)
					} catch {
						// Shown as handed over anyway; the next pass tries again.
					}
					pending.set(offer.roleId, noted)
					continue
				}
				pending.set(offer.roleId, offer)
			}
			nextDeployDeadline = Math.min(Number.POSITIVE_INFINITY, ...[...pending.values()].map((o) => o.createdAt + OFFER_TTL_MS + 1))
			const excluded = makeIsExcluded(cfg.excludeBots)
			let botNames: string[] | null = null
			for (const group of roles) {
				const role = cfg.roles.find((r) => r.id === group.role)
				if (!role || group.rows.some((r) => r.thisDevice && r.botName) || excluded(role.id) || excluded(role.label)) continue
				const offer = pending.get(role.id) ?? null
				const plan = deployProposal(role, cfg.hostTag, cfg.roles)
				const name = 'proposal' in plan ? plan.proposal.name : null
				let problem = 'problem' in plan ? plan.problem : null
				if (name && !offer) {
					botNames ??= listBots(orcaRoot).map((b) => b.botName)
					problem = deployBlocker({
						name,
						hostTag: cfg.hostTag,
						localBotNames: botNames,
						excludedName: excluded(name),
						owner: ownership.ownershipOf?.({ id: null, botName: name, role: role.id }).device ?? cfg.hostTag,
						roleDir: roleDirState(cfg.repoDir, role.id),
						pullOnly: cfg.pullOnly
					})
				}
				group.deploy = describeDeploy({
					name,
					problem,
					offer,
					result: offer ? readOfferResult(offerDir, role.id, offer.token) : null,
					command: offer ? proposeCommand(proposeScript, role.id, offer.token) : null
				})
				if (offer) {
					for (const row of group.rows) {
						if (row.thisDevice && !row.botName) {
							row.words = ['本机', '待主人确认']
							row.tone = 'pending'
						}
					}
				}
			}
			return waiting || pending.size > 0
		}

		/**
		 * One pass over this device's bots. While the plugin is active it writes only what differs:
		 * local links and `.host` files, generated `HOST.md` removal, and (when `writeManifest`) the manifest.
		 * Before a repository is set it only reads; under `orca plugin check` it does nothing.
		 */
		const localPass = (cfg: PluginConfig, options: { writeManifest: boolean }): LocalState => {
			if (pluginCheck) {
				return { mounts: [], mountErrors: [], roles: [], legacyHostFilesKept: [] }
			}
			const active = isActive(cfg)
			const manifests = manifestReader(cfg.repoDir)
			const ownership = ownershipFor(cfg, manifests)
			const hostRes: HostFileSyncResult = active && !gitRunning
				? hostEnsurer({
						orcaRoot,
						repoDir: cfg.repoDir,
						platform,
						...ownership,
						hostTag: cfg.hostTag,
						hostDescription: cfg.hostDescription,
						autoLink: true
					})
				: { written: [], legacyRemoved: [], legacyKept: [], linksRemoved: [], errors: [] }
			logHostFileChanges(hostRes)
			const fleet = readFleetFile(cfg.repoDir)
			const linkState = linkInspector({
				orcaRoot,
				repoDir: cfg.repoDir,
				...ownership,
				...(active && !gitRunning && !declaring ? { avatars: { logoPath: fleet.fleet?.hosts[cfg.hostTag]?.logo, write: true } } : {})
			})
			// Never write into the repository while git may be rebasing it.
			if (active && options.writeManifest && !cfg.pullOnly && !gitRunning) {
				try {
					const res = manifestWriter({
						repoDir: cfg.repoDir,
						hostTag: cfg.hostTag,
						bots: manifestBotsFrom(linkState.mounts),
						now
					})
					if (res.written) {
						orca.log(`host manifest updated: ${res.path}`)
					}
				} catch (err) {
					orca.log(`host manifest write failed: ${err instanceof Error ? err.message : String(err)}`)
				}
			}
			const roles = buildRoster({
				hostTag: cfg.hostTag,
				devices: cfg.devices,
				roles: cfg.roles,
				mounts: linkState.mounts,
				paired: linkState.paired ?? [],
				manifests
			})
			const excluded = makeIsExcluded(cfg.excludeBots)
			for (const group of roles) {
				if (excluded(group.role) || excluded(group.label)) {
					for (const row of group.rows.filter((r) => r.thisDevice && !r.botName)) {
						row.words = row.words.map((word) => word === '待在本机创建' ? '未配置' : word)
					}
				}
			}
			let deployErrors: string[] = []
			let deployPending = false
			if (active) {
				try {
					deployPending = applyDeployState(cfg, roles, linkState.mounts, hostRes.errors, ownership)
				} catch (err) {
					deployErrors = [`Deploy state unavailable: ${err instanceof Error ? err.message : String(err)}`]
				}
			}
			watchDeploys(deployPending)
			return {
				mounts: linkState.mounts,
				mountErrors: [
					...cfg.notes,
					...linkState.errors,
					...hostRes.errors,
					...hostRes.legacyKept.map((f) => `HOST.md kept (edited by hand; merge it into .host/identity.md and delete it): ${f}`),
					...deployErrors
				],
				roles,
				addRoleHosts: active && !cfg.pullOnly && !cfg.rolesOverride && !fleet.error ? targetHosts(cfg, fleet.fleet) : [],
				thisDevice: readThisDevice(orcaRoot, cfg.hostTag),
				legacyHostFilesKept: hostRes.legacyKept
			}
		}

		// ---- background local state (links + conflict files) -------------------------------

		let localRefresh: Promise<void> | null = null
		let lastLocalRefreshAt = Number.NEGATIVE_INFINITY

		// While a deploy proposal waits, look for its bot every few seconds (cheap: folder names and
		// bot.json times), and refresh as soon as a bot appears or the proposal's result arrives.
		const deployWatchMs = deps.deployWatchMs ?? (deps.disableTimers ? 0 : 2_000)
		let deployTimer: ReturnType<typeof setInterval> | null = null
		let deployWatchKey = ''
		const deployWatchState = (): string => `${folderSignature(path.join(orcaRoot, 'bots'), 'bot.json')}\n${folderSignature(offerDir)}`
		function watchDeploys(pending: boolean): void {
			if (!pending || disposed || pluginCheck || deployWatchMs <= 0) {
				if (deployTimer) {
					clearInterval(deployTimer)
					deployTimer = null
				}
				return
			}
			if (deployTimer) return
			deployWatchKey = deployWatchState()
			deployTimer = setInterval(() => {
				if (disposed || localRefresh || declaring) return
				const key = deployWatchState()
				// Also refresh once the earliest proposal expires, even if nothing on disk changed.
				if (key === deployWatchKey && now() < nextDeployDeadline) return
				deployWatchKey = key
				refreshLocalState(true)
			}, deployWatchMs)
			deployTimer.unref?.()
		}

		const refreshLocalState = (force = false): void => {
			if (disposed || pluginCheck || declaring || localRefresh) {
				return
			}
			if (!force && now() - lastLocalRefreshAt < LOCAL_REFRESH_MIN_INTERVAL_MS) {
				return
			}
			localRefresh = (async () => {
				try {
					await yieldToEventLoop()
					if (disposed || declaring) {
						return
					}
					// Read and publish in one go, from one configuration: an action that published in between
					// (Cancel, Deploy) must not be overwritten by state read before it, and conflicts must come
					// from the same repository as the rest.
					const cfg = currentConfig
					const conflicts = conflictLister(cfg.repoDir)
					const local = localPass(cfg, { writeManifest: true })
					lastLocalRefreshAt = now()
					publish({
						...snapshot,
						...configFields(cfg),
						conflicts,
						...local
					})
				} catch (err) {
					orca.log(`local state refresh failed: ${err instanceof Error ? err.message : String(err)}`)
				} finally {
					localRefresh = null
				}
			})()
		}

		const notifyMissingRoles = async (cfg: PluginConfig, roles: SyncSnapshot['roles']): Promise<void> => {
			if (!isActive(cfg) || disposed) return
			const pending = (roles ?? []).filter((r) => r.rows.some((row) => row.thisDevice && row.words.includes('待在本机创建'))).map((r) => r.role).slice(0, 200)
			const scope = createHash('sha256').update(`${cfg.hostTag}\0${cfg.repoDir}`).digest('hex')
			const key = `${STORAGE_PENDING_ROLES}:${scope}`
			try {
				const stored = await orca.storage.get(key)
				const already = Array.isArray(stored) ? stored : []
				if (JSON.stringify(already) === JSON.stringify(pending)) return
				await orca.storage.set(key, pending)
				const fresh = pending.filter((id) => !already.includes(id)).length
				if (fresh) notify('Bot Context Sync: 待在本机创建', `${fresh} new role(s) target this device. Open Bot Sync and press Deploy to propose them here.`)
			} catch {
				// Without durable deduplication, prefer not to repeat notifications.
			}
		}

		// ---- background sync: one at a time, triggers coalesce ------------------------------

		let syncInFlight: Promise<void> | null = null
		let queuedTrigger: SyncTrigger | null = null

		const executeSync = async (trigger: SyncTrigger): Promise<void> => {
			await yieldToEventLoop()
			if (disposed) {
				return
			}
			const cfg = await loadConfig()
			if (trigger === 'manual') {
				// Only a sync the user asked for shows progress; background ticks stay quiet.
				publish({ ...snapshot, ...configFields(cfg), running: true, message: 'Syncing (manual)...' })
			}

			// Bring `.host` and this host's manifest up to date first, so this sync pushes the manifest.
			try {
				localPass(cfg, { writeManifest: true })
			} catch (err) {
				orca.log(`local state refresh failed: ${err instanceof Error ? err.message : String(err)}`)
			}
			await yieldToEventLoop()

			let res: SyncResult
			if (!isActive(cfg)) {
				// Not set up yet (or under `orca plugin check`): no git at all.
				res = {
					outcome: 'idle',
					commitSha: null,
					message: pluginCheck ? PLUGIN_CHECK_MESSAGE : NO_REPO_MESSAGE,
					conflicts: [],
					lastSyncAt: snapshot.lastSyncAt ?? now()
				}
			} else {
				gitRunning = true
				try {
					res = await syncRunner({
						repoUrl: cfg.repoUrl,
						repoDir: cfg.repoDir,
						hostTag: cfg.hostTag,
						pullOnly: cfg.pullOnly,
						gitBinary: cfg.gitBinary,
						sshKeyPath: cfg.sshKeyPath || undefined,
						rootLedgers: cfg.rootLedgers,
						platform
					})
				} catch (err) {
					res = {
						outcome: 'error',
						commitSha: snapshot.commitSha,
						message: redactCredentials(err instanceof Error ? err.message : String(err)),
						conflicts: snapshot.conflicts,
						lastSyncAt: now()
					}
				} finally {
					gitRunning = false
				}
			}
			if (disposed) {
				return
			}

			await yieldToEventLoop()
			// After the pull: fleet.json and other hosts' manifests may have changed, and a first clone
			// makes ours writable.
			const pulledCfg = await loadConfig()
			if (disposed) {
				return
			}
			const local = localPass(pulledCfg, { writeManifest: true })
			keepMcpServerCopyCurrent(pulledCfg)
			lastLocalRefreshAt = now()
			const prevOutcome = snapshot.outcome
			publish({
				...configFields(pulledCfg),
				...(snapshot.failover ? { failover: failover.state() } : {}),
				outcome: res.outcome,
				lastSyncAt: res.lastSyncAt,
				commitSha: res.commitSha,
				message: res.message,
				conflicts: res.conflicts,
				...local,
				syncWarnings: res.warnings ?? [],
				running: false
			})
			if (['pulled', 'pushed', 'synced', 'conflict_recovered'].includes(res.outcome)) await notifyMissingRoles(pulledCfg, local.roles)
			for (const warning of res.warnings ?? []) {
				if (!loggedNotes.has(`warning:${warning}`)) {
					loggedNotes.add(`warning:${warning}`)
					orca.log(`sync warning: ${warning}`)
				}
			}

			if (res.outcome === 'blocked') {
				notify('Bot Context Sync: Secret Blocked', res.message)
				if (prevOutcome !== 'blocked') {
					orca.log(`blocked: ${res.message}`)
				}
			} else if (res.outcome === 'conflict_recovered') {
				notify('Bot Context Sync: Rebase Conflict Saved', res.message)
				orca.log(`conflict recovered: ${res.conflicts.join(', ')}`)
			} else {
				lastNotified = null
			}
			if (res.outcome === 'error' && (prevOutcome !== 'error' || res.message !== lastLoggedError)) {
				orca.log(`sync error: ${res.message}`)
				lastLoggedError = res.message
			}
			if (res.outcome !== 'error') {
				lastLoggedError = null
			}
			for (const note of res.notes ?? []) {
				if (!loggedNotes.has(note)) {
					loggedNotes.add(note)
					orca.log(`sync note: ${note}`)
				}
			}
			if (!pluginCheck) await failover.tick()
		}

		/**
		 * Start a sync in the background and return at once. While one runs, a manual request is
		 * queued for a single follow-up run; extra timer ticks are dropped (the run in flight covers them).
		 * Returns whether a new run started (`false` = coalesced into the one in flight).
		 */
		const requestSync = (trigger: SyncTrigger): boolean => {
			if (disposed || pluginCheck || declaring || sendingCards) {
				return false
			}
			if (syncInFlight) {
				if (trigger === 'manual') {
					queuedTrigger = 'manual'
				}
				return false
			}
			syncInFlight = (async () => {
				let next: SyncTrigger | null = trigger
				try {
					while (next && !disposed) {
						queuedTrigger = null
						await executeSync(next)
						deps.onSyncSettled?.(snapshot)
						next = queuedTrigger
					}
				} catch (err) {
					orca.log(`sync failed: ${err instanceof Error ? err.message : String(err)}`)
					publish({ ...snapshot, running: false })
					deps.onSyncSettled?.(snapshot)
				} finally {
					queuedTrigger = null
					syncInFlight = null
				}
			})()
			return true
		}

		const restartTimer = (): void => {
			if (intervalHandle) {
				clearInterval(intervalHandle)
				intervalHandle = null
			}
			if (disposed || deps.disableTimers || pluginCheck) {
				return
			}
			const ms = Math.max(30, currentConfig.intervalSeconds) * 1000
			intervalHandle = setInterval(() => {
				requestSync('timer')
			}, ms)
			intervalHandle.unref?.()
		}

		// ---- explicit link actions (user-initiated, filesystem only, no git) ---------------

		/** Why link actions are refused right now (nothing may be written yet), or null. */
		const inactiveReason = (cfg: PluginConfig): string | null =>
			isActive(cfg) ? null : pluginCheck ? PLUGIN_CHECK_MESSAGE : NO_REPO_MESSAGE

		const executeMountLinks = (): MountResult => {
			const cfg = currentConfig
			const inactive = inactiveReason(cfg) ?? (gitRunning || declaring ? 'Sync in progress' : null)
			if (inactive) {
				return { hostTag: cfg.hostTag, mounted: [], errors: [inactive] }
			}
			const ownership = ownershipFor(cfg, manifestReader(cfg.repoDir))
			const result = linkMounter({
				orcaRoot,
				repoDir: cfg.repoDir,
				...ownership,
				hostTag: cfg.hostTag,
				hostDescription: cfg.hostDescription,
				pruneStale: cfg.pruneStaleLinks,
				pullOnly: cfg.pullOnly,
				logoPath: readFleetFile(cfg.repoDir).fleet?.hosts[cfg.hostTag]?.logo,
				platform
			})
			for (const removed of result.pruned ?? []) {
				orca.log(`removed stale link: ${removed}`)
			}
			for (const removed of result.legacyHostFilesRemoved ?? []) {
				orca.log(`removed plugin-created legacy HOST.md (replaced by .host): ${removed}`)
			}
			const local = localPass(cfg, { writeManifest: true })
			lastLocalRefreshAt = now()
			publish({
				...snapshot,
				hostTag: cfg.hostTag,
				repoDir: cfg.repoDir,
				...local,
				mountErrors: [...result.errors, ...local.mountErrors.filter((e) => !result.errors.includes(e))],
				conflicts: conflictLister(cfg.repoDir),
				message:
					result.errors.length > 0
						? `Mounted with ${result.errors.length} error(s)`
						: `Mounted ${result.mounted.length} bot(s) for ${cfg.hostTag}`
			})
			return result
		}

		const executePruneLinks = (dryRun: boolean): PruneResult => {
			const cfg = currentConfig
			const inactive = inactiveReason(cfg) ?? (gitRunning || declaring ? 'Sync in progress' : null)
			if (inactive) {
				return { stale: [], removed: [], errors: [inactive], dryRun }
			}
			const ownership = ownershipFor(cfg, manifestReader(cfg.repoDir))
			const result = linkPruner({ orcaRoot, repoDir: cfg.repoDir, dryRun, ...ownership })
			for (const removed of result.removed) {
				orca.log(`removed stale link: ${removed}`)
			}
			const local = localPass(cfg, { writeManifest: true })
			lastLocalRefreshAt = now()
			publish({
				...snapshot,
				...local,
				mountErrors: [...local.mountErrors, ...result.errors],
				message: dryRun
					? `${result.stale.length} stale link(s) found`
					: `Removed ${result.removed.length} stale link(s)${result.errors.length > 0 ? `, ${result.errors.length} error(s)` : ''}`
			})
			return result
		}

		const addRole = async (input: unknown): Promise<DeclarationResult> => {
			if (pluginCheck || disposed || declaring || syncInFlight || sendingCards || gitRunning) return { status: 'error', message: 'Add Role is inactive or another operation is in progress' }
			declaring = true
			try {
				const cfg = await loadConfig()
				const inactive = inactiveReason(cfg)
				if (inactive || cfg.pullOnly || cfg.rolesOverride || disposed) throw new Error(inactive ?? 'Add Role requires a writable shared repository without a local roles override')
				const fleet = readFleetFile(cfg.repoDir)
				if (fleet.error) throw new Error(fleet.error)
				const declaration = parseDeclaration(input, targetHosts(cfg, fleet.fleet))
				gitRunning = true
				const res = await syncRunner({
					repoDir: cfg.repoDir, repoUrl: cfg.repoUrl, hostTag: cfg.hostTag, gitBinary: cfg.gitBinary,
					sshKeyPath: cfg.sshKeyPath || undefined, pullOnly: cfg.pullOnly, platform, declaration
				})
				gitRunning = false
				const current = await loadConfig()
				const status = res.outcome === 'pushed' || res.outcome === 'synced' ? 'synced' : res.declarationCommitted ? 'local' : 'error'
				const message = status === 'local' ? `Declaration committed locally, not confirmed synced. Retry the unchanged form. ${res.message}` : res.message
				try {
					publish({ ...snapshot, ...configFields(current), ...localPass(current, { writeManifest: true }), message, outcome: res.outcome, commitSha: res.commitSha, lastSyncAt: res.lastSyncAt })
				} catch { /* A failed local refresh does not change Git's result. */ }
				return { status, message }
			} catch (err) {
				return { status: 'error', message: redactCredentials((err as Error).message) }
			} finally {
				gitRunning = false
				declaring = false
			}
		}

		/** Show the panel the current local state now (after a deploy action), unless git runs. */
		const publishLocalNow = (): void => {
			if (disposed || pluginCheck || gitRunning || declaring) return
			try {
				publish({ ...snapshot, ...localPass(currentConfig, { writeManifest: true }) })
				lastLocalRefreshAt = now()
			} catch (err) {
				orca.log(`local state refresh failed: ${err instanceof Error ? err.message : String(err)}`)
			}
		}

		/** Handoffs to other devices' secretaries; this device's bot is proposed by Deploy instead. */
		const creationCards = async (input: { roleId: string; localOnly: boolean }): Promise<CardResult[]> => {
			if (pluginCheck || disposed || declaring || sendingCards || deploying || !input || typeof input.localOnly !== 'boolean') throw new Error('Creation cards are inactive or another operation is in progress')
			if (input.localOnly) throw new Error('For this device, press Deploy to this device on the role card.')
			sendingCards = true
			try {
				const cfg = await loadConfig()
				if (!isActive(cfg) || disposed || gitRunning) throw new Error('Creation cards are inactive or sync is in progress')
				const role = cfg.roles.find((r) => r.id === input.roleId)
				if (!role?.desiredOn?.some((tag) => tag !== cfg.hostTag)) throw new Error('No other device is targeted by this role')
				const fleet = readFleetFile(cfg.repoDir)
				if (fleet.error) throw new Error(fleet.error)
				return await sendCreationCards({
					cfg, role, hosts: targetHosts(cfg, fleet.fleet), localOnly: false, skipLocal: true, localPresent: false,
					excluded: (host, name) => makeIsExcluded(host === cfg.hostTag ? cfg.excludeBots : fleet.fleet?.hosts[host]?.excludeBots ?? [])(name),
					cli: deps.orcaCli ?? runOrcaCli, active: () => !disposed && currentConfig === cfg && !gitRunning
				})
			} finally { sendingCards = false }
		}

		/**
		 * Deploy: propose a bot of `roleId` for this device. Writes the proposal for propose-bot.mjs, then
		 * hands this device's secretary the command that shows the owner Orca's Create bot card; without
		 * a configured route the owner runs that command from a bot's chat. Pressing again while a
		 * proposal waits sends nothing (`resend` sends a new one after RESEND_AFTER_MS). Orca creates the
		 * bot only when the owner accepts the card; the local pass then links it and settles the proposal.
		 */
		const deployRole = async (input: { roleId: string; resend?: boolean } | undefined): Promise<DeployResult> => {
			if (pluginCheck || disposed) return { status: 'error', message: pluginCheck ? PLUGIN_CHECK_MESSAGE : 'The plugin is stopping' }
			if (!input || typeof input.roleId !== 'string') return { status: 'error', message: 'Expected a role ID' }
			if (deploying || sendingCards || declaring) return { status: 'error', message: 'Another deploy or handoff is running; try again in a moment.' }
			deploying = true
			try {
				const cfg = await loadConfig()
				// Unloaded while the settings were read: write nothing.
				if (disposed) return { status: 'error', message: 'The plugin is stopping' }
				const inactive = inactiveReason(cfg)
				if (inactive) return { status: 'error', message: inactive }
				if (gitRunning || declaring) return { status: 'error', message: 'Sync in progress; try again in a moment.' }
				const role = cfg.roles.find((r) => r.id === input.roleId)
				if (!role) return { status: 'error', message: `No role ${input.roleId} is configured.` }
				const ownership = ownershipFor(cfg, manifestReader(cfg.repoDir))
				const instance = linkInspector({ orcaRoot, repoDir: cfg.repoDir, ...ownership }).mounts.find((m) => m.role === role.id)
				if (instance) {
					removeOffer(offerDir, role.id)
					return { status: 'present', message: `${instance.botName} already runs this role here${instance.healthy ? '.' : '; press Repair Links to link it.'}` }
				}
				const excluded = makeIsExcluded(cfg.excludeBots)
				if (excluded(role.id) || excluded(role.label)) return { status: 'error', message: 'This role is excluded on this device (Bots Excluded on This Device).' }
				const plan = deployProposal(role, cfg.hostTag, cfg.roles)
				if ('problem' in plan) return { status: 'error', message: plan.problem }
				const { proposal } = plan
				const roleDir = roleDirState(cfg.repoDir, role.id)
				const blocker = deployBlocker({
					name: proposal.name,
					hostTag: cfg.hostTag,
					localBotNames: listBots(orcaRoot).map((b) => b.botName),
					excludedName: excluded(proposal.name),
					owner: ownership.ownershipOf?.({ id: null, botName: proposal.name, role: role.id }).device ?? cfg.hostTag,
					roleDir,
					pullOnly: cfg.pullOnly
				})
				if (blocker) return { status: 'error', message: blocker }
				const existing = readOffer(offerDir, role.id)
				// A proposal that no longer matches the declaration is replaced, not repeated.
				if (existing && existing.hostTag === cfg.hostTag && sameProposal(existing, proposal) && now() - existing.createdAt <= OFFER_TTL_MS) {
					const age = now() - existing.createdAt
					const command = proposeCommand(proposeScript, role.id, existing.token)
					const withCommand = command ? { command } : {}
					const delivered = handedOver.get(role.id)
					const handed = existing.via === 'secretary' || delivered?.token === existing.token
					if (!input.resend) {
						const to = existing.deliveredTo ?? (delivered?.token === existing.token ? delivered.to : undefined)
						const where = handed ? `Look for the card in ${to ?? 'the secretary'}'s chat.` : "Run the command from a bot's chat on this device."
						return { status: 'pending', message: `${existing.name} was proposed ${ago(age)}; nothing was sent again. ${where}`, ...withCommand }
					}
					// Only a handoff that may still reach the owner's chat waits before going out again.
					const answered = readOfferResult(offerDir, role.id, existing.token)
					if (handed && answered?.offered !== false && age < RESEND_AFTER_MS) {
						return { status: 'pending', message: `${existing.name} was proposed ${ago(age)}. Wait ${Math.ceil((RESEND_AFTER_MS - age) / 1000)} s before sending it again, or look for the card in the chat.`, ...withCommand }
					}
				}
				const installError = installProposeScript()
				if (installError) return { status: 'error', message: `Could not copy propose-bot.mjs to ${proposeScript}: ${installError}` }
				const offer: Offer = { version: 1, ...proposal, hostTag: cfg.hostTag, token: newToken(), createdAt: now(), via: 'manual' }
				const command = proposeCommand(proposeScript, role.id, offer.token)
				if (!command) return { status: 'error', message: `No command can name ${proposeScript} safely in every shell (it holds one of " $ \` % !).` }
				if (roleDir === 'missing') createRoleDir(cfg.repoDir, role.id)
				writeOffer(offerDir, offer)
				sendingCards = true
				const handoff = await sendDeployHandoff({
					cfg,
					name: offer.name,
					body: deployBody(role.id, cfg.hostTag, command),
					cli: deps.orcaCli ?? runOrcaCli,
					active: () => !disposed && currentConfig === cfg && !gitRunning
				})
				// While the handoff was out, the plugin may have reloaded and the proposal been cancelled or replaced:
				// touch it only while it is still this one.
				const stillThis = (): boolean => !disposed && readOffer(offerDir, role.id)?.token === offer.token
				if (!stillThis()) {
					// A bot of the role may have appeared meanwhile (an earlier card accepted), which also settles the proposal.
					const landed = disposed ? undefined : linkInspector({ orcaRoot, repoDir: cfg.repoDir, ...ownership }).mounts.find((m) => m.role === role.id)
					if (landed) return { status: 'present', message: `${landed.botName} already runs this role here${landed.healthy ? '.' : '; press Repair Links to link it.'}` }
					// Its command no longer matches any proposal, so do not hand it to the caller as live.
					return { status: 'error', message: 'This proposal was withdrawn or replaced while it was being handed over, so its command does nothing now. Deploy again if it is still wanted.' }
				}
				if (handoff.status === 'exists') {
					removeOffer(offerDir, role.id)
					return { status: 'error', message: handoff.message }
				}
				if (handoff.status === 'delivered') {
					handedOver.set(role.id, { token: offer.token, ...(handoff.to ? { to: handoff.to } : {}) })
					// The secretary already has the command; a failed note about it must not read as a failed deploy.
					try {
						writeOffer(offerDir, { ...offer, via: 'secretary', ...(handoff.to ? { deliveredTo: handoff.to } : {}) })
					} catch (err) {
						orca.log(`deploy proposal for ${role.id} was handed over, but noting that failed: ${err instanceof Error ? err.message : String(err)}`)
					}
				}
				orca.log(`deploy of ${role.id} proposed as ${offer.name} (${handoff.status === 'delivered' ? `handed to ${handoff.to ?? 'the secretary'}` : 'waiting for the command to be run'})`)
				return handoff.status === 'delivered'
					? { status: 'proposed', message: handoff.message, command }
					: { status: 'manual', message: `${handoff.message} Run the command below from a bot's chat on this device (for example your secretary's) to show the card.`, command }
			} catch (err) {
				return { status: 'error', message: redactCredentials(err instanceof Error ? err.message : String(err)) }
			} finally {
				deploying = false
				sendingCards = false
				publishLocalNow()
			}
		}

		const cancelDeploy = async (input: { roleId: string } | undefined): Promise<DeployResult> => {
			if (pluginCheck || disposed || !input || typeof input.roleId !== 'string') return { status: 'error', message: 'Expected a role ID' }
			if (deploying) return { status: 'error', message: 'A deploy is being sent; try again in a moment.' }
			try {
				// A bot that already claimed the command may be asking Orca right now; that card cannot be recalled.
				const { withdrawn, inFlight } = withdrawOffer(offerDir, input.roleId)
				return {
					status: 'cancelled',
					message: !withdrawn
						? 'Nothing was pending.'
						: inFlight
							? 'Withdrawn, but a bot was already running its command, so Orca may still show that card. Dismiss it there; nothing is created unless you press Create bot.'
							: 'Withdrawn: the handed-over command now does nothing. If a card is already in the chat, dismiss it there.'
				}
			} catch (err) {
				return { status: 'error', message: err instanceof Error ? err.message : String(err) }
			} finally {
				publishLocalNow()
			}
		}

		/** What `sync.now` answers right away: the current state, marked running. */
		const startManualSync = (): { snapshot: SyncSnapshot; started: boolean } => {
			const started = requestSync('manual')
			return { snapshot: { ...snapshot, running: !pluginCheck && (started || !!syncInFlight) }, started }
		}

		const disposables = [
			// Answer from memory; a fresh link/conflict scan runs afterwards and is posted if it differs.
			orca.panels.handle('sync.status', async () => {
				refreshLocalState()
				return snapshot
			}),
			orca.panels.handle('sync.now', async () => startManualSync().snapshot),
			orca.panels.handle('sync.mountLinks', async () => executeMountLinks()),
			orca.panels.handle('sync.addRole', addRole),
			orca.panels.handle('sync.creationCards', creationCards),
			orca.panels.handle('sync.deployRole', deployRole),
			orca.panels.handle('sync.cancelDeploy', cancelDeploy),
			orca.panels.handle('sync.pruneLinks', async (input) => executePruneLinks(input?.dryRun === true)),
			orca.commands.register('botContextSync.syncNow', async () => {
				const { started } = startManualSync()
				return started ? 'sync started in background' : 'sync already running; queued one more run'
			}),
			orca.commands.register('botContextSync.mountLinks', async () => {
				const res = executeMountLinks()
				return `mounted=${res.mounted.length}, errors=${res.errors.length}`
			}),
			orca.commands.register('botContextSync.pruneLinks', async () => {
				const res = executePruneLinks(false)
				return `removed=${res.removed.length}, errors=${res.errors.length}`
			}),
			// No Git/network or waiting for an in-flight sync. Use cached ownership settings.
			orca.hooks.on('agent.launch.before', (event, next) => {
				if (pluginCheck || disposed) return next(event)
				const cfg = currentConfig
				if (isActive(cfg) && !gitRunning && !declaring) {
					try { publish({ ...snapshot, ...localPass(cfg, { writeManifest: true }) }) } catch { /* Pass the launch through. */ }
				}
				return next({
					...event,
					env: {
						...event.env,
						BOT_SYNC_HOST: cfg.hostTag,
						BOT_SYNC_DIR: cfg.repoDir,
						BOT_SYNC_FAILOVER_STATE: failoverStatePath(orcaRoot),
						BOT_SYNC_FAILOVER_ENABLED: cfg.failoverEnabled ? '1' : '0',
						BOT_SYNC_FAILOVER_CONFIG_ID: failoverConfigurationId(cfg),
						BOT_SYNC_PRIORITY_ORDER: JSON.stringify(cfg.priorityOrder),
						BOT_SYNC_PULL_ONLY: cfg.pullOnly ? '1' : '0'
					}
				})
			}),
			orca.settings.onDidChange(() => {
				if (pluginCheck) return
				failover.invalidate()
				void (async () => {
					await loadConfig()
					if (disposed) {
						return
					}
					restartTimer()
					await failover.tick()
					restartFailoverTimer()
					const message =
						snapshot.message === NO_REPO_MESSAGE && isActive(currentConfig) ? 'Ready' : snapshot.message
					publish({ ...snapshot, ...configFields(currentConfig), message })
					refreshLocalState(true)
					await yieldToEventLoop()
					keepMcpServerCopyCurrent(currentConfig)
				})()
			})
		]

		void (async () => {
			try {
				await previousCleanup
				const saved = pluginCheck ? null : (await orca.storage.get(STORAGE_SNAPSHOT_KEY)) as unknown
				const cfg = await loadConfig()
				if (disposed) {
					return
				}
				const fromStorage = savedSnapshotFields(saved)
				const restored: SyncSnapshot = {
					...initialSnapshot(cfg, pluginCheck),
					...fromStorage,
					...configFields(cfg),
					running: false
				}
				if (saved && typeof saved === 'object') {
					// What storage holds now; an unchanged state is never written back. Fields older versions
					// saved (the repository URL) make it differ, so the next change rewrites it without them.
					lastPersistedKey = snapshotContentKey({ ...initialSnapshot(cfg, pluginCheck), ...(saved as object), running: false } as SyncSnapshot)
				}
				publish(restored)
				restartTimer()
				await failover.tick()
				restartFailoverTimer()
				refreshLocalState(true)
				await yieldToEventLoop()
				keepMcpServerCopyCurrent(cfg)
			} catch {
				// Ignore startup initialization failures when mock storage denies
			}
		})()

		activeCleanup = () => {
			disposed = true
			const stopped = failover.dispose()
			cleanupBarrier = failover.settled()
			stopFailoverTimer?.()
			stopFailoverTimer = null
			if (intervalHandle) {
				clearInterval(intervalHandle)
				intervalHandle = null
			}
			if (deployTimer) {
				clearInterval(deployTimer)
				deployTimer = null
			}
			if (persistHandle) {
				clearTimeout(persistHandle)
				persistHandle = null
			}
			if (pendingPersist) {
				// Best effort: keep the last real change instead of dropping it with the throttle.
				writeSnapshot(pendingPersist)
				pendingPersist = null
			}
			for (const d of disposables) {
				d.dispose()
			}
			return stopped
		}
	}
}

export function deactivate(): Promise<void> {
	const stopped = activeCleanup?.()
	activeCleanup = null
	return stopped ?? Promise.resolve()
}

const defaultActivate = createWorkerActivator()
export default defaultActivate
