import { createHash } from 'node:crypto'
import * as os from 'node:os'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseConfig, type PluginConfig } from './config.ts'
import { createFailoverController, failoverConfigurationId, probePeer, type FailoverDeps, type FailoverState } from './failover.ts'
import { failoverStatePath, writeFailoverState } from './failover-state.ts'
import { readFleetFile, resolveConfig, targetHosts } from './fleet.ts'
import { offerCommand, runOrcaCli, sendCreationCards, type OrcaCli } from './cards.ts'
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
	mountBotLinks,
	pruneStaleLinks,
	type HostFileSyncResult,
	type OwnershipOptions,
	type PairedBot
} from './links.ts'
import { bundledMcpServerPath, stableMcpServerPath, syncMcpServerCopy } from './mcp-copy.ts'
import { redactCredentials } from './paths.ts'
import type { CardResult, DeclarationResult, HostTag, MountResult, PruneResult, SyncSnapshot } from './protocol.ts'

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

		/**
		 * Copy the bundled mcp-server.mjs to ~/.orca/scripts/bot-context-sync/ when its bytes differ, once
		 * per start, and only once the plugin is active.
		 */
		const keepMcpServerCopyCurrent = (cfg: PluginConfig): void => {
			if (mcpCopyChecked || disposed || !isActive(cfg)) {
				return
			}
			mcpCopyChecked = true
			const source = deps.mcpServerSource === undefined ? bundledMcpServerPath() : deps.mcpServerSource
			if (source === null) {
				return
			}
			const res = syncMcpServerCopy(source, stableMcpServerPath(orcaRoot))
			if (res.status === 'written') {
				orca.log(`MCP server copy updated: ${res.target}`)
			} else if (res.status === 'error') {
				orca.log(`MCP server copy failed (${res.target}): ${res.error}`)
			}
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
			const linkState = linkInspector({ orcaRoot, repoDir: cfg.repoDir, ...ownership })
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
			const fleet = readFleetFile(cfg.repoDir)
			const roles = buildRoster({
				hostTag: cfg.hostTag,
				devices: cfg.devices,
				roles: cfg.roles,
				mounts: linkState.mounts,
				paired: linkState.paired ?? [],
				manifests
			})
			for (const group of roles) {
				const def = cfg.roles.find((r) => r.id === group.role)
				const excluded = makeIsExcluded(cfg.excludeBots)
				if (excluded(group.role) || excluded(group.label)) {
					for (const row of group.rows.filter((r) => r.thisDevice && !r.botName)) {
						row.words = row.words.map((word) => word === '待在本机创建' ? '未配置' : word)
					}
				}
				if (active && def?.purpose && group.targets?.includes(cfg.hostTag) && group.rows.some((r) => r.thisDevice && r.words.includes('待在本机创建'))) {
					const command = offerCommand(group.role)
					if (command) group.offerCommand = command
				}
			}
			return {
				mounts: linkState.mounts,
				mountErrors: [
					...cfg.notes,
					...linkState.errors,
					...hostRes.errors,
					...hostRes.legacyKept.map((f) => `HOST.md kept (edited by hand; merge it into .host and delete it): ${f}`)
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
					const cfg = currentConfig
					const local = localPass(cfg, { writeManifest: true })
					await yieldToEventLoop()
					const conflicts = conflictLister(cfg.repoDir)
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
				if (fresh) notify('Bot Context Sync: 待在本机创建', `${fresh} new role(s) target this device. Open Bot Sync to review creation offers.`)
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

		const creationCards = async (input: { roleId: string; localOnly: boolean }): Promise<CardResult[]> => {
			if (pluginCheck || disposed || declaring || sendingCards || !input || typeof input.localOnly !== 'boolean') throw new Error('Creation cards are inactive or another operation is in progress')
			sendingCards = true
			try {
				const cfg = await loadConfig()
				if (!isActive(cfg) || disposed || gitRunning) throw new Error('Creation cards are inactive or sync is in progress')
				const role = cfg.roles.find((r) => r.id === input.roleId)
				if (!role?.desiredOn?.length || (input.localOnly && !role.desiredOn.includes(cfg.hostTag))) throw new Error('Role is not targeted here')
				const fleet = readFleetFile(cfg.repoDir)
				if (fleet.error) throw new Error(fleet.error)
				const ownership = ownershipFor(cfg, manifestReader(cfg.repoDir))
				const localState = linkInspector({ orcaRoot, repoDir: cfg.repoDir, ...ownership })
				return await sendCreationCards({
					cfg, role, hosts: targetHosts(cfg, fleet.fleet), localOnly: input.localOnly,
					localPresent: localState.mounts.some((m) => m.role === role.id),
					excluded: (host, name) => makeIsExcluded(host === cfg.hostTag ? cfg.excludeBots : fleet.fleet?.hosts[host]?.excludeBots ?? [])(name),
					cli: deps.orcaCli ?? runOrcaCli, active: () => !disposed && currentConfig === cfg && !gitRunning
				})
			} finally { sendingCards = false }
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
