/**
 * Anthropic Claude model adapter for the Huuma AI model interface.
 *
 * @example
 * ```typescript
 * import { anthropic } from "@huuma/ai/models/anthropic";
 *
 * const model = anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
 * const result = await model.generate({
 *   modelId: "claude-opus-4-8",
 *   messages: [{ role: "user", contents: "Hello!" }],
 * });
 * ```
 *
 * Agents and long chats, which send a growing (and sometimes compacted)
 * history with every call:
 *
 * ```typescript
 * const model = anthropic({ promptCaching: true, historyEdits: "drop-thinking" });
 * ```
 *
 * @module
 */
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { BaseModel, ModelResult, ModelUsage } from "../../src/model/mod.ts";
import { fileSourceFrom } from "../../src/model/mod.ts";
import type {
  FileContent,
  Message,
  ModelMessage,
  TextContent,
  ToolCallContent,
} from "../../src/mod.ts";
import type { Tool } from "../../src/tools/tool.ts";
import type { JSONSchema } from "@huuma/validate";
import { deadlineFrom } from "../../src/model/deadline.ts";

type Claude_Fable_5 = "claude-fable-5";
type Claude_Opus_4_8 = "claude-opus-4-8";
type Claude_Opus_4_7 = "claude-opus-4-7";
type Claude_Opus_4_6 = "claude-opus-4-6";
type Claude_Sonnet_4_6 = "claude-sonnet-4-6";
type Claude_Haiku_4_5 = "claude-haiku-4-5";

/**
 * Anthropic Claude model identifiers.
 *
 * Known aliases are listed for autocompletion, while the open string branch
 * keeps the wrapper usable with newly released models.
 */
export type ClaudeModels =
  | Claude_Fable_5
  | Claude_Opus_4_8
  | Claude_Opus_4_7
  | Claude_Opus_4_6
  | Claude_Sonnet_4_6
  | Claude_Haiku_4_5
  | (string & {});

// Every request is streamed, so long outputs don't risk HTTP timeouts. No model
// Anthropic still serves has a lower limit (Haiku 4.5 and Opus 4.5 have this one).
const DEFAULT_MAX_TOKENS = 64000;

/** Allows `thinking.block_binding`, see {@link AnthropicModelOptions.historyEdits}. */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** Client options of the Anthropic SDK, plus defaults for every call of the model. */
export interface AnthropicModelOptions extends ClientOptions {
  /**
   * Maximum output tokens of calls that don't set `options.maxTokens`, like
   * an agent's. Defaults to 64000. The API rejects more than the model
   * allows: lower it for models with a smaller limit.
   */
  maxTokens?: number;
  /**
   * Caches each request's prompt up to its last block, so the next call
   * that continues the conversation reads it at a fraction of the price
   * (writing to the cache costs a little more than not caching). Off by
   * default.
   */
  promptCaching?: boolean;
  /**
   * What happens to Claude's earlier thinking when the conversation before
   * it was edited, e.g. compacted. Claude signs its thinking for the exact
   * system prompt, tools and messages before it.
   *
   * - `"error"`: newer models reject the request.
   * - `"drop-thinking"`: the API leaves out the thinking that no longer
   *   fits. Requests use adaptive thinking unless `thinking` says
   *   otherwise; it has no effect on models before Claude 4.6, or with a
   *   thinking type other than `"adaptive"`.
   *
   * Unset, the API's own default for the model applies.
   */
  historyEdits?: "error" | "drop-thinking";
}

/**
 * Options passed to {@link AnthropicModel.generate} and
 * {@link AnthropicModel.stream}.
 */
export interface AnthropicGenerateOptions {
  /** The model identifier to use. */
  modelId: ClaudeModels;

  /** Conversation history. */
  messages: Message[];

  /** Optional system prompt sent as Anthropic's top-level `system` field. */
  system?: string;

  /** Tools available to the model. */
  tools?: Tool<any>[];

  /** Additional Anthropic message options. */
  options?: {
    /**
     * Maximum output tokens. Defaults to {@link AnthropicModelOptions.maxTokens}.
     */
    maxTokens?: number;
    /** Thinking configuration, e.g. `{ type: "adaptive" }`. */
    thinking?: Anthropic.ThinkingConfigParam;
    /**
     * How Claude may use `tools`. `{ type: "none" }` makes it answer without
     * them and, unlike leaving `tools` out, keeps the prompt cache and
     * earlier thinking valid.
     */
    toolChoice?: Anthropic.ToolChoice;
  };

  /**
   * Cancels the request. Aborting rejects the pending call and, for
   * streams, ends iteration with the abort error.
   */
  signal?: AbortSignal;

  /**
   * Deadline for the call in milliseconds: the total duration of the
   * call, including — for streams — the full body, not an idle timeout.
   * When the deadline expires first, the call rejects with a
   * `TimeoutError` DOMException — and, for streams, iteration ends with
   * it — and the provider request is cancelled, not abandoned. When
   * `signal` aborts first, its reason wins.
   *
   * A stream's deadline keeps running until the stream is fully iterated
   * or closed with `return()`; callers that abandon a stream early should
   * call `return()` so its request and timer end at once.
   *
   * The SDK's own per-request timeout (10 minutes by default) and retries
   * still run inside this deadline. A deadline above the SDK timeout lets
   * the SDK's `APIConnectionTimeoutError` fire first; raise the client's
   * `timeout` option alongside it.
   */
  timeout?: number;
}

/**
 * Per-block thinking metadata stored in `thinkingMeta.blocks`.
 *
 * Anthropic signs each thinking block individually, so replaying a response
 * that contained several blocks (interleaved thinking between tool calls)
 * requires keeping every block's text paired with its own signature and in
 * its original order relative to redacted blocks.
 *
 * `provider` tells Claude's blocks from other providers' in a conversation
 * that switches between them: signatures only work where they were made.
 * Blocks without it are taken for Claude's.
 */
export type AnthropicThinkingBlockMeta =
  | { type: "thinking"; thinking: string; signature: string; provider?: "anthropic" }
  | { type: "redacted_thinking"; data: string; provider?: "anthropic" };

/**
 * Wrapper around the official Anthropic SDK providing a unified
 * {@link BaseModel} interface.
 */
export class AnthropicModel implements BaseModel<ClaudeModels> {
  #client: Anthropic;
  #maxTokens: number;
  #promptCaching: boolean;
  #historyEdits: AnthropicModelOptions["historyEdits"];
  #headers: Record<string, string> | undefined;

  /**
   * Create a new Anthropic model adapter.
   *
   * @param options Optional Anthropic client configuration and call defaults.
   */
  constructor({
    maxTokens = DEFAULT_MAX_TOKENS,
    promptCaching = false,
    historyEdits,
    ...options
  }: AnthropicModelOptions = {}) {
    this.#client = new Anthropic(options);
    this.#maxTokens = maxTokens;
    this.#promptCaching = promptCaching;
    this.#historyEdits = historyEdits;
    if (historyEdits) {
      // A request's header replaces the client's: keep the betas set there.
      const betas = new Headers(options.defaultHeaders as HeadersInit).get("anthropic-beta");
      this.#headers = {
        "anthropic-beta": betas ? `${betas},${THINKING_BINDING_BETA}` : THINKING_BINDING_BETA,
      };
    }
  }

  /**
   * Sends a message request and resolves with the complete answer.
   *
   * The request is streamed under the hood, so long answers don't run into
   * HTTP timeouts.
   *
   * @param options Generation options including model ID, messages, and optional tools.
   * @returns A normalized {@link ModelResult}.
   */
  async generate(options: AnthropicGenerateOptions): Promise<ModelResult<ClaudeModels>> {
    const messages: Message[] = [];
    let usage: ModelUsage | undefined;
    for await (const chunk of await this.stream(options)) {
      messages.push(...chunk.messages);
      usage = chunk.usage ?? usage;
    }
    const message = mergeAnthropicModelMessages(messages);
    return modelResultFrom(options.modelId, message ? [message] : [], usage);
  }

  /**
   * Sends a streaming message request.
   *
   * Each chunk carries a partial message: text and thinking deltas for
   * display, plus complete tool calls and signed thinking blocks once their
   * content block finishes. Use {@link mergeAnthropicModelMessages} to fold
   * the chunks into a single message that can be replayed as history.
   *
   * The stream ends with a usage-only {@link ModelResult} (empty `messages`)
   * carrying the token usage of the whole call, accumulated from Anthropic's
   * `message_start` and `message_delta` events.
   *
   * @param options Generation options including model ID, messages, and optional tools.
   * @returns An async generator yielding normalized {@link ModelResult} chunks.
   */
  async stream({
    modelId,
    messages,
    tools,
    system,
    options,
    signal,
    timeout,
  }: AnthropicGenerateOptions): Promise<AsyncGenerator<ModelResult<ClaudeModels>>> {
    const deadline = deadlineFrom({ signal, timeout });
    try {
      const stream = await this.#client.messages.create(
        {
          model: modelId,
          max_tokens: options?.maxTokens ?? this.#maxTokens,
          thinking: this.#thinkingFrom(modelId, options?.thinking),
          system,
          tools: tools?.length ? anthropicToolsFrom(tools) : undefined,
          tool_choice: tools?.length ? options?.toolChoice : undefined,
          cache_control: this.#promptCaching ? { type: "ephemeral" } : undefined,
          messages: anthropicMessagesFrom(messages),
          stream: true,
        },
        { signal: deadline.signal, headers: this.#headers },
      );

      return deadline.guard(streamMessages(stream, modelId));
    } catch (error) {
      deadline.clear();
      throw deadline.errorFrom(error);
    }
  }

  /** The call's thinking configuration, with the model's `historyEdits`. */
  #thinkingFrom(
    modelId: string,
    thinking: Anthropic.ThinkingConfigParam | undefined,
  ): Anthropic.ThinkingConfigParam | undefined {
    if (!this.#historyEdits || !knowsAdaptiveThinking(modelId)) return thinking;
    if (thinking && thinking.type !== "adaptive") return thinking;
    const config: Anthropic.Beta.BetaThinkingConfigAdaptive = {
      ...thinking,
      type: "adaptive",
      block_binding: {
        prefix_mismatch_behavior: this.#historyEdits === "error" ? "error" : "drop_block",
      },
    };
    // The SDK types `block_binding` only in its beta namespace.
    return config as Anthropic.ThinkingConfigParam;
  }
}

/** Create an Anthropic Claude model adapter.
 *
 * @param options Anthropic API key, other client options, and call defaults.
 * @returns An {@link AnthropicModel} instance.
 */
export function anthropic(options: AnthropicModelOptions = {}): AnthropicModel {
  return new AnthropicModel(options);
}

/** Whether the model takes `thinking: { type: "adaptive" }`: Claude 4.6 and later. */
function knowsAdaptiveThinking(modelId: string): boolean {
  return !/^claude-(\d|(opus|sonnet|haiku)-4(-[0-5])?(-\d{8})?$)/.test(modelId);
}

function modelResultFrom<T extends ClaudeModels>(
  modelId: T,
  messages: ModelMessage[],
  usage?: ModelUsage,
): ModelResult<T> {
  return usage ? { modelId, messages, usage } : { modelId, messages };
}

/** Partial usage shape shared by Anthropic's full and delta usage objects. */
interface AnthropicUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens_details?: { thinking_tokens?: number | null } | null;
}

/**
 * Maps Anthropic usage to the normalized {@link ModelUsage}.
 *
 * Anthropic's `input_tokens` excludes cache reads and writes. They're added,
 * so `inputTokens` is the size of the whole prompt, as with the other
 * adapters. Merging an existing usage (from `message_start`) with delta
 * usage (from `message_delta`) keeps the latest value per field because
 * Anthropic reports cumulative counts.
 */
function anthropicUsageFrom(
  usage: AnthropicUsageLike | null | undefined,
  base?: ModelUsage,
): ModelUsage | undefined {
  if (!usage) {
    return base;
  }

  const result: ModelUsage = { ...base };
  // What `base` counted as uncached input.
  let uncached =
    base?.inputTokens === undefined
      ? undefined
      : base.inputTokens - (base.cacheReadInputTokens ?? 0) - (base.cacheWriteInputTokens ?? 0);
  if (typeof usage.input_tokens === "number") {
    uncached = usage.input_tokens;
  }
  if (typeof usage.output_tokens === "number") {
    result.outputTokens = usage.output_tokens;
  }
  if (typeof usage.cache_read_input_tokens === "number") {
    result.cacheReadInputTokens = usage.cache_read_input_tokens;
  }
  if (typeof usage.cache_creation_input_tokens === "number") {
    result.cacheWriteInputTokens = usage.cache_creation_input_tokens;
  }
  if (typeof usage.output_tokens_details?.thinking_tokens === "number") {
    result.thinkingTokens = usage.output_tokens_details.thinking_tokens;
  }
  if (uncached !== undefined) {
    result.inputTokens =
      uncached + (result.cacheReadInputTokens ?? 0) + (result.cacheWriteInputTokens ?? 0);
  }

  if (Object.keys(result).length === 0) {
    return base;
  }

  result.totalTokens = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
  return result;
}

/**
 * Converts shared messages into Anthropic request messages.
 *
 * Anthropic only accepts the roles `"user"` and `"assistant"`: system
 * messages in history are sent as user content (the system prompt itself is
 * a top-level request field), and tool messages become user content carrying
 * `tool_result` blocks. Thinking captured in `thinkingMeta.blocks` is
 * replayed as `thinking` and `redacted_thinking` blocks in their original
 * order so multi-turn tool use keeps every block's signature intact.
 */
export function anthropicMessagesFrom(messages: Message[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      result.push({ role: "user", content: textFrom(message.contents) });
    } else if (message.role === "user") {
      result.push({ role: "user", content: userContentFrom(message.contents) });
    } else if (message.role === "model") {
      const content = assistantContentFrom(message);

      // Skip fully empty assistant messages. Anthropic rejects a message
      // with no content blocks.
      if (content.length === 0) {
        continue;
      }

      result.push({ role: "assistant", content });
    } else if (message.role === "tool") {
      const content: Anthropic.ToolResultBlockParam[] = [];
      for (const part of message.contents) {
        if ("toolResult" in part) {
          const { id, result, files } = part.toolResult;
          const text = toolOutputString(result);
          content.push({
            type: "tool_result",
            tool_use_id: id,
            content: files?.length
              ? [
                  // Anthropic rejects empty text blocks, so file-only
                  // results carry file blocks alone.
                  ...(text ? [{ type: "text" as const, text }] : []),
                  ...files.map((file) => fileBlockFrom(file.file)),
                ]
              : text,
            is_error: result.error !== undefined,
          });
        }
      }

      // Skip tool messages without results for the same reason: Anthropic
      // rejects a message with an empty content array.
      if (content.length === 0) {
        continue;
      }

      result.push({ role: "user", content });
    }
  }

  return result;
}

function assistantContentFrom(message: ModelMessage): Anthropic.ContentBlockParam[] {
  // Thinking blocks must precede other content.
  const content: Anthropic.ContentBlockParam[] = thinkingContentFrom(message);

  for (const part of message.contents) {
    if ("text" in part) {
      // Anthropic rejects blank text blocks.
      if (part.text.trim()) content.push({ type: "text", text: part.text });
    } else if ("toolCall" in part) {
      const { id, name, props } = part.toolCall;
      content.push({ type: "tool_use", id, name, input: props });
    }
  }

  return content;
}

/**
 * Rebuilds the thinking blocks of an assistant message.
 *
 * Prefers the ordered block list captured by {@link modelMessagesFrom}, which
 * keeps each signature attached to the exact text it signs. Falls back to the
 * single-block `thinking`/`signature` shape produced by stream chunks or
 * hand-written history; a thinking block without a signature, or marked as
 * another provider's, is dropped because Anthropic rejects it.
 */
function thinkingContentFrom(message: ModelMessage): Anthropic.ContentBlockParam[] {
  const content: Anthropic.ContentBlockParam[] = [];

  const blocks = message.thinkingMeta?.blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (isThinkingBlockMeta(block)) {
        content.push({
          type: "thinking",
          thinking: block.thinking,
          signature: block.signature,
        });
      } else if (isRedactedThinkingBlockMeta(block)) {
        content.push({ type: "redacted_thinking", data: block.data });
      }
    }
    return content;
  }

  const signature = message.thinkingMeta?.signature;
  if (message.thinking && typeof signature === "string") {
    content.push({
      type: "thinking",
      thinking: message.thinking,
      signature,
    });
  }

  const redacted = message.thinkingMeta?.redactedThinking;
  if (Array.isArray(redacted)) {
    for (const data of redacted) {
      if (typeof data === "string") {
        content.push({ type: "redacted_thinking", data });
      }
    }
  }

  return content;
}

function isThinkingBlockMeta(
  block: unknown,
): block is Extract<AnthropicThinkingBlockMeta, { type: "thinking" }> {
  if (typeof block !== "object" || block === null) return false;
  const candidate = block as Record<string, unknown>;
  return (
    candidate.type === "thinking" &&
    typeof candidate.thinking === "string" &&
    typeof candidate.signature === "string" &&
    isClaudes(candidate)
  );
}

function isRedactedThinkingBlockMeta(
  block: unknown,
): block is Extract<AnthropicThinkingBlockMeta, { type: "redacted_thinking" }> {
  if (typeof block !== "object" || block === null) return false;
  const candidate = block as Record<string, unknown>;
  return (
    candidate.type === "redacted_thinking" &&
    typeof candidate.data === "string" &&
    isClaudes(candidate)
  );
}

function isClaudes({ provider }: Record<string, unknown>): boolean {
  return provider === undefined || provider === "anthropic";
}

interface PendingToolCall {
  id: string;
  name: string;
  inputJSON: string;
}

interface PendingThinkingBlock {
  thinking: string;
  signature: string;
}

/** Per-index accumulation of content blocks that span multiple events. */
interface StreamState {
  toolCalls: Record<number, PendingToolCall>;
  thinking: Record<number, PendingThinkingBlock>;
  redacted: Record<number, string>;
}

/** Stream the response as incremental model results.
 *
 * A stream that ends without text or tool calls for a reason other than a
 * normal stop (e.g. a refusal, or `max_tokens` reached while thinking)
 * throws instead of completing empty.
 */
async function* streamMessages(
  stream: AsyncIterable<Anthropic.RawMessageStreamEvent>,
  modelId: ClaudeModels,
) {
  const state: StreamState = { toolCalls: {}, thinking: {}, redacted: {} };
  let answered = false;
  let stopReason: Anthropic.StopReason | null = null;
  let usage: ModelUsage | undefined;

  for await (const event of stream) {
    if (event.type === "message_start") {
      usage = anthropicUsageFrom(event.message.usage, usage);
      continue;
    }

    if (event.type === "message_delta") {
      stopReason = event.delta.stop_reason;
      usage = anthropicUsageFrom(event.usage, usage);
      continue;
    }

    const message = deltaMessageFrom(event, state);
    if (message) {
      answered ||= message.contents.length > 0;
      yield modelResultFrom(modelId, [message]);
    }
  }

  if (!answered && stopReason && stopReason !== "end_turn") {
    throw new Error(`Claude returned no content (stop reason: ${stopReason})`);
  }

  if (usage) {
    yield modelResultFrom(modelId, [], usage);
  }
}

function deltaMessageFrom(
  event: Anthropic.RawMessageStreamEvent,
  state: StreamState,
): ModelMessage | undefined {
  if (event.type === "content_block_start") {
    const block = event.content_block;
    if (block.type === "tool_use") {
      state.toolCalls[event.index] = {
        id: block.id,
        name: block.name,
        inputJSON: "",
      };
    } else if (block.type === "thinking") {
      state.thinking[event.index] = {
        thinking: block.thinking,
        signature: block.signature,
      };
    } else if (block.type === "redacted_thinking") {
      // Redacted thinking has no deltas; the data arrives complete here.
      state.redacted[event.index] = block.data;
    }
    return undefined;
  }

  if (event.type === "content_block_delta") {
    const { delta } = event;
    if (delta.type === "text_delta") {
      return { role: "model", contents: [{ text: delta.text }], toolCalls: [] };
    }
    if (delta.type === "thinking_delta") {
      const pending = state.thinking[event.index];
      if (pending) {
        pending.thinking += delta.thinking;
      }
      return {
        role: "model",
        contents: [],
        toolCalls: [],
        thinking: delta.thinking,
      };
    }
    if (delta.type === "signature_delta") {
      const pending = state.thinking[event.index];
      if (pending) {
        pending.signature += delta.signature;
      }
      return undefined;
    }
    if (delta.type === "input_json_delta") {
      const pending = state.toolCalls[event.index];
      if (pending) {
        pending.inputJSON += delta.partial_json;
      }
      return undefined;
    }
    return undefined;
  }

  // Multi-event blocks are emitted once they are complete: tool calls so
  // their input JSON parses, thinking blocks so the signature stays paired
  // with the exact text it signs.
  if (event.type === "content_block_stop") {
    return completedBlockFrom(event.index, state);
  }

  return undefined;
}

function completedBlockFrom(index: number, state: StreamState): ModelMessage | undefined {
  const pendingToolCall = state.toolCalls[index];
  if (pendingToolCall) {
    delete state.toolCalls[index];

    const toolCall: ToolCallContent["toolCall"] = {
      id: pendingToolCall.id,
      name: pendingToolCall.name,
      props: parseToolInput(pendingToolCall.name, pendingToolCall.inputJSON),
    };
    return {
      role: "model",
      contents: [{ toolCall }],
      toolCalls: [toolCall],
    };
  }

  // The thinking text was already streamed via thinking deltas; this chunk
  // only carries the replay metadata. Blocks without a signature are dropped
  // because Anthropic rejects them.
  const pendingThinking = state.thinking[index];
  if (pendingThinking) {
    delete state.thinking[index];

    if (!pendingThinking.signature) {
      return undefined;
    }
    const block: AnthropicThinkingBlockMeta = {
      type: "thinking",
      thinking: pendingThinking.thinking,
      signature: pendingThinking.signature,
      provider: "anthropic",
    };
    return {
      role: "model",
      contents: [],
      toolCalls: [],
      thinkingMeta: { blocks: [block] },
    };
  }

  const redacted = state.redacted[index];
  if (redacted !== undefined) {
    delete state.redacted[index];

    const block: AnthropicThinkingBlockMeta = {
      type: "redacted_thinking",
      data: redacted,
      provider: "anthropic",
    };
    return {
      role: "model",
      contents: [],
      toolCalls: [],
      thinkingMeta: { blocks: [block] },
    };
  }

  return undefined;
}

/**
 * Merges streamed chunk messages into a single replayable model message.
 *
 * {@link AnthropicModel.stream} yields one partial message per chunk;
 * appending those directly to history would lose thinking signatures. This
 * helper concatenates text, tool calls, thinking text, and
 * `thinkingMeta.blocks` so the result round-trips through
 * {@link anthropicMessagesFrom}. Non-model messages are ignored.
 *
 * @param messages Chunk messages collected from a stream, in order.
 * @returns The merged message, or `undefined` when there is nothing to merge.
 */
export function mergeAnthropicModelMessages(messages: Message[]): ModelMessage | undefined {
  const merged: ModelMessage = { role: "model", contents: [], toolCalls: [] };
  const blocks: AnthropicThinkingBlockMeta[] = [];

  for (const message of messages) {
    if (message.role !== "model") {
      continue;
    }

    for (const part of message.contents) {
      const last = merged.contents.at(-1);
      if ("text" in part && last && "text" in last) {
        last.text += part.text;
      } else if ("text" in part) {
        merged.contents.push({ text: part.text });
      } else {
        merged.contents.push(part);
      }
    }
    merged.toolCalls.push(...message.toolCalls);

    if (message.thinking) {
      merged.thinking = (merged.thinking ?? "") + message.thinking;
    }

    const chunkBlocks = message.thinkingMeta?.blocks;
    if (Array.isArray(chunkBlocks)) {
      for (const block of chunkBlocks) {
        if (isThinkingBlockMeta(block) || isRedactedThinkingBlockMeta(block)) {
          blocks.push(block);
        }
      }
    }
  }

  if (blocks.length) {
    merged.thinkingMeta = { blocks };
  }

  if (
    merged.contents.length === 0 &&
    merged.toolCalls.length === 0 &&
    merged.thinking === undefined &&
    !merged.thinkingMeta
  ) {
    return undefined;
  }

  return merged;
}

/** Parse accumulated tool input JSON.
 *
 * An empty string means the tool was called without arguments. Malformed
 * JSON (e.g. a stream truncated by `max_tokens` mid-tool-call) throws so the
 * tool is never invoked with silently emptied props.
 */
function parseToolInput(name: string, inputJSON: string): JSONSchema {
  if (!inputJSON) {
    return {};
  }

  try {
    return JSON.parse(inputJSON);
  } catch (cause) {
    throw new Error(`Claude returned invalid input JSON for tool "${name}"`, { cause });
  }
}

function textFrom(contents: string | TextContent[]): string {
  return typeof contents === "string" ? contents : contents.map((content) => content.text).join("");
}

/**
 * Converts user message contents into Anthropic user content.
 *
 * Text-only messages keep today's plain-string wire shape; messages
 * carrying file parts become a content block array.
 */
function userContentFrom(
  contents: string | (TextContent | FileContent)[],
): string | Anthropic.ContentBlockParam[] {
  if (typeof contents === "string") {
    return contents;
  }

  if (contents.every((content): content is TextContent => "text" in content)) {
    return textFrom(contents);
  }

  return contents.map((content) =>
    "file" in content ? fileBlockFrom(content.file) : { type: "text" as const, text: content.text },
  );
}

/** Image media types accepted by the Anthropic API (base64 and URL). */
const ANTHROPIC_IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

/**
 * Converts a file content part into an Anthropic image or document block.
 *
 * Images map to `image` blocks (limited to the four media types the API
 * accepts, regardless of source) and PDFs map to `document` blocks; any
 * other media type throws. URLs are passed through, never fetched.
 */
function fileBlockFrom(
  file: FileContent["file"],
): Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam {
  const source = fileSourceFrom(file);

  if (file.mimeType.startsWith("image/")) {
    const mediaType = ANTHROPIC_IMAGE_MEDIA_TYPES.find((type) => type === file.mimeType);
    if (!mediaType) {
      throw new RangeError(`Anthropic adapter does not support images of type "${file.mimeType}"`);
    }

    if (source.kind === "url") {
      return { type: "image", source: { type: "url", url: source.url } };
    }
    return {
      type: "image",
      source: { type: "base64", media_type: mediaType, data: source.data },
    };
  }

  if (file.mimeType === "application/pdf") {
    return source.kind === "data"
      ? {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: source.data,
          },
        }
      : { type: "document", source: { type: "url", url: source.url } };
  }

  throw new RangeError(
    `Anthropic adapter does not support file content of type "${file.mimeType}"`,
  );
}

/**
 * Serializes a tool execution result into the string content Anthropic's
 * `tool_result` block carries. Errors take precedence over output, and
 * non-string payloads are JSON-encoded.
 */
function toolOutputString(result: { output?: unknown; error?: unknown }): string {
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

/**
 * Converts Huuma {@link Tool}s into Anthropic tool definitions.
 */
export function anthropicToolsFrom(tools: Tool<any>[]): Anthropic.Tool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.jsonSchema as Anthropic.Tool.InputSchema,
  }));
}
