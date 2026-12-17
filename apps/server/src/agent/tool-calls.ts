import type { ChatCompletionMessageToolCall } from 'openai/resources/chat/completions';

export interface ParsedCall {
  name: string;
  /** The parsed arguments, or the raw text if it was not valid JSON. */
  args: unknown;
  validJson: boolean;
}

export function parseToolCall(call: ChatCompletionMessageToolCall): ParsedCall {
  // Some OpenAI-compatible providers omit `type`, so treat function calls as the default.
  const [name, raw] =
    call.type === 'custom'
      ? [call.custom.name, call.custom.input]
      : [call.function.name, call.function.arguments];
  try {
    return { name, args: JSON.parse(raw), validJson: true };
  } catch {
    return { name, args: raw, validJson: false };
  }
}
