import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseDevices, parseRoles } from './config.ts'
import { buildRoster, makeOwnerOf, makeOwnership, readThisDevice, writeHostManifest, type HostManifest } from './hosts.ts'
import {
	buildHostFileText,
	directoryLinkType,
	ensureHostFiles,
	findHostFile,
	inspectBotLinks,
	isGeneratedHostText,
	mountBotLinks,
	parseHostTagFromText,
	pruneStaleLinks,
	readHostIdentity
} from './links.ts'

const { roles: ROLES } = parseRoles(
	JSON.stringify({
		alpha: { label: 'Alpha', keywords: ['Alpha'] },
		beta: { label: 'Beta', keywords: ['Beta'] },
		gamma: { label: 'Gamma', keywords: ['Gamma'] },
		delta: { label: 'Delta', keywords: ['Delta'] }
	})
)

function setup(prefix: string): { root: string; orcaRoot: string; repoDir: string; bot: (folder: string, name: string) => string } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
	const orcaRoot = path.join(root, '.orca')
	const repoDir = path.join(orcaRoot, 'shared-sync')
	fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
	const bot = (folder: string, name: string): string => {
		const dir = path.join(orcaRoot, 'bots', folder)
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id: folder, name }))
		return dir
	}
	return { root, orcaRoot, repoDir, bot }
}

test('new bot host links use junctions on Windows and directory symlinks elsewhere', () => {
	assert.equal(directoryLinkType('win32'), 'junction')
	assert.equal(directoryLinkType('darwin'), 'dir')
	assert.equal(directoryLinkType('linux'), 'dir')
	const { root, orcaRoot, repoDir, bot } = setup('bot-host-link-demo-')
	try {
		const dir = bot('bot-demo', 'Alpha assistant')
		const unknown = bot('bot-custom', 'Beta assistant')
		const outside = path.join(root, 'custom-demo')
		fs.mkdirSync(outside)
		fs.writeFileSync(path.join(outside, 'identity.md'), 'hostTag: custom-demo\n')
		fs.symlinkSync(outside, path.join(unknown, '.host'), directoryLinkType(process.platform))
		const opts = { orcaRoot, repoDir, hostTag: 'host-demo', platform: process.platform, roles: ROLES }
		assert.deepEqual(ensureHostFiles(opts).errors, [])
		const mounted = path.join(dir, '.host')
		assert.ok(fs.lstatSync(mounted).isSymbolicLink())
		assert.ok(fs.statSync(mounted).isDirectory())
		assert.equal(fs.realpathSync(mounted), fs.realpathSync(path.join(orcaRoot, '.host')))
		assert.equal(fs.realpathSync(path.join(unknown, '.host')), fs.realpathSync(outside))
		assert.equal(readHostIdentity(unknown), null)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('migration conflicts leave both the old identity and an unknown backup intact', () => {
	const { root, orcaRoot, repoDir } = setup('bot-host-conflict-demo-')
	try {
		const hidden = path.join(orcaRoot, '.host')
		const old = 'hostTag: host-demo\n'
		fs.writeFileSync(hidden, old)
		fs.writeFileSync(`${hidden}.bot-context-sync-migration`, 'unrecognized')
		const result = ensureHostFiles({ orcaRoot, repoDir, hostTag: 'host-demo' })
		assert.match(result.errors.join('\n'), /Unrecognized/)
		assert.equal(fs.readFileSync(hidden, 'utf8'), old)
		assert.equal(fs.readFileSync(`${hidden}.bot-context-sync-migration`, 'utf8'), 'unrecognized')
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('legacy files survive interrupted migration and unknown bot mounts stay untouched', () => {
	const { root, orcaRoot, repoDir, bot } = setup('bot-host-recovery-')
	try {
		const managed = bot('bot-demo', 'Alpha assistant@host-demo')
		const unknown = bot('bot-custom', 'Beta assistant@host-demo')
		const host = path.join(orcaRoot, '.host')
		const old = buildHostFileText('host-demo', 'Example machine').replace(/\n/g, '\r\n')
		const opts = { orcaRoot, repoDir, hostTag: 'host-demo', platform: process.platform }
		fs.writeFileSync(host, old)
		if (process.platform !== 'win32') fs.symlinkSync(host, path.join(managed, '.host'), 'file')
		fs.mkdirSync(path.join(unknown, '.host'))
		fs.writeFileSync(path.join(unknown, '.host', 'note.md'), 'keep this')
		fs.linkSync(host, `${host}.bot-context-sync-migration`)
		fs.unlinkSync(host)
		fs.mkdirSync(host)
		assert.equal(readHostIdentity(orcaRoot)?.text, old)
		assert.deepEqual(ensureHostFiles(opts).errors, [])
		assert.equal(fs.readFileSync(path.join(host, 'identity.md'), 'utf8'), old)
		assert.equal(readHostIdentity(managed)?.text, old)
		assert.equal(fs.readFileSync(path.join(unknown, '.host', 'note.md'), 'utf8'), 'keep this')
		assert.equal(fs.existsSync(path.join(unknown, '.host', 'identity.md')), false)
		assert.deepEqual(ensureHostFiles(opts).written, [])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('mount writes .host and removes only plugin-created legacy HOST.md files', () => {
	const { root, orcaRoot, repoDir, bot } = setup('bot-host-file-')
	try {
		const alpha = bot('bot-11', 'Alpha assistant@host-b')
		const delta = bot('bot-1', 'Delta builder@host-b')
		const gamma = bot('bot-2', 'Gamma writer@host-b')

		const oldText = buildHostFileText('host-b', 'Example device')
		for (const dir of [orcaRoot, alpha, delta]) fs.writeFileSync(path.join(dir, '.host'), oldText)
		// Simulate the old plugin output: HOST.md with exactly the generated text (CRLF allowed),
		// written for a different host tag than the current one.
		fs.writeFileSync(path.join(orcaRoot, 'HOST.md'), oldText, 'utf8')
		fs.writeFileSync(path.join(alpha, 'HOST.md'), oldText.replace(/\n/g, '\r\n'), 'utf8')
		fs.writeFileSync(path.join(delta, 'HOST.md'), oldText, 'utf8')
		// User-edited HOST.md must survive.
		fs.writeFileSync(path.join(gamma, 'HOST.md'), `${oldText}- my own note\n`, 'utf8')

		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-b', platform: 'win32', roles: ROLES })
		assert.deepEqual(res.errors, [])
		for (const dir of [orcaRoot, alpha, delta, gamma]) {
			assert.match(fs.readFileSync(path.join(dir, '.host', 'identity.md'), 'utf8'), /`host-b`/, dir)
		}
		assert.equal(fs.existsSync(path.join(orcaRoot, 'HOST.md')), false)
		assert.equal(fs.existsSync(path.join(alpha, 'HOST.md')), false)
		assert.equal(fs.existsSync(path.join(delta, 'HOST.md')), false)
		assert.match(fs.readFileSync(path.join(gamma, 'HOST.md'), 'utf8'), /my own note/)
		assert.deepEqual(
			(res.legacyHostFilesRemoved ?? []).map((p) => path.relative(orcaRoot, p).replace(/\\/g, '/')).sort(),
			['HOST.md', 'bots/bot-1/HOST.md', 'bots/bot-11/HOST.md']
		)
		assert.ok(res.mounted.every((m) => m.hostMdLinked))
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('a stale generated bot identity keeps its bytes but cannot select a different host', async () => {
	const { root, orcaRoot, repoDir, bot } = setup('host-authority-demo-')
	try {
		const dir = bot('bot-demo', 'Alpha assistant')
		const old = buildHostFileText('host-previous', 'Example previous device')
		const legacy = path.join(dir, 'HOST.md')
		fs.writeFileSync(path.join(dir, '.host'), old)
		fs.writeFileSync(legacy, buildHostFileText('host-demo'))
		const opts = { orcaRoot, repoDir, hostTag: 'host-demo' }
		assert.deepEqual(ensureHostFiles(opts).errors, [])
		assert.deepEqual(ensureHostFiles(opts).written, [])
		assert.equal(fs.readFileSync(path.join(dir, '.host', 'identity.md'), 'utf8'), old)
		assert.ok(fs.existsSync(legacy))
		assert.equal(findHostFile(dir), path.join(orcaRoot, '.host', 'identity.md'))
		assert.equal(parseHostTagFromText(readHostIdentity(dir, true)?.text ?? ''), 'host-demo')
		assert.equal((await callGetHostIdentity(dir, root)).hostTag, 'host-demo')
		const state = inspectBotLinks(opts)
		assert.equal(state.mounts[0]?.hostFileOk, false)
		assert.match(state.errors.join('\n'), /host-previous.*host-demo/)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('a tagless note does not displace or delete the only usable legacy identity', async () => {
	const { root, orcaRoot, repoDir, bot } = setup('host-note-demo-')
	try {
		const dir = bot('bot-demo', 'Alpha assistant')
		const note = path.join(dir, '.host')
		const legacy = path.join(dir, 'HOST.md')
		fs.writeFileSync(note, 'example note')
		fs.writeFileSync(legacy, buildHostFileText('host-demo', 'Legacy example'))
		const opts = { orcaRoot, repoDir, hostTag: 'host-demo' }
		ensureHostFiles(opts)
		assert.equal(fs.readFileSync(note, 'utf8'), 'example note')
		assert.ok(fs.existsSync(legacy))
		assert.equal(readHostIdentity(dir, true)?.path, legacy)
		assert.equal(inspectBotLinks(opts).mounts[0]?.hostFileOk, false)
		assert.equal((await callGetHostIdentity(dir, root)).hostTag, 'host-demo')
		fs.unlinkSync(legacy)
		assert.equal((await callGetHostIdentity(dir, root)).hostTag, 'host-demo')
		if (process.platform !== 'win32') {
			const rootLegacy = path.join(orcaRoot, 'HOST.md')
			fs.writeFileSync(rootLegacy, buildHostFileText('host-demo'))
			fs.symlinkSync(rootLegacy, legacy, 'file')
			ensureHostFiles(opts)
			assert.ok(fs.existsSync(legacy), 'root cleanup must not strand a retained bot legacy link')
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('read .host first and fall back to legacy HOST.md', () => {
	const { root, orcaRoot, repoDir, bot } = setup('bot-host-read-')
	try {
		const dir = bot('bot', 'Alpha assistant@host-b')
		assert.equal(findHostFile(dir), null)
		assert.equal(inspectBotLinks({ orcaRoot, repoDir, roles: ROLES }).mounts[0]?.hostMdLinked, false)

		fs.writeFileSync(path.join(dir, 'HOST.md'), 'legacy\n', 'utf8')
		assert.equal(readHostIdentity(dir)?.text, 'legacy\n')
		assert.equal(inspectBotLinks({ orcaRoot, repoDir, roles: ROLES }).mounts[0]?.hostMdLinked, true)

		fs.writeFileSync(path.join(dir, '.host'), 'hidden\n', 'utf8')
		assert.equal(path.basename(findHostFile(dir) ?? ''), '.host')
		assert.equal(readHostIdentity(dir)?.text, 'hidden\n')
		fs.unlinkSync(path.join(dir, '.host'))
		fs.mkdirSync(path.join(dir, '.host'))
		const modern = path.join(dir, '.host', 'identity.md')
		fs.writeFileSync(modern, 'not a valid identity\n')
		assert.equal(readHostIdentity(dir)?.text, 'legacy\n')
		fs.writeFileSync(modern, 'hostTag: host-demo\n')
		assert.equal(findHostFile(dir), modern)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('posix: .host is a symlink to ~/.orca/.host and plugin HOST.md symlinks are removed', () => {
	if (process.platform === 'win32') {
		return // The legacy POSIX setup in this fixture used file symlinks.
	}
	const { root, orcaRoot, repoDir, bot } = setup('bot-host-posix-')
	try {
		const dir = bot('bot', 'Alpha assistant@HOST-A')
		fs.writeFileSync(path.join(orcaRoot, 'HOST.md'), 'old\n', 'utf8')
		fs.symlinkSync(path.join(orcaRoot, 'HOST.md'), path.join(dir, 'HOST.md'), 'file')
		const other = path.join(root, 'mine.md')
		fs.writeFileSync(other, 'mine\n', 'utf8')
		const dir2 = bot('bot-2', 'Delta builder')
		fs.symlinkSync(other, path.join(dir2, 'HOST.md'), 'file')

		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-a', platform: 'linux', roles: ROLES })
		assert.deepEqual(res.errors, [])
		assert.ok(fs.lstatSync(path.join(dir, '.host')).isSymbolicLink())
		assert.equal(fs.existsSync(path.join(dir, 'HOST.md')), false)
		// Root HOST.md had user-changed content ("old"), so it stays; foreign symlink stays too.
		assert.equal(fs.readFileSync(path.join(orcaRoot, 'HOST.md'), 'utf8'), 'old\n')
		assert.ok(fs.lstatSync(path.join(dir2, 'HOST.md')).isSymbolicLink())
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

function callGetHostIdentity(cwd: string, home: string): Promise<{ hostTag: string; hostFile: string | null; hostIdentity: string | null }> {
	const server = path.resolve('src', 'mcp-server.mjs')
	return new Promise((resolve, reject) => {
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home }
		delete env.BOT_SYNC_HOST
		delete env.ORCA_SYNC_HOST
		const child = execFile(process.execPath, [server], { cwd, env, timeout: 15_000 }, (err, stdout) => {
			if (err && !stdout) {
				reject(err)
				return
			}
			const line = stdout.split(/\r?\n/).find((l) => l.includes('"id":1'))
			if (!line) {
				reject(new Error(`no response: ${stdout}`))
				return
			}
			const msg = JSON.parse(line) as { result: { content: { text: string }[] } }
			resolve(JSON.parse(msg.result.content[0]?.text ?? '{}'))
		}) as unknown as { stdin: { end(data: string): void } }
		child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_host_identity', arguments: {} } })}\n`)
	})
}

test('legacy identity readers only follow recognized old file links', async () => {
	if (process.platform === 'win32') return // The old file symlinks were POSIX-only.
	const { root, orcaRoot, bot } = setup('host-legacy-link-demo-')
	try {
		const dir = bot('bot', 'Alpha')
		const legacy = path.join(dir, 'HOST.md')
		const unrelated = path.join(root, 'example-note.md')
		const known = path.join(orcaRoot, 'HOST.md')
		const note = 'Legacy example text.\n'
		fs.writeFileSync(unrelated, note)
		fs.symlinkSync(unrelated, legacy, 'file')
		const missing = await callGetHostIdentity(dir, root)
		assert.equal(missing.hostIdentity, null)
		assert.equal(readHostIdentity(dir), null)

		fs.unlinkSync(legacy)
		fs.writeFileSync(known, note)
		fs.symlinkSync(known, legacy, 'file')
		const recognized = await callGetHostIdentity(dir, root)
		assert.equal(recognized.hostIdentity, note)
		assert.equal(recognized.hostTag, missing.hostTag)
		assert.equal(readHostIdentity(dir)?.text, note)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('MCP get_host_identity reads .host before HOST.md', async () => {
	const { root, orcaRoot, bot } = setup('bot-host-mcp-')
	try {
		const dir = bot('bot', 'Alpha assistant@host-c')
		const withoutIdentity = await callGetHostIdentity(dir, root)
		const taglessText = 'Hand-written host-demo note, not a device tag.\n'
		fs.writeFileSync(path.join(dir, 'HOST.md'), taglessText)
		const tagless = await callGetHostIdentity(dir, root)
		assert.equal(tagless.hostTag, withoutIdentity.hostTag)
		assert.equal(tagless.hostIdentity, taglessText)
		assert.equal(path.basename(tagless.hostFile ?? ''), 'HOST.md')

		fs.writeFileSync(path.join(orcaRoot, '.host'), buildHostFileText('host-a'))
		assert.equal((await callGetHostIdentity(dir, root)).hostTag, 'host-a')
		fs.unlinkSync(path.join(orcaRoot, '.host'))
		fs.writeFileSync(path.join(dir, 'HOST.md'), '- 主机标识：`host-d`（legacy）\n', 'utf8')
		const legacy = await callGetHostIdentity(dir, root)
		assert.equal(legacy.hostTag, 'host-d')
		assert.equal(path.basename(legacy.hostFile ?? ''), 'HOST.md')

		fs.writeFileSync(path.join(dir, '.host'), '- 主机标识：`host-c`（old label）\n', 'utf8')
		const hidden = await callGetHostIdentity(dir, root)
		assert.equal(hidden.hostTag, 'host-c')
		assert.equal(path.basename(hidden.hostFile ?? ''), '.host')
		assert.match(hidden.hostIdentity ?? '', /host-c/)

		// Falls back to ~/.orca/.host when the cwd has none.
		fs.writeFileSync(path.join(orcaRoot, '.host'), '- 主机标识：`host-a`（x）\n', 'utf8')
		const fromRoot = await callGetHostIdentity(root, root)
		assert.equal(fromRoot.hostTag, 'host-a')
		assert.equal(path.resolve(fromRoot.hostFile ?? ''), path.join(orcaRoot, '.host'))

		// On the same device, the bot's valid text still takes precedence.
		fs.writeFileSync(path.join(orcaRoot, '.host'), buildHostFileText('host-b'), 'utf8')
		fs.writeFileSync(path.join(dir, '.host'), buildHostFileText('host-b', 'GPU desktop'), 'utf8')
		const current = await callGetHostIdentity(dir, root)
		assert.equal(current.hostTag, 'host-b')
		assert.match(current.hostIdentity ?? '', /^当前设备：host-b（GPU desktop）/)
		fs.unlinkSync(path.join(dir, '.host'))
		fs.mkdirSync(path.join(dir, '.host'))
		fs.writeFileSync(path.join(orcaRoot, '.host'), buildHostFileText('host-demo'))
		fs.writeFileSync(path.join(dir, '.host', 'identity.md'), buildHostFileText('host-demo'))
		const modern = await callGetHostIdentity(dir, root)
		assert.equal(modern.hostTag, 'host-demo')
		assert.equal(path.basename(modern.hostFile ?? ''), 'identity.md')
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

/** A HOST.md in the shape older versions and setup scripts wrote: BOM, extra bullets, other wording. */
const OLD_HOST_MD =
	'\uFEFF# 本机身份（不入 Git）\n- 主机标识：`host-b`（Desktop）\n- 本机独占写入：`shared/memory.host-b.md`、`shared/log/YYYY-MM-DD-host-b.md`\n- 本机特有能力：GPU, always on\n- 主备次序参考：`host-b → host-a`\n'

test('.host text names the current device first and parses back', () => {
	const text = buildHostFileText('host-b', 'GPU desktop')
	assert.equal(text.split('\n')[0], '当前设备：host-b（GPU desktop）')
	assert.equal(text.split('\n')[1], 'hostTag: host-b')
	assert.match(text, /- 本机说明：GPU desktop\n/)
	const bare = buildHostFileText('host-b')
	assert.equal(bare.split('\n')[0], '当前设备：host-b')
	assert.equal(bare.includes('本机说明'), false)
	assert.equal(parseHostTagFromText(text), 'host-b')
	assert.equal(parseHostTagFromText(OLD_HOST_MD), 'host-b')
	for (const t of [text, bare, OLD_HOST_MD, OLD_HOST_MD.replace(/\n/g, '\r\n')]) {
		assert.equal(isGeneratedHostText(t), true, t)
	}
	assert.equal(isGeneratedHostText(`${OLD_HOST_MD}- my own note\n`), false)
	assert.equal(isGeneratedHostText('legacy\n'), false)
})

test('auto-migration: .host everywhere, generated HOST.md removed, edited one kept; a second run writes nothing', () => {
	const { root, orcaRoot, repoDir, bot } = setup('bot-host-migrate-')
	try {
		fs.writeFileSync(path.join(orcaRoot, 'HOST.md'), OLD_HOST_MD, 'utf8')
		const dirs = [
			bot('bot-1', 'Beta research@host-b'),
			bot('bot-11', 'Alpha assistant@HOST-B'),
			bot('bot-5', 'Omega statistician'), // no role, but carries a HOST.md: migrated too
			bot('bot-6', 'Delta builder@host-b')
		]
		for (const dir of dirs) fs.writeFileSync(path.join(dir, 'HOST.md'), OLD_HOST_MD, 'utf8')
		fs.writeFileSync(path.join(dirs[3], '.host'), OLD_HOST_MD, 'utf8') // old-text .host survives byte-for-byte
		const edited = bot('bot-7', 'Gamma writer@host-b')
		fs.writeFileSync(path.join(edited, 'HOST.md'), `${OLD_HOST_MD}- my own note\n`, 'utf8')
		const plain = bot('b', 'Sigma critic') // no role, no identity file: left alone

		const opts = { orcaRoot, repoDir, hostTag: 'host-b', hostDescription: 'Desktop', platform: 'win32' as const, roles: ROLES }
		const first = ensureHostFiles(opts)
		assert.deepEqual(first.errors, [])
		const expected = buildHostFileText('host-b', 'Desktop')
		for (const dir of [orcaRoot, ...dirs, edited]) {
			assert.equal(fs.readFileSync(path.join(dir, '.host', 'identity.md'), 'utf8'), dir === dirs[3] ? OLD_HOST_MD : expected, dir)
		}
		for (const dir of [orcaRoot, ...dirs]) {
			assert.equal(fs.existsSync(path.join(dir, 'HOST.md')), false, dir)
		}
		assert.match(fs.readFileSync(path.join(edited, 'HOST.md'), 'utf8'), /my own note/)
		assert.deepEqual(first.legacyKept, [path.join(edited, 'HOST.md')])
		assert.equal(first.legacyRemoved.length, 5)
		assert.equal(fs.existsSync(path.join(plain, '.host')), false)
		assert.deepEqual(readThisDevice(orcaRoot, 'other'), { hostTag: 'host-b', label: 'Desktop', source: '.host' })

		const inspected = inspectBotLinks({ orcaRoot, repoDir, hostTag: 'host-b', roles: ROLES })
		const gamma = inspected.mounts.find((m) => m.folder === 'bot-7')
		assert.equal(gamma?.hostFileOk, true)
		assert.equal(gamma?.legacyHostFile, true)

		// Idempotent: nothing differs, nothing is written.
		const mtimes = [orcaRoot, ...dirs, edited].map((d) => fs.statSync(path.join(d, '.host')).mtimeMs)
		const second = ensureHostFiles(opts)
		assert.deepEqual(second.written, [])
		assert.deepEqual(second.legacyRemoved, [])
		assert.deepEqual(second.legacyKept, [path.join(edited, 'HOST.md')])
		assert.deepEqual(
			[orcaRoot, ...dirs, edited].map((d) => fs.statSync(path.join(d, '.host')).mtimeMs),
			mtimes
		)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('a bot that runs on a paired computer is never mounted here or reported missing', () => {
	const { root, orcaRoot, repoDir, bot } = setup('bot-paired-')
	try {
		fs.mkdirSync(path.join(repoDir, 'bots', 'beta'), { recursive: true })
		const mine = bot('bot-4', 'Beta research@host-a')
		const remote = bot('remote', 'Beta research@host-c')
		const outsider = bot('outsider', 'Outsider - local only')
		const linkType = process.platform === 'win32' ? 'junction' : 'dir'
		// An older version mounted the host-c bot here: a shared link into the repo.
		fs.symlinkSync(path.join(repoDir, 'bots', 'beta'), path.join(remote, 'shared'), linkType)

		const cManifest: HostManifest = {
			version: 1,
			hostTag: 'host-c',
			updatedAt: '2026-11-29T08:00:00.000Z',
			bots: [
				{ botName: 'Beta research@host-c', role: 'beta', folder: 'bot-2', sharedLinked: true, hostFile: true, legacyHostFile: false, healthy: true }
			]
		}
		const fleet = { hostTag: 'host-a', devices: parseDevices('host-a, host-b, host-c') }
		// Before host-c reports (suffix stands in) and after (its manifest lists the bot).
		for (const manifests of [{}, { 'host-c': cManifest }]) {
			// No configured roles here: every bot is its own role, so the outsider would match without excludeBots.
			const ownership = { ownerOf: makeOwnerOf(fleet, manifests), isExcluded: (n: string) => n.includes('Outsider') }
			const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-a', platform: process.platform, ...ownership })
			assert.deepEqual(res.errors, [])
			assert.deepEqual(
				res.mounted.map((m) => m.folder),
				['bot-4']
			)
			assert.equal(fs.lstatSync(path.join(mine, 'shared')).isSymbolicLink(), true)
			// The host-c bot's link is gone, and nothing was created in its folder.
			assert.equal(fs.existsSync(path.join(remote, 'shared')), false)
			assert.equal(fs.existsSync(path.join(remote, '.host')), false)
			assert.equal(fs.existsSync(path.join(outsider, 'shared')), false)

			const inspected = inspectBotLinks({ orcaRoot, repoDir, hostTag: 'host-a', ...ownership })
			assert.deepEqual(
				inspected.mounts.map((m) => m.folder),
				['bot-4']
			)
			assert.deepEqual(inspected.errors, [])
			assert.deepEqual(
				inspected.paired.map((p) => [p.folder, p.device]),
				[['remote', 'host-c']]
			)
		}

		// The background migration removes such a link on its own, too, and never touches the target.
		fs.symlinkSync(path.join(repoDir, 'bots', 'beta'), path.join(remote, 'shared'), linkType)
		const migrated = ensureHostFiles({ orcaRoot, repoDir, hostTag: 'host-a', platform: process.platform, ownerOf: makeOwnerOf(fleet, {}) })
		assert.deepEqual(migrated.linksRemoved, [path.join(remote, 'shared')])
		assert.equal(fs.existsSync(path.join(remote, '.host')), false)
		assert.equal(fs.existsSync(path.join(repoDir, 'bots', 'beta')), true)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('two computers with a bot of the same name each keep their own bot and its shared link', () => {
	const { root, orcaRoot, repoDir } = setup('bot-same-name-')
	try {
		const linkType = process.platform === 'win32' ? 'junction' : 'dir'
		const dir = path.join(orcaRoot, 'bots', 'assistant')
		fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id: 'D-1', name: 'Assistant' }))
		fs.mkdirSync(path.join(repoDir, 'bots', 'Assistant'), { recursive: true })
		fs.symlinkSync(path.join(repoDir, 'bots', 'Assistant'), path.join(dir, 'shared'), linkType)
		const laptopBot = { botName: 'Assistant', role: 'Assistant', folder: 'x', sharedLinked: true, hostFile: true, legacyHostFile: false, healthy: true }
		const manifest = (bots: HostManifest['bots']): HostManifest => ({ version: 1, hostTag: 'laptop', updatedAt: '2026-11-29T08:00:00.000Z', bots })
		const fleet = { hostTag: 'desktop' }

		// The laptop lists its own "Assistant" by id: the desktop's "Assistant" (another id) stays here.
		const withIds = { laptop: manifest([{ ...laptopBot, id: 'L-1' }]) }
		const ownershipOf = makeOwnership(fleet, withIds)
		assert.deepEqual(ownershipOf({ id: 'D-1', botName: 'Assistant', role: 'Assistant' }), { device: 'desktop', by: 'local' })
		assert.deepEqual(ownershipOf({ id: 'L-1', botName: 'Assistant', role: 'Assistant' }), { device: 'laptop', by: 'id' })
		const res = ensureHostFiles({ orcaRoot, repoDir, hostTag: 'desktop', platform: process.platform, ownershipOf })
		assert.deepEqual(res.linksRemoved, [])
		assert.ok(fs.existsSync(path.join(dir, '.host')))
		const inspected = inspectBotLinks({ orcaRoot, repoDir, hostTag: 'desktop', ownershipOf })
		assert.deepEqual(
			inspected.mounts.map((m) => [m.folder, m.sharedLinked]),
			[['assistant', true]]
		)
		const roster = buildRoster({ hostTag: 'desktop', mounts: inspected.mounts, paired: inspected.paired, manifests: withIds })
		assert.deepEqual(
			roster[0]?.rows.map((r) => `${r.device} · ${r.botName} · ${r.words.join(' · ')}`),
			['desktop · Assistant · 本机 · 共享已挂载 · .host 正常', 'laptop · Assistant · 共享已挂载 · .host 正常']
		)

		// A manifest from an early version has no ids: the name alone places the bot on the laptop for now,
		// but its link is never removed, automatically or on request.
		const legacy = { laptop: manifest([laptopBot]) }
		const byName = makeOwnership(fleet, legacy)
		assert.deepEqual(byName({ id: 'D-1', botName: 'Assistant', role: 'Assistant' }), { device: 'laptop', by: 'name' })
		assert.deepEqual(ensureHostFiles({ orcaRoot, repoDir, hostTag: 'desktop', platform: process.platform, ownershipOf: byName }).linksRemoved, [])
		assert.deepEqual(mountBotLinks({ orcaRoot, repoDir, hostTag: 'desktop', platform: process.platform, ownershipOf: byName }).pruned, [])
		assert.deepEqual(
			mountBotLinks({ orcaRoot, repoDir, hostTag: 'desktop', platform: process.platform, ownershipOf: byName, pruneStale: true }).pruned,
			[]
		)
		assert.deepEqual(pruneStaleLinks({ orcaRoot, repoDir, hostTag: 'desktop', ownershipOf: byName }).removed, [])
		assert.ok(fs.lstatSync(path.join(dir, 'shared')).isSymbolicLink())
		assert.match(inspectBotLinks({ orcaRoot, repoDir, hostTag: 'desktop', ownershipOf: byName }).errors.join('\n'), /left in place/)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('a role folder or hosts folder that is a symlink in the shared repository is never linked or written through', () => {
	const { root, orcaRoot, repoDir, bot } = setup('bot-symlink-role-')
	try {
		const linkType = process.platform === 'win32' ? 'junction' : 'dir'
		const outside = path.join(root, 'outside')
		fs.mkdirSync(outside)
		fs.mkdirSync(path.join(repoDir, 'bots'), { recursive: true })
		fs.symlinkSync(outside, path.join(repoDir, 'bots', 'Evil'), linkType)
		const dir = bot('evil', 'Evil')
		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-a', platform: process.platform })
		assert.match(res.errors.join('\n'), /is a symlink in the shared repository/)
		assert.equal(fs.existsSync(path.join(dir, 'shared')), false)

		fs.symlinkSync(outside, path.join(repoDir, 'hosts'), linkType)
		assert.throws(() => writeHostManifest({ repoDir, hostTag: 'host-a', bots: [] }), /symlink/)
		assert.deepEqual(fs.readdirSync(outside), [])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
