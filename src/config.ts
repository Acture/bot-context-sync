import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import type { HostTag, ProvisionFields } from './protocol.ts'
import { windowsNameProblem } from './paths.ts'
import { parseFailoverConfig, type FailoverConfig } from './failover.ts'

/**
 * One persona/role: the folder `bots/<id>` in the shared repo, a label, and name keywords. With
 * `fleet`, its bots also get a `shared-fleet` link to the whole `bots/` folder (e.g. a coordinator).
 */
export type RoleDef = { id: string; label: string; keywords: string[]; fleet?: boolean } & ProvisionFields

/** Devices shown as fixed rows, in order, and suffix aliases (`@alias` in a bot name → device). */
export type DeviceConfig = { order: HostTag[]; aliases: Record<string, HostTag> }

export type PluginConfig = FailoverConfig & {
	/** Shared Git repository; empty means not set up yet (the plugin stays idle). */
	repoUrl: string
	repoDir: string
	hostTag: HostTag
	/** Optional free-text description written into `.host` after the device line. */
	hostDescription: string
	devices: DeviceConfig
	/** Configured roles; empty means every bot is its own role. */
	roles: RoleDef[]
	/** Why the `roles` setting was ignored, when it could not be parsed. */
	rolesError: string | null
	rolesOverride: boolean
	creationRoutes: string
	creationSender: string
	intervalSeconds: number
	pullOnly: boolean
	gitBinary: string
	/** Optional private key for ssh; empty means ssh picks keys from ~/.ssh/config / agent. */
	sshKeyPath: string
	/** Remove stale `shared` links from folders of removed/renamed bots when repairing links. */
	pruneStaleLinks: boolean
	/** Root-level single-writer ledger files this host pushes. */
	rootLedgers: string[]
	/** Bot-name keywords never mounted or listed in this host's manifest. */
	excludeBots: string[]
	/** Settings taken over from an existing install (`repoUrl` from the clone, `hostTag` from `.host`). */
	adopted: string[]
	/** Whether `fleet.json` from the shared repository was applied. */
	fleetFile: boolean
	/** Problems with the configuration, shown as warnings. */
	notes: string[]
}

function splitList(text: string): string[] {
	return text
		.split(/[,\n，]/)
		.map((n) => n.trim())
		.filter((n) => n.length > 0)
}

/** `auto`, `none` and empty all mean "no entries" (older versions used `auto` for built-in defaults). */
function isEmptyListSetting(text: string): boolean {
	const t = text.trim().toLowerCase()
	return t === '' || t === 'auto' || t === 'none'
}

/** Parse `rootLedgers`: a comma/newline list of root-level file names. Paths and `..` are ignored. */
export function parseRootLedgers(raw: unknown): string[] {
	const text = typeof raw === 'string' ? raw : ''
	if (isEmptyListSetting(text)) {
		return []
	}
	return [...new Set(splitList(text).filter((n) => !/[\\/]/.test(n) && n !== '.' && n !== '..'))]
}

/** Parse `excludeBots`: a comma/newline list of bot-name keywords. */
export function parseExcludeBots(raw: unknown): string[] {
	const text = typeof raw === 'string' ? raw : ''
	return isEmptyListSetting(text) ? [] : [...new Set(splitList(text))]
}

/** A device tag: lowercase letters, digits and `-`, at most 40 characters; `host` when nothing is left. */
export function slugifyHostTag(text: string): HostTag {
	const slug = text
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 40)
		.replace(/-$/, '')
	return slug.length > 0 ? slug : 'host'
}

/** `hostTag` setting: any text (slugified); empty or `auto` uses the computer's hostname. */
export function resolveHostTag(setting: string, hostname: string = os.hostname()): HostTag {
	const text = setting.trim()
	return slugifyHostTag(text === '' || text.toLowerCase() === 'auto' ? hostname : text)
}

/**
 * Parse `devices`: an ordered comma/newline list of device tags shown as fixed rows. An entry may
 * name suffix aliases, e.g. `laptop=lap|mbp`, so a bot named `…@mbp` is read as `laptop`.
 */
export function parseDevices(raw: unknown): DeviceConfig {
	const text = typeof raw === 'string' ? raw : ''
	const order: HostTag[] = []
	const aliases: Record<string, HostTag> = {}
	for (const entry of splitList(text)) {
		const [head, rest] = entry.split('=', 2)
		const tag = slugifyHostTag(head)
		if (!order.includes(tag)) order.push(tag)
		for (const alias of (rest ?? '').split('|')) {
			const a = alias.trim().toLowerCase()
			if (a) aliases[a] = tag
		}
	}
	return { order, aliases }
}

const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const HOST_TAG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

export function roleIdProblem(id: string): string | null {
	return !ROLE_ID.test(id) || /^\d+$/.test(id)
		? 'use letters, digits, dot, underscore or hyphen (not an all-numeric ID)'
		: windowsNameProblem(id)
}

export function parseProvisionFields(obj: Record<string, unknown>): ProvisionFields {
	const fields: ProvisionFields = {}
	for (const key of ['purpose', 'watches', 'does', 'reports'] as const) {
		const value = obj[key]
		if (value === undefined) continue
		const max = key === 'purpose' ? 240 : 400
		if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
			throw new Error(`${key} must be one line (1–${max} characters)`)
		}
		fields[key] = value.trim()
	}
	if (obj.desiredOn !== undefined) {
		if (!Array.isArray(obj.desiredOn) || obj.desiredOn.length > 32 || obj.desiredOn.some((tag) => typeof tag !== 'string' || !HOST_TAG.test(tag))) {
			throw new Error('desiredOn must be a list of at most 32 host tags')
		}
		fields.desiredOn = [...new Set(obj.desiredOn as string[])]
	}
	if (obj.defaultAgentByHost !== undefined) {
		const value = obj.defaultAgentByHost
		if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 32) {
			throw new Error('defaultAgentByHost must map host tags to agent IDs')
		}
		const entries = Object.entries(value)
		if (entries.some(([tag, agent]) => !HOST_TAG.test(tag) || typeof agent !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(agent))) {
			throw new Error('Invalid host or agent ID in defaultAgentByHost')
		}
		fields.defaultAgentByHost = Object.fromEntries(entries)
	}
	return fields
}

/**
 * Parse `roles`: JSON mapping a role id (folder name under `bots/` in the shared repo) to
 * `{ "label": "…", "keywords": ["…"], "fleet": true }` (`fleet` optional), or to a keyword array. Key order is the panel order. A bot
 * belongs to the first role with a keyword in its display name. Empty means no configured roles.
 */
export function parseRoles(raw: unknown): { roles: RoleDef[]; error: string | null } {
	const text = typeof raw === 'string' ? raw.trim() : ''
	if (text === '') {
		return { roles: [], error: null }
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch (err) {
		return { roles: [], error: `roles is not valid JSON: ${err instanceof Error ? err.message : String(err)}` }
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return { roles: [], error: 'roles must be a JSON object: { "<role id>": { "label": "…", "keywords": ["…"] } }' }
	}
	const roles: RoleDef[] = []
	for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
		if (!ROLE_ID.test(id)) {
			return { roles: [], error: `role id "${id}" must be letters, digits, ".", "_" or "-"` }
		}
		const obj = Array.isArray(value) ? { keywords: value } : value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
		const keywords = Array.isArray(obj.keywords)
			? obj.keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map((k) => k.trim())
			: []
		const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : id
		try {
			const provision = parseProvisionFields(obj)
			const problem = Object.keys(provision).length ? roleIdProblem(id) : null
			if (problem) throw new Error(problem)
			roles.push({ id, label, keywords: keywords.length > 0 ? keywords : [id], ...(obj.fleet === true ? { fleet: true } : {}), ...provision })
		} catch (err) {
			return { roles: [], error: `role "${id}": ${(err as Error).message}` }
		}
	}
	return { roles, error: null }
}

/**
 * Token formats the plugin refuses to commit or write. Each needs a boundary on the left, so words
 * that merely contain the prefix (`task-…`, `risk-…`) never match, and the `sk-` form needs a long,
 * random-looking token (digits and both letter cases), as real API keys are. Keep in step with the
 * copy in mcp-server.mjs (a test checks both against the same samples).
 */
export const SECRET_PATTERNS: readonly { kind: string; re: RegExp }[] = [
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

/** All of SECRET_PATTERNS as one expression. */
export const SECRET_REGEX = new RegExp(SECRET_PATTERNS.map((p) => p.re.source).join('|'))

/** The kind of secret `line` seems to contain, or null. */
export function findSecretKind(line: string): string | null {
	return SECRET_PATTERNS.find((p) => p.re.test(line))?.kind ?? null
}

/** Expand leading `~` or `~/` to the current user's home directory. */
export function expandHome(inputPath: string, homeDir: string = os.homedir()): string {
	if (inputPath === '~') {
		return homeDir
	}
	if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
		return path.join(homeDir, inputPath.slice(2))
	}
	return inputPath
}

/** Resolve git executable path across macOS Homebrew, Windows, and PATH. */
export function resolveGitBinary(
	configured: string,
	platform: NodeJS.Platform = process.platform,
	homeDir: string = os.homedir()
): string {
	const trimmed = configured.trim()
	if (trimmed.length > 0) {
		return trimmed
	}
	const candidates =
		platform === 'darwin'
			? ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']
			: platform === 'win32'
				? [
						'C:\\Program Files\\Git\\cmd\\git.exe',
						path.join(homeDir, 'scoop', 'shims', 'git.exe')
					]
				: ['/usr/bin/git', '/usr/local/bin/git']
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate
		}
	}
	return 'git'
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Normalize raw Orca plugin settings into a typed config object. */
export function parseConfig(
	raw: Record<string, unknown>,
	platform: NodeJS.Platform = process.platform,
	hostname: string = os.hostname(),
	homeDir: string = os.homedir()
): PluginConfig {
	const rawRepoDir = str(raw.repoDir).trim() || '~/.orca/shared-sync'
	const hostTag = resolveHostTag(str(raw.hostTag), hostname)
	const rawInterval = typeof raw.intervalSeconds === 'number' ? Math.round(raw.intervalSeconds) : 300
	const rawKey = str(raw.sshKeyPath).trim()
	const { roles, error } = parseRoles(raw.roles)
	return {
		...parseFailoverConfig(raw),
		repoUrl: str(raw.repoUrl).trim(),
		// resolve() also drops a trailing separator, so `<repoDir>.sync.lock` lands next to the folder.
		repoDir: path.resolve(expandHome(rawRepoDir, homeDir)),
		hostTag,
		hostDescription: str(raw.hostDescription).trim(),
		devices: parseDevices(raw.devices),
		roles,
		rolesError: error,
		rolesOverride: str(raw.roles).trim() !== '',
		creationRoutes: str(raw.creationRoutes),
		creationSender: str(raw.creationSender).trim(),
		intervalSeconds: Math.min(3600, Math.max(30, rawInterval)),
		pullOnly: raw.pullOnly === true,
		gitBinary: resolveGitBinary(str(raw.gitBinary), platform, homeDir),
		sshKeyPath: rawKey.length > 0 ? expandHome(rawKey, homeDir) : '',
		pruneStaleLinks: raw.pruneStaleLinks === true,
		rootLedgers: parseRootLedgers(raw.rootLedgers),
		excludeBots: parseExcludeBots(raw.excludeBots),
		adopted: [],
		fleetFile: false,
		notes: error ? [`roles setting ignored: ${error}`] : []
	}
}
