import * as fs from 'node:fs'
import * as path from 'node:path'
import type { FailoverState } from './failover.ts'

export const failoverStatePath = (orcaRoot: string): string => path.join(orcaRoot, 'scripts', 'bot-context-sync', 'failover-state.json')

/** Same sanitized worker snapshot used by the panel and the independent read-only MCP process. */
export function writeFailoverState(file: string, state: FailoverState): void {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error('State path is a link')
	const temp = `${file}.${process.pid}.tmp`
	try {
		fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, { flag: 'wx' })
		fs.renameSync(temp, file)
	} finally { if (fs.existsSync(temp)) fs.rmSync(temp) }
}
