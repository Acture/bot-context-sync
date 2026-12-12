import './git-test-support.mjs'
import { removeGitFixture } from './git-test-files.ts'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseRootLedgers, parseRoles } from './config.ts'
import { encodePng, MAX_PNG_BYTES } from './avatar-png.ts'
import {
	buildGitEnv,
	checkRepoHealth,
	describeGitError,
	isInPushScope,
	listConflictFiles,
	runGitSync,
	skipModeActive,
	type SyncOptions
} from './git-sync.ts'
import { mountBotLinks } from './links.ts'

/** Run git as a person would (their own config), optionally with extra env and stdin. */
function gitRun(args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			'git',
			args,
			{ env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env }, maxBuffer: 64 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					reject(Object.assign(err, { stderr }))
					return
				}
				resolve(stdout.trim())
			}
		)
		child.stdin?.end(opts.input ?? '')
	})
}

async function git(args: string[]): Promise<string> {
	return gitRun(args)
}

/** Read a checked-out file with LF line endings (Git for Windows defaults to core.autocrlf=true). */
function readText(p: string): string {
	return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
}

type Fixture = {
	root: string
	bare: string
	hostADir: string
	hostBDir: string
	cfgPath: string
}

const SEED_FILES: Record<string, string> = {
	'bots/alpha/rules.md': '# Rules\nline1\n',
	'bots/alpha/log/shared.md': '# Log\nline1\n'
}

async function setupBareAndClones(options: { branch?: string; files?: Record<string, string> } = {}): Promise<Fixture> {
	const branch = options.branch ?? 'main'
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-sync-test-'))
	const bare = path.join(root, 'remote.git')
	const seed = path.join(root, 'seed')
	const hostADir = path.join(root, 'host-a')
	const hostBDir = path.join(root, 'host-b')
	const cfgPath = path.join(root, 'git-sync.gitconfig')

	await git(['init', '--bare', '-b', branch, bare])
	await git(['clone', bare, seed])
	await git(['-C', seed, 'config', 'user.name', 'Test'])
	await git(['-C', seed, 'config', 'user.email', 'test@example.com'])
	await git(['-C', seed, 'config', 'commit.gpgsign', 'false'])
	await git(['-C', seed, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`])
	for (const [file, text] of Object.entries({ ...SEED_FILES, ...options.files })) {
		fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true })
		fs.writeFileSync(path.join(seed, file), text, 'utf8')
	}
	await git(['-C', seed, 'add', '-A'])
	await git(['-C', seed, 'commit', '-m', 'seed'])
	await git(['-C', seed, 'push', '-u', 'origin', branch])

	await git(['clone', bare, hostADir])
	await git(['clone', bare, hostBDir])
	return { root, bare, hostADir, hostBDir, cfgPath }
}

function opts(f: Fixture, repoDir: string, hostTag: string, extra: Partial<SyncOptions> = {}): SyncOptions {
	return { repoUrl: f.bare, repoDir, hostTag, pullOnly: false, gitBinary: 'git', gitConfigPath: f.cfgPath, ...extra }
}

function writeFile(dir: string, file: string, text: string): void {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
	fs.writeFileSync(path.join(dir, file), text, 'utf8')
}

/**
 * Commit `files` on top of `branch` straight in the bare repository, as a macOS or Linux computer
 * would push them: paths may be names Windows cannot hold. `null` deletes a path.
 */
async function pushFromOtherOs(bare: string, branch: string, files: Record<string, string | null>): Promise<void> {
	const index = path.join(path.dirname(bare), `other-os-${Date.now()}.index`)
	const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'Mac', GIT_AUTHOR_EMAIL: 'mac@example.com', GIT_COMMITTER_NAME: 'Mac', GIT_COMMITTER_EMAIL: 'mac@example.com' }
	const g = (args: string[], input?: string): Promise<string> => gitRun(['--git-dir', bare, '-c', 'core.protectNTFS=false', ...args], { env, input })
	await g(['read-tree', branch])
	const lines: string[] = []
	for (const [file, text] of Object.entries(files)) {
		// `--index-info`: mode 0 removes the entry; works without a working tree.
		const blob = text === null ? '0'.repeat(40) : await g(['hash-object', '-w', '--stdin'], text)
		lines.push(`${text === null ? '0' : '100644'} ${blob}\t${file}\0`)
	}
	await g(['update-index', '-z', '--index-info'], lines.join(''))
	const tree = await g(['write-tree'])
	const parent = await g(['rev-parse', branch])
	const commit = await g(['commit-tree', tree, '-p', parent, '-m', 'from another OS'])
	await g(['update-ref', `refs/heads/${branch}`, commit, parent])
	fs.rmSync(index, { force: true })
}

async function remoteFiles(bare: string, branch = 'main'): Promise<string[]> {
	const out = await gitRun(['--git-dir', bare, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', branch])
	return out.split(/\r?\n/).filter(Boolean)
}

test('syncs commits from host-a to host-b and blocks secrets', async () => {
	const { root, bare, hostADir, hostBDir, cfgPath } = await setupBareAndClones()
	try {
		fs.mkdirSync(path.join(hostADir, 'bots', 'alpha', 'log'), { recursive: true })
		fs.writeFileSync(
			path.join(hostADir, 'bots', 'alpha', 'log', '2026-11-28-host-a.md'),
			'- host-a note 1\n',
			'utf8'
		)
		const pushRes = await runGitSync({
			repoUrl: bare,
			repoDir: hostADir,
			hostTag: 'host-a',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(pushRes.outcome, 'pushed')
		assert.ok(pushRes.commitSha)

		const pullRes = await runGitSync({
			repoUrl: bare,
			repoDir: hostBDir,
			hostTag: 'host-b',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(pullRes.outcome, 'pulled')
		assert.equal(readText(path.join(hostBDir, 'bots', 'alpha', 'log', '2026-11-28-host-a.md')), '- host-a note 1\n')

		const secretFile = path.join(hostADir, 'bots', 'alpha', 'log', 'bad.md')
		fs.writeFileSync(secretFile, 'leak orca://pair?token=abc\n', 'utf8')
		const blockedRes = await runGitSync({
			repoUrl: bare,
			repoDir: hostADir,
			hostTag: 'host-a',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(blockedRes.outcome, 'blocked')
		fs.unlinkSync(secretFile)
	} finally {
		removeGitFixture(root)
	}
})

test('pullOnly ignores local edits and rebase conflict saves .conflict file cleanly', async () => {
	const { root, bare, hostADir, hostBDir, cfgPath } = await setupBareAndClones()
	try {
		// host-a edits a log file and pushes
		fs.writeFileSync(path.join(hostADir, 'bots', 'alpha', 'log', 'shared.md'), '# Log\nmac change\n', 'utf8')
		const macPush = await runGitSync({
			repoUrl: bare,
			repoDir: hostADir,
			hostTag: 'host-a',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(macPush.outcome, 'pushed')

		// host-b edits the exact same line concurrently before fetching
		fs.writeFileSync(path.join(hostBDir, 'bots', 'alpha', 'log', 'shared.md'), '# Log\nhost-b change\n', 'utf8')
		// An out-of-scope local edit must survive the conflict recovery's hard reset, uncommitted.
		fs.writeFileSync(path.join(hostBDir, 'bots', 'alpha', 'rules.md'), '# Rules\nlocal only\n', 'utf8')
		const conflictRes = await runGitSync({
			repoUrl: bare,
			repoDir: hostBDir,
			hostTag: 'host-b',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(conflictRes.outcome, 'conflict_recovered')
		const conflicts = listConflictFiles(hostBDir)
		assert.equal(conflicts.length, 1)
		assert.match(conflicts[0], /^bots\/alpha\/log\/shared\.conflict-host-b-.*\.md$/)
		assert.equal(readText(path.join(hostBDir, 'bots', 'alpha', 'log', 'shared.md')), '# Log\nmac change\n')
		assert.equal(readText(path.join(hostBDir, 'bots', 'alpha', 'rules.md')), '# Rules\nlocal only\n')
		const remoteRules = await git(['-C', hostBDir, 'show', 'origin/main:bots/alpha/rules.md'])
		assert.equal(remoteRules.replace(/\r\n/g, '\n'), '# Rules\nline1')

		// Pull-only clone pulls updates and never commits local file
		const hostDDir = path.join(root, 'host-d')
		await git(['clone', bare, hostDDir])
		fs.mkdirSync(path.join(hostDDir, 'bots', 'alpha', 'log'), { recursive: true })
		fs.writeFileSync(path.join(hostDDir, 'bots', 'alpha', 'log', '2026-11-28-host-d.md'), 'local only\n', 'utf8')
		const hostDRes = await runGitSync({
			repoUrl: bare,
			repoDir: hostDDir,
			hostTag: 'host-d',
			pullOnly: true,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(hostDRes.outcome, 'synced')
		const remoteCount = await git(['-C', hostDDir, 'rev-list', '--count', 'origin/main..HEAD'])
		assert.equal(remoteCount, '0')
	} finally {
		removeGitFixture(root)
	}
})

test('mountBotLinks wires shared symlinks and .host by role name', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-links-test-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const repoDir = path.join(orcaRoot, 'shared-sync')
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
		fs.mkdirSync(path.join(orcaRoot, 'bots', 'bot'), { recursive: true })
		fs.mkdirSync(path.join(orcaRoot, 'bots', 'bot-7'), { recursive: true })
		fs.writeFileSync(path.join(orcaRoot, 'bots', 'bot', 'bot.json'), JSON.stringify({ name: 'Alpha - assistant' }))
		fs.writeFileSync(path.join(orcaRoot, 'bots', 'bot-7', 'bot.json'), JSON.stringify({ name: 'Delta - builder' }))
		const { roles } = parseRoles('{"alpha": {"keywords": ["Alpha"], "fleet": true}, "delta": ["Delta"]}')

		const res = mountBotLinks({ orcaRoot, repoDir, hostTag: 'host-a', roles })
		assert.equal(res.errors.length, 0)
		assert.equal(res.mounted.length, 2)
		assert.ok(fs.existsSync(path.join(orcaRoot, 'bots', 'bot', 'shared')))
		assert.ok(fs.existsSync(path.join(orcaRoot, 'bots', 'bot', 'shared-fleet')))
		assert.ok(fs.existsSync(path.join(orcaRoot, 'bots', 'bot-7', 'shared')))
		assert.match(fs.readFileSync(path.join(orcaRoot, 'bots', 'bot', '.host', 'identity.md'), 'utf8'), /`host-a`/)
	} finally {
		removeGitFixture(root)
	}
})

test('buildGitEnv fills the variables Windows OpenSSH needs without overriding existing ones', () => {
	const { env, filled } = buildGitEnv({
		configPath: 'C:/cfg/git-sync.gitconfig',
		platform: 'win32',
		homeDir: String.raw`C:\Users\someone`,
		baseEnv: { PATH: String.raw`C:\Windows\System32`, SYSTEMROOT: String.raw`D:\Win` }
	})
	assert.equal(env.ProgramData, String.raw`C:\ProgramData`)
	assert.equal(env.USERPROFILE, String.raw`C:\Users\someone`)
	assert.equal(env.HOME, String.raw`C:\Users\someone`)
	assert.equal(env.HOMEDRIVE, 'C:')
	assert.equal(env.HOMEPATH, String.raw`\Users\someone`)
	// Existing value kept, case-insensitively; no duplicate key added.
	assert.equal(env.SYSTEMROOT, String.raw`D:\Win`)
	assert.equal(env.SystemRoot, undefined)
	assert.equal(env.windir, String.raw`D:\Win`)
	assert.ok(filled.includes('ProgramData'))
	assert.equal(filled.includes('SystemRoot'), false)
	assert.equal(env.GIT_TERMINAL_PROMPT, '0')
	assert.equal(env.GIT_CONFIG_GLOBAL, 'C:/cfg/git-sync.gitconfig')
	assert.match(env.GIT_SSH_COMMAND ?? '', /BatchMode=yes/)
	assert.equal(/IdentitiesOnly/.test(env.GIT_SSH_COMMAND ?? ''), false)

	const full = buildGitEnv({
		configPath: '/tmp/cfg',
		platform: 'win32',
		homeDir: String.raw`C:\Users\someone`,
		baseEnv: { ProgramData: String.raw`E:\PD`, USERPROFILE: String.raw`C:\Users\other`, HOME: String.raw`C:\Users\other` },
		sshKeyPath: String.raw`C:\Users\some one\.ssh\id_o'k`
	})
	assert.equal(full.env.ProgramData, String.raw`E:\PD`)
	assert.equal(full.env.USERPROFILE, String.raw`C:\Users\other`)
	assert.ok(
		(full.env.GIT_SSH_COMMAND ?? '').endsWith(String.raw`-i 'C:/Users/some one/.ssh/id_o'\''k' -o IdentitiesOnly=yes`),
		full.env.GIT_SSH_COMMAND
	)

	const posix = buildGitEnv({ configPath: '/tmp/cfg', platform: 'linux', homeDir: '/home/x', baseEnv: {} })
	assert.equal(posix.env.HOME, '/home/x')
	assert.equal(posix.env.ProgramData, undefined)
	assert.equal(posix.env.GIT_LITERAL_PATHSPECS, '1')
	assert.match(posix.env.GIT_SSH_COMMAND ?? '', /ssh -o BatchMode=yes/)

	// An ssh the user chose is kept: GIT_SSH_COMMAND or GIT_SSH in the environment, or core.sshCommand.
	const base = { configPath: '/tmp/cfg', homeDir: '/home/x' }
	assert.equal(buildGitEnv({ ...base, platform: 'linux', baseEnv: { GIT_SSH_COMMAND: 'plink -batch' } }).env.GIT_SSH_COMMAND, 'plink -batch')
	const viaGitSsh = buildGitEnv({ ...base, platform: 'win32', baseEnv: { git_ssh: 'C:/tools/plink.exe' } })
	assert.equal(viaGitSsh.env.GIT_SSH_COMMAND, undefined)
	assert.equal(buildGitEnv({ ...base, platform: 'linux', baseEnv: {}, sshCommandConfigured: true }).env.GIT_SSH_COMMAND, undefined)
	// The plugin's own key setting still decides.
	const keyed = buildGitEnv({ ...base, platform: 'linux', baseEnv: { GIT_SSH_COMMAND: 'plink' }, sshKeyPath: '/k/id', sshCommandConfigured: true })
	assert.match(keyed.env.GIT_SSH_COMMAND ?? '', /-i '\/k\/id' -o IdentitiesOnly=yes$/)
})

test('describeGitError keeps filesystem messages, stderr, exit code and timeout', () => {
	const rename = Object.assign(new Error("EPERM: operation not permitted, rename 'index.lock' -> 'index'"), { code: 'EPERM', syscall: 'rename' })
	assert.equal(describeGitError(rename), rename.message)
	const spawn = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn git' })
	assert.equal(describeGitError(spawn), 'git exited with ENOENT\nspawn git ENOENT')

	const silentSsh = Object.assign(new Error('Command failed: git fetch origin main\nfatal: Could not read from remote repository.'), {
		code: 128,
		stderr: 'fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n'
	})
	const text = describeGitError(silentSsh)
	assert.match(text, /git exited with 128/)
	assert.match(text, /Could not read from remote repository/)
	assert.match(text, /ssh printed nothing/)

	const withSsh = Object.assign(new Error('Command failed'), {
		code: 128,
		stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n'
	})
	assert.match(describeGitError(withSsh), /Permission denied \(publickey\)/)
	assert.equal(/ssh printed nothing/.test(describeGitError(withSsh)), false)

	const killed = Object.assign(new Error('Command failed: git clone'), { killed: true, signal: 'SIGTERM', stderr: '' })
	assert.match(describeGitError(killed, 600_000), /killed \(SIGTERM\) after the 600s timeout/)
})

test('half-finished clone (HEAD -> .invalid) is moved aside and re-cloned; failures leave it untouched', async () => {
	const { root, bare, cfgPath } = await setupBareAndClones()
	try {
		const repoDir = path.join(root, 'shared-sync')
		await git(['init', '-b', 'main', repoDir])
		fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n', 'utf8')
		fs.writeFileSync(path.join(repoDir, 'local-note.md'), 'keep me\n', 'utf8')

		// Unreachable remote: report a clear error and do not touch the broken folder.
		const failed = await runGitSync({
			repoUrl: path.join(root, 'missing.git'),
			repoDir,
			hostTag: 'host-b',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(failed.outcome, 'error')
		assert.match(failed.message, /is broken: HEAD points to refs\/heads\/\.invalid/)
		assert.match(failed.message, /folder left untouched/)
		assert.equal(fs.readFileSync(path.join(repoDir, 'local-note.md'), 'utf8'), 'keep me\n')
		assert.equal(fs.existsSync(`${repoDir}.clone-tmp`), false)

		const res = await runGitSync({
			repoUrl: bare,
			repoDir,
			hostTag: 'host-b',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(res.outcome, 'pulled', res.message)
		assert.match(res.message, /Broken shared repository .* moved to .*\.broken-\d{8}-\d{6}; re-cloned/)
		assert.ok(res.commitSha)
		assert.ok(fs.existsSync(path.join(repoDir, 'bots', 'alpha', 'rules.md')))
		const backups = fs.readdirSync(root).filter((n) => n.startsWith('shared-sync.broken-'))
		assert.equal(backups.length, 1)
		assert.equal(fs.readFileSync(path.join(root, backups[0] ?? '', 'local-note.md'), 'utf8'), 'keep me\n')

		// Healthy now: next run is a normal sync.
		const again = await runGitSync({
			repoUrl: bare,
			repoDir,
			hostTag: 'host-b',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(again.outcome, 'synced', again.message)
	} finally {
		removeGitFixture(root)
	}
})

test('initial clone goes through a scratch folder and refuses a non-git folder', async () => {
	const { root, bare, cfgPath } = await setupBareAndClones()
	try {
		const repoDir = path.join(root, 'fresh')
		// Leftover scratch folder from an interrupted earlier clone is discarded.
		fs.mkdirSync(`${repoDir}.clone-tmp`, { recursive: true })
		fs.writeFileSync(path.join(`${repoDir}.clone-tmp`, 'junk'), 'x', 'utf8')
		const res = await runGitSync({ repoUrl: bare, repoDir, hostTag: 'host-a', pullOnly: false, gitBinary: 'git', gitConfigPath: cfgPath })
		assert.equal(res.outcome, 'pulled', res.message)
		assert.ok(fs.existsSync(path.join(repoDir, 'bots', 'alpha', 'rules.md')))
		assert.equal(fs.existsSync(`${repoDir}.clone-tmp`), false)

		const notGit = path.join(root, 'not-git')
		fs.mkdirSync(notGit)
		fs.writeFileSync(path.join(notGit, 'x.md'), 'x', 'utf8')
		const res2 = await runGitSync({ repoUrl: bare, repoDir: notGit, hostTag: 'host-a', pullOnly: false, gitBinary: 'git', gitConfigPath: cfgPath })
		assert.equal(res2.outcome, 'error')
		assert.match(res2.message, /not a git repository/)

		const res3 = await runGitSync({
			repoUrl: path.join(root, 'missing.git'),
			repoDir: path.join(root, 'never'),
			hostTag: 'host-a',
			pullOnly: false,
			gitBinary: 'git',
			gitConfigPath: cfgPath
		})
		assert.equal(res3.outcome, 'error')
		assert.match(res3.message, /^Clone failed: git exited with 128/)
		assert.equal(fs.existsSync(path.join(root, 'never')), false)
	} finally {
		removeGitFixture(root)
	}
})

test("push scope: only bots/*/log/**, this host's memory file and its root ledger", () => {
	const ledgers = parseRootLedgers('ledger-b.md')
	assert.deepEqual(ledgers, ['ledger-b.md'])
	assert.deepEqual(parseRootLedgers(''), [])
	assert.deepEqual(parseRootLedgers('auto'), [])
	assert.deepEqual(parseRootLedgers('none'), [])
	assert.deepEqual(parseRootLedgers('ledger-b.md, extra.md, ../x.md, sub/y.md'), ['ledger-b.md', 'extra.md'])

	const inScope = ['bots/alpha/log/2026-11-28.md', 'bots/delta/log/sub/deep.md', 'bots/alpha/memory.host-b.md', 'ledger-b.md', 'hosts/host-b.json']
	const outOfScope = [
		'hosts/host-a.json',
		'hosts/host-b.json/x',
		'hosts',
		'bots/alpha/memory.host-a.md',
		'bots/alpha/rules.md',
		'bots/alpha/skills/x.md',
		'bots/alpha/log',
		'roster.md',
		'README.md',
		'ledger-a.md',
		'ledger-c.md',
		'skills/a.md',
		'bots/../ledger-b.md'
	]
	for (const f of inScope) assert.equal(isInPushScope(f, 'host-b', ledgers), true, f)
	for (const f of outOfScope) assert.equal(isInPushScope(f, 'host-b', ledgers), false, f)
})

test("sync commits only recent task context; rules, roster and other hosts' files stay local", async () => {
	const { root, bare, hostBDir, cfgPath } = await setupBareAndClones()
	try {
		const bot = path.join(hostBDir, 'bots', 'alpha')
		fs.writeFileSync(path.join(bot, 'log', '2026-11-28-host-b.md'), '- host-b note\n', 'utf8')
		fs.writeFileSync(path.join(bot, 'memory.host-b.md'), 'host-b memory\n', 'utf8')
		fs.writeFileSync(path.join(hostBDir, 'ledger-b.md'), 'ledger\n', 'utf8')
		fs.writeFileSync(path.join(bot, 'memory.host-a.md'), 'not mine\n', 'utf8')
		fs.writeFileSync(path.join(bot, 'rules.md'), '# Rules\nedited locally\n', 'utf8')
		fs.writeFileSync(path.join(hostBDir, 'roster.md'), 'roster\n', 'utf8')
		fs.writeFileSync(path.join(hostBDir, 'ledger-a.md'), 'host-a ledger\n', 'utf8')
		// Something staged by hand outside the scope must not ride along in the sync commit.
		fs.writeFileSync(path.join(hostBDir, 'README.md'), 'readme\n', 'utf8')
		await git(['-C', hostBDir, 'add', 'README.md'])

		const opts = { repoUrl: bare, repoDir: hostBDir, hostTag: 'host-b', pullOnly: false, gitBinary: 'git', gitConfigPath: cfgPath, rootLedgers: ['ledger-b.md'] }
		const res = await runGitSync(opts)
		assert.equal(res.outcome, 'pushed', res.message)
		const pushed = (await git(['-C', hostBDir, 'show', '--name-only', '--format=', 'origin/main']))
			.split(/\r?\n/)
			.filter(Boolean)
			.sort()
		assert.deepEqual(pushed, ['bots/alpha/log/2026-11-28-host-b.md', 'bots/alpha/memory.host-b.md', 'ledger-b.md'])

		const left = await git(['-C', hostBDir, 'status', '--porcelain', '--untracked-files=all'])
		for (const f of ['bots/alpha/memory.host-a.md', 'bots/alpha/rules.md', 'roster.md', 'ledger-a.md', 'README.md']) {
			assert.ok(left.includes(f), `${f} stays as a local change`)
		}

		// Only out-of-scope changes left: nothing to commit or push.
		const again = await runGitSync(opts)
		assert.equal(again.outcome, 'synced', again.message)

		// A configured ledger list replaces the host default.
		fs.writeFileSync(path.join(hostBDir, 'ledger-b.md'), 'ledger 2\n', 'utf8')
		const custom = await runGitSync({ ...opts, rootLedgers: ['roster.md'] })
		assert.equal(custom.outcome, 'pushed', custom.message)
		const pushed2 = await git(['-C', hostBDir, 'show', '--name-only', '--format=', 'origin/main'])
		assert.equal(pushed2.trim(), 'roster.md')

		// File names are never pathspec patterns: `ledger[ab].md` must not also pick up `ledgera.md`.
		fs.writeFileSync(path.join(hostBDir, 'ledger[ab].md'), 'literal\n', 'utf8')
		fs.writeFileSync(path.join(hostBDir, 'ledgera.md'), 'not mine\n', 'utf8')
		const literal = await runGitSync({ ...opts, rootLedgers: ['ledger[ab].md'] })
		assert.equal(literal.outcome, 'pushed', literal.message)
		const pushed3 = await git(['-C', hostBDir, 'show', '--name-only', '--format=', 'origin/main'])
		assert.equal(pushed3.trim(), 'ledger[ab].md')
	} finally {
		removeGitFixture(root)
	}
})

test('binary sync accepts only the two public PNG asset shapes and blocks committed local avatar data', async () => {
	const f = await setupBareAndClones()
	try {
		const png = encodePng({ width: 1, height: 1, rgba: Uint8Array.of(20, 45, 60, 255) })
		const assets = ['bots/alpha/avatar.png', 'hosts/logos/host-demo.png']
		const local = ['.host/identity.md', 'avatar.png', 'bots/alpha/random.png', 'bots/alpha/.bot-context-sync-avatar.json', 'HOST.md']
		for (const file of [...assets, ...local]) {
			const dest = path.join(f.hostADir, file)
			fs.mkdirSync(path.dirname(dest), { recursive: true })
			fs.writeFileSync(dest, png)
		}
		writeFile(f.hostADir, 'hosts/logos/malformed.png', 'not a PNG')
		await git(['-C', f.hostADir, 'add', '--', 'HOST.md'])
		const result = await runGitSync({ ...opts(f, f.hostADir, 'host-a'), rootLedgers: ['avatar.png', 'HOST.md'] })
		assert.equal(result.outcome, 'pushed', result.message)
		assert.match(result.warnings?.join('\n') ?? '', /malformed\.png/)
		const files = await remoteFiles(f.bare)
		for (const file of assets) assert.ok(files.includes(file), file)
		for (const file of [...local, 'hosts/logos/malformed.png']) assert.ok(!files.includes(file), file)
		fs.unlinkSync(path.join(f.hostADir, assets[0]))
		const deletion = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(deletion.outcome, 'pushed', deletion.message)
		const afterDeletion = await remoteFiles(f.bare)
		assert.deepEqual(afterDeletion, files.filter((file) => file !== assets[0]))
		await git(['-C', f.hostADir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'example local identity'])
		const manual = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(manual.outcome, 'blocked', manual.message)
		assert.deepEqual(await remoteFiles(f.bare), afterDeletion)
	} finally {
		removeGitFixture(f.root)
	}
})

test('private legacy identity paths cannot be selected as ledgers or logs', () => {
	assert.equal(isInPushScope('HOST.md', 'host-demo', ['HOST.md']), false)
	assert.equal(isInPushScope('bots/lumen/log/host.MD', 'host-demo', []), false)
})

test('outbound commits validate stored avatar bytes and mode rather than the working file', async () => {
	const f = await setupBareAndClones()
	try {
		await git(['-C', f.hostADir, 'config', 'diff.ignoreSubmodules', 'all'])
		const asset = 'bots/alpha/avatar.png'
		const png = encodePng({ width: 1, height: 1, rgba: Uint8Array.of(20, 45, 60, 255) })
		const commit = async (message: string) => {
			await git(['-C', f.hostADir, 'add', '--', asset])
			await git(['-C', f.hostADir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message])
		}
		const saved = await remoteFiles(f.bare)
		writeFile(f.hostADir, asset, 'synthetic non-image')
		await commit('invalid artwork')
		fs.writeFileSync(path.join(f.hostADir, asset), png)
		await commit('replace artwork')
		const invalid = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(invalid.outcome, 'blocked', invalid.message)
		assert.match(invalid.message, /invalid.*PNG.*bots\/alpha\/avatar\.png/i)
		assert.deepEqual(await remoteFiles(f.bare), saved)
		if (process.platform !== 'win32') {
			const other = 'hosts/logos/host-demo.png'
			fs.mkdirSync(path.join(f.hostBDir, 'hosts', 'logos'), { recursive: true })
			fs.symlinkSync('example-reference.png', path.join(f.hostBDir, other), 'file')
			await git(['-C', f.hostBDir, 'add', '--', other])
			await git(['-C', f.hostBDir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'symbolic artwork'])
			const mode = await runGitSync(opts(f, f.hostBDir, 'host-b'))
			assert.equal(mode.outcome, 'blocked', mode.message)
			assert.match(mode.message, /mode.*hosts\/logos\/host-demo\.png/i)
			assert.deepEqual(await remoteFiles(f.bare), saved)
		}
	} finally {
		removeGitFixture(f.root)
	}
})

test('outgoing artwork validation rejects a gitlink with submodule display ignored', async () => {
	const f = await setupBareAndClones()
	try {
		const asset = 'bots/alpha/avatar.png'
		const local = ['-C', f.hostADir]
		await git([...local, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--', f.bare, asset])
		await git([...local, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Add local submodule fixture'])
		assert.match(await git([...local, 'ls-tree', 'HEAD', '--', asset]), /^160000 commit /)
		await git([...local, 'config', 'diff.ignoreSubmodules', 'all'])
		const before = await remoteFiles(f.bare)
		const result = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(result.outcome, 'blocked', result.message)
		assert.match(result.message, /mode.*bots\/alpha\/avatar\.png/i)
		assert.deepEqual(await remoteFiles(f.bare), before)
	} finally {
		removeGitFixture(f.root)
	}
})

test('conflict recovery keeps local changes under non-ASCII role folders', async () => {
	const f = await setupBareAndClones({ files: { 'bots/助手/log/shared.md': '# Log\nline1\n' } })
	try {
		writeFile(f.hostADir, 'bots/助手/log/shared.md', '# Log\nhost-a change\n')
		assert.equal((await runGitSync(opts(f, f.hostADir, 'host-a'))).outcome, 'pushed')

		// host-b edits the same line and adds its own memory file before it pulls.
		writeFile(f.hostBDir, 'bots/助手/log/shared.md', '# Log\nhost-b change\n')
		writeFile(f.hostBDir, 'bots/助手/memory.host-b.md', 'host-b memory\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'conflict_recovered', res.message)
		const conflicts = listConflictFiles(f.hostBDir)
		assert.equal(conflicts.length, 1)
		assert.match(conflicts[0], /^bots\/助手\/log\/shared\.conflict-host-b-.*\.md$/)
		assert.equal(readText(path.join(f.hostBDir, conflicts[0])), '# Log\nhost-b change\n')
		assert.equal(readText(path.join(f.hostBDir, 'bots', '助手', 'log', 'shared.md')), '# Log\nhost-a change\n')
		assert.equal(readText(path.join(f.hostBDir, 'bots', '助手', 'memory.host-b.md')), 'host-b memory\n')
		const remote = await remoteFiles(f.bare)
		assert.ok(remote.includes('bots/助手/memory.host-b.md'), remote.join(', '))
		assert.ok(remote.includes(conflicts[0]), remote.join(', '))

		// Backup branches expire after 30 days; the fresh one stays.
		await git(['-C', f.hostBDir, 'branch', 'conflict-backup/host-b-20200101-000000'])
		assert.equal((await runGitSync(opts(f, f.hostBDir, 'host-b'))).outcome, 'synced')
		const backups = (await git(['-C', f.hostBDir, 'branch', '--list', 'conflict-backup/*', '--format=%(refname:short)'])).split(/\r?\n/)
		assert.equal(backups.length, 1)
		assert.match(backups[0] ?? '', /^conflict-backup\/host-b-\d{8}-\d{6}$/)
		assert.notEqual(backups[0], 'conflict-backup/host-b-20200101-000000')
	} finally {
		removeGitFixture(f.root)
	}
})

test('a path Windows cannot check out is skipped on Windows while everything else keeps syncing', async () => {
	const f = await setupBareAndClones()
	try {
		const bad = 'bots/Writer: drafts/log/2026-11-30-mac.md'
		await pushFromOtherOs(f.bare, 'main', { [bad]: 'mac note\n', 'bots/alpha/log/2026-11-30-mac.md': 'alpha from mac\n' })
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30-host-b.md', 'host-b note\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b', { platform: process.platform }))
		assert.equal(res.outcome, 'pushed', res.message)
		assert.equal(readText(path.join(f.hostBDir, 'bots', 'alpha', 'log', '2026-11-30-mac.md')), 'alpha from mac\n')
		let remote = await remoteFiles(f.bare)
		assert.ok(remote.includes(bad), 'the other device keeps its file')
		assert.ok(remote.includes('bots/alpha/log/2026-11-30-host-b.md'))

		// A new device clones the repository (on Windows, skipping the same path).
		const hostC = path.join(f.root, 'host-c')
		const cloned = await runGitSync(opts(f, hostC, 'host-c', { platform: process.platform }))
		assert.equal(cloned.outcome, 'pulled', cloned.message)
		assert.ok(fs.existsSync(path.join(hostC, 'bots', 'alpha', 'log', '2026-11-30-host-b.md')))

		if (process.platform === 'win32') {
			for (const r of [res, cloned]) {
				assert.match((r.warnings ?? []).join('\n'), /Skipped 1 path\(s\) Windows cannot check out.*Writer: drafts/)
			}
			assert.ok(skipModeActive(f.hostBDir))
			assert.equal(await git(['-C', f.hostBDir, 'status', '--porcelain']), '')

			// git itself drops a skipped path from a commit made by hand here; such a commit is never pushed.
			writeFile(hostC, 'bots/alpha/log/2026-11-30-host-c.md', 'by hand\n')
			await git(['-C', hostC, 'add', 'bots/alpha/log/2026-11-30-host-c.md'])
			const committed = await git([
				'-C',
				hostC,
				'-c',
				'user.name=T',
				'-c',
				'user.email=t@example.com',
				'commit',
				'-q',
				'--only',
				'-m',
				'by hand',
				'--',
				'bots/alpha/log/2026-11-30-host-c.md'
			]).then(
				() => true,
				() => false
			)
			const tree = await git(['-C', hostC, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', 'HEAD'])
			if (committed && !tree.includes(bad)) {
				const refused = await runGitSync(opts(f, hostC, 'host-c', { platform: process.platform }))
				assert.equal(refused.outcome, 'error', refused.message)
				assert.match(refused.message, /Not pushed: a local commit deletes path\(s\) this computer skips/)
				assert.ok((await remoteFiles(f.bare)).includes(bad))
			}
		}

		// The macOS device renames the folder: Windows leaves skip mode and gets the file.
		await pushFromOtherOs(f.bare, 'main', { [bad]: null, 'bots/Writer drafts/log/2026-11-30-mac.md': 'mac note\n' })
		const healed = await runGitSync(opts(f, f.hostBDir, 'host-b', { platform: process.platform }))
		assert.equal(healed.outcome, 'pulled', healed.message)
		assert.equal(readText(path.join(f.hostBDir, 'bots', 'Writer drafts', 'log', '2026-11-30-mac.md')), 'mac note\n')
		assert.equal(skipModeActive(f.hostBDir), false)
		assert.equal(await git(['-C', f.hostBDir, 'config', '--get', 'core.sparseCheckout']).catch(() => 'unset'), 'unset')
		remote = await remoteFiles(f.bare)
		assert.equal(remote.includes(bad), false)
	} finally {
		removeGitFixture(f.root)
	}
})

test('files whose names Windows cannot check out are reported, never pushed', async () => {
	if (process.platform === 'win32') {
		return // Windows cannot create such names; pushScopeDecision covers the rule in paths.test.ts.
	}
	const f = await setupBareAndClones()
	try {
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30T10:30.md', 'colon\n')
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30-host-b.md', 'fine\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'pushed', res.message)
		assert.match((res.warnings ?? []).join('\n'), /Not pushed: 1 file\(s\).*2026-11-30T10:30\.md/)
		const remote = await remoteFiles(f.bare)
		assert.ok(remote.includes('bots/alpha/log/2026-11-30-host-b.md'))
		assert.equal(remote.includes('bots/alpha/log/2026-11-30T10:30.md'), false)
	} finally {
		removeGitFixture(f.root)
	}
})

test('a blocked secret holds back only its file: the rest is pushed and other devices are still pulled', async () => {
	const f = await setupBareAndClones()
	try {
		writeFile(f.hostADir, 'bots/alpha/log/2026-11-30-host-a.md', 'host-a note\n')
		assert.equal((await runGitSync(opts(f, f.hostADir, 'host-a'))).outcome, 'pushed')

		const log = 'bots/alpha/log/2026-11-30-host-b.md'
		writeFile(f.hostBDir, log, 'line 1\nline 2\ntoken ' + ['gh', 'p_', '0123456789abcdefghij', 'ABCDEFGHIJ012345'].join('') + '\n')
		writeFile(f.hostBDir, 'bots/alpha/memory.host-b.md', 'clean memory\n')
		writeFile(f.hostBDir, 'bots/alpha/log/notes.md', 'Worked on feat/task-queue-improvements-2026\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'blocked', res.message)
		assert.match(res.message, /possible GitHub token in bots\/alpha\/log\/2026-11-30-host-b\.md line 3/)
		assert.match((res.warnings ?? []).join('\n'), /Not committed: bots\/alpha\/log\/2026-11-30-host-b\.md line 3/)
		assert.equal(readText(path.join(f.hostBDir, 'bots', 'alpha', 'log', '2026-11-30-host-a.md')), 'host-a note\n')
		let remote = await remoteFiles(f.bare)
		assert.ok(remote.includes('bots/alpha/memory.host-b.md'))
		assert.ok(remote.includes('bots/alpha/log/notes.md'), 'ordinary text is not a secret')
		assert.equal(remote.includes(log), false)
		assert.equal(await git(['-C', f.hostBDir, 'diff', '--cached', '--name-only']), '')

		writeFile(f.hostBDir, log, 'line 1\nline 2\ntoken removed\n')
		const fixed = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(fixed.outcome, 'pushed', fixed.message)
		remote = await remoteFiles(f.bare)
		assert.ok(remote.includes(log))
	} finally {
		removeGitFixture(f.root)
	}
})

test('an untracked file where an incoming file goes is never overwritten, even with a conflict', async () => {
	const f = await setupBareAndClones()
	try {
		writeFile(f.hostADir, 'bots/alpha/log/shared.md', '# Log\nhost-a change\n')
		writeFile(f.hostADir, 'bots/alpha/log/extra.md', 'from host-a\n')
		assert.equal((await runGitSync(opts(f, f.hostADir, 'host-a'))).outcome, 'pushed')

		// host-b conflicts on shared.md, and holds an extra.md of its own that the secret check keeps untracked.
		writeFile(f.hostBDir, 'bots/alpha/log/shared.md', '# Log\nhost-b change\n')
		const mine = 'mine\ntoken ' + ['gh', 'p_', '0123456789abcdefghij', 'ABCDEFGHIJ012345'].join('') + '\n'
		writeFile(f.hostBDir, 'bots/alpha/log/extra.md', mine)
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'error', res.message)
		// git refuses to start the rebase; the recovery path has its own check for files written meanwhile.
		assert.match(res.message, /untracked working tree files would be overwritten|untracked file\(s\) are where incoming files go/)
		assert.match(res.message, /bots\/alpha\/log\/extra\.md/)
		assert.equal(fs.readFileSync(path.join(f.hostBDir, 'bots', 'alpha', 'log', 'extra.md'), 'utf8'), mine)
		assert.match(await git(['-C', f.hostBDir, 'log', '-1', '--format=%s']), /^sync\(host-b\)/)
		assert.equal(await git(['-C', f.hostBDir, 'branch', '--list', 'conflict-backup/*']), '')
	} finally {
		removeGitFixture(f.root)
	}
})

test('an empty shared repository works: the first device with changes creates its branch', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-sync-empty-'))
	try {
		const bare = path.join(root, 'remote.git')
		await git(['init', '--bare', '-b', 'main', bare])
		const f: Fixture = { root, bare, hostADir: path.join(root, 'a'), hostBDir: path.join(root, 'b'), cfgPath: path.join(root, 'git-sync.gitconfig') }

		const first = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(first.outcome, 'synced', first.message)
		assert.match(first.message, /empty/)
		assert.ok(fs.existsSync(path.join(f.hostADir, '.git')), 'the empty clone is kept')
		const idle = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(idle.outcome, 'synced', idle.message)
		assert.match(idle.message, /empty; nothing to push yet/)

		writeFile(f.hostADir, 'hosts/host-a.json', '{}\n')
		writeFile(f.hostADir, 'bots/alpha/log/2026-11-30-host-a.md', 'first\n')
		const pushed = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(pushed.outcome, 'pushed', pushed.message)
		assert.match(pushed.message, /first commit/)

		const cloned = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(cloned.outcome, 'pulled', cloned.message)
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30-host-b.md', 'second\n')
		assert.equal((await runGitSync(opts(f, f.hostBDir, 'host-b'))).outcome, 'pushed')
		const back = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(back.outcome, 'pulled', back.message)
		assert.equal(readText(path.join(f.hostADir, 'bots', 'alpha', 'log', '2026-11-30-host-b.md')), 'second\n')
	} finally {
		removeGitFixture(root)
	}
})

test('first publication checks object size even when the checkout is clean', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-asset-limit-demo-'))
	try {
		const bare = path.join(root, 'remote.git')
		await git(['init', '--bare', '-b', 'main', bare])
		const f: Fixture = { root, bare, hostADir: path.join(root, 'a'), hostBDir: path.join(root, 'b'), cfgPath: path.join(root, 'git-sync.gitconfig') }
		assert.equal((await runGitSync(opts(f, f.hostADir, 'host-a'))).outcome, 'synced')
		const asset = 'hosts/logos/host-demo.png'
		const file = path.join(f.hostADir, asset)
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, new Uint8Array(MAX_PNG_BYTES + 1))
		await git(['-C', f.hostADir, 'add', '--', asset])
		await git(['-C', f.hostADir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'oversized demo artwork'])
		const result = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(result.outcome, 'blocked', result.message)
		assert.match(result.message, /oversized PNG asset/)
		assert.equal((await git(['--git-dir', bare, 'for-each-ref', 'refs/heads'])).trim(), '')
	} finally {
		removeGitFixture(root)
	}
})

test('a shared repository whose default branch is not main', async () => {
	const f = await setupBareAndClones({ branch: 'master' })
	try {
		writeFile(f.hostADir, 'bots/alpha/log/2026-11-30-host-a.md', 'on master\n')
		const pushed = await runGitSync(opts(f, f.hostADir, 'host-a'))
		assert.equal(pushed.outcome, 'pushed', pushed.message)
		const pulled = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(pulled.outcome, 'pulled', pulled.message)
		assert.equal(readText(path.join(f.hostBDir, 'bots', 'alpha', 'log', '2026-11-30-host-a.md')), 'on master\n')
		assert.equal(await git(['--git-dir', f.bare, 'branch', '--list', 'main']), '')

		// A clone of an empty repository whose first commit then came from another device as `master`.
		const bare2 = path.join(f.root, 'second.git')
		await git(['init', '--bare', '-b', 'main', bare2])
		const g: Fixture = { ...f, bare: bare2 }
		const late = path.join(f.root, 'late')
		assert.equal((await runGitSync(opts(g, late, 'host-b'))).outcome, 'synced')
		await git(['--git-dir', bare2, 'symbolic-ref', 'HEAD', 'refs/heads/master'])
		const early = path.join(f.root, 'early')
		await git(['clone', bare2, early])
		writeFile(early, 'bots/alpha/log/2026-11-30-host-a.md', 'first, from host-a\n')
		await git(['-C', early, 'add', '-A'])
		await git(['-C', early, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first'])
		await git(['-C', early, 'push', '-q', 'origin', 'HEAD:refs/heads/master'])
		writeFile(late, 'bots/alpha/log/2026-11-30-host-b.md', 'from host-b\n')
		const merged = await runGitSync(opts(g, late, 'host-b'))
		assert.equal(merged.outcome, 'pushed', merged.message)
		assert.deepEqual((await remoteFiles(bare2, 'master')).sort(), ['bots/alpha/log/2026-11-30-host-a.md', 'bots/alpha/log/2026-11-30-host-b.md'])
		assert.equal(await git(['--git-dir', bare2, 'branch', '--list', 'main']), '')
	} finally {
		removeGitFixture(f.root)
	}
})

test('a failing commit never stops pulling and leaves nothing staged', async () => {
	const f = await setupBareAndClones()
	try {
		writeFile(f.hostADir, 'bots/alpha/log/2026-11-30-host-a.md', 'host-a note\n')
		assert.equal((await runGitSync(opts(f, f.hostADir, 'host-a'))).outcome, 'pushed')

		// A hook that refuses every commit stands in for any commit failure.
		const hooks = path.join(f.root, 'hooks')
		writeFile(hooks, 'pre-commit', '#!/bin/sh\necho "refused by hook" >&2\nexit 1\n')
		await git(['-C', f.hostBDir, 'config', 'core.hooksPath', hooks.replace(/\\/g, '/')])
		if (process.platform !== 'win32') {
			fs.chmodSync(path.join(hooks, 'pre-commit'), 0o755)
		}
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30-host-b.md', 'host-b note\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'error', res.message)
		assert.match(res.message, /^Commit failed, changes stay local:[\s\S]*refused by hook[\s\S]*Pulled 1 commit/)
		assert.equal(readText(path.join(f.hostBDir, 'bots', 'alpha', 'log', '2026-11-30-host-a.md')), 'host-a note\n')
		assert.equal(await git(['-C', f.hostBDir, 'diff', '--cached', '--name-only']), '')

		await git(['-C', f.hostBDir, 'config', '--unset', 'core.hooksPath'])
		const again = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(again.outcome, 'pushed', again.message)
	} finally {
		removeGitFixture(f.root)
	}
})

test('without a git identity, sync commits are made as the device', async () => {
	const f = await setupBareAndClones()
	try {
		const bareCfg = path.join(f.root, 'no-identity.gitconfig')
		fs.writeFileSync(bareCfg, '[user]\n\tuseConfigOnly = true\n', 'utf8')
		const known = await gitRun(['-C', f.hostBDir, 'var', 'GIT_COMMITTER_IDENT'], { env: { GIT_CONFIG_GLOBAL: bareCfg } }).then(
			() => true,
			() => false
		)
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30-host-b.md', 'host-b note\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b', { gitConfigPath: bareCfg }))
		assert.equal(res.outcome, 'pushed', res.message)
		if (!known) {
			assert.equal(await git(['--git-dir', f.bare, 'log', '-1', '--format=%ae', 'main']), 'host-b@bot-context-sync.invalid')
			assert.match((res.notes ?? []).join('\n'), /no user\.name\/user\.email/)
		}
	} finally {
		removeGitFixture(f.root)
	}
})

for (const configured of [false, true]) {
	test(`rebase keeps the original author with ${configured ? 'a configured' : 'no usable'} Git committer identity`, async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-rebase-identity-demo-'))
		const saved = Object.entries(process.env).filter(([name]) => /^(GIT_|EMAIL$)/i.test(name))
		for (const [name] of saved) delete process.env[name]
		process.env.GIT_CONFIG_NOSYSTEM = '1'
		let fixture: Fixture | undefined
		try {
			const cfg = path.join(root, 'isolated.gitconfig')
			const text = `[user]\n\tuseConfigOnly = true\n\tname = Fixture User\n${configured ? '\temail = fixture-user@example.invalid\n' : ''}`
			fs.writeFileSync(cfg, text, 'utf8')
			process.env.GIT_CONFIG_GLOBAL = cfg
			const f = await setupBareAndClones()
			fixture = f
			const atB = ['-C', f.hostBDir]
			if (configured) assert.match(await git([...atB, 'var', 'GIT_COMMITTER_IDENT']), /^Fixture User <fixture-user@example\.invalid>/)
			else await assert.rejects(git([...atB, 'var', 'GIT_COMMITTER_IDENT']))
			writeFile(f.hostADir, 'bots/alpha/log/remote-demo.md', 'remote fixture\n')
			assert.equal((await runGitSync(opts(f, f.hostADir, 'host-a', { gitConfigPath: cfg }))).outcome, 'pushed')
			const local = 'bots/alpha/log/local-demo.md'
			writeFile(f.hostBDir, local, 'local fixture\n')
			await git([...atB, 'add', '--', local])
			await git([...atB, '-c', 'user.email=seed@example.invalid', 'commit', '--author=Original Writer <original@example.invalid>', '-m', 'local fixture'])
			const before = await git([...atB, 'rev-parse', 'HEAD'])
			const configBefore = fs.readFileSync(path.join(f.hostBDir, '.git', 'config'))
			if (!configured) writeFile(f.hostBDir, 'bots/alpha/rules.md', 'unstaged fixture edit\n')
			const result = await runGitSync(opts(f, f.hostBDir, 'host-b', { gitConfigPath: cfg }))
			assert.equal(result.outcome, 'pushed', result.message)
			assert.ok((await git([...atB, 'rev-parse', 'HEAD'])) !== before, 'the local commit was replayed')
			assert.equal(await git(['--git-dir', f.bare, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>', 'main']),
				`Original Writer <original@example.invalid>\n${configured ? 'Fixture User <fixture-user@example.invalid>' : 'host-b <host-b@bot-context-sync.invalid>'}`)
			if (!configured) assert.equal(readText(path.join(f.hostBDir, 'bots/alpha/rules.md')), 'unstaged fixture edit\n')
			assert.deepEqual(fs.readFileSync(path.join(f.hostBDir, '.git', 'config')), configBefore)
			assert.equal(fs.readFileSync(cfg, 'utf8'), text)
		} finally {
			for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) delete process.env[name]
			for (const [name, value] of saved) process.env[name] = value
			if (fixture) removeGitFixture(fixture.root)
			removeGitFixture(root)
		}
	})
}

test('a large batch of changes commits without hitting command-line or output limits', async () => {
	const f = await setupBareAndClones()
	try {
		for (let i = 0; i < 1500; i++) {
			writeFile(f.hostBDir, `bots/alpha/log/batch/a-rather-long-file-name-for-the-limit-${String(i).padStart(4, '0')}.md`, `note ${i}\n`)
		}
		// Over 4 MB of added lines in one file.
		writeFile(f.hostBDir, 'bots/alpha/log/big.md', 'a long line of ordinary log text, nothing secret here\n'.repeat(120_000))
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'pushed', res.message)
		const remote = await remoteFiles(f.bare)
		assert.equal(remote.filter((p) => p.startsWith('bots/alpha/log/batch/')).length, 1500)
		assert.ok(remote.includes('bots/alpha/log/big.md'))
	} finally {
		removeGitFixture(f.root)
	}
})

test('a repoDir with a trailing separator clones; a URL setting that differs from the origin is reported', async () => {
	const f = await setupBareAndClones()
	try {
		const dir = path.join(f.root, 'fresh-slash')
		const res = await runGitSync(opts(f, `${dir}${path.sep}`, 'host-a'))
		assert.equal(res.outcome, 'pulled', res.message)
		assert.ok(fs.existsSync(path.join(dir, 'bots', 'alpha', 'rules.md')))
		assert.equal(fs.existsSync(`${dir}.sync.lock`), false)

		const other = await runGitSync(opts(f, dir, 'host-a', { repoUrl: 'https://user:TOKEN@example.com/other/repo.git' }))
		assert.equal(other.outcome, 'synced', other.message)
		const warning = (other.warnings ?? []).join('\n')
		assert.match(warning, /differs from the origin/)
		assert.equal(warning.includes('TOKEN'), false)
	} finally {
		removeGitFixture(f.root)
	}
})

test('a rebase that fails without a conflict is aborted and reported; nothing is reset', async () => {
	const f = await setupBareAndClones()
	try {
		writeFile(f.hostADir, 'bots/alpha/memory.host-a.md', 'from host-a\n')
		await git(['-C', f.hostADir, 'add', '-A'])
		await git(['-C', f.hostADir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'host-a memory'])
		await git(['-C', f.hostADir, 'push', '-q', 'origin', 'main'])

		// An untracked file in the way of the incoming one: the rebase cannot even start.
		writeFile(f.hostBDir, 'bots/alpha/memory.host-a.md', 'local copy\n')
		writeFile(f.hostBDir, 'bots/alpha/log/2026-11-30-host-b.md', 'host-b note\n')
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(res.outcome, 'error', res.message)
		assert.match(res.message, /Could not rebase onto origin\/main; local commits kept, nothing reset/)
		assert.equal(readText(path.join(f.hostBDir, 'bots', 'alpha', 'memory.host-a.md')), 'local copy\n')
		assert.equal(await git(['-C', f.hostBDir, 'branch', '--list', 'conflict-backup/*']), '')
		assert.match(await git(['-C', f.hostBDir, 'log', '-1', '--format=%s']), /^sync\(host-b\)/)
		assert.equal(fs.existsSync(path.join(f.hostBDir, '.git', 'rebase-merge')), false)

		// A rebase left over from an interrupted run is aborted first.
		fs.rmSync(path.join(f.hostBDir, 'bots', 'alpha', 'memory.host-a.md'))
		await git(['-C', f.hostBDir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'rebase', '--exec', 'exit 1', 'HEAD~1']).catch(() => undefined)
		assert.ok(fs.existsSync(path.join(f.hostBDir, '.git', 'rebase-merge')), 'a rebase is left in progress')
		const resumed = await runGitSync(opts(f, f.hostBDir, 'host-b'))
		assert.equal(resumed.outcome, 'pushed', resumed.message)
		assert.match((resumed.notes ?? []).join('\n'), /aborted a rebase left over/)
	} finally {
		removeGitFixture(f.root)
	}
})

test('a health check that fails for another reason never moves the clone aside', async () => {
	const f = await setupBareAndClones()
	try {
		const missingGit = path.join(f.root, 'no-such-git')
		const health = await checkRepoHealth(missingGit, f.hostBDir, process.env)
		assert.equal(health.ok === false && health.transient, true)
		const res = await runGitSync(opts(f, f.hostBDir, 'host-b', { gitBinary: missingGit }))
		assert.equal(res.outcome, 'error', res.message)
		assert.match(res.message, /Could not check the shared repository/)
		assert.deepEqual(
			fs.readdirSync(f.root).filter((n) => n.includes('.broken-')),
			[]
		)
	} finally {
		removeGitFixture(f.root)
	}
})

test('a broken clone that cannot be moved aside keeps the fresh clone for the next try', async () => {
	if (process.platform !== 'win32') {
		return // Only Windows refuses to rename a folder while a file in it is open.
	}
	const f = await setupBareAndClones()
	try {
		const repoDir = path.join(f.root, 'shared-sync')
		await git(['init', '-q', '-b', 'main', repoDir])
		fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n', 'utf8')
		fs.writeFileSync(path.join(repoDir, 'local-note.md'), 'keep me\n', 'utf8')
		const fd = fs.openSync(path.join(repoDir, 'local-note.md'), 'r')
		let res: Awaited<ReturnType<typeof runGitSync>>
		try {
			res = await runGitSync(opts(f, repoDir, 'host-b'))
		} finally {
			fs.closeSync(fd)
		}
		assert.equal(res.outcome, 'error', res.message)
		assert.match(res.message, /Could not move it aside/)
		assert.ok(fs.existsSync(path.join(`${repoDir}.clone-tmp`, '.git')), 'fresh clone kept')

		// The remote is unreachable now: the swap must reuse the kept clone, not clone again.
		fs.renameSync(f.bare, `${f.bare}.away`)
		const swapped = await runGitSync(opts(f, repoDir, 'host-b'))
		assert.equal(swapped.outcome, 'pulled', swapped.message)
		assert.ok(fs.existsSync(path.join(repoDir, 'bots', 'alpha', 'rules.md')))
		assert.equal(fs.existsSync(`${repoDir}.clone-tmp`), false)
		const backups = fs.readdirSync(f.root).filter((n) => n.startsWith('shared-sync.broken-'))
		assert.equal(fs.readFileSync(path.join(f.root, backups[0] ?? '', 'local-note.md'), 'utf8'), 'keep me\n')
	} finally {
		removeGitFixture(f.root)
	}
})
