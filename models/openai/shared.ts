/**
 * Helpers shared by the OpenAI Chat Completions and Responses adapters.
 *
 * @module
 */
import type { ModelMessage, TextContent, ToolCallContent } from "../../src/mod.ts";

/** The tool calls of a model message, also when only its contents carry them. */
export function modelToolCallsFrom(message: ModelMessage): ToolCallContent["toolCall"][] {
  if (message.toolCalls.length > 0) {
    return message.toolCalls;
  }

  return message.contents
    .filter((content): content is ToolCallContent => "toolCall" in content)
    .map((content) => content.toolCall);
}

export function textFrom(contents: string | TextContent[]): string {
  return typeof contents === "string" ? contents : contents.map((content) => content.text).join("");
}

/**
 * Serializes a tool execution result into the single string OpenAI takes as
 * a tool's output. Errors take precedence over output, and non-string
 * payloads are JSON-encoded.
 */
export function toolOutputString(result: { output?: unknown; error?: unknown }): string {
  const value = result.error ?? result.output;
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;

  // Last resort for values JSON cannot encode (functions, symbols, bigints,
  // cycles): their default string form is better than no output.
  try {
    const json = JSON.stringify(value);
    // oxlint-disable-next-line typescript/no-base-to-string
    return json ?? String(value);
  } catch {
    // oxlint-disable-next-line typescript/no-base-to-string
    return String(value);
  }
}
