/**
 * OpenAI Responses API model adapter for the Huuma AI model interface.
 *
 * @module
 */
import OpenAI, { type ClientOptions } from "openai";
import type { JSONSchema } from "@huuma/validate";
import type { BaseModel, ModelResult, ModelUsage } from "../../src/model/mod.ts";
import { dataUrlFrom, fileSourceFrom } from "../../src/model/mod.ts";
import type {
  FileContent,
  Message,
  ModelMessage,
  TextContent,
  ToolCallContent,
} from "../../src/mod.ts";
import type { Tool } from "../../src/tools/tool.ts";
import { deadlineFrom } from "../../src/model/deadline.ts";
import { modelToolCallsFrom, textFrom, toolOutputString } from "../shared.ts";

/** OpenAI model identifiers for the Responses API. */
export type OpenAIResponsesModels = OpenAI.ResponsesModel | (string & {});

/**
 * Additional Responses API request options, e.g. `reasoning` or `tool_choice`.
 *
 * What the adapter manages is omitted: the conversation is always sent in
 * full, so it can't also continue one that OpenAI stored.
 */
export type OpenAIResponsesRequestOptions = Omit<
  OpenAI.Responses.ResponseCreateParamsNonStreaming,
  | "input"
  | "instructions"
  | "model"
  | "stream"
  | "tools"
  | "previous_response_id"
  | "conversation"
  | "background"
>;

/**
 * Options passed to {@link OpenAIResponsesModel.generate} and
 * {@link OpenAIResponsesModel.stream}.
 */
export interface OpenAIResponsesGenerateOptions {
  /** The model identifier to use. */
  modelId: OpenAIResponsesModels;

  /** Conversation history. */
  messages: Message[];

  /** Optional system prompt, sent as the request's `instructions`. */
  system?: string;

  /** Tools available to the model. */
  tools?: Tool<any>[];

  /**
   * Additional Responses API options. `store` defaults to `false`: OpenAI
   * keeps nothing of the conversation.
   */
  options?: OpenAIResponsesRequestOptions;

  /**
   * Cancels the request. Aborting rejects the pending call and, for
   * streams, ends iteration with the abort error.
   */
  signal?: AbortSignal;

  /**
   * Deadline for the call in milliseconds: the total duration of the call,
   * including — for streams — the full body. It behaves as
   * `OpenAIGenerateOptions.timeout` does, the SDK's own per-request timeout
   * (10 minutes by default) included.
   */
  timeout?: number;
}

/**
 * One item of a response, stored in order in `thinkingMeta.blocks`.
 *
 * OpenAI expects a response's items back as they were: its encrypted
 * reasoning, and in the same order. A model message has no place for that,
 * so these say how its text and tool calls were arranged; they don't repeat
 * them. `provider` tells them from other providers' blocks in a conversation
 * that switches between them.
 */
export type OpenAIResponseBlockMeta =
  | {
      type: "reasoning";
      provider: "openai";
      id: string;
      summary: { type: "summary_text"; text: string }[];
      encrypted_content: string;
    }
  | {
      type: "message";
      provider: "openai";
      id: string;
      /** How much of the message's text, after that of earlier blocks, is this item's. */
      length: number;
      phase?: "commentary" | "final_answer";
    }
  | { type: "function_call"; provider: "openai"; id?: string; call_id: string };

/**
 * Wrapper around the official OpenAI SDK's Responses API providing a unified
 * {@link BaseModel} interface.
 *
 * Unlike Chat Completions, it lets reasoning models call tools while they
 * reason. Their reasoning comes back encrypted in `thinkingMeta.blocks` and
 * is sent again with the history, so a model goes on from it after a tool
 * call. Callers that merge streamed chunks into one message must therefore
 * concatenate the chunks' blocks, as they do their text and tool calls.
 *
 * Encrypted reasoning belongs to the OpenAI organization it was made for:
 * don't replay it with another organization's API key.
 */
export class OpenAIResponsesModel implements BaseModel<OpenAIResponsesModels> {
  #client: OpenAI;

  /**
   * Create a new OpenAI Responses model adapter.
   *
   * @param options Optional OpenAI client configuration.
   */
  constructor(options: ClientOptions = {}) {
    this.#client = new OpenAI(options);
  }

  /**
   * Sends a single non-streaming request.
   *
   * @param options Generation options including model ID, messages, and optional tools.
   * @returns A normalized {@link ModelResult}.
   */
  async generate({
    signal,
    timeout,
    ...args
  }: OpenAIResponsesGenerateOptions): Promise<ModelResult<OpenAIResponsesModels>> {
    const deadline = deadlineFrom({ signal, timeout });
    try {
      const response = await this.#client.responses.create(
        { ...requestFrom(args), stream: false },
        { signal: deadline.signal },
      );
      if (response.status === "failed" || response.error) {
        throw failureFrom(response);
      }

      return {
        modelId: args.modelId,
        messages: [openAIResponsesModelMessageFrom(response.output)],
        usage: usageFrom(response.usage),
      };
    } catch (error) {
      throw deadline.errorFrom(error);
    } finally {
      deadline.clear();
    }
  }

  /**
   * Sends a streaming request.
   *
   * Text arrives in deltas, tool calls once they are complete. The stream
   * ends with a usage-only {@link ModelResult} (empty `messages`) carrying
   * the token usage of the whole call.
   *
   * @param options Generation options including model ID, messages, and optional tools.
   * @returns An async generator yielding normalized {@link ModelResult} chunks.
   */
  async stream({
    signal,
    timeout,
    ...args
  }: OpenAIResponsesGenerateOptions): Promise<AsyncGenerator<ModelResult<OpenAIResponsesModels>>> {
    const deadline = deadlineFrom({ signal, timeout });
    try {
      const stream = await this.#client.responses.create(
        { ...requestFrom(args), stream: true },
        { signal: deadline.signal },
      );
      return deadline.guard(streamResponse(stream, args.modelId));
    } catch (error) {
      deadline.clear();
      throw deadline.errorFrom(error);
    }
  }
}

function requestFrom({
  modelId,
  messages,
  tools,
  system,
  options,
}: Omit<OpenAIResponsesGenerateOptions, "signal" | "timeout">): Omit<
  OpenAI.Responses.ResponseCreateParamsNonStreaming,
  "stream"
> {
  return {
    // Without storing, reasoning comes back encrypted by default. Asking for it
    // with `include: ["reasoning.encrypted_content"]` is legacy:
    // https://developers.openai.com/api/docs/guides/reasoning
    store: false,
    ...options,
    model: modelId,
    instructions: system || undefined,
    input: openAIResponsesInputFrom(messages),
    tools: tools?.length ? openAIResponsesToolsFrom(tools) : undefined,
  };
}

/**
 * Converts Huuma {@link Message}s into Responses API `input` items.
 *
 * A model message that this adapter returned is replayed item by item, its
 * reasoning included. One that was changed since, so that its text or tool
 * calls no longer fit its blocks, or that another provider made is sent
 * without reasoning.
 */
export function openAIResponsesInputFrom(
  messages: Message[],
): OpenAI.Responses.ResponseInputItem[] {
  const items: OpenAI.Responses.ResponseInputItem[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      items.push({ type: "message", role: "system", content: textFrom(message.contents) });
    } else if (message.role === "user") {
      items.push({ type: "message", role: "user", content: userContentFrom(message.contents) });
    } else if (message.role === "model") {
      items.push(...(replayedItemsFrom(message) ?? plainItemsFrom(message)));
    } else if (message.role === "tool") {
      for (const content of message.contents) {
        if (!("toolResult" in content)) continue;
        const { id, result, files } = content.toolResult;
        const text = toolOutputString(result);
        items.push({
          type: "function_call_output",
          call_id: id,
          output: files?.length
            ? [
                ...(text ? [{ type: "input_text" as const, text }] : []),
                ...files.map((file) => filePartFrom(file.file)),
              ]
            : text,
        });
      }
    }
  }

  return items;
}

/** The items of a response as OpenAI sent them, or `undefined` if they can't be told. */
function replayedItemsFrom(
  message: ModelMessage,
): OpenAI.Responses.ResponseInputItem[] | undefined {
  const stored = message.thinkingMeta?.blocks;
  const blocks = Array.isArray(stored) ? stored.filter(isResponseBlockMeta) : [];
  if (!blocks.length) return undefined;

  const text = modelTextFrom(message);
  const calls = new Map(modelToolCallsFrom(message).map((call) => [call.id, call]));
  const items: OpenAI.Responses.ResponseInputItem[] = [];
  let at = 0;

  for (const block of blocks) {
    if (block.type === "reasoning") {
      const { id, summary, encrypted_content } = block;
      items.push({ type: "reasoning", id, summary, encrypted_content });
    } else if (block.type === "message") {
      items.push({
        type: "message",
        role: "assistant",
        id: block.id,
        status: "completed",
        content: [
          { type: "output_text", text: text.slice(at, at + block.length), annotations: [] },
        ],
        ...(block.phase && { phase: block.phase }),
      });
      at += block.length;
    } else {
      const call = calls.get(block.call_id);
      if (!call) return undefined;
      calls.delete(block.call_id);
      items.push({ ...functionCallFrom(call), ...(block.id && { id: block.id }) });
    }
  }
  if (at !== text.length || calls.size) return undefined;

  // A response cut off while reasoning: OpenAI refuses reasoning that
  // nothing follows.
  while (items.at(-1)?.type === "reasoning") items.pop();
  return items;
}

function plainItemsFrom(message: ModelMessage): OpenAI.Responses.ResponseInputItem[] {
  const text = modelTextFrom(message);
  return [
    ...(text ? [{ type: "message" as const, role: "assistant" as const, content: text }] : []),
    ...modelToolCallsFrom(message).map(functionCallFrom),
  ];
}

function functionCallFrom(
  call: ToolCallContent["toolCall"],
): OpenAI.Responses.ResponseFunctionToolCall {
  return {
    type: "function_call",
    call_id: call.id,
    name: call.name,
    arguments: JSON.stringify(call.props ?? {}),
  };
}

function modelTextFrom(message: ModelMessage): string {
  return textFrom(message.contents.filter((part): part is TextContent => "text" in part));
}

function isResponseBlockMeta(block: unknown): block is OpenAIResponseBlockMeta {
  if (typeof block !== "object" || block === null) return false;
  const candidate = block as Record<string, unknown>;
  if (candidate.provider !== "openai") return false;
  switch (candidate.type) {
    case "reasoning":
      return (
        typeof candidate.id === "string" &&
        Array.isArray(candidate.summary) &&
        typeof candidate.encrypted_content === "string"
      );
    case "message":
      return typeof candidate.id === "string" && typeof candidate.length === "number";
    case "function_call":
      return typeof candidate.call_id === "string";
    default:
      return false;
  }
}

/** Converts the output items of a response into one Huuma {@link ModelMessage}. */
export function openAIResponsesModelMessageFrom(
  output: OpenAI.Responses.ResponseOutputItem[],
): ModelMessage {
  const result: ModelMessage = { role: "model", contents: [], toolCalls: [] };
  const blocks: OpenAIResponseBlockMeta[] = [];
  const summaries: string[] = [];

  for (const item of output) {
    const text = item.type === "message" ? outputTextFrom(item) : "";
    if (text) {
      result.contents.push({ text });
    }
    if (item.type === "reasoning") {
      summaries.push(...item.summary.map((part) => part.text));
    }
    if (item.type === "function_call") {
      const toolCall = toolCallFrom(item);
      result.contents.push({ toolCall });
      result.toolCalls.push(toolCall);
    }
    const block = blockFrom(item);
    if (block) {
      blocks.push(block);
    }
  }

  if (summaries.length) {
    result.thinking = summaries.join("\n\n");
  }
  if (blocks.length) {
    result.thinkingMeta = { blocks };
  }
  return result;
}

/** What `thinkingMeta.blocks` keeps of an output item. */
function blockFrom(item: OpenAI.Responses.ResponseOutputItem): OpenAIResponseBlockMeta | undefined {
  if (item.type === "reasoning" && item.encrypted_content) {
    return {
      type: "reasoning",
      provider: "openai",
      id: item.id,
      summary: item.summary,
      encrypted_content: item.encrypted_content,
    };
  }
  if (item.type === "message") {
    const { length } = outputTextFrom(item);
    if (!length) return undefined;
    return {
      type: "message",
      provider: "openai",
      id: item.id,
      length,
      ...(item.phase && { phase: item.phase }),
    };
  }
  if (item.type === "function_call") {
    return {
      type: "function_call",
      provider: "openai",
      ...(item.id && { id: item.id }),
      call_id: item.call_id,
    };
  }
  return undefined;
}

/** The text of a message, a refusal's explanation included. */
function outputTextFrom(item: OpenAI.Responses.ResponseOutputMessage): string {
  return item.content.map((part) => (part.type === "refusal" ? part.refusal : part.text)).join("");
}

/**
 * Malformed arguments, e.g. of a call cut off by `max_output_tokens`, throw,
 * so the tool is never called with silently emptied props.
 */
function toolCallFrom(
  item: OpenAI.Responses.ResponseFunctionToolCall,
): ToolCallContent["toolCall"] {
  let props: JSONSchema;
  try {
    props = item.arguments ? JSON.parse(item.arguments) : {};
  } catch (error) {
    throw new Error(`OpenAI returned malformed arguments for tool "${item.name}"`, {
      cause: error,
    });
  }
  return { id: item.call_id, name: item.name, props };
}

async function* streamResponse<T extends string>(
  stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
  modelId: T,
): AsyncGenerator<ModelResult<T>> {
  const chunk = (message: Partial<ModelMessage>): ModelResult<T> => ({
    modelId,
    messages: [{ role: "model", contents: [], toolCalls: [], ...message }],
  });
  let ended = false;
  let usage: ModelUsage | undefined;
  let summarized = false;

  for await (const event of stream) {
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (event.delta) yield chunk({ contents: [{ text: event.delta }] });
        break;
      case "response.reasoning_summary_part.added":
        if (summarized) yield chunk({ thinking: "\n\n" });
        summarized = true;
        break;
      case "response.reasoning_summary_text.delta":
        if (event.delta) yield chunk({ thinking: event.delta });
        break;
      case "response.output_item.done": {
        const block = blockFrom(event.item);
        const toolCall = event.item.type === "function_call" ? toolCallFrom(event.item) : undefined;
        if (block || toolCall) {
          yield chunk({
            ...(toolCall && { contents: [{ toolCall }], toolCalls: [toolCall] }),
            ...(block && { thinkingMeta: { blocks: [block] } }),
          });
        }
        break;
      }
      case "response.completed":
      case "response.incomplete":
        ended = true;
        usage = usageFrom(event.response.usage);
        break;
      case "response.failed":
        throw failureFrom(event.response);
      case "error":
        throw new Error(event.message || "The OpenAI stream failed");
    }
  }

  if (!ended) {
    throw new Error("The OpenAI stream ended before the response was complete");
  }
  if (usage) {
    yield { modelId, messages: [], usage };
  }
}

function failureFrom(response: OpenAI.Responses.Response): Error {
  return new Error(response.error?.message || "The OpenAI response failed");
}

function usageFrom(usage: OpenAI.Responses.ResponseUsage | undefined): ModelUsage | undefined {
  if (!usage) {
    return undefined;
  }

  const result: ModelUsage = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
  };

  const cachedTokens = usage.input_tokens_details?.cached_tokens;
  if (cachedTokens !== undefined) {
    result.cacheReadInputTokens = cachedTokens;
  }

  const cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens;
  if (cacheWriteTokens !== undefined) {
    result.cacheWriteInputTokens = cacheWriteTokens;
  }

  const reasoningTokens = usage.output_tokens_details?.reasoning_tokens;
  if (reasoningTokens !== undefined) {
    result.thinkingTokens = reasoningTokens;
  }

  return result;
}

function userContentFrom(
  contents: string | (TextContent | FileContent)[],
): string | OpenAI.Responses.ResponseInputContent[] {
  if (typeof contents === "string") {
    return contents;
  }

  if (contents.every((content): content is TextContent => "text" in content)) {
    return textFrom(contents);
  }

  return contents.map((content) =>
    "file" in content
      ? filePartFrom(content.file)
      : { type: "input_text" as const, text: content.text },
  );
}

/**
 * Converts a file content part into a Responses API input part: images and
 * PDFs, both as data or by URL. Any other media type throws.
 */
function filePartFrom(
  file: FileContent["file"],
): OpenAI.Responses.ResponseInputImage | OpenAI.Responses.ResponseInputFile {
  const source = fileSourceFrom(file);

  if (file.mimeType.startsWith("image/")) {
    return {
      type: "input_image",
      detail: "auto",
      image_url: source.kind === "url" ? source.url : dataUrlFrom(file),
    };
  }

  if (file.mimeType === "application/pdf") {
    // A filename only goes with data: by URL, the URL names the file.
    return source.kind === "url"
      ? { type: "input_file", file_url: source.url }
      : {
          type: "input_file",
          filename: file.name ?? "file.pdf",
          file_data: dataUrlFrom(file),
        };
  }

  throw new RangeError(
    `OpenAI Responses adapter does not support file content of type "${file.mimeType}"`,
  );
}

/**
 * Converts Huuma {@link Tool}s into Responses API function tools.
 *
 * Not strict, as in Chat Completions: strict mode, the Responses API's
 * default, refuses schemas with optional properties.
 */
export function openAIResponsesToolsFrom(tools: Tool<any>[]): OpenAI.Responses.FunctionTool[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.jsonSchema as Record<string, unknown>,
    strict: false,
  }));
}

/**
 * Factory function that creates an {@link OpenAIResponsesModel}.
 *
 * @param options Optional OpenAI client options, including `apiKey`.
 * @returns A configured {@link OpenAIResponsesModel} instance.
 *
 * @example
 * ```typescript
 * const model = openaiResponses({ apiKey: process.env.OPENAI_API_KEY });
 * const result = await model.generate({
 *   modelId: "gpt-5.5",
 *   messages: [{ role: "user", contents: "Hello!" }],
 *   options: { reasoning: { effort: "high" } },
 * });
 * ```
 */
export function openaiResponses(options?: ClientOptions): OpenAIResponsesModel {
  return new OpenAIResponsesModel(options);
}
