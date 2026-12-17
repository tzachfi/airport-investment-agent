import type {
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from 'openai/resources/chat/completions';
import { parseToolCall } from './tool-calls.js';
import type { AgentEvent, ToolResult } from './types.js';

/** A row of `chat.chat_message`: its `role` and its JSONB `content`. */
export type SavedMessage =
  | { role: 'user'; content: { text: string } }
  | {
      role: 'assistant';
      content: {
        /** The API that returned the message. Missing on messages saved before it was recorded. */
        provider?: string;
        /** The model that wrote the message. With `provider`, decides how it can be sent back. */
        model: string;
        /**
         * Exactly as the provider returned it. It can hold fields the SDK has no type for, such
         * as Gemini's `extra_content`, which Gemini needs back. Do not send it to the UI.
         */
        message: ChatCompletionMessage;
        /** Questions suggested under an answer. For the UI only, never sent to the model. */
        suggestions?: string[];
      };
    }
  | { role: 'tool'; content: { toolCallId: string; tool: string; result: ToolResult } };

/** Earlier turns sent to the model with their tool calls and results. */
export const FULL_TURNS = 3;
/** Earlier turns sent to the model at all. Those before the full ones are question and answer only. */
export const MAX_TURNS = 20;

/** A question and what followed it, as events the UI can show. */
export interface ChatTurn {
  question: string;
  /** Empty if the run failed or was stopped. */
  events: AgentEvent[];
}

/** Limits a chat to what is worth sending to the model. Expects the order of `loadMessages`. */
export function selectHistory(saved: readonly SavedMessage[]): SavedMessage[] {
  // Leave out questions whose run failed or was stopped. The model might answer them, and some
  // providers reject two user messages in a row.
  const turns = splitTurns(saved)
    .filter((turn) => turn.length > 1)
    .slice(-MAX_TURNS);
  return turns.flatMap((turn, index) =>
    index >= turns.length - FULL_TURNS
      ? turn
      : // Drop tool calls and results together: providers reject one without the other.
        turn.filter(
          (message) =>
            message.role === 'user' ||
            (message.role === 'assistant' && !message.content.message.tool_calls?.length),
        ),
  );
}

/** Rebuilds the events of a saved chat, without the raw provider messages. */
export function toTurns(saved: readonly SavedMessage[]): ChatTurn[] {
  return splitTurns(saved).map((turn) => {
    let question = '';
    let step = 0;
    const events: AgentEvent[] = [];
    for (const { role, content } of turn) {
      if (role === 'user') {
        question = content.text;
      } else if (role === 'tool') {
        events.push({ type: 'tool_result', step, ...content });
      } else {
        step++;
        const { message } = content;
        const calls = message.tool_calls ?? [];
        if (calls.length === 0) {
          const text = message.content || message.refusal || '';
          events.push({ type: 'final_answer', step, content: text });
          if (content.suggestions) {
            events.push({ type: 'suggestions', questions: content.suggestions });
          }
          continue;
        }
        if (message.content) events.push({ type: 'thought', step, content: message.content });
        for (const call of calls) {
          const { name, args } = parseToolCall(call);
          events.push({ type: 'tool_call', step, toolCallId: call.id, tool: name, args });
        }
      }
    }
    return { question, events };
  });
}

/** Splits a chat into turns. Each starts with a user message. */
function splitTurns(saved: readonly SavedMessage[]): SavedMessage[][] {
  const turns: SavedMessage[][] = [];
  for (const message of saved) {
    if (message.role === 'user') turns.push([message]);
    else turns.at(-1)?.push(message);
  }
  return turns;
}

/** Identifies an API by its base URL, without the scheme, any credentials or a final slash. */
export function providerId(baseUrl: string): string {
  const { host, pathname } = new URL(baseUrl);
  return host + pathname.replace(/\/+$/, '');
}

/** Turns saved messages into the history to send to the `current` model. */
export function toModelMessages(
  saved: readonly SavedMessage[],
  current: { provider: string; model: string },
): ChatCompletionMessageParam[] {
  return saved.map(({ role, content }): ChatCompletionMessageParam => {
    switch (role) {
      case 'user':
        return { role, content: content.text };
      case 'assistant':
        return content.model === current.model &&
          (content.provider === undefined || content.provider === current.provider)
          ? withoutEmptyToolCalls(content.message)
          : withStandardFieldsOnly(content.message);
      case 'tool':
        return {
          role,
          tool_call_id: content.toolCallId,
          content: JSON.stringify(content.result),
        };
    }
  });
}

/** Some providers return an empty `tool_calls` with an answer, but reject it in a request. */
function withoutEmptyToolCalls(message: ChatCompletionMessage): ChatCompletionMessageParam {
  if (message.tool_calls?.length) return message;
  const { tool_calls: _empty, ...rest } = message;
  return rest;
}

/** Another provider may reject fields it does not know, so keep only the common ones. */
function withStandardFieldsOnly(message: ChatCompletionMessage): ChatCompletionMessageParam {
  return {
    role: 'assistant',
    content: message.content ?? null,
    ...(message.refusal && { refusal: message.refusal }),
    ...(message.tool_calls?.length && { tool_calls: message.tool_calls.map(standardCall) }),
  };
}

function standardCall(call: ChatCompletionMessageToolCall): ChatCompletionMessageToolCall {
  if (call.type === 'custom') {
    const { name, input } = call.custom;
    return { id: call.id, type: 'custom', custom: { name, input } };
  }
  // Some providers omit `type`, so set it instead of copying it.
  const { name, arguments: args } = call.function;
  return { id: call.id, type: 'function', function: { name, arguments: args } };
}
