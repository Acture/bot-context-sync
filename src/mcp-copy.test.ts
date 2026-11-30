import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { bundledMcpServerPath, stableMcpServerPath, syncMcpServerCopy } from './mcp-copy.ts'

test('MCP server copy is written only when its bytes differ', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mcp-copy-'))
	try {
		const orcaRoot = path.join(root, '.orca')
		const target = stableMcpServerPath(orcaRoot)
		assert.equal(path.relative(orcaRoot, target).replace(/\\/g, '/'), 'scripts/bot-context-sync/mcp-server.mjs')
		const source = bundledMcpServerPath()
		assert.equal(path.resolve(source), path.resolve('src', 'mcp-server.mjs'))

		// Missing folder and file: created.
		assert.deepEqual(syncMcpServerCopy(source, target), { status: 'written', target })
		assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'))
		const mtime = fs.statSync(target).mtimeMs

		// Same bytes: untouched.
		assert.deepEqual(syncMcpServerCopy(source, target), { status: 'unchanged', target })
		assert.equal(fs.statSync(target).mtimeMs, mtime)

		// Different bytes (an older copy): replaced, no temp file left behind.
		fs.writeFileSync(target, '// an older copy\n', 'utf8')
		assert.deepEqual(syncMcpServerCopy(source, target), { status: 'written', target })
		assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'))
		assert.deepEqual(fs.readdirSync(path.dirname(target)), ['mcp-server.mjs'])

		// Missing source: reported, target kept.
		const res = syncMcpServerCopy(path.join(root, 'nope.mjs'), target)
		assert.equal(res.status, 'error')
		assert.equal(fs.existsSync(target), true)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
})

test('MCP serverInfo reports the plugin version', async () => {
	const manifest = JSON.parse(fs.readFileSync('orca-plugin.json', 'utf8')) as { version: string }
	const reply = await new Promise<string>((resolve, reject) => {
		const child = execFile(process.execPath, [path.resolve('src', 'mcp-server.mjs')], { timeout: 15_000 }, (err, stdout) => {
			if (err && !stdout) {
				reject(err)
				return
			}
			resolve(stdout)
		}) as unknown as { stdin: { end(data: string): void } }
		child.stdin.end(
			`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`
		)
	})
	const line = reply.split(/\r?\n/).find((l) => l.includes('"id":1'))
	assert.ok(line, reply)
	const msg = JSON.parse(line ?? '{}') as { result: { serverInfo: { name: string; version: string } } }
	assert.deepEqual(msg.result.serverInfo, { name: 'bot-context-sync', version: manifest.version })
})
