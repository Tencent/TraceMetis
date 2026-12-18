import { AnyAgentModelProvider, type Services } from '@tracemetis/model-anyagent';
import type { AgentTarget, AgentTestOutcome } from '@tracemetis/web';
import type { AgentChoice, ResolvedAgents } from './agents.js';
import { STAGES, type Stage } from './config.js';
import { reportModelCall } from './health.js';

/** Sends one agent and model a short message and reports how it answered. */
export type AgentTester = (
  choice: AgentChoice,
  services: Services,
  signal: AbortSignal,
) => Promise<AgentTestOutcome>;

/** The distinct agents and models the stages run on, each with its stages in pipeline order. */
export function agentTargets(
  resolved: ResolvedAgents,
): { readonly target: AgentTarget; readonly choice: AgentChoice }[] {
  const found = new Map<
    string,
    { target: AgentTarget & { stages: Stage[] }; choice: AgentChoice }
  >();
  for (const stage of STAGES) {
    const choice = resolved.stages[stage];
    const key = [choice.client, choice.provider ?? '', choice.model ?? ''].join('\0');
    const known = found.get(key);
    if (known) known.target.stages.push(stage);
    else
      found.set(key, {
        choice,
        target: {
          client: choice.client,
          ...(choice.provider ? { provider: choice.provider } : {}),
          ...(choice.model !== undefined ? { model: choice.model } : {}),
          stages: [stage],
        },
      });
  }
  return [...found.values()];
}

const PROMPT = 'This is a connectivity check from TraceMetis. Reply with the single word OK.';
const TIMEOUT_MS = 120_000;
/** Room for the reasoning some models do before even a one-word answer. */
const OUTPUT_LIMIT = 2048;
/**
 * Antigravity counts thinking as output and its model names fix their effort. It is never asked
 * to stop early; the limit is only checked against the answer, so a larger one costs nothing.
 */
const ANTIGRAVITY_OUTPUT_LIMIT = 16_384;

/** The cause of a failed check, without the run ID and private journal path of the SDK's message. */
function cause(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const short = message
    .replace(/\s*Private journal: [\s\S]*$/u, '')
    .replace(/^\w+ SDK run \w+ \([^)]*\):?\s*/u, '')
    .trim();
  return short || message;
}

/**
 * Asks the agent for one word, as an analysis would call it but with low effort: its login or
 * provider, its model and the AnyAgent records under `stateDirectory`. Antigravity keeps the
 * effort of the stage, or none, since its model names carry their own.
 */
export async function pingAgent(
  choice: AgentChoice,
  services: Services,
  signal: AbortSignal,
  stateDirectory?: string,
): Promise<AgentTestOutcome> {
  const started = Date.now();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const antigravity = choice.client === 'antigravity';
  const stageEffort = antigravity
    ? choice.effort
    : choice.client === 'pi' && choice.service
      ? choice.effort && choice.effort !== 'off' && choice.effort !== 'none'
        ? 'low'
        : undefined
      : undefined;
  const fallbackEffort =
    !antigravity && !(choice.client === 'pi' && choice.service) ? choice.effort : undefined;
  const limit = antigravity ? ANTIGRAVITY_OUTPUT_LIMIT : OUTPUT_LIMIT;
  const provider = new AnyAgentModelProvider({
    client: choice.client,
    role: 'labeler',
    services,
    ...(choice.service ? { service: choice.service } : {}),
    ...(stageEffort ? { effort: stageEffort } : {}),
    ...(fallbackEffort ? { fallbackEffort } : {}),
    ...(stateDirectory ? { stateDirectory } : {}),
    onResult: async (call) =>
      reportModelCall({
        client: call.client,
        provider: choice.provider,
        status: call.status,
        failure: call.failure?.code,
      }),
  });
  try {
    const response = await provider.generate(
      {
        ...(choice.model !== undefined ? { model: choice.model } : {}),
        ...(!antigravity ? { effort: 'low' } : {}),
        messages: [{ role: 'user', content: PROMPT }],
        maxOutputTokens: limit,
      },
      {
        signal: AbortSignal.any([signal, timeout]),
        runId: 'connectivity-check',
        budget: {
          maxModelCalls: 1,
          maxInputTokens: Number.MAX_SAFE_INTEGER,
          maxOutputTokens: limit,
          maxRepairRounds: 0,
        },
      },
    );
    const reply = response.content.replace(/\s+/gu, ' ').trim();
    return {
      ok: !!reply,
      elapsedMs: Date.now() - started,
      ...(reply
        ? { reply: reply.length > 120 ? reply.slice(0, 119) + '…' : reply }
        : { error: 'The model answered with no text.' }),
      ...(response.model && response.model !== choice.model
        ? { reportedModel: response.model }
        : {}),
      ...(response.inputTokens !== undefined ? { inputTokens: response.inputTokens } : {}),
      ...(response.outputTokens !== undefined ? { outputTokens: response.outputTokens } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      elapsedMs: Date.now() - started,
      error:
        timeout.aborted && !signal.aborted
          ? `No answer within ${TIMEOUT_MS / 1000} seconds.`
          : cause(error),
    };
  } finally {
    await provider.close().catch(() => {});
  }
}
