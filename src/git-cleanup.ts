import * as fs from 'node:fs'
import * as path from 'node:path'

export type CleanupDeps = { remove?: (target: string, recursive: boolean) => void; delay?: (ms: number) => Promise<void> }
/** Three short attempts; cleanup never changes the already acknowledged remote outcome. */
export async function removeWithRetry(target: string, recursive: boolean, deps: CleanupDeps = {}): Promise<boolean> {
	for (let attempt = 0; attempt < 3; attempt++) {
		try { (deps.remove ?? ((p, tree) => fs.rmSync(p, { recursive: tree, force: true })))(target, recursive); return true }
		catch (error) {
			if (!['EPERM', 'EBUSY'].includes(String((error as { code?: string }).code)) || attempt === 2) return false
			await (deps.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(25 * (attempt + 1))
		}
	}
	return false
}

const inUse = new Set<string>()
const orphaned = new Set<string>()
const markerSuffix = '.bot-context-sync-owner.json'
type Owner = { plugin: 'bot-context-sync'; stage: string; pid: number; state: 'active' | 'orphan' }
const marker = (stage: string): string => `${stage}${markerSuffix}`
const writeOwner = (stage: string, state: Owner['state']): void => {
	const data = JSON.stringify({ plugin: 'bot-context-sync', stage: path.basename(stage), pid: process.pid, state })
	if (state === 'active') fs.writeFileSync(marker(stage), data, { flag: 'wx' })
	else {
		const temp = `${marker(stage)}.tmp`
		fs.writeFileSync(temp, data, { flag: 'wx' })
		fs.renameSync(temp, marker(stage))
	}
}

export function createHeartbeatStage(gitDir: string): string {
	const root = fs.realpathSync(gitDir)
	const stage = fs.mkdtempSync(path.join(root, 'heartbeat-'))
	inUse.add(stage)
	try { writeOwner(stage, 'active') } catch (error) { inUse.delete(stage); fs.rmSync(stage, { recursive: true, force: true }); throw error }
	return stage
}

async function removeStage(stage: string, deps: CleanupDeps): Promise<boolean> {
	if (fs.existsSync(stage) && (fs.lstatSync(stage).isSymbolicLink() || !fs.lstatSync(stage).isDirectory())) return false
	if (!await removeWithRetry(stage, true, deps)) return false
	if (!await removeWithRetry(`${marker(stage)}.tmp`, false, deps)) return false
	return removeWithRetry(marker(stage), false, deps)
}

export async function finishHeartbeatStage(stage: string, deps: CleanupDeps = {}): Promise<string[]> {
	let cleaned = false
	try {
		writeOwner(stage, 'orphan')
		cleaned = await removeStage(stage, deps)
		return cleaned ? [] : ['Heartbeat temporary Git cleanup incomplete; remote outcome unchanged (cleanupWarning)']
	} catch { return ['Heartbeat temporary Git cleanup incomplete (cleanupWarning)'] }
	finally { inUse.delete(stage); if (cleaned) orphaned.delete(stage); else orphaned.add(stage) }
}

/** Only our sidecar-registered direct children are eligible; live owners and symlinks are retained. */
export async function reclaimHeartbeatStages(gitDir: string, deps: CleanupDeps = {}): Promise<string[]> {
	const warnings: string[] = []
	try {
		const root = fs.realpathSync(gitDir)
		for (const name of fs.readdirSync(root)) {
			if (!/^heartbeat-[a-zA-Z0-9]+\.bot-context-sync-owner\.json$/.test(name)) continue
			const file = path.join(root, name)
			if (fs.lstatSync(file).isSymbolicLink() || !fs.lstatSync(file).isFile()) continue
			const owner = JSON.parse(fs.readFileSync(file, 'utf8')) as Owner
			const basename = name.slice(0, -markerSuffix.length)
			if (owner.plugin !== 'bot-context-sync' || owner.stage !== basename || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !['active', 'orphan'].includes(owner.state)) continue
			const stage = path.join(root, basename)
			if (path.dirname(stage) !== root || inUse.has(stage)) continue
			if (owner.state === 'active' && !orphaned.has(stage)) {
				try { process.kill(owner.pid, 0); continue } catch (error) { if ((error as { code?: string }).code !== 'ESRCH') continue }
			}
			if (!await removeStage(stage, deps)) warnings.push('Orphan heartbeat Git cleanup incomplete (cleanupWarning)')
			else orphaned.delete(stage)
		}
	} catch { warnings.push('Heartbeat orphan registry could not be checked (cleanupWarning)') }
	return warnings
}
