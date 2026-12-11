import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Publish a complete file; an exclusive install never replaces an existing name. */
export function writeAtomically(file: string, data: string | Uint8Array, exclusive = false, beforePublish?: () => void): void {
	const temp = `${file}.tmp-${randomUUID()}`
	try {
		fs.writeFileSync(temp, data, { flag: 'wx' })
		beforePublish?.()
		if (exclusive) fs.linkSync(temp, file)
		else fs.renameSync(temp, file)
	} finally {
		fs.rmSync(temp, { force: true })
	}
}

export function statIfPresent(file: string): fs.Stats | null {
	try {
		return fs.lstatSync(file)
	} catch (err) {
		if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null
		throw err
	}
}

export function isDirectDirectory(dir: string): boolean {
	const stat = statIfPresent(dir)
	if (!stat?.isDirectory()) return false
	const parent = fs.realpathSync.native(path.dirname(dir))
	return !path.relative(path.join(parent, path.basename(dir)), fs.realpathSync.native(dir)) && stat.dev === fs.statSync(parent).dev
}

export function sameFile(a: Pick<fs.Stats, 'dev' | 'ino'>, b: Pick<fs.Stats, 'dev' | 'ino'>): boolean {
	return a.dev === b.dev && a.ino === b.ino
}
