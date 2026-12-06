/**
 * Confined analysis: `agent.analyze()` on untrusted input whose only context
 * is the prompt. Agents that support it build a dedicated run spec (see the
 * `buildConfined*AnalysisRunSpec` builders); everything else refuses with
 * {@link ConfinedAnalysisUnsupportedError} before any container starts.
 */
import { AGENT_WORKSPACE_PATH } from './runtime/agentRunSpec.js';
import { builtInDockerRuntimeSelected, DEFAULT_AGENT_RUNTIME, selectedAgentRuntimeName } from './runtime/runtimeSelection.js';
import type { AgentRunSpec } from './runtime/types.js';
import type { AgentConfig, AnalyzeOptions } from './types.js';

export class ConfinedAnalysisUnsupportedError extends Error {
    readonly code = 'CONFINED_ANALYSIS_UNSUPPORTED';

    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'ConfinedAnalysisUnsupportedError';
    }
}

export function isConfinedAnalysis(options: AnalyzeOptions | undefined): options is AnalyzeOptions & Required<Pick<AnalyzeOptions, 'confinement'>> {
    return options?.confinement !== undefined;
}

/** First statement of `analyze` for agents without a confined profile. */
export function refuseConfinedAnalysis(agentType: string, options: AnalyzeOptions | undefined): void {
    if (!isConfinedAnalysis(options)) return;
    throw new ConfinedAnalysisUnsupportedError(`The ${agentType} agent cannot enforce confined analysis (no tool, MCP and credential isolation); choose a Claude, Codex or Antigravity agent on the docker runtime`);
}

/**
 * For agents with a confined profile: called before `analyze` builds anything,
 * a no-op unless `options.confinement` is set. Refuses a confined analysis
 * this agent cannot enforce on its selected runtime. Only the built-in Docker
 * runtime is supported: the Sprites and Fly Machines runtimes accept a
 * workspace-free run only as a scratch workspace (which drops the launch
 * wrapper) and have no verified confined credential path, and a replacement
 * `docker` runtime declares its own behavior.
 */
export function assertConfinedAnalysisRoute(config: Pick<AgentConfig, 'type' | 'alias' | 'runtime'>, options: AnalyzeOptions | undefined): void {
    if (!isConfinedAnalysis(options)) return;
    const agent = config.alias || config.type;
    if (options.readOnlyWorkspacePath !== undefined || options.allowReadOnlyCommands) {
        throw new ConfinedAnalysisUnsupportedError(`Confined analysis on agent ${agent} cannot mount a repository workspace or grant read-only commands`);
    }
    const runtime = selectedAgentRuntimeName(config);
    if (runtime !== DEFAULT_AGENT_RUNTIME || !builtInDockerRuntimeSelected()) {
        throw new ConfinedAnalysisUnsupportedError(`Confined analysis on agent ${agent} requires the built-in docker runtime; runtime "${runtime}" cannot enforce it`);
    }
}

/** No host path at all: the container starts in the image's empty `/home/node/workspace`. */
export function confinedAnalysisWorkspace(): AgentRunSpec['workspace'] {
    return { hostPath: '', containerPath: AGENT_WORKSPACE_PATH, readOnly: true, mode: 'none' };
}

const GITHUB_CREDENTIAL_ENV_PATTERN = /^(?:GH|GITHUB)_.*(?:TOKEN|KEY|SECRET|PASSWORD|PAT|PRIVATE_KEY)$/;

function droppedFromConfinedRun(name: string): boolean {
    const upper = name.toUpperCase();
    return GITHUB_CREDENTIAL_ENV_PATTERN.test(upper)
        || upper.startsWith('GIT_CONFIG')
        || upper === 'GIT_ASKPASS'
        // The confined profile sets every PROPR_ control it relies on.
        || upper.startsWith('PROPR_');
}

/**
 * The operator's agent variables a confined run keeps: provider auth and
 * proxy settings stay; GitHub credentials, git credential configuration and
 * ProPR launch controls are dropped.
 */
export function confinedAnalysisEnvironment(environment: Record<string, string> | undefined): Array<[string, string]> {
    return Object.entries(environment ?? {}).filter(([name]) => !droppedFromConfinedRun(name));
}
