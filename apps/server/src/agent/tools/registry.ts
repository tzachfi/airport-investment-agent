import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { AgentTool } from '../types.js';

/** Every tool the agent can call. Planned tools: docs/ARCHITECTURE.md, section 4. */
export const tools: readonly AgentTool[] = [];

export function toOpenAITool(tool: AgentTool): ChatCompletionFunctionTool {
  const { $schema: _, ...parameters } = zodToJsonSchema(tool.schema, { $refStrategy: 'none' });
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters },
  };
}
