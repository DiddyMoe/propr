import { type AgentConfig, loadAgents } from '@propr/core';
import { describeChoices, enabledModelChoices, matchEnabledModel, type ModelChoice, sameChoice } from '../mcp/modelChoices.js';
import { ContributorReviewError } from './types.js';

/**
 * Agent types whose runtime ProPR can confine to supplied pull-request context
 * (no ambient GitHub credentials, repository mounts, inherited MCP servers, or
 * write tools). Other types, and synthetic agents, are refused instead of
 * running unconfined.
 */
const CONFINABLE_AGENT_TYPES: readonly AgentConfig['type'][] = ['claude', 'codex', 'antigravity'];

export interface ReviewerRoute {
  agentAlias: string;
  model: string;
  agentType: AgentConfig['type'];
}

export interface ReviewerResolver {
  /** Resolves a requested model through the enabled-model inventory, without fallback. */
  resolve(requested: string): Promise<ReviewerRoute>;
  /** Confirms a frozen route is still enabled and confinable before the model runs. */
  verify(agentAlias: string, model: string): Promise<ReviewerRoute>;
}

async function inventory(): Promise<{ choices: ModelChoice[]; confinable: Map<string, AgentConfig> }> {
  const [choices, agents] = await Promise.all([enabledModelChoices(), loadAgents()]);
  const confinable = new Map<string, AgentConfig>();
  for (const agent of agents) {
    if (agent.enabled && CONFINABLE_AGENT_TYPES.includes(agent.type)) confinable.set(agent.alias.toLowerCase(), agent);
  }
  return { choices, confinable };
}

function routeFor(choice: ModelChoice, confinable: Map<string, AgentConfig>): ReviewerRoute {
  const agent = confinable.get(choice.agentAlias.toLowerCase());
  if (!agent) {
    throw new ContributorReviewError('UNSUPPORTED_REVIEWER', `${choice.agentAlias}:${choice.model} cannot run a contributor review. `
      + 'Contributor reviews run only on Claude Code, Codex, or Antigravity agents, whose tools ProPR confines to the pull request it supplies.', 400);
  }
  return { agentAlias: agent.alias, model: choice.model, agentType: agent.type };
}

/** The enabled models a contributor review can run on, for the Settings reviewer choice. */
export async function confinableReviewerChoices(): Promise<ReviewerRoute[]> {
  const { choices, confinable } = await inventory();
  return choices.flatMap(choice => {
    const agent = confinable.get(choice.agentAlias.toLowerCase());
    return agent ? [{ agentAlias: agent.alias, model: choice.model, agentType: agent.type }] : [];
  });
}

export const enabledReviewers: ReviewerResolver = {
  async resolve(requested) {
    const { choices, confinable } = await inventory();
    const match = await matchEnabledModel(requested, choices);
    if (!match) {
      const usable = choices.filter(choice => confinable.has(choice.agentAlias.toLowerCase()));
      throw new ContributorReviewError('UNKNOWN_MODEL', `Model “${requested}” does not resolve to an enabled reviewer. Valid choices: ${describeChoices(usable)}.`, 400);
    }
    return routeFor(match, confinable);
  },

  async verify(agentAlias, model) {
    const { choices, confinable } = await inventory();
    const match = choices.find(choice => sameChoice(choice, { agentAlias, model }));
    if (!match) {
      throw new ContributorReviewError('REVIEWER_UNAVAILABLE', `The reviewer ${agentAlias}:${model} chosen for this request is no longer enabled. Request a new review with an enabled model.`, 409);
    }
    return routeFor(match, confinable);
  },
};
