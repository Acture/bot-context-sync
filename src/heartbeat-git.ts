import * as fs from 'node:fs'
import * as path from 'node:path'
import { excludedHost, heartbeatStatus, validPeerTag } from './failover.ts'
import { createHeartbeatStage, finishHeartbeatStage, reclaimHeartbeatStages, type CleanupDeps } from './git-cleanup.ts'

export type HeartbeatRequest = {
	hostTag: string
	hosts: string[]
	publish: boolean
	pullOnly: boolean
	ttlSeconds: number
	now: () => number
	active: () => boolean
	cleanup?: CleanupDeps
	onCleanupWarning?: (warning: string) => void
}
export type HeartbeatGit = (args: string[], index?: string) => Promise<string>

/** Isolated index based on a freshly fetched immutable remote tree; never touches local HEAD or Markdown. */
export async function heartbeatTransaction(repoDir: string, request: HeartbeatRequest, call: HeartbeatGit): Promise<Record<string, unknown>> {
	if (!validPeerTag(request.hostTag) || request.hosts.some((h) => !validPeerTag(h))) throw new Error('Invalid heartbeat host')
	if (excludedHost(request)) throw new Error('Failover Git forbidden on this host')
	const check = (): void => { if (!request.active()) throw new Error('Heartbeat operation cancelled') }
	check()
	const upstream = (await call(['rev-parse', '--symbolic-full-name', '@{upstream}'])).trim()
	if (!upstream.startsWith('refs/remotes/origin/')) throw new Error('Heartbeat requires a branch tracking origin')
	const remoteRef = `refs/heads/${upstream.slice('refs/remotes/origin/'.length)}`
	const fetch = async (): Promise<{ tip: string; values: Record<string, unknown> }> => {
		check()
		await call(['fetch', '--no-tags', 'origin', `${remoteRef}:${upstream}`])
		check()
		const tip = (await call(['rev-parse', '--verify', `${upstream}^{commit}`])).trim()
		if (!/^[a-f0-9]{40,64}$/.test(tip)) throw new Error('Invalid fetched commit')
		const dir = (await call(['ls-tree', tip, '--', '.heartbeat'])).trim()
		if (dir && !dir.startsWith('040000 tree ')) throw new Error('Heartbeat directory is not a tree')
		const values: Record<string, unknown> = Object.create(null)
		for (const host of request.hosts) {
			const file = `.heartbeat/${host}.json`
			const entry = (await call(['ls-tree', tip, '--', file])).trim()
			if (!entry) { values[host] = null; continue }
			if (!entry.startsWith('100644 blob ')) throw new Error('Heartbeat is not a regular file')
			try { values[host] = JSON.parse(await call(['show', `${tip}:${file}`])) } catch { throw new Error('Unable to read heartbeat') }
		}
		return { tip, values }
	}
	let remote = await fetch()
	const gitDir = (await call(['rev-parse', '--absolute-git-dir'])).trim()
	const warn = (warnings: string[]): void => { for (const warning of warnings) request.onCleanupWarning?.(warning) }
	warn(await reclaimHeartbeatStages(gitDir, request.cleanup))
	check()
	if (!request.publish) return remote.values
	const stage = createHeartbeatStage(gitDir)
	const index = path.join(stage, 'index')
	try {
		for (let attempt = 0; attempt < 2; attempt++) {
			check()
			if (request.hosts.some((host) => !['missing', 'expired'].includes(heartbeatStatus(remote.values[host], host, request.now(), request.ttlSeconds)))) throw new Error('Higher-priority public heartbeat prevents publication')
			await call(['read-tree', remote.tip], index)
			check()
			const blobFile = path.join(stage, 'heartbeat.json')
			fs.writeFileSync(blobFile, `${JSON.stringify({ hostTag: request.hostTag, timestamp: new Date(request.now()).toISOString() })}\n`, 'utf8')
			const blob = (await call(['hash-object', '-w', '--no-filters', '--', blobFile])).trim()
			await call(['update-index', '--add', '--cacheinfo', `100644,${blob},.heartbeat/${request.hostTag}.json`], index)
			const tree = (await call(['write-tree'], index)).trim()
			check()
			const commit = (await call(['-c', 'user.name=Bot Context Sync', '-c', 'user.email=bot-context-sync@localhost', '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', remote.tip, '-m', `heartbeat: ${request.hostTag}`])).trim()
			check()
			try {
				await call(['push', 'origin', `${commit}:${remoteRef}`])
				return remote.values
			} catch {
				if (attempt === 1) throw new Error('Heartbeat push failed after two attempts')
				remote = await fetch()
			}
		}
		throw new Error('Heartbeat publication failed')
	} finally { warn(await finishHeartbeatStage(stage, request.cleanup)) }
}
