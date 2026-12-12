import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseFleet, readCloneOrigin, resolveConfig } from './fleet.ts'
import { buildHostFileText } from './links.ts'
import type { SyncOptions } from './git-sync.ts'
import type { SyncSnapshot } from './protocol.ts'
import { createWorkerActivator, deactivate } from './worker.ts'

function makeEnv(prefix: string): { root: string; orcaRoot: string; repoDir: string; env: Parameters<typeof resolveConfig>[1] } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
	const orcaRoot = path.join(root, '.orca')
	fs.mkdirSync(orcaRoot, { recursive: true })
	const repoDir = path.join(orcaRoot, 'shared-sync')
	return { root, orcaRoot, repoDir, env: { orcaRoot, platform: 'linux', hostname: 'Fresh-Box', homeDir: root } }
}

function makeClone(repoDir: string, origin: string): void {
	fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
	fs.writeFileSync(
		path.join(repoDir, '.git', 'config'),
		`[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@example.com:other/x.git\n[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`,
		'utf8'
	)
}

const FLEET = {
	devices: { 'host-a': ['ha', 'laptop'], 'host-b': [], 'host-c': ['hc'], 'host-d': [] },
	roles: {
		alpha: { label: 'Alpha', keywords: ['Alpha'], fleet: true },
		beta: { label: 'Beta', keywords: ['Beta'] }
	},
	hosts: {
		'host-b': { rootLedgers: ['ledger-b.md'], hostDescription: 'Desktop, always on' },
		'host-d': { pullOnly: true, excludeBots: ['Outsider'] }
	}
}

test('a fresh install with nothing configured stays idle: no URL, hostname tag, no roles', () => {
	const { root, orcaRoot, repoDir, env } = makeEnv('bot-fleet-fresh-')
	try {
		const cfg = resolveConfig({}, env)
		assert.equal(cfg.repoUrl, '')
		assert.equal(cfg.repoDir, repoDir)
		assert.equal(cfg.hostTag, 'fresh-box')
		assert.deepEqual(cfg.roles, [])
		assert.deepEqual(cfg.adopted, [])
		assert.equal(cfg.fleetFile, false)
		assert.equal(fs.existsSync(path.join(orcaRoot, '.host')), false)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('adopts an existing install: origin of the clone, and the tag recorded by an earlier version', () => {
	const { root, orcaRoot, repoDir, env } = makeEnv('bot-fleet-adopt-')
	try {
		// A .git folder without an origin is not adopted.
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		assert.equal(resolveConfig({}, env).repoUrl, '')

		makeClone(repoDir, 'git@example.com:team/bot-context.git')
		assert.equal(readCloneOrigin(repoDir), 'git@example.com:team/bot-context.git')
		fs.writeFileSync(path.join(orcaRoot, '.host'), buildHostFileText('host-b'), 'utf8')
		const cfg = resolveConfig({ hostTag: 'auto' }, env)
		assert.equal(cfg.repoUrl, 'git@example.com:team/bot-context.git')
		assert.equal(cfg.hostTag, 'host-b')
		assert.deepEqual(cfg.adopted, ['repoUrl', 'hostTag'])

		// Settings win over adoption.
		const set = resolveConfig({ repoUrl: 'git@example.com:me/mine.git', hostTag: 'laptop' }, env)
		assert.equal(set.repoUrl, 'git@example.com:me/mine.git')
		assert.equal(set.hostTag, 'laptop')
		assert.deepEqual(set.adopted, [])

		// Oldest installs only left a visible HOST.md with the legacy line.
		fs.rmSync(path.join(orcaRoot, '.host'))
		fs.writeFileSync(path.join(orcaRoot, 'HOST.md'), '# 本机身份（不入 Git）\n- 主机标识：`host-c`（old）\n', 'utf8')
		assert.equal(resolveConfig({}, env).hostTag, 'host-c')
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('fleet.json in the shared repo fills what settings leave empty; settings override it', () => {
	const { root, repoDir, env } = makeEnv('bot-fleet-merge-')
	try {
		makeClone(repoDir, 'git@example.com:team/bot-context.git')
		fs.writeFileSync(path.join(repoDir, 'fleet.json'), JSON.stringify(FLEET, null, 2), 'utf8')

		const b = resolveConfig({ hostTag: 'host-b' }, env)
		assert.equal(b.fleetFile, true)
		assert.deepEqual(b.devices, { order: ['host-a', 'host-b', 'host-c', 'host-d'], aliases: { ha: 'host-a', laptop: 'host-a', hc: 'host-c' } })
		assert.deepEqual(
			b.roles.map((r) => [r.id, r.label, r.fleet === true]),
			[
				['alpha', 'Alpha', true],
				['beta', 'Beta', false]
			]
		)
		assert.deepEqual(b.rootLedgers, ['ledger-b.md'])
		assert.equal(b.hostDescription, 'Desktop, always on')
		assert.equal(b.pullOnly, false)

		const d = resolveConfig({ hostTag: 'host-d' }, env)
		assert.equal(d.pullOnly, true)
		assert.deepEqual(d.excludeBots, ['Outsider'])
		assert.deepEqual(d.rootLedgers, [])

		// Settings override fleet.json.
		const o = resolveConfig(
			{
				hostTag: 'host-b',
				devices: 'solo',
				roles: '{"gamma": ["Gamma"]}',
				rootLedgers: 'mine.md',
				hostDescription: 'Mine',
				excludeBots: 'Nobody'
			},
			env
		)
		assert.deepEqual(o.devices.order, ['solo'])
		assert.deepEqual(
			o.roles.map((r) => r.id),
			['gamma']
		)
		assert.deepEqual(o.rootLedgers, ['mine.md'])
		assert.equal(o.hostDescription, 'Mine')
		assert.deepEqual(o.excludeBots, ['Nobody'])

		// A broken fleet.json is reported and ignored.
		fs.writeFileSync(path.join(repoDir, 'fleet.json'), '{ broken', 'utf8')
		const broken = resolveConfig({ hostTag: 'host-b' }, env)
		assert.equal(broken.fleetFile, false)
		assert.deepEqual(broken.roles, [])
		assert.match(broken.notes.join('\n'), /fleet\.json is not valid JSON/)
		assert.match(parseFleet('{"roles": {"../x": []}}').error ?? '', /role id/)
		assert.deepEqual(parseFleet('{"devices": ["Host A", "host-b"]}').fleet?.devices.order, ['host-a', 'host-b'])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('worker adopts an existing clone and old .host, applies fleet.json, and syncs without any settings', async () => {
	const { root, orcaRoot, repoDir } = makeEnv('bot-fleet-worker-')
	try {
		makeClone(repoDir, 'git@example.com:team/bot-context.git')
		fs.writeFileSync(path.join(repoDir, 'fleet.json'), JSON.stringify(FLEET), 'utf8')
		fs.writeFileSync(path.join(orcaRoot, '.host'), buildHostFileText('host-b'), 'utf8')
		const calls: SyncOptions[] = []
		let settled: (() => void) | null = null
		const done = new Promise<void>((resolve) => {
			settled = resolve
		})
		const activator = createWorkerActivator({
			orcaRoot,
			platform: 'linux',
			hostname: 'Fresh-Box',
			homeDir: root,
			disableTimers: true,
			mcpServerSource: null,
			runSync: async (opts) => {
				calls.push(opts)
				return { outcome: 'synced', commitSha: 'abc1234', message: 'Up to date (abc1234)', conflicts: [], lastSyncAt: 1 }
			},
			onSyncSettled: (_s: SyncSnapshot) => settled?.()
		})
		const host = mockHost({ settings: {} })
		const worker = await mountWorker({ default: activator, deactivate }, { host })
		await worker.request('sync.now')
		await done
		assert.equal(calls.length, 1)
		assert.equal(calls[0].repoUrl, 'git@example.com:team/bot-context.git')
		assert.equal(calls[0].hostTag, 'host-b')
		assert.deepEqual(calls[0].rootLedgers, ['ledger-b.md'])
		const status = await worker.request('sync.status')
		assert.equal(status.outcome, 'synced')
		assert.equal(status.hostTag, 'host-b')
		assert.deepEqual(
			(status.roles ?? []).map((g) => g.role),
			['alpha', 'beta']
		)
		assert.match(fs.readFileSync(path.join(orcaRoot, '.host', 'identity.md'), 'utf8'), /^当前设备：host-b（Desktop, always on）\n/)
		await worker.deactivate()
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
