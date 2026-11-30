/**
 * Rules for file names that must work on every computer of the fleet.
 *
 * Git for Windows refuses to check out a path that Windows cannot store (with its default
 * `core.protectNTFS`), and a rebase or reset onto a commit that holds one fails. One such file in
 * the shared repository would stop every Windows device from syncing, so the plugin never pushes
 * one (see git-sync.ts) and the MCP server never writes one.
 */

/** Device names Windows reserves in any folder, with or without an extension (`nul.txt`). */
const RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i

/**
 * Why one path component cannot be checked out on Windows, or null when it can. Covers everything
 * Git for Windows rejects (`<>:"|?*\`, control characters, a trailing dot or space, reserved device
 * names, `.git` and its 8.3 short name), and is slightly stricter where that is simpler.
 */
export function windowsNameProblem(name: string): string | null {
	if (name === '' || name === '.' || name === '..') {
		return 'is empty, "." or ".."'
	}
	if (/[\u0000-\u001f\u007f]/.test(name)) {
		return 'contains a control character'
	}
	const bad = /[<>:"|?*\\]/.exec(name)
	if (bad) {
		return `contains "${bad[0]}"`
	}
	if (/[. ]$/.test(name)) {
		return 'ends with a dot or a space'
	}
	if (RESERVED_DEVICE_NAMES.test(name.split('.')[0].replace(/ +$/, ''))) {
		return 'is a device name Windows reserves'
	}
	if (/^\.git$/i.test(name) || /^git~[0-9]+$/i.test(name)) {
		return 'is reserved by git'
	}
	return null
}

/**
 * The first reason a repository path (forward slashes) cannot be checked out on Windows, naming the
 * component, or null when it can. `mode` is the git file mode when known: symlinks named like
 * `.gitmodules` are refused too, as git does.
 */
export function windowsPathProblem(file: string, mode?: string): string | null {
	for (const part of file.split('/')) {
		const problem = windowsNameProblem(part)
		if (problem) {
			return `"${part}" ${problem}`
		}
		if (mode === '120000' && /^(\.gitmodules|gitmod~[0-9]+|gi7eba~[0-9]+)/i.test(part)) {
			return `"${part}" is a symlink git refuses on Windows`
		}
	}
	return null
}

/**
 * A non-cone sparse-checkout line that excludes exactly `file`. Every ASCII character other than
 * letters, digits, `.`, `_`, `-` and `/` is escaped with a backslash, so the line matches the path
 * literally. A line break cannot be written into a pattern; `*` stands in for it.
 */
export function sparseExcludeLine(file: string): string {
	let out = ''
	for (const ch of file) {
		if (ch === '\n' || ch === '\r') {
			out += '*'
		} else if (/[A-Za-z0-9._\/-]/.test(ch) || ch.charCodeAt(0) > 0x7f) {
			out += ch
		} else {
			out += `\\${ch}`
		}
	}
	return `!/${out}`
}

/** Hide user-info (`user:token@`) in any `scheme://` URL inside `text`. */
export function redactCredentials(text: string): string {
	return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+@/gi, '$1***@')
}
