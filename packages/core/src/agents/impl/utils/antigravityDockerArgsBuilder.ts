import { agentOwnsGit, buildAgentGitCredentialArgs, buildAgentGitMountArgs } from '../../agentGitAccess.js';
import { AgentRunSpecBuilder, agentRunMcpGrant, agentRunNetwork } from '../../runtime/agentRunSpec.js';
import { renderDockerRunArgs } from '../../runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../../runtime/types.js';
import { createContainerExecutionId } from './containerExecutionId.js';
import { agentContainerNetwork } from '../../agentContainerNetwork.js';
import { antigravityToolPolicyArgs, antigravityToolPolicyEnvironment } from '../../mcpLaunch/antigravityMcpLaunch.js';
import type { AgentConfig, AgentToolPolicy } from '../../types.js';
import { buildAntigravityContainerName } from './antigravityContainerName.js';
import {
    buildAntigravityRepositoryScoutMcpConfig,
    buildAntigravityRepositoryScoutPermissions,
    REPOSITORY_SCOUT_CONTAINER_ROOT,
} from './repositoryScoutMcpServer.js';
import { buildAntigravityTranscriptArgs } from './antigravityTranscriptPaths.js';
import { confinedAnalysisEnvironment, confinedAnalysisWorkspace } from '../../confinedAnalysis.js';
import { applyAgentRunLaunchWrapper } from '../../../claude/docker/repoSetupWrapper.js';

const ANTIGRAVITY_CONTAINER_SOURCE_CONFIG_PATH = '/home/node/.gemini-source';
const GITHUB_CREDENTIAL_ENV_PATTERN = /^(?:GH|GITHUB)_.*(?:TOKEN|KEY|SECRET|PASSWORD|PAT|PRIVATE_KEY)$/;

export interface AntigravityDockerArgsParams {
    worktreePath: string;
    githubToken: string;
    gitMountArgs?: string[];
    modelName?: string;
    issueNumber: number;
    environment?: Record<string, string>;
    configEnvironment?: Record<string, string>;
    taskId?: string;
    executionType?: string;
    /** Worker-side path of a disposable run's transcript; its directory is mounted read-write. */
    transcriptPath?: string;
    readOnlyWorkspace?: boolean;
    repositoryInspection?: boolean;
    executionMode?: 'task' | 'goal';
    configPath: string;
    dockerImage: string;
    agentAlias?: string;
    shellCommand: string;
    /** Task runs only: run MCP servers, the exclusive switch and native skills. */
    toolPolicy?: AgentToolPolicy;
}

function addAgentEnvironment(
    builder: AgentRunSpecBuilder,
    omitGithubCredentials: boolean,
    ...sources: Array<Record<string, string> | undefined>
): void {
    for (const source of sources) {
        if (!source) continue;
        for (const [key, value] of Object.entries(source)) {
            if (omitGithubCredentials && GITHUB_CREDENTIAL_ENV_PATTERN.test(key.toUpperCase())) continue;
            builder.env(key, value);
        }
    }
}

function assertAntigravityLaunchMode(repositoryInspection: boolean, readOnlyWorkspace: boolean, executionMode: 'task' | 'goal', toolPolicy: AgentToolPolicy | undefined): void {
    if (repositoryInspection && !readOnlyWorkspace) {
        throw new Error('Repository inspection requires a read-only workspace');
    }
    // The entrypoint writes the MCP config into the disposable runtime home only.
    if (toolPolicy && (executionMode !== 'task' || repositoryInspection)) throw new Error('Antigravity MCP launch requires a disposable task runtime');
}

function addRepositoryInspectionEnvironment(builder: AgentRunSpecBuilder): void {
    builder
        .env('PROPR_REPOSITORY_INSPECTION', '1')
        .env('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG', buildAntigravityRepositoryScoutMcpConfig())
        .env('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_PERMISSIONS', buildAntigravityRepositoryScoutPermissions());
}

/** The MCP config, exclusive switch and skills; tokens and stdio secrets by name only (the runtime copies the values). */
function addToolPolicyEnvironment(builder: AgentRunSpecBuilder, toolPolicy: AgentToolPolicy): void {
    builder.dockerOptions(antigravityToolPolicyEnvironment(toolPolicy), 'scratch');
    for (const name of Object.keys(antigravityToolPolicyArgs(toolPolicy).env)) builder.env(name);
}

/**
 * The Antigravity run before provider switches and the setup wrapper are
 * added: the agent appends CLI flags to `args`, then wraps the entrypoint.
 */
export function buildAntigravityRunSpec(params: AntigravityDockerArgsParams): AgentRunSpec {
    const {
        worktreePath, githubToken, modelName, issueNumber, environment, configEnvironment,
        taskId, executionType, transcriptPath, readOnlyWorkspace = false,
        repositoryInspection = false, executionMode = 'task', configPath, dockerImage,
        agentAlias, shellCommand, toolPolicy,
    } = params;
    assertAntigravityLaunchMode(repositoryInspection, readOnlyWorkspace, executionMode, toolPolicy);
    const configMountTarget = executionMode === 'goal'
        ? '/home/node/.gemini'
        : ANTIGRAVITY_CONTAINER_SOURCE_CONFIG_PATH;
    const workerOwnedGit = !agentOwnsGit(params);
    const taskType = executionMode === 'goal'
        ? 'goal'
        : executionType || (issueNumber === 0 ? 'analysis' : `issue-${issueNumber}`);
    const containerName = buildAntigravityContainerName(
        agentAlias || 'antigravity',
        taskType,
        createContainerExecutionId(taskId),
        modelName,
    );

    const builder = new AgentRunSpecBuilder({
        agentType: 'antigravity', image: dockerImage, ...(agentAlias ? { alias: agentAlias } : {}), name: containerName,
        stdin: true, user: '0:0', network: agentRunNetwork(agentContainerNetwork(toolPolicy)), security: { capAdd: ['CHOWN'] },
        mcpGrant: agentRunMcpGrant(toolPolicy),
        workspace: {
            hostPath: worktreePath,
            containerPath: repositoryInspection ? REPOSITORY_SCOUT_CONTAINER_ROOT : '/home/node/workspace',
            readOnly: readOnlyWorkspace,
        },
    }).workspaceMount();
    if (!repositoryInspection) {
        builder.dockerOptions(params.gitMountArgs ?? buildAgentGitMountArgs(worktreePath, !workerOwnedGit, readOnlyWorkspace), 'git');
    }
    builder.credentialBind(configPath, configMountTarget, false, { provider: 'antigravity', store: 'config', perRun: executionMode === 'task' });
    if (!repositoryInspection) builder.env('GH_TOKEN', githubToken).env('GITHUB_TOKEN', githubToken);
    builder.env('ANTIGRAVITY_CLI', '1').env('ANTIGRAVITY_CLI_TRUST_WORKSPACE', 'true');
    if (readOnlyWorkspace) builder.env('PROPR_REPO_SETUP', '0');
    if (executionMode === 'task') builder.env('PROPR_EPHEMERAL_STATE', '1');
    builder.env('PROPR_ANTIGRAVITY_SOURCE_CONFIG', configMountTarget);
    if (repositoryInspection) addRepositoryInspectionEnvironment(builder);
    builder.dockerOptions(buildAntigravityTranscriptArgs(transcriptPath), 'logs');
    addAgentEnvironment(builder, true, configEnvironment, environment);
    // After operator variables, so their envVars cannot change them.
    if (toolPolicy) addToolPolicyEnvironment(builder, toolPolicy);
    builder.dockerOptions(buildAgentGitCredentialArgs(), 'credential');
    return builder.command('/bin/bash', '-lc', shellCommand, 'propr-antigravity').build();
}

/**
 * Settings for a confined analysis. agy has no switch that removes its
 * tools, so every action namespace its permission parser accepts (agy 1.5.15:
 * command, read_file, write_file, read_url, mcp, execute_url, download_url,
 * unsandboxed) is denied, which wins over allow, and nothing is allowed.
 * Strict mode asks before every non-read tool, which print mode cannot grant.
 */
const CONFINED_ANTIGRAVITY_SETTINGS = JSON.stringify({
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    permissions: {
        allow: [],
        deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)', 'unsandboxed(*)'],
        ask: [],
    },
});

export interface ConfinedAntigravityAnalysisParams {
    taskId?: string;
    executionType?: string;
    modelName: string;
    /** The CLI model id (`toAntigravityCliModelId`). */
    cliModel: string;
    printTimeoutMs: number;
}

/**
 * A confined Antigravity analysis (`AnalyzeOptions.confinement`): no workspace, git,
 * transcript or GitHub credential mounts and no GitHub variables. The
 * entrypoint's inspection mode copies the provider token into a disposable
 * home, replaces the operator's settings and MCP config with the confined
 * ones, and does not write a refreshed token back. agy runs without
 * `--dangerously-skip-permissions`, in its terminal sandbox, and without
 * slash commands.
 */
export function buildConfinedAntigravityAnalysisRunSpec(config: AgentConfig, configPath: string, params: ConfinedAntigravityAnalysisParams): AgentRunSpec {
    const { taskId, executionType, modelName } = params;
    const builder = new AgentRunSpecBuilder({
        agentType: 'antigravity', image: config.dockerImage, ...(config.alias ? { alias: config.alias } : {}),
        name: buildAntigravityContainerName(config.alias || 'antigravity', executionType || 'analysis', createContainerExecutionId(taskId), modelName),
        stdin: true, user: '0:0', network: agentRunNetwork(agentContainerNetwork()), security: { capAdd: ['CHOWN'] },
        workspace: confinedAnalysisWorkspace(),
    }).credentialBind(configPath, ANTIGRAVITY_CONTAINER_SOURCE_CONFIG_PATH, false, { provider: 'antigravity', store: 'config', perRun: true });
    for (const [name, value] of confinedAnalysisEnvironment(config.envVars)) builder.env(name, value);
    builder
        .env('ANTIGRAVITY_CLI', '1').env('ANTIGRAVITY_CLI_TRUST_WORKSPACE', 'true')
        .env('PROPR_REPO_SETUP', '0').env('PROPR_EPHEMERAL_STATE', '1')
        .env('PROPR_ANTIGRAVITY_SOURCE_CONFIG', ANTIGRAVITY_CONTAINER_SOURCE_CONFIG_PATH)
        .env('PROPR_REPOSITORY_INSPECTION', '1')
        .env('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG', JSON.stringify({ mcpServers: {} }))
        .env('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_PERMISSIONS', CONFINED_ANTIGRAVITY_SETTINGS);
    // The prompt arrives on non-TTY stdin (print mode); "$@" carries only flags.
    builder.command(
        '/bin/bash', '-lc', 'set -e\nexec agy --sandbox --disable-slash-commands "$@"', 'propr-antigravity',
        '--print-timeout', `${Math.max(1, Math.ceil(params.printTimeoutMs / 1000))}s`, '--model', params.cliModel,
    );
    return applyAgentRunLaunchWrapper(builder.build(), 'antigravity');
}

export function buildAntigravityDockerArgs(params: AntigravityDockerArgsParams): string[] {
    return renderDockerRunArgs(buildAntigravityRunSpec(params));
}
