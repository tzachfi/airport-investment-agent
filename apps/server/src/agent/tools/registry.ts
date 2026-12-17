import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { Db } from '../../ingest/db.js';
import type { AgentTool } from '../types.js';
import { compareAirportsTool } from './compare-airports.js';
import { estimateUnmetDemandTool } from './estimate-unmet-demand.js';
import { findAirportsTool } from './find-airports.js';
import { getLiveStatusTool } from './get-live-status.js';
import { getRouteMixTool } from './get-route-mix.js';
import { rankAirportsTool } from './rank-airports.js';

/** Every tool the agent can call. See docs/ARCHITECTURE.md, section 4. */
export function createTools(db: Db): readonly AgentTool[] {
  return [
    findAirportsTool(db),
    rankAirportsTool(db),
    compareAirportsTool(db),
    estimateUnmetDemandTool(db),
    getRouteMixTool(db),
    getLiveStatusTool(db),
  ];
}

export function toOpenAITool(tool: AgentTool): ChatCompletionFunctionTool {
  const { $schema: _, ...parameters } = zodToJsonSchema(tool.schema, { $refStrategy: 'none' });
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters },
  };
}
