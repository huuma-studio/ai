# @huuma/ai

Composable AI primitives for TypeScript: unified chat-model adapters,
agent orchestration, workflows, and tool factories. Runs on Node.js, Deno and
Bun.

## Install

```sh
pnpm add jsr:@huuma/ai   # Node.js
deno add jsr:@huuma/ai   # Deno
```

## Example

```typescript
import { agent } from "@huuma/ai/agent";
import { openai } from "@huuma/ai/models/openai";
import { cli } from "@huuma/ai/tools";

const assistant = agent({
  model: openai({ apiKey: process.env.OPENAI_API_KEY }),
  modelId: "gpt-5.5",
  systemPrompt: "You are a concise TypeScript assistant.",
  tools: [cli({ allowedCommands: ["node"] })],
});

const messages = await assistant.run("Check the current Node.js version.");
console.log(messages.at(-1));
```

A run makes at most 100 model calls by default and then rejects, so a model
that keeps requesting tools cannot loop and bill without bound. Set
`maxModelCalls` on the agent to change the cap (`Infinity` disables it), or on a
single run to lower it. Pass a `signal` to stop a run early: `run()` rejects with
the abort reason, and the signal reaches the model adapter, every tool call,
and any `subagent` run the agent started. A model call has no timeout of its
own — a provider that accepts the request but never responds would hold the
run forever — so pass `modelTimeout` (agent-level or per run, the per-run value
lowering the agent-level one) to bound each model call: the run rejects with a
`TimeoutError` when a call outlives the deadline, and the deadline reaches the
model adapter so the request is cancelled, not abandoned. When the `signal`
aborts first, the run rejects with its reason instead.

```typescript
const controller = new AbortController();
setTimeout(() => controller.abort(), 60_000);

await assistant.run("Upgrade the dependencies.", [], {
  signal: controller.signal,
  maxModelCalls: 20,
  modelTimeout: 30_000,
});
```

The adapters accept the same deadline directly as `timeout` on `generate()` and
`stream()`. It limits the total duration of the call — for a stream, including
the full body — rather than acting as an idle timeout, and it keeps running
until the stream is fully iterated or closed with `return()`. The Anthropic,
OpenAI and Z.AI SDKs keep their own per-request timeout (10 minutes by default)
and retries underneath the deadline; with a `modelTimeout` above 10 minutes,
the SDK's `APIConnectionTimeoutError` ("Request timed out.") fires first. Raise
the client's `timeout` option (Anthropic, OpenAI) to go beyond it.

## Model call retry

Every adapter makes exactly one provider request per `generate()` and
`stream()` call, so one transient blip — a 429, a 5xx, a connection reset —
rejects the call and fails an `Agent.run`. `withRetries()` wraps any adapter
and retries those transient failures with bounded exponential backoff; the
agent takes a wrapped model unchanged, and keeps its typing:

```typescript
import { agent } from "jsr:@huuma/ai/agent";
import { withRetries } from "jsr:@huuma/ai/model";
import { openai } from "jsr:@huuma/ai/models/openai";

const assistant = agent({
  model: withRetries(openai({
    apiKey: Deno.env.get("OPENAI_API_KEY"),
    maxRetries: 0, // do not stack the SDK's retries on the decorator's
  })),
  modelId: "gpt-5.5",
  systemPrompt: "You are a concise TypeScript assistant.",
  tools: [cli({ allowedCommands: ["deno"] })],
});
```

`retries` (default `2`) is the number of additional attempts after the
initial call — `0` disables retrying, and the last error propagates
unchanged either way. The backoff doubles per attempt from `baseDelayMs`
(250) up to `capDelayMs` (5,000), each delay jittered by a factor in
`[0.5, 1.0)`, and a `Retry-After` hint on the error is honored as the
minimum delay (capped at 60 s). `shouldRetry(error, attempt)` replaces the
built-in classification entirely.

Classification is provider-agnostic. A duck-typed status decides first —
the OpenAI and Anthropic SDKs put it on `status`, Mistral on `statusCode`,
Ollama on `status_code` — with 408, 409, 429, and 5xx transient and other
4xx permanent. Message heuristics cover plain errors: `timed out`,
`connection reset`, `fetch failed`, and `overloaded` are transient;
`unauthorized`, `invalid api key`, and `invalid request` are permanent.
Anything unrecognized is transient — attempts are bounded, so a wasted
retry is cheaper than an avoidable failure. Cancellation is never retried:
errors named `AbortError` or `TimeoutError` (the model-deadline convention
above) fail fast, so a run's `modelTimeout` contract holds with a wrapped
model too.

Streams retry only until the first chunk is forwarded: a failing connection
retries the `stream()` promise, a failure before the first forwarded chunk
replays the stream, and a failure after it — or inside delivered output —
propagates unchanged, since re-issuing would duplicate already-delivered
output.

The wrapped SDK clients retry on their own, so keep attempts from
multiplying: pass `maxRetries: 0` to the OpenAI and Anthropic adapters'
options and `retryConfig: { strategy: "none" }` to Mistral. Ollama, Google,
and the Z.AI adapter expose no retry knobs — the decorator is what gives
them retries at all. A retried call re-bills its tokens when the provider
processed the failed attempt before failing; retrying only transient
classifications mitigates this, but the spend does not disappear.

Design record: `docs/adr/0006-model-call-retry-as-a-base-model-decorator.md`.

CLI commands run with stdin closed, and their output is streamed under a size
cap: the tool keeps at most 512 KiB of stdout and stderr combined
(`maxOutputBytes`, counted once JSON-escaped for the model request), discards
the rest while the command runs to its exit, and returns the kept prefix with
a `…[output truncated at 512 KiB]` note — a chatty command can neither exhaust
memory nor produce a tool result too large for the next model request, however
the bytes escape. Tools that can prompt or open a pager should
also receive their command-specific non-interactive environment settings. For
example, configure GitHub CLI like this:

```typescript
const gh = cli({
  allowedCommands: ["gh"],
  // Only enable when child processes run in an external OS sandbox.
  allowUnsafeEnvironmentVariables: true,
  // Trusted configuration overrides same-named values supplied by the agent.
  env: { GIT_TERMINAL_PROMPT: "0" },
});

await gh.call({
  command: "gh",
  args: ["pr", "view", "--json", "title"],
  env: {
    GH_PROMPT_DISABLED: "1",
    GH_PAGER: "cat",
  },
});
```

Per-call environment variables are disabled by default. Enabling
`allowUnsafeEnvironmentVariables` permits arbitrary string-valued variables and
means `allowedCommands` is no longer a security boundary: variables such as
`PATH`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, and runtime-specific options can
execute additional code. Only enable it when child processes are protected by
an external OS sandbox. Trusted `CliToolOptions.env` values remain available
without the unsafe opt-in and override same-named per-call values.

Set `GH_TOKEN` or `GITHUB_TOKEN` in the parent process when non-interactive
authentication is needed; child commands inherit the parent environment. Keep
secrets in the parent or trusted tool configuration rather than exposing them
through model-generated tool calls.

The same agent can be backed by Mistral:

```typescript
import { agent } from "@huuma/ai/agent";
import { mistral } from "@huuma/ai/models/mistral";

const assistant = agent({
  model: mistral({ apiKey: process.env.MISTRAL_API_KEY }),
  modelId: "mistral-large-latest",
  systemPrompt: "You are a concise TypeScript assistant.",
});
```

The same agent can be backed by Z.AI (GLM Coding Plan):

```typescript
import { agent } from "@huuma/ai/agent";
import { zai } from "@huuma/ai/models/zai";

const assistant = agent({
  model: zai({ apiKey: process.env.ZAI_CODING_API_KEY! }),
  modelId: "glm-5.3",
  systemPrompt: "You are a concise TypeScript assistant.",
});
```

The Z.AI adapter targets the **GLM Coding Plan** endpoint at
`https://api.z.ai/api/coding/paas/v4/` by default. Supported model IDs are
`glm-5.3`, `glm-5-turbo`, and `glm-4.7` (requests for GLM-5.2/GLM-5.1
auto-route to GLM-5.3). The API is fully OpenAI Chat Completions-compatible,
so the adapter wraps the OpenAI SDK with a pre-configured base URL.

Z.AI-specific options — `thinking`, `reasoning_effort`, `do_sample`, and
`tool_stream` — are passed through the `options` field:

```typescript
import { zai } from "@huuma/ai/models/zai";
import { cli } from "@huuma/ai/tools";

const model = zai({ apiKey: process.env.ZAI_CODING_API_KEY! });

// Generation with thinking controls
const result = await model.generate({
  modelId: "glm-4.7",
  messages: [{ role: "user", contents: "Debug this function." }],
  options: {
    thinking: { type: "enabled", clear_thinking: false },
    reasoning_effort: "max",
  },
});

// Streaming with tools
const stream = await model.stream({
  modelId: "glm-5.3",
  messages: [{ role: "user", contents: "List the files in this directory." }],
  tools: [cli({ allowedCommands: ["ls"] })],
  options: { reasoning_effort: "high" },
});
```

Preserved Thinking is enabled by default on the Coding Plan endpoint. The
adapter round-trips `reasoning_content` in assistant messages so that prior
thinking state carries across tool-call iterations — sending incomplete or
missing thinking blocks degrades model performance and cache hit rates.

### OpenAI Responses API

`openai()` calls Chat Completions, which OpenAI-compatible providers offer too.
OpenAI's newer reasoning models only call tools while they reason through the
Responses API; use `openaiResponses()` for them:

```typescript
import { agent } from "@huuma/ai/agent";
import { openaiResponses } from "@huuma/ai/models/openai";
import { cli } from "@huuma/ai/tools";

const assistant = agent({
  model: openaiResponses({ apiKey: process.env.OPENAI_API_KEY }),
  modelId: "gpt-5.5",
  systemPrompt: "You are a concise TypeScript assistant.",
  tools: [cli({ allowedCommands: ["node"] })],
});
```

Requests are stateless (`store: false`): OpenAI keeps nothing of the
conversation. The model's reasoning comes back encrypted in
`thinkingMeta.blocks` and is sent again with the history, so the model goes on
from it after a tool call. Agents do this on their own; if you merge the chunks
of `stream()` into one message yourself, concatenate their
`thinkingMeta.blocks` too. Encrypted reasoning only works with the OpenAI
organization it was made for.

### Gemini Interactions API

`google()` calls `generateContent`, which Google supports but considers legacy.
`googleInteractions()` calls its successor, the API Google recommends and
releases new capabilities for:

```typescript
import { agent } from "@huuma/ai/agent";
import { googleInteractions } from "@huuma/ai/models/google";
import { cli } from "@huuma/ai/tools";

const assistant = agent({
  model: googleInteractions({ apiKey: process.env.GEMINI_API_KEY }),
  modelId: "gemini-helium",
  systemPrompt: "You are a concise TypeScript assistant.",
  tools: [cli({ allowedCommands: ["node"] })],
});
```

Requests are stateless (`store: false`): by default, Google would keep them for
up to 55 days. The model's thoughts come back signed in `thinkingMeta.blocks`
and are sent again with the history, as Google requires. Agents do this on their
own; if you merge the chunks of `stream()` into one message yourself,
concatenate their `thinkingMeta.blocks` too.

To have Gemini answer without calling tools, pass
`options: { generation_config: { tool_choice: "none" } }` and keep `tools`:
leaving them out would invalidate its prompt cache.

### Claude in long conversations

Agents and chats send their whole history with every call, and may compact it
along the way. Two options of the Anthropic adapter are meant for that; they
apply to every call of the model, also the ones an agent makes:

```typescript
import { anthropic } from "@huuma/ai/models/anthropic";

const model = anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  // Reuses the unchanged start of the conversation from Anthropic's prompt cache.
  promptCaching: true,
  // Leaves out Claude's earlier thinking when the history before it changed
  // (newer models reject it otherwise).
  historyEdits: "drop-thinking",
});
```

Answers may take up to 64000 output tokens; `maxTokens` next to these options
changes that, e.g. for a model with a lower limit.

To have Claude answer without calling tools, pass
`options: { toolChoice: { type: "none" } }` and keep `tools`: leaving them out
would invalidate the cache and Claude's earlier thinking.

`usage.inputTokens` is the whole prompt, cached tokens included; the cached part
is also in `cacheReadInputTokens` and `cacheWriteInputTokens`.

An agent can delegate tasks to another agent through the `subagent` tool. The
sub-agent runs its own loop and only its final answer reaches the parent:

```typescript
import { agent } from "@huuma/ai/agent";
import { openai } from "@huuma/ai/models/openai";
import { cli, subagent } from "@huuma/ai/tools";

const researcher = agent({
  model: openai({ apiKey: process.env.OPENAI_API_KEY }),
  modelId: "gpt-5.5",
  systemPrompt: "You research topics and answer concisely.",
  tools: [cli({ allowedCommands: ["node"] })],
});

const assistant = agent({
  model: openai({ apiKey: process.env.OPENAI_API_KEY }),
  modelId: "gpt-5.5",
  systemPrompt: "You are a concise TypeScript assistant.",
  tools: [
    subagent({
      name: "research",
      description:
        "Delegate research tasks. Provide a self-contained prompt with all needed context.",
      agent: researcher,
    }),
  ],
});
```

## Media input

User messages and agent prompts can carry files next to text. A file part
holds an IANA MIME type plus either base64 `data` (no data-URL prefix) or a
publicly reachable `url` — exactly one of the two:

```typescript
import { agent } from "@huuma/ai/agent";
import { anthropic } from "@huuma/ai/models/anthropic";

const assistant = agent({
  model: anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }),
  modelId: "claude-sonnet-4-6",
  systemPrompt: "You describe images concisely.",
});

import { readFile } from "node:fs/promises";

const image = await readFile("photo.png");
const messages = await assistant.run([
  { text: "What is in this image?" },
  {
    file: {
      mimeType: "image/png",
      data: image.toString("base64"),
    },
  },
]);
console.log(messages.at(-1));
```

What each adapter supports:

| Provider | Image | PDF | Audio | By URL |
| --- | --- | --- | --- | --- |
| Anthropic | ✓ (jpeg/png/gif/webp as base64) | ✓ | ✗ | ✓ image + PDF |
| OpenAI | ✓ | ✓ (base64 only) | ✓ wav/mp3 (base64 only) | ✓ images only |
| OpenAI Responses | ✓ | ✓ | ✗ | ✓ image + PDF |
| Z.AI | ✓ | ✓ (base64 only) | ✓ wav/mp3 (base64 only) | ✓ images only |
| Google Gemini (both APIs) | ✓ | ✓ | ✓ (+ video) | ✓ |
| Mistral | ✓ | ✓ (URL only) | ✓ | ✓ |
| Ollama | ✓ (base64 only) | ✗ | ✗ | ✗ |

Unsupported mimeType/source combinations throw a `RangeError` at request
time — no part is ever dropped silently, and adapters never fetch URLs
into bytes themselves.

### Media from tools

Tools can return media alongside their output by wrapping the return
value with `toolOutput`:

```typescript
import { tool, toolOutput } from "@huuma/ai/tools";
import { object, string } from "@huuma/validate";
import { Buffer } from "node:buffer";

const screenshot = tool({
  name: "screenshot",
  description: "Take a screenshot of a page.",
  input: object({ url: string() }),
  fn: async ({ url }) => {
    const png = await capture(url); // Uint8Array
    return toolOutput("Screenshot captured.", [
      { file: { mimeType: "image/png", data: Buffer.from(png).toString("base64") } },
    ]);
  },
});
```

The files land on the tool result's `files` field and are delivered to
the model in a provider-dependent way:

| Provider | Delivery |
| --- | --- |
| Anthropic | native — content blocks inside `tool_result` |
| Google Gemini | native — `FunctionResponse` parts, or content of `function_result` |
| OpenAI | synthetic user message after the tool messages |
| OpenAI Responses | native — parts of `function_call_output` |
| Z.AI | synthetic user message after the tool messages |
| Mistral | synthetic user message after the tool messages |
| Ollama | synthetic user message (base64 images only) |

The synthetic user message exists only on the wire — shared history keeps
the canonical `files` shape, so the same history replayed against a
native provider uses its native path. Per-file support and throw rules
match the user-message table above; files are never silently dropped.

The bundled `image()` factory gives agents a ready-made way to load
images from disk: its `read_image` tool sniffs the MIME type from magic
bytes — never the file extension — and attaches the image through the
mechanism above:

```typescript
import { agent } from "@huuma/ai/agent";
import { openai } from "@huuma/ai/models/openai";
import { image } from "@huuma/ai/tools";

const assistant = agent({
  model: openai({ apiKey: process.env.OPENAI_API_KEY }),
  modelId: "gpt-5.5",
  systemPrompt: "You describe images concisely.",
  tools: [image()],
});

// The model calls read_image with { path: "./photo.png" } and the image
// arrives as an image/png file part on the tool result.
const messages = await assistant.run("What is in ./photo.png?");
```

PNG, JPEG, GIF, and WebP — the four formats every mainstream provider
accepts — are supported out of the box, and only regular files are
attached; FIFOs, devices, and directories are rejected before any byte
is read. Files larger than `maxBytes` (5 MB by default, the strictest
mainstream provider cap) fail fast with a descriptive error instead of
surfacing opaque provider errors at request time; configure `maxBytes`
and `allowedMimeTypes` to tighten or loosen the defaults.

## What is included

- Shared message and content types in `@huuma/ai`.
- A common `BaseModel` interface in `@huuma/ai/model`, with library-level
  model-call retry via `withRetries()`.
- Model adapters for Anthropic Claude, OpenAI, Google Gemini, Mistral, Ollama,
  and Z.AI (GLM Coding Plan) in `@huuma/ai/models`.
- Agent orchestration in `@huuma/ai/agent`.
- Lightweight workflow primitives in `@huuma/ai/workflow`.
- Tool factories for CLI execution, file operations, image loading, grep,
  website fetching, web search, skill loading, sub-agent delegation, and MCP
  servers in `@huuma/ai/tools`.

## Bounded tool results

Tools that return text from sources of unknown size keep their results
bounded, so one large file or page cannot exhaust memory or produce a tool
result too large to send to the model. Each cut-off result ends with a note
telling the model what it got.

**`readFile()`** returns at most `maxBytes` of a file per call (512 KiB by
default, half of a 1 MiB request limit). The cap also covers the content's
size once JSON-escaped in the model request, so a file full of quotes or
control characters is cut earlier rather than growing past it. Larger files
stay fully readable: the model passes optional byte `offset` and `limit`
inputs, and each partial result ends with a note such as
`…[truncated: showing bytes 0–524287 of 3145728 bytes (3 MiB). Call read_file with offset 524288 to continue.]`
Files that fit in one read come back unchanged. FIFOs and devices are
rejected, since reading them may never end.

**`fetchWebsite()`** times out after `timeout` (30 s by default) and keeps
at most `maxBytes` of the page (2 MiB by default), cancelling the rest of
the download.

```typescript
import { fetchWebsite, readFile } from "@huuma/ai/tools";

const tools = [
  readFile({ maxBytes: 256 * 1024 }),
  fetchWebsite({ timeout: 10_000, maxBytes: 1024 * 1024 }),
];
```

Tool calls also honour cancellation: for `cli`, `readFile`, `fetchWebsite`,
web search, and MCP tools, the agent run's `signal` and the tool's `timeout`
stop the underlying process, read, download, or request rather than only
rejecting the call.

## MCP servers

`mcp()` connects to a Model Context Protocol server and exposes its tools as
ordinary tools — nothing else changes:

```typescript
import { mcp } from "@huuma/ai/tools";

const deepwiki = await mcp({
  name: "deepwiki", // model-visible tools become deepwiki_<tool>
  transport: { url: "https://mcp.deepwiki.com/mcp" }, // or { command, args } for stdio
});

const assistant = agent({ /* ... */ tools: [...deepwiki.tools()] });
// later — required, stdio transports own a child process:
await deepwiki.close();
```

Multi-server setups compose handles: `[...a.tools(), ...b.tools()]`. Tool
results flatten to text (`structuredContent` preferred); `image` and `audio`
content blocks land on the tool result's `files` field and are delivered
per provider exactly like media from tools above; execution failures
reported by the server surface as regular tool errors. stdio transports need
`--allow-run --allow-read --allow-env`; HTTP transports need `--allow-net`.

Cancellation reaches the server: aborting a tool call, or its `timeout`
firing, cancels the MCP request (the server receives
`notifications/cancelled`). `mcp({ signal })` cancels connecting and the
initial tool listing, and `refresh({ signal })` cancels a re-listing,
keeping the previous tools.

The client is built on `@modelcontextprotocol/client` 2.x and connects with
the 2025 initialize handshake, which every MCP server supports. Tool
definitions with a `title` field have it surfaced in the model-visible
description. `resource_link` content
blocks carry optional `description`, `size`, `title`, and `icons` fields.

**MRTR (Model Requesting Tool Result):** when a server returns an
`input_required` result, the tool call throws an error with the
server's text content (or a descriptive fallback) rather than silently
returning incomplete data. This client has no user-in-the-loop, so
interactive tool flows are not supported — the error surfaces to the agent
so it can self-correct or report the need for additional input. Servers built
on the v2 SDK resolve `input_required` themselves for 2025-era clients and
report a failure when they can't.

**Deprecated features:** Roots, Sampling, Logging, HTTP+SSE transport, and
OAuth Dynamic Client Registration are still functional in the SDK but are
not adopted by this client. New code should not rely on them; they may be
removed in a future spec revision.

Design record: `docs/adr/0002-mcp-servers-as-a-tool-factory.md`.

## Skills

`skills()` loads Agent-Skills-style `SKILL.md` folders from a directory and
exposes them as two tools implementing progressive disclosure: `list_skills`
returns cheap `{ name, description }` pairs, and `retrieve_skill` loads one
skill's full instructions plus the skill folder's absolute `path` so an agent
equipped with `files`/`grep`/`cli` can resolve bundled resources referenced
by relative path. Loading is lenient — a missing directory yields an empty
list and misconfigured skills warn through `onWarning` instead of failing
the scan — and the scan is cached for the factory's lifetime:

```typescript
import { agent } from "@huuma/ai/agent";
import { openai } from "@huuma/ai/models/openai";
import { skills } from "@huuma/ai/tools";

const [listSkills, retrieveSkill] = skills({
  path: "./.agents/skills", // default
  onWarning: (message) => console.warn(message), // default
});

const assistant = agent({
  model: openai({ apiKey: process.env.OPENAI_API_KEY }),
  modelId: "gpt-5.5",
  systemPrompt: "You follow skill instructions precisely.",
  tools: [listSkills, retrieveSkill],
});
```

Construct a new factory to re-scan disk; the cache does not watch files.
Design record: `docs/adr/0005-skills-as-a-tool-factory.md`.

## Runtimes

The model adapters only need `fetch` and run in any JavaScript runtime,
including browsers and edge workers. The adapters don't read environment
variables themselves, so pass API keys explicitly; some provider SDKs still fall
back to their own variables, such as `OPENAI_API_KEY`. The bundled tools use
`node:` built-ins (file system, child processes), which Node.js, Deno and Bun
all provide.

On Deno, some bundled tools require permissions when called, such as `--allow-read`,
`--allow-write`, `--allow-run`, `--allow-net`, or `--allow-env`, depending on
the tool and provider configuration. MCP transports: stdio needs
`--allow-run --allow-read --allow-env`; Streamable HTTP needs `--allow-net`.
The `skills` factory needs `--allow-read` for the skills directory.
The `image` factory needs `--allow-read` for the image files the model
requests.

## Development

```sh
pnpm install
vp check
vp run typecheck   # full tsc, including isolatedDeclarations
vp test
vp run test:deno   # the same suite on Deno
vp run test:bun    # and on Bun
vp run jsr:dry-run
```

`package.json` declares all dependencies, JSR ones with `jsr:` specifiers, and
`jsr.json` holds the package metadata. Publishing uses `deno publish`, which
rewrites the imports to the `package.json` versions.
