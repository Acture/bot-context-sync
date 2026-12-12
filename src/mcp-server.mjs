import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline'

/** Same patterns as SECRET_PATTERNS in config.ts (a test checks both against the same samples). */
const SECRET_PATTERNS = [
	{ kind: 'GitHub token', re: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{30,}/ },
	{ kind: 'GitHub token', re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{30,}/ },
	{
		kind: 'API key',
		re: /(?<![A-Za-z0-9_-])sk-(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{32,}/
	},
	{ kind: 'Slack token', re: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}/ },
	{ kind: 'Orca pairing link', re: /orca:\/\/pair\?/ },
	{ kind: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ }
]

function secretKind(text) {
	return SECRET_PATTERNS.find((p) => p.re.test(text))?.kind ?? null
}

function expandHome(inputPath) {
	if (inputPath === '~') return os.homedir()
	if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
		return path.join(os.homedir(), inputPath.slice(2))
	}
	return inputPath
}

/** Device tags: lowercase letters, digits and `-` (as the plugin's `hostTag` setting is normalized). */
const HOST_TAG = /^[a-z0-9][a-z0-9-]*$/

function slugifyHostTag(text) {
	const slug = String(text)
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 40)
		.replace(/-$/, '')
	return slug || 'host'
}
/** Keep in step with orca-plugin.json "version" (a test checks it). The stable copy has no manifest to read. */
const SERVER_VERSION = '0.0.4'

// The stable MCP copy runs standalone; keep the layout in sync with links.ts.
function readHostIdentity() {
	const cwd = process.cwd()
	const home = path.join(os.homedir(), '.orca')
	const botRoot = profileRootForBot(cwd)
	const local = readLocalHostIdentity(cwd)
	const authority = botRoot ? readLocalHostIdentity(botRoot) : null
	if (authority?.hostTag && authority.hostTag !== local?.hostTag) return authority
	if (local?.hostTag) return local
	const installed = cwd === home || botRoot === home ? null : readLocalHostIdentity(home)
	return installed?.hostTag ? installed : local ?? authority ?? installed
}

function profileRootForBot(dir) {
	const parent = path.basename(path.dirname(dir))
	return (process.platform === 'win32' ? parent.toLowerCase() : parent) === 'bots' ? path.resolve(dir, '..', '..') : null
}

function readProfileIdentityLink(file, profile, names) {
	if (!profile) return null
	try {
		const raw = fs.readlinkSync(file).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
		const target = path.resolve(path.dirname(file), raw)
		const root = fs.realpathSync.native(profile)
		const normalized = path.join(fs.realpathSync.native(path.dirname(target)), path.basename(target))
		return names.map((name) => path.join(root, name)).find((candidate) => !path.relative(candidate, normalized)) ?? null
	} catch {
		return null
	}
}

function readLocalHostIdentity(dir) {
	const hidden = path.join(dir, '.host')
	const identity = path.join(hidden, 'identity.md')
	const legacy = path.join(dir, 'HOST.md')
	const profile = profileRootForBot(dir)
	const actual = readProfileIdentityLink(hidden, profile, ['.host']) ?? hidden
	let fallback = null
	for (const file of [identity, hidden, path.join(path.dirname(actual), '.host.bot-context-sync-migration'), legacy]) {
		try {
			if (file === identity) {
				const stat = fs.lstatSync(actual)
				const parent = fs.realpathSync.native(path.dirname(actual))
				if (!stat.isDirectory() || stat.dev !== fs.statSync(parent).dev || path.relative(path.join(parent, '.host'), fs.realpathSync.native(actual))) continue
			}
			let source = file === hidden ? actual : file
			if (file === legacy && fs.lstatSync(legacy).isSymbolicLink()) {
				source = readProfileIdentityLink(legacy, profile, ['HOST.md', '.host'])
				if (!source) continue
			}
			if (!fs.lstatSync(source).isFile()) continue
			const parent = fs.realpathSync.native(path.dirname(source))
			if (path.relative(path.join(parent, path.basename(source)), fs.realpathSync.native(source))) continue
			const text = fs.readFileSync(source, 'utf8')
			const hostTag = [/^hostTag:\s*([a-z0-9-]+)\s*$/m, /^当前设备：\s*([a-z0-9-]+)/m, /主机标识：`([a-z0-9-]+)`/]
				.map((re) => re.exec(text.trimStart())?.[1]).find((tag) => tag && HOST_TAG.test(tag)) ?? null
			if (hostTag) return { path: file, text, hostTag }
			if (file === legacy || file === hidden) fallback ??= { path: file, text, hostTag: null }
		} catch {
			// Try the compatible layout when a file is missing or unreadable.
		}
	}
	return fallback
}

function resolveHostTag() {
	const envHost = process.env.BOT_SYNC_HOST || process.env.ORCA_SYNC_HOST
	if (envHost && HOST_TAG.test(envHost)) {
		return envHost
	}
	const fromFile = readHostIdentity()?.hostTag
	if (fromFile) return fromFile
	return slugifyHostTag(os.hostname())
}

function getRepoDir() {
	return expandHome(process.env.BOT_SYNC_DIR || process.env.ORCA_SHARED_SYNC_DIR || '~/.orca/shared-sync')
}

function isPullOnly() {
	return process.env.BOT_SYNC_PULL_ONLY === '1' || process.env.ORCA_SYNC_PULL_ONLY === '1'
}

/** A projection of the worker's observation, never a second election or an automation action. */
function getActiveLeader() {
	const hostTag = resolveHostTag()
	const tag = (s) => typeof s === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(s)
	let priorityOrder = []
	try { priorityOrder = JSON.parse(process.env.BOT_SYNC_PRIORITY_ORDER || '[]') } catch { /* Untrusted/missing launch context. */ }
	if (!Array.isArray(priorityOrder) || priorityOrder.length > 32 || !priorityOrder.every(tag) || new Set(priorityOrder).size !== priorityOrder.length) priorityOrder = []
	const fallback = { hostTag, priorityOrder, role: 'disabled', desiredRole: 'disabled', activeLeader: null,
		onlineCandidates: [], stale: true, status: 'uncertain', automationStatus: 'unmanaged', errors: ['Worker snapshot is unavailable or untrusted'] }
	try {
		const file = process.env.BOT_SYNC_FAILOVER_STATE || path.join(os.homedir(), '.orca', 'scripts', 'bot-context-sync', 'failover-state.json')
		const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
		if (process.env.BOT_SYNC_FAILOVER_ENABLED !== '1' || process.env.BOT_SYNC_PULL_ONLY !== '0' || isPullOnly() || hostTag === 'ant' ||
			!tag(process.env.BOT_SYNC_HOST) || hostTag !== process.env.BOT_SYNC_HOST || raw.hostTag !== process.env.BOT_SYNC_HOST ||
			!/^[a-f0-9]{64}$/.test(raw.configurationId) || raw.configurationId !== process.env.BOT_SYNC_FAILOVER_CONFIG_ID ||
			raw.schemaVersion !== 1 || raw.lifecycle !== 'running' || raw.enabled !== true || raw.hostTag !== hostTag ||
			!Array.isArray(priorityOrder) || !priorityOrder.length || priorityOrder.length > 32 || !priorityOrder.every(tag) ||
			new Set(priorityOrder).size !== priorityOrder.length || !priorityOrder.includes(hostTag) ||
			JSON.stringify(raw.priorityOrder) !== JSON.stringify(priorityOrder)) return fallback
		const roles = ['leader', 'failover-leader', 'standby', 'partition-standby', 'disabled']
		if (!roles.includes(raw.role) || !roles.includes(raw.desiredRole)) return fallback
		const age = Date.now() - raw.checkedAt
		if (typeof raw.checkedAt !== 'number' || !Number.isFinite(age) || age < -30_000 || typeof raw.staleAfterMs !== 'number' ||
			raw.staleAfterMs < 1 || raw.staleAfterMs > 10_800_000 || age > raw.staleAfterMs) return fallback
		const higher = priorityOrder.slice(0, priorityOrder.indexOf(hostTag)).filter((host) => host !== 'ant')
		const peers = raw.peers
		if (!Array.isArray(peers) || JSON.stringify(peers.map((p) => p?.hostTag)) !== JSON.stringify(higher) ||
			peers.some((p) => !['reachable', 'unreachable', 'unknown'].includes(p.direct) || !['fresh', 'expired', 'missing', 'invalid', 'future', 'unknown'].includes(p.heartbeat))) return fallback
		const online = raw.onlineCandidates
		if (!Array.isArray(online) || new Set(online).size !== online.length ||
			JSON.stringify(online) !== JSON.stringify(priorityOrder.filter((host) => host === hostTag ? online.includes(host) : peers.some((p) => p.hostTag === host && (p.direct === 'reachable' || p.heartbeat === 'fresh')))) ||
			online.some((host) => host !== hostTag && !peers.some((p) => p.hostTag === host && (p.direct === 'reachable' || p.heartbeat === 'fresh')))) return fallback
		const leading = ['leader', 'failover-leader'].includes(raw.role)
		if (raw.role === 'leader' && higher.length || raw.role === 'failover-leader' && (!higher.length || peers.some((p) => p.direct !== 'unreachable' || !['expired', 'missing'].includes(p.heartbeat))) ||
			leading && (!online.includes(hostTag) || online[0] !== hostTag) ||
			raw.role === 'standby' && !peers.some((p) => p.direct === 'reachable') && peers.some((p) => p.heartbeat !== 'unknown') ||
			raw.role === 'partition-standby' && peers.some((p) => p.direct === 'reachable') ||
			raw.role !== raw.desiredRole && !(raw.role === 'partition-standby' && ['leader', 'failover-leader'].includes(raw.desiredRole)) ||
			!['unmanaged', 'pending', 'applied', 'error'].includes(raw.automationStatus) ||
			raw.activeLeader !== (leading && raw.automationStatus === 'applied' ? hostTag : null)) return fallback
		const slack = raw.slack === undefined ? undefined : publicSlackSummary(raw.slack)
		if (raw.slack !== undefined && !slack) return fallback
		const confirmed = raw.automationStatus === 'applied'
		return { hostTag, priorityOrder, role: confirmed ? raw.role : 'disabled', desiredRole: raw.desiredRole, activeLeader: confirmed ? raw.activeLeader : null,
			onlineCandidates: online, stale: false, status: confirmed ? 'observed' : 'uncertain', checkedAt: raw.checkedAt,
			automationStatus: raw.automationStatus, ...(slack ? { slack } : {}),
			errors: Array.isArray(raw.errors) && raw.errors.length ? ['worker_reported_errors: check Bot Sync panel'] : [] }
	} catch { return fallback }
}

/** Counts and fixed reason codes only. Task ids, names and unknown keys are dropped. */
function publicSlackSummary(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null
	const count = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000
	if (!count(value.managed) || !count(value.enabled) || value.enabled > value.managed || !value.rejected || typeof value.rejected !== 'object' || Array.isArray(value.rejected)) return null
	const reasons = ['once', 'invalid-record', 'nonlocal-target', 'unverified-local-bot', 'prefix', 'unknown-trigger', 'mixed-schedule-events', 'not-slack-message']
	const entries = Object.entries(value.rejected)
	if (entries.some(([key, countValue]) => !reasons.includes(key) || !count(countValue))) return null
	return { managed: value.managed, enabled: value.enabled, rejected: Object.fromEntries(entries) }
}

/**
 * A role is a folder name under `bots/` in the shared repo. It must also be a name every computer can
 * check out (same rule as windowsNameProblem in paths.ts): a name Windows cannot hold would stop every
 * Windows device from syncing.
 */
function assertRole(role) {
	const invalid =
		typeof role !== 'string' ||
		!role.trim() ||
		role === '.' ||
		role === '..' ||
		/[\u0000-\u001f\u007f<>:"|?*\\/]/.test(role) ||
		/[. ]$/.test(role) ||
		/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i.test(role.split('.')[0].replace(/ +$/, '')) ||
		/^\.git$/i.test(role) ||
		/^git~[0-9]+$/i.test(role)
	if (invalid) {
		throw new Error(
			`Invalid role "${role}": give the folder name under bots/ in the shared repository (get_host_identity lists them); no / \\ < > : " | ? *, no trailing dot or space`
		)
	}
}

function isSymlink(p) {
	try {
		return fs.lstatSync(p).isSymbolicLink()
	} catch {
		return false
	}
}

/**
 * The real folder `bots/<role>` of the shared repository. Never a symlink (git checks a committed
 * symlink out as one, and it could point anywhere), and, for writes, only in a cloned repository and
 * only for a role folder that already exists (the plugin creates one per linked bot).
 */
function roleFolder(repoDir, role, { forWrite }) {
	assertRole(role)
	if (forWrite && !fs.existsSync(path.join(repoDir, '.git'))) {
		throw new Error(`The shared repository is not cloned yet at ${repoDir}; run Bot Context Sync: Sync Now first`)
	}
	const roleDir = path.join(repoDir, 'bots', role)
	for (const p of [path.join(repoDir, 'bots'), roleDir]) {
		if (isSymlink(p)) {
			throw new Error(`Refused: ${p} is a symlink in the shared repository`)
		}
	}
	if (!fs.existsSync(roleDir)) {
		throw new Error(`No role folder bots/${role} in ${repoDir}. Known roles: ${listRoles(repoDir).join(', ') || '(none)'}`)
	}
	return roleDir
}

function assertWritableFile(file) {
	if (isSymlink(path.dirname(file)) || isSymlink(file)) {
		throw new Error(`Refused: ${file} is behind a symlink in the shared repository`)
	}
}

/** Role folders that exist under `bots/` in the shared repo. */
function listRoles(repoDir) {
	try {
		return fs
			.readdirSync(path.join(repoDir, 'bots'), { withFileTypes: true })
			.filter((e) => e.isDirectory() && !e.name.startsWith('.'))
			.map((e) => e.name)
			.sort()
	} catch {
		return []
	}
}

function readIfExists(filePath) {
	return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null
}

function formatDate(d) {
	const pad = (n) => String(n).padStart(2, '0')
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function handleToolCall(name, args) {
	if (name === 'get_active_leader') return getActiveLeader()
	const hostTag = resolveHostTag()
	const repoDir = getRepoDir()
	const pullOnly = isPullOnly()

	if (name === 'get_host_identity') {
		const identity = readHostIdentity()
		return {
			hostTag,
			repoDir,
			pullOnly,
			hostFile: identity?.path ?? null,
			hostIdentity: identity?.text ?? null,
			roles: listRoles(repoDir),
			writableMemoryPattern: `bots/<role>/memory.${hostTag}.md`,
			writableLogPattern: `bots/<role>/log/YYYY-MM-DD-${hostTag}.md`
		}
	}

	if (name === 'read_role_context') {
		const role = args?.role
		const logDays = Math.min(7, Math.max(1, Number(args?.logDays ?? 2)))
		const roleDir = roleFolder(repoDir, role, { forWrite: false })
		const memories = {}
		for (const fn of fs.readdirSync(roleDir).sort()) {
			const m = /^memory\.([a-z0-9-]+)\.md$/.exec(fn)
			if (m) memories[m[1]] = fs.readFileSync(path.join(roleDir, fn), 'utf8')
		}
		const logs = {}
		const logDir = path.join(roleDir, 'log')
		if (fs.existsSync(logDir)) {
			const cutoff = new Date()
			cutoff.setDate(cutoff.getDate() - (logDays - 1))
			const minPrefix = formatDate(cutoff)
			for (const fn of fs.readdirSync(logDir).sort()) {
				if (/^\d{4}-\d{2}-\d{2}-.+\.md$/.test(fn) && fn.slice(0, 10) >= minPrefix) {
					logs[fn] = fs.readFileSync(path.join(logDir, fn), 'utf8')
				}
			}
		}
		return {
			hostTag,
			role,
			rules: readIfExists(path.join(roleDir, 'rules.md')),
			memories,
			logs
		}
	}

	if (name === 'append_role_log') {
		const role = args?.role
		const entry = typeof args?.entry === 'string' ? args.entry.trim() : ''
		assertRole(role)
		if (!entry) throw new Error('entry must be a non-empty string')
		if (pullOnly) throw new Error(`Refused in pull-only mode on host "${hostTag}"`)
		const kind = secretKind(entry)
		if (kind) throw new Error(`Refused: the entry looks like it contains a ${kind}`)
		const logDir = path.join(roleFolder(repoDir, role, { forWrite: true }), 'log')
		const fileName = `${formatDate(new Date())}-${hostTag}.md`
		const target = path.join(logDir, fileName)
		assertWritableFile(target)
		fs.mkdirSync(logDir, { recursive: true })
		const prefix = fs.existsSync(target) ? '\n' : `# ${role} ${formatDate(new Date())} ${hostTag} 日志\n\n`
		fs.appendFileSync(target, `${prefix}${entry}\n`, 'utf8')
		return { ok: true, file: path.relative(repoDir, target).replace(/\\/g, '/') }
	}

	if (name === 'update_host_memory') {
		const role = args?.role
		const content = typeof args?.content === 'string' ? args.content : ''
		const mode = args?.mode === 'replace' ? 'replace' : 'append'
		assertRole(role)
		if (!content.trim()) throw new Error('content must be non-empty')
		if (pullOnly) throw new Error(`Refused in pull-only mode on host "${hostTag}"`)
		const kind = secretKind(content)
		if (kind) throw new Error(`Refused: the content looks like it contains a ${kind}`)
		const target = path.join(roleFolder(repoDir, role, { forWrite: true }), `memory.${hostTag}.md`)
		assertWritableFile(target)
		if (mode === 'replace') {
			fs.writeFileSync(target, content.endsWith('\n') ? content : `${content}\n`, 'utf8')
		} else {
			const sep = fs.existsSync(target) ? '\n' : ''
			fs.appendFileSync(target, `${sep}${content.trim()}\n`, 'utf8')
		}
		return { ok: true, file: path.relative(repoDir, target).replace(/\\/g, '/') }
	}

	throw new Error(`Unknown tool: ${name}`)
}

const TOOLS = [
	{
		name: 'get_active_leader',
		description: 'Read the local worker\'s sanitized priority/leader observation and online candidates. Stale or uninitialized observations return disabled with no candidates; this is not a distributed lock. Never probes, writes Git, or edits automations.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true, destructiveHint: false }
	},
	{
		name: 'get_host_identity',
		description: 'Return the current host tag, the host identity file (.host/identity.md, falling back to .host or legacy HOST.md) and its text, the shared-sync repo directory, the pullOnly flag, the role folders in the repo, and the host-owned write paths.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }
	},
	{
		name: 'read_role_context',
		description: 'Read shared rules, all per-host memory.<host>.md files, and recent daily logs for one role (a folder under bots/ in the shared repo; get_host_identity lists them).',
		inputSchema: {
			type: 'object',
			properties: {
				role: { type: 'string' },
				logDays: { type: 'integer', minimum: 1, maximum: 7, default: 2 }
			},
			required: ['role'],
			additionalProperties: false
		}
	},
	{
		name: 'append_role_log',
		description: 'Append a dated decision/progress note into this host-exclusive daily log file (bots/<role>/log/YYYY-MM-DD-<host>.md). Blocked in pull-only mode or if secrets match.',
		inputSchema: {
			type: 'object',
			properties: {
				role: { type: 'string' },
				entry: { type: 'string' }
			},
			required: ['role', 'entry'],
			additionalProperties: false
		}
	},
	{
		name: 'update_host_memory',
		description: 'Append or replace this host-exclusive memory.<host>.md file for a logical role. Blocked in pull-only mode or if secrets match.',
		inputSchema: {
			type: 'object',
			properties: {
				role: { type: 'string' },
				content: { type: 'string' },
				mode: { type: 'string', enum: ['append', 'replace'], default: 'append' }
			},
			required: ['role', 'content'],
			additionalProperties: false
		}
	}
]

function writeMessage(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
	const trimmed = line.trim()
	if (!trimmed) return
	let req
	try {
		req = JSON.parse(trimmed)
	} catch {
		return
	}
	if (req.id === undefined || req.id === null) {
		return
	}
	try {
		if (req.method === 'initialize') {
			writeMessage({
				jsonrpc: '2.0',
				id: req.id,
				result: {
					protocolVersion: '2024-11-05',
					capabilities: { tools: {} },
					serverInfo: { name: 'bot-context-sync', version: SERVER_VERSION }
				}
			})
			return
		}
		if (req.method === 'tools/list') {
			writeMessage({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } })
			return
		}
		if (req.method === 'tools/call') {
			const data = handleToolCall(req.params?.name, req.params?.arguments ?? {})
			writeMessage({
				jsonrpc: '2.0',
				id: req.id,
				result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
			})
			return
		}
		writeMessage({
			jsonrpc: '2.0',
			id: req.id,
			error: { code: -32601, message: `Method not found: ${req.method}` }
		})
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err)
		writeMessage({
			jsonrpc: '2.0',
			id: req.id,
			result: {
				isError: true,
				content: [{ type: 'text', text: msg }]
			}
		})
	}
})
