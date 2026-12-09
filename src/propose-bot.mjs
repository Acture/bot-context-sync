// Bot Context Sync: show the owner a card that proposes a role bot, from a bot's own chat.
//
// When the owner presses "Deploy to this device", the plugin writes offers/offer-<role>.json next to
// this file and hands a bot the command `node "<this file>" <role> <token>`. This script passes the
// proposal's name and SOUL lines to Orca's own `orca bot create --offer` as plain arguments (no
// shell), so text from the shared role declaration is never read as a command or as instructions.
// Orca shows the owner a card and creates nothing until they press Create bot; it refuses a name
// that is already taken. The answer goes to offers/result-<role>.json for the plugin's panel.
//
// Dependency-free; the plugin copies it to ~/.orca/scripts/bot-context-sync/ (keep in step with deploy.ts).

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TOKEN = /^[a-f0-9]{16,64}$/
const FIELD_MAX = { purpose: 240, watches: 400, does: 400, reports: 400 }
const OPTIONAL_FIELDS = ['watches', 'does', 'reports']
const oneLine = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/\p{Cc}/u.test(value)

/** A proposal older than this is not shown (the plugin drops it too; this holds while the plugin is stopped). */
const OFFER_TTL_MS = 24 * 60 * 60 * 1000

/** The proposal's files: lower-case ID plus a hash of the exact ID, per command (token) for the claim and answer, as deploy.ts names them. */
export function offerFiles(scriptDir, roleId) {
	const key = `${roleId.toLowerCase()}-${createHash('sha256').update(roleId).digest('hex').slice(0, 8)}`
	const dir = path.join(scriptDir, 'offers')
	return {
		dir,
		offer: path.join(dir, `offer-${key}.json`),
		result: (token) => path.join(dir, `result-${key}-${token}.json`),
		claim: (token) => path.join(dir, `claim-${key}-${token}`)
	}
}

/** Claim this command once, atomically: `claimed`, `taken` (it already ran or runs), or `failed` (cannot be recorded). */
export function claim(file, now) {
	try {
		fs.writeFileSync(file, `${now()}\n`, { flag: 'wx' })
		return 'claimed'
	} catch (err) {
		return err && err.code === 'EEXIST' ? 'taken' : 'failed'
	}
}

function readJson(file) {
	try {
		if (!fs.lstatSync(file).isFile()) return null
		const value = JSON.parse(fs.readFileSync(file, 'utf8'))
		return value && typeof value === 'object' && !Array.isArray(value) ? value : null
	} catch {
		return null
	}
}

/** The pending proposal for `roleId` made with `token`, or null (missing, malformed, or replaced). */
export function readOffer(file, roleId, token) {
	const offer = readJson(file)
	if (!offer || offer.version !== 1 || offer.roleId !== roleId || offer.token !== token || typeof offer.createdAt !== 'number') return null
	if (!oneLine(offer.name, 64) || !oneLine(offer.purpose, FIELD_MAX.purpose)) return null
	for (const key of OPTIONAL_FIELDS) {
		if (offer[key] !== undefined && !oneLine(offer[key], FIELD_MAX[key])) return null
	}
	return offer
}

/** Arguments for `orca bot create --offer`. `--flag=value` keeps a value that starts with `--` a value. */
export function offerArgs(offer) {
	const args = ['bot', 'create', '--offer', `--name=${offer.name}`, `--purpose=${offer.purpose}`]
	for (const key of OPTIONAL_FIELDS) {
		if (offer[key] !== undefined) args.push(`--${key}=${offer[key]}`)
	}
	args.push('--json')
	return args
}

/** Run the Orca CLI without a shell. ORCA_CLI_COMMAND may name another executable, or a .js/.mjs file run with this Node. */
function runOrca(args, env) {
	const command = env.ORCA_CLI_COMMAND || 'orca'
	const [file, prefix] = /\.(c|m)?js$/i.test(command) ? [process.execPath, [command]] : [command, []]
	return new Promise((resolve) => {
		execFile(file, [...prefix, ...args], { env, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
			resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
		})
	})
}

function clean(text, max = 300) {
	return String(text ?? '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, max)
}

/** Orca's answer: `{ ok: true, result: { offered, message } }` or `{ ok: false, error: { code, message } }`. */
function readAnswer({ error, stdout, stderr }) {
	let parsed = null
	for (const text of [stdout, stderr]) {
		try {
			parsed = JSON.parse(text)
			break
		} catch {
			// not JSON: try the other stream
		}
	}
	if (parsed && parsed.ok === true && parsed.result && typeof parsed.result.offered === 'boolean') {
		return { offered: parsed.result.offered, message: clean(parsed.result.message) || (parsed.result.offered ? 'Orca showed the card.' : 'Orca did not show the card.') }
	}
	if (parsed && parsed.ok === false && parsed.error) {
		const code = typeof parsed.error.code === 'string' && /^[a-z0-9_]{1,64}$/i.test(parsed.error.code) ? parsed.error.code : 'orca_error'
		return { offered: false, code, message: clean(parsed.error.message) || code }
	}
	if (error && error.code === 'ENOENT') {
		return { offered: false, code: 'orca_cli_unavailable', message: 'The orca command was not found in this shell; run this from a bot chat in Orca.' }
	}
	if (error && error.killed) return { offered: false, code: 'timeout', message: 'Orca did not answer within 60 seconds.' }
	return { offered: false, code: 'invalid_cli_response', message: clean(stderr || stdout || (error && error.message)) || 'Orca gave no answer.' }
}

function writeResult(file, value) {
	const tmp = `${file}.tmp-${process.pid}`
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
		fs.renameSync(tmp, file)
		return true
	} catch {
		try {
			fs.rmSync(tmp, { force: true })
		} catch {
			// nothing left to clean up
		}
		return false
	}
}

/**
 * What the bot that ran this reads. Fixed words and the strict role ID only: Orca's own message echoes
 * the proposed name, which comes from the shared declaration, so it goes to the panel (the result
 * file), never to the bot.
 */
function spoken(roleId, answer) {
	if (answer.offered) return `Done: Orca now shows the owner a card proposing the ${roleId} role bot. Nothing else to do.`
	switch (answer.code) {
		case 'not_in_bot_chat':
			return "Run this from a bot's chat in Orca: only a bot can propose a new bot to its owner. Nothing was proposed."
		case 'orca_cli_unavailable':
			return 'The orca command was not found in this shell, so nothing was proposed. Run it from a bot chat in Orca.'
		case 'timeout':
			return 'Orca did not answer within 60 seconds; the Bot Sync panel shows what to do. Do not retry on your own.'
		default:
			return `Orca did not show the card${answer.code ? ` (${answer.code})` : ''}; the Bot Sync panel shows why. Nothing else to do.`
	}
}

/**
 * Propose the pending bot for `roleId` once. Returns `{ exitCode, message }`: 0 when the card is shown
 * (or already was, or nothing is pending), 1 when Orca did not show it, 2 when not run from a bot's chat.
 */
export async function propose({ scriptDir, argv, env = process.env, run = runOrca, now = Date.now }) {
	const [roleId = '', token = ''] = argv
	if (!ROLE_ID.test(roleId) || !TOKEN.test(token)) {
		return { exitCode: 1, message: 'Usage: node propose-bot.mjs <role-id> <token> (copy the command from Bot Context Sync).' }
	}
	const files = offerFiles(scriptDir, roleId)
	const offer = readOffer(files.offer, roleId, token)
	if (!offer) {
		return { exitCode: 0, message: `Nothing to do: no pending deploy of ${roleId} matches this command (it was deployed, cancelled or replaced by a newer one).` }
	}
	if (now() - offer.createdAt > OFFER_TTL_MS) {
		return { exitCode: 0, message: `Nothing to do: the deploy of ${roleId} this command belongs to expired; press Deploy in Bot Sync again if it is still wanted.` }
	}
	const resultFile = files.result(token)
	// Each command runs Orca at most once, whatever the outcome: a run that timed out may still have
	// shown a card. Try again in the panel makes a new command.
	const claimed = claim(files.claim(token), now)
	if (claimed === 'taken') {
		const earlier = readJson(resultFile)
		return earlier && earlier.token === token && earlier.offered === true
			? { exitCode: 0, message: `Already proposed the ${roleId} role bot; the card is in the chat where it was run. Nothing else to do.` }
			: { exitCode: 1, message: `This command already ran; press Try again in Bot Sync for a new one if no card appeared. Nothing else to do.` }
	}
	if (claimed === 'failed') {
		// Without a record of this run, a retry could ask Orca a second time.
		return { exitCode: 1, message: `Could not record this command in ${files.dir}, so nothing was proposed. Run it from a bot chat whose shell can write there. Nothing else to do.` }
	}
	// The proposal may have been withdrawn or replaced between reading it and claiming this command.
	if (!readOffer(files.offer, roleId, token)) {
		return { exitCode: 0, message: `Nothing to do: the deploy of ${roleId} was withdrawn or replaced just now.` }
	}
	const finish = (answer, exitCode) => {
		const saved = writeResult(resultFile, { version: 1, token, offered: answer.offered, message: answer.message, ...(answer.code ? { code: answer.code } : {}), at: now() })
		const said = spoken(roleId, answer)
		return { exitCode, message: saved ? said : `${said} (The panel could not be told: ${resultFile} is not writable.)` }
	}
	if (!String(env.ORCA_AGENT_SESSION_ID ?? '').trim()) {
		return finish({ offered: false, code: 'not_in_bot_chat', message: "Run this from a bot's chat in Orca: only a bot can propose a new bot to its owner." }, 2)
	}
	const answer = readAnswer(await run(offerArgs(offer), env))
	return finish(answer, answer.offered ? 0 : 1)
}

// Node names its entry module after the real path, so compare real paths (temp folders and homes can be links).
const invokedDirectly = (() => {
	try {
		return process.argv[1] !== undefined && import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href
	} catch {
		return false
	}
})()

if (invokedDirectly) {
	const scriptDir = path.dirname(fileURLToPath(import.meta.url))
	propose({ scriptDir, argv: process.argv.slice(2) }).then(
		({ exitCode, message }) => {
			process.stdout.write(`${message}\n`)
			process.exitCode = exitCode
		},
		(err) => {
			process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
			process.exitCode = 1
		}
	)
}
