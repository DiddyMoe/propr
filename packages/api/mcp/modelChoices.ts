import { loadAgents, loadSyntheticAgents, resolveLlmLabel } from '@propr/core';
import { McpError } from './config.js';

const MODEL_CHOICES_IN_ERROR = 30;

export interface ModelChoice { agentAlias: string; model: string }

/** The enabled agent/model pairs `list_models` already exposes. */
export async function enabledModelChoices(): Promise<ModelChoice[]> {
  const [agents, synthetic] = await Promise.all([loadAgents(), loadSyntheticAgents()]);
  const choices: ModelChoice[] = [];
  for (const agent of agents.filter(agent => agent.enabled)) {
    for (const model of agent.supportedModels) choices.push({ agentAlias: agent.alias, model });
  }
  for (const agent of synthetic.filter(agent => agent.enabled)) {
    for (const model of agent.models.filter(model => model.enabled)) choices.push({ agentAlias: agent.alias, model: model.id });
  }
  return choices;
}

export function sameChoice(left: ModelChoice, right: ModelChoice): boolean {
  return left.agentAlias.toLowerCase() === right.agentAlias.toLowerCase() && left.model.toLowerCase() === right.model.toLowerCase();
}

export function describeChoices(choices: ModelChoice[]): string {
  const listed = choices.slice(0, MODEL_CHOICES_IN_ERROR).map(choice => `${choice.agentAlias}:${choice.model}`).join(', ');
  return choices.length > MODEL_CHOICES_IN_ERROR ? `${listed}, … (${choices.length} total; read list_models)` : listed || 'none (no agent is enabled)';
}

/**
 * Resolves a requested model through ProPR's existing label resolution and
 * requires it to be an enabled agent/model pair. Never guesses a label.
 */
export async function resolveEnabledModel(requested: string): Promise<ModelChoice> {
  const choices = await enabledModelChoices();
  const match = await matchEnabledModel(requested, choices);
  if (!match) throw new McpError('UNKNOWN_MODEL', `Model “${requested}” does not resolve to an enabled agent model. Valid choices: ${describeChoices(choices)}.`, 400);
  return match;
}

/** The enabled choice a requested model resolves to, or null when it resolves to none. */
export async function matchEnabledModel(requested: string, choices: ModelChoice[]): Promise<ModelChoice | null> {
  const resolution = await resolveLlmLabel(requested.replace(/^llm-/i, ''));
  return choices.find(choice => sameChoice(choice, resolution)) ?? null;
}
