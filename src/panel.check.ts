import { defineCheck } from 'orca/testing'
import type { SyncSnapshot } from './protocol.ts'

const DEPLOY_COMMAND = 'node "C:/Users/you/.orca/scripts/bot-context-sync/propose-bot.mjs" analyst 0123456789abcdef0123456789abcdef'

const baseSnapshot: SyncSnapshot = {
	hostTag: 'host-a',
	repoDir: '/Users/you/.orca/shared-sync',
	pullOnly: false,
	intervalSeconds: 300,
	outcome: 'synced',
	lastSyncAt: 1795860000000,
	commitSha: '400548f',
	message: 'Up to date (400548f)',
	conflicts: [],
	mounts: [
		{
			folder: 'bot',
			botName: 'Alpha - assistant',
			role: 'alpha',
			sharedLinked: true,
			hostMdLinked: true,
			healthy: true
		},
		{
			folder: 'bot-7',
			botName: 'Delta builder',
			role: 'delta',
			sharedLinked: true,
			hostMdLinked: true,
			healthy: true
		}
	],
	mountErrors: [],
	running: false,
	thisDevice: { hostTag: 'host-a', label: 'Laptop', source: '.host' },
	roles: [
		{
			role: 'alpha',
			label: 'Alpha (assistant)',
			rows: [
				{ device: 'host-a', botName: 'Alpha assistant@host-a', thisDevice: true, words: ['本机', '共享已挂载', '.host 正常'], tone: 'ok', folder: 'bot' },
				{ device: 'host-b', botName: 'Alpha assistant@HOST-B', thisDevice: false, words: ['共享已挂载', '.host 正常'], tone: 'ok', folder: 'bot-11', reportedAt: 1795850000000 },
				{ device: 'host-c', botName: 'Alpha assistant@host-c', thisDevice: false, words: ['尚未上报'], tone: 'pending', folder: 'remote' }
			]
		},
		{
			role: 'beta',
			label: 'Beta (research)',
			rows: [
				{ device: 'host-a', botName: 'Beta research@host-a', thisDevice: true, words: ['本机', '共享已挂载', 'HOST.md 待迁移'], tone: 'warning', folder: 'bot-4' },
				{ device: 'host-c', botName: 'Beta research@host-c', thisDevice: false, words: ['共享已挂载', '.host 正常'], tone: 'ok', folder: 'bot-2', reportedAt: 1795850000000 }
			]
		},
		{
			role: 'delta',
			label: 'Delta (builder)',
			rows: [
				{ device: 'host-a', botName: 'Delta builder', thisDevice: true, words: ['本机', '共享缺失', '.host 正常'], tone: 'warning', folder: 'bot-7' }
			]
		}
	]
}

export default defineCheck({
	partition: {
		requests: {
			'sync.status': () => ({ ...baseSnapshot, failover: {
				schemaVersion: 1, configurationId: 'a'.repeat(64), lifecycle: 'running', desiredRole: 'partition-standby', activeLeader: null, hostTag: 'desktop', priorityOrder: ['laptop', 'desktop'], role: 'partition-standby', enabled: true,
				checkedAt: 1795860000000, staleAfterMs: 90_000, consecutiveFailures: 3,
				peers: [{ hostTag: 'laptop', direct: 'unreachable', heartbeat: 'fresh' }], onlineCandidates: ['laptop', 'desktop'],
				automationStatus: 'error', errors: ['Controlled automation update failed; check local CLI (bounded retry)']
			} })
		}
	},
	provisioning: {
		requests: {
			'sync.status': () => ({
				...baseSnapshot,
				repoDir: '/tmp/orca-plugin-check-fixture',
				addRoleHosts: [{ tag: 'mac', pullOnly: false }, { tag: 'office', pullOnly: true }],
				roles: [{
					role: 'analyst', label: 'Analyst', targets: ['mac'],
					deploy: { name: 'Analyst@mac', state: 'available' },
					rows: [{ device: 'mac', botName: '', words: ['本机', '待在本机创建'], tone: 'pending', thisDevice: true }]
				}]
			})
		}
	},
	deploy: {
		requests: {
			'sync.status': () => ({
				...baseSnapshot,
				hostTag: 'mac',
				repoDir: 'C:\\Users\\you\\.orca\\shared-sync',
				thisDevice: { hostTag: 'mac', label: 'Laptop', source: '.host' },
				roles: [
					{
						role: 'analyst', label: 'Analyst', targets: ['mac', 'backup'],
						deploy: { name: 'Analyst@mac', state: 'pending', since: 1795860000000, via: 'secretary', command: DEPLOY_COMMAND, message: 'Handed to Mac secretary; it shows you the card in its chat.' },
						rows: [
							{ device: 'mac', botName: '', words: ['本机', '待主人确认'], tone: 'pending', thisDevice: true },
							{ device: 'backup', botName: 'Analyst@backup', words: ['共享已挂载', '.host 正常'], tone: 'ok', thisDevice: false, reportedAt: 1795850000000 }
						]
					},
					{
						role: 'scout', label: 'Scout', targets: ['mac'],
						deploy: { name: 'Scout@mac', state: 'pending', since: 1795860000000, via: 'manual', command: DEPLOY_COMMAND.replace('analyst', 'scout'), message: "Run the command below from a bot's chat on this device (for example your secretary's) to show the card." },
						rows: [{ device: 'mac', botName: '', words: ['本机', '待主人确认'], tone: 'pending', thisDevice: true }]
					},
					{
						role: 'writer', label: 'Writer', targets: ['mac'],
						deploy: { name: 'Writer@mac', state: 'offered', since: 1795860000000, via: 'secretary', command: DEPLOY_COMMAND.replace('analyst', 'writer'), message: "The card is waiting in Mac secretary's chat. Press Create bot there (keep the name, or keep the role's keyword in it); the bot is linked here as soon as it exists." },
						rows: [{ device: 'mac', botName: '', words: ['本机', '待主人确认'], tone: 'pending', thisDevice: true }]
					},
					{
						role: 'editor', label: 'Editor', targets: ['mac'],
						deploy: { name: 'Editor@mac', state: 'refused', since: 1795860000000, via: 'secretary', message: 'Your owner already has a bot named Editor@mac; no card was shown. Pick another name.' },
						rows: [{ device: 'mac', botName: '', words: ['本机', '待主人确认'], tone: 'pending', thisDevice: true }]
					},
					{
						role: 'legacy', label: 'Legacy',
						deploy: { name: 'Legacy@mac', state: 'available' },
						rows: [{ device: 'mac', botName: '', words: ['本机', '未配置'], tone: 'pending', thisDevice: true }]
					},
					{
						role: 'feeds', label: 'Feeds',
						deploy: { name: 'Feeds@mac', state: 'unavailable', message: 'The shared role folder is not on this device yet; it arrives with a pull once a writable device has it.' },
						rows: [{ device: 'mac', botName: '', words: ['本机', '未配置'], tone: 'pending', thisDevice: true }]
					}
				]
			})
		}
	},
	healthy: {
		requests: {
			'sync.status': () => baseSnapshot
		}
	},
	conflict: {
		requests: {
			'sync.status': () => ({
				...baseSnapshot,
				outcome: 'conflict_recovered',
				conflicts: ['bots/alpha/rules.conflict-host-a-20261128.md'],
				message: 'Conflict saved as .conflict-host-a-*.md'
			})
		}
	},
	warnings: {
		requests: {
			'sync.status': () => ({
				...baseSnapshot,
				outcome: 'blocked',
				message: 'BLOCKED: possible GitHub token in bots/alpha/log/2026-11-30-host-a.md line 3; not committed. Pulled 1 commit(s) (400548f)',
				syncWarnings: [
					'Not committed: bots/alpha/log/2026-11-30-host-a.md line 3 looks like a GitHub token. Remove it from the file; the next sync commits the file.',
					'Skipped 1 path(s) Windows cannot check out; they stay in the shared repository but not on this computer. Rename them on a macOS or Linux computer: bots/Writer: drafts/log/2026-11-30-mac.md'
				]
			})
		}
	},
	pullOnly: {
		requests: {
			'sync.status': () => ({
				...baseSnapshot,
				hostTag: 'host-d',
				pullOnly: true,
				outcome: 'pulled',
				message: 'Pulled 2 commit(s) (400548f)',
				mounts: [],
				thisDevice: { hostTag: 'host-d', label: 'Office', source: '.host' },
				roles: []
			})
		}
	}
})
