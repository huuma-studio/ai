/**
 * Tests for the Mistral model adapter.
 *
 * @module
 */
import { expect, test } from "vite-plus/test";
import { HTTPClient } from "@mistralai/mistralai";
import type { JSONSchema } from "@huuma/validate";
import type { Message, ModelMessage, ToolMessage } from "../../src/mod.ts";
import { tool } from "../../src/tools/mod.ts";
import { object, string } from "@huuma/validate";
import {
  mistral,
  MistralModel,
  mistralMessagesFrom,
  mistralToolsFrom,
  mistralUsageFrom,
} from "./mod.ts";

function props(value: Record<string, unknown>): JSONSchema {
  return value as unknown as JSONSchema;
}

async function requestBodyFrom(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const body =
    input instanceof Request
      ? await input.clone().text()
      : typeof init?.body === "string"
        ? init.body
        : "{}";
  return JSON.parse(body) as Record<string, unknown>;
}

test("mistralToolsFrom converts tools correctly", () => {
  const testTool = tool({
    name: "test_tool",
    description: "A test tool",
    input: string(),
    fn: () => "result",
  });

  const mistralTools = mistralToolsFrom([testTool]);
  expect(mistralTools.length).toStrictEqual(1);
  expect(mistralTools[0].type).toStrictEqual("function");
  expect(mistralTools[0].function.name).toStrictEqual("test_tool");
  expect(mistralTools[0].function.description).toStrictEqual("A test tool");
  expect(mistralTools[0].function.parameters).toStrictEqual({ type: "string" });
});

test("mistralToolsFrom reuses the cached schema of Tool instances", () => {
  const testTool = tool({
    name: "test_tool",
    description: "A test tool",
    input: object({ query: string() }),
    fn: () => "result",
  });

  const [first] = mistralToolsFrom([testTool]);
  const [second] = mistralToolsFrom([testTool]);
  expect(first.function.parameters === second.function.parameters).toStrictEqual(true);
  expect(first.function.parameters === (testTool.jsonSchema as object)).toStrictEqual(true);
});

test("mistralToolsFrom converts structural tools without a cached schema", () => {
  const converted = mistralToolsFrom([
    {
      name: "structural",
      description: "A structural tool",
      input: object({ query: string() }),
    },
  ]);

  expect(converted).toStrictEqual([
    {
      type: "function",
      function: {
        name: "structural",
        description: "A structural tool",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    },
  ]);
});

test("mistralMessagesFrom converts user message", () => {
  const msg: Message = { role: "user", contents: "Hello" };
  const result = mistralMessagesFrom([msg]);
  expect(result).toStrictEqual([{ role: "user", content: "Hello" }]);
});

test("mistralMessagesFrom converts user message with array contents", () => {
  const msg: Message = {
    role: "user",
    contents: [{ text: "Hello" }, { text: " world!" }],
  };
  const result = mistralMessagesFrom([msg]);
  expect(result).toStrictEqual([{ role: "user", content: "Hello world!" }]);
});

test("mistralMessagesFrom maps base64 images to data URL chunks", () => {
  const msg: Message = {
    role: "user",
    contents: [{ text: "What is this?" }, { file: { mimeType: "image/png", data: "aGVsbG8=" } }],
  };
  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image_url", imageUrl: "data:image/png;base64,aGVsbG8=" },
      ],
    },
  ]);
});

test("mistralMessagesFrom passes image URLs through", () => {
  const msg: Message = {
    role: "user",
    contents: [
      {
        file: { mimeType: "image/png", url: "https://example.com/a.png" },
      },
    ],
  };
  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "user",
      content: [{ type: "image_url", imageUrl: "https://example.com/a.png" }],
    },
  ]);
});

test("mistralMessagesFrom maps PDF URLs to document_url chunks", () => {
  const msg: Message = {
    role: "user",
    contents: [
      {
        file: { mimeType: "application/pdf", url: "https://example.com/a.pdf" },
      },
    ],
  };
  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "user",
      content: [{ type: "document_url", documentUrl: "https://example.com/a.pdf" }],
    },
  ]);
});

test("mistralMessagesFrom throws on base64 PDFs", () => {
  const msg: Message = {
    role: "user",
    contents: [{ file: { mimeType: "application/pdf", data: "aGVsbG8=" } }],
  };
  expect(() => mistralMessagesFrom([msg])).toThrow(RangeError);
  expect(() => mistralMessagesFrom([msg])).toThrow("base64 PDFs");
});

test("mistralMessagesFrom maps audio data and URLs to input_audio chunks", () => {
  const data: Message = {
    role: "user",
    contents: [{ file: { mimeType: "audio/mpeg", data: "aGVsbG8=" } }],
  };
  expect(mistralMessagesFrom([data])).toStrictEqual([
    {
      role: "user",
      content: [{ type: "input_audio", inputAudio: "aGVsbG8=" }],
    },
  ]);

  const url: Message = {
    role: "user",
    contents: [
      {
        file: { mimeType: "audio/mpeg", url: "https://example.com/a.mp3" },
      },
    ],
  };
  expect(mistralMessagesFrom([url])).toStrictEqual([
    {
      role: "user",
      content: [{ type: "input_audio", inputAudio: "https://example.com/a.mp3" }],
    },
  ]);
});

test("mistralMessagesFrom throws on unsupported file types", () => {
  const msg: Message = {
    role: "user",
    contents: [{ file: { mimeType: "video/mp4", data: "aGVsbG8=" } }],
  };
  expect(() => mistralMessagesFrom([msg])).toThrow(RangeError);
  expect(() => mistralMessagesFrom([msg])).toThrow('file content of type "video/mp4"');
});

test("mistralMessagesFrom converts system message with array contents", () => {
  const msg: Message = {
    role: "system",
    contents: [{ text: "You are " }, { text: "an AI." }],
  };
  const result = mistralMessagesFrom([msg]);
  expect(result).toStrictEqual([{ role: "system", content: "You are an AI." }]);
});

test("mistralMessagesFrom converts system message", () => {
  const msg: Message = {
    role: "system",
    contents: "You are a helpful assistant.",
  };
  const result = mistralMessagesFrom([msg]);
  expect(result).toStrictEqual([
    {
      role: "system",
      content: "You are a helpful assistant.",
    },
  ]);
});

test("mistralMessagesFrom converts model message with tool calls", () => {
  const msgWithContent: Message = {
    role: "model",
    contents: [
      { text: "Thinking..." },
      { toolCall: { id: "1", name: "tool1", props: props({ arg: "val" }) } },
    ],
    toolCalls: [{ id: "1", name: "tool1", props: props({ arg: "val" }) }],
  };

  const result = mistralMessagesFrom([msgWithContent]);
  expect(result.length).toStrictEqual(1);
  expect(result[0].role).toStrictEqual("assistant");
  expect((result[0] as { content?: string }).content).toStrictEqual("Thinking...");
  expect((result[0] as { toolCalls?: unknown }).toolCalls).toStrictEqual([
    {
      id: "1",
      type: "function",
      function: { name: "tool1", arguments: '{"arg":"val"}' },
    },
  ]);
});

test("mistralMessagesFrom converts tool message", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [{ toolResult: { id: "1", name: "tool1", result: { output: "success" } } }],
  };

  const result = mistralMessagesFrom([msg]);
  expect(result.length).toStrictEqual(1);
  expect(result[0].role).toStrictEqual("tool");
  expect((result[0] as { content?: string }).content).toStrictEqual("success");
  expect((result[0] as { toolCallId?: string }).toolCallId).toStrictEqual("1");
  expect((result[0] as { name?: string }).name).toStrictEqual("tool1");
});

test("mistralMessagesFrom appends a synthetic user message for tool result files", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [
      {
        toolResult: {
          id: "1",
          name: "screenshot",
          result: { output: "captured" },
          files: [{ file: { mimeType: "image/png", data: "aGVsbG8=" } }],
        },
      },
    ],
  };

  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "tool",
      content: "captured",
      toolCallId: "1",
      name: "screenshot",
    },
    {
      role: "user",
      content: [
        { type: "text", text: 'Files returned by tool "screenshot" (call 1):' },
        { type: "image_url", imageUrl: "data:image/png;base64,aGVsbG8=" },
      ],
    },
  ]);
});

test("mistralMessagesFrom aggregates files of multiple tool results into one synthetic user message", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [
      {
        toolResult: {
          id: "1",
          name: "screenshot",
          result: { output: "captured" },
          files: [{ file: { mimeType: "image/png", data: "aGVsbG8=" } }],
        },
      },
      {
        toolResult: {
          id: "2",
          name: "camera",
          result: { output: "photographed" },
          files: [{ file: { mimeType: "image/jpeg", data: "d29ybGQ=" } }],
        },
      },
    ],
  };

  const result = mistralMessagesFrom([msg]);
  expect(result.length).toStrictEqual(3);
  expect(result[2]).toStrictEqual({
    role: "user",
    content: [
      { type: "text", text: 'Files returned by tool "screenshot" (call 1):' },
      { type: "image_url", imageUrl: "data:image/png;base64,aGVsbG8=" },
      { type: "text", text: 'Files returned by tool "camera" (call 2):' },
      { type: "image_url", imageUrl: "data:image/jpeg;base64,d29ybGQ=" },
    ],
  });
});

test("mistralMessagesFrom folds tool result files into a following user message", () => {
  const messages: Message[] = [
    {
      role: "tool",
      contents: [
        {
          toolResult: {
            id: "1",
            name: "screenshot",
            result: { output: "captured" },
            files: [{ file: { mimeType: "image/png", data: "aGVsbG8=" } }],
          },
        },
      ],
    },
    { role: "user", contents: "What do you see?" },
  ];

  expect(mistralMessagesFrom(messages)).toStrictEqual([
    {
      role: "tool",
      content: "captured",
      toolCallId: "1",
      name: "screenshot",
    },
    {
      role: "user",
      content: [
        { type: "text", text: 'Files returned by tool "screenshot" (call 1):' },
        { type: "image_url", imageUrl: "data:image/png;base64,aGVsbG8=" },
        { type: "text", text: "What do you see?" },
      ],
    },
  ]);
});

test("mistralMessagesFrom throws on tool result base64 PDFs", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [
      {
        toolResult: {
          id: "1",
          name: "report",
          result: { output: "generated" },
          files: [{ file: { mimeType: "application/pdf", data: "aGVsbG8=" } }],
        },
      },
    ],
  };

  expect(() => mistralMessagesFrom([msg])).toThrow(RangeError);
  expect(() => mistralMessagesFrom([msg])).toThrow("base64 PDFs");
});

test("mistralMessagesFrom converts tool message with non-string output object", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [
      {
        toolResult: {
          id: "2",
          name: "tool2",
          result: { output: { ok: true, data: [1, 2] } },
        },
      },
    ],
  };

  const result = mistralMessagesFrom([msg]);
  expect(result.length).toStrictEqual(1);
  expect(result[0].role).toStrictEqual("tool");
  expect((result[0] as { content?: string }).content).toStrictEqual('{"ok":true,"data":[1,2]}');
  expect((result[0] as { toolCallId?: string }).toolCallId).toStrictEqual("2");
});

test("mistralMessagesFrom prefers error over output when both set", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [
      {
        toolResult: {
          id: "5",
          name: "tool5",
          result: { output: "ignored", error: { message: "boom" } },
        },
      },
    ],
  };

  const result = mistralMessagesFrom([msg]);
  expect((result[0] as { content?: string }).content).toStrictEqual('{"message":"boom"}');
});

test("mistralMessagesFrom drops fully empty assistant messages", () => {
  const msg: Message = {
    role: "model",
    contents: [],
    toolCalls: [],
  };

  const result = mistralMessagesFrom([msg]);
  expect(result.length).toStrictEqual(0);
});

test("mistralMessagesFrom keeps assistant with only tool calls", () => {
  const msg: Message = {
    role: "model",
    contents: [{ toolCall: { id: "a", name: "t", props: props({}) } }],
    toolCalls: [{ id: "a", name: "t", props: props({}) }],
  };

  const result = mistralMessagesFrom([msg]);
  expect(result.length).toStrictEqual(1);
  expect(result[0].role).toStrictEqual("assistant");
  expect((result[0] as { content?: string }).content).toStrictEqual(undefined);
  expect(((result[0] as { toolCalls?: unknown[] }).toolCalls ?? []).length).toStrictEqual(1);
});

test("mistralMessagesFrom round-trips thinking alongside text", () => {
  const msg: Message = {
    role: "model",
    contents: [{ text: "42" }],
    toolCalls: [],
    thinking: "Let me compute this.",
  };

  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: [{ type: "text", text: "Let me compute this." }] },
        { type: "text", text: "42" },
      ],
    },
  ]);
});

test("mistralMessagesFrom round-trips thinking alongside tool calls without text", () => {
  const msg: Message = {
    role: "model",
    contents: [
      { toolCall: { id: "call12345", name: "read_file", props: props({ path: "a.ts" }) } },
    ],
    toolCalls: [{ id: "call12345", name: "read_file", props: props({ path: "a.ts" }) }],
    thinking: "I should inspect a.ts first.",
  };

  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: [{ type: "text", text: "I should inspect a.ts first." }] },
      ],
      toolCalls: [
        {
          id: "call12345",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.ts"}' },
        },
      ],
    },
  ]);
});

test("mistralMessagesFrom keeps thinking-only assistant messages", () => {
  const msg: Message = {
    role: "model",
    contents: [],
    toolCalls: [],
    thinking: "Still thinking...",
  };

  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: [{ type: "text", text: "Still thinking..." }] }],
    },
  ]);
});

test("mistralMessagesFrom replays thinking with signature metadata", () => {
  const msg: Message = {
    role: "model",
    contents: [{ text: "Done." }],
    toolCalls: [],
    thinking: "Reasoning step.",
    thinkingMeta: { signature: "sig-1" },
  };

  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: [{ type: "text", text: "Reasoning step." }],
          signature: "sig-1",
        },
        { type: "text", text: "Done." },
      ],
    },
  ]);
});

test("mistralMessagesFrom leaves out thinking another provider signed", () => {
  const msg: Message = {
    role: "model",
    contents: [{ text: "Hello" }],
    toolCalls: [],
    thinkingMeta: {
      blocks: [{ type: "thinking", thinking: "Hm", signature: "sig", provider: "anthropic" }],
    },
  };
  expect(JSON.stringify(mistralMessagesFrom([msg]))).not.toContain("sig");
  expect(JSON.stringify(mistralMessagesFrom([msg]))).toContain("Hello");
});

test("mistralMessagesFrom replays ordered thinkingMeta.blocks", () => {
  const msg: Message = {
    role: "model",
    contents: [{ text: "Final answer." }],
    toolCalls: [],
    thinking: "First.Second.",
    thinkingMeta: {
      blocks: [
        { type: "thinking", thinking: "First.", signature: "sig-1" },
        { type: "thinking", thinking: "", signature: "sig-empty" },
        { type: "thinking", thinking: "Second." },
      ],
    },
  };

  expect(mistralMessagesFrom([msg])).toStrictEqual([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: [{ type: "text", text: "First." }], signature: "sig-1" },
        { type: "thinking", thinking: [], signature: "sig-empty" },
        { type: "thinking", thinking: [{ type: "text", text: "Second." }] },
        { type: "text", text: "Final answer." },
      ],
    },
  ]);
});

test("mistralMessagesFrom converts tool message with multiple tool results", () => {
  const msg: ToolMessage = {
    role: "tool",
    contents: [
      { toolResult: { id: "1", name: "tool1", result: { output: "result1" } } },
      { toolResult: { id: "2", name: "tool2", result: { output: "result2" } } },
    ],
  };

  const result = mistralMessagesFrom([msg]);
  expect(result.length).toStrictEqual(2);
  expect(result[0].role).toStrictEqual("tool");
  expect((result[0] as { toolCallId?: string }).toolCallId).toStrictEqual("1");
  expect((result[0] as { content?: string }).content).toStrictEqual("result1");
  expect(result[1].role).toStrictEqual("tool");
  expect((result[1] as { toolCallId?: string }).toolCallId).toStrictEqual("2");
  expect((result[1] as { content?: string }).content).toStrictEqual("result2");
});

test("mistralMessagesFrom prepends system prompt if provided", () => {
  const result = mistralMessagesFrom(
    [{ role: "user", contents: "Hi" }],
    "You are a helpful assistant",
  );

  expect(result).toStrictEqual([
    { role: "system", content: "You are a helpful assistant" },
    { role: "user", content: "Hi" },
  ]);
});

test("mistralMessagesFrom handles multi-turn history", () => {
  const messages: Message[] = [
    { role: "user", contents: "Hello" },
    {
      role: "model",
      contents: [{ text: "Hi there" }],
      toolCalls: [],
    },
    { role: "user", contents: "How are you?" },
  ];

  const result = mistralMessagesFrom(messages);
  expect(result).toStrictEqual([
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi there" },
    { role: "user", content: "How are you?" },
  ]);
});

test("mistralUsageFrom maps usage correctly", () => {
  const usage = mistralUsageFrom({
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
  });

  expect(usage).toStrictEqual({
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
  });
});

test("mistralUsageFrom maps cached prompt tokens", () => {
  expect(
    mistralUsageFrom({ promptTokens: 10, promptTokensDetails: { cachedTokens: 8 } }),
  ).toStrictEqual({ inputTokens: 10, cacheReadInputTokens: 8 });
});

test("mistralUsageFrom returns undefined for empty usage", () => {
  expect(mistralUsageFrom(undefined)).toStrictEqual(undefined);
  expect(mistralUsageFrom({})).toStrictEqual(undefined);
});

test("MistralModel.generate calls API and returns mapped result", async () => {
  let fetchCalled = false;
  let requestBody: Record<string, unknown> | null = null;

  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalled = true;
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          requestBody = await requestBodyFrom(input, init);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chatcmpl-123",
                object: "chat.completion",
                created: 1677652288,
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: "Hello! how can I help you today?",
                    },
                    finish_reason: "stop",
                  },
                ],
                usage: {
                  prompt_tokens: 9,
                  completion_tokens: 12,
                  total_tokens: 21,
                },
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const result = await model.generate({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "Hi" }],
  });

  expect(fetchCalled).toStrictEqual(true);
  expect(requestBody!.model).toStrictEqual("mistral-large-latest");
  expect(requestBody!.messages).toStrictEqual([{ role: "user", content: "Hi" }]);
  expect(result.modelId).toStrictEqual("mistral-large-latest");
  expect(result.messages.length).toStrictEqual(1);
  expect(result.messages[0].role).toStrictEqual("model");
  expect(result.messages[0].contents).toStrictEqual([
    {
      text: "Hello! how can I help you today?",
    },
  ]);
  expect(result.usage).toStrictEqual({
    inputTokens: 9,
    outputTokens: 12,
    totalTokens: 21,
  });
});

test("MistralModel.generate handles tool calls", async () => {
  let requestBody: Record<string, unknown> | null = null;

  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          requestBody = await requestBodyFrom(input, init);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chatcmpl-123",
                object: "chat.completion",
                created: 1677652288,
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_abc",
                          type: "function",
                          function: {
                            name: "get_weather",
                            arguments: '{"location":"San Francisco"}',
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: {
                  prompt_tokens: 50,
                  completion_tokens: 20,
                  total_tokens: 70,
                },
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const result = await model.generate({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "What is the weather?" }],
  });

  expect(requestBody!.model).toStrictEqual("mistral-large-latest");
  expect(result.modelId).toStrictEqual("mistral-large-latest");
  expect(result.messages.length).toStrictEqual(1);
  const msg = result.messages[0] as ModelMessage;
  expect(msg.role).toStrictEqual("model");
  expect(msg.contents).toStrictEqual([
    {
      toolCall: {
        id: "call_abc",
        name: "get_weather",
        props: props({ location: "San Francisco" }),
      },
    },
  ]);
  expect(msg.toolCalls).toStrictEqual([
    {
      id: "call_abc",
      name: "get_weather",
      props: props({ location: "San Francisco" }),
    },
  ]);
});

test("MistralModel.generate prepends system prompt if provided", async () => {
  let requestBody: Record<string, unknown> | null = null;

  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          requestBody = await requestBodyFrom(input, init);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chatcmpl-123",
                object: "chat.completion",
                created: 1677652288,
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: "Response",
                    },
                    finish_reason: "stop",
                  },
                ],
                usage: {
                  prompt_tokens: 5,
                  completion_tokens: 1,
                  total_tokens: 6,
                },
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  await model.generate({
    modelId: "mistral-large-latest",
    system: "You are a helpful assistant",
    messages: [{ role: "user", contents: "Hi" }],
  });

  expect(requestBody!.messages).toStrictEqual([
    { role: "system", content: "You are a helpful assistant" },
    { role: "user", content: "Hi" },
  ]);
});

test("MistralModel.generate handles invalid JSON in tool call arguments", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "chatcmpl-123",
                object: "chat.completion",
                created: 1677652288,
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_bad",
                          type: "function",
                          function: {
                            name: "broken_tool",
                            arguments: "this is not json",
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: {
                  prompt_tokens: 5,
                  completion_tokens: 1,
                  total_tokens: 6,
                },
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const result = await model.generate({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "Call the tool" }],
  });

  expect(result.messages.length).toStrictEqual(1);
  const msg = result.messages[0] as ModelMessage;
  expect(msg.toolCalls.length).toStrictEqual(1);
  expect(msg.toolCalls[0].id).toStrictEqual("call_bad");
  expect(msg.toolCalls[0].name).toStrictEqual("broken_tool");
  expect(msg.toolCalls[0].props).toStrictEqual({});
});

test("MistralModel.stream streams content and maps correctly", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"id":"1","model":"mistral-large-latest","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n',
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'data: {"id":"1","model":"mistral-large-latest","choices":[{"index":0,"delta":{"content":" world"},"finish_reason":null}]}\n\n',
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'data: {"id":"1","model":"mistral-large-latest","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return Promise.resolve(
            new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const stream = await model.stream({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "Hi" }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(2);
  expect(results[0].modelId).toStrictEqual("mistral-large-latest");
  expect(results[0].messages[0].contents).toStrictEqual([{ text: "Hello" }]);
  expect(results[1].messages[0].contents).toStrictEqual([{ text: " world" }]);
});

test("MistralModel.stream yields a final usage chunk", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          const encoder = new TextEncoder();
          const chunks = [
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
            },
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            },
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [],
              usage: {
                prompt_tokens: 9,
                completion_tokens: 12,
                total_tokens: 21,
              },
            },
          ];
          const stream = new ReadableStream({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return Promise.resolve(
            new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const stream = await model.stream({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "Hi" }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(2);
  expect(results[0].messages[0].contents).toStrictEqual([{ text: "Hi" }]);
  expect(results[1]).toStrictEqual({
    modelId: "mistral-large-latest",
    messages: [],
    usage: {
      inputTokens: 9,
      outputTokens: 12,
      totalTokens: 21,
    },
  });
});

test("MistralModel.stream streams tool calls correctly", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              const chunk1 = {
                id: "1",
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_123",
                          type: "function",
                          function: {
                            name: "get_weather",
                            arguments: "",
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              };
              const chunk2 = {
                id: "1",
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          function: {
                            name: "get_weather",
                            arguments: '{"loc',
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              };
              const chunk3 = {
                id: "1",
                model: "mistral-large-latest",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          function: {
                            name: "get_weather",
                            arguments: 'ation":"SF"}',
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              };

              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk1)}\n\n`));
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk2)}\n\n`));
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk3)}\n\n`));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return Promise.resolve(
            new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const stream = await model.stream({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "What is the weather?" }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(1);
  const msg = results[0].messages[0] as ModelMessage;
  expect(msg.toolCalls.length).toStrictEqual(1);
  expect(msg.toolCalls[0].id).toStrictEqual("call_123");
  expect(msg.toolCalls[0].name).toStrictEqual("get_weather");
  expect(msg.toolCalls[0].props).toStrictEqual(props({ location: "SF" }));
  expect(msg.contents).toStrictEqual([{ toolCall: msg.toolCalls[0] }]);
});

test("MistralModel.stream flushes tool calls on finish_reason", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          const encoder = new TextEncoder();
          const chunks = [
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "get_weather", arguments: '{"a":1}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [
                {
                  index: 0,
                  delta: { content: "Done" },
                  finish_reason: "tool_calls",
                },
              ],
            },
          ];
          const stream = new ReadableStream({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return Promise.resolve(
            new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const stream = await model.stream({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "Hi" }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(2);
  expect(results[0].messages[0].contents).toStrictEqual([{ text: "Done" }]);
  const toolMsg = results[1].messages[0] as ModelMessage;
  expect(toolMsg.toolCalls).toStrictEqual([
    { id: "call_1", name: "get_weather", props: props({ a: 1 }) },
  ]);
});

test("MistralModel.stream emits earlier tool call when a new index starts", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v1/chat/completions")) {
          const encoder = new TextEncoder();
          const chunks = [
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "tool_a", arguments: "{}" },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "1",
              model: "mistral-large-latest",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 1,
                        id: "call_2",
                        type: "function",
                        function: { name: "tool_b", arguments: '{"b":2}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
          ];
          const stream = new ReadableStream({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              }
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return Promise.resolve(
            new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(new Response("Not found", { status: 404 }));
      },
    }),
  });

  const stream = await model.stream({
    modelId: "mistral-large-latest",
    messages: [{ role: "user", contents: "Hi" }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(2);
  const first = results[0].messages[0] as ModelMessage;
  expect(first.toolCalls[0].id).toStrictEqual("call_1");
  expect(first.toolCalls[0].name).toStrictEqual("tool_a");
  const second = results[1].messages[0] as ModelMessage;
  expect(second.toolCalls[0].id).toStrictEqual("call_2");
  expect(second.toolCalls[0].name).toStrictEqual("tool_b");
  expect(second.toolCalls[0].props).toStrictEqual(props({ b: 2 }));
});

test("MistralModel.generate extracts thinking chunks and round-trips them across tool turns", async () => {
  const bodies: Record<string, unknown>[] = [];

  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/v1/chat/completions")) {
          return new Response("Not found", { status: 404 });
        }
        bodies.push(await requestBodyFrom(input, init));
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion",
              created: 1677652288,
              model: "zai-glm-5-3",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "thinking",
                        thinking: [
                          { type: "text", text: "Need to check weather. " },
                          { type: "text", text: "Calling tool." },
                        ],
                        signature: "sig-round-1",
                        closed: true,
                      },
                    ],
                    tool_calls: [
                      {
                        id: "abc123456",
                        type: "function",
                        function: { name: "get_weather", arguments: '{"city":"Bern"}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-2",
            object: "chat.completion",
            created: 1677652289,
            model: "zai-glm-5-3",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "thinking",
                      thinking: [{ type: "text", text: "It is sunny." }],
                      closed: true,
                    },
                    { type: "text", text: "It is sunny in Bern." },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    }),
  });

  const first = await model.generate({
    modelId: "zai-glm-5-3",
    messages: [{ role: "user", contents: "Weather in Bern?" }],
  });

  const firstMsg = first.messages[0] as ModelMessage;
  expect(firstMsg.thinking).toStrictEqual("Need to check weather. Calling tool.");
  expect(firstMsg.thinkingMeta).toStrictEqual({
    blocks: [
      {
        type: "thinking",
        thinking: "Need to check weather. Calling tool.",
        signature: "sig-round-1",
      },
    ],
  });
  expect(firstMsg.toolCalls).toStrictEqual([
    { id: "abc123456", name: "get_weather", props: props({ city: "Bern" }) },
  ]);

  const second = await model.generate({
    modelId: "zai-glm-5-3",
    messages: [
      { role: "user", contents: "Weather in Bern?" },
      firstMsg,
      {
        role: "tool",
        contents: [
          {
            toolResult: {
              id: "abc123456",
              name: "get_weather",
              result: { output: "Sunny, 20C" },
            },
          },
        ],
      },
    ],
  });

  expect(bodies[1].messages).toStrictEqual([
    { role: "user", content: "Weather in Bern?" },
    {
      role: "assistant",
      prefix: false,
      content: [
        {
          type: "thinking",
          thinking: [{ type: "text", text: "Need to check weather. Calling tool." }],
          signature: "sig-round-1",
        },
      ],
      tool_calls: [
        {
          id: "abc123456",
          index: 0,
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Bern"}' },
        },
      ],
    },
    { role: "tool", content: "Sunny, 20C", tool_call_id: "abc123456", name: "get_weather" },
  ]);

  const secondMsg = second.messages[0] as ModelMessage;
  expect(secondMsg.thinking).toStrictEqual("It is sunny.");
  expect(secondMsg.thinkingMeta).toStrictEqual(undefined);
  expect(secondMsg.contents).toStrictEqual([{ text: "It is sunny in Bern." }]);
});

test("MistralModel.stream yields thinking deltas, signatures, and text chunks", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/v1/chat/completions")) {
          return Promise.resolve(new Response("Not found", { status: 404 }));
        }
        const encoder = new TextEncoder();
        const chunks = [
          {
            id: "1",
            model: "deepseek-v4-1-flash-1017",
            choices: [
              {
                index: 0,
                delta: {
                  content: [{ type: "thinking", thinking: [{ type: "text", text: "Step 1. " }] }],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "1",
            model: "deepseek-v4-1-flash-1017",
            choices: [
              {
                index: 0,
                delta: {
                  content: [
                    {
                      type: "thinking",
                      thinking: [{ type: "text", text: "Step 2." }],
                      signature: "sig-stream",
                      closed: true,
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "1",
            model: "deepseek-v4-1-flash-1017",
            choices: [
              {
                index: 0,
                delta: {
                  content: [{ type: "thinking", thinking: [], closed: true }],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "1",
            model: "deepseek-v4-1-flash-1017",
            choices: [
              {
                index: 0,
                delta: {
                  content: [{ type: "text", text: "Final answer." }],
                },
                finish_reason: "stop",
              },
            ],
          },
        ];
        const stream = new ReadableStream({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      },
    }),
  });

  const stream = await model.stream({
    modelId: "deepseek-v4-1-flash-1017",
    messages: [{ role: "user", contents: "Explain." }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(3);
  expect(results[0].messages[0]).toStrictEqual({
    role: "model",
    contents: [],
    toolCalls: [],
    thinking: "Step 1. ",
  });
  expect(results[1].messages[0]).toStrictEqual({
    role: "model",
    contents: [],
    toolCalls: [],
    thinking: "Step 2.",
    thinkingMeta: {
      blocks: [
        {
          type: "thinking",
          thinking: "Step 1. Step 2.",
          signature: "sig-stream",
        },
      ],
    },
  });
  expect(results[2].messages[0]).toStrictEqual({
    role: "model",
    contents: [{ text: "Final answer." }],
    toolCalls: [],
  });
});

test("MistralModel.stream preserves multiple signed thinking chunks in one delta and round-trips them", async () => {
  const model = new MistralModel({
    apiKey: "test-key",
    httpClient: new HTTPClient({
      fetcher: (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/v1/chat/completions")) {
          return Promise.resolve(new Response("Not found", { status: 404 }));
        }
        const encoder = new TextEncoder();
        const chunks = [
          {
            id: "1",
            model: "zai-glm-5-3",
            choices: [
              {
                index: 0,
                delta: {
                  content: [
                    {
                      type: "thinking",
                      thinking: [{ type: "text", text: "First block." }],
                      signature: "sig-1",
                      closed: true,
                    },
                    {
                      type: "thinking",
                      thinking: [{ type: "text", text: "Second block." }],
                      signature: "sig-2",
                      closed: true,
                    },
                    { type: "text", text: "Answer." },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          },
        ];
        const stream = new ReadableStream({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      },
    }),
  });

  const stream = await model.stream({
    modelId: "zai-glm-5-3",
    messages: [{ role: "user", contents: "Think twice." }],
  });

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  expect(results.length).toStrictEqual(1);
  const streamed = results[0].messages[0] as ModelMessage;
  expect(streamed).toStrictEqual({
    role: "model",
    contents: [{ text: "Answer." }],
    toolCalls: [],
    thinking: "First block.Second block.",
    thinkingMeta: {
      blocks: [
        { type: "thinking", thinking: "First block.", signature: "sig-1" },
        { type: "thinking", thinking: "Second block.", signature: "sig-2" },
      ],
    },
  });

  expect(mistralMessagesFrom([streamed])).toStrictEqual([
    {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: [{ type: "text", text: "First block." }],
          signature: "sig-1",
        },
        {
          type: "thinking",
          thinking: [{ type: "text", text: "Second block." }],
          signature: "sig-2",
        },
        { type: "text", text: "Answer." },
      ],
    },
  ]);
});

test("mistral factory returns MistralModel instance", () => {
  const model = mistral({ apiKey: "test" });
  expect(model).toBeInstanceOf(MistralModel);
});

test("MistralModel has expected methods", () => {
  const model = new MistralModel({ apiKey: "test" });
  expect(typeof model.generate).toStrictEqual("function");
  expect(typeof model.stream).toStrictEqual("function");
});
