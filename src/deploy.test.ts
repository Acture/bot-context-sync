import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, test } from 'orca/testing'
import { parseRoles, type RoleDef } from './config.ts'
import {
	createRoleDir,
	deployBlocker,
	deployBody,
	deployName,
	deployProposal,
	describeDeploy,
	listOffers,
	offerPaths,
	offersDir,
	proposeCommand,
	readOffer,
	readOfferResult,
	removeOffer,
	roleDirState,
	sameProposal,
	withdrawOffer,
	writeOffer,
	type Offer
} from './deploy.ts'
import { bundledProposeScriptPath, stableProposeScriptPath, stableScriptDir, syncMcpServerCopy } from './mcp-copy.ts'

const { roles: ROLES, error } = parseRoles(
	JSON.stringify({
		analyst: {
			label: 'Analyst',
			keywords: ['Analyst'],
			purpose: 'Review the weekly reports.',
			watches: 'The shared reports folder',
			does: 'Summarizes new findings',
			reports: 'A short note in the owner chat',
			desiredOn: ['mac']
		},
		research: { label: 'Analyst', keywords: ['Research'] },
		scholar: { label: '研究员', keywords: ['研究'] },
		mail: { label: 'Mail @ home', keywords: ['Mail'] },
		legacy: ['Legacy'],
		nul: { label: 'Device name', keywords: ['Device'] }
	})
)
const role = (id: string): RoleDef => ROLES.find((r) => r.id === id)!
const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

test('a deployed bot is named <persona>@<device> after a label that maps back to its role, else after its ID', () => {
	assert.equal(error, null)
	assert.equal(deployName(role('analyst'), 'mac', ROLES), 'Analyst@mac')
	// "Analyst@mac" would be the analyst role's bot, so research falls back to its ID.
	assert.equal(deployName(role('research'), 'mac', ROLES), 'research@mac')
	assert.equal(deployName(role('scholar'), 'desktop', ROLES), '研究员@desktop')
	// A label with "@" would read as a device suffix.
	assert.equal(deployName(role('mail'), 'mac', ROLES), 'mail@mac')
	// Neither the label nor the ID contains a keyword of the role: nothing maps back.
	const loner = { id: 'w1', label: 'Writer', keywords: ['Scribe'] }
	assert.equal(deployName(loner, 'mac', [loner]), null)
	// Orca keeps names to 64 characters.
	const long = { id: 'longrole', label: 'L'.repeat(60), keywords: ['longrole', 'L'] }
	assert.equal(deployName(long, 'office', [long]), 'longrole@office')
})

test('the proposal takes its SOUL lines from the role declaration, and refuses what Orca or a shell should never see', () => {
	assert.deepEqual(deployProposal(role('analyst'), 'mac', ROLES), {
		proposal: {
			roleId: 'analyst',
			name: 'Analyst@mac',
			purpose: 'Review the weekly reports.',
			watches: 'The shared reports folder',
			does: 'Summarizes new findings',
			reports: 'A short note in the owner chat'
		}
	})
	// A legacy role declares no purpose: a fixed first line names it.
	assert.deepEqual(deployProposal(role('legacy'), 'mac', ROLES), {
		proposal: { roleId: 'legacy', name: 'legacy@mac', purpose: 'Act as legacy for the shared legacy role; read shared/rules.md first.' }
	})
	assert.match((deployProposal(role('nul'), 'mac', ROLES) as { problem: string }).problem, /cannot name a bot folder/)
	const leaky = { ...role('analyst'), purpose: 'Use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to read' }
	assert.match((deployProposal(leaky, 'mac', [leaky]) as { problem: string }).problem, /possible GitHub token/)
	const twoLines = { ...role('analyst'), does: 'One\nTwo' }
	assert.match((deployProposal(twoLines, 'mac', [twoLines]) as { problem: string }).problem, /does must be one line/)
	// Two IDs that differ only in letter case would share one folder on Windows and macOS.
	const twins = [role('analyst'), { ...role('analyst'), id: 'Analyst' }]
	assert.match((deployProposal(twins[0], 'mac', twins) as { problem: string }).problem, /Another role's ID \(Analyst\) differs only in letter case/)
})

test('a pending proposal still matches only while the declaration says the same', () => {
	const current = (deployProposal(role('analyst'), 'mac', ROLES) as { proposal: Parameters<typeof sameProposal>[1] }).proposal
	assert.ok(sameProposal({ ...current }, current))
	assert.ok(!sameProposal({ ...current, name: 'Analyst Pro@mac' }, current))
	assert.ok(!sameProposal({ ...current, reports: undefined }, current))
	assert.ok(!sameProposal({ ...current, purpose: 'Something else.' }, current))
})

test('deploy is blocked by a taken name, an excluded name, another device, or a missing folder on a pull-only device', () => {
	const ok = { name: 'Analyst@mac', hostTag: 'mac', localBotNames: ['Other@mac'], excludedName: false, owner: 'mac', roleDir: 'ok' as const, pullOnly: false }
	assert.equal(deployBlocker(ok), null)
	assert.equal(deployBlocker({ ...ok, roleDir: 'missing' }), null)
	assert.match(deployBlocker({ ...ok, localBotNames: ['analyst@MAC '] }) ?? '', /A bot named Analyst@mac already exists/)
	assert.match(deployBlocker({ ...ok, excludedName: true }) ?? '', /Bots Excluded on This Device/)
	assert.match(deployBlocker({ ...ok, owner: 'backup' }) ?? '', /bot of backup/)
	assert.match(deployBlocker({ ...ok, roleDir: 'missing', pullOnly: true }) ?? '', /not on this device yet/)
	assert.equal(deployBlocker({ ...ok, roleDir: { problem: 'nope' } }), 'nope')
})

test('the role folder must be a real folder of the clone: junctions and case collisions are refused, a missing one is created', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-deploy-dir-'))
	try {
		const repoDir = path.join(root, 'shared-sync')
		fs.mkdirSync(repoDir)
		assert.match((roleDirState(repoDir, 'analyst') as { problem: string }).problem, /not cloned yet/)
		fs.mkdirSync(path.join(repoDir, '.git'))
		assert.equal(roleDirState(repoDir, 'analyst'), 'missing')
		createRoleDir(repoDir, 'analyst')
		assert.equal(roleDirState(repoDir, 'analyst'), 'ok')
		assert.ok(fs.lstatSync(path.join(repoDir, 'bots', 'analyst')).isDirectory())
		// Another case of the same folder is the same folder on Windows and macOS.
		assert.match((roleDirState(repoDir, 'Analyst') as { problem: string }).problem, /Case-insensitive path collision/)
		// `bots` checked out as a link (a junction on Windows) could point anywhere on this computer.
		const outside = path.join(root, 'outside')
		fs.mkdirSync(path.join(outside, 'analyst'), { recursive: true })
		fs.rmSync(path.join(repoDir, 'bots'), { recursive: true })
		fs.symlinkSync(outside, path.join(repoDir, 'bots'), process.platform === 'win32' ? 'junction' : 'dir')
		assert.match((roleDirState(repoDir, 'analyst') as { problem: string }).problem, /Refusing unmanaged path/)
		assert.throws(() => createRoleDir(repoDir, 'beta'), /Refusing unmanaged path/)
		assert.deepEqual(fs.readdirSync(outside), ['analyst'])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

function offer(extra: Partial<Offer> = {}): Offer {
	return {
		version: 1,
		roleId: 'analyst',
		name: 'Analyst@mac',
		purpose: 'Review the weekly reports.',
		watches: 'The shared reports folder',
		hostTag: 'mac',
		token: TOKEN,
		createdAt: 1_795_860_000_000,
		via: 'manual',
		...extra
	}
}

test('proposals are stored per role, results count only for their own token, and role IDs cannot leave the folder', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-deploy-offers-'))
	try {
		const dir = offersDir(root)
		const files = offerPaths(dir, 'analyst')
		assert.deepEqual(listOffers(dir), [])
		writeOffer(dir, offer())
		assert.deepEqual(readOffer(dir, 'analyst'), offer())
		assert.equal(readOffer(dir, 'Analyst'), null)
		fs.writeFileSync(files.result(TOKEN), JSON.stringify({ version: 1, token: TOKEN, offered: true, message: 'Shown.\u0007', at: 5 }))
		assert.deepEqual(readOfferResult(dir, 'analyst', TOKEN), { version: 1, token: TOKEN, offered: true, message: 'Shown.', at: 5 })
		assert.equal(readOfferResult(dir, 'analyst', 'f'.repeat(32)), null)
		// The same proposal again keeps its result and claim.
		fs.writeFileSync(files.claim(TOKEN), '1')
		writeOffer(dir, offer({ via: 'secretary', deliveredTo: 'Mac secretary' }))
		assert.ok(readOfferResult(dir, 'analyst', TOKEN) && fs.existsSync(files.claim(TOKEN)))
		// A replacement that cannot be written leaves the shown proposal and its answer as they were.
		const blocker = `${files.offer}.tmp-${process.pid}`
		fs.mkdirSync(blocker)
		assert.throws(() => writeOffer(dir, offer({ token: 'f'.repeat(32) })))
		fs.rmdirSync(blocker)
		assert.equal(readOffer(dir, 'analyst')?.token, TOKEN)
		assert.equal(readOfferResult(dir, 'analyst', TOKEN)?.offered, true)
		// A new proposal drops older answers and claims, but never its own answer, which can arrive at once.
		const next = 'f'.repeat(32)
		fs.writeFileSync(files.result(next), JSON.stringify({ version: 1, token: next, offered: true, message: 'Fast.', at: 6 }))
		writeOffer(dir, offer({ token: next }))
		assert.equal(readOfferResult(dir, 'analyst', TOKEN), null)
		assert.equal(fs.existsSync(files.claim(TOKEN)), false)
		assert.equal(readOfferResult(dir, 'analyst', next)?.message, 'Fast.')
		// IDs that differ only in letter case never share a file, even on a case-insensitive file system.
		assert.notEqual(offerPaths(dir, 'Analyst').offer.toLowerCase(), files.offer.toLowerCase())
		writeOffer(dir, offer({ roleId: 'Analyst', token: 'e'.repeat(32) }))
		assert.deepEqual(listOffers(dir).map((o) => `${o.roleId}:${o.token[0]}`).sort(), ['Analyst:e', 'analyst:f'])
		removeOffer(dir, 'Analyst')
		assert.equal(readOffer(dir, 'analyst')?.token, 'f'.repeat(32))
		// Malformed or misplaced files are ignored.
		fs.writeFileSync(path.join(dir, 'offer-broken.json'), '{ nope')
		fs.writeFileSync(path.join(dir, 'offer-other.json'), JSON.stringify(offer()))
		assert.deepEqual(listOffers(dir).map((o) => o.roleId), ['analyst'])
		assert.equal(readOffer(dir, '../analyst'), null)
		assert.throws(() => removeOffer(dir, '..\\..\\x'), /Not a role ID/)
		fs.writeFileSync(files.claim('f'.repeat(32)), '1')
		removeOffer(dir, 'analyst')
		assert.deepEqual(listOffers(dir), [])
		assert.deepEqual(fs.readdirSync(dir).sort(), ['offer-broken.json', 'offer-other.json'])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('the handed-over command quotes Windows and POSIX paths for every shell and carries no declaration text', () => {
	assert.equal(
		proposeCommand('C:\\Users\\Ada Lovelace\\.orca\\scripts\\bot-context-sync\\propose-bot.mjs', 'analyst', TOKEN),
		`node "C:/Users/Ada Lovelace/.orca/scripts/bot-context-sync/propose-bot.mjs" analyst ${TOKEN}`
	)
	assert.equal(proposeCommand('/home/ada/.orca/scripts/bot-context-sync/propose-bot.mjs', 'analyst', TOKEN), `node "/home/ada/.orca/scripts/bot-context-sync/propose-bot.mjs" analyst ${TOKEN}`)
	assert.equal(proposeCommand('\\\\server\\share\\.orca\\propose-bot.mjs', 'analyst', TOKEN), `node "//server/share/.orca/propose-bot.mjs" analyst ${TOKEN}`)
	// On POSIX a backslash is part of a folder name, not a separator: never turn it into another path.
	for (const bad of ['C:\\Users\\$me\\p.mjs', 'C:\\Users\\100%\\p.mjs', 'C:\\Users\\a"b\\p.mjs', '/home/a`b/p.mjs', '/home/wow!/p.mjs', 'relative/p.mjs', '/home/ada\\team/p.mjs']) {
		assert.equal(proposeCommand(bad, 'analyst', TOKEN), null, bad)
	}
	assert.equal(proposeCommand('/p.mjs', '../x', TOKEN), null)
	assert.equal(proposeCommand('/p.mjs', 'analyst', 'not-a-token'), null)
	const body = deployBody('analyst', 'mac', `node "/p.mjs" analyst ${TOKEN}`)
	assert.ok(body.endsWith(`\nnode "/p.mjs" analyst ${TOKEN}`))
	assert.ok(body.includes('{"roleId":"analyst","targetHost":"mac"}'))
	assert.ok(!/weekly reports|Summarizes/.test(body))
})

test('the panel state follows the proposal: available, pending, offered, refused, unavailable', () => {
	const command = `node "/p.mjs" analyst ${TOKEN}`
	assert.deepEqual(describeDeploy({ name: 'Analyst@mac', problem: null, offer: null, result: null, command: null }), { name: 'Analyst@mac', state: 'available' })
	assert.deepEqual(describeDeploy({ name: null, problem: 'No name.', offer: null, result: null, command: null }), { state: 'unavailable', message: 'No name.' })
	const handed = describeDeploy({ name: 'Analyst@mac', problem: null, offer: offer({ via: 'secretary', deliveredTo: 'Mac secretary' }), result: null, command })
	assert.equal(handed.state, 'pending')
	assert.match(handed.message ?? '', /Handed to Mac secretary/)
	assert.equal(handed.command, command)
	assert.match(describeDeploy({ name: null, problem: null, offer: offer(), result: null, command }).message ?? '', /Run the command below from a bot's chat/)
	const shown = describeDeploy({ name: null, problem: null, offer: offer(), result: { version: 1, token: TOKEN, offered: true, message: 'Shown.', at: 1 }, command })
	assert.equal(shown.state, 'offered')
	const refused = describeDeploy({ name: null, problem: null, offer: offer(), result: { version: 1, token: TOKEN, offered: false, message: 'Your owner already has a bot named Analyst@mac.', at: 1 }, command })
	assert.deepEqual([refused.state, refused.message], ['refused', 'Your owner already has a bot named Analyst@mac.'])
})

// ---- propose-bot.mjs, run as a bot would run it -------------------------------------------------

const FAKE_ORCA = `import * as fs from 'node:fs'
fs.appendFileSync(process.env.FAKE_ORCA_LOG, JSON.stringify({ argv: process.argv.slice(2), session: process.env.ORCA_AGENT_SESSION_ID ?? null }) + '\\n')
const answer = process.env.FAKE_ORCA_ANSWER
if (answer === 'taken') process.stdout.write(JSON.stringify({ ok: true, result: { offered: false, message: 'Your owner already has a bot named Analyst@mac; no card was shown. Pick another name.' } }))
else if (answer === 'error') { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: "Run this from a bot's chat." } })); process.exitCode = 1 }
else process.stdout.write(JSON.stringify({ ok: true, result: { offered: true, message: 'Your owner now sees a card proposing Analyst@mac.' } }))
`

type Run = { code: number; stdout: string; stderr: string }

function run(file: string, args: string[], env: NodeJS.ProcessEnv, shell = false): Promise<Run> {
	return new Promise((resolve) => {
		execFile(file, args, { env, timeout: 30_000, windowsHide: true, ...(shell ? { shell: true } : {}) }, (err, stdout, stderr) => {
			const exit = (err as unknown as { code?: unknown } | null)?.code
			const code = err ? (typeof exit === 'number' ? exit : -1) : 0
			resolve({ code, stdout: String(stdout), stderr: String(stderr) })
		})
	})
}

test('propose-bot.mjs passes the declaration to orca bot create --offer as plain arguments, once per proposal', async () => {
	// A home folder with a space and non-ASCII characters, as Windows user folders often have.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs deploy 测试-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const script = stableProposeScriptPath(orcaRoot)
		assert.equal(syncMcpServerCopy(bundledProposeScriptPath(), script).status, 'written')
		const dir = offersDir(stableScriptDir(orcaRoot))
		const fake = path.join(root, 'fake-orca.mjs')
		const log = path.join(root, 'calls.jsonl')
		fs.writeFileSync(fake, FAKE_ORCA)
		const calls = (): { argv: string[]; session: string | null }[] =>
			fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
		// Text a shell or the CLI's flag parser would misread, if it ever reached one.
		const tricky = offer({ purpose: '--help "quoted" $(touch pwned) %PATH% & | ; `id` 中文 \\ end', watches: '-x starts with a dash', does: 'a=b=c', createdAt: Date.now() })
		writeOffer(dir, tricky)
		const env = { ...process.env, ORCA_AGENT_SESSION_ID: 'session-1', ORCA_CLI_COMMAND: fake, FAKE_ORCA_LOG: log, FAKE_ORCA_ANSWER: 'offered' }

		const first = await run(process.execPath, [script, 'analyst', TOKEN], env)
		assert.equal(first.code, 0, first.stderr)
		// The bot that ran it reads fixed words and the role ID; the declaration's text stays out of its prompt.
		assert.equal(first.stdout.trim(), 'Done: Orca now shows the owner a card proposing the analyst role bot. Nothing else to do.')
		assert.deepEqual(calls(), [{
			argv: ['bot', 'create', '--offer', '--name=Analyst@mac', `--purpose=${tricky.purpose}`, `--watches=${tricky.watches}`, `--does=${tricky.does}`, '--json'],
			session: 'session-1'
		}])
		assert.equal(readOfferResult(dir, 'analyst', TOKEN)?.offered, true)
		assert.ok(!fs.existsSync(path.join(root, 'pwned')))

		// Run again (a retried handoff): the card is already shown, Orca is not asked twice.
		const again = await run(process.execPath, [script, 'analyst', TOKEN], env)
		assert.equal(again.code, 0)
		assert.match(again.stdout, /Already proposed the analyst role bot/)
		// A command from an older proposal does nothing.
		const stale = await run(process.execPath, [script, 'analyst', 'f'.repeat(32)], env)
		assert.equal(stale.code, 0)
		assert.match(stale.stdout, /Nothing to do/)
		assert.equal(calls().length, 1)

		// Outside a bot's chat Orca cannot show a card: say so, without asking it.
		const next = (letter: string, createdAt = Date.now()): string => {
			writeOffer(dir, offer({ token: letter.repeat(32), createdAt }))
			return letter.repeat(32)
		}
		const second = next('b')
		const { ORCA_AGENT_SESSION_ID: _session, ...noSession } = env
		const outside = await run(process.execPath, [script, 'analyst', second], noSession)
		assert.equal(outside.code, 2)
		assert.match(outside.stdout, /Run this from a bot's chat in Orca/)
		assert.equal(readOfferResult(dir, 'analyst', second)?.code, 'not_in_bot_chat')
		// Whatever its outcome, a command runs Orca at most once; Try again in the panel makes a new one.
		const rerun = await run(process.execPath, [script, 'analyst', second], env)
		assert.equal(rerun.code, 1)
		assert.match(rerun.stdout, /This command already ran; press Try again/)
		assert.equal(calls().length, 1)

		// Orca refuses a taken name; its words reach the panel, not the bot.
		const third = next('c')
		const taken = await run(process.execPath, [script, 'analyst', third], { ...env, FAKE_ORCA_ANSWER: 'taken' })
		assert.equal(taken.code, 1)
		assert.ok(!taken.stdout.includes('Analyst@mac'), taken.stdout)
		assert.deepEqual(
			[readOfferResult(dir, 'analyst', third)?.offered, readOfferResult(dir, 'analyst', third)?.message],
			[false, 'Your owner already has a bot named Analyst@mac; no card was shown. Pick another name.']
		)
		const fourth = next('d')
		const refused = await run(process.execPath, [script, 'analyst', fourth], { ...env, FAKE_ORCA_ANSWER: 'error' })
		assert.equal(refused.code, 1)
		assert.equal(readOfferResult(dir, 'analyst', fourth)?.code, 'invalid_argument')
		const fifth = next('e')
		const missing = await run(process.execPath, [script, 'analyst', fifth], { ...env, ORCA_CLI_COMMAND: path.join(root, 'no-such-orca') })
		assert.equal(missing.code, 1)
		assert.equal(readOfferResult(dir, 'analyst', fifth)?.code, 'orca_cli_unavailable')
		assert.equal(calls().length, 3)
		// Two bots handed the same command at once: only one reaches Orca.
		const sixth = next('a')
		const both = await Promise.all([1, 2].map(() => run(process.execPath, [script, 'analyst', sixth], env)))
		assert.ok(both.some((r) => r.code === 0), JSON.stringify(both))
		assert.equal(calls().length, 4)
		// A proposal older than a day is not shown, even while the plugin is stopped and cannot drop it.
		const dayOld = next('9', Date.now() - 25 * 60 * 60 * 1000)
		const expired = await run(process.execPath, [script, 'analyst', dayOld], env)
		assert.equal(expired.code, 0)
		assert.match(expired.stdout, /Nothing to do: the deploy of analyst this command belongs to expired/)
		assert.equal(calls().length, 4)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('the exact handed-over command runs in cmd and PowerShell on Windows, and in sh elsewhere', async () => {
	if (!/^node(\.exe)?$/i.test(path.basename(process.execPath))) return
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs deploy shell 测试-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const script = stableProposeScriptPath(orcaRoot)
		syncMcpServerCopy(bundledProposeScriptPath(), script)
		const dir = offersDir(stableScriptDir(orcaRoot))
		const fake = path.join(root, 'fake-orca.mjs')
		const log = path.join(root, 'calls.jsonl')
		fs.writeFileSync(fake, FAKE_ORCA)
		// `node` resolves to the Node running this test, as it would to a bot's Node.
		const env: NodeJS.ProcessEnv = { ...process.env, ORCA_AGENT_SESSION_ID: 'session-1', ORCA_CLI_COMMAND: fake, FAKE_ORCA_LOG: log }
		const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
		env[pathKey] = `${path.dirname(process.execPath)}${process.platform === 'win32' ? ';' : ':'}${env[pathKey] ?? ''}`
		const shells: [string, (line: string) => Promise<Run>][] = process.platform === 'win32'
			? [
					['cmd', (line) => run(line, [], env, true)],
					['powershell', (line) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], env)]
				]
			: [['sh', (line) => run(line, [], env, true)]]
		for (const [i, [shell, exec]] of shells.entries()) {
			const token = `${i}`.repeat(32)
			writeOffer(dir, offer({ token, createdAt: Date.now() }))
			const line = proposeCommand(script, 'analyst', token)
			assert.ok(line, script)
			const res = await exec(line)
			assert.equal(res.code, 0, `${shell}: ${res.stdout} ${res.stderr}`)
			assert.equal(readOfferResult(dir, 'analyst', token)?.offered, true, shell)
		}
		assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, shells.length)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

// ---- propose-bot.mjs as a module: races the command line cannot stage --------------------------

type ProposeModule = {
	claim: (file: string, now: () => number) => 'claimed' | 'taken' | 'failed'
	propose: (options: {
		scriptDir: string
		argv: string[]
		env?: NodeJS.ProcessEnv
		run?: (args: string[], env: NodeJS.ProcessEnv) => Promise<{ error: Error | null; stdout: string; stderr: string }>
		now?: () => number
	}) => Promise<{ exitCode: number; message: string }>
}

const proposeModule = async (): Promise<ProposeModule> => (await import(pathToFileURL(bundledProposeScriptPath()).href)) as unknown as ProposeModule

test('a command that cannot be recorded, or whose proposal is withdrawn while it is claimed, never reaches Orca', async () => {
	const { claim, propose } = await proposeModule()
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-deploy-claim-'))
	try {
		// A claim that cannot be written is a failure, not a pass (a retry could otherwise ask Orca twice).
		assert.equal(claim(path.join(root, 'missing-folder', 'claim-x'), Date.now), 'failed')
		const file = path.join(root, 'claim-ok')
		assert.equal(claim(file, Date.now), 'claimed')
		assert.equal(claim(file, Date.now), 'taken')

		const scriptDir = path.join(root, 'scripts')
		const dir = offersDir(scriptDir)
		writeOffer(dir, offer({ createdAt: Date.now() }))
		let asked = 0
		const run = async (): Promise<{ error: null; stdout: string; stderr: string }> => {
			asked += 1
			return { error: null, stdout: JSON.stringify({ ok: true, result: { offered: true, message: 'Shown.' } }), stderr: '' }
		}
		// The worker withdraws the proposal just as the command claims its run (the claim reads the clock).
		let withdrawn = false
		const now = (): number => {
			if (!withdrawn) {
				withdrawn = true
				removeOffer(dir, 'analyst')
			}
			return Date.now()
		}
		const res = await propose({ scriptDir, argv: ['analyst', TOKEN], env: { ORCA_AGENT_SESSION_ID: 'session-1' }, run, now })
		assert.deepEqual(res, { exitCode: 0, message: 'Nothing to do: the deploy of analyst was withdrawn or replaced just now.' })
		assert.equal(asked, 0)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('an older command file that cannot be removed never fails the new proposal', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-deploy-cleanup-'))
	try {
		const dir = offersDir(root)
		const files = offerPaths(dir, 'analyst')
		writeOffer(dir, offer())
		// Something in the way of the old answer (here a folder) cannot be removed by the cleanup.
		fs.mkdirSync(files.result(TOKEN))
		const next = 'f'.repeat(32)
		writeOffer(dir, offer({ token: next }))
		assert.equal(readOffer(dir, 'analyst')?.token, next)
		assert.ok(fs.lstatSync(files.result(TOKEN)).isDirectory())
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('cleaning up one role never touches another role whose ID begins with its key', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-deploy-keys-'))
	try {
		const dir = offersDir(root)
		// `a` has the key `a-<hash>`; a role named `<that key>-x` shares the start of every file name.
		const key = path.basename(offerPaths(dir, 'a').offer).replace(/^offer-/, '').replace(/\.json$/, '')
		const other = `${key}-x`
		writeOffer(dir, offer({ roleId: 'a' }))
		writeOffer(dir, offer({ roleId: other }))
		const otherClaim = offerPaths(dir, other).claim(TOKEN)
		const otherResult = offerPaths(dir, other).result(TOKEN)
		fs.writeFileSync(otherClaim, '1')
		fs.writeFileSync(otherResult, JSON.stringify({ version: 1, token: TOKEN, offered: true, message: 'Shown.', at: 1 }))
		fs.writeFileSync(offerPaths(dir, 'a').claim(TOKEN), '1')
		removeOffer(dir, 'a')
		assert.equal(readOffer(dir, 'a'), null)
		assert.equal(fs.existsSync(offerPaths(dir, 'a').claim(TOKEN)), false)
		assert.ok(fs.existsSync(otherClaim) && fs.existsSync(otherResult), 'the other role keeps its claim and answer')
		assert.equal(readOffer(dir, other)?.roleId, other)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('withdrawing reports a command a bot already claimed and has not answered', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-deploy-withdraw-'))
	try {
		const dir = offersDir(root)
		const files = offerPaths(dir, 'analyst')
		assert.deepEqual(withdrawOffer(dir, 'analyst'), { withdrawn: null, inFlight: false })
		writeOffer(dir, offer())
		assert.deepEqual(withdrawOffer(dir, 'analyst'), { withdrawn: offer(), inFlight: false })
		writeOffer(dir, offer())
		fs.writeFileSync(files.claim(TOKEN), '1')
		assert.equal(withdrawOffer(dir, 'analyst').inFlight, true)
		assert.equal(fs.existsSync(files.claim(TOKEN)), false)
		// Answered already: the card was shown (or refused); nothing is in flight.
		writeOffer(dir, offer())
		fs.writeFileSync(files.claim(TOKEN), '1')
		fs.writeFileSync(files.result(TOKEN), JSON.stringify({ version: 1, token: TOKEN, offered: true, message: 'Shown.', at: 1 }))
		assert.equal(withdrawOffer(dir, 'analyst').inFlight, false)
		assert.deepEqual(listOffers(dir), [])
		assert.deepEqual(fs.readdirSync(dir), [])
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})
