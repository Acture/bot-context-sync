import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { heartbeatTransaction, type HeartbeatRequest } from './heartbeat-git.ts'
import { releaseLock, runGitSync } from './git-sync.ts'
import { createHeartbeatStage, finishHeartbeatStage, reclaimHeartbeatStages } from './git-cleanup.ts'

const tip = 'a'.repeat(40)
const nextTip = 'b'.repeat(40)
function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-test-'))
	const calls: { args: string[]; index?: string }[] = []
	let fetches = 0
	let pushes = 0
	let active = true
	let failFetch = false
	let failedPushes = 0
	let heartbeat: string | null = null
	let blob = ''
	const request: HeartbeatRequest = { hostTag: 'desktop', hosts: ['laptop'], publish: false, pullOnly: false, ttlSeconds: 180, now: () => 1_800_000_000_000, active: () => active }
	const call = async (args: string[], index?: string): Promise<string> => {
		calls.push({ args, index })
		if (args[0] === 'rev-parse' && args.includes('@{upstream}')) return 'refs/remotes/origin/main'
		if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return root
		if (args[0] === 'rev-parse') return fetches > 1 ? nextTip : tip
		if (args[0] === 'fetch') { fetches++; if (failFetch) throw new Error('network failure'); return '' }
		if (args[0] === 'ls-tree') return args.at(-1) === '.heartbeat' ? `040000 tree ${tip}\t.heartbeat` : heartbeat === null ? '' : `100644 blob ${tip}\t.heartbeat/laptop.json`
		if (args[0] === 'show') return heartbeat!
		if (args[0] === 'hash-object') { blob = fs.readFileSync(args.at(-1)!, 'utf8'); return tip }
		if (args[0] === 'write-tree' || args.includes('commit-tree')) return tip
		if (args[0] === 'push') { pushes++; if (pushes <= failedPushes) throw new Error('non-fast-forward'); return '' }
		if (['read-tree', 'update-index'].includes(args[0])) return ''
		throw new Error(`Unexpected Git operation ${args[0]}`)
	}
	return { root, request, calls, call, counts: () => ({ fetches, pushes }), blob: () => blob,
		setHeartbeat: (v: string | null) => { heartbeat = v }, setFetchFailure: () => { failFetch = true },
		failPushes: (n: number) => { failedPushes = n }, cancel: () => { active = false } }
}

test('fresh fetch and immutable remote tree distinguish missing files from fetch/read failures', async () => {
	const f = fixture()
	try {
		assert.deepEqual({ ...await heartbeatTransaction(f.root, f.request, f.call) }, { laptop: null })
		assert.equal(f.counts().fetches, 1)
		assert.ok(f.calls.some((c) => c.args[0] === 'ls-tree' && c.args[1] === tip))
		assert.equal(f.calls.some((c) => ['push', 'show', 'commit-tree'].includes(c.args[0])), false)
		f.setFetchFailure()
		await assert.rejects(heartbeatTransaction(f.root, f.request, f.call), /network/)
		assert.equal(f.counts().pushes, 0)
	} finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('heartbeat-only commits use isolated remote-based index and retry branch conflicts at most once', async () => {
	const f = fixture()
	try {
		f.request.publish = true; f.failPushes(1)
		await heartbeatTransaction(f.root, f.request, f.call)
		assert.deepEqual(f.counts(), { fetches: 2, pushes: 2 })
		assert.deepEqual(f.calls.filter((c) => c.args[0] === 'read-tree').map((c) => c.args[1]), [tip, nextTip])
		assert.deepEqual(JSON.parse(f.blob()), { hostTag: 'desktop', timestamp: '2027-01-15T08:00:00.000Z' })
		const updates = f.calls.filter((c) => c.args[0] === 'update-index')
		assert.ok(updates.every((c) => c.index?.startsWith(f.root) && c.args.at(-1)?.endsWith(',.heartbeat/desktop.json')))
		assert.equal(f.calls.some((c) => ['add', 'commit', 'rebase', 'reset', 'checkout', 'stash'].includes(c.args[0])), false)
		assert.deepEqual(fs.readdirSync(f.root), [])
	} finally { fs.rmSync(f.root, { recursive: true, force: true }) }
	const failed = fixture()
	try {
		failed.request.publish = true; failed.failPushes(10)
		await assert.rejects(heartbeatTransaction(failed.root, failed.request, failed.call), /two attempts/)
		assert.equal(failed.counts().pushes, 2)
	} finally { fs.rmSync(failed.root, { recursive: true, force: true }) }
})

test('publication is fenced after cancellation, ant/pull-only and higher fresh/future/invalid heartbeats', async () => {
	for (const change of [{ hostTag: 'ant' }, { pullOnly: true }, { hostTag: '../escape' }]) {
		const f = fixture()
		try {
			for (const publish of [false, true]) await assert.rejects(heartbeatTransaction(f.root, { ...f.request, ...change, publish }, f.call))
			assert.equal(f.calls.length, 0)
		}
		finally { fs.rmSync(f.root, { recursive: true, force: true }) }
	}
	for (const timestamp of [1_800_000_000_000, 1_900_000_000_000, 'invalid']) {
		const f = fixture()
		try {
			f.setHeartbeat(JSON.stringify({ hostTag: 'laptop', timestamp }))
			await assert.rejects(heartbeatTransaction(f.root, { ...f.request, publish: true }, f.call), /prevents publication/)
			assert.equal(f.counts().pushes, 0)
		} finally { fs.rmSync(f.root, { recursive: true, force: true }) }
	}
	const f = fixture()
	try {
		await assert.rejects(heartbeatTransaction(f.root, { ...f.request, publish: true }, async (args, index) => {
			const result = await f.call(args, index)
			if (args.includes('commit-tree')) f.cancel()
			return result
		}), /cancelled/)
		assert.equal(f.counts().pushes, 0)
		assert.deepEqual(fs.readdirSync(f.root), [])
	} finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('the common sync entry rejects excluded or mismatched heartbeat hosts before any Git or config write', async () => {
	for (const extra of [{ hostTag: 'ant', pullOnly: false }, { hostTag: 'desktop', pullOnly: true }, { hostTag: 'other', pullOnly: false }]) {
		const f = fixture()
		try {
			for (const publish of [false, true]) {
				const result = await runGitSync({ repoDir: f.root, repoUrl: 'https://example.invalid/context.git', gitBinary: 'must-not-run',
					gitConfigPath: path.join(f.root, 'must-not-write'), ...extra, heartbeat: { ...f.request, publish } })
				assert.equal(result.outcome, 'error')
			}
			assert.deepEqual(fs.readdirSync(f.root), [])
		} finally { fs.rmSync(f.root, { recursive: true, force: true }) }
	}
})

test('acknowledged heartbeat publication survives persistent Windows cleanup failure and reclaims its orphan later', async () => {
	const f = fixture()
	try {
		const warnings: string[] = []
		const delays: number[] = []
		let removes = 0
		const values = await heartbeatTransaction(f.root, { ...f.request, publish: true, onCleanupWarning: (w) => warnings.push(w),
			cleanup: { remove: () => { removes++; throw Object.assign(new Error('locked'), { code: 'EPERM' }) }, delay: async (ms) => { delays.push(ms) } } }, f.call)
		assert.equal(values.laptop, null)
		assert.equal(f.counts().pushes, 1)
		assert.equal(removes, 3)
		assert.deepEqual(delays, [25, 50])
		assert.match(warnings.join(' '), /cleanupWarning/)
		assert.ok(fs.readdirSync(f.root).some((name) => name.endsWith('.bot-context-sync-owner.json')))
		await heartbeatTransaction(f.root, { ...f.request, publish: true }, f.call)
		assert.deepEqual(fs.readdirSync(f.root), [])
	} finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('orphan reclamation refuses active, unregistered, traversal and symlink stages', async () => {
	const f = fixture()
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-outside-'))
	try {
		const active = createHeartbeatStage(f.root)
		const arbitrary = path.join(f.root, 'heartbeat-arbitrary')
		fs.mkdirSync(arbitrary)
		fs.writeFileSync(path.join(outside, 'keep'), 'keep')
		const link = path.join(f.root, 'heartbeat-linked')
		fs.symlinkSync(outside, link, 'junction')
		const marker = (name: string, stage: string): void => fs.writeFileSync(path.join(f.root, name + '.bot-context-sync-owner.json'),
			JSON.stringify({ plugin: 'bot-context-sync', stage, pid: process.pid, state: 'orphan' }))
		marker('heartbeat-linked', 'heartbeat-linked')
		marker('heartbeat-traversal', '../heartbeat-outside')
		const warnings = await reclaimHeartbeatStages(f.root)
		assert.equal(fs.existsSync(active), true)
		assert.equal(fs.existsSync(arbitrary), true)
		assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'keep')
		assert.match(warnings.join(' '), /cleanupWarning/)
		await finishHeartbeatStage(active)
		assert.equal(fs.existsSync(active), false)
	} finally { fs.rmSync(f.root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }) }
})

test('persistent sync-lock deletion failure is visible and retries are bounded', async () => {
	let removes = 0
	const delays: number[] = []
	const warnings = await releaseLock('simulated.sync.lock', { remove: () => { removes++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }) },
		delay: async (ms) => { delays.push(ms) } })
	assert.equal(removes, 3)
	assert.deepEqual(delays, [25, 50])
	assert.match(warnings.join(' '), /Sync lock cleanup failed/)
})
