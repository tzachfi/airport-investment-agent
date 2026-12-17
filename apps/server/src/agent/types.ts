import type { z } from 'zod';

export type ToolErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNKNOWN_TOOL'
  | 'NOT_FOUND'
  | 'TOOL_ERROR';

export interface ToolError {
  code: ToolErrorCode;
  message: string;
  /** What the model should do next. */
  hint?: string;
  /** Per-field problems, present on VALIDATION_ERROR. */
  issues?: { path: string; message: string }[];
}

export interface ToolSource {
  name: string;
  /** Last month covered, as YYYY-MM. Not the date it was fetched. Live data has a time in UTC. */
  data_through: string;
  /** YYYY-MM-DD, or a time in UTC for live data. */
  fetched_at: string;
}

export type ToolResult<TData = unknown> =
  | {
      ok: true;
      data: TData;
      /** The evidence behind `data`. Required, so no tool can leave it out. */
      sources: ToolSource[];
      assumptions: string[];
      warnings: string[];
    }
  | { ok: false; error: ToolError };

export interface AgentTool<TInput = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<TInput, z.ZodTypeDef, unknown>;
  execute(input: TInput): Promise<ToolResult>;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type AgentErrorCode =
  | 'LLM_ERROR'
  | 'EMPTY_RESPONSE'
  | 'MAX_STEPS_EXCEEDED'
  | 'STORAGE_ERROR'
  | 'INTERNAL_ERROR';

export type AgentEvent =
  /** Sent first by the API, not by the loop. */
  | { type: 'session'; sessionId: string; title: string }
  | { type: 'thought'; step: number; content: string }
  | { type: 'tool_call'; step: number; toolCallId: string; tool: string; args: unknown }
  | { type: 'tool_result'; step: number; toolCallId: string; tool: string; result: ToolResult }
  | { type: 'final_answer'; step: number; content: string; usage?: TokenUsage }
  /** Questions the user could ask next. Sent after the answer, or not at all. */
  | { type: 'suggestions'; questions: string[] }
  | { type: 'error'; code: AgentErrorCode; message: string; usage?: TokenUsage };
