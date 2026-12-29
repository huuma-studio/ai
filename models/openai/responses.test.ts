import { expect, test } from "vite-plus/test";
import { object, string } from "@huuma/validate";
import type { Message, ModelMessage } from "../../src/mod.ts";
import type { ModelResult } from "../../src/model/mod.ts";
import { agent } from "../../src/agent/mod.ts";
import { tool } from "../../src/tools/mod.ts";
import { anthropicMessagesFrom } from "../anthropic/mod.ts";
import { mistralMessagesFrom } from "../mistral/mod.ts";
import {
  openAIResponsesInputFrom,
  openAIResponsesModelMessageFrom,
  openaiResponses,
} from "./mod.ts";

type Body = Record<string, any>;

const usage = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 60, cache_write_tokens: 20 },
  output_tokens: 30,
  output_tokens_details: { reasoning_tokens: 12 },
  total_tokens: 130,
};

const reasoning = (id: string, summary: string[] = []) => ({
  type: "reasoning",
  id,
  summary: summary.map((text) => ({ type: "summary_text", text })),
  encrypted_content: `encrypted-${id}`,
});
const said = (id: string, text: string, phase?: string) => ({
  type: "message",
  role: "assistant",
  id,
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
  ...(phase && { phase }),
});
const call = (id: string, name: string, args: string) => ({
  type: "function_call",
  id: `fc_${id}`,
  call_id: id,
  name,
  arguments: args,
});

/** Reasoning and text between the calls: the order a model message alone can't tell. */
const interleaved = [
  reasoning("rs_1", ["First,", "then"]),
  said("msg_1", "Let me look. ", "commentary"),
  reasoning("rs_2"),
  call("call_a", "lookup", '{"query":"a"}'),
  said("msg_2", "And b.", "commentary"),
  call("call_b", "lookup", '{"query":"b"}'),
];

const completed = (output: unknown[]) => ({ id: "resp", status: "completed", output, usage });

/** A model whose responses are `replies`, one after the other, and what it was sent. */
function fake(...replies: (Body | string)[]) {
  const bodies: Body[] = [];
  const urls: string[] = [];
  const model = openaiResponses({
    apiKey: "test",
    maxRetries: 0,
    fetch: (input, init) => {
      urls.push(input instanceof Request ? input.url : String(input));
      bodies.push(JSON.parse(init?.body as string) as Body);
      const reply = replies.shift();
      return Promise.resolve(
        typeof reply === "string"
          ? new Response(reply, { headers: { "content-type": "text/event-stream" } })
          : Response.json(reply),
      );
    },
  });
  return { model, bodies, urls };
}

const events = (...list: Body[]) =>
  list.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** The stream of a response: text and summaries in deltas, then each item. */
function streamed(output: Body[]): string {
  return events(
    ...output.flatMap((item): Body[] => {
      const deltas: Body[] = [];
      if (item.type === "message") {
        for (const word of item.content[0].text.split(/(?<= )/)) {
          deltas.push({ type: "response.output_text.delta", delta: word });
        }
      }
      if (item.type === "reasoning") {
        for (const part of item.summary) {
          deltas.push({ type: "response.reasoning_summary_part.added" });
          deltas.push({ type: "response.reasoning_summary_text.delta", delta: part.text });
        }
      }
      return [...deltas, { type: "response.output_item.done", item }];
    }),
    { type: "response.completed", response: completed(output) },
  );
}

async function collect(stream: AsyncIterable<ModelResult>): Promise<ModelResult[]> {
  const results: ModelResult[] = [];
  for await (const result of stream) results.push(result);
  return results;
}

/** One message of a stream's chunks, its text before its calls, as callers merge them. */
function merged(results: ModelResult[]): ModelMessage {
  const messages = results.flatMap((result) => result.messages) as ModelMessage[];
  const text = messages
    .flatMap((message) => message.contents)
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
  const toolCalls = messages.flatMap((message) => message.toolCalls);
  return {
    role: "model",
    contents: [{ text }, ...toolCalls.map((toolCall) => ({ toolCall }))],
    toolCalls,
    thinking: messages.map((message) => message.thinking ?? "").join(""),
    thinkingMeta: {
      blocks: messages.flatMap((message) => (message.thinkingMeta?.blocks as unknown[]) ?? []),
    },
  };
}

const lookup = tool({
  name: "lookup",
  description: "Looks something up.",
  input: object({ query: string() }),
  fn: ({ query }) => `found ${query}`,
});

const hi: Message[] = [{ role: "user", contents: "Hi" }];

test("generate sends a stateless request and normalizes the response", async () => {
  const { model, bodies, urls } = fake(completed(interleaved));
  const result = await model.generate({
    modelId: "gpt-5.5",
    messages: hi,
    system: "Be brief.",
    tools: [lookup],
    options: { reasoning: { effort: "high" }, tool_choice: "auto" },
  });

  expect(urls[0]).toMatch(/\/v1\/responses$/);
  expect(bodies[0]).toStrictEqual({
    store: false,
    reasoning: { effort: "high" },
    tool_choice: "auto",
    model: "gpt-5.5",
    instructions: "Be brief.",
    input: [{ type: "message", role: "user", content: "Hi" }],
    tools: [
      {
        type: "function",
        name: "lookup",
        description: "Looks something up.",
        parameters: lookup.jsonSchema,
        strict: false,
      },
    ],
    stream: false,
  });

  const message = result.messages[0] as ModelMessage;
  const calls = [
    { id: "call_a", name: "lookup", props: { query: "a" } },
    { id: "call_b", name: "lookup", props: { query: "b" } },
  ];
  expect(message.toolCalls).toStrictEqual(calls);
  expect(message.contents).toStrictEqual([
    { text: "Let me look. " },
    { toolCall: calls[0] },
    { text: "And b." },
    { toolCall: calls[1] },
  ]);
  expect(message.thinking).toBe("First,\n\nthen");
  expect(result.usage).toStrictEqual({
    inputTokens: 100,
    outputTokens: 30,
    totalTokens: 130,
    cacheReadInputTokens: 60,
    cacheWriteInputTokens: 20,
    thinkingTokens: 12,
  });
});

test("an agent's model gets its reasoning back with the tool's result", async () => {
  const first = [reasoning("rs_1"), call("call_a", "lookup", '{"query":"a"}')];
  const { model, bodies } = fake(completed(first), completed([said("msg_1", "Done")]));
  await agent({ model, modelId: "gpt-5.5", systemPrompt: "", tools: [lookup] }).run("Look up a");

  expect(bodies).toHaveLength(2);
  expect(bodies[1].input.slice(-3)).toStrictEqual([
    ...first,
    { type: "function_call_output", call_id: "call_a", output: "found a" },
  ]);
});

test("a response is replayed item by item, also from JSON", () => {
  const message = openAIResponsesModelMessageFrom(interleaved as never);
  const stored = JSON.parse(JSON.stringify(message)) as ModelMessage;
  expect(openAIResponsesInputFrom([stored])).toStrictEqual(interleaved);
});

test("a stream's merged chunks are replayed as the response was", async () => {
  const { model, bodies } = fake(streamed(interleaved));
  const results = await collect(await model.stream({ modelId: "gpt-5.5", messages: hi }));
  expect(bodies[0].stream).toBe(true);

  const message = merged(results);
  expect(message.contents[0]).toStrictEqual({ text: "Let me look. And b." });
  expect(message.thinking).toBe("First,\n\nthen");
  expect(message.toolCalls.map(({ id }) => id)).toStrictEqual(["call_a", "call_b"]);
  expect(openAIResponsesInputFrom([message])).toStrictEqual(interleaved);

  expect(results.at(-1)).toMatchObject({ messages: [], usage: { totalTokens: 130 } });
  expect(results.filter((result) => result.usage)).toHaveLength(1);
});

test("a message changed since is sent without its reasoning", () => {
  const message = openAIResponsesModelMessageFrom(interleaved as never);
  const types = (changed: ModelMessage) =>
    openAIResponsesInputFrom([changed]).map((item) => item.type);

  const shortened = message.contents.map((part) => ("text" in part ? { text: "…" } : part));
  expect(types({ ...message, contents: shortened })).toStrictEqual([
    "message",
    "function_call",
    "function_call",
  ]);
  expect(types({ ...message, toolCalls: message.toolCalls.slice(1) })).toStrictEqual([
    "message",
    "function_call",
  ]);
});

test("reasoning that nothing follows, or that isn't encrypted, isn't replayed", () => {
  const cutOff = openAIResponsesModelMessageFrom([said("msg_1", "Hm"), reasoning("rs_1")] as never);
  expect(openAIResponsesInputFrom([cutOff])).toStrictEqual([said("msg_1", "Hm")]);

  const onlyReasoning = openAIResponsesModelMessageFrom([reasoning("rs_1")] as never);
  expect(openAIResponsesInputFrom([onlyReasoning])).toStrictEqual([]);

  const stored = openAIResponsesModelMessageFrom([
    { type: "reasoning", id: "rs_1", summary: [] },
    said("msg_1", "Hm"),
  ] as never);
  expect(openAIResponsesInputFrom([stored])).toStrictEqual([said("msg_1", "Hm")]);
});

test("thinking stays with the provider that made it", () => {
  const claudes: ModelMessage = {
    role: "model",
    contents: [{ text: "Hm" }],
    toolCalls: [],
    thinking: "hm",
    thinkingMeta: {
      blocks: [{ provider: "anthropic", type: "thinking", thinking: "hm", signature: "sig" }],
    },
  };
  expect(openAIResponsesInputFrom([claudes])).toStrictEqual([
    { type: "message", role: "assistant", content: "Hm" },
  ]);

  const ours = openAIResponsesModelMessageFrom([reasoning("rs_1"), said("msg_1", "Hm")] as never);
  for (const sent of [anthropicMessagesFrom([ours]), mistralMessagesFrom([ours])]) {
    expect(JSON.stringify(sent)).toContain("Hm");
    expect(JSON.stringify(sent)).not.toContain("encrypted");
  }
});

test("files go with user messages and tool results", () => {
  const png = { file: { mimeType: "image/png", data: "AA==" } };
  const image = { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AA==" };
  expect(
    openAIResponsesInputFrom([
      {
        role: "user",
        contents: [
          { text: "See" },
          png,
          { file: { mimeType: "application/pdf", data: "AA==", name: "a.pdf" } },
          { file: { mimeType: "application/pdf", url: "https://example.com/b.pdf" } },
        ],
      },
      {
        role: "tool",
        contents: [
          { toolResult: { id: "call_a", name: "shot", result: { output: "ok" }, files: [png] } },
          { toolResult: { id: "call_b", name: "shot", result: { error: "no" } } },
        ],
      },
    ]),
  ).toStrictEqual([
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "See" },
        image,
        {
          type: "input_file",
          filename: "a.pdf",
          file_data: "data:application/pdf;base64,AA==",
        },
        { type: "input_file", file_url: "https://example.com/b.pdf" },
      ],
    },
    {
      type: "function_call_output",
      call_id: "call_a",
      output: [{ type: "input_text", text: "ok" }, image],
    },
    { type: "function_call_output", call_id: "call_b", output: "no" },
  ]);

  expect(() =>
    openAIResponsesInputFrom([
      { role: "user", contents: [{ file: { mimeType: "audio/wav", data: "AA==" } }] },
    ]),
  ).toThrow(RangeError);
});

test("a refusal is text", () => {
  const item = { ...said("msg_1", ""), content: [{ type: "refusal", refusal: "I can't." }] };
  expect(openAIResponsesModelMessageFrom([item] as never).contents).toStrictEqual([
    { text: "I can't." },
  ]);
});

test("failed, cut off and malformed responses throw", async () => {
  const failed = { id: "resp", status: "failed", error: { message: "overloaded" }, output: [] };
  const broken = call("call_a", "lookup", '{"query":');
  const generate = (reply: Body) =>
    fake(reply).model.generate({ modelId: "gpt-5.5", messages: hi });
  const stream = async (reply: string) =>
    await collect(await fake(reply).model.stream({ modelId: "gpt-5.5", messages: hi }));

  await expect(generate(failed)).rejects.toThrow("overloaded");
  await expect(generate(completed([broken]))).rejects.toThrow('arguments for tool "lookup"');
  await expect(stream(events({ type: "response.failed", response: failed }))).rejects.toThrow(
    "overloaded",
  );
  await expect(stream(events({ type: "error", message: "gone" }))).rejects.toThrow("gone");
  await expect(
    stream(events({ type: "response.output_text.delta", delta: "Hal" })),
  ).rejects.toThrow("ended before");
});
