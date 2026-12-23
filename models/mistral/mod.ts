/**
 * Mistral model adapter for the Huuma AI model interface.
 *
 * @example
 * ```typescript
 * import { mistral } from "@huuma/ai/models/mistral";
 *
 * const model = mistral({ apiKey: process.env.MISTRAL_API_KEY });
 * const result = await model.generate({
 *   modelId: "mistral-large-latest",
 *   messages: [{ role: "user", contents: "Hello!" }],
 * });
 * ```
 *
 * @module
 */
import { Mistral } from "@mistralai/mistralai";
import type { SDKOptions } from "@mistralai/mistralai";
import type {
  AssistantMessage,
  ChatCompletionRequest,
  ChatCompletionStreamRequest,
  CompletionChunk,
  CompletionEvent,
  ContentChunk,
  DeltaMessage,
  SystemMessage as MistralSystemMessage,
  ThinkChunk,
  Tool as MistralTool,
  ToolMessage as MistralToolMessage,
  UsageInfo,
  UserMessage as MistralUserMessage,
} from "@mistralai/mistralai/models/components";
import type { BaseModel, ModelResult, ModelUsage } from "../../src/model/mod.ts";
import { dataUrlFrom, fileSourceFrom, toolFilesLabel } from "../../src/model/mod.ts";
import type {
  FileContent,
  Message,
  ModelMessage,
  TextContent,
  ToolCallContent,
  ToolResultContent,
} from "../../src/mod.ts";
// Tool instances are accepted structurally via ToolLike.
import type { JSONSchema, Schema } from "@huuma/validate";
import { deadlineFrom } from "../../src/model/deadline.ts";

type Mistral_Large_Latest = "mistral-large-latest";
type Mistral_Medium_Latest = "mistral-medium-latest";
type Mistral_Small_Latest = "mistral-small-latest";
type Mistral_Tiny_Latest = "mistral-tiny-latest";
type Pixtral_Large_Latest = "pixtral-large-latest";
type Pixtral_12B_Latest = "pixtral-12b-latest";
type Ministral_3B_Latest = "ministral-3b-latest";
type Ministral_8B_Latest = "ministral-8b-latest";
type Open_Mistral_Nemo = "open-mistral-nemo";
type Codestral_Latest = "codestral-latest";
type Open_Codestral_Mamba = "open-codestral-mamba";
type Devstral_Latest = "devstral-latest";

/**
 * Mistral chat model identifiers.
 *
 * Known aliases are listed for autocompletion, while the open string branch
 * keeps the wrapper usable with newly released models.
 */
export type MistralModels =
  | Mistral_Large_Latest
  | Mistral_Medium_Latest
  | Mistral_Small_Latest
  | Mistral_Tiny_Latest
  | Pixtral_Large_Latest
  | Pixtral_12B_Latest
  | Ministral_3B_Latest
  | Ministral_8B_Latest
  | Open_Mistral_Nemo
  | Codestral_Latest
  | Open_Codestral_Mamba
  | Devstral_Latest
  | (string & {});

/**
 * Additional Mistral chat completion request options.
 *
 * `messages`, `model`, `stream`, and `tools` are managed by the adapter. `n`
 * is omitted because the adapter only maps the first choice; allowing it would
 * silently drop the additional completions.
 */
export type MistralRequestOptions = Omit<
  ChatCompletionRequest,
  "messages" | "model" | "stream" | "tools" | "n"
>;

/**
 * Options passed to {@link MistralModel.generate} and
 * {@link MistralModel.stream}.
 */
export interface MistralGenerateOptions {
  /** The model identifier to use. */
  modelId: MistralModels;

  /** Conversation history. */
  messages: Message[];

  /** Optional system prompt prepended to the message list. */
  system?: string;

  /** Tools available to the model. */
  tools?: ToolLike[];

  /** Additional Mistral chat completion options. */
  options?: MistralRequestOptions;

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
   */
  timeout?: number;
}

/**
 * Minimal tool shape accepted by the adapter.
 *
 * `jsonSchema` is the cached JSON Schema accessor present on Tool
 * instances; structural tools without it fall back to converting `input`
 * on every call.
 */
type ToolLike = {
  name: string;
  description: string;
  input: Schema<unknown>;
  jsonSchema?: JSONSchema;
};

/**
 * Per-block thinking metadata stored in `thinkingMeta.blocks`.
 *
 * Mistral reasoning models (and hosted third-party reasoning models such as
 * DeepSeek and GLM) return thinking as `type: "thinking"` content chunks that
 * may carry an optional replay `signature`.
 */
export type MistralThinkingBlockMeta = {
  type: "thinking";
  thinking: string;
  signature?: string;
};

/**
 * Wrapper around the official Mistral SDK providing a unified
 * {@link BaseModel} interface.
 */
export class MistralModel implements BaseModel<MistralModels> {
  #client: Mistral;

  /**
   * Create a new Mistral model adapter.
   *
   * @param options Optional Mistral client configuration.
   */
  constructor(options: SDKOptions = {}) {
    this.#client = new Mistral(options);
  }

  /**
   * Sends a single non-streaming chat completion request.
   *
   * @param options Generation options including model ID, messages, and optional tools.
   * @returns A normalized {@link ModelResult}.
   */
  async generate({
    modelId,
    messages,
    tools,
    system,
    options,
    signal,
    timeout,
  }: MistralGenerateOptions): Promise<ModelResult<MistralModels>> {
    const deadline = deadlineFrom({ signal, timeout });
    try {
      const response = await this.#client.chat.complete(
        {
          ...options,
          model: modelId,
          messages: mistralMessagesFrom(messages, system),
          tools: tools?.length ? mistralToolsFrom(tools) : undefined,
          stream: false,
        } as ChatCompletionRequest,
        { signal: deadline.signal },
      );

      const choice = response.choices[0];
      if (!choice) {
        throw new Error("No choices returned from Mistral");
      }

      return {
        modelId,
        messages: [modelMessageFrom(choice.message)],
        usage: mistralUsageFrom(response.usage),
      };
    } catch (error) {
      throw deadline.errorFrom(error);
    } finally {
      deadline.clear();
    }
  }

  /**
   * Sends a streaming chat completion request.
   *
   * The stream yields incremental {@link ModelResult} chunks with text and
   * thinking deltas and completed tool calls. If the provider reports usage
   * on a final chunk, a usage-only result is emitted at the end.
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
  }: MistralGenerateOptions): Promise<AsyncGenerator<ModelResult<MistralModels>>> {
    const deadline = deadlineFrom({ signal, timeout });
    try {
      const stream = await this.#client.chat.stream(
        {
          ...options,
          model: modelId,
          messages: mistralMessagesFrom(messages, system),
          tools: tools?.length ? mistralToolsFrom(tools) : undefined,
          stream: true,
        } as ChatCompletionStreamRequest,
        { signal: deadline.signal },
      );

      return deadline.guard(streamCompletions(stream, modelId));
    } catch (error) {
      deadline.clear();
      throw deadline.errorFrom(error);
    }
  }
}

/**
 * Converts Huuma {@link Message}s into the format expected by the
 * Mistral chat completions API.
 *
 * A top-level `system` prompt is sent as the first `role: "system"` message.
 * Existing system messages in the history keep their role. Thinking captured
 * on model messages (`thinking` and optional `thinkingMeta` signatures) is
 * round-tripped as `type: "thinking"` content chunks so reasoning models
 * (including hosted DeepSeek and GLM models) keep reasoning state across
 * tool-call iterations.
 */
export function mistralMessagesFrom(
  messages: Message[],
  system?: string,
): ChatCompletionRequest["messages"] {
  const result: ChatCompletionRequest["messages"] = [];

  if (system) {
    result.push({ role: "system", content: system });
  }

  // Tool result files awaiting delivery via a synthetic user message
  // (ADR 0004). Mistral chat templates enforce role alternation, so the
  // chunks fold into a directly-following user message when one exists
  // and only otherwise become their own message.
  let pendingFileChunks: ContentChunk[] = [];

  for (const message of messages) {
    if (pendingFileChunks.length > 0 && message.role !== "user") {
      result.push({ role: "user", content: pendingFileChunks });
      pendingFileChunks = [];
    }

    if (message.role === "system") {
      result.push({
        role: "system",
        content: textFrom(message.contents),
      } as MistralSystemMessage);
    } else if (message.role === "user") {
      const content = userContentFrom(message.contents);
      if (pendingFileChunks.length > 0) {
        result.push({
          role: "user",
          content: [
            ...pendingFileChunks,
            ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
          ],
        });
        pendingFileChunks = [];
      } else {
        result.push({ role: "user", content } as MistralUserMessage);
      }
    } else if (message.role === "model") {
      const textParts = message.contents.filter((c): c is TextContent => "text" in c);
      const text = textParts.length > 0 ? textParts.map((c) => c.text).join("") : null;
      const thinkingChunks = mistralThinkingChunksFrom(message);
      const toolCalls = modelToolCallsFrom(message).map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.props),
        },
      }));

      // Skip fully empty assistant messages. Mistral rejects a message
      // with neither `content` nor `tool_calls`.
      if (text === null && thinkingChunks.length === 0 && toolCalls.length === 0) {
        continue;
      }

      const assistantMessage: AssistantMessage = {
        role: "assistant",
      };
      if (thinkingChunks.length > 0) {
        const chunks: ContentChunk[] = [...thinkingChunks];
        if (text !== null) {
          chunks.push({ type: "text", text });
        }
        assistantMessage.content = chunks;
      } else if (text !== null) {
        assistantMessage.content = text;
      }
      if (toolCalls.length > 0) {
        assistantMessage.toolCalls = toolCalls;
      }
      result.push(assistantMessage as AssistantMessage & { role: "assistant" });
    } else if (message.role === "tool") {
      // `ToolMessage.content` is typed to accept chunks, but model support
      // is unverified — typed-but-ignored content would be silent data
      // loss, so files ride a synthetic user message after the tool
      // messages instead, wire-only (ADR 0004).
      for (const content of message.contents) {
        if ("toolResult" in content) {
          const { id, name, result: toolResult, files } = content.toolResult;
          result.push({
            role: "tool",
            content: toolOutputString(toolResult),
            toolCallId: id,
            name,
          } as MistralToolMessage);
          if (files?.length) {
            pendingFileChunks.push(
              { type: "text", text: toolFilesLabel(name, id) },
              ...files.map((file) => fileChunkFrom(file.file)),
            );
          }
        }
      }
    }
  }

  if (pendingFileChunks.length > 0) {
    result.push({ role: "user", content: pendingFileChunks });
  }

  return result;
}

/**
 * Converts Huuma {@link Tool}s into Mistral function-tool definitions.
 */
export function mistralToolsFrom(tools: ToolLike[]): MistralTool[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: (tool.jsonSchema ?? tool.input.jsonSchema()) as Record<string, unknown>,
    },
  }));
}

/**
 * Maps Mistral {@link UsageInfo} to the normalized {@link ModelUsage}.
 */
export function mistralUsageFrom(usage: UsageInfo | null | undefined): ModelUsage | undefined {
  if (!usage) {
    return undefined;
  }

  const result: ModelUsage = {};

  if (usage.promptTokens !== undefined) {
    result.inputTokens = usage.promptTokens;
  }
  if (usage.completionTokens !== undefined) {
    result.outputTokens = usage.completionTokens;
  }
  if (usage.totalTokens !== undefined) {
    result.totalTokens = usage.totalTokens;
  }
  if (usage.promptTokensDetails?.cachedTokens !== undefined) {
    result.cacheReadInputTokens = usage.promptTokensDetails.cachedTokens;
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Factory function that creates a {@link MistralModel}.
 *
 * @param options Optional Mistral client options, including `apiKey`.
 * @returns A configured {@link MistralModel} instance.
 *
 * @example
 * ```typescript
 * const model = mistral({ apiKey: process.env.MISTRAL_API_KEY });
 * ```
 */
export function mistral(options: SDKOptions = {}): MistralModel {
  return new MistralModel(options);
}

function modelMessageFrom(message: AssistantMessage | undefined): ModelMessage {
  const result: ModelMessage = {
    role: "model",
    contents: [],
    toolCalls: [],
  };

  if (!message) {
    return result;
  }

  if (typeof message.content === "string" && message.content) {
    result.contents.push({ text: message.content });
  } else if (Array.isArray(message.content)) {
    const thinkingBlocks: MistralThinkingBlockMeta[] = [];
    let hasSignature = false;

    for (const chunk of message.content) {
      if (isThinkChunk(chunk)) {
        const thinkingText = thinkingTextFrom(chunk);
        if (thinkingText) {
          result.thinking = (result.thinking ?? "") + thinkingText;
        }
        const signature =
          typeof chunk.signature === "string" && chunk.signature ? chunk.signature : undefined;
        if (signature) {
          hasSignature = true;
        }
        if (thinkingText || signature) {
          thinkingBlocks.push({
            type: "thinking",
            thinking: thinkingText,
            ...(signature ? { signature } : {}),
          });
        }
      } else if (isTextChunk(chunk) && chunk.text) {
        result.contents.push({ text: chunk.text });
      }
    }

    if (hasSignature) {
      result.thinkingMeta = { blocks: thinkingBlocks };
    }
  }

  if (message.toolCalls) {
    for (const toolCall of message.toolCalls) {
      if (toolCall.type !== undefined && toolCall.type !== "function") {
        continue;
      }

      const mappedToolCall: ToolCallContent["toolCall"] = {
        id: toolCall.id ?? "",
        name: toolCall.function.name,
        props: parseToolArguments(toolCall.function.arguments),
      };
      result.toolCalls.push(mappedToolCall);
      result.contents.push({ toolCall: mappedToolCall });
    }
  }

  return result;
}

interface PendingToolCall {
  id: string;
  name: string;
  argumentsJSON: string;
}

interface ThinkingStreamState {
  pendingText: string;
  unsignedBlocks: MistralThinkingBlockMeta[];
  seenSignature: boolean;
}

async function* streamCompletions(
  stream: AsyncIterable<CompletionEvent>,
  modelId: MistralModels,
): AsyncGenerator<ModelResult<MistralModels>> {
  const pendingToolCalls: Record<number, PendingToolCall> = {};
  const seenToolCallIndexes = new Set<number>();
  const thinkingState: ThinkingStreamState = {
    pendingText: "",
    unsignedBlocks: [],
    seenSignature: false,
  };
  let maxSeenToolCallIndex = -1;
  let usage: ModelUsage | undefined;

  for await (const event of stream) {
    const chunk: CompletionChunk = event.data;

    if (chunk.usage) {
      usage = mistralUsageFrom(chunk.usage);
    }

    const choice = chunk.choices[0];
    if (!choice) {
      continue;
    }

    const message = modelMessageFromDelta(choice.delta, thinkingState);
    if (isPopulatedModelMessage(message)) {
      yield { modelId, messages: [message] };
    }

    const toolCallDeltas = choice.delta.toolCalls ?? [];
    if (toolCallDeltas.length > 0) {
      const flushed = flushPendingThinking(thinkingState);
      if (flushed) {
        yield {
          modelId,
          messages: [
            {
              role: "model",
              contents: [],
              toolCalls: [],
              thinkingMeta: { blocks: [flushed] },
            },
          ],
        };
      }
    }
    const currentIndexes = toolCallDeltas.map((tc) => tc.index ?? 0);

    // Update pending calls first so we do not lose deltas that complete a
    // previous call in the same chunk that also starts a new one.
    for (const toolCallDelta of toolCallDeltas) {
      if (toolCallDelta.type !== undefined && toolCallDelta.type !== "function") {
        continue;
      }

      const index = toolCallDelta.index ?? 0;
      seenToolCallIndexes.add(index);
      pendingToolCalls[index] ??= { id: "", name: "", argumentsJSON: "" };
      const pending = pendingToolCalls[index];

      // The Mistral SDK defaults missing tool-call ids to the string "null"
      // in stream deltas; preserve the first real id we receive.
      if (toolCallDelta.id && pending.id === "") {
        pending.id = toolCallDelta.id;
      }
      if (toolCallDelta.function?.name) {
        pending.name = toolCallDelta.function.name;
      }
      if (typeof toolCallDelta.function?.arguments === "string") {
        pending.argumentsJSON += toolCallDelta.function.arguments;
      }
    }

    // A newly seen index higher than the previous maximum means earlier
    // pending tool calls are complete.
    const newHigherIndex = currentIndexes.find((idx) => idx > maxSeenToolCallIndex);
    if (newHigherIndex !== undefined) {
      yield* flushPendingToolCalls(pendingToolCalls, modelId, newHigherIndex);
      maxSeenToolCallIndex = newHigherIndex;
    }

    maxSeenToolCallIndex = Math.max(maxSeenToolCallIndex, ...currentIndexes);

    if (choice.finishReason) {
      yield* flushPendingToolCalls(pendingToolCalls, modelId);
    }
  }

  const trailingThinking = flushPendingThinking(thinkingState);
  if (trailingThinking) {
    yield {
      modelId,
      messages: [
        {
          role: "model",
          contents: [],
          toolCalls: [],
          thinkingMeta: { blocks: [trailingThinking] },
        },
      ],
    };
  }

  yield* flushPendingToolCalls(pendingToolCalls, modelId);

  if (usage) {
    yield { modelId, messages: [], usage };
  }
}

function* flushPendingToolCalls(
  pendingToolCalls: Record<number, PendingToolCall>,
  modelId: MistralModels,
  beforeIndex = Infinity,
): Generator<ModelResult<MistralModels>> {
  const indexes = Object.keys(pendingToolCalls)
    .map(Number)
    .filter((index) => index < beforeIndex)
    .sort((a, b) => a - b);

  for (const index of indexes) {
    const pending = pendingToolCalls[index];
    delete pendingToolCalls[index];

    const toolCall: ToolCallContent["toolCall"] = {
      id: pending.id,
      name: pending.name,
      props: parseToolArguments(pending.argumentsJSON),
    };
    yield {
      modelId,
      messages: [
        {
          role: "model",
          contents: [{ toolCall }],
          toolCalls: [toolCall],
        },
      ],
    };
  }
}

function modelMessageFromDelta(
  delta: DeltaMessage,
  thinkingState: ThinkingStreamState,
): ModelMessage {
  const message: ModelMessage = {
    role: "model",
    contents: [],
    toolCalls: [],
  };

  if (typeof delta.content === "string" && delta.content) {
    const flushed = flushPendingThinking(thinkingState);
    if (flushed) {
      message.thinkingMeta = { blocks: [flushed] };
    }
    message.contents.push({ text: delta.content });
  } else if (Array.isArray(delta.content)) {
    const blocks: MistralThinkingBlockMeta[] = [];

    for (const chunk of delta.content) {
      if (isThinkChunk(chunk)) {
        const thinkingText = thinkingTextFrom(chunk);
        if (thinkingText) {
          message.thinking = (message.thinking ?? "") + thinkingText;
          thinkingState.pendingText += thinkingText;
        }
        const signature =
          typeof chunk.signature === "string" && chunk.signature ? chunk.signature : undefined;
        if (signature) {
          thinkingState.seenSignature = true;
          if (thinkingState.unsignedBlocks.length > 0) {
            blocks.push(...thinkingState.unsignedBlocks);
            thinkingState.unsignedBlocks = [];
          }
          blocks.push({
            type: "thinking",
            thinking: thinkingState.pendingText,
            signature,
          });
          thinkingState.pendingText = "";
        } else if (chunk.closed) {
          const flushed = flushPendingThinking(thinkingState);
          if (flushed) {
            blocks.push(flushed);
          }
        }
      } else if (isTextChunk(chunk) && chunk.text) {
        const flushed = flushPendingThinking(thinkingState);
        if (flushed) {
          blocks.push(flushed);
        }
        message.contents.push({ text: chunk.text });
      }
    }

    if (blocks.length > 0) {
      message.thinkingMeta = { blocks };
    }
  }

  return message;
}

function flushPendingThinking(state: ThinkingStreamState): MistralThinkingBlockMeta | undefined {
  if (!state.pendingText) {
    return undefined;
  }
  const block: MistralThinkingBlockMeta = {
    type: "thinking",
    thinking: state.pendingText,
  };
  state.pendingText = "";
  if (state.seenSignature) {
    return block;
  }
  state.unsignedBlocks.push(block);
  return undefined;
}

function isPopulatedModelMessage(message: ModelMessage): boolean {
  return (
    message.contents.length > 0 ||
    message.toolCalls.length > 0 ||
    message.thinking !== undefined ||
    message.thinkingMeta !== undefined
  );
}

function modelToolCallsFrom(message: ModelMessage): ToolCallContent["toolCall"][] {
  if (message.toolCalls.length > 0) {
    return message.toolCalls;
  }

  return message.contents
    .filter((content): content is ToolCallContent => "toolCall" in content)
    .map((content) => content.toolCall);
}

function parseToolArguments(argumentsValue: unknown): JSONSchema {
  if (typeof argumentsValue === "string") {
    try {
      return argumentsValue ? JSON.parse(argumentsValue) : {};
    } catch {
      return {};
    }
  }
  if (typeof argumentsValue === "object" && argumentsValue !== null) {
    return argumentsValue as JSONSchema;
  }
  return {};
}

function textFrom(contents: string | TextContent[]): string {
  return typeof contents === "string" ? contents : contents.map((content) => content.text).join("");
}

/**
 * Converts user message contents into Mistral user content.
 *
 * Text-only messages keep today's plain-string wire shape; messages
 * carrying file parts become a content chunk array.
 */
function userContentFrom(
  contents: string | (TextContent | FileContent)[],
): string | ContentChunk[] {
  if (typeof contents === "string") {
    return contents;
  }

  if (contents.every((content): content is TextContent => "text" in content)) {
    return textFrom(contents);
  }

  return contents.map((content) =>
    "file" in content ? fileChunkFrom(content.file) : { type: "text" as const, text: content.text },
  );
}

/**
 * Converts a file content part into a Mistral content chunk.
 *
 * Images map to `image_url` chunks (URLs pass through, base64 becomes a
 * data URL), PDF URLs map to `document_url` chunks, and audio maps to
 * `input_audio` chunks (base64 or URL in the same string field). Base64
 * PDFs throw — `document_url` is URL-only and the Files-API signed-URL
 * flow is out of scope. Any other media type throws.
 */
function fileChunkFrom(file: FileContent["file"]): ContentChunk {
  const source = fileSourceFrom(file);

  if (file.mimeType.startsWith("image/")) {
    return {
      type: "image_url",
      imageUrl: source.kind === "url" ? source.url : dataUrlFrom(file),
    };
  }

  if (file.mimeType === "application/pdf") {
    if (source.kind === "data") {
      throw new RangeError("Mistral adapter does not support base64 PDFs; pass a URL instead");
    }
    return { type: "document_url", documentUrl: source.url };
  }

  if (file.mimeType.startsWith("audio/")) {
    return {
      type: "input_audio",
      inputAudio: source.kind === "data" ? source.data : source.url,
    };
  }

  throw new RangeError(`Mistral adapter does not support file content of type "${file.mimeType}"`);
}

/**
 * Serializes a tool execution result into the single string Mistral's
 * `role: "tool"` message requires. Errors take precedence over output,
 * and non-string payloads are JSON-encoded.
 */
function toolOutputString(result: ToolResultContent["toolResult"]["result"]): string {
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

interface TextChunk {
  type?: string;
  text: string;
}

function isTextChunk(chunk: unknown): chunk is TextChunk {
  return (
    typeof chunk === "object" &&
    chunk !== null &&
    "text" in chunk &&
    typeof (chunk as Record<string, unknown>).text === "string"
  );
}

function isThinkChunk(chunk: unknown): chunk is ThinkChunk & { type: "thinking" } {
  if (typeof chunk !== "object" || chunk === null) return false;
  const candidate = chunk as Record<string, unknown>;
  return candidate.type === "thinking" && Array.isArray(candidate.thinking);
}

function thinkingTextFrom(chunk: ThinkChunk): string {
  let text = "";
  for (const part of chunk.thinking) {
    if (isTextChunk(part) && part.text) {
      text += part.text;
    }
  }
  return text;
}

function isMistralThinkingBlockMeta(block: unknown): block is MistralThinkingBlockMeta {
  if (typeof block !== "object" || block === null) return false;
  const candidate = block as Record<string, unknown>;
  return (
    candidate.type === "thinking" &&
    typeof candidate.thinking === "string" &&
    (candidate.signature === undefined || typeof candidate.signature === "string") &&
    // Another provider's (e.g. Claude's) signatures are refused.
    candidate.provider === undefined
  );
}

function mistralThinkingChunksFrom(message: ModelMessage): (ThinkChunk & { type: "thinking" })[] {
  const blocks = message.thinkingMeta?.blocks;
  if (Array.isArray(blocks)) {
    const chunks: (ThinkChunk & { type: "thinking" })[] = [];
    for (const block of blocks) {
      if (!isMistralThinkingBlockMeta(block)) continue;
      if (!block.thinking && !block.signature) continue;
      const chunk: ThinkChunk & { type: "thinking" } = {
        type: "thinking",
        thinking: block.thinking ? [{ type: "text", text: block.thinking }] : [],
      };
      if (block.signature) {
        chunk.signature = block.signature;
      }
      chunks.push(chunk);
    }
    if (chunks.length > 0) {
      return chunks;
    }
  }

  const signature =
    typeof message.thinkingMeta?.signature === "string" && message.thinkingMeta.signature
      ? message.thinkingMeta.signature
      : undefined;

  if (message.thinking) {
    const chunk: ThinkChunk & { type: "thinking" } = {
      type: "thinking",
      thinking: [{ type: "text", text: message.thinking }],
    };
    if (signature) {
      chunk.signature = signature;
    }
    return [chunk];
  }

  if (signature) {
    return [{ type: "thinking", thinking: [], signature }];
  }

  return [];
}
