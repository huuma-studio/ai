import { expect, test } from "vite-plus/test";
import { object, string } from "@huuma/validate";
import type { Message, ModelMessage } from "../../src/mod.ts";
import type { ModelResult } from "../../src/model/mod.ts";
import { agent } from "../../src/agent/mod.ts";
import { tool } from "../../src/tools/mod.ts";
import { anthropicMessagesFrom } from "../anthropic/mod.ts";
import { mistralMessagesFrom } from "../mistral/mod.ts";
import { openAIResponsesInputFrom } from "../openai/mod.ts";
import {
  googleInteractions,
  googleInteractionsInputFrom,
  googleInteractionsModelMessageFrom,
} from "./mod.ts";

type Body = Record<string, any>;

const usage = {
  total_input_tokens: 100,
  total_cached_tokens: 60,
  total_output_tokens: 18,
  total_thought_tokens: 12,
  total_tool_use_tokens: 5,
  total_tokens: 135,
};

const thought = (signature: string, summary?: string) => ({
  type: "thought",
  signature,
  ...(summary && { summary: [{ type: "text", text: summary }] }),
});
const said = (text: string) => ({ type: "model_output", content: [{ type: "text", text }] });
const call = (id: string, args: Body) => ({
  type: "function_call",
  id,
  name: "lookup",
  arguments: args,
});

/** Thoughts and text between the calls: the order a model message alone can't tell. */
const interleaved = [
  thought("sig-1", "First, then"),
  said("Let me look. "),
  thought("sig-2", "Now b"),
  // Calls may be signed too.
  { ...call("call_a", { query: "a" }), signature: "sig-call" },
  said("And b."),
  call("call_b", { query: "b" }),
];

const interaction = (steps: unknown[], status = "completed") => ({
  id: "int",
  status,
  steps,
  usage,
});

/** A model whose responses are `replies`, one after the other, and what it was sent. */
function fake(...replies: (Body | string | Response)[]) {
  const bodies: Body[] = [];
  const urls: string[] = [];
  const model = googleInteractions({
    apiKey: "test",
    httpOptions: {
      fetch: async (input: unknown, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        urls.push(request.url);
        bodies.push((await request.json()) as Body);
        const reply = replies.shift();
        if (reply instanceof Response) return reply;
        return typeof reply === "string"
          ? new Response(reply, { headers: { "content-type": "text/event-stream" } })
          : Response.json(reply);
      },
    },
  });
  return { model, bodies, urls };
}

const events = (...list: Body[]) =>
  [
    ...list.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`),
    "event: done\ndata: [DONE]\n\n",
  ].join("");

const ended = (status = "completed", more: Body = {}) => ({
  event_type: "interaction.completed",
  interaction: { id: "int", status, usage, ...more },
});

/** The events of steps as Google sends them: each starts with its first word, if any. */
function stepEvents(steps: Body[]): Body[] {
  return steps.flatMap((step, index): Body[] => {
    const delta = (value: Body) => ({ event_type: "step.delta", index, delta: value });
    const start = (value: Body) => ({ event_type: "step.start", index, step: value });
    const stop = { event_type: "step.stop", index };
    if (step.type === "model_output") {
      const [first, ...rest] = step.content[0].text.split(/(?<= )/) as string[];
      return [start(said(first)), ...rest.map((text) => delta({ type: "text", text })), stop];
    }
    if (step.type === "function_call") {
      const args = JSON.stringify(step.arguments);
      return [
        start({ ...step, arguments: {} }),
        delta({ type: "arguments_delta", arguments: args.slice(0, 4) }),
        delta({ type: "arguments_delta", arguments: args.slice(4) }),
        stop,
      ];
    }
    const { signature, summary, ...rest } = step;
    return [
      start({ ...rest, signature: "" }),
      ...((summary as Body[]) ?? []).map((content) => delta({ type: "thought_summary", content })),
      delta({ type: step.type === "thought" ? "thought_signature" : step.type, signature }),
      stop,
    ];
  });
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
    contents: [...(text ? [{ text }] : []), ...toolCalls.map((toolCall) => ({ toolCall }))],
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

const modelId = "gemini-helium";
const hi: Message[] = [{ role: "user", contents: "Hi" }];

test("generate sends a stateless request and normalizes the interaction", async () => {
  const { model, bodies, urls } = fake(interaction(interleaved, "requires_action"));
  const result = await model.generate({
    modelId,
    messages: hi,
    system: "Be brief.",
    tools: [lookup],
    options: { generation_config: { thinking_level: "high", tool_choice: "auto" } },
  });

  expect(urls[0]).toMatch(/\/v1\/interactions$/);
  expect(bodies[0]).toStrictEqual({
    store: false,
    generation_config: { thinking_level: "high", tool_choice: "auto" },
    model: modelId,
    input: [{ type: "user_input", content: [{ type: "text", text: "Hi" }] }],
    system_instruction: "Be brief.",
    tools: [
      {
        type: "function",
        name: "lookup",
        description: "Looks something up.",
        parameters: lookup.jsonSchema,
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
  expect(message.thinking).toBe("First, then\n\nNow b");
  expect(result.usage).toStrictEqual({
    inputTokens: 105,
    outputTokens: 30,
    totalTokens: 135,
    cacheReadInputTokens: 60,
    thinkingTokens: 12,
  });
});

test("an agent's model gets its thoughts back with the tool's result", async () => {
  const first = [thought("sig-1"), { ...call("call_a", { query: "a" }), signature: "sig-call" }];
  const { model, bodies } = fake(interaction(first), interaction([said("Done")]));
  await agent({ model, modelId, systemPrompt: "", tools: [lookup] }).run("Look up a");

  expect(bodies).toHaveLength(2);
  expect(bodies[1].input.slice(-3)).toStrictEqual([
    ...first,
    {
      type: "function_result",
      call_id: "call_a",
      name: "lookup",
      result: [{ type: "text", text: "found a" }],
    },
  ]);
});

test("an interaction is replayed step by step, also from JSON", () => {
  const video = [
    { type: "processing_call", id: "p1", signature: "sig-p" },
    { type: "processing_result", call_id: "p1", signature: "sig-r" },
  ];
  const steps = [...video, ...interleaved];
  const message = googleInteractionsModelMessageFrom(steps as never);
  const stored = JSON.parse(JSON.stringify(message)) as ModelMessage;
  expect(googleInteractionsInputFrom([stored])).toStrictEqual(steps);
});

test("a stream's merged chunks are replayed as the interaction was", async () => {
  const steps = [{ type: "processing_call", id: "p1", signature: "sig-p" }, ...interleaved];
  const { model, bodies } = fake(events(...stepEvents(steps), ended("requires_action")));
  const results = await collect(await model.stream({ modelId, messages: hi }));
  expect(bodies[0].stream).toBe(true);

  const message = merged(results);
  expect(message.contents[0]).toStrictEqual({ text: "Let me look. And b." });
  expect(message.thinking).toBe("First, then\n\nNow b");
  expect(message.toolCalls.map(({ props }) => props)).toStrictEqual([
    { query: "a" },
    { query: "b" },
  ]);
  expect(googleInteractionsInputFrom([message])).toStrictEqual(steps);

  expect(results.at(-1)).toMatchObject({ messages: [], usage: { totalTokens: 135 } });
  expect(results.filter((result) => result.usage)).toHaveLength(1);
});

test("a long answer that takes several interactions is one, its usage summed", async () => {
  const { model, bodies } = fake(
    events(
      ...stepEvents([said("One, ")]),
      ended("requires_continuation", { continuation_token: "next" }),
    ),
    events(...stepEvents([said("two.")]), ended()),
  );
  const results = await collect(await model.stream({ modelId, messages: hi }));

  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toMatchObject({ continuation_token: "next", store: false });
  const message = merged(results);
  expect(message.contents).toStrictEqual([{ text: "One, two." }]);
  expect(googleInteractionsInputFrom([message])).toStrictEqual([said("One, "), said("two.")]);
  expect(results.at(-1)?.usage?.totalTokens).toBe(270);
});

test("a message changed since is sent without its thoughts", () => {
  const message = googleInteractionsModelMessageFrom(interleaved as never);
  const types = (changed: ModelMessage) =>
    googleInteractionsInputFrom([changed]).map((step) => step.type);

  const shortened = message.contents.map((part) => ("text" in part ? { text: "…" } : part));
  expect(types({ ...message, contents: shortened })).toStrictEqual([
    "model_output",
    "function_call",
    "function_call",
  ]);
  expect(types({ ...message, toolCalls: message.toolCalls.slice(1) })).toStrictEqual([
    "model_output",
    "function_call",
  ]);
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
  expect(googleInteractionsInputFrom([claudes])).toStrictEqual([said("Hm")]);

  const ours = googleInteractionsModelMessageFrom([thought("sig-1"), said("Hm")] as never);
  for (const sent of [
    anthropicMessagesFrom([ours]),
    mistralMessagesFrom([ours]),
    openAIResponsesInputFrom([ours]),
  ]) {
    expect(JSON.stringify(sent)).toContain("Hm");
    expect(JSON.stringify(sent)).not.toContain("sig-1");
  }
});

test("files go with user messages and tool results", () => {
  const png = { file: { mimeType: "image/png", data: "AA==" } };
  const image = { type: "image", mime_type: "image/png", data: "AA==" };
  expect(
    googleInteractionsInputFrom([
      { role: "system", contents: "Be brief." },
      {
        role: "user",
        contents: [
          { text: "See" },
          png,
          { file: { mimeType: "audio/wav", data: "AA==" } },
          { file: { mimeType: "video/mp4", data: "AA==" } },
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
    { type: "user_input", content: [{ type: "text", text: "Be brief." }] },
    {
      type: "user_input",
      content: [
        { type: "text", text: "See" },
        image,
        { type: "audio", mime_type: "audio/wav", data: "AA==" },
        { type: "video", mime_type: "video/mp4", data: "AA==" },
        { type: "document", mime_type: "application/pdf", uri: "https://example.com/b.pdf" },
      ],
    },
    {
      type: "function_result",
      call_id: "call_a",
      name: "shot",
      result: [{ type: "text", text: "ok" }, image],
    },
    {
      type: "function_result",
      call_id: "call_b",
      name: "shot",
      result: [{ type: "text", text: "no" }],
      is_error: true,
    },
  ]);
});

test("failed, blocked, cut off and malformed answers throw", async () => {
  const generate = (reply: Body | Response) =>
    fake(reply).model.generate({ modelId, messages: hi });
  const stream = async (...list: Body[]) =>
    await collect(await fake(events(...list)).model.stream({ modelId, messages: hi }));

  await expect(
    generate({ ...interaction([], "failed"), errors: [{ message: "overloaded" }] }),
  ).rejects.toThrow("overloaded");
  await expect(
    generate(
      Response.json({ error: { code: "safety", message: "Request blocked" } }, { status: 400 }),
    ),
  ).rejects.toThrow("Request blocked");
  await expect(generate(interaction([thought("sig-1")], "incomplete"))).rejects.toThrow(
    "no content (status: incomplete)",
  );
  await expect(
    generate(interaction([{ type: "model_output", error: { message: "malformed call" } }])),
  ).rejects.toThrow("malformed call");

  await expect(stream(ended("failed"))).rejects.toThrow("failed");
  await expect(stream({ event_type: "error", error: { message: "gone" } })).rejects.toThrow("gone");
  await expect(stream(...stepEvents([thought("sig-1")]), ended("incomplete"))).rejects.toThrow(
    "no content (status: incomplete)",
  );
  await expect(stream(...stepEvents([said("Hal")]))).rejects.toThrow("ended before");
  await expect(
    stream(
      { event_type: "step.start", index: 0, step: call("call_a", {}) },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"q' } },
      { event_type: "step.stop", index: 0 },
    ),
  ).rejects.toThrow('arguments for tool "lookup"');
});

test("a text cut off by the token limit is kept", async () => {
  const { model } = fake(interaction([said("Once upon")], "incomplete"));
  const result = await model.generate({ modelId, messages: hi });
  expect((result.messages[0] as ModelMessage).contents).toStrictEqual([{ text: "Once upon" }]);
});
