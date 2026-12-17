import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ZodError } from 'zod';
import type { SavedMessage } from './history.js';
import { buildSystemPrompt } from './prompts.js';
import { parseToolCall, type ParsedCall } from './tool-calls.js';
import { toOpenAITool, tools as defaultTools } from './tools/registry.js';
import type {
  AgentErrorCode,
  AgentEvent,
  AgentTool,
  TokenUsage,
  ToolResult,
} from './types.js';

export const DEFAULT_MAX_STEPS = 6;

export interface RunAgentOptions {
  client: OpenAI;
  model: string;
  /** Saved with each reply, because only the same provider accepts all of its fields back. */
  provider: string;
  userMessage: string;
  /** Earlier messages of the same chat, oldest first. */
  history?: readonly ChatCompletionMessageParam[];
  onEvent: (event: AgentEvent) => void;
  tools?: readonly AgentTool[];
  maxSteps?: number;
  /** Aborts the run, e.g. when the client disconnects. */
  signal?: AbortSignal;
}

export interface AgentRunResult {
  status: 'completed' | 'failed' | 'aborted';
  steps: number;
  usage: TokenUsage;
  /** Full transcript, including tool calls and results. */
  messages: ChatCompletionMessageParam[];
  /** What this run added after the question, ready to save. Only valid to resend if completed. */
  newMessages: SavedMessage[];
}

type PreparedCall =
  | { ok: true; tool: AgentTool; input: unknown }
  | { ok: false; result: ToolResult };

/** Turns a Zod failure into an observation the model can act on. */
export function formatValidationError(toolName: string, error: ZodError): ToolResult {
  return {
    ok: false,
    error: {
      code: 'VALIDATION_ERROR',
      message: `Invalid arguments for ${toolName}. The tool was not run.`,
      hint: 'Fix the listed fields and call the tool again. If you lack a correct value, ask the user.',
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.') || '(root)',
        message: issue.message,
      })),
    },
  };
}

export async function runAgentLoop(options: RunAgentOptions): Promise<AgentRunResult> {
  const { client, model, provider, userMessage, onEvent, signal } = options;
  const tools = options.tools ?? defaultTools;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;

  const openAITools = tools.map(toOpenAITool);
  const usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: buildSystemPrompt(tools) },
    ...(options.history ?? []),
    { role: 'user', content: userMessage },
  ];
  const newMessages: SavedMessage[] = [];

  const finish = (status: AgentRunResult['status'], steps: number): AgentRunResult => ({
    status,
    steps,
    usage,
    messages,
    newMessages,
  });

  const fail = (steps: number, code: AgentErrorCode, message: string): AgentRunResult => {
    onEvent({ type: 'error', code, message, usage: { ...usage } });
    return finish('failed', steps);
  };

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) return finish('aborted', step - 1);

    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await client.chat.completions.create(
        // The API rejects an empty tools array, so omit it when there are none.
        { model, messages, ...(openAITools.length > 0 && { tools: openAITools }) },
        { signal },
      );
    } catch (error) {
      if (signal?.aborted) return finish('aborted', step);
      // Provider errors can contain account details: log them, do not stream them.
      console.error('LLM request failed', error);
      return fail(step, 'LLM_ERROR', 'The language model request failed. Please try again.');
    }

    usage.promptTokens += completion.usage?.prompt_tokens ?? 0;
    usage.completionTokens += completion.usage?.completion_tokens ?? 0;
    usage.totalTokens += completion.usage?.total_tokens ?? 0;

    const message = completion.choices[0]?.message;
    if (!message) return fail(step, 'EMPTY_RESPONSE', 'The language model returned no response.');
    messages.push(message);
    newMessages.push({ role: 'assistant', content: { provider, model, message } });

    const toolCalls = message.tool_calls ?? [];
    if (toolCalls.length === 0) {
      const content = message.content || message.refusal;
      if (!content) return fail(step, 'EMPTY_RESPONSE', 'The language model returned no answer.');
      onEvent({ type: 'final_answer', step, content, usage: { ...usage } });
      return finish('completed', step);
    }

    if (message.content) onEvent({ type: 'thought', step, content: message.content });

    for (const call of toolCalls) {
      if (signal?.aborted) return finish('aborted', step);

      const parsed = parseToolCall(call);
      const { name } = parsed;
      onEvent({
        type: 'tool_call',
        step,
        toolCallId: call.id,
        tool: name,
        args: parsed.args,
      });

      const prepared = prepareCall(tools, parsed);

      const result = prepared.ok
        ? await executeTool(prepared.tool, prepared.input)
        : prepared.result;

      onEvent({ type: 'tool_result', step, toolCallId: call.id, tool: name, result });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      newMessages.push({ role: 'tool', content: { toolCallId: call.id, tool: name, result } });
    }
  }

  return fail(
    maxSteps,
    'MAX_STEPS_EXCEEDED',
    `The agent did not reach an answer within ${maxSteps} steps.`,
  );
}

function prepareCall(tools: readonly AgentTool[], call: ParsedCall): PreparedCall {
  const { name } = call;
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    return {
      ok: false,
      result: {
        ok: false,
        error: {
          code: 'UNKNOWN_TOOL',
          message: `There is no tool named "${name}".`,
          hint: `Available tools: ${tools.map((candidate) => candidate.name).join(', ')}.`,
        },
      },
    };
  }

  if (!call.validJson) {
    return {
      ok: false,
      result: {
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Arguments for ${name} were not valid JSON. The tool was not run.`,
          hint: 'Call the tool again with a valid JSON object.',
        },
      },
    };
  }

  const parsed = tool.schema.safeParse(call.args);
  return parsed.success
    ? { ok: true, tool, input: parsed.data }
    : { ok: false, result: formatValidationError(name, parsed.error) };
}

/** Safety net: tools should return errors, but a thrown one must not end the run. */
async function executeTool(tool: AgentTool, input: unknown): Promise<ToolResult> {
  try {
    return await tool.execute(input);
  } catch (error) {
    console.error(`Tool ${tool.name} threw`, error);
    return {
      ok: false,
      error: {
        code: 'TOOL_ERROR',
        message: `${tool.name} failed unexpectedly.`,
        hint: 'Retry at most once, then tell the user the data is unavailable.',
      },
    };
  }
}
