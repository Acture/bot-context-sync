import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { assert, test } from 'orca/testing'
import { composeAvatar } from './avatar-composite.ts'
import { decodePng, encodePng } from './avatar-png.ts'
import { AVATAR_STATE_FILE, syncBotAvatar, syncHostLogo } from './avatar-files.ts'
import { pushScopeDecision } from './git-sync.ts'
import { parseFleet } from './fleet.ts'
import { inspectBotLinks, mountBotLinks } from './links.ts'

const image = (width: number, height: number, pixel: number[]) => {
	const rgba = new Uint8Array(width * height * 4)
	for (let i = 0; i < rgba.length; i += 4) rgba.set(pixel, i)
	return { width, height, rgba }
}
const base = encodePng(image(8, 8, [210, 220, 230, 255]))
const logo = encodePng(image(8, 8, [240, 0, 0, 128]))

test('avatar fits 512 pixels, with a bottom-right badge and an alpha-shaped shadow', () => {
	const render = composeAvatar(decodePng(base), decodePng(logo))
	const pixel = (x: number, y: number) => [...render.rgba.slice(4 * (y * 512 + x), 4 * (y * 512 + x) + 4)]
	assert.deepEqual([render.width, render.height], [512, 512])
	assert.deepEqual(pixel(10, 10), [210, 220, 230, 255])
	assert.deepEqual(pixel(378, 380), [201, 84, 88, 255])
	assert.ok(pixel(378, 465)[1] < 220 && pixel(378, 465)[1] > 170)
	const badge = image(2, 1, [255, 255, 255, 0])
	badge.rgba.set([220, 0, 0, 255], 4)
	const edge = composeAvatar(image(1, 1, [255, 255, 255, 0]), badge).rgba
	assert.ok(edge[(380 * 512 + 378) * 4 + 1] < 16)
	assert.ok(edge[(380 * 512 + 378) * 4 + 3] > 0)
})

function pngFixture(type: number, depth: number, row: number[], extra: [string, number[]][] = []): Uint8Array {
	const chunk = (name: string, data: Uint8Array): number[] => {
		const body = [...name].map((c) => c.charCodeAt(0)).concat([...data])
		let crc = -1
		for (const byte of body) {
			crc ^= byte
			for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
		}
		crc ^= -1
		return [0, 0, 0, data.length, ...body, crc >>> 24, crc >>> 16 & 255, crc >>> 8 & 255, crc & 255]
	}
	return Uint8Array.of(
		137, 80, 78, 71, 13, 10, 26, 10,
		...chunk('IHDR', Uint8Array.of(0, 0, 0, 2, 0, 0, 0, 1, depth, type, 0, 0, 0)),
		...extra.flatMap(([name, bytes]) => chunk(name, Uint8Array.from(bytes))),
		...chunk('IDAT', deflateSync(Uint8Array.from(row))),
		...chunk('IEND', new Uint8Array())
	)
}

test('PNG supports filtered RGB and packed palette transparency, but bounds inflated data', () => {
	const rgb = pngFixture(2, 8, [1, 11, 22, 33, 1, 2, 3])
	assert.deepEqual([...decodePng(rgb).rgba], [11, 22, 33, 255, 12, 24, 36, 255])
	const indexed = pngFixture(3, 2, [0, 0b00010000], [['PLTE', [22, 44, 66, 11, 33, 55]], ['tRNS', [0, 255]]])
	assert.deepEqual([...decodePng(indexed).rgba], [22, 44, 66, 0, 11, 33, 55, 255])
	assert.throws(() => decodePng(pngFixture(2, 8, new Array(300).fill(0))))
	assert.throws(() => decodePng(pngFixture(2, 16, [0])), /Unsupported PNG/)
})

test('PNG corruption and truncation are rejected', () => {
	const corrupted = base.slice()
	corrupted[15] ^= 1
	assert.throws(() => decodePng(corrupted), /CRC/)
	assert.throws(() => decodePng(base.slice(0, -1)))
})

test('asset scope has two exact shapes and does not include local paths', () => {
	const decision = (file: string) => pushScopeDecision(file, 'host-demo', ['avatar.png', '.host'])
	assert.equal(decision('bots/role-demo/avatar.png'), 'push')
	assert.equal(decision('hosts/logos/host-demo.png'), 'push')
	for (const file of ['avatar.png', '.host', '.host/identity.md', 'bots/r/.host/logo.png', 'hosts/logos/nested/logo.png', 'bots/r/thing.png']) {
		assert.equal(decision(file), 'out-of-scope', file)
	}
})

test('mounts consume the registry after role links, and a role change refreshes only the local avatar', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-role-demo-'))
	try {
		const repoDir = path.join(root, 'clone')
		const orcaRoot = path.join(root, 'profile-demo')
		const bot = path.join(orcaRoot, 'bots', 'bot-demo')
		for (const dir of [bot, path.join(repoDir, '.git'), path.join(repoDir, 'hosts', 'logos'), path.join(repoDir, 'bots', 'lumen'), path.join(repoDir, 'bots', 'orbit')]) fs.mkdirSync(dir, { recursive: true })
		fs.writeFileSync(path.join(bot, 'bot.json'), JSON.stringify({ name: 'lumen' }))
		fs.writeFileSync(path.join(repoDir, 'hosts', 'logos', 'host-demo.png'), logo)
		fs.writeFileSync(path.join(repoDir, 'bots', 'lumen', 'avatar.png'), base)
		fs.writeFileSync(path.join(repoDir, 'bots', 'orbit', 'avatar.png'), logo)
		const { fleet } = parseFleet(JSON.stringify({ hosts: { 'host-demo': { logo: 'hosts/logos/host-demo.png' } } }))
		const opts = { orcaRoot, repoDir, hostTag: 'host-demo', logoPath: fleet?.hosts['host-demo'].logo, platform: process.platform }
		const before = inspectBotLinks({ ...opts, avatars: { logoPath: opts.logoPath, write: false } })
		assert.equal(before.mounts[0].avatar?.status, 'skipped')
		const first = mountBotLinks(opts)
		assert.deepEqual(first.errors, [])
		assert.equal(first.mounted[0].avatar?.status, 'generated')
		const output = path.join(bot, 'avatar.png')
		const firstBytes = fs.readFileSync(output)
		assert.equal(decodePng(firstBytes).width, 512)
		fs.writeFileSync(path.join(bot, 'bot.json'), JSON.stringify({ name: 'orbit' }))
		assert.equal(inspectBotLinks({ ...opts, avatars: { logoPath: opts.logoPath, write: false } }).mounts[0].avatar?.status, 'skipped')
		assert.equal(mountBotLinks(opts).mounted[0].avatar?.status, 'generated')
		const updated = fs.readFileSync(output)
		assert.ok(firstBytes.length !== updated.length || !firstBytes.every((byte, i) => byte === updated[i]))
		assert.deepEqual([...fs.readFileSync(path.join(repoDir, 'bots', 'orbit', 'avatar.png'))], [...logo])
		fs.unlinkSync(path.join(orcaRoot, '.host', 'logo.png'))
		assert.equal(mountBotLinks({ ...opts, logoPath: undefined }).mounted[0].avatar?.status, 'generated')
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('avatar write recovery does not reclaim a manually restored older PNG', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-recovery-demo-'))
	try {
		const repoDir = path.join(root, 'clone')
		const botDir = path.join(root, 'bot')
		const roleDir = path.join(repoDir, 'bots', 'demo')
		fs.mkdirSync(roleDir, { recursive: true })
		fs.mkdirSync(botDir)
		const art = path.join(roleDir, 'avatar.png')
		const output = path.join(botDir, 'avatar.png')
		const ledger = path.join(botDir, AVATAR_STATE_FILE)
		const sync = () => syncBotAvatar({ botDir, repoDir, role: 'demo', sharedLinked: true }, { kind: 'missing' }, true)
		fs.writeFileSync(art, base)
		assert.equal(sync().status, 'generated')
		const previous = fs.readFileSync(output)
		const old = fs.statSync(output)
		fs.writeFileSync(art, logo)
		assert.equal(sync().status, 'generated')
		const next = fs.readFileSync(ledger, 'utf8')
		assert.notDeepEqual(fs.readFileSync(output), previous)
		fs.writeFileSync(output, previous)
		assert.equal(sync().status, 'existing')
		assert.deepEqual(fs.readFileSync(output), previous)

		const pendingWrite = (stat: fs.Stats) => fs.writeFileSync(ledger, JSON.stringify({
			...JSON.parse(next),
			pending: { digest: createHash('sha256').update(previous).digest('hex'), dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs }
		}))
		pendingWrite(old)
		assert.equal(sync().status, 'existing')
		assert.deepEqual(fs.readFileSync(output), previous)

		// The actual output that preceded an interrupted replacement remains recoverable.
		fs.unlinkSync(output)
		fs.writeFileSync(art, base)
		assert.equal(sync().status, 'generated')
		const beforeEdit = fs.statSync(output)
		pendingWrite(beforeEdit)
		fs.writeFileSync(art, logo)
		await new Promise((resolve) => setTimeout(resolve, 32))
		fs.writeFileSync(output, logo)
		fs.writeFileSync(output, previous)
		fs.utimesSync(output, beforeEdit.mtimeMs / 1000, beforeEdit.mtimeMs / 1000)
		assert.equal(fs.statSync(output).ino, beforeEdit.ino)
		assert.equal(sync().status, 'existing')
		assert.deepEqual(fs.readFileSync(output), previous)

		fs.unlinkSync(output)
		fs.writeFileSync(art, base)
		assert.equal(sync().status, 'generated')
		pendingWrite(fs.statSync(output))
		fs.writeFileSync(art, logo)
		assert.equal(sync().status, 'generated')
		assert.equal(fs.readFileSync(ledger, 'utf8').includes('"pending"'), false)
		assert.notDeepEqual(fs.readFileSync(output), previous)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('asset inputs cannot escape the clone; local logo and manually replaced avatar are preserved', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-demo-'))
	try {
		const repo = path.join(root, 'clone')
		const host = path.join(root, '.host')
		const bot = path.join(root, 'bot-demo')
		const role = path.join(repo, 'bots', 'role-demo')
		for (const dir of [host, bot, role, path.join(repo, 'hosts', 'logos')]) fs.mkdirSync(dir, { recursive: true })
		const roleAvatar = path.join(role, 'avatar.png')
		const localLogo = path.join(host, 'logo.png')
		const output = path.join(bot, 'avatar.png')
		const source = path.join(repo, 'hosts', 'logos', 'host-demo.png')
		fs.writeFileSync(roleAvatar, base)
		fs.writeFileSync(source, logo)
		for (const bad of ['../local.png', '/tmp/local.png', 'C:/demo.png', 'hosts//demo.png', 'hosts\\demo.png', 'hosts/./demo.png']) {
			assert.equal(syncHostLogo(host, repo, bad, true).kind, 'invalid', bad)
		}
		const outside = path.join(root, 'outside')
		fs.mkdirSync(outside)
		fs.writeFileSync(path.join(outside, 'demo.png'), logo)
		fs.symlinkSync(outside, path.join(repo, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
		assert.equal(syncHostLogo(host, repo, 'escape/demo.png', true).kind, 'invalid')
		const opts = { botDir: bot, repoDir: repo, role: 'role-demo', sharedLinked: true }
		const selected = syncHostLogo(host, repo, 'hosts/logos/host-demo.png', true)
		assert.equal(selected.kind, 'ready')
		const before = fs.statSync(roleAvatar).mtimeMs
		assert.equal(syncBotAvatar(opts, selected, true).status, 'generated')
		const outputTime = fs.statSync(output).mtimeMs
		assert.equal(syncBotAvatar(opts, selected, true).status, 'generated')
		assert.equal(fs.statSync(output).mtimeMs, outputTime)
		assert.equal(fs.statSync(roleAvatar).mtimeMs, before)
		const rendered = fs.readFileSync(output)
		fs.writeFileSync(roleAvatar, 'corrupted')
		assert.equal(syncBotAvatar(opts, selected, true).status, 'invalid')
		assert.deepEqual(fs.readFileSync(output), rendered)
		fs.writeFileSync(source, base)
		assert.equal(syncHostLogo(host, repo, 'hosts/logos/host-demo.png', true).kind, 'ready')
		assert.deepEqual([...fs.readFileSync(localLogo)], [...logo])
		fs.writeFileSync(roleAvatar, base)
		fs.unlinkSync(output)
		assert.equal(syncBotAvatar(opts, selected, false).status, 'not-generated')
		assert.equal(syncBotAvatar(opts, selected, true).status, 'generated')
		fs.writeFileSync(output, 'user avatar')
		assert.equal(syncBotAvatar(opts, selected, true).status, 'existing')
		assert.equal(fs.readFileSync(output, 'utf8'), 'user avatar')
		assert.equal(syncBotAvatar({ ...opts, sharedLinked: false }, selected, true).status, 'skipped')
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
