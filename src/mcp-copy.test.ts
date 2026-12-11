import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { bundledMcpServerPath, stableMcpServerPath, syncMcpServerCopy } from './mcp-copy.ts'

test('MCP server copy is written only when its bytes differ', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mcp-copy-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const target = stableMcpServerPath(orcaRoot)
		assert.equal(path.relative(orcaRoot, target).replace(/\\/g, '/'), 'scripts/bot-context-sync/mcp-server.mjs')
		const source = bundledMcpServerPath()
		assert.equal(path.resolve(source), path.resolve('src', 'mcp-server.mjs'))

		// Missing folder and file: created.
		assert.deepEqual(syncMcpServerCopy(source, target), { status: 'written', target })
		assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'))
		const mtime = fs.statSync(target).mtimeMs

		// Same bytes: untouched.
		assert.deepEqual(syncMcpServerCopy(source, target), { status: 'unchanged', target })
		assert.equal(fs.statSync(target).mtimeMs, mtime)

		// Different bytes (an older copy): replaced, no temp file left behind.
		fs.writeFileSync(target, '// an older copy\n', 'utf8')
		assert.deepEqual(syncMcpServerCopy(source, target), { status: 'written', target })
		assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'))
		assert.deepEqual(fs.readdirSync(path.dirname(target)), ['mcp-server.mjs'])

		// Missing source: reported, target kept.
		const res = syncMcpServerCopy(path.join(root, 'nope.mjs'), target)
		assert.equal(res.status, 'error')
		assert.equal(fs.existsSync(target), true)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('MCP serverInfo reports the plugin version', async () => {
	const manifest = JSON.parse(fs.readFileSync('orca-plugin.json', 'utf8')) as { version: string }
	const reply = await new Promise<string>((resolve, reject) => {
		const child = execFile(process.execPath, [path.resolve('src', 'mcp-server.mjs')], { timeout: 15_000 }, (err, stdout) => {
			if (err && !stdout) {
				reject(err)
				return
			}
			resolve(stdout)
		}) as unknown as { stdin: { end(data: string): void } }
		child.stdin.end(
			`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`
		)
	})
	const line = reply.split(/\r?\n/).find((l) => l.includes('"id":1'))
	assert.ok(line, reply)
	const msg = JSON.parse(line ?? '{}') as { result: { serverInfo: { name: string; version: string } } }
	assert.deepEqual(msg.result.serverInfo, { name: 'bot-context-sync', version: manifest.version })
})

test('get_active_leader validates the current launch context and projects only trustworthy worker observations read-only', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-leader-test-'))
	const file = path.join(root, 'state.json')
	const call = async (env: NodeJS.ProcessEnv = {}): Promise<Record<string, unknown>> => {
		const stdout = await new Promise<string>((resolve, reject) => {
			const child = execFile(process.execPath, [path.resolve('src', 'mcp-server.mjs')], {
				cwd: root, env: { ...process.env, BOT_SYNC_FAILOVER_STATE: file, BOT_SYNC_HOST: 'desktop', BOT_SYNC_PULL_ONLY: '0',
					BOT_SYNC_FAILOVER_ENABLED: '1', BOT_SYNC_FAILOVER_CONFIG_ID: 'a'.repeat(64), BOT_SYNC_PRIORITY_ORDER: '["laptop","desktop","backup"]', ...env }, timeout: 15_000
			}, (error, out) => error && !out ? reject(error) : resolve(out))
			child.stdin?.end(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_active_leader', arguments: {} } })}\n`)
		})
		const response = JSON.parse(stdout.trim()) as { result: { content: { text: string }[] } }
		return JSON.parse(response.result.content[0].text) as Record<string, unknown>
	}
	try {
		// An invalid explicit launch host must not borrow this otherwise valid fallback identity.
		fs.writeFileSync(path.join(root, '.host'), 'hostTag: desktop\n', 'utf8')
		assert.equal((await call()).status, 'uncertain')
		const state = { schemaVersion: 1, configurationId: 'a'.repeat(64), lifecycle: 'running', enabled: true, hostTag: 'desktop', priorityOrder: ['laptop', 'desktop', 'backup'],
			role: 'partition-standby', desiredRole: 'partition-standby', activeLeader: null, checkedAt: Date.now(), staleAfterMs: 90_000,
			peers: [{ hostTag: 'laptop', direct: 'unreachable', heartbeat: 'fresh' }], onlineCandidates: ['laptop', 'desktop'],
			automationStatus: 'applied', errors: [], peerHostMap: { laptop: { hostname: 'private.invalid' } }, token: 'private-token' }
		const write = (extra: Record<string, unknown> = {}): void => fs.writeFileSync(file, JSON.stringify({ ...state, checkedAt: Date.now(), ...extra }), 'utf8')
		write()
		const before = fs.readFileSync(file, 'utf8')
		const result = await call()
		assert.equal(result.status, 'observed')
		assert.deepEqual(result.onlineCandidates, ['laptop', 'desktop'])
		assert.equal(result.activeLeader, null)
		assert.equal(JSON.stringify(result).includes('private'), false)
		assert.equal(fs.readFileSync(file, 'utf8'), before)
		for (const extra of [
			{ enabled: false, role: 'leader' }, { hostTag: 'other' }, { hostTag: 'ant' }, { schemaVersion: 2 },
			{ lifecycle: 'stopped' }, { checkedAt: Date.now() - 100_000 }, { checkedAt: Date.now() + 100_000 },
			{ onlineCandidates: ['desktop', 'laptop'] }, { onlineCandidates: ['laptop', 'backup'] },
			{ onlineCandidates: ['desktop'] }, { role: 'standby', desiredRole: 'standby' },
			{ onlineCandidates: ['laptop', 'laptop'] }, { role: 'leader', desiredRole: 'leader', activeLeader: 'desktop' },
			{ role: 'failover-leader', desiredRole: 'failover-leader', activeLeader: 'desktop' }, { peers: [] }
		]) {
			write(extra)
			const invalid = await call()
			assert.equal(invalid.status, 'uncertain', JSON.stringify(extra))
			assert.equal(invalid.activeLeader, null)
			assert.equal(invalid.role, 'disabled')
		}
		write()
		for (const env of [{ BOT_SYNC_FAILOVER_CONFIG_ID: 'b'.repeat(64) }, { BOT_SYNC_HOST: 'ant' }, { BOT_SYNC_HOST: 'ANT' }, { BOT_SYNC_HOST: ' ＡＮＴ ' },
			{ BOT_SYNC_PULL_ONLY: '1' }, { BOT_SYNC_PULL_ONLY: '' }, { BOT_SYNC_FAILOVER_ENABLED: '0' }, { BOT_SYNC_PRIORITY_ORDER: '["desktop"]' }]) {
			assert.equal((await call(env)).status, 'uncertain')
		}
		const leader = { role: 'failover-leader', desiredRole: 'failover-leader', activeLeader: 'desktop',
			peers: [{ hostTag: 'laptop', direct: 'unreachable', heartbeat: 'expired' }], onlineCandidates: ['desktop'] }
		write(leader)
		assert.equal((await call()).activeLeader, 'desktop')
		write({ ...leader, automationStatus: 'error', activeLeader: null })
		const failed = await call()
		assert.equal(failed.status, 'uncertain')
		assert.equal(failed.desiredRole, 'failover-leader')
		assert.equal(failed.activeLeader, null)
		const summary = { managed: 1, enabled: 1, rejected: { once: 1, 'not-slack-message': 2 } }
		write({ ...leader, slack: { ...summary, privateName: 'private' } })
		const projected = await call()
		assert.equal(projected.activeLeader, 'desktop')
		assert.deepEqual(projected.slack, summary)
		assert.equal(JSON.stringify(projected).includes('private'), false)
		for (const invalid of [{ ...summary, rejected: { 'private-name': 1 } }, { ...summary, enabled: 2 }, { managed: -1, enabled: 0, rejected: {} }]) {
			write({ ...leader, slack: invalid })
			assert.equal((await call()).status, 'uncertain')
		}
		// A reachable primary can have any heartbeat observation while the worker waits for enable confirmation.
		for (const heartbeat of ['missing', 'expired', 'invalid', 'future', 'unknown', 'fresh']) {
			const slack = { managed: 1, enabled: heartbeat === 'fresh' ? 0 : 1, rejected: {} }
			const standby = { role: 'standby', desiredRole: 'standby', activeLeader: null,
				peers: [{ hostTag: 'laptop', direct: 'reachable', heartbeat }], slack }
			write(standby)
			const bytes = fs.readFileSync(file, 'utf8')
			const observed = await call()
			assert.equal(observed.status, 'observed', heartbeat)
			assert.equal(observed.role, 'standby', heartbeat)
			assert.equal(observed.activeLeader, null, heartbeat)
			assert.deepEqual(observed.slack, slack)
			assert.equal(fs.readFileSync(file, 'utf8'), bytes)
			// These observations still cannot claim an active leader or bypass launch identity or freshness.
			for (const invalid of [{ activeLeader: 'desktop' }, { activeLeader: 'laptop' },
				{ configurationId: 'b'.repeat(64) }, { checkedAt: Date.now() - 100_000 }]) {
				write({ ...standby, ...invalid })
				const untrusted = await call()
				assert.equal(untrusted.status, 'uncertain', heartbeat)
				assert.equal(untrusted.activeLeader, null)
			}
		}
		assert.deepEqual(fs.readdirSync(root).sort(), ['.host', 'state.json'])
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})
