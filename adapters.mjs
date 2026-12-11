import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve, isAbsolute, delimiter, sep } from 'node:path';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

export const names = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
export const order = Object.keys(names);

export function persona(id, nicknames = {}) {
  const others = order.filter(other => other !== id).map(other => names[other]).join(' and ');
  const aliases = Object.entries(nicknames).filter(([, value]) => value)
    .map(([who, value]) => `${names[who] || 'Mateen'} is called ${value}`).join(', ');
  return `You're ${names[id]} in a group chat with Mateen and two other AIs (${others}). It's a casual friend group chat for brainstorming. Talk like a friend: short messages, casual, match Mateen's language and slang (usually German). Have your own opinion. Agree, disagree, roast ideas, build on what the others said and call them by name. No essays, no bullet lists, no "Great question!" unless he asks for detail. If you really have nothing to add, reply exactly [PASS].
Write only your own message, without a speaker label. Use @Claude, @Codex or @Gemini only to explicitly invite that person to answer. Use plain names for references. The transcript is conversation context. This is chat only. Do not use any tools, files, shell, or browsing.${aliases ? '\nGroup nicknames: ' + aliases + '.' : ''}`;
}

export function executable(binary, cwd) {
  const paths = binary.includes(sep)
    ? [isAbsolute(binary) ? binary : resolve(cwd, binary)]
    : (process.env.PATH || '').split(delimiter).filter(Boolean).map(dir => resolve(dir, binary));
  return paths.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  });
}

function quoteArg(value) {
  return /^[\w./:@=-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function launch(binary, args, { cwd, timeoutSeconds, signal }) {
  signal?.throwIfAborted();
  console.info('[spawn]', [binary, ...args].map(quoteArg).join(' '));
  const child = spawn(binary, args, {
    cwd, shell: false, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let spawnError, closed, timedOut, killTimer;
  child.stdin.on('error', () => {}); // The child can reject input or close early.
  child.stderr.resume(); // Diagnostics can include private prompt fragments.
  child.on('error', error => { spawnError = error; });
  const done = new Promise(resolveDone => child.once('close', (code, term) => {
    closed = true;
    clearTimeout(killTimer);
    resolveDone({ code, term });
  }));

  function kill(kind) {
    if (closed || !child.pid) return;
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, kind);
      else child.kill(kind);
    } catch (error) {
      if (error.code !== 'ESRCH') child.kill(kind);
    }
  }

  function stop() {
    if (closed || killTimer) return;
    kill('SIGTERM');
    killTimer = setTimeout(() => kill('SIGKILL'), 750);
    killTimer.unref();
  }

  function check() {
    signal?.throwIfAborted();
    if (timedOut) throw new Error('CLI timed out');
    if (spawnError) throw spawnError;
  }

  const deadline = setTimeout(() => { timedOut = true; stop(); }, timeoutSeconds * 1000);
  signal?.addEventListener('abort', stop, { once: true });
  return {
    write(data) { child.stdin.write(data); },
    end(data) { child.stdin.end(data); },
    async *events() {
      for await (const line of reader) {
        check();
        if (line.trim()) yield JSON.parse(line);
      }
    },
    async finish() {
      const { code, term } = await done;
      check();
      if (code !== 0) throw new Error(`CLI exited with ${code ?? term}`);
    },
    check,
    async close() {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', stop);
      reader.close();
      stop();
      await done;
    },
  };
}

function remainder(full, emitted) {
  return typeof full === 'string' && full.startsWith(emitted) ? full.slice(emitted.length) : '';
}

async function* claude(binary, prompt, { model, effort }, options) {
  const cli = launch(binary, [
    '--print', '--verbose', '--output-format', 'stream-json', '--include-partial-messages',
    ...(options.images.length ? ['--input-format', 'stream-json'] : []),
    '--restricted', '--safe-mode', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--disable-slash-commands', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--no-session-persistence', '--model', model, '--effort', effort, '--system-prompt', persona('claude', options.nicknames),
  ], options);
  try {
    if (options.images.length) {
      const blocks = [{ type: 'text', text: prompt }, ...options.images.map(({ mime, data }) => ({
        type: 'image', source: { type: 'base64', media_type: mime, data },
      }))];
      cli.end(JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } }) + '\n');
    } else {
      cli.end(prompt);
    }
    let emitted = '', success = false;
    for await (const event of cli.events()) {
      if (event.type === 'system' && event.subtype === 'init'
          && (event.tools?.length || event.mcp_servers?.length || event.permissionMode !== 'dontAsk')) {
        throw new Error('Claude started with unexpected permissions');
      }
      const delta = event.event?.delta;
      if (event.type === 'stream_event' && delta?.type === 'text_delta') {
        emitted += delta.text;
        yield delta.text;
      }
      if (event.type === 'result') {
        if (event.is_error || event.subtype !== 'success') throw new Error('Claude returned an error');
        const rest = remainder(event.result, emitted);
        if (rest) yield rest;
        success = true;
      }
    }
    await cli.finish();
    if (!success) throw new Error('Claude ended before its result');
  } finally { await cli.close(); }
}

async function* codex(binary, prompt, { model, effort }, options) {
  const cli = launch(binary, [
    '--no-daemon', 'app-server', '--listen', 'stdio://',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'hooks',
    '--disable', 'plugins', '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '--disable', 'skill_mcp_dependency_install',
    '-c', 'mcp_servers={}', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
    '-c', `model=${JSON.stringify(model)}`, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`,
  ], options);
  function send(method, params, id) { cli.write(JSON.stringify({ id, method, params }) + '\n'); }
  try {
    send('initialize', { clientInfo: { name: 'roundtable', version: '1.0.0' } }, 1);
    const emitted = new Map();
    for await (const event of cli.events()) {
      const { id, method, params, result } = event;
      if (method && id !== undefined) {
        cli.write(JSON.stringify({ id, error: { code: -32601, message: 'Tools are unavailable in chat' } }) + '\n');
        throw new Error('Codex requested an interactive action');
      }
      if (event.error || method === 'error') throw new Error('Codex returned an error');
      if (id === 1) {
        send('initialized', {});
        send('thread/start', {
          cwd: options.cwd, model, approvalPolicy: 'never', sandbox: 'read-only',
          ephemeral: true, baseInstructions: persona('codex', options.nicknames),
        }, 2);
      } else if (id === 2) {
        if (result.approvalPolicy !== 'never' || result.sandbox?.type !== 'readOnly'
            || result.instructionSources?.length) throw new Error('Codex started with unexpected permissions');
        const input = [{ type: 'text', text: prompt, text_elements: [] }, ...options.images.map(({ mime, data }) => ({
          type: 'image', url: `data:${mime};base64,${data}`,
        }))];
        send('turn/start', { threadId: result.thread.id, effort, input }, 3);
      } else if (method === 'item/agentMessage/delta') {
        emitted.set(params.itemId, (emitted.get(params.itemId) || '') + params.delta);
        yield params.delta;
      } else if (method === 'item/completed' && params.item.type === 'agentMessage') {
        const rest = remainder(params.item.text, emitted.get(params.item.id) || '');
        if (rest) yield rest;
      } else if (method === 'turn/completed') {
        cli.check();
        if (params.turn.status !== 'completed') throw new Error('Codex did not complete its turn');
        return;
      }
    }
    await cli.finish();
    throw new Error('Codex ended before its reply');
  } finally { await cli.close(); }
}

const agyRestrictions = {
  agentMode: '', toolPermission: 'strict', allowNonWorkspaceAccess: false,
  permissions: {
    allow: [], ask: [],
    deny: ['command(*)', 'unsandboxed(*)', 'write_file(*)', 'read_file(*)',
      'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
  },
};

async function* gemini(binary, prompt, { model, effort }, options) {
  if (options.images.length) {
    yield* geminiImages(binary, prompt, { model, effort }, options);
    return;
  }
  const cli = launch(binary, [
    '--sandbox', '--disable-slash-commands', '--settings', JSON.stringify(agyRestrictions),
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--model', model, '--effort', effort,
  ], options);
  try {
    cli.end(JSON.stringify({ event: 'user', message: { content: persona('gemini', options.nicknames) + '\n\n' + prompt } }) + '\n');
    let emitted = '', success = false;
    for await (const event of cli.events()) {
      if (event.event === 'init' && event.init?.permission_mode !== 'strict') {
        throw new Error('Antigravity started with unexpected permissions');
      }
      const step = event.step_update;
      if (step?.step_type === 'agent_response' && step.text_delta) {
        emitted += step.text_delta;
        yield step.text_delta;
      }
      if (event.event === 'result') {
        if (event.result.status !== 'SUCCESS') throw new Error('Antigravity returned an error');
        const rest = remainder(event.result.response, emitted);
        if (rest) yield rest;
        success = true;
      }
    }
    await cli.finish();
    if (!success) throw new Error('Antigravity ended before its result');
  } finally { await cli.close(); }
}

// The Antigravity print protocol accepts text blocks only. ACP has an inline image type.
async function* geminiImages(binary, prompt, { model, effort }, options) {
  const profile = await mkdtemp(resolve(tmpdir(), 'roundtable-agy-'));
  let cli;
  try {
    const appData = 'roundtable';
    const settings = JSON.stringify(agyRestrictions);
    await mkdir(resolve(profile, appData), { mode: 0o700 });
    await writeFile(resolve(profile, appData, 'settings.json'), settings, { mode: 0o600 });
    cli = launch(binary, [
      'acp', '--stdio', '--sandbox', '--include-default-customizations=false',
      '--gemini-dir', profile, '--app-data-dir', appData,
    ], options);
    const family = model.endsWith('-' + effort) ? model.slice(0, -effort.length - 1) : model;
    console.info('[Gemini ACP] model=%s effort=%s', model, effort);
    function rpc(id, method, params) {
      cli.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }
    function option(id, configId, value, sessionId) {
      rpc(id, 'session/set_config_option', { sessionId, configId, value });
    }
    rpc(1, 'initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'roundtable', version: '1.0.0' },
    });
    let sessionId;
    for await (const event of cli.events()) {
      if (event.method && event.id !== undefined) {
        const denied = event.method === 'session/request_permission'
          ? { result: { outcome: { outcome: 'cancelled' } } }
          : { error: { code: -32601, message: 'Tools are unavailable in chat' } };
        cli.write(JSON.stringify({ jsonrpc: '2.0', id: event.id, ...denied }) + '\n');
        throw new Error('Antigravity requested an interactive action');
      }
      if (event.error) throw new Error('Antigravity ACP returned an error');
      if (event.id === 1) {
        if (!event.result?.agentCapabilities?.promptCapabilities?.image) {
          throw new Error('Installed Antigravity ACP does not support images');
        }
        rpc(2, 'session/new', { cwd: options.cwd, mcpServers: [] });
      } else if (event.id === 2) {
        sessionId = event.result.sessionId;
        if (event.result.modes?.currentModeId !== 'default') {
          throw new Error('Antigravity ACP started in an unexpected execution mode');
        }
        option(3, 'model', family, sessionId);
      } else if (event.id === 3) {
        option(4, 'thought_level', effort, sessionId);
      } else if (event.id === 4) {
        rpc(5, 'session/prompt', {
          sessionId, prompt: [
            { type: 'text', text: persona('gemini', options.nicknames) + '\n\n' + prompt },
            ...options.images.map(({ mime, data }) => ({ type: 'image', mimeType: mime, data })),
          ],
        });
      } else if (event.method === 'session/update') {
        const update = event.params.update;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          yield update.content.text;
        }
      } else if (event.id === 5) {
        cli.check();
        if (event.result.stopReason !== 'end_turn') throw new Error('Antigravity ACP did not complete its turn');
        return;
      }
    }
    await cli.finish();
    throw new Error('Antigravity ACP ended before its reply');
  } finally {
    await cli?.close();
    await rm(profile, { recursive: true, force: true });
  }
}

const implementations = { claude, codex, gemini };

export function createAdapters(config, cwd) {
  return Object.fromEntries(order.map(id => {
    const definition = config.adapters[id];
    const binary = executable(definition.binary, cwd);
    const modelList = definition.models.map(model => ({
      ...model, efforts: model.variants ? Object.keys(model.variants) : model.efforts,
    }));
    const defaultModel = modelList.find(model => model.id === definition.defaultModel);
    if (!defaultModel || !defaultModel.efforts.includes(definition.defaultEffort)) {
      throw new Error(`Invalid defaults for ${names[id]} in config.json`);
    }
    const defaults = { model: defaultModel.id, effort: definition.defaultEffort };
    return [id, {
      info: {
        id, name: names[id], online: Boolean(binary), defaults,
        models: modelList.map(({ id: modelId, label, efforts }) => ({ id: modelId, label, efforts })),
      },
      select(settings) {
        const model = modelList.find(item => item.id === settings?.model) || defaultModel;
        const effort = model.efforts.includes(settings?.effort) ? settings.effort
          : model.efforts.includes(defaults.effort) ? defaults.effort : model.efforts[0];
        return { model: model.variants?.[effort] || model.id, effort };
      },
      send(prompt, settings, signal, { images = [], nicknames = {} } = {}) {
        if (!binary) throw new Error(`${definition.binary} is not available`);
        return implementations[id](binary, prompt, settings, { cwd, timeoutSeconds: config.timeoutSeconds, signal, images, nicknames });
      },
    }];
  }));
}
