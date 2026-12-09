import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The plugin's own MCP server script, next to this module in the installed plugin folder. */
export function bundledMcpServerPath(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-server.mjs')
}

/** The script a bot runs to propose a deployed role bot (see deploy.ts), next to this module. */
export function bundledProposeScriptPath(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), 'propose-bot.mjs')
}

/**
 * Folder of the stable copies bots run. The installed plugin folder is named by content hash and
 * changes with every version, so bots cannot point at it directly.
 */
export function stableScriptDir(orcaRoot: string): string {
	return path.join(orcaRoot, 'scripts', 'bot-context-sync')
}

/** Stable copy that bots are given with `orca bot tools add "node <path>"`. */
export function stableMcpServerPath(orcaRoot: string): string {
	return path.join(stableScriptDir(orcaRoot), 'mcp-server.mjs')
}

/** Stable copy of propose-bot.mjs; pending proposals sit in `offers/` beside it. */
export function stableProposeScriptPath(orcaRoot: string): string {
	return path.join(stableScriptDir(orcaRoot), 'propose-bot.mjs')
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}
	return true
}

export type McpCopyResult = { status: 'written' | 'unchanged'; target: string } | { status: 'error'; target: string; error: string }

/**
 * Copy `source` to `target` only when the bytes differ. The new file is written next to the target
 * and renamed over it, so a bot starting the server never reads a half-written script.
 */
export function syncMcpServerCopy(source: string, target: string): McpCopyResult {
	try {
		const wanted = fs.readFileSync(source)
		let current: Uint8Array | null = null
		try {
			current = fs.readFileSync(target)
		} catch {
			// missing: write it
		}
		if (current !== null && sameBytes(current, wanted)) {
			return { status: 'unchanged', target }
		}
		fs.mkdirSync(path.dirname(target), { recursive: true })
		const tmp = `${target}.tmp-${process.pid}`
		fs.writeFileSync(tmp, wanted)
		try {
			fs.renameSync(tmp, target)
		} catch (err) {
			fs.rmSync(tmp, { force: true })
			throw err
		}
		return { status: 'written', target }
	} catch (err) {
		return { status: 'error', target, error: err instanceof Error ? err.message : String(err) }
	}
}
