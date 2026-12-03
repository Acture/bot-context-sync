import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { SyncSnapshot } from './protocol.ts'

test('shows desired failover role and automation errors without claiming successful takeover', async () => {
	const snapshot: SyncSnapshot = { hostTag: 'desktop', repoDir: '/tmp/context', pullOnly: false, intervalSeconds: 300,
		outcome: 'synced', lastSyncAt: null, commitSha: null, message: 'Ready', conflicts: [], mounts: [], mountErrors: [], running: false,
		failover: { schemaVersion: 1, configurationId: 'a'.repeat(64), lifecycle: 'running', desiredRole: 'partition-standby', activeLeader: null, hostTag: 'desktop', priorityOrder: ['laptop', 'desktop'], role: 'partition-standby', enabled: true,
			checkedAt: null, staleAfterMs: 90_000, consecutiveFailures: 3, peers: [{ hostTag: 'laptop', direct: 'unreachable', heartbeat: 'fresh' }],
			onlineCandidates: ['laptop'], automationStatus: 'error', errors: ['Controlled automation update failed'] } }
	const view = await mount(panel, { host: mockHost({ requests: { 'sync.status': () => snapshot } }) })
	assert.match(JSON.stringify(view.tree()), /Failover: partition-standby/)
	assert.match(JSON.stringify(view.tree()), /Automations: error/)
	assert.ok(view.find({ text: /laptop: direct unreachable/ }))
	assert.ok(view.find({ text: 'Controlled automation update failed' }))
	assert.deepEqual(view.errors, [])
	view.unmount()
})

test('renders sync status, conflicts, and triggers sync.now cleanly', async () => {
	let current: SyncSnapshot = {
		hostTag: 'host-a',
		repoDir: '/Users/you/.orca/shared-sync',
		pullOnly: false,
		intervalSeconds: 300,
		outcome: 'synced',
		lastSyncAt: 1795860000000,
		commitSha: '400548f',
		message: 'Up to date (400548f)',
		conflicts: [],
		mounts: [
			{
				folder: 'bot',
				botName: 'Alpha - assistant',
				role: 'alpha',
				sharedLinked: true,
				hostMdLinked: true,
				healthy: true
			}
		],
		mountErrors: [],
		running: false,
		thisDevice: { hostTag: 'host-a', label: 'Laptop', source: '.host' },
		roles: [
			{
				role: 'alpha',
				label: 'Alpha (assistant)',
				rows: [
					{
						device: 'host-a',
						botName: 'Alpha - assistant',
						thisDevice: true,
						words: ['本机', '共享已挂载', '.host 正常'],
						tone: 'ok',
						folder: 'bot'
					},
					{
						device: 'host-c',
						botName: 'Alpha assistant@host-c',
						thisDevice: false,
						words: ['尚未上报'],
						tone: 'pending',
						folder: 'remote'
					},
					{ device: 'host-d', botName: '', thisDevice: false, words: ['未配置'], tone: 'pending' }
				]
			}
		]
	}

	const host = mockHost({
		requests: {
			'sync.status': () => current,
			'sync.now': () => {
				current = {
					...current,
					outcome: 'pushed',
					commitSha: 'deadbee',
					message: 'Pushed changes (deadbee)'
				}
				return current
			},
			'sync.mountLinks': () => ({
				hostTag: 'host-a',
				mounted: current.mounts,
				errors: []
			})
		}
	})

	const view = await mount(panel, { host })
	assert.ok(view.find({ text: 'host-a' }))
	assert.ok(view.find({ text: 'synced' }))
	assert.ok(view.find({ text: 'This device: host-a（Laptop）' }))
	assert.ok(view.find({ label: 'alpha Alpha (assistant)' }))
	assert.ok(view.find({ label: 'host-a · Alpha - assistant' }))
	assert.ok(view.find({ label: 'host-c · Alpha assistant@host-c' }))
	// Folder ids stay out of the rows unless asked for.
	const row = (label: string): unknown => view.find({ label })?.props.description
	assert.equal(row('host-a · Alpha - assistant'), '本机 · 共享已挂载 · .host 正常')
	assert.equal(row('host-c · Alpha assistant@host-c'), '尚未上报')
	// A device without a bot of this role is a row with the device tag alone.
	assert.equal(row('host-d'), '未配置')
	assert.equal(view.find({ label: 'host-a · Alpha - assistant' })?.props.current, true)
	await view.toggle({ label: 'Show folders' })
	assert.equal(row('host-a · Alpha - assistant'), '本机 · 共享已挂载 · .host 正常 · 文件夹 bot')
	await view.toggle({ label: 'Show folders' })

	await view.press({ text: 'Sync Now' })
	assert.ok(view.find({ text: 'pushed' }))
	assert.ok(view.find({ text: 'deadbee' }))

	await view.post('sync.stateChanged', {
		...current,
		outcome: 'conflict_recovered',
		conflicts: ['bots/alpha/rules.conflict-host-a-1.md']
	})
	assert.ok(view.find({ label: 'Rebase Conflicts (1)' }))
	assert.ok(view.find({ label: 'bots/alpha/rules.conflict-host-a-1.md' }))
	assert.equal(view.find({ label: 'Sync Warnings' }), null)

	await view.post('sync.stateChanged', {
		...current,
		outcome: 'blocked',
		syncWarnings: ['Not committed: bots/alpha/log/x.md line 3 looks like a GitHub token.']
	})
	assert.ok(view.find({ label: 'Sync Warnings' }))
	assert.ok(view.find({ text: 'Not committed: bots/alpha/log/x.md line 3 looks like a GitHub token.' }))

	assert.deepEqual(view.errors, [])
	assert.deepEqual(view.warnings, [])
	assert.deepEqual(view.refusals, [])
	await view.unmount()
})

test('Add Role defaults to writable devices and sends nothing until the explicit handoff button', async () => {
	const state: SyncSnapshot = {
		hostTag: 'mac', repoDir: '/fixture', pullOnly: false, intervalSeconds: 300, outcome: 'synced', lastSyncAt: null,
		commitSha: null, message: 'Ready', conflicts: [], mounts: [], mountErrors: [], running: false,
		addRoleHosts: [{ tag: 'mac', pullOnly: false }, { tag: 'desktop', pullOnly: false }, { tag: 'office', pullOnly: true }]
	}
	let sent = 0
	const view = await mount(panel, { host: mockHost({ requests: {
		'sync.status': () => state,
		'sync.addRole': (input) => {
			assert.deepEqual(input, { roleId: 'analyst', label: 'Analyst', keywords: ['Analyst', 'Reviewer'], purpose: 'Read reports.', desiredOn: ['mac', 'desktop'], defaultAgentByHost: { mac: 'codex' } })
			return { status: 'synced', message: 'Declared; no bot was created.' }
		},
		'sync.creationCards': (input) => {
			sent += 1
			assert.deepEqual(input, { roleId: 'analyst', localOnly: false })
			return [{ host: 'mac', status: 'delivered', message: 'Handoff only.' }]
		}
	} }) })
	await view.press({ text: 'Add Role' })
	assert.equal(view.valueOf({ label: 'office (pull-only)' }), false)
	assert.equal(view.valueOf({ label: 'desktop' }), true)
	await view.type({ label: 'Role ID' }, 'analyst')
	await view.type({ label: 'Label' }, 'Analyst')
	await view.type({ label: 'Keywords (comma-separated)' }, 'Analyst, Reviewer')
	await view.type({ label: 'Purpose (one line)' }, 'Read reports.')
	await view.type({ label: 'mac default agent (optional)' }, 'codex')
	await view.press({ text: 'Declare & Sync' })
	assert.ok(view.find({ text: 'Declared; no bot was created.' }))
	assert.equal(sent, 0)
	await view.press({ text: 'Send to missing targets' })
	assert.equal(sent, 1)
	assert.ok(view.find({ label: 'mac · delivered' }))
	assert.deepEqual(view.errors, [])
	assert.deepEqual(view.warnings, [])
	assert.deepEqual(view.refusals, [])
	await view.unmount()
})
