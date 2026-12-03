import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { findSecretKind, parseConfig, SECRET_REGEX } from './config.ts'
import { describeGitError, findAddedSecrets, pushScopeDecision } from './git-sync.ts'
import { redactCredentials, sparseExcludeLine, windowsNameProblem, windowsPathProblem } from './paths.ts'

test('Windows file-name rules: what Git for Windows cannot check out', () => {
	const bad = [
		'bots/Writer: drafts/log/2026-11-30-mac.md',
		'bots/alpha/log/2026-11-30T10:30.md',
		'bots/alpha/log/what?.md',
		'bots/alpha/log/a*b.md',
		'bots/alpha/log/"quoted".md',
		'bots/alpha/log/a<b>.md',
		'bots/alpha/log/a|b.md',
		'bots/alpha/log/back\\slash.md',
		'bots/alpha/log/tab\there.md',
		'bots/alpha/log/new\nline.md',
		'bots/alpha/log/trailing dot.',
		'bots/alpha/log/trailing space ',
		'bots/alpha /log/x.md',
		'bots/NUL/log/x.md',
		'bots/alpha/log/con.md',
		'bots/alpha/log/COM1.txt',
		'bots/alpha/log/lpt9',
		'bots/alpha/log/aux .md',
		'.git/hooks/post-checkout',
		'GIT~1/hooks/post-checkout'
	]
	for (const p of bad) assert.ok(windowsPathProblem(p), p)
	const good = [
		'bots/alpha/log/2026-11-30-mac.md',
		'bots/Writer drafts/log/2026-11-30-mac.md',
		'bots/助手/memory.host-b.md',
		'bots/alpha/log/console.log',
		'bots/alpha/log/COM10.md',
		'bots/alpha/log/aux-notes.md',
		'bots/alpha/log/[draft] notes.md',
		'.gitignore',
		'hosts/host-b.json'
	]
	for (const p of good) assert.equal(windowsPathProblem(p), null, p)
	assert.match(windowsNameProblem('a:b') ?? '', /contains ":"/)
	assert.match(windowsPathProblem('bots/x/.gitmodules', '120000') ?? '', /symlink/)
	assert.equal(windowsPathProblem('bots/x/.gitmodules', '100644'), null)

	// The push scope never takes such a name: it would stop every Windows device from syncing.
	assert.equal(pushScopeDecision('bots/alpha/log/2026-11-30T10:30.md', 'host-b', []), 'unsafe-name')
	assert.equal(pushScopeDecision('bots/Writer: drafts/memory.host-b.md', 'host-b', []), 'unsafe-name')
	assert.equal(pushScopeDecision('notes:x.md', 'host-b', ['notes:x.md']), 'unsafe-name')
	assert.equal(pushScopeDecision('bots/alpha/rules:x.md', 'host-b', []), 'out-of-scope')
	assert.equal(pushScopeDecision('bots/alpha/log/2026-11-30-host-b.md', 'host-b', []), 'push')
})

test('sparse-checkout lines match one path literally', () => {
	assert.equal(sparseExcludeLine('bots/Writer: drafts/log/x.md'), '!/bots/Writer\\:\\ drafts/log/x.md')
	assert.equal(sparseExcludeLine('a*b?[c]/!#x '), '!/a\\*b\\?\\[c\\]/\\!\\#x\\ ')
	assert.equal(sparseExcludeLine('bots/助手/x.md'), '!/bots/助手/x.md')
	assert.equal(sparseExcludeLine('a\nb'), '!/a*b')
})

test('credentials in URLs are hidden in messages', () => {
	assert.equal(redactCredentials('https://user:TOKEN@example.com/team/repo.git'), 'https://***@example.com/team/repo.git')
	assert.equal(redactCredentials('fatal: unable to access https://TOKEN@host/x/'), 'fatal: unable to access https://***@host/x/')
	assert.equal(redactCredentials('git@example.com:team/repo.git'), 'git@example.com:team/repo.git')
	assert.equal(redactCredentials('see https://example.com/a@b'), 'see https://example.com/a@b')
	const err = Object.assign(new Error('Command failed'), { code: 128, stderr: "fatal: repository 'https://me:s3cret@host/r.git/' not found\n" })
	assert.equal(describeGitError(err).includes('s3cret'), false)
})

test('repoDir drops a trailing separator and resolves', () => {
	const home = path.join(os.tmpdir(), 'bot-home')
	assert.equal(parseConfig({ repoDir: '~/.orca/shared-sync/' }, 'linux', 'h', home).repoDir, path.join(home, '.orca', 'shared-sync'))
	assert.equal(parseConfig({ repoDir: `${path.join(home, 'sync')}${path.sep}` }, 'linux', 'h', home).repoDir, path.join(home, 'sync'))
})

/** Ordinary log text that the old `sk-` pattern (no left boundary) took for a key. */
const NOT_SECRETS = [
	'Worked on feat/task-queue-improvements-2026',
	'risk-assessment-for-the-new-feature.md',
	'desk-research-notes-2026-11-30',
	'ask-for-review-before-merging-anything',
	'sk-learn-is-a-python-library-for-ml-and-more',
	'see github_pat_ docs, ghp_short and xoxo-hugs',
	'orca://settings'
]

const SECRETS: [string, string][] = [
	[['token gh', 'p_', '0123456789abcdefghij', 'ABCDEFGHIJ012345 here'].join(''), 'GitHub token'],
	[['github_', 'pat_', '11ABCDEFG0123456789_', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ'].join(''), 'GitHub token'],
	[['OPENAI=sk', '-proj-', 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0f'].join(''), 'API key'],
	[['key: sk', '-ant-api03-', 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe-AA'].join(''), 'API key'],
	[['xox', 'b-', '123456789012-1234567890123-AbCdEfGhIjKl'].join(''), 'Slack token'],
	['join with orca://pair?code=abc', 'Orca pairing link'],
	['-----BEGIN OPENSSH PRIVATE KEY-----', 'private key']
]

test('secret check: tokens match, ordinary words that contain the prefixes do not', () => {
	for (const text of NOT_SECRETS) {
		assert.equal(findSecretKind(text), null, text)
		assert.equal(SECRET_REGEX.test(text), false, text)
	}
	for (const [text, kind] of SECRETS) {
		assert.equal(findSecretKind(text), kind, text)
		assert.ok(SECRET_REGEX.test(text), text)
	}

	const diff = [
		'diff --git a/bots/a/log/x.md b/bots/a/log/x.md',
		'new file mode 100644',
		'--- /dev/null',
		'+++ b/bots/a/log/x.md',
		'@@ -0,0 +1,3 @@',
		'+line one',
		'++ starts with plus',
		`+${SECRETS[0][0]}`,
		'diff --git a/bots/a/memory.h.md b/bots/a/memory.h.md',
		'--- a/bots/a/memory.h.md',
		'+++ b/bots/a/memory.h.md',
		'@@ -4,0 +5,2 @@',
		'+fine',
		`+${SECRETS[4][0]}`
	].join('\n')
	assert.deepEqual(findAddedSecrets(diff), [
		{ file: 'bots/a/log/x.md', line: 3, kind: 'GitHub token' },
		{ file: 'bots/a/memory.h.md', line: 6, kind: 'Slack token' }
	])
})

function mcpCall(env: NodeJS.ProcessEnv, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
	const server = path.resolve('src', 'mcp-server.mjs')
	return new Promise((resolve, reject) => {
		const child = execFile(process.execPath, [server], { env: { ...process.env, ...env }, timeout: 15_000 }, (err, stdout) => {
			const line = stdout.split(/\r?\n/).find((l) => l.includes('"id":1'))
			if (!line) {
				reject(err ?? new Error(`no response: ${stdout}`))
				return
			}
			const msg = JSON.parse(line) as { result: { isError?: boolean; content: { text: string }[] } }
			resolve({ isError: msg.result.isError, text: msg.result.content[0]?.text ?? '' })
		})
		child.stdin?.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`)
	})
}

test('MCP server refuses the same secrets and nothing else', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mcp-secret-'))
	try {
		const repoDir = path.join(root, 'shared-sync')
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		fs.mkdirSync(path.join(repoDir, 'bots', 'alpha'), { recursive: true })
		const env = { BOT_SYNC_DIR: repoDir, BOT_SYNC_HOST: 'host-b', BOT_SYNC_PULL_ONLY: '0' }
		for (const [text, kind] of SECRETS) {
			const res = await mcpCall(env, 'append_role_log', { role: 'alpha', entry: text })
			assert.equal(res.isError, true, text)
			assert.match(res.text, new RegExp(kind))
			assert.equal(res.text.includes(text), false, 'the secret is not echoed back')
		}
		for (const text of NOT_SECRETS) {
			const res = await mcpCall(env, 'append_role_log', { role: 'alpha', entry: text })
			assert.equal(res.isError, undefined, `${text}: ${res.text}`)
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('MCP server writes only valid role names, existing role folders, and a cloned repository', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mcp-roles-'))
	try {
		const repoDir = path.join(root, 'shared-sync')
		const env = { BOT_SYNC_DIR: repoDir, BOT_SYNC_HOST: 'host-b', BOT_SYNC_PULL_ONLY: '0' }

		// Before the first clone: refused, and nothing is created (it would block the clone).
		const early = await mcpCall(env, 'update_host_memory', { role: 'alpha', content: 'note' })
		assert.equal(early.isError, true)
		assert.match(early.text, /not cloned yet/)
		assert.equal(fs.existsSync(repoDir), false)

		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		fs.mkdirSync(path.join(repoDir, 'bots', 'alpha'), { recursive: true })
		for (const role of ['Writer: drafts', 'a/b', '..', 'nul', 'trailing.', 'what?']) {
			const res = await mcpCall(env, 'append_role_log', { role, entry: 'note' })
			assert.equal(res.isError, true, role)
			assert.match(res.text, /Invalid role/, role)
		}
		const unknown = await mcpCall(env, 'append_role_log', { role: 'beta', entry: 'note' })
		assert.equal(unknown.isError, true)
		assert.match(unknown.text, /No role folder bots\/beta.*Known roles: alpha/)
		assert.equal(fs.existsSync(path.join(repoDir, 'bots', 'beta')), false)

		const ok = await mcpCall(env, 'append_role_log', { role: 'alpha', entry: 'decided X' })
		assert.equal(ok.isError, undefined, ok.text)
		assert.match(JSON.parse(ok.text).file, /^bots\/alpha\/log\/\d{4}-\d{2}-\d{2}-host-b\.md$/)

		// A role folder that is a symlink (git checks a committed symlink out as one) is refused.
		const outside = path.join(root, 'outside')
		fs.mkdirSync(outside)
		fs.symlinkSync(outside, path.join(repoDir, 'bots', 'evil'), process.platform === 'win32' ? 'junction' : 'dir')
		const calls: [string, Record<string, unknown>][] = [
			['append_role_log', { role: 'evil', entry: 'x' }],
			['update_host_memory', { role: 'evil', content: 'x' }],
			['read_role_context', { role: 'evil' }]
		]
		for (const [name, args] of calls) {
			const res = await mcpCall(env, name, args)
			assert.equal(res.isError, true, name)
			assert.match(res.text, /symlink/, name)
		}
		assert.deepEqual(fs.readdirSync(outside), [])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
