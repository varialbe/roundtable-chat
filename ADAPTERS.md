# CLI adapter discovery

Discovery used the installed binaries and ran each probe from a separate empty directory. Each adapter accepts one prompt and a model/effort selection, and yields text fragments. The app supplies only the recent group transcript and creates a new session for every reply.

| Participant | Installed CLI | Headless stream | Model and effort |
| --- | --- | --- | --- |
| Claude | `claude` 2.1.346 | `--print --verbose --output-format stream-json --include-partial-messages`. Reads the prompt from stdin. Emits `text_delta` events. | `--model` accepts aliases and full IDs. Help lists Sonnet, Opus, and Fable as examples. `--effort` lists `low`, `medium`, `high`, `xhigh`, and `max`. Options can vary by model and account. |
| Codex | `codex` 0.170.0 | `exec --json` exposes the headless event stream. The app uses `app-server --listen stdio://` for actual token deltas. One ephemeral thread and one turn per process. | `app-server -c model="…" -c model_reasoning_effort="…"`. Run `model/list` over stdio to discover models and their supported levels. The bundled selections came from this account's response. |
| Gemini | Antigravity `agy` 1.5.26 | `--input-format stream-json --output-format stream-json`. Send one `user` event on stdin and close stdin. Read `agent_response` deltas and the final `result`. | `agy models` shows variant IDs. The app selects the exact installed family/effort ID and passes `--effort`. The available dropdown levels come from this account's listed variants. |

## Restriction modes

- Claude runs with `--restricted`, `--safe-mode`, an empty built-in tool list, an empty strict MCP config, `dontAsk`, and permission prompts set to `none`. The probe reported zero built-in tools and zero MCP servers. The app uses `--no-session-persistence` and sends the chat persona via `--system-prompt`.
- Codex sets approval policy to `never` and uses a read-only sandbox. It disables shell, unified execution, hooks, plugins and subagents, and overrides MCP servers, web search and local project instruction loading. It rejects any approval request from the server. The persona is passed as `baseInstructions` over app-server stdio.
- Antigravity runs with `--sandbox` and `--disable-slash-commands`. Its per-call settings enable strict permission review, disallow non-workspace access, and explicitly deny commands, file access, URL actions and MCP. Plan mode only prepends a slash command and the installed CLI reports that it has no effect with slash expansion disabled. Antigravity still advertises tool names and may write its own local CLI records. The adapter starts a fresh conversation each time and never resumes those records. It prepends the persona to the stdin prompt because the headless help exposes no system-note flag.

The backend writes the exact argument vector of each spawned process to its console. The transcript travels on stdin. These are restrictions on agent actions, separate from the provider's ordinary authentication and local bookkeeping.

## Protocol probes

- Claude emitted a real text delta for “Moin Claude.” using Sonnet and low effort.
- Codex emitted five text deltas for “Moin Codex.” using GPT-6.2 Sol and low effort. The ephemeral thread reported a read-only sandbox, approval policy `never`, and no instruction-source files.
- Antigravity returned a streamed response under strict permissions. It is the Gemini adapter. The separate `gemini` executable is Google Gemini CLI and is unused.

Help checked: `claude --help`, `claude auth --help`, `codex --help`, `codex exec --help`, `codex app-server --help`, `codex app-server generate-json-schema --help`, `codex features --help`, `agy --help`, `agy models --help`, `agy agent --help`, `agy acp --help` and `agy conversations --help`. The app uses command-line switches exposed by those help screens. Stdio protocol fields were checked with the installed Codex schema generator and the Antigravity headless reference.

[Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference) · [Antigravity headless protocol](https://antigravity.google/docs/cli/headless/) · [Antigravity permissions](https://antigravity.google/docs/permissions/)

The implemented adapters were also exercised directly with `npm run smoke`. All three returned a short German greeting. Claude emitted 1 text fragment, Codex 5, and Antigravity 2.


## Image attachments

- Claude accepts an inline image source in the stdin JSON stream selected by `--input-format stream-json`.
- Codex accepts an inline image URL in its stdin `turn/start` call. Images are never put on the command line.
- Antigravity's print stream accepts text input only. For images the app starts one `agy acp` stdio process, with built-in customizations disabled, an empty MCP list, strict deny rules in a temporary local profile, and a client that declines tool requests. The discovered ACP handshake advertised image support. Model and effort are selected through the session's configuration options and logged separately. Text-only replies use the original print protocol.

A synthetic red image was tested against the three live adapters. All three correctly identified it. Antigravity's ACP image path was verified with the installed version 1.5.29.

[Antigravity headless input formats](https://antigravity.google/docs/cli/headless/)
