import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseDevices, parseExcludeBots, parseRoles, resolveHostTag, slugifyHostTag } from './config.ts'
import {
	buildRoster,
	deviceHint,
	deviceOrder,
	makeIsExcluded,
	makeOwnerOf,
	manifestBotsFrom,
	readHostManifests,
	writeHostManifest,
	type HostManifest,
	type ManifestBot,
	type ManifestSet
} from './hosts.ts'
import type { MountEntry } from './protocol.ts'

const { roles: ROLES } = parseRoles(
	JSON.stringify({
		alpha: { label: 'Alpha (assistant)', keywords: ['Alpha'] },
		beta: { label: 'Beta (research)', keywords: ['Beta'] },
		gamma: { label: 'Gamma (contests)', keywords: ['Gamma'] }
	})
)
const DEVICES = parseDevices('host-a, host-b, host-c=hc|hostc, host-d')

function mount(folder: string, botName: string, role: string, extra: Partial<MountEntry> = {}): MountEntry {
	return {
		folder,
		botName,
		role,
		sharedLinked: true,
		hostMdLinked: true,
		hostFileOk: true,
		legacyHostFile: false,
		healthy: true,
		...extra
	}
}

function manifest(hostTag: HostManifest['hostTag'], bots: ManifestBot[]): HostManifest {
	return { version: 1, hostTag, updatedAt: '2026-11-29T08:00:00.000Z', bots }
}

function mbot(botName: string, role: string, extra: Partial<ManifestBot> = {}): ManifestBot {
	return {
		botName,
		role,
		folder: 'x',
		sharedLinked: true,
		hostFile: true,
		legacyHostFile: false,
		healthy: true,
		...extra
	}
}

test('settings: device tags, devices list and list settings are generic', () => {
	assert.equal(resolveHostTag('auto', 'DESKTOP-Abc_12'), 'desktop-abc-12')
	assert.equal(resolveHostTag('', 'My Laptop'), 'my-laptop')
	assert.equal(resolveHostTag(' Host-B ', 'ignored'), 'host-b')
	assert.equal(slugifyHostTag('!!!'), 'host')
	assert.deepEqual(DEVICES, { order: ['host-a', 'host-b', 'host-c', 'host-d'], aliases: { hc: 'host-c', hostc: 'host-c' } })
	assert.deepEqual(parseDevices(''), { order: [], aliases: {} })
	assert.deepEqual(parseExcludeBots(''), [])
	assert.deepEqual(parseExcludeBots('auto'), [])
	assert.deepEqual(parseExcludeBots('Outsider，Stranger, Outsider'), ['Outsider', 'Stranger'])
	const excluded = makeIsExcluded(['Outsider'])
	assert.equal(excluded('Outsider - local only'), true)
	assert.equal(excluded('Alpha assistant'), false)
})

test('device order: configured devices first, then reported devices and this device', () => {
	const manifests: ManifestSet = { 'host-z': manifest('host-z', []), 'host-b': manifest('host-b', []) }
	assert.deepEqual(deviceOrder({ hostTag: 'host-y', devices: DEVICES }, manifests), [
		'host-a',
		'host-b',
		'host-c',
		'host-d',
		'host-y',
		'host-z'
	])
	assert.deepEqual(deviceOrder({ hostTag: 'solo' }, {}), ['solo'])
})

test('roster: every configured role, one row per device in order, this device marked', () => {
	const manifests: ManifestSet = {
		'host-a': manifest('host-a', [
			mbot('Alpha assistant@host-a', 'alpha', { folder: 'bot' }),
			mbot('Beta research@host-a', 'beta', { folder: 'bot-4', sharedLinked: false })
		])
	}
	const roles = buildRoster({
		hostTag: 'host-b',
		devices: DEVICES,
		roles: ROLES,
		mounts: [
			mount('bot-11', 'Alpha assistant@HOST-B', 'alpha'),
			mount('bot-2', 'Beta research@host-b', 'beta', { hostFileOk: false, legacyHostFile: true, healthy: false })
		],
		paired: [{ id: 'c1', folder: 'hc', botName: 'Alpha assistant@hc', role: 'alpha', device: 'host-c' }],
		manifests
	})
	// All configured roles, in configured order, even with no bot anywhere.
	assert.deepEqual(
		roles.map((g) => g.role),
		['alpha', 'beta', 'gamma']
	)
	for (const g of roles) {
		assert.deepEqual(
			g.rows.map((r) => r.device),
			['host-a', 'host-b', 'host-c', 'host-d'],
			g.role
		)
	}
	const alpha = roles[0]
	assert.equal(alpha.label, 'Alpha (assistant)')
	assert.deepEqual(
		alpha.rows.map((r) => [r.device, r.botName, r.words.join(' · '), r.thisDevice]),
		[
			['host-a', 'Alpha assistant@host-a', '共享已挂载 · .host 正常', false],
			['host-b', 'Alpha assistant@HOST-B', '本机 · 共享已挂载 · .host 正常', true],
			['host-c', 'Alpha assistant@hc', '尚未上报', false],
			['host-d', '', '尚未上报', false]
		]
	)
	assert.equal(alpha.rows[0].reportedAt, Date.parse('2026-11-29T08:00:00.000Z'))
	assert.deepEqual(
		roles[1].rows.map((r) => [r.device, r.words.join(' · '), r.tone]),
		[
			['host-a', '共享缺失 · .host 正常', 'warning'],
			['host-b', '本机 · 共享已挂载 · HOST.md 待迁移', 'warning'],
			['host-c', '尚未上报', 'pending'],
			['host-d', '尚未上报', 'pending']
		]
	)
	// No bot of a role: '未配置' on a device that reported and on this device; '尚未上报' otherwise.
	assert.deepEqual(
		roles[2].rows.map((r) => [r.device, r.botName, r.words.join(' · '), r.thisDevice]),
		[
			['host-a', '', '未配置', false],
			['host-b', '', '本机 · 未配置', true],
			['host-c', '', '尚未上报', false],
			['host-d', '', '尚未上报', false]
		]
	)
})

test('roster without settings: roles and devices come from the data', () => {
	const roles = buildRoster({
		hostTag: 'host-a',
		mounts: [mount('bot', 'Writer@host-a', 'Writer')],
		paired: [],
		manifests: { 'host-b': manifest('host-b', [mbot('Reader@host-b', 'Reader')]) }
	})
	assert.deepEqual(
		roles.map((g) => [g.role, g.label, g.rows.map((r) => `${r.device}:${r.words.join(' · ')}`)]),
		[
			['Reader', 'Reader', ['host-a:本机 · 未配置', 'host-b:共享已挂载 · .host 正常']],
			['Writer', 'Writer', ['host-a:本机 · 共享已挂载 · .host 正常', 'host-b:未配置']]
		]
	)
})

test('roster flags a display-name suffix that names another device, softly', () => {
	const roles = buildRoster({
		hostTag: 'host-b',
		devices: DEVICES,
		roles: ROLES,
		mounts: [],
		paired: [],
		manifests: { 'host-c': manifest('host-c', [mbot('Gamma player@hostc', 'gamma'), mbot('Beta research@host-a', 'beta')]) }
	})
	const row = (role: string) => roles.find((g) => g.role === role)!.rows.find((r) => r.device === 'host-c')!
	// `@hostc` is an alias of host-c: no flag. `@host-a` on a host-c bot is flagged but still listed under host-c.
	assert.equal(row('gamma').words.join(' · '), '共享已挂载 · .host 正常')
	assert.equal(row('beta').words.join(' · '), '共享已挂载 · .host 正常 · 名称后缀指向 host-a')
	assert.equal(row('beta').botName, 'Beta research@host-a')
})

test('device ownership: manifests decide, the name suffix only breaks ties or stands in until a host reports', () => {
	const fleetA = { hostTag: 'host-a', devices: DEVICES }
	assert.equal(deviceHint('Beta research@hc', fleetA), 'host-c')
	assert.equal(deviceHint('Beta research@HOST-C', fleetA), 'host-c')
	assert.equal(deviceHint('Beta research@unknown', fleetA), null)
	assert.equal(deviceHint('Beta research', fleetA), null)
	// A device that is not configured is known once it reports.
	assert.equal(deviceHint('x@host-q', { hostTag: 'host-a' }, { 'host-q': manifest('host-q', []) }), 'host-q')

	const cManifest = manifest('host-c', [mbot('Beta research@hc', 'beta', { id: 'C-1' }), mbot('Builder', 'builder', { id: 'C-2' })])
	const onA = makeOwnerOf(fleetA, { 'host-c': cManifest })
	// Listed by id in host-c's manifest: host-c's, even without a suffix.
	assert.equal(onA({ id: 'C-2', botName: 'Builder', role: 'builder' }), 'host-c')
	// Listed by name: host-c's.
	assert.equal(onA({ id: 'A-9', botName: 'Beta research@hc', role: 'beta' }), 'host-c')
	// No suffix, not listed anywhere: this device.
	assert.equal(onA({ id: 'A-1', botName: 'Mailer', role: 'mailer' }), 'host-a')
	// Suffix names a configured device that has not reported yet: provisionally that device.
	assert.equal(onA({ id: 'A-2', botName: 'Alpha assistant@HOST-B', role: 'alpha' }), 'host-b')
	// Suffix names a device that reported, with an instance of the same role: that device.
	assert.equal(onA({ id: 'A-3', botName: 'Beta research@HOSTC', role: 'beta' }), 'host-c')
	// Suffix names a device that reported but has no such role: stays here.
	assert.equal(onA({ id: 'A-4', botName: 'Gamma player@hc', role: 'gamma' }), 'host-a')
	// Suffix names an unknown device: stays here.
	assert.equal(onA({ id: 'A-5', botName: 'Gamma player@elsewhere', role: 'gamma' }), 'host-a')

	// Both hosts list the same name (host-a before it saw host-c's manifest): host-c keeps its own bot.
	const aManifest = manifest('host-a', [mbot('Beta research@hc', 'beta', { id: 'A-9' })])
	const onC = makeOwnerOf({ hostTag: 'host-c', devices: DEVICES }, { 'host-a': aManifest })
	assert.equal(onC({ id: 'C-1', botName: 'Beta research@hc', role: 'beta' }), 'host-c')
})

test('host manifest is written only when its bots change', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-manifest-'))
	try {
		const repoDir = path.join(root, 'shared-sync')
		fs.mkdirSync(repoDir, { recursive: true })
		const bots = manifestBotsFrom([mount('bot-4', 'Beta research@host-b', 'beta', { id: 'B-2' }), mount('bot-11', 'Alpha assistant@host-b', 'alpha')])
		assert.deepEqual(
			bots.map((b) => b.role),
			['alpha', 'beta']
		)

		// Not cloned yet: nothing is written.
		assert.equal(writeHostManifest({ repoDir, hostTag: 'host-b', bots, now: () => 1000 }).written, false)
		assert.equal(fs.existsSync(path.join(repoDir, 'hosts')), false)

		fs.mkdirSync(path.join(repoDir, '.git'))
		const first = writeHostManifest({ repoDir, hostTag: 'host-b', bots, now: () => Date.parse('2026-11-29T01:00:00Z') })
		assert.equal(first.written, true)
		assert.equal(path.relative(repoDir, first.path).replace(/\\/g, '/'), 'hosts/host-b.json')
		const text1 = fs.readFileSync(first.path, 'utf8')
		const mtime1 = fs.statSync(first.path).mtimeMs

		// Same bots later: no write, timestamp kept.
		const same = manifestBotsFrom([mount('bot-11', 'Alpha assistant@host-b', 'alpha'), mount('bot-4', 'Beta research@host-b', 'beta', { id: 'B-2' })])
		const again = writeHostManifest({ repoDir, hostTag: 'host-b', bots: same, now: () => Date.parse('2026-11-30T01:00:00Z') })
		assert.equal(again.written, false)
		assert.equal(fs.readFileSync(first.path, 'utf8'), text1)
		assert.equal(fs.statSync(first.path).mtimeMs, mtime1)

		// A change in mount state: written, with a new timestamp.
		const changed = manifestBotsFrom([
			mount('bot-11', 'Alpha assistant@host-b', 'alpha', { sharedLinked: false, healthy: false }),
			mount('bot-4', 'Beta research@host-b', 'beta', { id: 'B-2' })
		])
		assert.equal(writeHostManifest({ repoDir, hostTag: 'host-b', bots: changed, now: () => Date.parse('2026-11-30T02:00:00Z') }).written, true)
		const read = readHostManifests(repoDir)
		assert.deepEqual(Object.keys(read), ['host-b'])
		assert.equal(read['host-b']?.updatedAt, '2026-11-30T02:00:00.000Z')
		assert.equal(read['host-b']?.bots[0].sharedLinked, false)
		assert.equal(read['host-b']?.bots[1].id, 'B-2')

		// Malformed, mislabeled or oddly named manifests are ignored.
		fs.writeFileSync(path.join(repoDir, 'hosts', 'host-a.json'), '{"hostTag":"host-c","bots":[]}')
		fs.writeFileSync(path.join(repoDir, 'hosts', 'host-c.json'), 'not json')
		fs.writeFileSync(path.join(repoDir, 'hosts', 'Bad Name.json'), '{"hostTag":"Bad Name","bots":[]}')
		fs.writeFileSync(path.join(repoDir, 'hosts', 'host-d.json'), '{"hostTag":"host-d","bots":[]}')
		assert.deepEqual(Object.keys(readHostManifests(repoDir)), ['host-b', 'host-d'])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
