import * as fs from 'node:fs'
import * as path from 'node:path'
import { findSecretKind, roleIdProblem, parseProvisionFields } from './config.ts'
import { FLEET_FILE, parseFleet } from './fleet.ts'
import type { Declaration, TargetHost } from './protocol.ts'

export function parseDeclaration(input: unknown, hosts: readonly TargetHost[]): Declaration {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a role declaration')
	const obj = input as Record<string, unknown>
	const roleId = typeof obj.roleId === 'string' ? obj.roleId : ''
	const problem = roleIdProblem(roleId)
	if (problem) throw new Error(`Invalid role ID: ${problem}`)
	const label = typeof obj.label === 'string' ? obj.label.trim() : ''
	if (!label || label.length > 120 || /[\x00-\x1f\x7f]/.test(label)) throw new Error('Label must be one line (1–120 characters)')
	const keywords = Array.isArray(obj.keywords) ? obj.keywords : []
	if (!keywords.length || keywords.length > 20 || keywords.some((k) => typeof k !== 'string' || !k.trim() || k.length > 100 || /[\x00-\x1f\x7f]/.test(k))) {
		throw new Error('Enter 1–20 non-empty, single-line keywords')
	}
	const fields = parseProvisionFields({ ...obj, desiredOn: obj.desiredOn === undefined ? hosts.filter((h) => !h.pullOnly).map((h) => h.tag) : obj.desiredOn })
	if (!fields.purpose) throw new Error('Purpose is required')
	const known = new Set(hosts.map((h) => h.tag))
	for (const tag of [...(fields.desiredOn ?? []), ...Object.keys(fields.defaultAgentByHost ?? {})]) {
		if (!known.has(tag)) throw new Error('Unknown target host')
	}
	const listed = [...new Set((keywords as string[]).map((k) => k.trim()))]
	const result = { roleId, label, keywords: listed, ...fields, purpose: fields.purpose, desiredOn: fields.desiredOn ?? [] }
	assertNoSecret(JSON.stringify(result))
	return result
}

export function assertNoSecret(text: string): void {
	const kind = findSecretKind(text)
	if (kind) throw new Error(`Role declaration blocked: possible ${kind}`)
}

export function lstat(file: string): fs.Stats | null {
	try { return fs.lstatSync(file) } catch (err) {
		if ((err as { code?: string }).code === 'ENOENT') return null
		throw err
	}
}

/** Check every component below the configured root, including junctions and dangling links. */
export function checkedPath(root: string, rel: string, kind: 'file' | 'dir'): string {
	const parts = rel.split('/')
	if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part))) throw new Error('Unsafe relative path')
	const rootStat = lstat(root)
	if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Shared root is not a real directory')
	let current = root
	for (const [i, part] of parts.entries()) {
		// Do not introduce paths that collide on a case-insensitive checkout.
		if (lstat(current)?.isDirectory() && fs.readdirSync(current).some((name) => name !== part && name.toLowerCase() === part.toLowerCase())) {
			throw new Error(`Case-insensitive path collision: ${rel}`)
		}
		current = path.join(current, part)
		const stat = lstat(current)
		const wantsDir = i < parts.length - 1 || kind === 'dir'
		if (stat && (stat.isSymbolicLink() || (wantsDir ? !stat.isDirectory() : !stat.isFile()))) throw new Error(`Refusing unmanaged path: ${rel}`)
	}
	return current
}

export function readDeclarationFleet(repoDir: string): string | null {
	const file = checkedPath(repoDir, FLEET_FILE, 'file')
	return lstat(file) ? fs.readFileSync(file, 'utf8') : null
}

export function declarationValue({ roleId: _id, ...value }: Declaration): Omit<Declaration, 'roleId'> {
	return value
}

/** Append to a validated JSON document without reserializing its existing properties. */
export function appendFleetRole(text: string, declaration: Declaration): string {
	const base = text.replace(/\r\n/g, '\n')
	const raw = JSON.parse(base) as { roles?: Record<string, unknown> }
	const tokens = [...base.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g)]
	let depth = 0
	let rolesClose: number | undefined
	let scanningRoles = false
	for (const [index, token] of tokens.entries()) {
		const part = token[0]
		if (depth === 1 && part.startsWith('"') && tokens[index + 1]?.[0] === ':' && tokens[index + 2]?.[0] === '{' && JSON.parse(part) === 'roles') {
			scanningRoles = true
		}
		if (part === '{' || part === '[') depth += 1
		if (part === '}' || part === ']') {
			if (depth === 2 && scanningRoles) { rolesClose = token.index; scanningRoles = false }
			depth -= 1
		}
	}
	const at = rolesClose ?? tokens[tokens.length - 1].index!
	const before = base.slice(0, at).trimEnd()
	const key = declaration.roleId
	const value = declarationValue(declaration)
	const property = rolesClose === undefined
		? `  "roles": ${JSON.stringify({ [key]: value }, null, 2).replace(/\n/g, '\n  ')}`
		: `    ${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replace(/\n/g, '\n    ')}`
	const comma = Object.keys(rolesClose === undefined ? raw : raw.roles ?? {}).length ? ',' : ''
	const closingPadding = base.slice(before.length, at).includes('\n') ? base.slice(before.length, at) : `\n${rolesClose === undefined ? '' : '  '}`
	return `${before}${comma}\n${property}${closingPadding}${base.slice(at).trimEnd()}\n`
}

/** Plan only explicit declaration/skeleton files; an already existing file is never staged. */
export function planDeclaration(repoDir: string, oldFleet: string | null, declaration: Declaration): Map<string, string> {
	const parsed = parseFleet(oldFleet ?? '{}')
	if (parsed.error) throw new Error(parsed.error)
	const raw = JSON.parse(oldFleet ?? '{}') as { roles?: Record<string, unknown> }
	const roles = raw.roles ?? {}
	const id = declaration.roleId
	if (Object.keys(roles).some((name) => name.toLowerCase() === id.toLowerCase())) throw new Error('Role ID already exists')
	const fleet = appendFleetRole(oldFleet ?? '{}', declaration)
	assertNoSecret(fleet)
	const next = parseFleet(fleet)
	if (next.error) throw new Error(next.error)
	const files = new Map([[FLEET_FILE, fleet]])
	for (const [suffix, text] of [
		['rules.md', `# ${id} rules\n`],
		...declaration.desiredOn.map((tag) => [`memory.${tag}.md`, `# ${id} memory (${tag})\n`]),
		['log/README.md', `# ${id} logs\n`],
		['skills/README.md', `# ${id} skills\n`]
	]) {
		const rel = `bots/${id}/${suffix}`
		if (!lstat(checkedPath(repoDir, rel, 'file'))) files.set(rel, text)
	}
	return files
}
