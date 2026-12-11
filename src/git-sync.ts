import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { findSecretKind, slugifyHostTag } from './config.ts'
import { redactCredentials, sparseExcludeLine, windowsPathProblem } from './paths.ts'
import { syncDeclaration } from './declaration-git.ts'
import { heartbeatTransaction, type HeartbeatRequest } from './heartbeat-git.ts'
import { removeWithRetry, type CleanupDeps } from './git-cleanup.ts'
import { excludedHost } from './failover.ts'
import { AVATAR_STATE_FILE, validateSharedAvatarAsset } from './avatar-files.ts'
import { decodePng, MAX_PNG_BYTES } from './avatar-png.ts'
import type { Declaration, HostTag, SyncOutcome } from './protocol.ts'

export type SyncOptions = {
	/** Isolated heartbeat transaction, sharing the ordinary sync lock. */
	heartbeat?: HeartbeatRequest
	repoUrl: string
	repoDir: string
	hostTag: HostTag
	pullOnly: boolean
	gitBinary: string
	gitConfigPath?: string
	platform?: NodeJS.Platform
	/** Optional private key for ssh (`-i <key> -o IdentitiesOnly=yes`). */
	sshKeyPath?: string
	/** Root-level single-writer ledger files this host may push (the `rootLedgers` setting); none by default. */
	rootLedgers?: string[]
	/** An explicit Add Role transaction; never collect ordinary sync paths in this mode. */
	declaration?: Declaration
}

export type PushScopeDecision = 'push' | 'unsafe-name' | 'out-of-scope'

function sharedAvatarAsset(file: string): boolean {
	return /^bots\/[^/]+\/avatar\.png$/.test(file) || /^hosts\/logos\/[^/]+\.png$/.test(file)
}

function localIdentityOrAvatar(file: string): boolean {
	return file.split('/').some((part) => {
		const name = part.toLowerCase()
		return name === '.host' || name === 'host.md' || name.startsWith('.host.bot-context-sync-') || name === AVATAR_STATE_FILE ||
			name.startsWith(`${AVATAR_STATE_FILE}.tmp-`) || name.startsWith('avatar.png.tmp-') ||
			(name === 'avatar.png' && !sharedAvatarAsset(file))
	})
}

async function outboundAssetProblem(git: Git, range: string): Promise<string | null> {
	const budget = 32 * 1024 * 1024
	const checked = new Set<string>()
	let remaining = budget
	try {
		const { stdout } = await git(['--no-replace-objects', 'log', '-m', '--root', '--raw', '--no-abbrev', '--no-renames', '--format=', '-z', range], { maxBuffer: MAX_PNG_BYTES })
		const fields = stdout.split('\0')
		for (let i = 0; i < fields.length - 1; i += 2) {
			const record = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([A-Z])$/.exec(fields[i].trim())
			const file = fields[i + 1]
			if (!record || !file) return 'Cannot verify paths in outgoing commits'
			if (localIdentityOrAvatar(file)) return 'Local host identity or avatar files are in commit history'
			if (!sharedAvatarAsset(file)) continue
			const [, mode, oid, status] = record
			if (mode === '000000' && status === 'D' && /^0+$/.test(oid)) continue
			if (windowsPathProblem(file) || !/^100(?:644|755)$/.test(mode)) return `Unsafe path or mode for PNG asset ${file}`
			if (checked.has(oid)) continue
			if (checked.size >= 64 || remaining <= 0) return 'Too many PNG assets or bytes to verify in one sync'
			try {
				const { stdout: blob } = await git(['--no-replace-objects', 'cat-file', 'blob', oid], {
					encoding: 'latin1', maxBuffer: Math.min(remaining, MAX_PNG_BYTES)
				})
				remaining -= blob.length
				decodePng(Uint8Array.from(blob, (byte) => byte.charCodeAt(0)))
			} catch {
				return `Invalid or oversized PNG asset ${file}`
			}
			checked.add(oid)
		}
		return null
	} catch {
		return 'Cannot verify outgoing commit history within the sync limits'
	}
}

/**
 * Whether a repo-relative path (forward slashes) is recent task context this host pushes:
 * `bots/<role>/log/**`, `bots/<role>/memory.<host>.md`, the host's root-level ledgers and manifest,
 * `bots/<role>/avatar.png` and `hosts/logos/*.png`. Everything else (rules, skills, roster,
 * README, other hosts' memory) is pull-only. A path in that scope with a name Windows cannot check
 * out is `unsafe-name`: never pushed (it would stop every Windows device from syncing), reported.
 */
export function pushScopeDecision(file: string, hostTag: HostTag, rootLedgers: readonly string[]): PushScopeDecision {
	const parts = file.split('/')
	if (localIdentityOrAvatar(file) || parts.some((p) => p === '' || p === '.' || p === '..')) {
		return 'out-of-scope'
	}
	let inScope: boolean
	if (sharedAvatarAsset(file)) {
		inScope = true
	} else if (parts.length === 1) {
		inScope = rootLedgers.includes(parts[0])
	} else if (parts[0] === 'hosts') {
		inScope = parts.length === 2 && parts[1] === `${hostTag}.json`
	} else if (parts[0] !== 'bots' || parts.length < 3) {
		inScope = false
	} else if (parts.length === 3) {
		inScope = parts[2] === `memory.${hostTag}.md`
	} else {
		inScope = parts[2] === 'log'
	}
	if (!inScope) {
		return 'out-of-scope'
	}
	return windowsPathProblem(file) ? 'unsafe-name' : 'push'
}

/** See pushScopeDecision: true only for paths this host commits and pushes. */
export function isInPushScope(file: string, hostTag: HostTag, rootLedgers: readonly string[]): boolean {
	return pushScopeDecision(file, hostTag, rootLedgers) === 'push'
}

export type SyncResult = {
	heartbeats?: Record<string, unknown>
	outcome: SyncOutcome
	commitSha: string | null
	message: string
	conflicts: string[]
	lastSyncAt: number
	/** Diagnostics worth logging (environment repairs, broken-repo recovery). */
	notes?: string[]
	/** Problems the sync worked around and the user should see: files not pushed, paths skipped. */
	warnings?: string[]
	declarationCommitted?: boolean
}

const activeSyncs = new Map<string, Promise<SyncResult>>()

function formatStamp(date: Date): string {
	const pad = (n: number): string => String(n).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatCompactStamp(date: Date): string {
	const pad = (n: number): string => String(n).padStart(2, '0')
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function ensureGitConfig(configPath: string): void {
	fs.mkdirSync(path.dirname(configPath), { recursive: true })
	if (!fs.existsSync(configPath)) {
		// This file replaces the global git config for sync runs, so include the user's own config
		// (name, email, credential helpers) first and override only what sync needs.
		const text = [
			'[include]',
			'\tpath = ~/.gitconfig',
			'[commit]',
			'\tgpgsign = false',
			'[pull]',
			'\trebase = true',
			'[rebase]',
			'\tautoStash = true',
			''
		].join('\n')
		fs.writeFileSync(configPath, text, 'utf8')
	}
}

function findEnvKey(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== 'win32') {
		return env[key] !== undefined ? key : undefined
	}
	const lower = key.toLowerCase()
	return Object.keys(env).find((k) => k.toLowerCase() === lower && env[k] !== undefined && env[k] !== '')
}

function quoteForShell(value: string): string {
	// GIT_SSH_COMMAND is run through `sh -c` (Git for Windows ships its own sh), so POSIX quoting works.
	return `'${value.replace(/'/g, `'\\''`)}'`
}

export type GitEnvOptions = {
	configPath: string
	platform: NodeJS.Platform
	/** Optional private key passed to ssh with `-i <key> -o IdentitiesOnly=yes`. */
	sshKeyPath?: string
	/** `core.sshCommand` is set in a git config this sync reads: ssh is left to it (unless sshKeyPath is set). */
	sshCommandConfigured?: boolean
	homeDir?: string
	baseEnv?: NodeJS.ProcessEnv
}

/**
 * Build the environment for git child processes.
 *
 * Orca runs trusted-worker plugins with a reduced environment. On Windows the bundled OpenSSH
 * (`C:\Windows\System32\OpenSSH\ssh.exe`) exits 255 without printing anything when `ProgramData` is
 * missing, so git only reports "Could not read from remote repository". Fill in the well-known
 * per-user and system variables when they are absent; never override values that are present.
 *
 * ssh: the plugin's own command (batch mode, timeouts, the `sshKeyPath` key) is used when
 * `sshKeyPath` is set, or when nothing else chose an ssh: no `GIT_SSH_COMMAND` / `GIT_SSH` in the
 * environment and no `core.sshCommand` in git config.
 */
export function buildGitEnv(options: GitEnvOptions): { env: NodeJS.ProcessEnv; filled: string[] } {
	const platform = options.platform
	const homeDir = options.homeDir ?? os.homedir()
	const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
	const filled: string[] = []
	const fill = (key: string, value: string | undefined): void => {
		if (!value || findEnvKey(env, key, platform)) {
			return
		}
		env[key] = value
		filled.push(key)
	}

	if (platform === 'win32') {
		const get = (key: string): string | undefined => {
			const found = findEnvKey(env, key, platform)
			return found ? env[found] : undefined
		}
		const systemDrive = get('SystemDrive') ?? 'C:'
		fill('SystemDrive', systemDrive)
		fill('SystemRoot', get('windir') ?? `${systemDrive}\\Windows`)
		fill('windir', get('SystemRoot'))
		fill('ProgramData', get('ALLUSERSPROFILE') ?? `${systemDrive}\\ProgramData`)
		fill('ALLUSERSPROFILE', get('ProgramData'))
		fill('USERPROFILE', homeDir)
		fill('HOME', get('USERPROFILE'))
		const parsed = path.win32.parse(get('USERPROFILE') ?? homeDir)
		fill('HOMEDRIVE', parsed.root.replace(/\\$/, ''))
		fill('HOMEPATH', (get('USERPROFILE') ?? homeDir).slice(parsed.root.replace(/\\$/, '').length))
		fill('APPDATA', path.win32.join(get('USERPROFILE') ?? homeDir, 'AppData', 'Roaming'))
		fill('LOCALAPPDATA', path.win32.join(get('USERPROFILE') ?? homeDir, 'AppData', 'Local'))
		fill('TEMP', path.win32.join(get('LOCALAPPDATA') ?? homeDir, 'Temp'))
		fill('TMP', get('TEMP'))
	} else {
		fill('HOME', homeDir)
	}

	env.GIT_TERMINAL_PROMPT = '0'
	env.GIT_CONFIG_GLOBAL = options.configPath
	// Every path the plugin hands to git is a file name, never a pattern (`*`, `?` and `:` are literal).
	env.GIT_LITERAL_PATHSPECS = '1'

	const key = options.sshKeyPath?.trim()
	const hasValue = (name: string): boolean => {
		const found = findEnvKey(env, name, platform)
		return found !== undefined && (env[found] ?? '') !== ''
	}
	const userChoseSsh = hasValue('GIT_SSH_COMMAND') || hasValue('GIT_SSH') || options.sshCommandConfigured === true
	if (key || !userChoseSsh) {
		const winSsh = 'C:/Windows/System32/OpenSSH/ssh.exe'
		const sshBin =
			platform === 'win32' ? (fs.existsSync(winSsh) ? winSsh : 'ssh') : fs.existsSync('/usr/bin/ssh') ? '/usr/bin/ssh' : 'ssh'
		const sshArgs = ['-o BatchMode=yes', '-o ConnectTimeout=15', '-o ServerAliveInterval=5']
		if (key) {
			sshArgs.push(`-i ${quoteForShell(key.replace(/\\/g, '/'))}`, '-o IdentitiesOnly=yes')
		}
		const found = findEnvKey(env, 'GIT_SSH_COMMAND', platform)
		if (found && found !== 'GIT_SSH_COMMAND') {
			delete env[found]
		}
		env.GIT_SSH_COMMAND = `${sshBin} ${sshArgs.join(' ')}`
	}
	return { env, filled }
}

/** Per-operation timeouts: network operations on a cold clone can easily exceed a minute. */
export const GIT_TIMEOUTS = {
	local: 45_000,
	network: 180_000,
	clone: 600_000
} as const

/** Output cap for git commands that list or diff the whole tree; logs can be large. */
const LARGE_OUTPUT = 256 * 1024 * 1024

type ExecError = Error & { code?: number | string; signal?: string | null; killed?: boolean; stderr?: string; cmd?: string; syscall?: string }

/** Turn an execFile failure into a one-line-per-fact message that keeps git/ssh stderr verbatim. */
export function describeGitError(err: unknown, timeoutMs?: number): string {
	if (!(err instanceof Error)) {
		return String(err)
	}
	const e = err as ExecError
	const stderr = (e.stderr ?? '').trim()
	const parts: string[] = []
	if (e.killed || e.signal) {
		parts.push(
			`git was killed${e.signal ? ` (${e.signal})` : ''}${timeoutMs ? ` after the ${Math.round(timeoutMs / 1000)}s timeout` : ''}`
		)
	} else if (e.code !== undefined && !(e.syscall && !e.syscall.startsWith('spawn'))) {
		// A Node filesystem error (EPERM from a rename on Windows) is not a git exit; its message names the call.
		parts.push(`git exited with ${e.code}`)
	}
	if (stderr.length > 0) {
		parts.push(stderr)
	} else {
		parts.push(e.message.split(/\r?\n/)[0] ?? e.message)
	}
	// ssh normally explains itself (host key, publickey...). When the only stderr is git's generic
	// message, ssh died silently — on Windows that means its environment is incomplete.
	if (/Could not read from remote repository/.test(stderr) && !/ssh|publickey|host key|Connection|resolve/i.test(stderr)) {
		parts.push('(ssh printed nothing before failing: check the ssh binary, its environment and the key in use)')
	}
	return redactCredentials(parts.join('\n'))
}

type RunOptions = { timeout?: number; maxBuffer?: number; input?: string; encoding?: 'latin1' }
type GitOutput = { stdout: string; stderr: string }

function runGit(gitBinary: string, args: readonly string[], env: NodeJS.ProcessEnv, opts: RunOptions = {}): Promise<GitOutput> {
	const timeoutMs = opts.timeout ?? GIT_TIMEOUTS.local
	return new Promise((resolve, reject) => {
		const child = execFile(
			gitBinary,
			args,
			{ env, timeout: timeoutMs, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, windowsHide: true, encoding: opts.encoding ?? 'utf8' },
			(error, stdout, stderr) => {
				if (error) {
					Object.assign(error, { stdout, stderr, timeoutMs })
					reject(error)
					return
				}
				resolve({ stdout, stderr })
			}
		)
		// Nothing the plugin runs waits for input; close stdin so nothing can.
		child.stdin?.end(opts.input ?? '')
	})
}

function errorText(err: unknown): string {
	const timeoutMs = err instanceof Error ? (err as { timeoutMs?: number }).timeoutMs : undefined
	return describeGitError(err, timeoutMs)
}

function exitCode(err: unknown): number | string | undefined {
	return err instanceof Error ? (err as ExecError).code : undefined
}

/** Run git in one repository. `state.prefix` holds options for every call (see skip mode below). */
type Git = (args: readonly string[], opts?: RunOptions) => Promise<GitOutput>

function repoGit(gitBinary: string, repoDir: string, env: NodeJS.ProcessEnv, state: { prefix: string[] }): Git {
	return (args, opts) => runGit(gitBinary, [...state.prefix, '-C', repoDir, ...args], env, opts)
}

/** NUL-separated file names (`<subcommand> -z …`), never quoted. */
async function nameList(git: Git, args: readonly string[]): Promise<string[]> {
	const [sub, ...rest] = args
	const { stdout } = await git(['-c', 'core.quotePath=false', sub, '-z', ...rest], { maxBuffer: LARGE_OUTPUT })
	return stdout.split('\0').filter(Boolean)
}

/** Whether HEAD names a commit (false on a branch without commits, such as a clone of an empty repository). */
async function headExists(git: Git): Promise<boolean> {
	return git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then(
		() => true,
		() => false
	)
}

export type RepoHealth = { ok: true; empty: boolean } | { ok: false; reason: string; transient: boolean }

/**
 * Detect a repository that cannot be synced: HEAD pointing at the `.invalid` placeholder that an
 * interrupted `git clone` leaves behind. A HEAD on a branch without a commit is a clone of an empty
 * repository (`empty`). A check that fails for another reason (timeout, git missing) is
 * `transient`: never a reason to move the folder aside.
 */
export async function checkRepoHealth(gitBinary: string, repoDir: string, env: NodeJS.ProcessEnv): Promise<RepoHealth> {
	const headFile = path.join(repoDir, '.git', 'HEAD')
	let head = ''
	try {
		head = fs.readFileSync(headFile, 'utf8').trim()
	} catch {
		return { ok: false, reason: `missing ${headFile}`, transient: false }
	}
	if (/refs\/heads\/\.invalid\b/.test(head)) {
		return { ok: false, reason: `HEAD points to refs/heads/.invalid (an interrupted clone)`, transient: false }
	}
	try {
		await runGit(gitBinary, ['-C', repoDir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], env)
		return { ok: true, empty: false }
	} catch (err) {
		if (exitCode(err) === 1 && /^ref: refs\/heads\/\S+$/.test(head)) {
			return { ok: true, empty: true }
		}
		if (exitCode(err) === 1) {
			return { ok: false, reason: `HEAD (${head}) has no commit`, transient: false }
		}
		return { ok: false, reason: `could not read HEAD: ${errorText(err)}`, transient: true }
	}
}

type LockResult = { ok: true } | { ok: false; busy: true } | { ok: false; busy: false; error: string }

function acquireLock(lockFile: string): LockResult {
	try {
		fs.mkdirSync(path.dirname(lockFile), { recursive: true })
	} catch (err) {
		return { ok: false, busy: false, error: err instanceof Error ? err.message : String(err) }
	}
	try {
		if (fs.existsSync(lockFile)) {
			const stat = fs.statSync(lockFile)
			if (Date.now() - stat.mtimeMs < 10 * 60 * 1000) {
				return { ok: false, busy: true }
			}
			fs.rmSync(lockFile, { force: true })
		}
		fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' })
		return { ok: true }
	} catch (err) {
		if ((err as { code?: string }).code === 'EEXIST') {
			return { ok: false, busy: true }
		}
		return { ok: false, busy: false, error: err instanceof Error ? err.message : String(err) }
	}
}

export async function releaseLock(lockFile: string, deps?: CleanupDeps): Promise<string[]> {
	return await removeWithRetry(lockFile, false, deps) ? [] : ['Sync lock cleanup failed; lock remains and may block subsequent sync (cleanupWarning)']
}

/** Find any unresolved `.conflict-*.md` files left under `bots/`. */
export function listConflictFiles(repoDir: string): string[] {
	const botsDir = path.join(repoDir, 'bots')
	if (!fs.existsSync(botsDir)) {
		return []
	}
	const found: string[] = []
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				walk(full)
			} else if (/\.conflict-[^/\\]+\.md$/.test(entry.name)) {
				found.push(path.relative(repoDir, full).replace(/\\/g, '/'))
			}
		}
	}
	walk(botsDir)
	return found.sort()
}

export type SecretFinding = { file: string; line: number; kind: string }

/**
 * Added lines of a `git diff -U0 --src-prefix=a/ --dst-prefix=b/` that look like a secret, with the
 * file and the line number in the new version.
 */
export function findAddedSecrets(diffText: string): SecretFinding[] {
	const findings: SecretFinding[] = []
	let file: string | null = null
	let inHeader = false
	let line = 0
	for (const raw of diffText.split('\n')) {
		if (raw.startsWith('diff --git ')) {
			inHeader = true
			file = null
			continue
		}
		if (inHeader) {
			if (raw.startsWith('+++ ')) {
				const name = raw.slice(4).replace(/\r$/, '')
				file = name === '/dev/null' ? null : name.startsWith('b/') ? name.slice(2) : name
				continue
			}
			if (!raw.startsWith('@@ ')) {
				continue
			}
			inHeader = false
		}
		if (raw.startsWith('@@ ')) {
			line = Number.parseInt(/\+(\d+)/.exec(raw)?.[1] ?? '0', 10)
			continue
		}
		if (raw.startsWith('+')) {
			const kind = findSecretKind(raw.slice(1))
			if (kind && file) {
				findings.push({ file, line, kind })
			}
			line += 1
		} else if (raw.startsWith(' ')) {
			line += 1
		}
	}
	return findings
}

function isNetworkFailure(err: unknown): boolean {
	const msg = err instanceof Error ? `${err.message} ${(err as { stderr?: string }).stderr ?? ''}` : String(err)
	return /could not resolve|connection|timed out|network|unreachable|reset by peer|broken pipe|ssh:|permission denied \(publickey\)|kex_exchange/i.test(
		msg
	)
}

/** Split file names into command lines that stay well under the Windows limit (about 32,000 characters). */
function chunkPaths(files: readonly string[], maxChars = 8000): string[][] {
	const chunks: string[][] = []
	let current: string[] = []
	let size = 0
	for (const f of files) {
		if (current.length > 0 && size + f.length + 1 > maxChars) {
			chunks.push(current)
			current = []
			size = 0
		}
		current.push(f)
		size += f.length + 1
	}
	if (current.length > 0) {
		chunks.push(current)
	}
	return chunks
}

/** Write a NUL-separated pathspec file inside `.git`, so long file lists never hit the command-line limit. */
function writePathspecFile(repoDir: string, files: readonly string[]): string {
	const file = path.join(repoDir, '.git', 'bot-sync-pathspec')
	fs.writeFileSync(file, files.map((f) => `${f}\0`).join(''), 'utf8')
	return file
}

function pathspecArgs(file: string): string[] {
	return [`--pathspec-from-file=${file}`, '--pathspec-file-nul']
}

function listSome(items: readonly string[], max = 5): string {
	return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`
}

/** Strip a trailing `/` and `.git`, so equivalent spellings of one repository compare equal. */
function normalizeRepoUrl(url: string): string {
	return url.trim().replace(/\/+$/, '').replace(/\.git$/, '')
}

// ---- Windows: skip paths this computer cannot check out --------------------------------------
//
// A path Windows cannot hold (`a:b.md`, `nul`, `x.`) in the shared repository makes every checkout
// on Windows fail. The plugin never pushes one, but an older version or a hand commit on macOS or
// Linux can. On Windows such paths are then skipped: sparse-checkout patterns keep them out of the
// working tree (verified with git itself first), and every git command of the sync runs with
// `core.protectNTFS=false` so the index can still hold them; the paths stay in the repository
// untouched. Without that option, git commits from such an index silently drop the paths, so the
// option is passed on every call while the patterns are in place, and a push that would delete a
// skipped path is refused.

const SKIP_MARKER = '# bot-context-sync: paths this computer cannot check out'
const PROTECT_NTFS_OFF = ['-c', 'core.protectNTFS=false']

function sparseFile(repoDir: string): string {
	return path.join(repoDir, '.git', 'info', 'sparse-checkout')
}

/** Whether skip mode's patterns are in place in this clone. */
export function skipModeActive(repoDir: string): boolean {
	try {
		return fs.readFileSync(sparseFile(repoDir), 'utf8').startsWith(SKIP_MARKER)
	} catch {
		return false
	}
}

type TreeEntry = { path: string; mode: string }

async function treeEntries(git: Git, rev: string): Promise<TreeEntry[]> {
	const { stdout } = await git(['ls-tree', '-r', '-z', '--full-tree', rev], { maxBuffer: LARGE_OUTPUT })
	return stdout
		.split('\0')
		.filter(Boolean)
		.map((line) => {
			const tab = line.indexOf('\t')
			return { mode: line.slice(0, tab).split(' ')[0] ?? '', path: line.slice(tab + 1) }
		})
}

function unsafeOnWindows(entries: readonly TreeEntry[]): string[] {
	return entries.filter((e) => windowsPathProblem(e.path, e.mode) !== null).map((e) => e.path)
}

type SkipSetup = { ok: true; skipped: string[] } | { ok: false; reason: string }

/** Write and verify the patterns that keep `unsafe` out of the working tree. */
async function enterSkipMode(git: Git, repoDir: string, unsafe: readonly string[], allPaths: readonly string[]): Promise<SkipSetup> {
	const file = sparseFile(repoDir)
	if (fs.existsSync(file) && !skipModeActive(repoDir)) {
		return { ok: false, reason: `${file} holds sparse-checkout patterns set up by hand` }
	}
	const configured = await git(['config', '--get', 'core.sparseCheckout']).then(
		(r) => r.stdout.trim(),
		() => ''
	)
	if (configured === 'true' && !skipModeActive(repoDir)) {
		return { ok: false, reason: 'sparse checkout is configured by hand in this folder' }
	}
	const sorted = [...new Set(unsafe)].sort()
	const text = `${[`${SKIP_MARKER} (Windows). Managed by Bot Context Sync; removed once they are gone.`, '/*', ...sorted.map(sparseExcludeLine)].join('\n')}\n`
	const rulesFile = path.join(repoDir, '.git', 'bot-sync-sparse-rules')
	let included: Set<string>
	try {
		fs.writeFileSync(rulesFile, text, 'utf8')
		const { stdout } = await git(['sparse-checkout', 'check-rules', '-z', '--no-cone', '--rules-file', rulesFile], {
			input: allPaths.map((p) => `${p}\0`).join(''),
			maxBuffer: LARGE_OUTPUT
		})
		included = new Set(stdout.split('\0').filter(Boolean))
	} catch (err) {
		return { ok: false, reason: `git cannot verify sparse-checkout patterns here (Git 2.42 or newer is needed): ${errorText(err)}` }
	} finally {
		fs.rmSync(rulesFile, { force: true })
	}
	const leaked = sorted.filter((p) => included.has(p))
	if (leaked.length > 0) {
		return { ok: false, reason: `no pattern excludes ${listSome(leaked)}` }
	}
	const unsafeSet = new Set(sorted)
	const collateral = allPaths.filter((p) => !included.has(p) && !unsafeSet.has(p))
	fs.mkdirSync(path.dirname(file), { recursive: true })
	let current: string | null = null
	try {
		current = fs.readFileSync(file, 'utf8')
	} catch {
		// first time
	}
	if (current !== text) {
		fs.writeFileSync(file, text, 'utf8')
	}
	if (configured !== 'true') {
		await git(['config', 'core.sparseCheckout', 'true'])
	}
	const cone = await git(['config', '--get', 'core.sparseCheckoutCone']).then(
		(r) => r.stdout.trim(),
		() => ''
	)
	if (cone !== 'false') {
		await git(['config', 'core.sparseCheckoutCone', 'false'])
	}
	return { ok: true, skipped: [...sorted, ...new Set(collateral)] }
}

/** Bring every path back into the working tree and remove skip mode's patterns and settings. */
async function leaveSkipMode(git: Git, repoDir: string): Promise<void> {
	fs.writeFileSync(sparseFile(repoDir), `${SKIP_MARKER} (Windows). Managed by Bot Context Sync.\n/*\n`, 'utf8')
	await git(['sparse-checkout', 'reapply'])
	await git(['config', '--unset', 'core.sparseCheckout']).catch(() => undefined)
	await git(['config', '--unset', 'core.sparseCheckoutCone']).catch(() => undefined)
	fs.rmSync(sparseFile(repoDir), { force: true })
}

function skippedWarning(skipped: readonly string[]): string {
	return `Skipped ${skipped.length} path(s) Windows cannot check out; they stay in the shared repository but not on this computer. Rename them on a macOS or Linux computer: ${listSome(skipped)}`
}

// ---- clone -------------------------------------------------------------------------------------

type CloneAttempt =
	| { ok: true; dir: string; empty: boolean; skipped: string[] }
	| { ok: false; error: string; offline: boolean }

type CloneContext = {
	repoUrl: string
	repoDir: string
	gitBinary: string
	env: NodeJS.ProcessEnv
	platform: NodeJS.Platform
}

/** A healthy, checked-out clone of the same repository left in the scratch folder by a swap that failed. */
async function reusableClone(ctx: CloneContext, dir: string): Promise<boolean> {
	if (!fs.existsSync(path.join(dir, '.git'))) {
		return false
	}
	const health = await checkRepoHealth(ctx.gitBinary, dir, ctx.env)
	if (!health.ok || health.empty) {
		return false
	}
	const origin = await runGit(ctx.gitBinary, ['-C', dir, 'config', '--get', 'remote.origin.url'], ctx.env).then(
		(r) => r.stdout.trim(),
		() => ''
	)
	return origin !== '' && normalizeRepoUrl(origin) === normalizeRepoUrl(ctx.repoUrl)
}

/**
 * Clone into a sibling scratch folder so an interrupted or failed clone never leaves a half-made
 * repository (HEAD -> refs/heads/.invalid) at `repoDir`. The scratch folder belongs to this plugin.
 * The working tree is filled after the clone, so on Windows paths it cannot hold can be skipped.
 */
async function cloneToTemp(ctx: CloneContext): Promise<CloneAttempt> {
	const dir = `${ctx.repoDir}.clone-tmp`
	fs.mkdirSync(path.dirname(ctx.repoDir), { recursive: true })
	if (await reusableClone(ctx, dir)) {
		return { ok: true, dir, empty: false, skipped: [] }
	}
	fs.rmSync(dir, { recursive: true, force: true })
	try {
		await runGit(ctx.gitBinary, ['clone', '--no-checkout', '--', ctx.repoUrl, dir], ctx.env, { timeout: GIT_TIMEOUTS.clone })
	} catch (err) {
		fs.rmSync(dir, { recursive: true, force: true })
		return { ok: false, error: errorText(err), offline: isNetworkFailure(err) }
	}
	const health = await checkRepoHealth(ctx.gitBinary, dir, ctx.env)
	if (!health.ok) {
		fs.rmSync(dir, { recursive: true, force: true })
		return { ok: false, error: `fresh clone is unusable: ${health.reason}`, offline: false }
	}
	if (health.empty) {
		return { ok: true, dir, empty: true, skipped: [] }
	}
	const state = { prefix: [] as string[] }
	const git = repoGit(ctx.gitBinary, dir, ctx.env, state)
	let skipped: string[] = []
	try {
		if (ctx.platform === 'win32') {
			const entries = await treeEntries(git, 'HEAD')
			const unsafe = unsafeOnWindows(entries)
			if (unsafe.length > 0) {
				const setup = await enterSkipMode(git, dir, unsafe, entries.map((e) => e.path))
				if (!setup.ok) {
					throw new Error(`it holds path(s) Windows cannot check out (${listSome(unsafe)}) that cannot be skipped: ${setup.reason}`)
				}
				state.prefix = PROTECT_NTFS_OFF
				skipped = setup.skipped
			}
		}
		await git(['reset', '-q', '--hard', 'HEAD'])
	} catch (err) {
		fs.rmSync(dir, { recursive: true, force: true })
		return { ok: false, error: `fresh clone could not be checked out: ${errorText(err)}`, offline: false }
	}
	return { ok: true, dir, empty: false, skipped }
}

// ---- sync --------------------------------------------------------------------------------------

/** Delete `conflict-backup/*` branches older than 30 days (their names carry the time). */
async function pruneBackupBranches(git: Git): Promise<void> {
	const { stdout } = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/conflict-backup/'])
	for (const name of stdout.split(/\r?\n/).filter(Boolean)) {
		const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name)
		if (!m) {
			continue
		}
		const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
		if (Date.now() - at > 30 * 24 * 60 * 60 * 1000) {
			await git(['branch', '-D', name]).catch(() => undefined)
		}
	}
}

async function performGitSync(options: SyncOptions): Promise<SyncResult> {
	const platform = options.platform ?? process.platform
	const repoDir = path.resolve(options.repoDir)
	const gitBinary = options.gitBinary
	const gitConfigPath = options.gitConfigPath ?? path.join(path.dirname(repoDir), 'git-sync.gitconfig')
	const notes: string[] = []
	const warnings: string[] = []
	const result = (outcome: SyncOutcome, message: string, commitSha: string | null = null): SyncResult => ({
		outcome,
		commitSha,
		message: redactCredentials(message),
		conflicts: listConflictFiles(repoDir),
		lastSyncAt: Date.now(),
		notes,
		warnings
	})
	if (options.heartbeat && (options.heartbeat.hostTag !== options.hostTag || excludedHost(options) || excludedHost(options.heartbeat))) {
		return result('error', 'Heartbeat publication forbidden or host identity mismatched')
	}

	try {
		ensureGitConfig(gitConfigPath)
	} catch (err) {
		return result('error', `Cannot write ${gitConfigPath}: ${err instanceof Error ? err.message : String(err)}`)
	}
	const gitDir = path.join(repoDir, '.git')
	const probe = buildGitEnv({ configPath: gitConfigPath, platform, sshKeyPath: options.sshKeyPath }).env
	const sshCommandConfigured = await runGit(
		gitBinary,
		[...(fs.existsSync(gitDir) ? ['-C', repoDir] : []), 'config', '--get', 'core.sshCommand'],
		probe
	).then(
		(r) => r.stdout.trim() !== '',
		() => false
	)
	const { env, filled } = buildGitEnv({ configPath: gitConfigPath, platform, sshKeyPath: options.sshKeyPath, sshCommandConfigured })
	if (filled.length > 0) {
		notes.push(`filled missing env for git/ssh: ${filled.join(', ')}`)
	}

	const lockFile = `${repoDir}.sync.lock`
	if (options.heartbeat && !options.heartbeat.active()) return result('idle', 'Heartbeat operation cancelled')
	const lock = acquireLock(lockFile)
	if (!lock.ok) {
		if (!lock.busy) {
			return result('error', `Cannot create the sync lock ${lockFile}: ${lock.error}`)
		}
		const sha = await runGit(gitBinary, ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], env).then(
			(r) => r.stdout.trim() || null,
			() => null
		)
		return result('idle', 'Sync already in progress', sha)
	}

	const skip = { prefix: [] as string[], skipped: [] as string[] }
	const git = repoGit(gitBinary, repoDir, env, skip)
	const headSha = (): Promise<string | null> =>
		git(['rev-parse', '--short', 'HEAD']).then(
			(r) => r.stdout.trim() || null,
			() => null
		)

	try {
		if (options.heartbeat) {
			const request = options.heartbeat
			const explicitEnv = { ...env }
			for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete explicitEnv[key]
			const call = async (args: string[], index?: string): Promise<string> => {
				if (!request.active()) throw new Error('Heartbeat operation cancelled')
				return (await runGit(gitBinary, ['-C', repoDir, ...args], index ? { ...explicitEnv, GIT_INDEX_FILE: index } : explicitEnv, { timeout: 15_000, maxBuffer: 64 * 1024 })).stdout
			}
			try {
				const origin = (await call(['config', '--get', 'remote.origin.url'])).trim()
				if (normalizeRepoUrl(origin) !== normalizeRepoUrl(options.repoUrl)) throw new Error('origin does not match configured repository')
				const heartbeats = await heartbeatTransaction(repoDir, { ...request, pullOnly: options.pullOnly || request.pullOnly, onCleanupWarning: (warning) => warnings.push(warning) }, call)
				return { ...result('synced', 'Heartbeat transaction completed'), heartbeats }
			} catch { return result('error', 'Heartbeat Git transaction failed; remote state or publication unconfirmed') }
		}
		if (options.declaration) {
			if (options.pullOnly) return result('error', 'Add Role is not available in pull-only mode')
			let declarationCommitted = false
			try {
				const explicitEnv = { ...env }
				for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete explicitEnv[key]
				const call = async (args: string[], network = false, index?: string): Promise<string> => (await runGit(
					gitBinary, ['-C', repoDir, ...args], index ? { ...explicitEnv, GIT_INDEX_FILE: index } : explicitEnv,
					{ timeout: network ? GIT_TIMEOUTS.network : undefined, maxBuffer: LARGE_OUTPUT }
				)).stdout
				const origin = (await call(['config', '--get', 'remote.origin.url'])).trim()
				if (normalizeRepoUrl(origin) !== normalizeRepoUrl(options.repoUrl)) throw new Error('Shared repository URL and origin differ; check Settings before declaring a role')
				const declared = await syncDeclaration({ repoDir, declaration: options.declaration, call, localCommit: () => { declarationCommitted = true } })
				return result(declared.published ? 'pushed' : 'synced', declared.message, await headSha())
			} catch (err) {
				return { ...result(isNetworkFailure(err) ? 'offline' : 'error', errorText(err), await headSha()), declarationCommitted }
			}
		}
		// ---- the clone ---------------------------------------------------------------------------
		const cloneCtx: CloneContext = { repoUrl: options.repoUrl, repoDir, gitBinary, env, platform }
		let recoveryNote = ''
		let cloned: { empty: boolean; skipped: string[] } | null = null
		if (fs.existsSync(gitDir)) {
			const health = await checkRepoHealth(gitBinary, repoDir, env)
			if (!health.ok && health.transient) {
				return result('error', `Could not check the shared repository at ${repoDir}: ${health.reason}`)
			}
			if (!health.ok) {
				// Clone next to it first; only swap when the fresh clone is healthy, so a failing remote never
				// costs the user the old folder and repeated failures do not pile up backups.
				const fresh = await cloneToTemp(cloneCtx)
				if (!fresh.ok) {
					return result(
						'error',
						`Shared repository at ${repoDir} is broken: ${health.reason}. Re-clone failed, folder left untouched:\n${fresh.error}`
					)
				}
				const backup = `${repoDir}.broken-${formatCompactStamp(new Date())}`
				try {
					fs.renameSync(repoDir, backup)
				} catch (err) {
					// Keep the fresh clone: the next sync retries the swap without cloning again.
					return result(
						'error',
						`Shared repository at ${repoDir} is broken: ${health.reason}. Could not move it aside (is a program using a file in it?): ${err instanceof Error ? err.message : String(err)}`
					)
				}
				try {
					fs.renameSync(fresh.dir, repoDir)
				} catch (err) {
					try {
						fs.renameSync(backup, repoDir)
					} catch {
						// The old folder stays at the backup path; the next sync clones again.
					}
					return result('error', `Could not move the fresh clone into ${repoDir}: ${err instanceof Error ? err.message : String(err)}`)
				}
				recoveryNote = `Broken shared repository (${health.reason}) moved to ${backup}; re-cloned. `
				notes.push(recoveryNote.trim())
				cloned = fresh
			}
		} else {
			if (fs.existsSync(repoDir) && fs.readdirSync(repoDir).length > 0) {
				return result('error', `${repoDir} exists but is not a git repository; move it aside so it can be cloned`)
			}
			const fresh = await cloneToTemp(cloneCtx)
			if (!fresh.ok) {
				return result(fresh.offline ? 'offline' : 'error', `Clone failed: ${fresh.error}`)
			}
			if (fs.existsSync(repoDir)) {
				fs.rmdirSync(repoDir)
			}
			fs.renameSync(fresh.dir, repoDir)
			cloned = fresh
		}
		if (cloned) {
			await git(['config', 'commit.gpgsign', 'false'])
			await git(['config', 'pull.rebase', 'true'])
			if (cloned.skipped.length > 0) {
				warnings.push(skippedWarning(cloned.skipped))
			}
			if (cloned.empty) {
				return result(
					'synced',
					`${recoveryNote}Cloned the shared repository; it is empty, and the first sync with changes pushes to it`
				)
			}
			const sha = await headSha()
			return result('pulled', `${recoveryNote}Cloned shared repository (${sha ?? 'head'})`, sha)
		}

		if (skipModeActive(repoDir)) {
			skip.prefix = PROTECT_NTFS_OFF
		}

		// ---- leftovers of an interrupted run ------------------------------------------------------
		if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
			await git(['rebase', '--abort']).catch(() => undefined)
			notes.push('aborted a rebase left over from an interrupted sync')
		}
		const indexLock = path.join(gitDir, 'index.lock')
		try {
			// The sync lock is held, so no sync of ours is running; a git that held the index this long was killed.
			if (Date.now() - fs.statSync(indexLock).mtimeMs > 10 * 60 * 1000) {
				fs.rmSync(indexLock, { force: true })
				notes.push('removed a stale .git/index.lock left by an interrupted git command')
			}
		} catch {
			// no lock file
		}

		const origin = await git(['config', '--get', 'remote.origin.url']).then(
			(r) => r.stdout.trim(),
			() => ''
		)
		if (origin && normalizeRepoUrl(origin) !== normalizeRepoUrl(options.repoUrl)) {
			warnings.push(
				`The repository URL setting (${options.repoUrl}) differs from the origin of ${repoDir} (${origin}); syncing with the origin. To switch repositories, move that folder aside.`
			)
		}

		if (platform === 'win32' && skip.prefix.length === 0 && (await headExists(git))) {
			const unsafe = unsafeOnWindows(await treeEntries(git, 'HEAD'))
			if (unsafe.length > 0) {
				// Git could never have filled the index from this HEAD (a clone made by hand whose checkout
				// failed); a commit from it would delete those paths from the shared repository.
				return result(
					'error',
					`${repoDir} was checked out without the paths Windows cannot hold (${listSome(unsafe)}). Move the folder aside; the next sync clones it again and skips them.`
				)
			}
		}

		// ---- commit this host's changes -----------------------------------------------------------
		const rootLedgers = options.rootLedgers ?? []
		let committedLocally = false
		let commitError: string | null = null
		const blocked: SecretFinding[] = []
		if (!options.pullOnly) {
			let staged: string[] = []
			try {
				// Stage only recent task context, by explicit path; never `git add -A`.
				const { stdout: statusRaw } = await git(
					['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
					{ maxBuffer: LARGE_OUTPUT }
				)
				const inScope: string[] = []
				const unsafe: string[] = []
				for (const entry of statusRaw.split('\0')) {
					if (entry.length < 4) {
						continue
					}
					const file = entry.slice(3)
					const decision = pushScopeDecision(file, options.hostTag, rootLedgers)
					if (decision === 'push') {
						if (sharedAvatarAsset(file)) {
							try {
								validateSharedAvatarAsset(repoDir, file)
							} catch {
								warnings.push(`Not pushed: invalid or unsafe PNG asset ${file}`)
								continue
							}
						}
						inScope.push(file)
					} else if (decision === 'unsafe-name') {
						unsafe.push(file)
					}
				}
				if (unsafe.length > 0) {
					warnings.push(
						`Not pushed: ${unsafe.length} file(s) whose names Windows cannot check out (avoid <>:"|?*\\, a trailing dot or space, and names like NUL); rename them: ${listSome(unsafe)}`
					)
				}
				if (inScope.length > 0) {
					staged = inScope
					await git(['add', ...pathspecArgs(writePathspecFile(repoDir, inScope))])
					const inScopeSet = new Set(inScope)
					staged = (await nameList(git, ['diff', '--cached', '--name-only', '--no-renames'])).filter((f) => inScopeSet.has(f))
					for (const chunk of chunkPaths(staged)) {
						const { stdout: diff } = await git(
							[
								'-c',
								'core.quotePath=false',
								'diff',
								'--cached',
								'-U0',
								'--no-color',
								'--no-ext-diff',
								'--no-renames',
								'--src-prefix=a/',
								'--dst-prefix=b/',
								'--',
								...chunk
							],
							{ maxBuffer: LARGE_OUTPUT }
						)
						blocked.push(...findAddedSecrets(diff))
					}
					if (blocked.length > 0) {
						const blockedFiles = [...new Set(blocked.map((f) => f.file))]
						await git(['reset', '-q', ...pathspecArgs(writePathspecFile(repoDir, blockedFiles))])
						const blockedSet = new Set(blockedFiles)
						staged = staged.filter((f) => !blockedSet.has(f))
					}
					if (staged.length > 0) {
						const identity = await git(['var', 'GIT_COMMITTER_IDENT']).then(
							() => [] as string[],
							() => {
								notes.push(
									`git has no user.name/user.email on this computer; sync commits are made as "${options.hostTag} <${options.hostTag}@bot-context-sync.invalid>"`
								)
								return ['-c', `user.name=${options.hostTag}`, '-c', `user.email=${options.hostTag}@bot-context-sync.invalid`]
							}
						)
						// `--only`: commit exactly these paths, even if something else was staged by hand.
						await git([
							...identity,
							'-c',
							'commit.gpgsign=false',
							'commit',
							'--only',
							...pathspecArgs(writePathspecFile(repoDir, staged)),
							'-m',
							`sync(${options.hostTag}): ${formatStamp(new Date())}`
						])
						committedLocally = true
					}
				}
			} catch (err) {
				commitError = errorText(err)
				if (staged.length > 0 && !committedLocally) {
					// Never leave this host's files half-staged; the next sync starts over.
					await git(['reset', '-q', ...pathspecArgs(writePathspecFile(repoDir, staged))]).catch(() => undefined)
				}
			}
		}
		const blockedFiles = [...new Set(blocked.map((f) => f.file))]
		for (const file of blockedFiles) {
			const first = blocked.find((f) => f.file === file)!
			const more = blocked.filter((f) => f.file === file).length - 1
			warnings.push(
				`Not committed: ${file} line ${first.line} looks like a ${first.kind}${more > 0 ? ` (and ${more} more line(s))` : ''}. Remove it from the file; the next sync commits the file.`
			)
		}
		/** The final outcome and message, with the commit step's problems in front. */
		const finish = (outcome: SyncOutcome, message: string, sha: string | null): SyncResult => {
			if (commitError) {
				return result('error', `Commit failed, changes stay local: ${commitError}\n${message}`, sha)
			}
			if (blocked.length > 0) {
				const f = blocked[0]
				const others = blockedFiles.length > 1 ? ` (and ${blockedFiles.length - 1} more file(s))` : ''
				return result(
					outcome === 'error' ? 'error' : 'blocked',
					`BLOCKED: possible ${f.kind} in ${f.file} line ${f.line}${others}; not committed. ${message}`,
					sha
				)
			}
			return result(outcome, message, sha)
		}

		// ---- fetch ---------------------------------------------------------------------------------
		try {
			await git(['fetch', '--prune', 'origin'], { timeout: GIT_TIMEOUTS.network })
		} catch (err) {
			const offline = isNetworkFailure(err)
			return finish(
				offline ? 'offline' : 'error',
				offline
					? `${committedLocally ? 'Committed locally; fetch deferred (offline)' : 'Offline; fetch deferred'}: ${errorText(err)}`
					: `Fetch failed: ${errorText(err)}`,
				await headSha()
			)
		}

		// ---- which branch ----------------------------------------------------------------------------
		const remoteBranches = (await git(['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin/'])).stdout
			.split(/\r?\n/)
			.filter((b) => b && b !== 'HEAD')
		const current = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']).then(
			(r) => r.stdout.trim(),
			() => ''
		)
		const hasHead = await headExists(git)

		if (remoteBranches.length === 0) {
			// An empty shared repository: the first commit of any device creates its branch.
			if (!hasHead) {
				return finish('synced', 'The shared repository is empty; nothing to push yet', null)
			}
			if (options.pullOnly) {
				return finish('synced', 'The shared repository is empty (pull-only: nothing pushed)', await headSha())
			}
			const branch = current || 'main'
			const tip = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim()
			const problem = await outboundAssetProblem(git, tip)
			if (problem) return finish('blocked', `Not pushed: ${problem}`, await headSha())
			try {
				await git(['push', 'origin', `${tip}:refs/heads/${branch}`], { timeout: GIT_TIMEOUTS.network })
				if (current) await git(['branch', `--set-upstream-to=origin/${branch}`, current]).catch(() => undefined)
			} catch (err) {
				const offline = isNetworkFailure(err)
				return finish(
					offline ? 'offline' : 'error',
					offline ? `Committed locally; push deferred (offline): ${errorText(err)}` : `Push failed: ${errorText(err)}`,
					await headSha()
				)
			}
			const sha = await headSha()
			return finish('pushed', `Pushed the first commit to the empty shared repository (${sha ?? ''})`, sha)
		}

		const fromRef = async (args: string[]): Promise<string> =>
			git(args).then(
				(r) => r.stdout.trim().replace(/^origin\//, ''),
				() => ''
			)
		const candidates = [
			await fromRef(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
			await fromRef(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
			current
		]
		let branch = candidates.find((b) => b && remoteBranches.includes(b)) ?? ''
		if (!branch) {
			branch =
				remoteBranches.length === 1
					? remoteBranches[0]
					: remoteBranches.includes('main')
						? 'main'
						: remoteBranches.includes('master')
							? 'master'
							: ''
		}
		if (!branch) {
			await git(['remote', 'set-head', 'origin', '--auto'], { timeout: GIT_TIMEOUTS.network }).catch(() => undefined)
			branch = (await fromRef(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])) || ''
		}
		if (!branch) {
			return finish('error', `Cannot tell which branch of the shared repository to sync (${remoteBranches.join(', ')}); run "git remote set-head origin --auto" in ${repoDir}`, await headSha())
		}
		if (current !== branch) {
			const localExists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
				() => true,
				() => false
			)
			if (localExists || (hasHead && current === '')) {
				return finish('error', `${repoDir} has ${current ? `branch ${current}` : 'a detached HEAD'} checked out; switch it back to ${branch}`, await headSha())
			}
			// A clone of an empty repository whose first commit came from another device under another
			// branch name: carry this clone's work over to that branch.
			if (hasHead) {
				await git(['branch', '-m', branch])
			} else {
				await git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
			}
		}
		const upstream = `refs/remotes/origin/${branch}`

		// ---- Windows: paths this computer cannot check out ----------------------------------------
		if (platform === 'win32') {
			const upstreamEntries = await treeEntries(git, upstream)
			const upstreamUnsafe = unsafeOnWindows(upstreamEntries)
			// Without skip mode, HEAD was checked above and this sync only added names Windows can hold.
			const headEntries = hasHead && (skip.prefix.length > 0 || upstreamUnsafe.length > 0) ? await treeEntries(git, 'HEAD') : []
			const unsafe = [...new Set([...unsafeOnWindows(headEntries), ...upstreamUnsafe])]
			if (unsafe.length > 0) {
				const all = [...new Set([...headEntries, ...upstreamEntries].map((e) => e.path))]
				const setup = await enterSkipMode(git, repoDir, unsafe, all)
				if (!setup.ok) {
					warnings.push(
						`The shared repository holds path(s) Windows cannot check out, so this computer cannot pull: ${listSome(unsafe)}. Rename them on a macOS or Linux computer.`
					)
					return finish('error', `Cannot skip the path(s) Windows cannot check out: ${setup.reason}`, await headSha())
				}
				skip.prefix = PROTECT_NTFS_OFF
				skip.skipped = setup.skipped
				warnings.push(skippedWarning(setup.skipped))
			} else if (skipModeActive(repoDir)) {
				await leaveSkipMode(git, repoDir)
				skip.prefix = []
				notes.push('every path of the shared repository can be checked out again; skip mode removed')
			}
		}

		// ---- bring in the other devices' commits --------------------------------------------------
		let behind = 0
		let pulledRemote = false
		let conflictRecovered = false
		if (!hasHead) {
			// Nothing committed here yet (a clone of an empty repository): take the shared branch as is.
			// Untracked files in the way stop the checkout instead of being overwritten.
			await git(['checkout', '-q', '-B', branch, upstream])
			behind = Number.parseInt((await git(['rev-list', '--count', 'HEAD'])).stdout.trim(), 10) || 0
			pulledRemote = true
		} else {
			behind = Number.parseInt((await git(['rev-list', '--count', `HEAD..${upstream}`])).stdout.trim(), 10) || 0
		}
		const hasUpstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).then(
			() => true,
			() => false
		)
		if (!hasUpstream) {
			await git(['branch', `--set-upstream-to=origin/${branch}`]).catch(() => undefined)
		}

		if (behind > 0 && hasHead) {
			if (!options.pullOnly && (await git(['log', '--format=%s', `${upstream}..HEAD`])).stdout.split(/\r?\n/).some((subject) => subject.startsWith('fleet: declare '))) {
				return finish('error', 'A local role declaration and origin diverged. Reconcile the declaration manually before syncing; no rebase or push was attempted.', await headSha())
			}
			if (options.pullOnly) {
				await git(['merge', '--ff-only', '--autostash', upstream])
				pulledRemote = true
			} else {
				const beforeSha = (await git(['rev-parse', 'HEAD'])).stdout.trim()
				try {
					await git(['-c', 'commit.gpgsign=false', 'rebase', '--autostash', upstream])
					pulledRemote = true
				} catch (rebaseErr) {
					const conflictSet = new Set(await nameList(git, ['diff', '--name-only', '--diff-filter=U']).catch(() => [] as string[]))
					if (conflictSet.size === 0) {
						// Not a content conflict (a timeout, a file in the way, a leftover state): never reset;
						// keep the local commits and try again next time.
						await git(['rebase', '--abort']).catch(() => undefined)
						return finish('error', `Could not rebase onto origin/${branch}; local commits kept, nothing reset:\n${errorText(rebaseErr)}`, await headSha())
					}
					const localFiles = await nameList(git, ['diff', '--name-only', '--no-renames', `${upstream}...${beforeSha}`])
					const ts = formatCompactStamp(new Date())

					await git(['rebase', '--abort']).catch(() => undefined)
					if ([...conflictSet].some(sharedAvatarAsset) || localFiles.some(localIdentityOrAvatar)) {
						return finish('error', 'Avatar asset conflict or local identity file in commit history; local commits kept for manual resolution', await headSha())
					}
					// `reset --hard` deletes untracked files where an incoming file goes (a file held back by the
					// secret check, say). Stop instead; nothing has been reset yet.
					const untracked = await nameList(git, ['ls-files', '--others'])
					if (untracked.length > 0) {
						const incoming = new Set(await nameList(git, ['ls-tree', '-r', '--name-only', upstream]))
						const inTheWay = untracked.filter((f) => incoming.has(f))
						if (inTheWay.length > 0) {
							return finish(
								'error',
								`Rebase conflict not resolved: untracked file(s) are where incoming files go (${listSome(inTheWay)}). Move them aside and sync again; local commits kept, nothing reset.`,
								await headSha()
							)
						}
					}
					await git(['branch', `conflict-backup/${options.hostTag}-${ts}`, beforeSha]).catch(() => undefined)
					// Local edits outside the push scope are never committed; keep them across the hard reset.
					const { stdout: dirtyTracked } = await git(['status', '--porcelain', '--untracked-files=no'])
					const preserved = dirtyTracked.trim().length > 0
					if (preserved) {
						await git(['stash', 'push', '-m', `bot-sync-preserve-${ts}`])
					}
					await git(['reset', '--hard', upstream])

					const recovered: string[] = []
					for (const file of localFiles) {
						const existsInBefore = await git(['cat-file', '-e', `${beforeSha}:${file}`]).then(
							() => true,
							() => false
						)
						if (!existsInBefore || windowsPathProblem(file) !== null) {
							continue
						}
						if (conflictSet.has(file)) {
							const outRel = file.endsWith('.md')
								? `${file.slice(0, -3)}.conflict-${options.hostTag}-${ts}.md`
								: `${file}.conflict-${options.hostTag}-${ts}.md`
							const outAbs = path.join(repoDir, outRel)
							fs.mkdirSync(path.dirname(outAbs), { recursive: true })
							const { stdout: blob } = await git(['show', `${beforeSha}:${file}`], { maxBuffer: LARGE_OUTPUT })
							fs.writeFileSync(outAbs, blob, 'utf8')
							recovered.push(outRel)
						} else {
							await git(['checkout', beforeSha, '--', file])
							recovered.push(file)
						}
					}

					if (recovered.length > 0) {
						const specFile = writePathspecFile(repoDir, recovered)
						await git(['add', ...pathspecArgs(specFile)])
						const recoveredSet = new Set(recovered)
						const stagedRecovered = (await nameList(git, ['diff', '--cached', '--name-only', '--no-renames'])).filter((f) =>
							recoveredSet.has(f)
						)
						if (stagedRecovered.length > 0) {
							const identity = await git(['var', 'GIT_COMMITTER_IDENT']).then(
								() => [] as string[],
								() => ['-c', `user.name=${options.hostTag}`, '-c', `user.email=${options.hostTag}@bot-context-sync.invalid`]
							)
							await git([
								...identity,
								'-c',
								'commit.gpgsign=false',
								'commit',
								'--only',
								...pathspecArgs(writePathspecFile(repoDir, stagedRecovered)),
								'-m',
								`sync(${options.hostTag}): resolve rebase conflict via .conflict-${options.hostTag}-${ts}.md`
							])
						}
					}
					if (preserved) {
						await git(['stash', 'pop']).catch(() => {
							notes.push(`local edits outside the sync scope could not be restored; they are in git stash "bot-sync-preserve-${ts}"`)
						})
					}
					conflictRecovered = true
					pulledRemote = true
				}
			}
		}

		// ---- push -------------------------------------------------------------------------------------
		let pushedRemote = false
		if (!options.pullOnly) {
			const tip = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim()
			const range = `${upstream}..${tip}`
			const ahead = Number.parseInt((await git(['rev-list', '--count', range])).stdout.trim(), 10) || 0
			if (ahead > 0) {
				const problem = await outboundAssetProblem(git, range)
				if (problem) return finish('blocked', `Not pushed: ${problem}`, await headSha())
				if (skip.prefix.length > 0) {
					const skippedSet = new Set(skip.skipped)
					const deleted = (await nameList(git, ['diff', '--name-only', '--no-renames', '--diff-filter=D', upstream, tip])).filter((f) =>
						skippedSet.has(f)
					)
					if (deleted.length > 0) {
						return finish(
							'error',
							`Not pushed: a local commit deletes path(s) this computer skips (${listSome(deleted)}). Was a commit made by hand in ${repoDir}? Remove it (git reset) and sync again.`,
							await headSha()
						)
					}
				}
				try {
					await git(['push', 'origin', `${tip}:refs/heads/${branch}`], { timeout: GIT_TIMEOUTS.network })
					pushedRemote = true
				} catch (err) {
					const offline = isNetworkFailure(err)
					return finish(
						offline ? 'offline' : 'error',
						offline ? `Committed locally; push deferred (offline): ${errorText(err)}` : `Push failed: ${errorText(err)}`,
						await headSha()
					)
				}
			}
		}

		if (skip.prefix.length > 0 && unsafeOnWindows(await treeEntries(git, 'HEAD')).length === 0) {
			await leaveSkipMode(git, repoDir)
			skip.prefix = []
			notes.push('every path of the shared repository can be checked out again; skip mode removed')
		}
		await pruneBackupBranches(git).catch(() => undefined)

		const sha = await headSha()
		const outcome: SyncOutcome = conflictRecovered ? 'conflict_recovered' : pushedRemote ? 'pushed' : pulledRemote ? 'pulled' : 'synced'
		const message = conflictRecovered
			? `Conflict saved as .conflict-${options.hostTag}-*.md and pushed (${sha ?? ''})`
			: pushedRemote
				? `Pushed changes (${sha ?? ''})`
				: pulledRemote
					? `Pulled ${behind} commit(s) (${sha ?? ''})`
					: `Up to date (${sha ?? ''})`
		return finish(outcome, message, sha)
	} catch (err) {
		return result('error', errorText(err), await headSha())
	} finally {
		warnings.push(...await releaseLock(lockFile, options.heartbeat?.cleanup))
		warnings.splice(0, warnings.length, ...warnings.map(redactCredentials))
	}
}

/** Run a sync, coalescing concurrent invocations for the same repoDir. */
export async function runGitSync(options: SyncOptions): Promise<SyncResult> {
	const key = path.resolve(options.repoDir)
	const existing = activeSyncs.get(key)
	if (existing) {
		if (options.declaration || options.heartbeat) return { outcome: 'idle', commitSha: null, message: 'Sync already in progress; retry after it finishes', conflicts: [], lastSyncAt: Date.now() }
		return existing
	}
	const promise = performGitSync(options).finally(() => {
		activeSyncs.delete(key)
	})
	activeSyncs.set(key, promise)
	return promise
}
