import { AcpSdkBackend } from '@/agent/backends/acp'
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand'

export function buildAgyAcpEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue
        if (key.startsWith('SSH_')) continue
        env[key] = value
    }
    env.GEMINI_FORCE_FILE_STORAGE = 'true'
    env.AGY_ACP_DISABLE_WORKSPACE_TRUST = '1'
    env.NO_COLOR = '1'
    env.FORCE_COLOR = '0'
    env.CI = '1'
    return env
}

export function buildAgyAcpArgs(workspacePath: string): string[] {
    return ['acp', '--stdio', '--add-dir', workspacePath]
}

export function createAgyAcpBackend(opts: {
    cwd: string
    command?: string
    env?: NodeJS.ProcessEnv
}): AcpSdkBackend {
    return new AcpSdkBackend({
        command: opts.command ?? getAgentLaunchCommand('agy'),
        args: buildAgyAcpArgs(opts.cwd),
        env: buildAgyAcpEnv(opts.env),
        textChunkMode: 'delta',
        flavor: 'agy',
    })
}
