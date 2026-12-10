import { createConnection } from 'node:net'
import { createHash } from 'node:crypto'
import { slugifyHostTag } from './config.ts'
import type { OrcaCli } from './cards.ts'
import { automationPrefixes, emptySlackSummary, localBotIds, selectSlackMessages, type SlackAutomation, type SlackSummary } from './automation-scope.ts'

export type FailoverRole = 'leader' | 'failover-leader' | 'standby' | 'partition-standby' | 'disabled'
export type PeerAddress = { hostname: string; port: number }
export type FailoverConfig = {
	failoverEnabled: boolean
	priorityOrder: string[]
	failoverAutomationPrefix: string
	peerProbeIntervalSeconds: number
	failoverThreshold: number
	publicHeartbeatTtlSeconds: number
	peerHostMap: Record<string, PeerAddress>
	failoverErrors: string[]
}
export type PeerObservation = {
	hostTag: string
	direct: 'reachable' | 'unreachable' | 'unknown'
	heartbeat: 'fresh' | 'expired' | 'missing' | 'invalid' | 'future' | 'unknown'
}
export type FailoverState = {
	schemaVersion: 1
	configurationId: string
	lifecycle: 'running' | 'stopped'
	desiredRole: FailoverRole
	activeLeader: string | null
	hostTag: string
	priorityOrder: string[]
	role: FailoverRole
	enabled: boolean
	checkedAt: number | null
	staleAfterMs: number
	consecutiveFailures: number
	peers: PeerObservation[]
	onlineCandidates: string[]
	automationStatus: 'unmanaged' | 'pending' | 'applied' | 'error'
	/** Counts for pure Slack message tasks. Absent on snapshots written before this field existed. */
	slack?: SlackSummary
	errors: string[]
}
export type ElectionConfig = FailoverConfig & { hostTag: string; pullOnly: boolean; repoUrl: string; scope?: string }
export const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const TAG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
export const validPeerTag = (value: string): boolean => TAG.test(value)

function address(value: unknown): PeerAddress | null {
	const obj = record(value)
	const hostname = obj.hostname
	const port = obj.port ?? 6768
	return typeof hostname === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(hostname) &&
		typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535 ? { hostname, port } : null
}

export function parseFailoverConfig(raw: Record<string, unknown>): FailoverConfig {
	const errors: string[] = []
	const text = typeof raw.priorityOrder === 'string' ? raw.priorityOrder.trim().toLowerCase() : ''
	const order = text ? text.split(',').map((s) => s.trim()) : []
	if (!order.length || order.length > 32 || order.some((s) => !validPeerTag(s)) || new Set(order).size !== order.length) errors.push('priorityOrder requires 1–32 unique host tags (letters, digits and hyphens; comma separated)')
	const prefix = typeof raw.failoverAutomationPrefix === 'string' ? raw.failoverAutomationPrefix : 'Slack｜'
	if (!automationPrefixes(prefix).length) errors.push('failoverAutomationPrefix must be non-empty, single-line text (up to 120 characters), or a comma-separated list of such prefixes')
	const number = (key: string, fallback: number, max: number): number => {
		if (raw[key] === undefined) return fallback
		const v = raw[key]
		if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max) return v
		errors.push(`${key} must be an integer from 1 to ${max}`)
		return fallback
	}
	const peerHostMap: Record<string, PeerAddress> = Object.create(null)
	try {
		const input = raw.peerHostMap
		const parsed: unknown = typeof input === 'string' && input.trim() ? JSON.parse(input) : input === undefined || input === '' ? {} : input
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length > 32) throw new Error()
		for (const [key, value] of Object.entries(parsed)) {
			const tag = key.trim().toLowerCase()
			const target = address(value)
			if (!validPeerTag(tag) || Object.hasOwn(peerHostMap, tag) || !target) throw new Error()
			peerHostMap[tag] = target
		}
	} catch { errors.push('peerHostMap must map unique host tags to {"hostname":"peer.example","port":6768}') }
	return {
		failoverEnabled: raw.failoverEnabled === true,
		priorityOrder: errors.some((e) => e.startsWith('priorityOrder')) ? [] : order,
		failoverAutomationPrefix: prefix,
		peerProbeIntervalSeconds: number('peerProbeIntervalSeconds', 30, 3600),
		failoverThreshold: number('failoverThreshold', 3, 100),
		publicHeartbeatTtlSeconds: number('publicHeartbeatTtlSeconds', 180, 86400),
		peerHostMap,
		failoverErrors: errors
	}
}

/** environment list is local-only and returns environments[].endpoints[].endpoint URLs. */
export function pairedAddresses(value: unknown, tags: string[]): Record<string, PeerAddress> {
	const result: Record<string, PeerAddress> = Object.create(null)
	const rows = record(value).environments
	if (!Array.isArray(rows)) throw new Error('environment_contract_invalid')
	for (const tag of tags) {
		const matches = rows.map(record).filter((row) => typeof row.name === 'string' && slugifyHostTag(row.name) === tag)
		if (matches.length !== 1) continue
		const row = matches[0]
		const endpoints = Array.isArray(row.endpoints) ? row.endpoints.map(record) : []
		const ordered = [...endpoints.filter((e) => e.id === row.preferredEndpointId), ...endpoints.filter((e) => e.id !== row.preferredEndpointId)]
		for (const endpoint of ordered) {
			try {
				const url = new URL(String(endpoint.endpoint))
				if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) continue
				const target = address({ hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : 6768 })
				if (target) { result[tag] = target; break }
			} catch { /* Unsupported endpoint: require an explicit override. */ }
		}
	}
	return result
}

export function probePeer(target: PeerAddress): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host: target.hostname, port: target.port })
		const finish = (ok: boolean): void => { socket.destroy(); resolve(ok) }
		socket.setTimeout(1500, () => finish(false))
		socket.once('connect', () => finish(true))
		socket.once('error', () => finish(false))
	})
}

export function heartbeatStatus(value: unknown, host: string, now: number, ttlSeconds: number): PeerObservation['heartbeat'] {
	if (value === null) return 'missing'
	const obj = record(value)
	const at = typeof obj.timestamp === 'number' ? obj.timestamp : typeof obj.timestamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(obj.timestamp) ? Date.parse(obj.timestamp) : NaN
	if (obj.hostTag !== host || !Number.isSafeInteger(at) || at <= 0 || at > 8.64e15) return 'invalid'
	if (typeof obj.timestamp === 'string' && new Date(at).toISOString() !== (obj.timestamp.includes('.') ? obj.timestamp : obj.timestamp.replace('Z', '.000Z'))) return 'invalid'
	if (at > now + 30_000) return 'future'
	return now - at <= ttlSeconds * 1000 ? 'fresh' : 'expired'
}

/** Pure Slack message tasks owned by a verified local bot. An empty prefix selects nothing and does not parse the roster. */
export function controlledAutomations(value: unknown, prefix: string, bots: Set<string>): { id: string; enabled: boolean }[] {
	const prefixes = automationPrefixes(prefix)
	if (!prefixes.length) return []
	return selectSlackMessages(value, prefixes, bots).rows.map(({ id, enabled }) => ({ id, enabled }))
}

export const isLeader = (role: FailoverRole): boolean => role === 'leader' || role === 'failover-leader'
export const excludedHost = (cfg: { hostTag: string; pullOnly: boolean }): boolean => cfg.pullOnly || slugifyHostTag(cfg.hostTag.normalize('NFKC')) === 'ant'
export const failoverConfigurationId = (cfg: FailoverConfig): string => createHash('sha256').update(JSON.stringify([
	cfg.priorityOrder, cfg.failoverAutomationPrefix, cfg.peerProbeIntervalSeconds, cfg.failoverThreshold, cfg.publicHeartbeatTtlSeconds
])).digest('hex')
export function initialFailover(cfg: ElectionConfig): FailoverState {
	const role = cfg.failoverEnabled && !excludedHost(cfg) ? 'standby' : 'disabled'
	return { schemaVersion: 1, configurationId: failoverConfigurationId(cfg), lifecycle: 'running', desiredRole: role, activeLeader: null, hostTag: cfg.hostTag, priorityOrder: cfg.priorityOrder, role, enabled: cfg.failoverEnabled && !excludedHost(cfg),
		checkedAt: null, staleAfterMs: Math.max(60_000, cfg.peerProbeIntervalSeconds * 3000), consecutiveFailures: 0, peers: [], onlineCandidates: [], automationStatus: 'unmanaged', slack: emptySlackSummary(), errors: [] }
}

export type FailoverDeps = {
	cli: OrcaCli
	probe: (target: PeerAddress) => Promise<boolean>
	readHeartbeats: (hosts: string[], active: () => boolean) => Promise<Record<string, unknown>>
	publishHeartbeat: (active: () => boolean) => Promise<void | string[]>
	now: () => number
	onState: (state: FailoverState) => void
	loadLedger: () => Promise<unknown>
	saveLedger: (ledger: AutomationLedger) => Promise<void>
	/** Override the bounded stop deadline in deterministic tests. */
	stopTimeoutMs?: number
}

export type AutomationLedger = { version: 1; entries: { id: string; prefix: string; kind?: 'event' | 'schedule'; botId?: string; phase: 'observed' | 'enable-pending' | 'enabled' | 'disable-pending' }[] }
const RECOVERY_PAUSE = 'Slack recovery paused: ledger entry is outside pure slack.message scope, has unknown or mismatched bot ownership, or its task is gone; ledger retained and new takeover paused'
class RecoveryPause extends Error { constructor() { super(RECOVERY_PAUSE); this.name = 'RecoveryPause' } }

/** A durable intent precedes every enable; cancellation never erases an outstanding obligation. */
export function createFailoverController(deps: FailoverDeps) {
	let config: ElectionConfig | undefined
	let state: FailoverState | undefined
	let generation = 0
	let running: Promise<void> | null = null
	let stopping: Promise<void> | null = null
	let settled: Promise<void> = Promise.resolve()
	let disposed = false
	let invalidated = false
	let loaded = false
	let recovery = true
	// This host enabled the Slack tasks and is the one currently serving them.
	let serving = false
	// Survives later ticks after the desired role is already standby. Cleared only once a fresh heartbeat confirms the higher host's enable.
	let awaitingEnableConfirmation = false
	// Highest-priority host accepts messages only after the post-enable heartbeat publication succeeds.
	let enableConfirmed = false
	let ledger: AutomationLedger = { version: 1, entries: [] }
	const retries = new Map<string, { attempts: number; after: number }>()
	const emit = (): void => { if (state) deps.onState(JSON.parse(JSON.stringify(state)) as FailoverState) }
	const allowed = (): boolean => !!config && !excludedHost(config)
	const failed = (message: string): void => {
		if (!state) return
		state.activeLeader = null
		state.automationStatus = 'error'
		if (!state.errors.includes(message)) state.errors.push(message)
		emit()
	}
	const save = async (): Promise<void> => { await deps.saveLedger(JSON.parse(JSON.stringify(ledger)) as AutomationLedger) }
	const load = async (): Promise<void> => {
		if (loaded) return
		const raw = await deps.loadLedger()
		if (raw !== undefined && raw !== null) {
			const obj = record(raw)
			if (obj.version !== 1 || !Array.isArray(obj.entries) || obj.entries.some((entry) => {
				const e = record(entry)
				const kindOk = e.kind === undefined || e.kind === 'event' || e.kind === 'schedule'
				const botOk = e.botId === undefined || (typeof e.botId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(e.botId))
				return typeof e.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(e.id) ||
					typeof e.prefix !== 'string' || !e.prefix.trim() || !['observed', 'enable-pending', 'enabled', 'disable-pending'].includes(String(e.phase)) ||
					!kindOk || !botOk || (e.kind === undefined) !== (e.botId === undefined)
			})) throw new Error('Invalid automation recovery ledger')
			ledger = JSON.parse(JSON.stringify(raw)) as AutomationLedger
		}
		loaded = true
	}
	const attempt = async <T>(id: string, call: () => Promise<T>): Promise<T> => {
		if ((retries.get(id)?.after ?? 0) > deps.now()) throw new Error('automation_retry_backoff')
		try { const value = await call(); retries.delete(id); return value } catch {
			const attempts = (retries.get(id)?.attempts ?? 0) + 1
			retries.set(id, { attempts, after: deps.now() + Math.min(300_000, 60_000 * 2 ** Math.min(attempts - 1, 3)) })
			throw new Error('automation_cli_failed')
		}
	}
	const remember = async (id: string, prefix: string, phase: AutomationLedger['entries'][number]['phase'], botId?: string): Promise<void> => {
		const previous = ledger.entries.find((entry) => entry.id === id)
		const nextBot = botId ?? previous?.botId
		const nextKind = botId ? 'event' as const : previous?.kind
		if ((nextKind === undefined) !== (nextBot === undefined)) throw new Error('ledger_scope_incomplete')
		const stored = nextKind && nextBot ? { id, prefix, kind: nextKind, botId: nextBot, phase } : { id, prefix, phase }
		ledger.entries = [...ledger.entries.filter((entry) => entry.id !== id), stored]
		await save()
	}
	const forget = async (id: string): Promise<void> => {
		const previous = ledger.entries
		ledger.entries = previous.filter((entry) => entry.id !== id)
		try { await save() } catch { ledger.entries = previous; throw new Error('Ledger persistence failed') }
	}
	// A ledger entry is actionable only when the live task is still a pure local Slack message.
	// Out of scope, unknown owner, mismatched owner, or a missing task: do not edit, do not forget.
	const slackRecoveryTarget = (roster: unknown, bots: Set<string>, entry: AutomationLedger['entries'][number]): SlackAutomation | null => {
		const rows = record(roster).automations
		if (!Array.isArray(rows)) throw new Error('automation_contract_invalid')
		if (rows.filter((value) => record(value).id === entry.id).length !== 1) return null
		if (entry.kind !== undefined && entry.kind !== 'event') return null
		const prefixes = automationPrefixes(entry.prefix)
		if (!prefixes.length) return null
		const selected = selectSlackMessages(roster, prefixes, bots).rows.find((row) => row.id === entry.id)
		if (!selected || (entry.botId !== undefined && entry.botId !== selected.botId)) return null
		return selected
	}
	const cleanup = async (): Promise<boolean> => {
		if (!allowed()) return ledger.entries.length === 0
		if (!ledger.entries.length) return true
		try {
			const bots = localBotIds(await attempt('cleanup:bots', () => deps.cli(['bot', 'list'])))
			if (!allowed()) return false
			const roster = await attempt('cleanup:list', () => deps.cli(['automations', 'list']))
			const plan: { entry: AutomationLedger['entries'][number]; row: SlackAutomation }[] = []
			for (const entry of ledger.entries) {
				if (!allowed()) return false
				const row = slackRecoveryTarget(roster, bots, entry)
				// One unsafe entry pauses the whole recovery, including entries that would otherwise be cleaned.
				if (!row) throw new RecoveryPause()
				plan.push({ entry, row })
			}
			for (const { entry, row } of plan) {
				if (!allowed()) return false
				if (entry.phase === 'observed') { await forget(entry.id); continue }
				if (row.enabled) {
					await remember(entry.id, entry.prefix, 'disable-pending', row.botId)
					if (!allowed()) return false
					await attempt(`${entry.id}:false`, () => deps.cli(['automations', 'edit', entry.id, '--disabled']))
				}
				await forget(entry.id)
			}
			return true
		} catch (error) {
			failed(error instanceof RecoveryPause ? RECOVERY_PAUSE : 'Controlled automation recovery incomplete; durable ledger retained (bounded retry)')
			return false
		}
	}
	const configure = (cfg: ElectionConfig): void => {
		if (disposed) return
		invalidated = false
		if (JSON.stringify(cfg) === JSON.stringify(config)) return
		serving = false
		awaitingEnableConfirmation = false
		enableConfirmed = false
		config = cfg
		generation++
		recovery = true
		state = initialFailover(cfg)
		emit()
	}
	const reconcile = async (prefix: string, enabled: boolean, active: () => boolean): Promise<boolean> => {
		const prefixes = automationPrefixes(prefix)
		if (!allowed() || !prefixes.length) return false
		const summary = emptySlackSummary()
		if (state) state.slack = summary
		try {
			const bots = localBotIds(await attempt('bots:list', () => deps.cli(['bot', 'list'])))
			if (!active()) return false
			const loaded = await attempt(`list:${prefix}:${enabled}`, async () => {
				const roster = await deps.cli(['automations', 'list'])
				return { roster, selection: selectSlackMessages(roster, prefixes, bots) }
			})
			if (!active() || !allowed()) return false
			// Scope and ownership are checked against this roster before any remember, forget, or edit.
			for (const entry of ledger.entries) {
				if (!active() || !allowed()) return false
				if (!slackRecoveryTarget(loaded.roster, bots, entry)) throw new RecoveryPause()
			}
			const selection = loaded.selection
			summary.rejected = selection.rejected
			for (const row of selection.rows) {
				if (!active() || !allowed()) return false
				if (row.enabled === enabled) {
					if (!ledger.entries.some((entry) => entry.id === row.id)) await remember(row.id, row.prefix, 'observed', row.botId)
					summary.managed++; if (enabled) summary.enabled++
					continue
				}
				await remember(row.id, row.prefix, enabled ? 'enable-pending' : 'disable-pending', row.botId)
				if (!active() || !allowed()) return false
				try { await attempt(`${row.id}:${enabled}`, () => deps.cli(['automations', 'edit', row.id, enabled ? '--enabled' : '--disabled'])) }
				catch { recovery = true; return false }
				if (enabled) {
					await remember(row.id, row.prefix, 'enabled', row.botId)
					// A submitted enable may complete after disable/unload. Compensate while alive.
					if (!active()) { recovery = true; await cleanup(); return false }
				} else await forget(row.id)
				summary.managed++; if (enabled) summary.enabled++
			}
			return active()
		} catch (error) {
			if (error instanceof RecoveryPause) failed(RECOVERY_PAUSE)
			recovery = true
			return false
		}
	}
	const run = async (): Promise<void> => {
		if (!config || !state || disposed || invalidated) return
		const cfg = config
		const epoch = generation
		const active = (): boolean => !disposed && !invalidated && epoch === generation && allowed()
		// Exclusions precede CLI, probes and failover Git, including restart recovery.
		await load()
		if (excludedHost(cfg)) {
			if (epoch !== generation || disposed) return
			state = initialFailover(cfg)
			state.checkedAt = deps.now()
			if (ledger.entries.length) failed('Excluded host: recovery ledger retained; automation cleanup is prohibited')
			emit()
			return
		}
		if (!active()) return
		if (recovery) {
			if (!await cleanup()) return
			if (!active()) return
			recovery = false
		}
		if (!cfg.failoverEnabled) { state.automationStatus = 'unmanaged'; state.errors = []; emit(); return }
		// Non-leaders debounce. A host that still holds the tasks keeps evaluating, so a missing confirmation cannot expire into a disable.
		if (!awaitingEnableConfirmation && !isLeader(state.role) && state.checkedAt !== null && deps.now() >= state.checkedAt && deps.now() - state.checkedAt < cfg.peerProbeIntervalSeconds * 1000) return
		const next: FailoverState = { ...state, activeLeader: null, checkedAt: deps.now(), errors: [...cfg.failoverErrors], peers: [], onlineCandidates: [], slack: emptySlackSummary() }
		const position = cfg.priorityOrder.indexOf(cfg.hostTag)
		const higher = cfg.priorityOrder.slice(0, Math.max(0, position)).filter((h) => h !== 'ant')
		let holdAutomations = false
		if (position < 0) next.errors.push('This host is not in priorityOrder')
		if (!cfg.repoUrl) next.errors.push('Configure a shared repository before enabling failover')
		if (state.checkedAt !== null && deps.now() < state.checkedAt) next.errors.push('Local clock moved backwards; promotion suppressed')
		if (next.errors.length) {
			next.role = 'disabled'
			next.consecutiveFailures = 0
		} else if (!higher.length) {
			next.role = 'leader'
			next.consecutiveFailures = 0
		} else {
			let addresses = { ...cfg.peerHostMap }
			if (higher.some((h) => !addresses[h])) {
				try { addresses = { ...pairedAddresses(await deps.cli(['environment', 'list']), higher), ...addresses } }
				catch { next.errors.push('Paired environment lookup failed; configure peerHostMap or check local Orca CLI') }
			}
			if (!active()) return
			next.peers = await Promise.all(higher.map(async (hostTag): Promise<PeerObservation> => ({ hostTag,
				direct: addresses[hostTag] ? await deps.probe(addresses[hostTag]).catch(() => false) ? 'reachable' : 'unreachable' : 'unknown', heartbeat: 'unknown' })))
			if (!active()) return
			if (next.peers.some((p) => p.direct === 'reachable')) {
				next.role = 'standby'
				next.consecutiveFailures = 0
				// Desired role becomes standby on the first yield. The hold has to outlive that role, and a missing heartbeat is not a confirmation.
				if (isLeader(state.role) || awaitingEnableConfirmation || serving) {
					try {
						const values = await deps.readHeartbeats(higher, active)
						if (!active()) return
						for (const peer of next.peers) peer.heartbeat = heartbeatStatus(values[peer.hostTag], peer.hostTag, deps.now(), cfg.publicHeartbeatTtlSeconds)
						const confirmed = next.peers.some((p) => p.direct === 'reachable' && p.heartbeat === 'fresh')
						holdAutomations = !confirmed
						if (!confirmed) awaitingEnableConfirmation = true
					} catch {
						if (!active()) return
						holdAutomations = true
						awaitingEnableConfirmation = true
						next.errors.push('Fresh Git heartbeat check failed; automation retreat suppressed')
					}
				}
			} else {
				next.consecutiveFailures = Math.min(cfg.failoverThreshold, state.consecutiveFailures + 1)
				next.role = 'standby'
				if (next.peers.some((p) => p.direct === 'unknown')) next.errors.push('Higher-priority peer address is unknown; promotion suppressed')
				else if (next.consecutiveFailures >= cfg.failoverThreshold) {
					try {
						const values = await deps.readHeartbeats(higher, active)
						if (!active()) return
						for (const peer of next.peers) peer.heartbeat = heartbeatStatus(values[peer.hostTag], peer.hostTag, deps.now(), cfg.publicHeartbeatTtlSeconds)
						if (next.peers.some((p) => p.heartbeat === 'fresh')) next.role = 'partition-standby'
						else if (next.peers.every((p) => ['expired', 'missing'].includes(p.heartbeat))) next.role = 'failover-leader'
						else { next.role = 'partition-standby'; next.errors.push('Invalid or future public heartbeat; promotion suppressed') }
					} catch { next.role = 'partition-standby'; next.errors.push('Fresh Git heartbeat check failed; promotion suppressed') }
				}
			}
		}
		if (!active()) return
		next.desiredRole = next.role
		next.onlineCandidates = cfg.priorityOrder.filter((tag) => tag !== 'ant' && (tag === cfg.hostTag && !next.errors.length || next.peers.some((p) => p.hostTag === tag && (p.direct === 'reachable' || p.heartbeat === 'fresh'))))
		next.automationStatus = 'pending'
		state = next
		emit()
		// Promotion rechecks higher heartbeats and publishes before any enable.
		// The highest-priority host enables first and publishes only after that edit is confirmed.
		if (higher.length > 0 && isLeader(next.role)) {
			try { const warnings = await deps.publishHeartbeat(active); if (warnings && active()) next.errors.push(...warnings) }
			catch {
				if (!active()) return
				next.role = 'partition-standby'
				next.errors.push('Public heartbeat publication failed; promotion suppressed')
			}
		}
		if (!active()) return
		const enableAutomations = holdAutomations || isLeader(next.role)
		const ok = !cfg.failoverErrors.some((e) => e.startsWith('failoverAutomationPrefix')) &&
			await reconcile(cfg.failoverAutomationPrefix, enableAutomations, active)
		if (!active()) return
		if (ok && higher.length > 0 && enableAutomations && isLeader(next.role)) serving = true
		if (ok && !enableAutomations) { serving = false; awaitingEnableConfirmation = false }
		if (higher.length === 0 && isLeader(next.role)) {
			if (!ok) enableConfirmed = false
			else {
				try {
					const warnings = await deps.publishHeartbeat(active)
					if (!active()) return
					enableConfirmed = true
					if (warnings) next.errors.push(...warnings)
				} catch {
					if (!active()) return
					enableConfirmed = false
					next.errors.push('Public heartbeat publication failed after enable; standby retreat waits for a fresh heartbeat')
				}
			}
		}
		if (!active()) return
		next.automationStatus = ok ? 'applied' : 'error'
		if (!ok) {
			const paused = next.errors.includes(RECOVERY_PAUSE)
			if (!paused) next.errors.push('Controlled automation update failed; check local CLI (bounded retry)')
			// A pause already retained the ledger. Cleanup stays for the next tick so this one does not write.
			if (!paused && isLeader(next.role)) { recovery = true; await cleanup() }
			if (next.slack) next.slack = { ...next.slack, managed: 0, enabled: 0 }
		}
		if (!active()) return
		next.activeLeader = ok && isLeader(next.role) ? cfg.hostTag : null
		emit()
	}
	const higherHosts = (): string[] => {
		if (!config) return []
		const position = config.priorityOrder.indexOf(config.hostTag)
		return config.priorityOrder.slice(0, Math.max(0, position)).filter((host) => host !== 'ant')
	}
	// Heartbeat check and any local disable finish before the caller treats this message as visible.
	const acceptMessage = async (messageId: string): Promise<boolean> => {
		if (typeof messageId !== 'string' || messageId.length === 0 || disposed || invalidated || !config || !state) return false
		const higher = higherHosts()
		if (!higher.length) return enableConfirmed && isLeader(state.role)
		if (!serving) return false
		let confirmed = false
		try {
			const values = await deps.readHeartbeats(higher, () => !disposed && !invalidated)
			if (disposed || invalidated || !config) return false
			confirmed = higher.some((host) => heartbeatStatus(values[host], host, deps.now(), config.publicHeartbeatTtlSeconds) === 'fresh')
		} catch {
			return true
		}
		if (!confirmed) return true
		const epoch = generation
		const active = (): boolean => !disposed && !invalidated && epoch === generation && allowed()
		const released = await reconcile(config.failoverAutomationPrefix, false, active)
		if (released && state) {
			serving = false
			awaitingEnableConfirmation = false
			state.role = 'standby'
			state.desiredRole = 'standby'
			state.activeLeader = null
			state.automationStatus = 'applied'
			state.checkedAt = deps.now()
			emit()
		}
		return false
	}
	const tick = (): Promise<void> => {
		if (disposed) return Promise.resolve()
		if (running) return running
		running = (async () => {
			let epoch: number
			do { epoch = generation; await run() } while (!disposed && !invalidated && generation !== epoch)
		})().catch(() => { failed('Failover evaluation or ledger access failed; promotion suppressed') }).finally(() => { running = null })
		return running
	}
	const dispose = (): Promise<void> => {
		if (stopping) return stopping
		disposed = true
		generation++
		if (state) {
			state = { ...state, enabled: false, lifecycle: 'stopped', role: 'disabled', desiredRole: 'disabled', activeLeader: null, checkedAt: null, onlineCandidates: [], automationStatus: 'pending' }
			emit()
		}
		const finish = settled = (async () => {
			if (running) await running
			try {
				await load()
				const ok = await cleanup()
				if (state) {
					state.automationStatus = ok ? 'unmanaged' : 'error'
					if (!ok) failed(allowed() ? 'Stopped with pending recovery; ledger retained' : 'Excluded host: recovery ledger retained; automation cleanup is prohibited')
					emit()
				}
			} catch { failed('Stopped with uncertain recovery ledger; retry on next startup') }
		})()
		stopping = new Promise((resolve) => {
			const timer = setTimeout(() => { failed('Stop deadline reached; outstanding commands require compensation/restart recovery'); resolve() }, deps.stopTimeoutMs ?? 30_000)
			void finish.finally(() => { clearTimeout(timer); resolve() })
		})
		return stopping
	}
	return { configure, tick, acceptMessage, state: () => state, needsRecovery: () => recovery && ledger.entries.length > 0 && allowed(),
		invalidate: () => { invalidated = true; generation++ }, dispose, settled: () => settled }
}
