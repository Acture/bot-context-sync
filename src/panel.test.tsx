import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { SyncSnapshot } from './protocol.ts'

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
