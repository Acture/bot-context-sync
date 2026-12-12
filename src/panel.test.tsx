import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { DeployResult, SyncSnapshot } from './protocol.ts'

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
						folder: 'bot',
						avatar: { status: 'generated', path: '/example/bot/avatar.png' }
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
	assert.equal(row('host-a · Alpha - assistant'), '本机 · 共享已挂载 · .host 正常 · 头像已生成')
	assert.equal(row('host-c · Alpha assistant@host-c'), '尚未上报')
	// A device without a bot of this role is a row with the device tag alone.
	assert.equal(row('host-d'), '未配置')
	assert.equal(view.find({ label: 'host-a · Alpha - assistant' })?.props.current, true)
	await view.toggle({ label: 'Show folders' })
	assert.equal(row('host-a · Alpha - assistant'), '本机 · 共享已挂载 · .host 正常 · 头像已生成 · 文件夹 bot · /example/bot/avatar.png')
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

test('Deploy proposes the bot from the role card, follows the proposal, and keeps paths folded away', async () => {
	const command = 'node "C:/Users/you/.orca/scripts/bot-context-sync/propose-bot.mjs" analyst 0123456789abcdef0123456789abcdef'
	const base: SyncSnapshot = {
		hostTag: 'mac', repoDir: 'C:\\Users\\you\\.orca\\shared-sync', pullOnly: false, intervalSeconds: 300, outcome: 'synced', lastSyncAt: null,
		commitSha: 'abc1234', message: 'Up to date', conflicts: [], mounts: [], mountErrors: [], running: false,
		thisDevice: { hostTag: 'mac', label: '', source: '.host' },
		roles: [
			{
				role: 'analyst', label: 'Analyst', targets: ['mac'],
				deploy: { name: 'Analyst@mac', state: 'available' },
				rows: [{ device: 'mac', botName: '', thisDevice: true, words: ['本机', '待在本机创建'], tone: 'pending' }]
			},
			{
				role: 'scout', label: 'Scout', targets: ['mac', 'backup'],
				deploy: { name: 'Scout@mac', state: 'unavailable', message: 'The shared role folder is not on this device yet.' },
				rows: [{ device: 'mac', botName: '', thisDevice: true, words: ['本机', '待在本机创建'], tone: 'pending' }]
			}
		]
	}
	const pending: SyncSnapshot = {
		...base,
		roles: [{
			...base.roles![0],
			deploy: { name: 'Analyst@mac', state: 'pending', since: 1_795_860_000_000, via: 'secretary', command, message: 'Handed to Mac secretary; it shows you the card in its chat.' },
			rows: [{ device: 'mac', botName: '', thisDevice: true, words: ['本机', '待主人确认'], tone: 'pending' }]
		}]
	}
	const asked: unknown[] = []
	const manualReason = "No secretary for this device is set in Creation Card Routes. Run the command below from a bot's chat on this device (for example your secretary's) to show the card."
	let deployAnswer: DeployResult = { status: 'proposed', message: 'Handed to Mac secretary.', command }
	const view = await mount(panel, { host: mockHost({ requests: {
		'sync.status': () => base,
		'sync.deployRole': (input) => {
			asked.push(['deploy', input])
			return deployAnswer
		},
		'sync.cancelDeploy': (input) => {
			asked.push(['cancel', input])
			return { status: 'cancelled', message: 'Withdrawn.' }
		}
	} }) })
	// Paths stay folded: the shared folder sits behind "Local folder".
	assert.equal(view.find({ text: 'C:\\Users\\you\\.orca\\shared-sync' }), null)
	assert.ok(view.find({ label: 'Local folder' }))
	await view.toggle({ label: 'Local folder' })
	assert.ok(view.find({ text: 'C:\\Users\\you\\.orca\\shared-sync' }))
	await view.toggle({ label: 'Local folder' })
	assert.ok(view.find({ text: 'Proposes Analyst@mac on an Orca card; nothing is created until you press Create bot.' }))
	assert.ok(view.find({ text: 'The shared role folder is not on this device yet.' }))
	assert.equal(view.findAll({ text: 'Deploy to this device' }).length, 1, 'no Deploy where it is unavailable')
	// Other devices are only asked from roles that target one.
	assert.equal(view.findAll({ text: 'Send to missing targets' }).length, 1)

	await view.press({ text: 'Deploy to this device' })
	assert.deepEqual(asked, [['deploy', { roleId: 'analyst' }]])
	await view.post('sync.stateChanged', pending)
	assert.equal(view.find({ label: 'mac' })?.props.description, '本机 · 待主人确认')
	assert.ok(view.find({ text: 'Handed to Mac secretary; it shows you the card in its chat.' }))
	assert.equal(view.find({ text: 'Deploy to this device' }), null)
	// Handed to the secretary: the command is there, folded.
	assert.ok(view.find({ label: 'Command' }))
	assert.equal(view.find({ label: "Run this from a bot's chat on this device" }), null)

	await view.press({ text: 'Resend offer' })
	await view.press({ text: 'Cancel' })
	assert.deepEqual(asked.slice(1), [['deploy', { roleId: 'analyst', resend: true }], ['cancel', { roleId: 'analyst' }]])
	// The withdrawal is confirmed once the proposal is gone.
	assert.equal(view.find({ text: 'Withdrawn.' }), null)
	await view.post('sync.stateChanged', base)
	assert.ok(view.find({ text: 'Withdrawn.' }))

	// Without a route the owner runs the command: it is shown open, with why it was not handed over.
	deployAnswer = { status: 'manual', message: manualReason, command }
	await view.press({ text: 'Deploy to this device' })
	const manual = { ...pending.roles![0].deploy!, via: 'manual' as const, message: "Run the command below from a bot's chat on this device (for example your secretary's) to show the card." }
	await view.post('sync.stateChanged', { ...pending, roles: [{ ...pending.roles![0], deploy: manual }] })
	assert.equal(view.valueOf({ label: "Run this from a bot's chat on this device" }), command)
	assert.ok(view.find({ text: manualReason }))
	// Once Orca shows the card, the saved instruction to run the command is gone.
	await view.post('sync.stateChanged', { ...pending, roles: [{ ...pending.roles![0], deploy: { ...manual, state: 'offered', message: 'The card is waiting in the chat of the bot that ran the command.' } }] })
	assert.equal(view.find({ text: manualReason }), null)
	assert.ok(view.find({ text: 'The card is waiting in the chat of the bot that ran the command.' }))
	assert.deepEqual(view.errors, [])
	assert.deepEqual(view.warnings, [])
	assert.deepEqual(view.refusals, [])
	await view.unmount()
})
