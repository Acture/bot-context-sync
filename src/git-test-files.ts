import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** Git creates read-only objects; Electron's Windows rm does not always clear that bit. */
export function removeGitFixture(root: string): void {
	const absolute = path.resolve(root)
	if (path.dirname(absolute) !== path.resolve(os.tmpdir()) || !/^(bot-|bcs-)/.test(path.basename(absolute))) throw new Error('Refusing to remove a non-fixture path')
	if (!fs.existsSync(absolute)) return
	const writable = (file: string): void => {
		const stat = fs.lstatSync(file)
		if (stat.isSymbolicLink()) return
		if (stat.isDirectory()) {
			for (const name of fs.readdirSync(file)) writable(path.join(file, name))
		} else if (process.platform === 'win32') fs.chmodSync(file, 0o600)
	}
	writable(absolute)
	fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
