import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseRoles } from './config.ts'
import { autoRoleId, findStaleLinks, inspectBotLinks, matchRoleFromName, mountBotLinks, pruneStaleLinks } from './links.ts'

const { roles: ROLES } = parseRoles(
	JSON.stringify({
		alpha: { label: 'Alpha', keywords: ['Alpha', 'Ally'], fleet: true },
		beta: { label: 'Beta', keywords: ['Beta'] },
		gamma: { label: 'Gamma', keywords: ['Gamma', 'Gamut'] },
		delta: { label: 'Delta', keywords: ['Delta', 'Dune'] }
	})
)

test('matchRoleFromName uses configured keywords, or the bot itself when no roles are configured', () => {
	const expected: Record<string, string> = {
		'Alpha assistant@host-b': 'alpha',
		'ally - helper@HOST-C': 'alpha', // case-insensitive keyword
		'Beta - research@host-a': 'beta',
		'Gamut writer@host-b': 'gamma',
		'Dune - builder': 'delta'
	}
	for (const [name, role] of Object.entries(expected)) {
		assert.equal(matchRoleFromName(name, ROLES), role, name)
	}
	assert.equal(matchRoleFromName('Omega - reviewer', ROLES), null)

	// No roles configured: each bot is its own role, shared by its instances on every device.
	assert.equal(matchRoleFromName('Writer - drafts@host-a'), 'Writer - drafts')
	assert.equal(matchRoleFromName('Writer - drafts@HOST-B'), 'Writer - drafts')
	assert.equal(autoRoleId('a/b:c?@x'), 'a b c')
	assert.equal(autoRoleId('@only-suffix'), null)
	assert.equal(autoRoleId('trailing dots...'), 'trailing dots')
})

test('roles setting: parse errors are reported and ignored', () => {
	assert.deepEqual(parseRoles(''), { roles: [], error: null })
	assert.deepEqual(parseRoles('{"w": ["Writer"]}').roles, [{ id: 'w', label: 'w', keywords: ['Writer'] }])
	assert.match(parseRoles('{nope').error ?? '', /not valid JSON/)
	assert.match(parseRoles('["a"]').error ?? '', /JSON object/)
	assert.match(parseRoles('{"../x": {}}').error ?? '', /role id/)
	assert.equal(ROLES[0]?.fleet, true)
})

function writeBot(orcaRoot: string, folder: string, name: string | null): string {
	const dir = path.join(orcaRoot, 'bots', folder)
	fs.mkdirSync(dir, { recursive: true })
	if (name !== null) {
		fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id: folder, name }))
	}
	return dir
}

function makeLink(target: string, linkPath: string): void {
	fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

test('mount only touches current role bots; prune removes stale links but never real folders', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-links-prune-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const repoDir = path.join(orcaRoot, 'shared-sync')
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		for (const role of ['alpha', 'beta', 'gamma', 'delta']) {
			fs.mkdirSync(path.join(repoDir, 'bots', role), { recursive: true })
			fs.writeFileSync(path.join(repoDir, 'bots', role, 'rules.md'), `# ${role}\n`, 'utf8')
		}

		const dune = writeBot(orcaRoot, 'bot-1', 'Dune - builder@host-b')
		const gamut = writeBot(orcaRoot, 'bot-2', 'Gamut writer@host-b')
		const alpha = writeBot(orcaRoot, 'bot-3', 'Alpha assistant@host-b')
		// Bot removed from Orca: folder left behind without bot.json, with an old junction.
		const gone = writeBot(orcaRoot, 'group-bot', null)
		makeLink(path.join(repoDir, 'bots', 'beta'), path.join(gone, 'shared'))
		// Bot renamed to something without a role, still carrying old links (incl. shared-fleet).
		const renamed = writeBot(orcaRoot, 'a', 'Omega - reviewer')
		makeLink(path.join(repoDir, 'bots', 'alpha'), path.join(renamed, 'shared'))
		makeLink(path.join(repoDir, 'bots'), path.join(renamed, 'shared-fleet'))
		// Non-role bot with a real `shared` folder of its own: must never be touched.
		const realDirBot = writeBot(orcaRoot, 'b', 'Sigma - critic')
		fs.mkdirSync(path.join(realDirBot, 'shared'))
		fs.writeFileSync(path.join(realDirBot, 'shared', 'keep.md'), 'mine\n', 'utf8')
		// Non-role bot whose `shared` link points outside the shared repo: not ours, leave it.
		const outside = path.join(root, 'elsewhere')
		fs.mkdirSync(outside)
		const foreign = writeBot(orcaRoot, 'c', 'Tau - method')
		makeLink(outside, path.join(foreign, 'shared'))

		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-b', roles: ROLES })
		assert.deepEqual(res.errors, [])
		assert.deepEqual(
			res.mounted.map((m) => `${m.folder}:${m.role}`),
			['bot-1:delta', 'bot-2:gamma', 'bot-3:alpha']
		)
		assert.ok(fs.existsSync(path.join(dune, 'shared', 'rules.md')))
		assert.ok(fs.existsSync(path.join(gamut, 'shared', 'rules.md')))
		// Only the `fleet` role gets shared-fleet.
		assert.ok(fs.existsSync(path.join(alpha, 'shared-fleet', 'delta', 'rules.md')))
		assert.equal(fs.existsSync(path.join(dune, 'shared-fleet')), false)
		// Mount without pruneStale leaves stale links alone and creates nothing in non-role folders.
		assert.ok(fs.lstatSync(path.join(gone, 'shared')).isSymbolicLink())
		assert.equal(fs.existsSync(path.join(gone, '.host')), false)
		assert.equal(fs.existsSync(path.join(renamed, '.host')), false)

		const opts = { orcaRoot, repoDir, roles: ROLES }
		const stale = findStaleLinks(opts)
			.map((s) => `${s.folder}/${path.basename(s.link)}`)
			.sort()
		assert.deepEqual(stale, ['a/shared', 'a/shared-fleet', 'group-bot/shared'])
		assert.equal(inspectBotLinks(opts).errors.length, 3)

		const dry = pruneStaleLinks({ ...opts, dryRun: true })
		assert.equal(dry.stale.length, 3)
		assert.equal(dry.removed.length, 0)
		assert.ok(fs.lstatSync(path.join(gone, 'shared')).isSymbolicLink())

		const pruned = pruneStaleLinks(opts)
		assert.deepEqual(pruned.errors, [])
		assert.equal(pruned.removed.length, 3)
		for (const p of [path.join(gone, 'shared'), path.join(renamed, 'shared'), path.join(renamed, 'shared-fleet')]) {
			assert.equal(fs.existsSync(p), false, p)
		}
		// Link targets (shared repo content) survive.
		assert.equal(fs.readFileSync(path.join(repoDir, 'bots', 'beta', 'rules.md'), 'utf8'), '# beta\n')
		assert.ok(fs.existsSync(path.join(repoDir, 'bots', 'alpha', 'rules.md')))
		// Real folder and foreign link untouched; current bots keep their links.
		assert.equal(fs.readFileSync(path.join(realDirBot, 'shared', 'keep.md'), 'utf8'), 'mine\n')
		assert.ok(fs.lstatSync(path.join(foreign, 'shared')).isSymbolicLink())
		assert.ok(fs.existsSync(path.join(dune, 'shared', 'rules.md')))
		assert.ok(fs.existsSync(path.join(alpha, 'shared-fleet')))
		assert.equal(inspectBotLinks(opts).errors.length, 0)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('explicit repair replaces an old deleted role target but keeps foreign dangling links', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'links-repair-demo-'))
	try {
		const orcaRoot = path.join(root, 'profile')
		const repoDir = path.join(root, 'clone')
		const roles = path.join(repoDir, 'bots')
		const old = path.join(roles, 'alpha')
		const next = path.join(roles, 'beta')
		const outside = path.join(root, 'outside')
		for (const dir of [path.join(repoDir, '.git'), old, next, outside]) fs.mkdirSync(dir, { recursive: true })
		const localLink = path.join(writeBot(orcaRoot, 'local', 'Beta'), 'shared')
		const foreignLink = path.join(writeBot(orcaRoot, 'foreign', 'Beta'), 'shared')
		makeLink(old, localLink)
		makeLink(outside, foreignLink)
		fs.rmdirSync(old)
		fs.rmdirSync(outside)
		const options = { orcaRoot, repoDir, hostTag: 'host-demo', roles: ROLES }
		assert.equal(inspectBotLinks(options).mounts.every((entry) => !entry.sharedLinked), true)
		assert.equal(mountBotLinks(options).errors.length, 1)
		assert.equal(fs.realpathSync(localLink), fs.realpathSync(next))
		assert.ok(fs.lstatSync(foreignLink).isSymbolicLink())
		assert.equal(fs.existsSync(foreignLink), false)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('stale cleanup never mutates a bot directory overlapping the clone or a dangling link', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'links-boundary-demo-'))
	try {
		const orcaRoot = path.join(root, 'profile-demo')
		const repoDir = path.join(orcaRoot, 'bots', 'clone-demo')
		const linked = path.join(repoDir, 'shared')
		const dangling = path.join(orcaRoot, 'bots', 'gone', 'shared')
		const target = path.join(repoDir, 'bots', 'lumen')
		for (const dir of [target, path.join(repoDir, '.git'), path.dirname(dangling)]) fs.mkdirSync(dir, { recursive: true })
		const kind = process.platform === 'win32' ? 'junction' : 'dir'
		fs.symlinkSync(target, linked, kind)
		const retired = path.join(repoDir, 'bots', 'retired-demo')
		fs.mkdirSync(retired)
		fs.symlinkSync(retired, dangling, kind)
		fs.rmdirSync(retired)
		const opts = { orcaRoot, repoDir, hostTag: 'host-demo' }
		assert.deepEqual(pruneStaleLinks(opts).removed, [])
		assert.deepEqual(mountBotLinks({ ...opts, pruneStale: true }).pruned, [])
		assert.ok(fs.lstatSync(linked).isSymbolicLink())
		assert.ok(fs.lstatSync(dangling).isSymbolicLink())
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('mount with pruneStale repoints renamed role bots and removes stale links in one pass', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-links-repoint-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const repoDir = path.join(orcaRoot, 'shared-sync')
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		for (const role of ['alpha', 'gamma', 'delta']) fs.mkdirSync(path.join(repoDir, 'bots', role), { recursive: true })
		// Folder used to host a gamma bot and now holds a delta bot.
		const dir = writeBot(orcaRoot, 'bot-4', 'Delta reviewer@host-b')
		makeLink(path.join(repoDir, 'bots', 'gamma'), path.join(dir, 'shared'))
		const gone = writeBot(orcaRoot, 'group-bot-2', null)
		makeLink(path.join(repoDir, 'bots', 'alpha'), path.join(gone, 'shared'))

		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-b', pruneStale: true, roles: ROLES })
		assert.deepEqual(res.errors, [])
		assert.equal(res.mounted[0]?.role, 'delta')
		assert.equal(res.pruned?.length, 1)
		assert.equal(fs.existsSync(path.join(gone, 'shared')), false)
		const inspect = inspectBotLinks({ orcaRoot, repoDir, roles: ROLES })
		assert.equal(inspect.mounts[0]?.sharedLinked, true)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('without configured roles every bot is mounted under its own name', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-links-auto-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const repoDir = path.join(orcaRoot, 'shared-sync')
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		const dir = writeBot(orcaRoot, 'bot', 'Writer - drafts@host-a')
		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-a' })
		assert.deepEqual(res.errors, [])
		assert.deepEqual(
			res.mounted.map((m) => m.role),
			['Writer - drafts']
		)
		assert.ok(fs.existsSync(path.join(repoDir, 'bots', 'Writer - drafts')))
		assert.ok(fs.lstatSync(path.join(dir, 'shared')).isSymbolicLink())
		assert.equal(fs.existsSync(path.join(dir, 'shared-fleet')), false)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('mount refuses to create folders inside a repo that is not cloned yet', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-links-noclone-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const repoDir = path.join(orcaRoot, 'shared-sync')
		writeBot(orcaRoot, 'bot', 'Alpha assistant@host-b')
		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-b', roles: ROLES })
		assert.equal(res.errors.length, 1)
		assert.match(res.errors[0] ?? '', /not cloned yet/)
		assert.equal(fs.existsSync(repoDir), false)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
