import * as fs from 'node:fs'
import * as path from 'node:path'
import { FLEET_FILE } from './fleet.ts'
import { appendFleetRole, assertNoSecret, checkedPath, declarationValue, lstat, planDeclaration, readDeclarationFleet } from './provision.ts'
import type { Declaration } from './protocol.ts'

const RENAME_RETRY_MS = [10, 20, 40, 80, 160, 320, 640]

/**
 * Windows refuses to replace a file another process holds without delete sharing (an indexer,
 * antivirus, or a concurrent git that maps the index) with EPERM/EACCES/EBUSY for a moment. Git
 * for Windows retries such renames; do the same for about a second before failing.
 */
async function renameReplacing(rename: () => void): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			rename()
			return
		} catch (err) {
			const code = (err as { code?: string }).code ?? ''
			if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt >= RENAME_RETRY_MS.length) throw err
			await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS[attempt]))
		}
	}
}

// This action is intentionally separate from regular sync: no auto-staging, rebase,
// autostash, conflict recovery, or publication of preexisting unpublished commits.
export async function syncDeclaration(options: {
	repoDir: string
	declaration: Declaration
	call: (args: string[], network?: boolean, index?: string) => Promise<string>
	localCommit: () => void
}): Promise<{ published: boolean; message: string }> {
	const { repoDir, declaration, call, localCommit } = options
	const gitDir = checkedPath(repoDir, '.git', 'dir')
	if (!lstat(gitDir)) throw new Error('Run Sync Now to clone the shared repository first')
	for (const state of ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
		if (lstat(path.join(gitDir, state))) throw new Error('Finish the current git operation before adding a role')
	}
	const branch = (await call(['symbolic-ref', '--quiet', 'HEAD'])).trim()
	const upstream = (await call(['rev-parse', '--symbolic-full-name', '@{upstream}'])).trim()
	if (!branch.startsWith('refs/heads/') || !upstream.startsWith('refs/remotes/origin/')) throw new Error('Use a checked-out branch tracking origin')
	const remoteRef = `refs/heads/${upstream.slice('refs/remotes/origin/'.length)}`
	const head = (await call(['rev-parse', 'HEAD'])).trim()
	const message = `fleet: declare ${declaration.roleId}`
	const oldFleet = readDeclarationFleet(repoDir)
	const trackedFleet = (await call(['ls-tree', '--name-only', head, '--', FLEET_FILE])).trim() !== ''
	const baseFleet = trackedFleet ? await call(['show', `${head}:${FLEET_FILE}`]) : null
	// `git diff` compares content after end-of-line conversion; `git status` calls a fleet.json that differs from
	// its CRLF checkout only in line endings modified (core.autocrlf=true, the Git for Windows default).
	// Untracked, ignored and deleted files are caught by the content comparison, staged ones below.
	const diff = await call(['--no-optional-locks', 'diff', '--name-only', '--', FLEET_FILE])
	if (diff || oldFleet?.replace(/\r\n/g, '\n') !== baseFleet?.replace(/\r\n/g, '\n')) throw new Error('fleet.json has local changes; commit or reconcile it outside Add Role')
	if (await call(['diff', '--cached', '--name-only'])) throw new Error('The git index has staged changes; leave it clean before adding a role')

	const currentRole = oldFleet ? (JSON.parse(oldFleet) as { roles?: Record<string, unknown> }).roles?.[declaration.roleId] : undefined
	const matches = JSON.stringify(currentRole) === JSON.stringify(declarationValue(declaration))
	try {
		await call(['fetch', '--prune', 'origin'], true)
	} catch (err) {
		if (matches && (await call(['show', '-s', '--format=%s', head]).catch(() => '')).trim() === message) localCommit()
		throw err
	}
	const upstreamSha = (await call(['rev-parse', '--verify', upstream])).trim()
	const assertCommitScope = async (sha: string, expected?: ReadonlyMap<string, string>): Promise<void> => {
		const files = (await call(['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-status', '-z', sha])).split('\0')
		const seen = new Set<string>()
		const allowed = new Set([FLEET_FILE, `bots/${declaration.roleId}/rules.md`, `bots/${declaration.roleId}/log/README.md`, `bots/${declaration.roleId}/skills/README.md`, ...declaration.desiredOn.map((h) => `bots/${declaration.roleId}/memory.${h}.md`)])
		for (let i = 0; i < files.length - 1; i += 2) {
			const [flag, file] = [files[i], files[i + 1]]
			if (!allowed.has(file) || (file === FLEET_FILE ? !['A', 'M'].includes(flag) : flag !== 'A')) throw new Error('Refusing to publish a commit outside declaration scope')
			const mode = await call(['ls-tree', sha, '--', file])
			if (!mode.startsWith('100644 blob ') && !mode.startsWith('100755 blob ')) throw new Error('Refusing to publish a non-regular declaration file')
			const content = await call(['show', `${sha}:${file}`])
			assertNoSecret(content)
			if (expected && content.replace(/\r\n/g, '\n') !== expected.get(file)) throw new Error('Declaration blob changed before commit; refusing to publish')
			seen.add(file)
		}
		const fleet = await call(['show', `${sha}:${FLEET_FILE}`])
		const parentFleet = (await call(['ls-tree', '--name-only', `${sha}^`, '--', FLEET_FILE])).trim()
			? await call(['show', `${sha}^:${FLEET_FILE}`]) : '{}'
		const parent = JSON.parse(parentFleet) as { roles?: Record<string, unknown> }
		if (Object.hasOwn(parent.roles ?? {}, declaration.roleId)) throw new Error('Refusing to republish an existing declaration')
		if (fleet.replace(/\r\n/g, '\n') !== appendFleetRole(parentFleet, declaration) || !seen.has(FLEET_FILE) || (expected && seen.size !== expected.size)) throw new Error('Declaration commit does not match the requested change')
	}
	const publish = async (sha: string) => {
		localCommit()
		await call(['push', 'origin', `${sha}:${remoteRef}`], true)
		return { published: true, message: `Role declaration synced (${sha.slice(0, 12)}). No bot was created.` }
	}
	if (matches && head === upstreamSha) return { published: false, message: 'This exact role declaration is already synced. No bot was created.' }
	if (head !== upstreamSha) {
		const previous = (await call(['rev-parse', `${head}^`]).catch(() => '')).trim()
		const subject = (await call(['show', '-s', '--format=%s', head])).trim()
		if (!matches || previous !== upstreamSha || subject !== message) throw new Error('Local HEAD and origin differ; reconcile or Sync Now before adding a role')
		await assertCommitScope(head)
		return publish(head)
	}

	const planned = planDeclaration(repoDir, oldFleet, declaration)
	const stage = fs.mkdtempSync(path.join(gitDir, 'fleet-declare-'))
	const installTmp = path.join(stage, FLEET_FILE)
	const paths = [...planned.keys()]
	const index = path.join(gitDir, 'index')
	const indexLock = `${index}.lock`
	const tempIndex = path.join(stage, 'index')
	const written = new Map<string, string>()
	let locked = false
	let committed = false
	let rolledBack = true
	try {
		// Reserve Git's actual index lock before making any changes. The temporary index
		// can only publish the exact verified blobs, never a late worktree edit or filter.
		fs.writeFileSync(indexLock, '', { flag: 'wx' })
		locked = true
		if (await call(['diff', '--cached', '--name-only'])) throw new Error('The git index changed during Add Role; retry')
		const tracked = (await call(['ls-files', '-v', '--', ...paths])).split(/\r?\n/).filter(Boolean)
		if (tracked.some((entry) => entry !== `H ${FLEET_FILE}`)) throw new Error('Refusing to initialize a tracked, hidden or sparse skeleton path')
		fs.copyFileSync(index, tempIndex)
		for (const [rel, text] of planned) {
			const copy = path.join(stage, rel)
			fs.mkdirSync(path.dirname(copy), { recursive: true })
			fs.writeFileSync(copy, text, { flag: 'wx' })
			const sha = (await call(['hash-object', '-w', '--no-filters', '--', copy])).trim()
			await call(['update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`], false, tempIndex)
		}
		const tree = (await call(['write-tree'], false, tempIndex)).trim()
		const identity = await call(['var', 'GIT_COMMITTER_IDENT']).then(() => [] as string[], () => ['-c', 'user.name=Bot Context Sync', '-c', 'user.email=bot-context-sync@localhost'])
		const sha = (await call([...identity, '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', head, '-m', message])).trim()
		await assertCommitScope(sha, planned)
		fs.copyFileSync(tempIndex, indexLock)
		if ((await call(['symbolic-ref', '--quiet', 'HEAD'])).trim() !== branch || (await call(['rev-parse', 'HEAD'])).trim() !== head || readDeclarationFleet(repoDir) !== oldFleet) throw new Error('The checkout changed during Add Role; retry')
		for (const [rel, text] of planned) {
			if (rel === FLEET_FILE) continue
			const file = checkedPath(repoDir, rel, 'file')
			fs.mkdirSync(path.dirname(file), { recursive: true })
			fs.writeFileSync(checkedPath(repoDir, rel, 'file'), text, { flag: 'wx' })
			written.set(rel, text)
		}
		if (oldFleet === null) {
			// No-clobber atomic install; rename would replace a concurrently created fleet.json.
			fs.linkSync(installTmp, checkedPath(repoDir, FLEET_FILE, 'file'))
		} else {
			const nextFile = path.join(stage, 'fleet-next.json')
			fs.writeFileSync(nextFile, planned.get(FLEET_FILE)!, { flag: 'wx' })
			await renameReplacing(() => {
				// An editor can change fleet.json while the Windows rename backs off.
				if (readDeclarationFleet(repoDir) !== oldFleet) throw new Error('fleet.json changed during Add Role; retry')
				fs.renameSync(nextFile, checkedPath(repoDir, FLEET_FILE, 'file'))
			})
		}
		written.set(FLEET_FILE, planned.get(FLEET_FILE)!)
		await call(['update-ref', '-m', message, branch, sha, head])
		try {
			await renameReplacing(() => fs.renameSync(indexLock, index))
			locked = false
		} catch (error) {
			// Roll the ref back before releasing the lock; no other index writer can have intervened.
			await call(['update-ref', '-m', 'fleet: roll back unpublished declaration', branch, head, sha])
			throw error
		}
		committed = true
		return await publish(sha)
	} catch (error) {
		if (!committed) {
			const after = await call(['rev-parse', 'HEAD']).then((s) => s.trim(), () => null)
			if (after !== head) {
				// Commit exit can be ambiguous (for example an interruption after updating HEAD).
				localCommit()
				throw new Error('Declaration commit could not be confirmed; inspect local HEAD before retrying')
			}
			for (const [rel, text] of written) {
				try {
					const file = checkedPath(repoDir, rel, 'file')
					if (fs.readFileSync(file, 'utf8') !== text) { rolledBack = false; continue }
					if (rel === FLEET_FILE && oldFleet !== null) {
						const restore = path.join(stage, 'restore.json')
						fs.writeFileSync(restore, oldFleet, { flag: 'wx' })
						fs.renameSync(restore, file)
					} else fs.unlinkSync(file)
				} catch { rolledBack = false }
			}
		}
		if (!rolledBack) throw new Error('Declaration failed; some paths changed concurrently or could not be restored. Inspect fleet.json and the index before retrying.')
		throw error
	} finally {
		if (locked) fs.rmSync(indexLock, { force: true })
		fs.rmSync(stage, { recursive: true, force: true })
	}
}
