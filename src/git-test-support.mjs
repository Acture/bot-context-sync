// Test-only transport: no git push process and no network protocols. The temporary
// bare fixture fetches the proposed commit, preserving fast-forward rejection semantics.
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import * as path from 'node:path'
import * as os from 'node:os'

const original = childProcess.execFile
const run = (file, args, options) => new Promise((resolve, reject) => {
	original(file, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve(stdout.trim())).stdin?.end()
})
const temporary = (p) => {
	const relative = path.relative(os.tmpdir(), path.resolve(p))
	if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Git fixture transport requires temporary paths')
}

function execFile(file, args, options, callback) {
	if (!/(?:^|[/\\])git(?:\.exe)?$/i.test(file)) return original(file, args, options, callback)
	const safe = { ...options, env: { ...process.env, ...options?.env, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' } }
	let index = 0
	let cwd = options?.cwd || process.cwd()
	while (index < args.length && args[index].startsWith('-')) {
		if (['-C', '-c', '--git-dir', '--work-tree'].includes(args[index])) {
			if (args[index] === '-C') cwd = args[index + 1]
			index += 2
		} else index++
	}
	if (args[index] !== 'push') return original(file, args, safe, callback)
	void (async () => {
		temporary(cwd)
		const rest = args.slice(index + 1).filter((s) => !s.startsWith('-'))
		const remote = rest[0] || 'origin'
		const target = await run(file, ['-C', cwd, 'remote', 'get-url', remote], safe)
		temporary(target)
		const spec = rest[1] || 'HEAD'
		const [source, named] = spec.split(':')
		const branch = named || source
		const ref = branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`
		if (!ref.startsWith('refs/heads/')) throw new Error('Fixture accepts branch updates only')
		const sha = await run(file, ['-C', cwd, 'rev-parse', source], safe)
		const old = await run(file, ['--git-dir', target, 'rev-parse', '--verify', ref], safe).catch(() => '')
		await run(file, ['--git-dir', target, 'fetch', '--no-tags', cwd, sha], safe)
		if (old) await run(file, ['--git-dir', target, 'merge-base', '--is-ancestor', old, sha], safe)
		await run(file, ['--git-dir', target, 'update-ref', ref, sha, old || '0'.repeat(40)], safe)
		await run(file, ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${ref.slice(11)}`, sha], safe)
		if (args.includes('-u')) {
			const local = await run(file, ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'], safe)
			await run(file, ['-C', cwd, 'config', `branch.${local}.remote`, remote], safe)
			await run(file, ['-C', cwd, 'config', `branch.${local}.merge`, ref], safe)
		}
		callback(null, '', '')
	})().catch((error) => callback(Object.assign(error, { code: error.code || 1 }), '', error.stderr || error.message))
	return { stdin: { end() {} } }
}
execFile[promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
	execFile(file, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }))
})
childProcess.execFile = execFile
syncBuiltinESMExports()
