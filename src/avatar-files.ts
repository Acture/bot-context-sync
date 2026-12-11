import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { isDirectDirectory, sameFile, statIfPresent, writeAtomically } from './local-file.ts'
import { AVATAR_ALGORITHM, composeAvatar } from './avatar-composite.ts'
import { decodePng, encodePng, MAX_PNG_BYTES, type RgbaImage } from './avatar-png.ts'
import { windowsPathProblem } from './paths.ts'
import type { AvatarState } from './protocol.ts'

export const AVATAR_FILE = 'avatar.png'
export const AVATAR_STATE_FILE = '.bot-context-sync-avatar.json'

type HostLogo = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'ready'; digest: string; image: RgbaImage }
const digest = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

function readSmallFile(file: string, max: number): Uint8Array | null {
	const stat = statIfPresent(file)
	if (!stat) return null
	if (!stat.isFile() || stat.size > max) throw new Error('Not a bounded regular file')
	const fd = fs.openSync(file, 'r')
	try {
		const opened = fs.fstatSync(fd)
		if (!opened.isFile() || !sameFile(stat, opened) || opened.size > max) throw new Error('File replaced while opening')
		const result = new Uint8Array(opened.size + 1)
		let count = 0
		while (count < result.length) {
			const size = fs.readSync(fd, result, count, result.length - count, null)
			if (!size) break
			count += size
		}
		if (count !== opened.size) throw new Error('File changed while reading')
		return result.subarray(0, count)
	} finally {
		fs.closeSync(fd)
	}
}

function sharedAssetPath(repo: string, relative: string): string | null {
	if (!relative.endsWith('.png') || windowsPathProblem(relative) || relative !== relative.trim()) throw new Error('Invalid shared PNG path')
	const rootStat = statIfPresent(repo)
	if (!rootStat) return null
	if (!rootStat.isDirectory()) throw new Error('Not a real shared repository directory')
	const root = fs.realpathSync.native(repo)
	let current = root
	const parts = relative.split('/')
	for (const [i, part] of parts.entries()) {
		current = path.join(current, part)
		const stat = statIfPresent(current)
		if (!stat) return null
		if (!(i === parts.length - 1 ? stat.isFile() : stat.isDirectory()) || stat.dev !== rootStat.dev || path.relative(current, fs.realpathSync.native(current))) {
			throw new Error('Not a regular file in the shared clone')
		}
	}
	return current
}

export function validateSharedAvatarAsset(repoDir: string, relative: string): void {
	const file = sharedAssetPath(repoDir, relative)
	const bytes = file && readSmallFile(file, MAX_PNG_BYTES)
	if (bytes) decodePng(bytes)
}

export function syncHostLogo(hostDir: string, repoDir: string, source: unknown, write: boolean): HostLogo {
	try {
		if (!statIfPresent(hostDir)) return { kind: 'missing' }
		if (!isDirectDirectory(hostDir)) return { kind: 'invalid' }
		const local = path.join(hostDir, 'logo.png')
		let bytes = readSmallFile(local, MAX_PNG_BYTES)
		if (bytes) return { kind: 'ready', digest: digest(bytes), image: decodePng(bytes) }
		if (source === undefined) return { kind: 'missing' }
		if (typeof source !== 'string') return { kind: 'invalid' }
		const file = sharedAssetPath(repoDir, source)
		if (!file || !(bytes = readSmallFile(file, MAX_PNG_BYTES))) return { kind: 'missing' }
		const image = decodePng(bytes)
		if (write) writeAtomically(local, bytes, true)
		return { kind: 'ready', digest: digest(bytes), image }
	} catch {
		return { kind: 'invalid' }
	}
}

type AvatarFileStamp = Pick<fs.Stats, 'dev' | 'ino' | 'ctimeMs' | 'mtimeMs'>
type PendingAvatar = AvatarFileStamp & { digest: string }
type Ledger = { input: string; output: string; pending?: PendingAvatar }
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const isTimestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
const unchangedFile = (a: AvatarFileStamp, b: AvatarFileStamp): boolean =>
	sameFile(a, b) && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs

function readLedger(file: string): Ledger | null {
	const bytes = readSmallFile(file, 1024)
	if (!bytes) return null
	const raw: unknown = JSON.parse(new TextDecoder().decode(bytes))
	if (!raw || typeof raw !== 'object' || !('input' in raw) || !isDigest(raw.input) || !('output' in raw) || !isDigest(raw.output)) {
		throw new Error('Invalid avatar ownership record')
	}
	const pending = 'pending' in raw ? raw.pending : null
	const recovery = pending && typeof pending === 'object' && 'digest' in pending && isDigest(pending.digest) &&
		'dev' in pending && typeof pending.dev === 'number' && 'ino' in pending && typeof pending.ino === 'number' && pending.ino > 0 &&
		'ctimeMs' in pending && isTimestamp(pending.ctimeMs) && 'mtimeMs' in pending && isTimestamp(pending.mtimeMs)
		? { digest: pending.digest, dev: pending.dev, ino: pending.ino, ctimeMs: pending.ctimeMs, mtimeMs: pending.mtimeMs } : undefined
	return { input: raw.input, output: raw.output, pending: recovery }
}

export function syncBotAvatar(bot: { botDir: string; repoDir: string; role: string; sharedLinked: boolean }, logo: HostLogo, write: boolean): AvatarState {
	const output = path.join(bot.botDir, AVATAR_FILE)
	const state = (status: AvatarState['status']): AvatarState => ({ status, path: output })
	if (!bot.sharedLinked) return state('skipped')
	try {
		if (!isDirectDirectory(bot.botDir)) return state('skipped')
		const rel = path.relative(fs.realpathSync.native(bot.repoDir), fs.realpathSync.native(bot.botDir))
		if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))) return state('skipped')
		const ledgerFile = path.join(bot.botDir, AVATAR_STATE_FILE)
		const existing = statIfPresent(output)
		let ledger: Ledger | null
		let previous: string | undefined
		try {
			ledger = readLedger(ledgerFile)
			if (existing) {
				if (!ledger) return state('existing')
				const current = readSmallFile(output, MAX_PNG_BYTES)
				if (!current) return state('existing')
				previous = digest(current)
				const pending = ledger.pending
				if (previous !== ledger.output && !(pending?.digest === previous && unchangedFile(existing, pending))) return state('existing')
			}
		} catch {
			return state(existing ? 'existing' : 'invalid')
		}
		if (logo.kind === 'invalid') return state('invalid')
		const file = sharedAssetPath(bot.repoDir, `bots/${bot.role}/${AVATAR_FILE}`)
		const bytes = file && readSmallFile(file, MAX_PNG_BYTES)
		if (!bytes) return state('not-generated')
		const input = digest(`${AVATAR_ALGORITHM}:${digest(bytes)}:${logo.kind === 'ready' ? logo.digest : 'no-logo'}`)
		if (ledger?.input === input && previous === ledger.output) {
			if (write && ledger.pending) writeAtomically(ledgerFile, JSON.stringify({ input, output: ledger.output }))
			return state('generated')
		}
		const base = decodePng(bytes)
		if (!write) return state('not-generated')
		const png = encodePng(composeAvatar(base, logo.kind === 'ready' ? logo.image : undefined))
		const next: Ledger = { input, output: digest(png) }
		const replacing = previous !== next.output
		// Recovery requires the old bytes and unchanged file metadata.
		const pending = replacing && existing && previous && existing.ino > 0 &&
			isTimestamp(existing.ctimeMs) && isTimestamp(existing.mtimeMs)
			? { digest: previous, dev: existing.dev, ino: existing.ino, ctimeMs: existing.ctimeMs, mtimeMs: existing.mtimeMs } : undefined
		writeAtomically(ledgerFile, JSON.stringify({ ...next, pending }), !ledger)
		if (replacing) writeAtomically(output, png, !existing, () => {
			if (!existing) return
			const stat = statIfPresent(output)
			const current = stat && readSmallFile(output, MAX_PNG_BYTES)
			if (!stat || !unchangedFile(stat, existing) || !current || digest(current) !== previous) throw new Error('Avatar changed during generation')
		})
		if (pending) writeAtomically(ledgerFile, JSON.stringify(next))
		return state('generated')
	} catch {
		return state('invalid')
	}
}
