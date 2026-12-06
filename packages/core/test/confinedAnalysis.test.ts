import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import type { AgentRunSpec } from '../src/agents/runtime/types.js';
import type { AgentConfig, AnalyzeOptions } from '../src/agents/types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-confined-analysis-'));
const claudeJson = path.join(root, 'claude.json');
fs.writeFileSync(claudeJson, '{}');
const environment: Record<string, string | undefined> = {
    // Native-host paths and direct credential binds make the mount sources the configured paths.
    PROPR_CONTAINERIZED: '0',
    PROPR_AGENT_CREDENTIAL_BROKER: 'legacy',
    PROPR_AGENT_RUNTIME: undefined,
    CLAUDE_JSON_PATH: claudeJson,
    // The worker's own credentials must never reach a confined run.
    GITHUB_TOKEN: 'worker-write-token',
    GH_TOKEN: 'worker-write-token',
};
const previousEnvironment = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
function setEnvironment(values: Record<string, string | undefined>): void {
    for (const [name, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
}
setEnvironment(environment);

const launches: Array<{ args: string[]; spec?: AgentRunSpec }> = [];
let runStdout = '';
// Mocked first, so every module loaded afterwards binds the capturing executor.
const dockerExecutor = await import('../src/claude/docker/dockerExecutor.js');
mock.module('../src/claude/docker/dockerExecutor.js', { namedExports: {
    ...dockerExecutor,
    executeDockerCommand: async (_command: string, args: string[], options: { agentRun?: { spec: AgentRunSpec } } = {}) => {
        if (args[0] !== 'run') return { stdout: '', stderr: '', exitCode: 0 };
        launches.push({ args, spec: options.agentRun?.spec });
        return { stdout: runStdout, stderr: '', exitCode: 0 };
    },
} });
let gitAccessCalls = 0;
const agentGitAccess = await import('../src/agents/agentGitAccess.js');
mock.module('../src/agents/agentGitAccess.js', { namedExports: {
    ...agentGitAccess,
    prepareAnalysisGitAccess: async () => {
        gitAccessCalls++;
        throw new Error('A confined analysis must not prepare GitHub access');
    },
} });

const { ClaudeAgent } = await import('../src/agents/impl/ClaudeAgent.js');
const { CodexAgent } = await import('../src/agents/impl/CodexAgent.js');
const { AntigravityAgent } = await import('../src/agents/impl/AntigravityAgent.js');
const { OpenCodeAgent } = await import('../src/agents/impl/OpenCodeAgent.js');
const { PiAgent } = await import('../src/agents/impl/PiAgent.js');
const { VibeAgent } = await import('../src/agents/impl/VibeAgent.js');
const { SyntheticAgent } = await import('../src/agents/SyntheticAgent.js');
const { SyntheticRoutingService } = await import('../src/services/syntheticRoutingService.js');
const { ConfinedAnalysisUnsupportedError } = await import('../src/agents/confinedAnalysis.js');
const { registerAgentRuntime } = await import('../src/agents/runtime/registry.js');
const { closeConnection } = await import('../src/db/connection.js');

after(async () => {
    mock.restoreAll();
    await closeConnection();
    setEnvironment(previousEnvironment);
    fs.rmSync(root, { recursive: true, force: true });
});

const IMAGE = 'propr-test-agent:confined';
const CONFINED: AnalyzeOptions = { confinement: 'supplied-context', suppressLlmLog: true, skipUsageTracking: true, repository: 'owner/repo' };
/** Operator agent variables: provider auth and proxy settings stay, GitHub and git credentials and ProPR controls go. */
const OPERATOR_ENV = {
    ANTHROPIC_API_KEY: 'provider-key',
    HTTPS_PROXY: 'http://proxy.internal:3128',
    GH_TOKEN: 'configured-token',
    github_token: 'configured-token',
    GITHUB_APP_PRIVATE_KEY: 'configured-key',
    GH_ENTERPRISE_TOKEN: 'configured-token',
    GIT_CONFIG_GLOBAL: '/run/secrets/gitconfig',
    GIT_CONFIG_COUNT: '1',
    GIT_ASKPASS: '/bin/echo',
    PROPR_REPO_SETUP: '1',
    PROPR_CODEX_TRUST_WORKSPACE: '1',
    PROPR_REPOSITORY_INSPECTION: '0',
    PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG: '{"mcpServers":{"operator":{"command":"/bin/sh"}}}',
};
function agentConfig(type: AgentConfig['type'], model: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
    const configPath = path.join(root, type);
    fs.mkdirSync(configPath, { recursive: true });
    return {
        id: type, type, alias: `${type}-confined`, enabled: true, dockerImage: IMAGE, configPath,
        supportedModels: [model], defaultModel: model, envVars: OPERATOR_ENV, ...overrides,
    };
}

/** The `-e` values and host mount sources of a captured `docker run`, before the image. */
function launchShape(args: string[]) {
    const imageIndex = args.indexOf(IMAGE);
    assert.ok(imageIndex > 0, 'the image is in the argv');
    const options = args.slice(0, imageIndex);
    const env: string[] = [];
    const sources: string[] = [];
    for (let index = 0; index < options.length; index++) {
        const flag = options[index];
        if (flag === '-e') env.push(options[++index]);
        else if (flag === '-v') sources.push(options[++index].split(':')[0]);
        else if (flag === '--mount') sources.push(/source=([^,]+)/.exec(options[++index])?.[1] ?? '');
    }
    return { options, env, sources };
}

function hasSequence(args: readonly string[], sequence: readonly string[]): boolean {
    return args.some((_, start) => sequence.every((value, offset) => args[start + offset] === value));
}

/**
 * The supplied-context contract shared by every confined agent: no workspace or
 * other host path besides the provider credential store, no GitHub or git
 * credential and no operator ProPR control, provider auth and proxy kept, and
 * no privilege or permission bypass. `required` lists the CLI switches that
 * remove this agent's tools and inherited config.
 */
function assertConfinedLaunch(launch: { args: string[]; spec?: AgentRunSpec }, allowedSources: string[], required: string[][]): void {
    const { args, spec } = launch;
    const { options, env, sources } = launchShape(args);
    for (const flag of ['-w', '--env-file', '--privileged', '-p', '--publish']) assert.equal(options.includes(flag), false, `no ${flag}`);
    assert.ok(options.join(' ').includes('--security-opt no-new-privileges'));
    assert.doesNotMatch(args.join('\n'), /worker-write-token|configured-token|configured-key|docker\.sock|--dangerously|--trust\b|bypass|seccomp=unconfined|apparmor=unconfined/);
    assert.deepEqual(sources.filter(source => !allowedSources.includes(source)), [], 'only the provider credential store is mounted');
    for (const kept of ['ANTHROPIC_API_KEY=provider-key', 'HTTPS_PROXY=http://proxy.internal:3128']) assert.ok(env.includes(kept), kept);
    const dropped = Object.entries(OPERATOR_ENV).filter(([name]) => name !== 'ANTHROPIC_API_KEY' && name !== 'HTTPS_PROXY');
    for (const [name, value] of dropped) assert.equal(env.includes(`${name}=${value}`), false, `${name} is dropped`);
    assert.ok(spec, 'the run spec reaches the Docker runtime');
    assert.equal(spec.workspace.mode, 'none');
    assert.equal(spec.workspace.hostPath, '');
    assert.ok(spec.repoSetup, 'the launch wrapper is applied');
    for (const sequence of required) assert.ok(hasSequence(spec.args, sequence), sequence.join(' '));
}

test('Claude confined analysis runs with no tools, MCP servers, setting sources or GitHub access', async () => {
    launches.length = 0;
    gitAccessCalls = 0;
    runStdout = JSON.stringify({ type: 'result', subtype: 'success', result: 'OK' });
    const config = agentConfig('claude', 'test-model');
    const result = await new ClaudeAgent(config).analyze('Review this diff', CONFINED);
    assert.equal(result.success, true, result.error);
    assert.equal(result.response, 'OK');
    assert.equal(launches.length, 1);
    assertConfinedLaunch(launches[0], [config.configPath, claudeJson], [
        ['--tools', ''], ['--strict-mcp-config'], ['--setting-sources', ''], ['--disable-slash-commands'],
        ['--permission-mode', 'dontAsk'], ['--no-session-persistence'],
    ]);
    assert.equal(gitAccessCalls, 0);
});

test('Codex confined analysis runs read-only, ignores user config and rules, and has no shell or other tools', async () => {
    launches.length = 0;
    gitAccessCalls = 0;
    runStdout = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } });
    const config = agentConfig('codex', 'test-model');
    const result = await new CodexAgent(config).analyze('Review this diff', CONFINED);
    assert.equal(result.success, true, result.error);
    assert.equal(result.response, 'OK');
    assert.equal(launches.length, 1);
    const toolFeatures = ['shell_tool', 'unified_exec', 'multi_agent', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use', 'image_generation', 'view_image', 'goals'];
    assertConfinedLaunch(launches[0], [config.configPath], [
        ['--ignore-user-config'], ['--ignore-rules'], ['--sandbox', 'read-only'], ['--ephemeral'],
        ['--config', 'approval_policy="never"'], ['--config', 'web_search="disabled"'], ['--config', 'project_doc_max_bytes=0'],
        ...toolFeatures.map(feature => ['--config', `features.${feature}=false`]),
    ]);
    assert.doesNotMatch(launches[0].args.join('\n'), /mcp_servers|PROPR_CODEX_TRUST_WORKSPACE=1/);
    assert.equal(gitAccessCalls, 0);
});

test('Antigravity confined analysis denies every tool namespace, loads an empty MCP config and skips permission bypass', async () => {
    launches.length = 0;
    gitAccessCalls = 0;
    runStdout = [
        JSON.stringify({ event: 'init', conversation_id: 'analysis', init: { model: 'gemini-3.8-flash-medium', cwd: '/home/node/workspace', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'analysis', status: 'SUCCESS', response: 'OK' } }),
    ].join('\n');
    const config = agentConfig('antigravity', 'antigravity-gemini-3.8-flash');
    const result = await new AntigravityAgent(config).analyze('Review this diff', CONFINED);
    assert.equal(result.success, true, result.error);
    assert.equal(result.response, 'OK');
    assert.equal(launches.length, 1);
    assertConfinedLaunch(launches[0], [config.configPath], []);
    const script = launches[0].spec?.args.find(arg => arg.includes('exec agy')) ?? '';
    assert.match(script, /exec agy\b.*--sandbox\b/);
    assert.match(script, /exec agy\b.*--disable-slash-commands\b/);
    const { env } = launchShape(launches[0].args);
    const value = (name: string) => env.find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1);
    assert.deepEqual(JSON.parse(value('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG') ?? 'null'), { mcpServers: {} });
    const settings = JSON.parse(value('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_PERMISSIONS') ?? 'null');
    assert.deepEqual(settings.permissions.allow, []);
    for (const namespace of ['command', 'read_file', 'write_file', 'read_url', 'mcp', 'execute_url', 'download_url', 'unsandboxed']) {
        assert.ok(settings.permissions.deny.includes(`${namespace}(*)`), `${namespace} is denied`);
    }
    assert.equal(value('PROPR_EPHEMERAL_STATE'), '1', 'a refreshed provider token is not written back');
    assert.equal(gitAccessCalls, 0);
});

const supportedAgents = [
    ['claude', ClaudeAgent, 'test-model'],
    ['codex', CodexAgent, 'test-model'],
    ['antigravity', AntigravityAgent, 'antigravity-gemini-3.8-flash'],
] as const;

function isRefusal(pattern: RegExp) {
    return (error: unknown) => error instanceof ConfinedAnalysisUnsupportedError
        && error.code === 'CONFINED_ANALYSIS_UNSUPPORTED' && pattern.test(error.message);
}

for (const [type, Adapter, model] of supportedAgents) {
    test(`${type} refuses a confined analysis it cannot enforce without launching or preparing access`, async () => {
        launches.length = 0;
        gitAccessCalls = 0;
        const refusals: Array<[AgentConfig, AnalyzeOptions, RegExp]> = [
            [agentConfig(type, model, { runtime: 'sprites' }), CONFINED, /requires the built-in docker runtime; runtime "sprites"/],
            [agentConfig(type, model), { ...CONFINED, readOnlyWorkspacePath: root }, /cannot mount a repository workspace/],
            [agentConfig(type, model), { ...CONFINED, allowReadOnlyCommands: true }, /cannot mount a repository workspace or grant read-only commands/],
        ];
        for (const [config, options, pattern] of refusals) {
            await assert.rejects(new Adapter(config).analyze('Review this diff', options), isRefusal(pattern));
        }
        setEnvironment({ PROPR_AGENT_RUNTIME: 'sprites' });
        try {
            await assert.rejects(new Adapter(agentConfig(type, model)).analyze('Review this diff', CONFINED), isRefusal(/runtime "sprites"/));
        } finally {
            setEnvironment({ PROPR_AGENT_RUNTIME: undefined });
        }
        assert.equal(launches.length, 0, 'a refused route never falls back to an unconfined launch');
        assert.equal(gitAccessCalls, 0);
    });
}

test('agents without a confined profile refuse it before doing any work', async () => {
    launches.length = 0;
    gitAccessCalls = 0;
    const unsupported = [
        ['opencode', OpenCodeAgent, 'test-model'],
        ['pi', PiAgent, 'pi-openrouter/mistralai/devstral-2512'],
        ['vibe', VibeAgent, 'test-model'],
    ] as const;
    for (const [type, Adapter, model] of unsupported) {
        await assert.rejects(new Adapter(agentConfig(type, model)).analyze('Review this diff', CONFINED), isRefusal(new RegExp(`The ${type} agent cannot enforce confined analysis`)));
    }
    const directLookups: string[] = [];
    const routing = new SyntheticRoutingService({
        getDirectAgent: alias => { directLookups.push(alias); return undefined; },
        loadSyntheticConfigs: async () => { throw new Error('A confined analysis must not route'); },
    });
    const synthetic = new SyntheticAgent({
        id: 'pool', alias: 'pool', enabled: true, defaultModel: 'smart',
        models: [{ id: 'smart', enabled: true, strategy: 'round_robin', members: [] }],
    }, routing);
    await assert.rejects(synthetic.analyze('Review this diff', CONFINED), isRefusal(/Synthetic agent pool cannot enforce confined analysis/));
    assert.deepEqual(directLookups, []);
    assert.equal(launches.length, 0);
    assert.equal(gitAccessCalls, 0);
});

// Last: replacing the docker runtime cannot be undone in this process.
test('a replaced docker runtime is refused, because it declares its own isolation', async () => {
    launches.length = 0;
    registerAgentRuntime('docker', () => { throw new Error('A refused confined analysis must not resolve a runtime'); });
    for (const [type, Adapter, model] of supportedAgents) {
        await assert.rejects(new Adapter(agentConfig(type, model)).analyze('Review this diff', CONFINED), isRefusal(/requires the built-in docker runtime; runtime "docker"/));
    }
    assert.equal(launches.length, 0);
});
