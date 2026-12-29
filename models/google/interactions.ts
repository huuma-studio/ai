/**
 * Google Gemini Interactions API model adapter for the Huuma AI model interface.
 *
 * @module
 */
import { GoogleGenAI, type HttpOptions, type Interactions } from "@google/genai";
import type { JSONSchema } from "@huuma/validate";
import {
  type BaseModel,
  type ModelResult,
  type ModelUsage,
  sumModelUsage,
} from "../../src/model/mod.ts";
import { fileSourceFrom } from "../../src/model/mod.ts";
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
import type { GeminiModels } from "./mod.ts";

/** Options for configuring the client of a {@link GoogleInteractionsModel}. */
export interface GoogleInteractionsOptions {
  /** Google API key. */
  apiKey: string;

  /** HTTP options of the client, e.g. `baseUrl`, `headers` or `fetch`. */
  httpOptions?: HttpOptions;
}

/**
 * Additional Interactions API request options, e.g. `generation_config` (with
 * `thinking_level`, `thinking_summaries` or `tool_choice`) or `cache_control`.
 *
 * What the adapter manages is omitted: the conversation is always sent in
 * full, so it can't also continue one that Google stored.
 */
export type GoogleInteractionsRequestOptions = Omit<
  Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
  | "input"
  | "model"
  | "stream"
  | "system_instruction"
  | "tools"
  | "previous_interaction_id"
  | "background"
  | "continuation_token"
>;

/**
 * Options passed to {@link GoogleInteractionsModel.generate} and
 * {@link GoogleInteractionsModel.stream}.
 */
export interface GoogleInteractionsGenerateOptions {
  /** The model identifier to use. */
  modelId: GeminiModels;

  /** Conversation history. */
  messages: Message[];

  /** Optional system prompt, sent as the request's `system_instruction`. */
  system?: string;

  /** Tools available to the model. */
  tools?: Tool<any>[];

  /**
   * Additional Interactions API options. `store` defaults to `false`: Google
   * keeps no copy of the conversation to continue from.
   */
  options?: GoogleInteractionsRequestOptions;

  /**
   * Cancels the request. Aborting rejects the pending call and, for
   * streams, ends iteration with the abort error. The server may keep
   * processing and billing the request.
   */
  signal?: AbortSignal;

  /**
   * Deadline for the call in milliseconds: the total duration of the call,
   * including — for streams — the full body. It behaves as
   * `GoogleGenAiGenerateOptions.timeout` does.
   */
  timeout?: number;
}

/**
 * One step of an interaction, stored in order in `thinkingMeta.blocks`.
 *
 * Google expects the model's steps back as they were: its thoughts with their
 * signatures, and in the same order. A model message has no place for that,
 * so these say how its text and tool calls were arranged; they don't repeat
 * them. `provider` tells them from other providers' blocks in a conversation
 * that switches between them.
 */
export type GoogleStepBlockMeta =
  /** A step that only Google reads, e.g. a thought, as it was received. */
  | { type: "step"; provider: "google"; step: Interactions.Step }
  | {
      type: "model_output";
      provider: "google";
      /** How much of the message's text, after that of earlier blocks, is this step's. */
      length: number;
    }
  | {
      type: "function_call";
      provider: "google";
      id: string;
      /** The call's own signature, if it came with one. */
      signature?: string;
    };

/**
 * Wrapper around the Interactions API of the official Google GenAI SDK
 * providing a unified {@link BaseModel} interface.
 *
 * It's the API Google recommends since June 2026; {@link GoogleGenAIModel}
 * calls its predecessor, `generateContent`. The model's thoughts come back
 * signed in `thinkingMeta.blocks` and are sent again with the history, so a
 * model goes on from them after a tool call. Callers that merge streamed
 * chunks into one message must therefore concatenate the chunks' blocks, as
 * they do their text and tool calls.
 */
export class GoogleInteractionsModel implements BaseModel<GeminiModels> {
  #client: GoogleGenAI;

  /**
   * Create a new Google Interactions model adapter.
   *
   * @param options Configuration including the Google API key.
   */
  constructor({ apiKey, httpOptions }: GoogleInteractionsOptions) {
    this.#client = new GoogleGenAI({ apiKey, ...(httpOptions && { httpOptions }) });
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
  }: GoogleInteractionsGenerateOptions): Promise<ModelResult<GeminiModels>> {
    const deadline = deadlineFrom({ signal, timeout });
    const transport = transportSignalFrom(deadline.signal);
    try {
      const interaction = await this.#client.interactions.create(
        { ...requestFrom(args), stream: false },
        { signal: transport.signal },
      );
      throwIfFailed(interaction.status, interaction.errors?.[0]?.message);

      const message = googleInteractionsModelMessageFrom(interaction.steps ?? []);
      if (!message.contents.length) throwIfCutOff(interaction.status);

      return {
        modelId: args.modelId,
        messages: [message],
        usage: usageFrom(interaction.usage),
      };
    } catch (error) {
      throw deadline.errorFrom(error);
    } finally {
      transport.release();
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
  }: GoogleInteractionsGenerateOptions): Promise<AsyncGenerator<ModelResult<GeminiModels>>> {
    const deadline = deadlineFrom({ signal, timeout });
    const transport = transportSignalFrom(deadline.signal);
    try {
      const stream = await this.#client.interactions.create(
        { ...requestFrom(args), stream: true },
        { signal: transport.signal },
      );
      return deadline.guard(streamInteraction(stream, args.modelId, transport.release));
    } catch (error) {
      transport.release();
      deadline.clear();
      throw deadline.errorFrom(error);
    }
  }
}

/**
 * `signal` for the SDK, always aborting with an `AbortError`: one that aborts
 * with a `TimeoutError`, as deadlines do, looks like a lost connection to the
 * SDK, which would go on retrying it.
 */
function transportSignalFrom(signal: AbortSignal | undefined): {
  signal: AbortSignal | undefined;
  /** Stops listening to `signal`, which may outlive the call. */
  release: () => void;
} {
  if (!signal) return { signal, release: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    release: () => signal.removeEventListener("abort", abort),
  };
}

function requestFrom({
  modelId,
  messages,
  tools,
  system,
  options,
}: Omit<GoogleInteractionsGenerateOptions, "signal" | "timeout">): Omit<
  Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming,
  "stream"
> {
  return {
    // By default, Google keeps every interaction for up to 55 days.
    store: false,
    ...options,
    model: modelId,
    input: googleInteractionsInputFrom(messages),
    ...(system && { system_instruction: system }),
    ...(tools?.length && { tools: googleInteractionsToolsFrom(tools) }),
  };
}

/**
 * Converts Huuma {@link Message}s into Interactions API `input` steps.
 *
 * A model message that this adapter returned is replayed step by step, its
 * thoughts included. One that was changed since, so that its text or tool
 * calls no longer fit its blocks, or that another provider made is sent
 * without thoughts. System messages in the history are sent as user input:
 * not every model takes instructions there.
 */
export function googleInteractionsInputFrom(messages: Message[]): Interactions.Step[] {
  const steps: Interactions.Step[] = [];

  for (const message of messages) {
    if (message.role === "system" || message.role === "user") {
      steps.push({ type: "user_input", content: userContentFrom(message.contents) });
    } else if (message.role === "model") {
      steps.push(...(replayedStepsFrom(message) ?? plainStepsFrom(message)));
    } else if (message.role === "tool") {
      for (const content of message.contents) {
        if (!("toolResult" in content)) continue;
        const { id, name, result, files } = content.toolResult;
        steps.push({
          type: "function_result",
          call_id: id,
          name,
          result: [
            { type: "text", text: toolOutputString(result) },
            ...(files ?? []).map((file) => filePartFrom(file.file)),
          ],
          ...(result.error !== undefined && { is_error: true }),
        });
      }
    }
  }

  return steps;
}

/** The steps of an interaction as Google sent them, or `undefined` if they can't be told. */
function replayedStepsFrom(message: ModelMessage): Interactions.Step[] | undefined {
  const stored = message.thinkingMeta?.blocks;
  const blocks = Array.isArray(stored) ? stored.filter(isStepBlockMeta) : [];
  if (!blocks.length) return undefined;

  const text = modelTextFrom(message);
  const calls = new Map(modelToolCallsFrom(message).map((call) => [call.id, call]));
  const steps: Interactions.Step[] = [];
  let at = 0;

  for (const block of blocks) {
    if (block.type === "step") {
      steps.push(block.step);
    } else if (block.type === "model_output") {
      steps.push(modelOutputFrom(text.slice(at, at + block.length)));
      at += block.length;
    } else {
      const call = calls.get(block.id);
      if (!call) return undefined;
      calls.delete(block.id);
      steps.push({
        ...functionCallFrom(call),
        ...(block.signature !== undefined && { signature: block.signature }),
      });
    }
  }
  if (at !== text.length || calls.size) return undefined;
  return steps;
}

function plainStepsFrom(message: ModelMessage): Interactions.Step[] {
  const text = modelTextFrom(message);
  return [
    ...(text ? [modelOutputFrom(text)] : []),
    ...modelToolCallsFrom(message).map(functionCallFrom),
  ];
}

function modelOutputFrom(text: string): Interactions.ModelOutputStep {
  return { type: "model_output", content: [{ type: "text", text }] };
}

function functionCallFrom(call: ToolCallContent["toolCall"]): Interactions.FunctionCallStep {
  return {
    type: "function_call",
    id: call.id,
    name: call.name,
    arguments: (call.props ?? {}) as Record<string, unknown>,
  };
}

function modelTextFrom(message: ModelMessage): string {
  return textFrom(message.contents.filter((part): part is TextContent => "text" in part));
}

function isStepBlockMeta(block: unknown): block is GoogleStepBlockMeta {
  if (typeof block !== "object" || block === null) return false;
  const candidate = block as Record<string, unknown>;
  if (candidate.provider !== "google") return false;
  switch (candidate.type) {
    case "step":
      return typeof candidate.step === "object" && candidate.step !== null;
    case "model_output":
      return typeof candidate.length === "number";
    case "function_call":
      return typeof candidate.id === "string";
    default:
      return false;
  }
}

/** Converts the steps of an interaction into one Huuma {@link ModelMessage}. */
export function googleInteractionsModelMessageFrom(steps: Interactions.Step[]): ModelMessage {
  const result: ModelMessage = { role: "model", contents: [], toolCalls: [] };
  const blocks: GoogleStepBlockMeta[] = [];
  const summaries: string[] = [];

  for (const step of steps) {
    if (step.type === "model_output") {
      throwIfStepFailed(step);
      const text = outputTextFrom(step);
      if (text) result.contents.push({ text });
    }
    if (step.type === "thought") {
      const summary = summaryFrom(step);
      if (summary) summaries.push(summary);
    }
    if (step.type === "function_call") {
      const toolCall = toolCallFrom(step);
      result.contents.push({ toolCall });
      result.toolCalls.push(toolCall);
    }
    const block = blockFrom(step);
    if (block) blocks.push(block);
  }

  if (summaries.length) {
    result.thinking = summaries.join("\n\n");
  }
  if (blocks.length) {
    result.thinkingMeta = { blocks };
  }
  return result;
}

/** What `thinkingMeta.blocks` keeps of a step. */
function blockFrom(step: Interactions.Step): GoogleStepBlockMeta | undefined {
  if (step.type === "model_output") {
    const { length } = outputTextFrom(step);
    return length ? { type: "model_output", provider: "google", length } : undefined;
  }
  if (step.type === "function_call") {
    // Not in the SDK's types, but in Google's streaming example:
    // https://ai.google.dev/gemini-api/docs/function-calling#stream-function-call-arguments
    const { signature } = step as { signature?: string };
    return {
      type: "function_call",
      provider: "google",
      id: step.id,
      ...(signature !== undefined && { signature }),
    };
  }
  return { type: "step", provider: "google", step };
}

function outputTextFrom(step: Interactions.ModelOutputStep): string {
  return (step.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

function summaryFrom(step: Interactions.ThoughtStep): string {
  return (step.summary ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

function toolCallFrom(step: Interactions.FunctionCallStep): ToolCallContent["toolCall"] {
  return { id: step.id, name: step.name, props: (step.arguments ?? {}) as JSONSchema };
}

/** A step of a stream, put together from its events. */
type OpenStep = {
  step: Interactions.Step;
  /** The JSON of a function call's arguments so far. */
  args: string;
};

async function* streamInteraction<T extends string>(
  stream: AsyncIterable<Interactions.InteractionSSEEvent>,
  modelId: T,
  release: () => void,
): AsyncGenerator<ModelResult<T>> {
  try {
    yield* resultsFrom(stream, modelId);
  } finally {
    release();
  }
}

async function* resultsFrom<T extends string>(
  stream: AsyncIterable<Interactions.InteractionSSEEvent>,
  modelId: T,
): AsyncGenerator<ModelResult<T>> {
  const chunk = (message: Partial<ModelMessage>): ModelResult<T> => ({
    modelId,
    messages: [{ role: "model", contents: [], toolCalls: [], ...message }],
  });
  const open = new Map<number, OpenStep>();
  let status: string | undefined;
  let usage: ModelUsage | undefined;
  let answered = false;
  /** Whether a thought was summarized, and the last one that was. */
  let summarized: OpenStep | undefined;

  const text = (delta: string) => {
    answered = true;
    return chunk({ contents: [{ text: delta }] });
  };
  const thinking = (delta: string, from: OpenStep) => {
    const separator = summarized && summarized !== from ? "\n\n" : "";
    summarized = from;
    return chunk({ thinking: separator + delta });
  };

  for await (const event of stream) {
    switch (event.event_type) {
      case "step.start": {
        const started: OpenStep = { step: { ...event.step }, args: "" };
        open.set(event.index, started);
        // A step may start with its first words.
        const { step } = started;
        if (step.type === "model_output") {
          throwIfStepFailed(step);
          const first = outputTextFrom(step);
          if (first) yield text(first);
        } else if (step.type === "thought") {
          const first = summaryFrom(step);
          if (first) yield thinking(first, started);
        }
        break;
      }
      case "step.delta": {
        const current = open.get(event.index);
        if (!current) break;
        const { delta } = event;
        if (delta.type === "text") {
          if (!delta.text) break;
          addText(current.step, delta.text);
          yield text(delta.text);
        } else if (delta.type === "thought_summary") {
          if (delta.content?.type !== "text" || !delta.content.text) break;
          addText(current.step, delta.content.text);
          yield thinking(delta.content.text, current);
        } else if (delta.type === "arguments_delta") {
          current.args += delta.arguments ?? "";
        } else if (current.step.type !== "model_output") {
          // A thought's signature, or what a step only Google reads consists of.
          const { type: _type, ...fields } = delta;
          Object.assign(current.step, fields);
        }
        break;
      }
      case "step.stop": {
        const stopped = open.get(event.index);
        if (!stopped) break;
        open.delete(event.index);
        const step = withArguments(stopped);
        const block = blockFrom(step);
        const toolCall = step.type === "function_call" ? toolCallFrom(step) : undefined;
        if (toolCall) answered = true;
        if (block) {
          yield chunk({
            ...(toolCall && { contents: [{ toolCall }], toolCalls: [toolCall] }),
            thinkingMeta: { blocks: [block] },
          });
        }
        break;
      }
      case "interaction.completed":
        // A long answer takes several interactions; the SDK continues them.
        status = event.interaction.status;
        usage = sumModelUsage(usage, usageFrom(event.interaction.usage));
        throwIfFailed(status);
        break;
      case "error":
        throw new Error(event.error?.message || "The Gemini stream failed");
    }
  }

  if (!status) {
    throw new Error("The Gemini stream ended before the interaction was complete");
  }
  if (!answered) throwIfCutOff(status);
  if (usage) {
    yield { modelId, messages: [], usage };
  }
}

/** Appends to the text of a step's output or summary. */
function addText(step: Interactions.Step, text: string) {
  if (step.type === "model_output") {
    step.content = [{ type: "text", text: outputTextFrom(step) + text }];
  } else if (step.type === "thought") {
    step.summary = [{ type: "text", text: summaryFrom(step) + text }];
  }
}

/**
 * The step with its streamed arguments. Malformed ones, e.g. of a call cut
 * off by `max_output_tokens`, throw, so the tool is never called with
 * silently emptied props.
 */
function withArguments({ step, args }: OpenStep): Interactions.Step {
  if (step.type !== "function_call" || !args) return step;
  try {
    return { ...step, arguments: JSON.parse(args) as Record<string, unknown> };
  } catch (error) {
    throw new Error(`Gemini returned malformed arguments for tool "${step.name}"`, {
      cause: error,
    });
  }
}

function throwIfFailed(status: string, reason?: string) {
  if (status === "failed" || status === "cancelled") {
    throw new Error(reason || `The Gemini interaction ${status}`);
  }
}

function throwIfStepFailed(step: Interactions.ModelOutputStep) {
  if (step.error) {
    throw new Error(step.error.message || "Gemini couldn't finish its answer");
  }
}

/** For answers without content: fails loudly instead of resolving empty. */
function throwIfCutOff(status: string) {
  if (status !== "completed") {
    throw new Error(`Gemini returned no content (status: ${status})`);
  }
}

/**
 * Google counts thoughts apart from the output, and tool-use prompts apart
 * from the input. They're added to `outputTokens` and `inputTokens`, so both
 * mean the same as with the other adapters.
 */
function usageFrom(usage: Interactions.Usage | undefined): ModelUsage | undefined {
  if (!usage) return undefined;

  const result: ModelUsage = {};
  const {
    total_input_tokens: input,
    total_tool_use_tokens: toolUse,
    total_output_tokens: output,
    total_thought_tokens: thought,
    total_tokens: total,
    total_cached_tokens: cached,
  } = usage;
  if (input !== undefined || toolUse !== undefined) {
    result.inputTokens = (input ?? 0) + (toolUse ?? 0);
  }
  if (output !== undefined || thought !== undefined) {
    result.outputTokens = (output ?? 0) + (thought ?? 0);
  }
  if (total !== undefined) result.totalTokens = total;
  if (cached !== undefined) result.cacheReadInputTokens = cached;
  if (thought !== undefined) result.thinkingTokens = thought;

  return Object.keys(result).length ? result : undefined;
}

function userContentFrom(contents: string | (TextContent | FileContent)[]): Interactions.Content[] {
  if (typeof contents === "string") {
    return [{ type: "text", text: contents }];
  }
  return contents.map((content) =>
    "file" in content ? filePartFrom(content.file) : { type: "text", text: content.text },
  );
}

/**
 * Converts a file content part into an Interactions API content part, as
 * data or by URL. What isn't an image, audio or video is sent as a document;
 * the API rejects the media types it doesn't support.
 */
function filePartFrom(
  file: FileContent["file"],
):
  | Interactions.ImageContent
  | Interactions.AudioContent
  | Interactions.VideoContent
  | Interactions.DocumentContent {
  const source = fileSourceFrom(file);
  const kind = file.mimeType.split("/")[0];
  return {
    type: kind === "image" || kind === "audio" || kind === "video" ? kind : "document",
    mime_type: file.mimeType,
    ...(source.kind === "data" ? { data: source.data } : { uri: source.url }),
  };
}

/** Converts Huuma {@link Tool}s into Interactions API function tools. */
export function googleInteractionsToolsFrom(tools: Tool<any>[]): Interactions.Function[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.jsonSchema,
  }));
}

/**
 * Factory function that creates a {@link GoogleInteractionsModel}.
 *
 * @param options Google API key and other client options.
 * @returns A configured {@link GoogleInteractionsModel} instance.
 *
 * @example
 * ```typescript
 * const model = googleInteractions({ apiKey: process.env.GEMINI_API_KEY });
 * const result = await model.generate({
 *   modelId: "gemini-helium",
 *   messages: [{ role: "user", contents: "Hello!" }],
 *   options: { generation_config: { thinking_level: "high" } },
 * });
 * ```
 */
export function googleInteractions(options: GoogleInteractionsOptions): GoogleInteractionsModel {
  return new GoogleInteractionsModel(options);
}
