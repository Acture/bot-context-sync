import { createConnection } from 'node:net'
import { createHash } from 'node:crypto'
import { slugifyHostTag } from './config.ts'
import type { OrcaCli } from './cards.ts'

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
	if (!prefix.trim() || prefix.length > 120 || /[\x00-\x1f\x7f]/.test(prefix)) errors.push('failoverAutomationPrefix must be non-empty, single-line text (up to 120 characters)')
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

/** Only bot, event-only Slack message automations. Mixed schedules/sources and mentions are excluded. */
export function controlledAutomations(value: unknown, prefix: string): { id: string; enabled: boolean }[] {
	if (!prefix.trim()) return []
	const rows = record(value).automations
	const items = record(value).items
	if (!Array.isArray(rows) || !Array.isArray(items)) throw new Error('automation_contract_invalid')
	const localIds = new Set(items.map(record).filter((item) => record(item.selector).kind === 'self').map((item) => item.automationId))
	return rows.map(record).filter((a) =>
		localIds.has(a.id) && a.executionTargetType === 'local' && a.executionTargetId === 'local' && a.schedulerOwner === 'local_host_service' &&
		typeof a.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(a.id) &&
		typeof a.name === 'string' && a.name.startsWith(prefix) && typeof a.enabled === 'boolean' &&
		typeof record(a.bot).botId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(record(a.bot).botId as string) && !a.once &&
		a.dtstart === null && a.rrule === null &&
		Array.isArray(a.on) && a.on.length > 0 && a.on.every((t) => record(t).source === 'slack' && record(t).event === 'message')
	).map((a) => ({ id: a.id as string, enabled: a.enabled as boolean }))
}

export const isLeader = (role: FailoverRole): boolean => role === 'leader' || role === 'failover-leader'
export const excludedHost = (cfg: { hostTag: string; pullOnly: boolean }): boolean => cfg.pullOnly || slugifyHostTag(cfg.hostTag.normalize('NFKC')) === 'ant'
export const failoverConfigurationId = (cfg: FailoverConfig): string => createHash('sha256').update(JSON.stringify([
	cfg.priorityOrder, cfg.failoverAutomationPrefix, cfg.peerProbeIntervalSeconds, cfg.failoverThreshold, cfg.publicHeartbeatTtlSeconds
])).digest('hex')
export function initialFailover(cfg: ElectionConfig): FailoverState {
	const role = cfg.failoverEnabled && !excludedHost(cfg) ? 'standby' : 'disabled'
	return { schemaVersion: 1, configurationId: failoverConfigurationId(cfg), lifecycle: 'running', desiredRole: role, activeLeader: null, hostTag: cfg.hostTag, priorityOrder: cfg.priorityOrder, role, enabled: cfg.failoverEnabled && !excludedHost(cfg),
		checkedAt: null, staleAfterMs: Math.max(60_000, cfg.peerProbeIntervalSeconds * 3000), consecutiveFailures: 0, peers: [], onlineCandidates: [], automationStatus: 'unmanaged', errors: [] }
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

export type AutomationLedger = { version: 1; entries: { id: string; prefix: string; phase: 'observed' | 'enable-pending' | 'enabled' | 'disable-pending' }[] }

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
	let ledger: AutomationLedger = { version: 1, entries: [] }
	const retries = new Map<string, { attempts: number; after: number }>()
	const emit = (): void => { if (state) deps.onState({ ...state, errors: [...state.errors] }) }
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
				return typeof e.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(e.id) ||
					typeof e.prefix !== 'string' || !e.prefix.trim() || !['observed', 'enable-pending', 'enabled', 'disable-pending'].includes(String(e.phase))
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
	const remember = async (id: string, prefix: string, phase: AutomationLedger['entries'][number]['phase']): Promise<void> => {
		ledger.entries = [...ledger.entries.filter((entry) => entry.id !== id), { id, prefix, phase }]
		await save()
	}
	const forget = async (id: string): Promise<void> => {
		const previous = ledger.entries
		ledger.entries = previous.filter((entry) => entry.id !== id)
		try { await save() } catch { ledger.entries = previous; throw new Error('Ledger persistence failed') }
	}
	// Recovery only edits IDs whose current public CLI record still matches the recorded scope.
	const cleanup = async (): Promise<boolean> => {
		if (!allowed()) return ledger.entries.length === 0
		if (!ledger.entries.length) return true
		try {
			const roster = await attempt('cleanup:list', () => deps.cli(['automations', 'list']))
			for (const entry of [...ledger.entries]) {
				if (!allowed()) return false
				if (entry.phase === 'observed') { await forget(entry.id); continue }
				const row = controlledAutomations(roster, entry.prefix).find((row) => row.id === entry.id)
				if (!row) throw new Error('Managed automation no longer matches its recorded local scope')
				if (row.enabled) {
					await remember(entry.id, entry.prefix, 'disable-pending')
					if (!allowed()) return false
					await attempt(`${entry.id}:false`, () => deps.cli(['automations', 'edit', entry.id, '--disabled']))
				}
				await forget(entry.id)
			}
			return true
		} catch { failed('Controlled automation recovery incomplete; durable ledger retained (bounded retry)'); return false }
	}
	const configure = (cfg: ElectionConfig): void => {
		if (disposed) return
		invalidated = false
		if (JSON.stringify(cfg) === JSON.stringify(config)) return
		config = cfg
		generation++
		recovery = true
		state = initialFailover(cfg)
		emit()
	}
	const reconcile = async (prefix: string, enabled: boolean, active: () => boolean): Promise<boolean> => {
		if (!allowed() || !prefix.trim()) return false
		try {
			const rows = await attempt(`list:${prefix}:${enabled}`, async () => controlledAutomations(await deps.cli(['automations', 'list']), prefix))
			for (const row of rows) {
				if (!active() || !allowed()) return false
				if (row.enabled === enabled) {
					if (!ledger.entries.some((entry) => entry.id === row.id)) await remember(row.id, prefix, 'observed')
					continue
				}
				await remember(row.id, prefix, enabled ? 'enable-pending' : 'disable-pending')
				if (!active() || !allowed()) return false
				try { await attempt(`${row.id}:${enabled}`, () => deps.cli(['automations', 'edit', row.id, enabled ? '--enabled' : '--disabled'])) }
				catch { recovery = true; return false }
				if (enabled) {
					await remember(row.id, prefix, 'enabled')
					// A submitted enable may complete after disable/unload. Compensate while alive.
					if (!active()) { recovery = true; await cleanup(); return false }
				} else await forget(row.id)
			}
			return active()
		} catch { recovery = true; return false }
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
		if (!isLeader(state.role) && state.checkedAt !== null && deps.now() >= state.checkedAt && deps.now() - state.checkedAt < cfg.peerProbeIntervalSeconds * 1000) return
		const next: FailoverState = { ...state, activeLeader: null, checkedAt: deps.now(), errors: [...cfg.failoverErrors], peers: [], onlineCandidates: [] }
		const position = cfg.priorityOrder.indexOf(cfg.hostTag)
		const higher = cfg.priorityOrder.slice(0, Math.max(0, position)).filter((h) => h !== 'ant')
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
		// The transaction rechecks higher heartbeats against its fetched tree before publishing.
		// No enable may be issued until this publication has been acknowledged.
		if (isLeader(next.role)) {
			try { const warnings = await deps.publishHeartbeat(active); if (warnings && active()) next.errors.push(...warnings) }
			catch {
				if (!active()) return
				next.role = 'partition-standby'
				next.errors.push('Public heartbeat publication failed; promotion suppressed')
			}
		}
		if (!active()) return
		const ok = !cfg.failoverErrors.some((e) => e.startsWith('failoverAutomationPrefix')) &&
			await reconcile(cfg.failoverAutomationPrefix, isLeader(next.role), active)
		if (!active()) return
		next.automationStatus = ok ? 'applied' : 'error'
		if (!ok) {
			next.errors.push('Controlled automation update failed; check local CLI (bounded retry)')
			if (isLeader(next.role)) { recovery = true; await cleanup() }
		}
		if (!active()) return
		next.activeLeader = ok && isLeader(next.role) ? cfg.hostTag : null
		emit()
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
	return { configure, tick, state: () => state, needsRecovery: () => recovery && ledger.entries.length > 0 && allowed(),
		invalidate: () => { invalidated = true; generation++ }, dispose, settled: () => settled }
}
