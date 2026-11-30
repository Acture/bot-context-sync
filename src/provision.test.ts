import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { assert, test } from 'orca/testing'
import { syncDeclaration } from './declaration-git.ts'
import { parseFleet } from './fleet.ts'
import { appendFleetRole, parseDeclaration, planDeclaration } from './provision.ts'

const alpha = { roleId: 'analyst', label: 'Analyst', keywords: ['Analyst'], purpose: 'Review reports.' }

test('legacy declarations still parse, and provisioning fields are typed and host-bound', () => {
	assert.equal(parseFleet('{"roles":{"old":["Old"]}}').error, null)
	assert.ok(parseFleet('{"roles":{"old":{"desiredOn":["not/a/host"]}}}').error)
	assert.ok(parseFleet('{"devices":["mac"],"roles":{"old":{"desiredOn":["mac"],"defaultAgentByHost":{"mac":3}}}}').error)
	assert.equal(parseFleet('{"devices":["mac"],"roles":{"old":{"desiredOn":["mac"],"purpose":"Review reports."}}}').fleet?.roles[0].purpose, 'Review reports.')
	assert.deepEqual(parseDeclaration(alpha, [{ tag: 'mac', pullOnly: false }, { tag: 'office', pullOnly: true }]).desiredOn, ['mac'])
	for (const roleId of ['nul', 'a.', '..', '../a', 'COM4', 'a:b', 'a\\b']) {
		assert.throws(() => parseDeclaration({ ...alpha, roleId }, []))
	}
	assert.throws(() => parseDeclaration({ ...alpha, purpose: 'One\nTwo' }, []))
	assert.throws(() => parseDeclaration({ ...alpha, desiredOn: ['stranger'] }, []))
})

const declaration = { ...alpha, desiredOn: ['mac', 'ejlo'], watches: 'Weekly reports' }
const exec = promisify(execFile)

test('fleet insertion keeps existing property order and nested bytes without mistaking prose for JSON keys', () => {
	const old = '{"9":9,"1":1,"extra":{"roles":{"do-not-touch": ["} [ \\\"roles\\\""]}},"r\\u006fles":{"legacy":["Legacy"]},"hosts":{"ejlo":{}}}\n'
	const next = appendFleetRole(old, declaration)
	assert.ok(next.startsWith(old.slice(0, old.indexOf('},"hosts"')) + ',\n'))
	assert.deepEqual(JSON.parse(next).extra, JSON.parse(old).extra)
	assert.deepEqual(Object.keys(JSON.parse(next).roles), ['legacy', 'analyst'])
	assert.deepEqual(Object.keys(JSON.parse(appendFleetRole('{}', declaration)).roles), ['analyst'])
})

async function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-provision-'))
	try {
		const source = path.join(root, 'source')
		const bare = path.join(root, 'origin.git')
		const checkout = path.join(root, 'clone')
		fs.mkdirSync(source)
		const g = async (cwd: string, args: string[], index?: string) => (await exec('git', ['-C', cwd, ...args], {
			env: { ...process.env, ...(index ? { GIT_INDEX_FILE: index } : {}), GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
		})).stdout
		const base = '{\n  "devices": ["mac", "ejlo"],\n  "extra": {"important":true},\n  "roles": {"legacy":["Legacy"]},\n  "hosts": {}\n}\n'
		fs.writeFileSync(path.join(source, 'fleet.json'), base)
		fs.writeFileSync(path.join(source, 'unrelated.md'), '# original\n')
		await g(source, ['init', '-b', 'main'])
		await g(source, ['add', 'fleet.json', 'unrelated.md'])
		await g(source, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'base'])
		await g(root, ['clone', '--bare', source, bare])
		await g(root, ['clone', bare, checkout])
		const git = (args: string[], _network?: boolean, index?: string) => g(checkout, args, index)
		return { root, bare, checkout, base, git, g }
	} catch (error) {
		fs.rmSync(root, { recursive: true, force: true })
		throw error
	}
}

test('Add Role commits only its declaration and missing skeleton; ambiguous delivery retries the exact SHA', async () => {
	const { root, bare, checkout, git, g } = await fixture()
	try {
		const dir = path.join(checkout, 'bots', 'analyst')
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(path.join(dir, 'rules.md'), 'my existing rules\n')
		fs.writeFileSync(path.join(dir, 'memory.ejlo.md'), 'another device already made this\n')
		fs.writeFileSync(path.join(checkout, 'unrelated.md'), '# dirty\n')
		let local = 0
		const opts = { repoDir: checkout, declaration, localCommit: () => { local += 1 } }
		const original = (await git(['rev-parse', 'HEAD'])).trim()
		let pushed = ''
		const call = async (args: string[], network?: boolean, index?: string): Promise<string> => {
			if (args[0] === 'push') {
				assert.equal(args[1], 'origin')
				if (!pushed) { pushed = args[2]; throw new Error('connection lost (stub)') }
				assert.equal(args[2], pushed)
				return g(root, ['--git-dir', bare, 'fetch', '--no-tags', checkout, pushed])
			}
			return git(args, network, index)
		}
		await assert.rejects(syncDeclaration({ ...opts, call }), /connection lost/)
		assert.ok(local > 0)
		assert.notEqual((await git(['rev-parse', 'HEAD'])).trim(), original)
		assert.deepEqual((await git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])).trim().split('\n'), [
			'bots/analyst/log/README.md', 'bots/analyst/memory.mac.md', 'bots/analyst/skills/README.md', 'fleet.json'
		])
		assert.equal(await git(['diff', '--cached', '--name-only']), '')
		assert.equal(fs.readFileSync(path.join(dir, 'rules.md'), 'utf8'), 'my existing rules\n')
		assert.equal(fs.readFileSync(path.join(dir, 'memory.ejlo.md'), 'utf8'), 'another device already made this\n')
		assert.equal(fs.readFileSync(path.join(checkout, 'unrelated.md'), 'utf8'), '# dirty\n')
		const fleet = JSON.parse(fs.readFileSync(path.join(checkout, 'fleet.json'), 'utf8'))
		assert.deepEqual(Object.keys(fleet), ['devices', 'extra', 'roles', 'hosts'])
		assert.deepEqual(Object.keys(fleet.roles), ['legacy', 'analyst'])
		assert.equal((await syncDeclaration({ ...opts, call })).published, true)
		assert.equal((await syncDeclaration({ ...opts, call })).published, false)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Add Role refuses existing dirty fleet, staged changes, locks and a concurrent fleet edit', async () => {
	const { root, checkout, base, git } = await fixture()
	try {
		const fleetFile = path.join(checkout, 'fleet.json')
		const opts = { repoDir: checkout, declaration, call: git, localCommit: () => assert.fail('unexpected commit') }
		fs.writeFileSync(fleetFile, `${base} `)
		await assert.rejects(syncDeclaration(opts), /fleet.json has local changes/)
		fs.writeFileSync(fleetFile, base)
		fs.writeFileSync(path.join(checkout, 'unrelated.md'), '# staged\n')
		await git(['add', 'unrelated.md'])
		await assert.rejects(syncDeclaration(opts), /index has staged changes/)
		assert.equal((await git(['diff', '--cached', '--name-only'])).trim(), 'unrelated.md')
		await git(['reset', '--', 'unrelated.md'])
		const lock = path.join(checkout, '.git', 'index.lock')
		fs.writeFileSync(lock, 'someone else has the lock')
		await assert.rejects(syncDeclaration(opts), /Finish the current git operation/)
		assert.equal(fs.readFileSync(lock, 'utf8'), 'someone else has the lock')
		fs.unlinkSync(lock)
		await assert.rejects(syncDeclaration({ ...opts, call: async (args, network, index) => {
			if (args.includes('commit-tree')) fs.writeFileSync(fleetFile, `${base} `)
			return git(args, network, index)
		} }), /checkout changed during Add Role/)
		assert.equal(fs.readFileSync(fleetFile, 'utf8'), `${base} `)
		assert.equal(fs.existsSync(path.join(checkout, 'bots')), false)
		assert.equal(fs.existsSync(lock), false)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Add Role accepts a fleet.json that differs from its CRLF checkout only in line endings', async () => {
	const { root, checkout, base, git } = await fixture()
	try {
		const fleetFile = path.join(checkout, 'fleet.json')
		await git(['config', 'core.autocrlf', 'true'])
		fs.rmSync(fleetFile)
		await git(['checkout', '--', 'fleet.json'])
		assert.ok(fs.readFileSync(fleetFile, 'utf8').includes('\r\n'))
		// Same content with LF endings (an editor or formatter): `git status` says modified, `git diff` does not.
		fs.writeFileSync(fleetFile, base)
		assert.match(await git(['--no-optional-locks', 'status', '--porcelain=v1', '--', 'fleet.json']), /^ M fleet\.json$/m)
		assert.equal(await git(['--no-optional-locks', 'diff', '--name-only', '--', 'fleet.json']), '')
		let local = 0
		const res = await syncDeclaration({ repoDir: checkout, declaration, call: git, localCommit: () => { local += 1 } })
		assert.equal(res.published, true)
		assert.equal(local, 1)
		assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(fleetFile, 'utf8')).roles), ['legacy', 'analyst'])
		const head = await git(['rev-parse', 'HEAD'])
		const changed = (await git(['show', 'HEAD:fleet.json'])).replace('"important":true', '"important":false').replace(/\n/g, '\r\n')
		assert.equal(JSON.parse(changed).extra.important, false)
		fs.writeFileSync(fleetFile, changed)
		await assert.rejects(syncDeclaration({ repoDir: checkout, declaration: { ...declaration, roleId: 'other' }, call: git, localCommit: () => assert.fail('unexpected commit') }), /fleet.json has local changes/)
		assert.equal(await git(['rev-parse', 'HEAD']), head)
		assert.equal(fs.readFileSync(fleetFile, 'utf8'), changed)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('planning rejects secret-bearing fleet content, case collisions and symlink or junction paths', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-provision-paths-'))
	try {
		const checkout = path.join(root, 'repo')
		const outside = path.join(root, 'outside')
		fs.mkdirSync(checkout)
		fs.mkdirSync(outside)
		assert.throws(() => planDeclaration(checkout, '{"unknown":"orca://pair?fixture"}', declaration), /possible Orca pairing link/)
		assert.throws(() => planDeclaration(checkout, '{"roles":{"Analyst":["Legacy"]}}', declaration), /already exists/)
		const bots = path.join(checkout, 'bots')
		fs.symlinkSync(outside, bots, process.platform === 'win32' ? 'junction' : 'dir')
		assert.throws(() => planDeclaration(checkout, null, declaration), /Refusing unmanaged path/)
		assert.deepEqual(fs.readdirSync(outside), [])
		fs.unlinkSync(bots)
		fs.mkdirSync(path.join(bots, 'Analyst'), { recursive: true })
		assert.throws(() => planDeclaration(checkout, null, declaration), /Case-insensitive path collision/)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})
