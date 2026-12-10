import { assert, test } from 'orca/testing'
import { parseConfig } from './config.ts'
import { localCliOptions } from './cards.ts'
import { controlledAutomations, createFailoverController, heartbeatStatus, pairedAddresses, parseFailoverConfig, type ElectionConfig, type FailoverState, type AutomationLedger } from './failover.ts'

const NOW = 1_800_000_000_000
const automation = (extra: Record<string, unknown> = {}) => ({ id: 'auto-1', name: 'Slack｜Inbox', enabled: false, bot: { botId: 'bot-1', runsIn: 'new', resultsTo: 'inbox' }, schedulerOwner: 'local_host_service', executionTargetType: 'local', executionTargetId: 'local',
	on: [{ id: 'event-1', source: 'slack', event: 'message', in: [], from: [], names: [] }], rrule: null, dtstart: null, nextRunAt: null, once: null, ...extra })
const config = (extra: Record<string, unknown> = {}): ElectionConfig => parseConfig({ failoverEnabled: true, hostTag: 'desktop', priorityOrder: 'laptop,desktop,backup',
	repoUrl: 'https://example.com/context.git', peerHostMap: '{"laptop":{"hostname":"laptop.example"}}', ...extra }, 'linux', 'desktop', '/tmp/test-home')
const roster = (rows: ReturnType<typeof automation>[]) => ({ automations: rows, items: rows.map((row) => ({ automationId: row.id, selector: { kind: 'self' } })) })

function harness(cfg = config()) {
	let now = NOW
	let reachable = false
	let values: Record<string, unknown> = { laptop: null }
	let fetchError = false
	let cliError = false
	let publishError = false
	let rows = [automation()]
	let fetches = 0
	let publications = 0
	const probes: string[] = []
	const calls: string[][] = []
	const states: FailoverState[] = []
	const controller = createFailoverController({ loadLedger: async () => null, saveLedger: async () => {},
		cli: async (args) => {
			calls.push(args)
			if (cliError) throw new Error('private CLI error must not leak')
			if (args[0] === 'bot') return { bots: [{ id: 'bot-1' }] }
			if (args[0] === 'environment') return { environments: [] }
			if (args[1] === 'list') return roster(rows)
			rows = rows.map((row) => row.id === args[2] ? { ...row, enabled: args[3] === '--enabled' } : row)
			return {}
		},
		probe: async (target) => { probes.push(target.hostname); return reachable },
		readHeartbeats: async () => { fetches++; if (fetchError) throw new Error('network/auth'); return values },
		publishHeartbeat: async (active) => { if (publishError) throw new Error('unconfirmed'); if (active()) publications++ },
		now: () => now,
		onState: (state) => states.push(state)
	})
	controller.configure(cfg)
	return { controller, calls, states, probes,
		state: () => controller.state()!, counts: () => ({ fetches, publications }),
		setReachable: (v: boolean) => { reachable = v }, setValues: (v: Record<string, unknown>) => { values = v },
		setFetchError: (v: boolean) => { fetchError = v }, setCliError: (v: boolean) => { cliError = v },
		setPublishError: () => { publishError = true },
		at: () => now,
		tick: async (advance = true) => { if (advance) now += 30_000; await controller.tick() }
	}
}

test('strict priorities, host normalization, numeric bounds, and safe address mapping', () => {
	assert.deepEqual(parseFailoverConfig({ priorityOrder: ' Laptop , DESKTOP ' }).priorityOrder, ['laptop', 'desktop'])
	const omitted = parseFailoverConfig({ priorityOrder: 'laptop' })
	assert.equal(omitted.peerProbeIntervalSeconds, 30)
	assert.equal(omitted.failoverErrors.length, 0)
	const atCap = parseFailoverConfig({ priorityOrder: 'laptop', peerProbeIntervalSeconds: 3600 })
	assert.equal(atCap.peerProbeIntervalSeconds, 3600)
	assert.equal(atCap.failoverErrors.length, 0)
	assert.equal(parseConfig({ hostTag: ' ＡＮＴ ' }).hostTag, 'ant')
	for (const priorityOrder of ['', 'a,a', 'A, a', '../a,b', 'a,,b', 'a/b,b', 'a.,b', 'a,constructor,constructor']) assert.ok(parseFailoverConfig({ priorityOrder }).failoverErrors.length)
	for (const key of ['peerProbeIntervalSeconds', 'failoverThreshold', 'publicHeartbeatTtlSeconds']) {
		for (const value of [0, -1, NaN, Infinity, '3', 1.5]) assert.ok(parseFailoverConfig({ priorityOrder: 'a', [key]: value }).failoverErrors.some((e) => e.startsWith(key)))
	}
	assert.ok(parseFailoverConfig({ priorityOrder: 'a', peerHostMap: '{"../a":{"hostname":"peer.example"}}' }).failoverErrors.length)
	assert.ok(parseFailoverConfig({ priorityOrder: 'a', peerHostMap: '{"a":{"hostname":"peer; command"}}' }).failoverErrors.length)
	assert.ok(parseFailoverConfig({ priorityOrder: 'a', failoverAutomationPrefix: ' ' }).failoverErrors.length)
	assert.deepEqual({ ...pairedAddresses({ environments: [{ name: 'Laptop', preferredEndpointId: 'private', endpoints: [{ id: 'private', endpoint: 'http://laptop.example:7777' }] }] }, ['laptop']) }, { laptop: { hostname: 'laptop.example', port: 7777 } })
	assert.deepEqual(Object.keys(pairedAddresses({ environments: [{ name: 'Laptop', endpoints: [{ endpoint: 'http://secret@laptop.example' }] }] }, ['laptop'])), [])
})

test('consecutive cycles debounce, recovery resets, and only higher peers are probed', async () => {
	const h = harness()
	await h.tick(); await h.tick()
	assert.equal(h.state().role, 'standby')
	assert.equal(h.counts().fetches, 0)
	await h.tick(false)
	assert.equal(h.state().consecutiveFailures, 2)
	h.setReachable(true); await h.tick()
	assert.equal(h.state().consecutiveFailures, 0)
	h.setReachable(false); await h.tick(); await h.tick()
	assert.equal(h.counts().fetches, 0)
	await h.tick()
	assert.equal(h.state().role, 'failover-leader')
	assert.equal(h.counts().publications, 1)
	assert.deepEqual([...new Set(h.probes)], ['laptop.example'])
	assert.deepEqual(h.state().onlineCandidates, ['desktop'])
	h.setReachable(true); await h.tick()
	assert.equal(h.state().role, 'standby')
	assert.equal(h.state().consecutiveFailures, 0)
	assert.deepEqual(h.state().onlineCandidates, ['laptop', 'desktop'])
	assert.deepEqual(h.calls.filter((c) => c[1] === 'edit').map((c) => c[3]), ['--enabled'])
	await h.tick()
	assert.equal(h.state().role, 'standby')
	assert.deepEqual(h.calls.filter((c) => c[1] === 'edit').map((c) => c[3]), ['--enabled'])
	h.setValues({ laptop: { hostTag: 'laptop', timestamp: h.at() } })
	await h.tick()
	assert.deepEqual(h.calls.filter((c) => c[1] === 'edit').map((c) => c[3]), ['--enabled', '--disabled'])
})

test('fresh public heartbeat suppresses partition takeover; only successful expired/missing checks promote', async () => {
	const h = harness()
	h.setValues({ laptop: { hostTag: 'laptop', timestamp: NOW } })
	await h.tick(); await h.tick(); await h.tick()
	assert.equal(h.state().role, 'partition-standby')
	assert.equal(h.counts().publications, 0)
	assert.deepEqual(h.state().onlineCandidates, ['laptop', 'desktop'])
	h.setValues({ laptop: { hostTag: 'laptop', timestamp: NOW - 600_000 } }); await h.tick()
	assert.equal(h.state().role, 'failover-leader')
	h.setFetchError(true); await h.tick()
	assert.equal(h.state().role, 'partition-standby')
	assert.ok(h.state().errors.some((e) => e.includes('Git')))
	assert.equal(h.calls.filter((c) => c[3] === '--disabled').length, 1)
})

test('invalid, future, mismatched and absent heartbeat values are never treated as expired', async () => {
	assert.equal(heartbeatStatus(null, 'a', NOW, 180), 'missing')
	assert.equal(heartbeatStatus(undefined, 'a', NOW, 180), 'invalid')
	assert.equal(heartbeatStatus({ hostTag: 'a', timestamp: NOW + 20_000 }, 'a', NOW, 180), 'fresh')
	assert.equal(heartbeatStatus({ hostTag: 'a', timestamp: NOW + 31_000 }, 'a', NOW, 180), 'future')
	assert.equal(heartbeatStatus({ hostTag: 'b', timestamp: NOW }, 'a', NOW, 180), 'invalid')
	assert.equal(heartbeatStatus({ hostTag: 'a', timestamp: 'not a date' }, 'a', NOW, 180), 'invalid')
	assert.equal(heartbeatStatus({ hostTag: 'a', timestamp: new Date(NOW - 180_001).toISOString() }, 'a', NOW, 180), 'expired')
	for (const value of [{ hostTag: 'laptop', timestamp: 'bad' }, { hostTag: 'laptop', timestamp: NOW + 600_000 }, undefined]) {
		const h = harness(config({ failoverThreshold: 1 })); h.setValues({ laptop: value }); await h.tick()
		assert.equal(h.state().role, 'partition-standby'); assert.equal(h.counts().publications, 0)
	}
})

test('highest eligible peer leads immediately; default disabled, ant and pull-only never publish or probe', async () => {
	const top = harness(config({ priorityOrder: 'ant,desktop,backup' })); await top.tick()
	assert.equal(top.state().role, 'leader'); assert.equal(top.probes.length, 0)
	for (const settings of [{ hostTag: ' ＡＮＴ ', priorityOrder: 'ant,desktop' }, { pullOnly: true, priorityOrder: 'desktop' }]) {
		const h = harness(config(settings)); await h.tick(); await h.tick(); await h.tick()
		assert.equal(h.state().role, 'disabled'); assert.equal(h.probes.length, 0)
		assert.deepEqual(h.counts(), { fetches: 0, publications: 0 })
		assert.equal(h.calls.some((c) => c[3] === '--enabled'), false)
	}
	const off = harness(config({ failoverEnabled: false })); await off.tick()
	assert.deepEqual(off.calls, []); assert.deepEqual(off.probes, []); assert.deepEqual(off.counts(), { fetches: 0, publications: 0 })
	const missing = harness(config({ priorityOrder: 'laptop' })); await missing.tick()
	assert.equal(missing.state().role, 'disabled'); assert.ok(missing.state().errors.some((e) => e.includes('not in')))
})

test('prefix and trigger allowlist excludes schedules, mentions, mixed sources and non-bots', () => {
	const rows = [automation(), automation({ id: 'other', name: 'Other｜Inbox' }), automation({ id: 'timer', dtstart: NOW }),
		automation({ id: 'mixed', on: [{ source: 'slack', event: 'message' }, { source: 'github', event: 'comment' }] }),
		automation({ id: 'mention', on: [{ source: 'slack', event: 'mentioned' }] }), automation({ id: 'plain', bot: null }),
		automation({ id: '--bad' }), automation({ id: 'once', once: { by: NOW } }), automation({ id: 'remote', executionTargetType: 'ssh' }), automation({ id: 'remote-owner', schedulerOwner: 'remote_host_service' })]
	assert.deepEqual(controlledAutomations(roster(rows), 'Slack｜', new Set(['bot-1'])), [{ id: 'auto-1', enabled: false }])
	assert.deepEqual(controlledAutomations({ automations: [automation()], items: [{ automationId: 'auto-1', selector: { kind: 'ssh' } }] }, 'Slack｜', new Set(['bot-1'])), [])
	assert.deepEqual(controlledAutomations({ automations: rows }, '', new Set(['bot-1'])), [])
	const opts = localCliOptions(['automations', 'edit', 'id', '--enabled'], { ORCA_ENVIRONMENT: 'remote', ORCA_PAIRING_CODE: 'private', ORCA_SESSION_ID: 'x', PATH: 'keep' })
	assert.deepEqual(opts.args, ['automations', 'edit', 'id', '--enabled', '--environment', 'local', '--json'])
	assert.deepEqual(opts.env, { PATH: 'keep' })
	assert.deepEqual(localCliOptions(['environment', 'list']).args, ['environment', 'list', '--json'])
})

test('ant never observes higher peers or edits automations', async () => {
	const h = harness(config({ hostTag: 'ant', priorityOrder: 'laptop,ant', failoverThreshold: 1 }))
	h.setValues({ laptop: { hostTag: 'laptop', timestamp: NOW } })
	await h.tick()
	assert.equal(h.state().role, 'disabled')
	assert.deepEqual(h.state().onlineCandidates, []); assert.deepEqual(h.counts(), { fetches: 0, publications: 0 }); assert.deepEqual(h.calls, [])
	assert.equal(h.counts().publications, 0)
	assert.equal(h.calls.some((c) => c[3] === '--enabled'), false)
})

test('failed takeover heartbeat publication retreats conservatively and disables controlled entries', async () => {
	const h = harness(config({ failoverThreshold: 1 }))
	h.setPublishError(); await h.tick()
	assert.equal(h.state().role, 'partition-standby')
	assert.equal(h.counts().publications, 0)
	assert.deepEqual(h.calls.filter((c) => c[1] === 'edit'), [])
})

test('rapid prefix changes preserve cleanup of every previously controlled scope', async () => {
	const h = harness(config({ priorityOrder: 'desktop' })); await h.tick()
	h.controller.configure(config({ priorityOrder: 'desktop', failoverAutomationPrefix: 'New｜' }))
	h.controller.configure(config({ priorityOrder: 'desktop', failoverAutomationPrefix: 'Final｜', failoverEnabled: false }))
	await h.tick()
	assert.equal(h.state().role, 'disabled')
	assert.deepEqual(h.calls.filter((c) => c[1] === 'edit').map((c) => c[3]), ['--enabled', '--disabled'])
})

test('idempotent edits, CLI failure backoff and disabled cleanup accurately report state', async () => {
	const h = harness(config({ priorityOrder: 'desktop' })); await h.tick(); await h.tick()
	assert.equal(h.calls.filter((c) => c[1] === 'edit').length, 1)
	h.setCliError(true); await h.tick(); const count = h.calls.length; await h.tick()
	assert.equal(h.calls.length, count); assert.equal(h.state().automationStatus, 'error')
	assert.equal(JSON.stringify(h.state()).includes('private'), false)
	h.setCliError(false); h.controller.configure(config({ priorityOrder: 'desktop', failoverEnabled: false })); await h.tick()
	assert.equal(h.state().role, 'disabled')
	assert.ok(h.calls.some((c) => c[3] === '--disabled'))
})

test('configuration changes and unload fence delayed probes and CLI actions', async () => {
	let resolve!: (value: boolean) => void
	let publications = 0
	const calls: string[][] = []
	const controller = createFailoverController({ loadLedger: async () => null, saveLedger: async () => {}, cli: async (args) => { calls.push(args); if (args[0] === 'bot') return { bots: [{ id: 'bot-1' }] }; return roster([automation()]) },
		probe: () => new Promise((r) => { resolve = r }), readHeartbeats: async () => ({ laptop: null }),
		publishHeartbeat: async () => { publications++ }, now: () => NOW, onState: () => {} })
	controller.configure(config({ failoverThreshold: 1 }))
	const pending = controller.tick()
	await new Promise<void>((r) => setImmediate(r))
	controller.invalidate(); controller.configure(config({ failoverEnabled: false }))
	resolve(false); await pending
	assert.equal(publications, 0); assert.equal(calls.some((c) => c[3] === '--enabled'), false)
	controller.configure(config({ failoverThreshold: 1 })); const pending2 = controller.tick(); await new Promise<void>((r) => setImmediate(r))
	const stopped = controller.dispose(); resolve(false); await pending2; await stopped
	assert.equal(publications, 0)
})

function lifecycle(store: { ledger?: AutomationLedger; enabled: boolean }, options: { lateEnable?: Promise<void>; failDisable?: boolean; failEnable?: boolean; timeout?: number; publishWarnings?: string[] } = {}) {
	const events: string[] = []
	const states: FailoverState[] = []
	let now = NOW
	const controller = createFailoverController({
		loadLedger: async () => store.ledger,
		saveLedger: async (ledger) => { store.ledger = JSON.parse(JSON.stringify(ledger)) as AutomationLedger; events.push('save:' + ledger.entries.map((e) => e.phase).join(',')) },
		cli: async (args) => {
			if (args[0] === 'bot') return { bots: [{ id: 'bot-1' }] }
			if (args[1] === 'list') { events.push('list'); return roster([automation({ enabled: store.enabled })]) }
			events.push(args[3])
			if (args[3] === '--enabled') {
				await options.lateEnable
				store.enabled = true
				if (options.failEnable) throw new Error('ambiguous enable acknowledgement')
			} else {
				if (options.failDisable) throw new Error('disable failed')
				store.enabled = false
			}
			return {}
		},
		probe: async () => { events.push('probe'); return false },
		readHeartbeats: async () => { events.push('fetch'); return { laptop: null } },
		publishHeartbeat: async () => { events.push('publish'); return options.publishWarnings },
		now: () => now, onState: (s) => states.push(s), stopTimeoutMs: options.timeout
	})
	controller.configure(config({ priorityOrder: 'desktop' }))
	return { controller, events, states, tick: async () => { now += 60_000; await controller.tick() } }
}

test('public CLI event fixtures select only explicit null schedules and valid local Slack bots', async () => {
	const candidates = [automation(), automation({ id: 'scheduled', rrule: 'FREQ=DAILY' }), automation({ id: 'undefined', rrule: undefined }),
		automation({ id: 'empty-bot', bot: { botId: '' } }), automation({ id: 'bad-bot', bot: { botId: '../bot' } }),
		automation({ id: 'once', once: { at: NOW } }), automation({ id: 'empty-on', on: [] }), automation({ id: 'unknown-owner', schedulerOwner: undefined })]
	assert.deepEqual(controlledAutomations(roster(candidates), 'Slack｜', new Set(['bot-1'])), [{ id: 'auto-1', enabled: false }])
	const store = { enabled: false }
	const h = lifecycle(store)
	await h.tick()
	assert.equal(store.enabled, true)
	assert.ok(h.events.indexOf('--enabled') < h.events.indexOf('publish'))
	assert.ok(h.events.indexOf('save:enable-pending') < h.events.indexOf('--enabled'))
	assert.equal(h.controller.state()!.activeLeader, 'desktop')
	await h.controller.dispose()
	assert.equal(store.enabled, false)
	assert.deepEqual(h.events.filter((e) => e.startsWith('--')), ['--enabled', '--disabled'])
	assert.equal(h.states.at(-1)!.lifecycle, 'stopped')
	assert.equal(h.states.at(-1)!.checkedAt, null)
	assert.equal(h.states.at(-1)!.activeLeader, null)
})

test('in-flight enable completing after bounded dispose is compensated and the stopped snapshot stays invalid', async () => {
	let finish!: () => void
	const store: { ledger?: AutomationLedger; enabled: boolean } = { enabled: false }
	const h = lifecycle(store, { lateEnable: new Promise<void>((r) => { finish = r }), timeout: 1 })
	const work = h.tick()
	await new Promise<void>((r) => setImmediate(r))
	assert.equal(store.ledger?.entries[0]?.phase, 'enable-pending')
	await h.controller.dispose()
	assert.equal(h.controller.state()!.role, 'disabled')
	assert.equal(h.controller.state()!.activeLeader, null)
	finish(); await work
	assert.equal(store.enabled, false)
	assert.deepEqual(store.ledger?.entries, [])
	assert.equal(h.states.at(-1)!.lifecycle, 'stopped')
	assert.equal(h.states.at(-1)!.activeLeader, null)
})

test('configuration disabled while enable is in flight compensates its late success', async () => {
	let finish!: () => void
	const store = { enabled: false }
	const h = lifecycle(store, { lateEnable: new Promise<void>((r) => { finish = r }) })
	const work = h.tick()
	await new Promise<void>((r) => setImmediate(r))
	h.controller.invalidate()
	h.controller.configure(config({ failoverEnabled: false, priorityOrder: 'desktop' }))
	finish(); await work
	assert.equal(store.enabled, false)
	assert.equal(h.controller.state()!.role, 'disabled')
	assert.deepEqual(h.events.filter((e) => e.startsWith('--')), ['--enabled', '--disabled'])
	await h.controller.dispose()
})

test('durable unfinished enable recovers on restart even with failover disabled; cleanup failures retain the obligation', async () => {
	const store: { ledger?: AutomationLedger; enabled: boolean } = { enabled: true,
		ledger: { version: 1, entries: [{ id: 'auto-1', prefix: 'Slack｜', phase: 'enable-pending' }] } }
	const failed = lifecycle(store, { failDisable: true })
	failed.controller.configure(config({ failoverEnabled: false }))
	await failed.tick()
	assert.equal(failed.controller.state()!.automationStatus, 'error')
	assert.equal(store.ledger?.entries.length, 1)
	await failed.controller.dispose()
	assert.equal(store.ledger?.entries.length, 1)
	const restarted = lifecycle(store)
	restarted.controller.configure(config({ failoverEnabled: false }))
	await restarted.tick()
	assert.equal(store.enabled, false)
	assert.deepEqual(store.ledger?.entries, [])
	assert.deepEqual(restarted.events.filter((e) => ['probe', 'fetch', 'publish', '--enabled'].includes(e)), [])
	await restarted.controller.dispose()
})

test('excluded hosts retain recovery obligations without any CLI or Git through configure, tick and dispose', async () => {
	for (const extra of [{ hostTag: ' ＡＮＴ ' }, { pullOnly: true }]) {
		const store: { ledger?: AutomationLedger; enabled: boolean } = { enabled: true,
			ledger: { version: 1, entries: [{ id: 'auto-1', prefix: 'Slack｜', phase: 'enabled' }] } }
		const h = lifecycle(store)
		h.controller.configure(config(extra))
		await h.tick()
		h.controller.configure(config({ ...extra, failoverEnabled: false }))
		await h.tick()
		await h.controller.dispose()
		assert.deepEqual(h.events, [])
		assert.equal(store.enabled, true)
		assert.equal(store.ledger?.entries.length, 1)
		assert.match(h.controller.state()!.errors.join(' '), /Excluded/)
	}
})

test('enable acknowledgement failure rolls back, reports desired separately, and never confirms active leader', async () => {
	const store = { enabled: false }
	const h = lifecycle(store, { failEnable: true })
	await h.tick()
	assert.equal(store.enabled, false)
	assert.deepEqual(h.events.filter((e) => ['publish', '--enabled', '--disabled'].includes(e)), ['--enabled', '--disabled'])
	assert.equal(h.controller.state()!.desiredRole, 'leader')
	assert.equal(h.controller.state()!.automationStatus, 'error')
	assert.equal(h.controller.state()!.activeLeader, null)
	await h.controller.dispose()
})

test('cleanupWarning after acknowledged publication preserves leadership and permits enable', async () => {
	const h = lifecycle({ enabled: false }, { publishWarnings: ['temporary Git cleanup incomplete (cleanupWarning)'] })
	await h.tick()
	assert.equal(h.controller.state()!.activeLeader, 'desktop')
	assert.equal(h.controller.state()!.automationStatus, 'applied')
	assert.match(h.controller.state()!.errors.join(' '), /cleanupWarning/)
	await h.controller.dispose()
})
test('higher-peer verification and heartbeat acknowledgement precede takeover enable', async () => {
	const h = lifecycle({ enabled: false })
	h.controller.configure(config({ failoverThreshold: 1 }))
	await h.tick()
	assert.deepEqual(h.events.filter((e) => ['probe', 'fetch', 'publish', '--enabled'].includes(e)), ['probe', 'fetch', 'publish', '--enabled'])
	await h.controller.dispose()
})

test('entering an excluded configuration during enable retains the ledger without a compensating edit', async () => {
	let finish!: () => void
	const store: { ledger?: AutomationLedger; enabled: boolean } = { enabled: false }
	const h = lifecycle(store, { lateEnable: new Promise<void>((r) => { finish = r }) })
	const work = h.tick()
	await new Promise<void>((r) => setImmediate(r))
	h.controller.configure(config({ pullOnly: true }))
	const before = h.events.length
	finish(); await work; await h.controller.dispose()
	assert.equal(h.events.slice(before).some((event) => ['--disabled', '--enabled', 'probe', 'fetch', 'publish', 'list'].includes(event)), false)
	assert.equal(store.ledger?.entries[0]?.phase, 'enabled')
	assert.equal(h.controller.state()!.activeLeader, null)
	assert.equal(h.controller.state()!.role, 'disabled')
})
