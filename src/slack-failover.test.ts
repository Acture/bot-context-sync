import { assert, test } from 'orca/testing'
import { parseConfig } from './config.ts'
import { createFailoverController, type AutomationLedger, type ElectionConfig } from './failover.ts'

// In-memory CLI fixtures only. No production store, Slack API, or git remote.
const T0 = 1_800_000_000_000
const INTERVAL = 30_000
const BOTS = { bots: [{ id: 'bot-local' }, { id: 'bot-2' }, { id: 'bot-remote', server: { name: 'Peer' } }] }
const task = (id: string, extra: Record<string, unknown> = {}) => ({
	id, name: `Slack｜${id}`, enabled: false, bot: { botId: 'bot-local' },
	executionTargetType: 'local', executionTargetId: 'local', schedulerOwner: 'local_host_service',
	rrule: null, dtstart: null, cron: null, once: null,
	on: [{ source: 'slack', event: 'message' }], ...extra
})
const roster = (rows: Record<string, unknown>[]) => ({ automations: rows, items: rows.map((row) => ({ automationId: row.id, selector: { kind: 'self' } })) })
const config = (extra: Record<string, unknown>): ElectionConfig => parseConfig({
	failoverEnabled: true, repoUrl: 'https://example.invalid/context.git', failoverAutomationPrefix: 'Slack｜',
	peerProbeIntervalSeconds: 30, failoverThreshold: 3, publicHeartbeatTtlSeconds: 180, ...extra
}, 'linux', 'desktop', '/tmp/slack-failover-test')

async function waitFor(ready: () => boolean) {
	for (let i = 0; i < 40 && !ready(); i++) await new Promise<void>((resolve) => setImmediate(resolve))
	assert.equal(ready(), true)
}

test('partial standby withdrawal keeps counts unknown until all edits are confirmed', async () => {
	let now = T0
	let reachable = false
	let failDisable = true
	const rows = [task('task-a'), task('task-b'), task('daily', { rrule: 'FREQ=DAILY', dtstart: T0, on: undefined, enabled: true })]
	const controller = createFailoverController({
		now: () => now, onState: (state) => { if (state.automationStatus === 'pending' || state.automationStatus === 'error') assert.equal(state.slack, undefined) },
		loadLedger: async () => null, saveLedger: async () => {}, probe: async () => reachable, publishHeartbeat: async () => {},
		readHeartbeats: async () => ({ laptop: reachable ? { hostTag: 'laptop', timestamp: now } : null }),
		cli: async (args) => {
			if (args[0] === 'bot') return BOTS
			if (args[1] === 'list') return roster(rows)
			if (args[2] === 'task-b' && args[3] === '--disabled' && failDisable) throw new Error('fixture disable failed')
			const row = rows.find((item) => item.id === args[2])!
			row.enabled = args[3] === '--enabled'
			return {}
		}
	})
	controller.configure(config({ hostTag: 'desktop', priorityOrder: 'laptop,desktop', failoverThreshold: 1,
		peerHostMap: '{"laptop":{"hostname":"laptop.example"}}' }))
	try {
		assert.equal(controller.state()!.slack, undefined)
		await controller.tick()
		assert.equal(rows[0].enabled && rows[1].enabled, true)
		assert.deepEqual(controller.state()!.slack, { managed: 2, enabled: 2, rejected: { 'unknown-trigger': 1 } })
		reachable = true
		now += INTERVAL
		await controller.tick()
		assert.equal(rows[0].enabled, false)
		assert.equal(rows[1].enabled, true)
		assert.equal(controller.state()!.automationStatus, 'error')
		assert.equal(controller.state()!.activeLeader, null)
		assert.equal(controller.state()!.slack, undefined)
		now += INTERVAL
		await controller.tick()
		assert.equal(controller.state()!.slack, undefined)
		failDisable = false
		now += INTERVAL
		await controller.tick()
		assert.equal(controller.state()!.automationStatus, 'applied')
		assert.deepEqual(controller.state()!.slack, { managed: 2, enabled: 0, rejected: { 'unknown-trigger': 1 } })
		assert.equal(rows[1].enabled, false)
		assert.equal(rows[2].enabled, true)
	} finally { await controller.dispose() }
	assert.equal(controller.state()!.slack, undefined)
})

test('unavailable task counts stay unknown while an observed empty selection reports zero', async () => {
	for (const unavailable of ['bots', 'tasks', 'none'] as const) {
		const controller = createFailoverController({
			now: () => T0, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {},
			probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {},
			cli: async (args) => {
				if (args[0] === 'bot') { if (unavailable === 'bots') throw new Error('fixture bot list failed'); return BOTS }
				assert.equal(args[1], 'list')
				if (unavailable === 'tasks') throw new Error('fixture task list failed')
				return roster([])
			}
		})
		controller.configure(config({ hostTag: 'desktop', priorityOrder: 'desktop' }))
		try {
			await controller.tick()
			if (unavailable === 'none') {
				assert.equal(controller.state()!.automationStatus, 'applied')
				assert.deepEqual(controller.state()!.slack, { managed: 0, enabled: 0, rejected: {} })
			} else {
				assert.equal(controller.state()!.automationStatus, 'error')
				assert.equal(controller.state()!.slack, undefined)
			}
		} finally { await controller.dispose() }
	}
})

function failbackScenario() {
	const observation = { now: T0, reachable: false, addressKnown: true, readError: false, publishError: false, heartbeat: null as unknown }
	const rows: Record<string, unknown>[] = [task('inbox'),
		task('daily', { rrule: 'FREQ=DAILY', dtstart: T0, on: undefined, enabled: true }),
		task('github', { on: [{ source: 'github', event: 'comment' }], enabled: true })]
	const edits: string[] = []
	let ledger: AutomationLedger = { version: 1, entries: [] }
	let saves = 0
	let reads = 0
	const cfg = config({ hostTag: 'desktop', priorityOrder: 'laptop,desktop' })
	const controller = createFailoverController({
		cli: async (args) => {
			if (args[0] === 'environment') return { environments: observation.addressKnown ? [{ name: 'laptop', endpoints: [{ endpoint: 'http://laptop.example:6768' }] }] : [] }
			if (args[0] === 'bot') return BOTS
			if (args[1] === 'list') return roster(rows)
			edits.push(`${args[2]}:${args[3]}`)
			rows.forEach((row, index) => { if (row.id === args[2]) rows[index] = { ...row, enabled: args[3] === '--enabled' } })
			return {}
		},
		probe: async () => observation.reachable,
		readHeartbeats: async () => { reads++; if (observation.readError) throw new Error('fixture heartbeat read failed'); return { laptop: observation.heartbeat } },
		publishHeartbeat: async () => { if (observation.publishError) throw new Error('fixture publication failed') },
		now: () => observation.now, onState: () => {}, loadLedger: async () => ledger,
		saveLedger: async (next) => { saves++; ledger = JSON.parse(JSON.stringify(next)) as AutomationLedger }
	})
	controller.configure(cfg)
	const tick = async () => { observation.now += INTERVAL; await controller.tick() }
	const takeover = async () => { for (let i = 0; i < 3; i++) await tick(); assert.equal(rows[0].enabled, true) }
	const beginWait = async () => {
		await takeover()
		observation.reachable = true
		await tick()
		assert.equal(controller.state()!.role, 'standby')
		assert.equal(rows[0].enabled, true)
	}
	return { observation, rows, edits, cfg, controller, tick, takeover, beginWait, ledger: () => ledger, saves: () => saves, reads: () => reads }
}

test('an established failback wait survives probe and heartbeat uncertainty until fresh confirmation', async () => {
	for (const failure of ['unreachable', 'unknown', 'heartbeat-read'] as const) {
		const h = failbackScenario()
		try {
			await h.beginWait()
			const readsBefore = h.reads()
			h.observation.reachable = false
			h.observation.addressKnown = failure !== 'unknown'
			h.observation.readError = failure === 'heartbeat-read'
			for (let i = 0; i < 5; i++) {
				await h.tick()
				assert.equal(h.rows[0].enabled, true, failure)
				assert.deepEqual(h.edits, ['inbox:--enabled'], failure)
			}
			if (failure === 'heartbeat-read') assert.ok(h.reads() > readsBefore)
			h.observation.addressKnown = true
			h.observation.reachable = true
			h.observation.readError = false
			h.observation.heartbeat = { hostTag: 'laptop', timestamp: h.observation.now }
			await h.tick()
			assert.equal(h.rows[0].enabled, false, failure)
			assert.deepEqual(h.edits, ['inbox:--enabled', 'inbox:--disabled'], failure)
			// A settled wait must not re-enable the task on the next inconclusive probe.
			h.observation.reachable = false
			h.observation.heartbeat = null
			await h.tick()
			assert.equal(h.rows[0].enabled, false, failure)
			assert.equal(h.rows[1].enabled, true)
			assert.equal(h.rows[2].enabled, true)
		} finally { await h.controller.dispose() }
	}
})

test('startup and pre-failback partitions still suppress or withdraw takeover on uncertainty', async () => {
	for (const failure of ['unknown', 'heartbeat-read'] as const) {
		const h = failbackScenario()
		try {
			h.observation.addressKnown = failure !== 'unknown'
			h.observation.readError = failure === 'heartbeat-read'
			for (let i = 0; i < 4; i++) await h.tick()
			assert.equal(h.rows[0].enabled, false, failure)
			assert.deepEqual(h.edits, [], failure)
			h.observation.addressKnown = true
			h.observation.readError = false
			await h.takeover()
			// No recovered reachable peer has started a failback wait.
			h.observation.addressKnown = failure !== 'unknown'
			h.observation.readError = failure === 'heartbeat-read'
			await h.tick()
			assert.equal(h.rows[0].enabled, false, failure)
			assert.equal(h.controller.state()!.activeLeader, null)
			assert.deepEqual(h.edits, ['inbox:--enabled', 'inbox:--disabled'], failure)
		} finally { await h.controller.dispose() }
	}
})

test('fresh partition evidence and existing stop fences still release an established failback wait', async () => {
	for (const fence of ['fresh-heartbeat', 'publication', 'disable', 'dispose', 'clock', 'invalid-config'] as const) {
		const h = failbackScenario()
		try {
			await h.beginWait()
			h.observation.reachable = false
			if (fence === 'fresh-heartbeat' || fence === 'publication') {
				h.observation.publishError = fence === 'publication'
				if (fence === 'fresh-heartbeat') h.observation.heartbeat = { hostTag: 'laptop', timestamp: h.observation.now }
				for (let i = 0; i < 3; i++) await h.tick()
			} else if (fence === 'dispose') await h.controller.dispose()
			else {
				if (fence === 'disable') h.controller.configure({ ...h.cfg, failoverEnabled: false })
				if (fence === 'invalid-config') h.controller.configure({ ...h.cfg, priorityOrder: ['other'] })
				if (fence === 'clock') h.observation.now -= 2 * INTERVAL
				await h.tick()
			}
			assert.equal(h.rows[0].enabled, false, fence)
			assert.deepEqual(h.edits, ['inbox:--enabled', 'inbox:--disabled'], fence)
			assert.equal(h.rows[1].enabled, true)
			assert.equal(h.rows[2].enabled, true)
		} finally { await h.controller.dispose() }
	}
})

test('a failback wait cannot bypass changed ownership or excluded-host recovery guards', async () => {
	for (const fence of ['ownership', 'pull-only', 'ant'] as const) {
		const h = failbackScenario()
		try {
			await h.beginWait()
			const before = JSON.stringify(h.ledger())
			const saves = h.saves()
			if (fence === 'ownership') {
				h.rows[0] = { ...h.rows[0], bot: { botId: 'bot-2' } }
				h.rows.push(task('new'))
			} else h.controller.configure({ ...h.cfg, ...(fence === 'pull-only' ? { pullOnly: true } : { hostTag: 'ant' }) })
			h.observation.reachable = false
			await h.tick()
			await h.controller.dispose()
			assert.deepEqual(h.edits, ['inbox:--enabled'], fence)
			assert.equal(h.saves(), saves, fence)
			assert.equal(JSON.stringify(h.ledger()), before, fence)
			assert.equal(h.controller.state()!.automationStatus, 'error', fence)
			if (fence === 'ownership') assert.equal(h.rows[3].enabled, false)
		} finally { await h.controller.dispose() }
	}
})

test('switchback keeps both sides enabled for one probe interval after the confirmed enable', async () => {
	let now = T0
	let primaryUp = true
	let beatAt: number | null = null
	const edits: string[] = []
	const primaryRows = [task('inbox'), task('daily', { rrule: 'FREQ=DAILY', dtstart: 1_700_000_000_000, on: undefined, enabled: true })]
	const standbyRows = [task('inbox'), task('daily', { rrule: 'FREQ=DAILY', dtstart: 1_700_000_000_000, on: undefined, enabled: true })]
	const apply = (host: string, rows: Record<string, unknown>[], args: string[]) => {
		const enabled = args[3] === '--enabled'
		edits.push(`${host}:${args[2]}:${args[3]}@${now - T0}`)
		rows.forEach((row, index) => { if (row.id === args[2]) rows[index] = { ...row, enabled } })
	}
	const cli = (host: string, rows: Record<string, unknown>[]) => async (args: string[]) => {
		if (args[0] === 'bot') return BOTS
		if (args[1] === 'list') return roster(rows)
		assert.equal(args[1], 'edit')
		apply(host, rows, args)
		return {}
	}
	const base = {
		probe: async () => primaryUp, readHeartbeats: async () => ({ laptop: beatAt === null ? null : { hostTag: 'laptop', timestamp: beatAt } }),
		now: () => now, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {}
	}
	const primary = createFailoverController({ ...base, cli: cli('primary', primaryRows), publishHeartbeat: async () => { beatAt = now } })
	const standby = createFailoverController({ ...base, cli: cli('standby', standbyRows), publishHeartbeat: async () => {} })
	primary.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop' }))
	standby.configure(config({ hostTag: 'desktop', priorityOrder: 'laptop,desktop', peerHostMap: '{"laptop":{"hostname":"laptop.example"}}' }))
	try {
		await primary.tick()
		await standby.tick()
		now += INTERVAL
		await primary.tick()
		await primary.dispose()
		primaryUp = false
		let guard = 0
		while (!standbyRows[0].enabled && guard++ < 12) {
			await standby.tick()
			if (!standbyRows[0].enabled) now += INTERVAL
		}
		const takeoverAt = now
		assert.equal(standbyRows[0].enabled, true)
		assert.equal(primaryRows[0].enabled, false)
		assert.equal(takeoverAt - T0, 8 * INTERVAL)
		primaryUp = true
		const recovered = createFailoverController({ ...base, cli: cli('primary', primaryRows), publishHeartbeat: async () => { beatAt = now }, loadLedger: async () => null, saveLedger: async () => {} })
		recovered.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop' }))
		try {
			await recovered.tick()
			const enabledAt = now
			const probeMs = config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop' }).peerProbeIntervalSeconds * 1000
			assert.equal(probeMs, 30_000)
			assert.equal(primaryRows[0].enabled, true)
			assert.equal(standbyRows[0].enabled, true)
			// The worker's next probe is one interval later. A tick at this same timestamp is not the overlap.
			now += probeMs
			await standby.tick()
			const overlapMs = now - enabledAt
			assert.equal(overlapMs, probeMs)
			assert.ok(overlapMs > 0)
			assert.equal(standbyRows[0].enabled, false)
			assert.equal(primaryRows[0].enabled, true)
			assert.deepEqual(edits, [
				`primary:inbox:--enabled@0`,
				`primary:inbox:--disabled@${INTERVAL}`,
				`standby:inbox:--enabled@${8 * INTERVAL}`,
				`primary:inbox:--enabled@${8 * INTERVAL}`,
				`standby:inbox:--disabled@${8 * INTERVAL + probeMs}`
			])
			now += probeMs
			await standby.tick()
			assert.equal(standbyRows[0].enabled, false)
			assert.equal(primaryRows[0].enabled, true)
			assert.equal(primaryRows[1].enabled, true)
			assert.equal(standbyRows[1].enabled, true)
			assert.equal(standby.state()!.role, 'standby')
			assert.equal(recovered.state()!.activeLeader, 'laptop')
		} finally { await recovered.dispose() }
	} finally { await standby.dispose() }
})

test('a failed enable confirmation keeps the standby enabled across ticks until a later confirmation', async () => {
	let now = T0
	let primaryUp = true
	let beatAt: number | null = null
	let heartbeatReads = 0
	let failEnable = false
	const primaryRows = [task('inbox')]
	const standbyRows = [task('inbox')]
	const cli = (rows: Record<string, unknown>[]) => async (args: string[]) => {
		if (args[0] === 'bot') return BOTS
		if (args[1] === 'list') return roster(rows)
		assert.equal(args[1], 'edit')
		if (failEnable && args[3] === '--enabled') throw new Error('enable not acknowledged')
		const enabled = args[3] === '--enabled'
		rows.forEach((row, index) => { if (row.id === args[2]) rows[index] = { ...row, enabled } })
		return {}
	}
	const base = {
		probe: async () => primaryUp,
		readHeartbeats: async () => { heartbeatReads++; return { laptop: beatAt === null ? null : { hostTag: 'laptop', timestamp: beatAt } } },
		now: () => now, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {}
	}
	const settings = { peerProbeIntervalSeconds: 30, failoverThreshold: 1, publicHeartbeatTtlSeconds: 1 }
	const primary = createFailoverController({ ...base, cli: cli(primaryRows), publishHeartbeat: async () => { beatAt = now } })
	const standby = createFailoverController({ ...base, cli: cli(standbyRows), publishHeartbeat: async () => {} })
	primary.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop', ...settings }))
	standby.configure(config({ hostTag: 'desktop', priorityOrder: 'laptop,desktop', peerHostMap: '{"laptop":{"hostname":"laptop.example"}}', ...settings }))
	try {
		await primary.tick()
		await standby.tick()
		now += INTERVAL
		await primary.dispose()
		primaryUp = false
		await standby.tick()
		assert.equal(primaryRows[0].enabled, false)
		assert.equal(standbyRows[0].enabled, true)
		primaryUp = true
		failEnable = true
		const recovered = createFailoverController({ ...base, cli: cli(primaryRows), publishHeartbeat: async () => { beatAt = now }, loadLedger: async () => null, saveLedger: async () => {} })
		recovered.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop', ...settings }))
		try {
			await recovered.tick()
			heartbeatReads = 0
			await standby.tick()
			assert.ok(heartbeatReads >= 1)
			assert.equal(primaryRows[0].enabled, false)
			assert.equal(standbyRows[0].enabled, true)
			assert.equal(standby.state()!.role, 'standby')
			assert.equal(recovered.state()!.activeLeader, null)
			assert.equal(standbyRows[0].enabled, true)
			now += INTERVAL
			heartbeatReads = 0
			await standby.tick()
			assert.ok(heartbeatReads >= 1)
			assert.equal(primaryRows[0].enabled, false)
			assert.equal(standbyRows[0].enabled, true)
			assert.equal(standby.state()!.role, 'standby')
			assert.equal(standby.state()!.automationStatus, 'applied')
			failEnable = false
			now += 60_000
			await recovered.tick()
			assert.equal(beatAt, now)
			assert.equal(primaryRows[0].enabled, true)
			assert.equal(standbyRows[0].enabled, true)
			// Stay inside the one-second TTL so this tick sees a fresh heartbeat and disables.
			now += 500
			await standby.tick()
			assert.equal(primaryRows[0].enabled, true)
			assert.equal(standbyRows[0].enabled, false)
		} finally { await recovered.dispose() }
	} finally { await standby.dispose() }
})

test('a missing heartbeat does not disable a serving standby when enable confirmation fails', async () => {
	let now = T0
	let primaryUp = false
	let beatAt: number | null = null
	let heartbeatReads = 0
	let failEnable = true
	const primaryRows = [task('inbox')]
	const standbyRows = [task('inbox')]
	const cli = (rows: Record<string, unknown>[], rejectEnable: () => boolean) => async (args: string[]) => {
		if (args[0] === 'bot') return BOTS
		if (args[1] === 'list') return roster(rows)
		assert.equal(args[1], 'edit')
		if (rejectEnable() && args[3] === '--enabled') throw new Error('enable not acknowledged')
		rows.forEach((row, index) => { if (row.id === args[2]) rows[index] = { ...row, enabled: args[3] === '--enabled' } })
		return {}
	}
	const settings = { peerProbeIntervalSeconds: 30, failoverThreshold: 1, publicHeartbeatTtlSeconds: 1 }
	const base = {
		probe: async () => primaryUp,
		readHeartbeats: async () => { heartbeatReads++; return { laptop: beatAt === null ? null : { hostTag: 'laptop', timestamp: beatAt } } },
		now: () => now, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {}
	}
	const standby = createFailoverController({ ...base, cli: cli(standbyRows, () => false), publishHeartbeat: async () => {} })
	standby.configure(config({ hostTag: 'desktop', priorityOrder: 'laptop,desktop', peerHostMap: '{"laptop":{"hostname":"laptop.example"}}', ...settings }))
	try {
		await standby.tick()
		assert.equal(standbyRows[0].enabled, true)
		primaryUp = true
		const recovered = createFailoverController({ ...base, cli: cli(primaryRows, () => failEnable), publishHeartbeat: async () => { beatAt = now }, loadLedger: async () => null, saveLedger: async () => {} })
		recovered.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop', ...settings }))
		try {
			await recovered.tick()
			heartbeatReads = 0
			await standby.tick()
			assert.ok(heartbeatReads >= 1)
			assert.equal(primaryRows[0].enabled, false)
			assert.equal(standbyRows[0].enabled, true)
			assert.equal(standby.state()!.role, 'standby')
			now += INTERVAL
			heartbeatReads = 0
			await standby.tick()
			assert.ok(heartbeatReads >= 1)
			assert.equal(primaryRows[0].enabled, false)
			assert.equal(standbyRows[0].enabled, true)
			failEnable = false
			now += INTERVAL
			await recovered.tick()
			assert.equal(primaryRows[0].enabled, true)
			assert.equal(standbyRows[0].enabled, true)
			assert.equal(beatAt, now)
			now += 500
			await standby.tick()
			assert.equal(primaryRows[0].enabled, true)
			assert.equal(standbyRows[0].enabled, false)
		} finally { await recovered.dispose() }
	} finally { await standby.dispose() }
})

test('duplicate and interleaved ticks issue one enable, and an in-flight edit is compensated', async () => {
	let now = T0
	let releaseProbe!: (reachable: boolean) => void
	let releasePublish!: () => void
	let probeStarted = false
	let publishStarted = false
	const primaryRows = [task('inbox'), task('daily', { rrule: 'FREQ=DAILY', dtstart: 1, on: undefined, enabled: true })]
	const standbyRows = [task('inbox', { enabled: false }), task('daily', { rrule: 'FREQ=DAILY', dtstart: 1, on: undefined, enabled: true })]
	const seen: string[] = []
	const cli = (host: string, rows: Record<string, unknown>[]) => async (args: string[]) => {
		if (args[0] === 'bot') return BOTS
		if (args[1] === 'list') return roster(rows)
		seen.push(`${host}:${args[2]}:${args[3]}`)
		rows.forEach((row, index) => { if (row.id === args[2]) rows[index] = { ...row, enabled: args[3] === '--enabled' } })
		return {}
	}
	const primary = createFailoverController({
		cli: cli('primary', primaryRows), probe: async () => false, readHeartbeats: async () => ({}),
		publishHeartbeat: () => { publishStarted = true; return new Promise((resolve) => { releasePublish = resolve }) },
		now: () => now, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {}
	})
	const standby = createFailoverController({
		cli: cli('standby', standbyRows), probe: () => { probeStarted = true; return new Promise((resolve) => { releaseProbe = resolve }) },
		readHeartbeats: async () => ({}), publishHeartbeat: async () => {}, now: () => now, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {}
	})
	primary.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop,desktop' }))
	standby.configure(config({ hostTag: 'desktop', priorityOrder: 'laptop,desktop', peerHostMap: '{"laptop":{"hostname":"laptop.example"}}' }))
	const first = primary.tick()
	const second = primary.tick()
	const other = standby.tick()
	assert.equal(first, second)
	await waitFor(() => publishStarted && probeStarted)
	const third = primary.tick()
	assert.equal(third, first)
	releaseProbe(true)
	releasePublish()
	await Promise.all([first, other])
	assert.deepEqual(seen, ['primary:inbox:--enabled'])
	assert.equal(standbyRows[0].enabled, false)
	assert.equal(primaryRows[1].enabled, true)
	await standby.dispose()
	await primary.dispose()

	let releaseEdit!: () => void
	let edits = 0
	const rows = [task('inbox'), task('daily', { rrule: 'FREQ=DAILY', dtstart: 1, on: undefined, enabled: true })]
	const held = createFailoverController({
		cli: async (args) => {
			if (args[0] === 'bot') return BOTS
			if (args[1] === 'list') return roster(rows)
			edits++
			if (args[3] === '--enabled') await new Promise<void>((resolve) => { releaseEdit = resolve })
			rows.forEach((row, index) => { if (row.id === args[2]) rows[index] = { ...row, enabled: args[3] === '--enabled' } })
			return {}
		},
		probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {},
		now: () => now, onState: () => {}, loadLedger: async () => null, saveLedger: async () => {}
	})
	held.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop' }))
	const pending = held.tick()
	await waitFor(() => edits === 1)
	assert.equal(held.tick(), pending)
	const stopped = held.dispose()
	releaseEdit()
	await pending
	await stopped
	assert.equal(rows[0].enabled, false)
	assert.equal(rows[1].enabled, true)
	assert.equal(edits, 2)
})

test('an out-of-scope ledger is not edited or rewritten and blocks new takeover', async () => {
	const cases: { name: string; row: Record<string, unknown> | null; entry: AutomationLedger['entries'][number]; items?: Record<string, unknown>[] }[] = [
		{ name: 'schedule', row: task('daily', { rrule: 'FREQ=DAILY', dtstart: 1_700_000_000_000, on: undefined, enabled: true }), entry: { id: 'daily', prefix: 'Slack｜', kind: 'schedule', botId: 'bot-local', phase: 'enabled' } },
		{ name: 'legacy schedule', row: task('daily', { rrule: 'FREQ=HOURLY', dtstart: 1_700_000_000_000, on: undefined, enabled: true }), entry: { id: 'daily', prefix: 'Slack｜', phase: 'enable-pending' } },
		{ name: 'cron', row: task('cron', { cron: '* * * * *', enabled: true }), entry: { id: 'cron', prefix: 'Slack｜', phase: 'enabled' } },
		{ name: 'once', row: task('once', { once: { by: 1 }, enabled: true }), entry: { id: 'once', prefix: 'Slack｜', phase: 'enabled' } },
		{ name: 'mixed', row: task('mixed', { on: [{ source: 'slack', event: 'message' }, { source: 'github', event: 'comment' }], enabled: true }), entry: { id: 'mixed', prefix: 'Slack｜', phase: 'enabled' } },
		{ name: 'mention', row: task('mention', { on: [{ source: 'slack', event: 'mentioned' }], enabled: true }), entry: { id: 'mention', prefix: 'Slack｜', phase: 'enabled' } },
		{ name: 'missing rrule', row: task('missing', { rrule: undefined, enabled: true }), entry: { id: 'missing', prefix: 'Slack｜', phase: 'enabled' } },
		{ name: 'remote bot', row: task('remote', { bot: { botId: 'bot-remote' }, enabled: true }), entry: { id: 'remote', prefix: 'Slack｜', phase: 'enabled' } },
		{ name: 'bot mismatch', row: task('inbox2', { id: 'inbox2', bot: { botId: 'bot-2' }, enabled: true }), entry: { id: 'inbox2', prefix: 'Slack｜', kind: 'event', botId: 'bot-local', phase: 'enabled' } },
		{ name: 'ledger kind is schedule', row: task('inbox3', { id: 'inbox3', enabled: true }), entry: { id: 'inbox3', prefix: 'Slack｜', kind: 'schedule', botId: 'bot-local', phase: 'enabled' } },
		{ name: 'missing task', row: null, entry: { id: 'gone', prefix: 'Slack｜', phase: 'enable-pending' } },
		{ name: 'ambiguous selector', row: task('ambiguous', { enabled: true }), entry: { id: 'ambiguous', prefix: 'Slack｜', phase: 'observed' } }
	]
	for (const item of cases) {
		const rows = [task('inbox'), ...(item.row ? [item.row] : [])]
		const snapshot = (input: Record<string, unknown>[]) => input.map((row) => ({ ...row, bot: { ...(row.bot as object) }, on: Array.isArray(row.on) ? (row.on as object[]).map((trigger) => ({ ...trigger })) : row.on }))
		const originalRows = snapshot(rows)
		const ledger: AutomationLedger = { version: 1, entries: [item.entry] }
		const originalLedger = JSON.parse(JSON.stringify(ledger)) as AutomationLedger
		let saves = 0
		const calls: string[][] = []
		const listed = roster(rows)
		if (item.name === 'ambiguous selector' && item.row) listed.items.push({ automationId: 'ambiguous', selector: { kind: 'ssh' } })
		const controller = createFailoverController({
			cli: async (args) => { calls.push(args); if (args[0] === 'bot') return BOTS; if (args[1] === 'list') return listed; throw new Error('edit') },
			probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {}, now: () => T0,
			onState: () => {}, loadLedger: async () => ledger, saveLedger: async () => { saves++ }
		})
		controller.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop' }))
		try {
			await controller.tick()
			controller.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop', peerProbeIntervalSeconds: 31 }))
			await controller.tick()
			assert.equal(calls.some((args) => args[1] === 'edit'), false, item.name)
			assert.equal(saves, 0, item.name)
			assert.deepEqual(ledger, originalLedger, item.name)
			assert.deepEqual(snapshot(rows), originalRows, item.name)
			assert.equal(rows[0].enabled, false, item.name)
			assert.equal(controller.state()!.activeLeader, null, item.name)
			assert.equal(controller.state()!.automationStatus, 'error', item.name)
			assert.match(controller.state()!.errors.join('\n'), /Slack recovery paused/, item.name)
		} finally { await controller.dispose() }
		assert.equal(calls.some((args) => args[1] === 'edit'), false, item.name)
		assert.equal(saves, 0, item.name)
		assert.deepEqual(ledger, originalLedger, item.name)
	}
})

test('a pure Slack obligation still settles, and an unreadable bot roster edits nothing', async () => {
	const rows = [task('inbox', { enabled: true })]
	const ledger: AutomationLedger = { version: 1, entries: [{ id: 'inbox', prefix: 'Slack｜', phase: 'enable-pending' }] }
	const calls: string[][] = []
	const settling = createFailoverController({
		cli: async (args) => {
			calls.push(args)
			if (args[0] === 'bot') return BOTS
			if (args[1] === 'list') return roster(rows)
			rows[0] = { ...rows[0], enabled: false }
			return {}
		},
		probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {}, now: () => T0,
		onState: () => {}, loadLedger: async () => ledger, saveLedger: async (next) => { ledger.entries = JSON.parse(JSON.stringify(next.entries)) }
	})
	settling.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop', failoverEnabled: false }))
	await settling.tick()
	assert.equal(rows[0].enabled, false)
	assert.deepEqual(ledger.entries, [])
	assert.deepEqual(calls.filter((args) => args[1] === 'edit'), [['automations', 'edit', 'inbox', '--disabled']])
	await settling.dispose()

	const untouched = [task('inbox')]
	let saves = 0
	const blind = createFailoverController({
		cli: async (args) => { if (args[0] === 'bot') throw new Error('bot list unavailable'); return roster(untouched) },
		probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {}, now: () => T0,
		onState: () => {}, loadLedger: async () => null, saveLedger: async () => { saves++ }
	})
	blind.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop' }))
	await blind.tick()
	assert.equal(untouched[0].enabled, false)
	assert.equal(saves, 0)
	assert.equal(blind.state()!.activeLeader, null)
	await blind.dispose()

	const malformed = { version: 1, entries: [{ id: 'inbox', prefix: 'Slack｜', kind: 'future', botId: 'bot-local', phase: 'enabled' }] }
	const before = JSON.stringify(malformed)
	let reads = 0
	const closed = createFailoverController({
		cli: async () => { reads++; return {} }, probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {},
		now: () => T0, onState: () => {}, loadLedger: async () => malformed, saveLedger: async () => { reads++ }
	})
	closed.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop' }))
	await closed.tick()
	await closed.dispose()
	assert.equal(reads, 0)
	assert.equal(JSON.stringify(malformed), before)
	assert.equal(closed.state()!.automationStatus, 'error')
})

test('after a successful tick, an unsafe ledger pauses the next reconcile without configure', async () => {
	const localBots = { bots: [{ id: 'bot-a' }, { id: 'bot-b' }] }
	const fresh = () => task('new', { bot: { botId: 'bot-a' }, enabled: false })
	const cases: { name: string; change: (rows: Record<string, unknown>[]) => Record<string, unknown>[] }[] = [
		{ name: 'gone', change: (rows) => rows.filter((row) => row.id !== 'old') },
		{ name: 'schedule', change: (rows) => rows.map((row) => {
			if (row.id !== 'old') return row
			const next: Record<string, unknown> = { ...row, rrule: 'FREQ=DAILY', dtstart: 1_700_000_000_000 }
			delete next.on
			return next
		}) },
		{ name: 'unknown bot', change: (rows) => rows.map((row) => row.id === 'old' ? { ...row, bot: { botId: 'bot-unknown' } } : row) },
		{ name: 'other local bot', change: (rows) => rows.map((row) => row.id === 'old' ? { ...row, bot: { botId: 'bot-b' }, enabled: false } : row) }
	]
	for (const item of cases) {
		let now = T0
		let rows: Record<string, unknown>[] = [task('old', { bot: { botId: 'bot-a' } })]
		const edits: string[] = []
		let saves = 0
		let ledger: AutomationLedger = { version: 1, entries: [] }
		const controller = createFailoverController({
			cli: async (args) => {
				if (args[0] === 'bot') return localBots
				if (args[1] === 'list') return roster(rows)
				edits.push(`${args[2]} ${args[3]}`)
				rows = rows.map((row) => row.id === args[2] ? { ...row, enabled: args[3] === '--enabled' } : row)
				return {}
			},
			probe: async () => false, readHeartbeats: async () => ({}), publishHeartbeat: async () => {},
			now: () => now, onState: () => {}, loadLedger: async () => null,
			saveLedger: async (next) => { saves++; ledger = JSON.parse(JSON.stringify(next)) as AutomationLedger }
		})
		controller.configure(config({ hostTag: 'laptop', priorityOrder: 'laptop' }))
		let savesAfterTakeover = 0
		let editsAfterTakeover = 0
		let kept: AutomationLedger = { version: 1, entries: [] }
		try {
			await controller.tick()
			assert.equal(controller.state()!.activeLeader, 'laptop', item.name)
			assert.equal(controller.state()!.automationStatus, 'applied', item.name)
			assert.deepEqual(controller.state()!.errors, [], item.name)
			assert.equal(rows[0].enabled, true, item.name)
			assert.equal(ledger.entries[0]?.botId, 'bot-a', item.name)
			assert.equal(ledger.entries[0]?.phase, 'enabled', item.name)
			savesAfterTakeover = saves
			editsAfterTakeover = edits.length
			kept = JSON.parse(JSON.stringify(ledger)) as AutomationLedger
			now += INTERVAL
			rows = [...item.change(rows), fresh()]
			await controller.tick()
			assert.deepEqual(edits.slice(editsAfterTakeover), [], item.name)
			assert.equal(saves, savesAfterTakeover, item.name)
			assert.deepEqual(ledger, kept, item.name)
			assert.equal(ledger.entries.find((entry) => entry.id === 'old')?.botId, 'bot-a', item.name)
			assert.equal(rows.find((row) => row.id === 'new')!.enabled, false, item.name)
			assert.equal(controller.state()!.activeLeader, null, item.name)
			assert.equal(controller.state()!.automationStatus, 'error', item.name)
			assert.match(controller.state()!.errors.join('\n'), /Slack recovery paused/, item.name)
		} finally { await controller.dispose() }
		assert.deepEqual(edits.slice(editsAfterTakeover), [], item.name)
		assert.equal(saves, savesAfterTakeover, item.name)
		assert.deepEqual(ledger, kept, item.name)
		assert.equal(rows.find((row) => row.id === 'new')!.enabled, false, item.name)
	}
})
