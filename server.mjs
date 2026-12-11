import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapters, names, order } from './adapters.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
const port = Number(process.env.PORT ?? config.port);
const chatsPath = join(root, 'chats');
const workspace = join(root, 'workspace');
mkdirSync(chatsPath, { recursive: true, mode: 0o700 });
mkdirSync(workspace, { recursive: true });
const adapters = createAdapters(config, workspace);
const active = new Map();
const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const assets = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/markdown.js': ['markdown.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
};

function error(status, message) { return Object.assign(new Error(message), { status }); }
function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw error(415, 'Use an application/json request.');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32000) throw error(413, 'Request is too large.');
    parts.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch { throw error(400, 'Invalid request.'); }
}
function file(id) { return join(chatsPath, id + '.json'); }
function read(id) {
  try {
    return JSON.parse(readFileSync(file(id), 'utf8'));
  } catch (issue) {
    if (issue.code === 'ENOENT') throw error(404, 'Chat not found.');
    throw issue;
  }
}
function save(chat) {
  const temp = file(chat.id) + '.tmp';
  writeFileSync(temp, JSON.stringify(chat, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file(chat.id));
}
function summary(chat) {
  const last = chat.messages.findLast(message => message.author !== 'note');
  return {
    id: chat.id, title: chat.title, updatedAt: chat.updatedAt, preview: last?.text || '',
    busy: active.has(chat.id),
  };
}
function append(id, author, text) {
  const chat = read(id);
  const message = { id: randomUUID(), author, text, at: new Date().toISOString() };
  chat.messages.push(message);
  chat.updatedAt = message.at;
  save(chat);
  return { message, summary: summary(chat) };
}

const mentions = /(?<![\p{L}\p{N}_@])@(claude|codex|gemini|all)(?![\p{L}\p{N}_])/giu;
function mentioned(text) { return [...text.matchAll(mentions)].map(match => match[1].toLowerCase()); }
function recipients(text) {
  const direct = mentioned(text);
  const leading = text.trimStart().match(/^(claude|codex|gemini)(?![\p{L}\p{N}_'’])/iu);
  if (leading) direct.push(leading[1].toLowerCase());
  return !direct.length || direct.includes('all') ? order : order.filter(id => direct.includes(id));
}
function history(messages) {
  const lines = [];
  let length = 0;
  for (const message of messages.slice(-36).reverse()) {
    if (message.author === 'note') continue;
    const label = message.author === 'mateen' ? 'Mateen' : names[message.author];
    const line = `[${label}]: ${message.text.trim().replaceAll('\n', '\n  ')}`;
    if (length + line.length > 14000 && lines.length) break;
    lines.unshift(line);
    length += line.length;
  }
  return lines.join('\n');
}
function promptFor(id, messages, invitedBy) {
  const call = invitedBy
    ? `${names[invitedBy]} just invited you to reply. Respond to them and the conversation.`
    : `It's your turn, ${names[id]}. Respond to Mateen's latest message and anything relevant said since.`;
  return `${call}\n\nRecent group chat:\n${history(messages)}`;
}

async function turn(id, input, res) {
  if (active.has(id)) throw error(409, 'This chat is already replying.');
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > 4000) throw error(400, 'Write a message of 1–4,000 characters.');
  const chat = read(id);
  const edited = input.editId !== undefined;
  const clock = new Date().toISOString();
  if (edited) {
    const index = chat.messages.findIndex(message => message.author === 'mateen' && message.id === input.editId);
    if (index < 0) throw error(404, 'Message not found.');
    chat.messages = chat.messages.slice(0, index + 1);
    chat.messages[index] = { ...chat.messages[index], text, edited: true };
  } else {
    chat.messages.push({ id: randomUUID(), author: 'mateen', text, at: clock });
  }
  if (!chat.manualTitle) {
    const title = chat.messages[0].text.replace(/\s+/gu, ' ');
    chat.title = [...title].length > 38 ? [...title].slice(0, 37).join('') + '…' : title;
  }
  chat.updatedAt = clock;
  save(chat);

  const selection = Object.fromEntries(order.map(name => [name, adapters[name].select(input.settings?.[name])]));
  const controller = new AbortController();
  const { signal } = controller;
  active.set(id, controller);
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
  });
  const emit = event => {
    if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
  };
  emit({ type: 'history', chat, summary: summary(chat) });

  const pending = [...recipients(text)];
  const followUps = [];
  const invited = new Set();
  let followUpCount = 0;
  try {
    while ((pending.length || followUps.length) && !signal.aborted) {
      const job = pending.length ? { name: pending.shift() } : followUps.shift();
      const { name, from } = job;
      const adapter = adapters[name];
      if (!adapter.info.online) {
        if (recipients(text) !== order) emit({ type: 'message', ...append(id, 'note', `${names[name]} is offline.`) });
        continue;
      }
      emit({ type: 'typing', name });
      let answer = '', visible = false;
      try {
        const prompt = promptFor(name, read(id).messages, from);
        for await (const delta of adapter.send(prompt, selection[name], signal)) {
          signal.throwIfAborted();
          answer += delta;
          if (answer.length > 32000) throw new Error('Reply was too long');
          const trimmed = answer.trim();
          if (!visible && ('[PASS]'.startsWith(trimmed) || !trimmed)) continue;
          emit({ type: 'delta', text: visible ? delta : answer });
          visible = true;
        }
        signal.throwIfAborted();
        const final = answer.trim();
        if (final && final !== '[PASS]') {
          emit({ type: 'message', ...append(id, name, final) });
          for (const invite of new Set(mentioned(final))) {
            if (followUpCount >= 2 || invite === name || !adapters[invite]?.info.online
                || pending.includes(invite) || invited.has(invite)) continue;
            invited.add(invite);
            followUps.push({ name: invite, from: name });
            followUpCount++;
          }
        }
      } catch (issue) {
        if (!signal.aborted) {
          console.warn(`[${name}]`, issue.message);
          emit({ type: 'message', ...append(id, 'note', `${names[name]} couldn't answer.`) });
        }
      } finally { emit({ type: 'idle' }); }
    }
  } finally {
    active.delete(id);
    emit({ type: 'done', stopped: signal.aborted, summary: summary(read(id)) });
    res.end();
  }
}

async function route(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  if (!hosts.has(req.headers.host)) throw error(403, 'Use the localhost address.');
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) throw error(403, 'Only the local app can send requests.');
  const { pathname } = new URL(req.url, `http://${req.headers.host}`);
  const method = req.method;
  if (method === 'GET' && Object.hasOwn(assets, pathname)) {
    const [name, type] = assets[pathname];
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
    return res.end(readFileSync(join(root, 'public', name)));
  }
  if (pathname === '/api/config' && method === 'GET') return json(res, order.map(id => adapters[id].info));
  if (pathname === '/api/chats') {
    if (method === 'GET') {
      const chats = readdirSync(chatsPath)
        .filter(name => name.endsWith('.json') && idPattern.test(name.slice(0, -5)))
        .map(name => summary(read(name.slice(0, -5))))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return json(res, chats);
    }
    if (method === 'POST') {
      await body(req);
      const chat = { id: randomUUID(), title: 'New chat', updatedAt: new Date().toISOString(), messages: [] };
      save(chat);
      return json(res, chat, 201);
    }
  }
  const routeMatch = pathname.match(/^\/api\/chats\/([^/]+)(?:\/(turn|stop))?$/);
  if (!routeMatch || !idPattern.test(routeMatch[1])) throw error(404, 'Not found.');
  const [, id, action] = routeMatch;
  if (action === 'turn' && method === 'POST') return turn(id, await body(req), res);
  if (action === 'stop' && method === 'POST') {
    await body(req);
    active.get(id)?.abort();
    return json(res, { stopping: active.has(id) });
  }
  if (!action && method === 'GET') return json(res, read(id));
  if (!action && method === 'PATCH') {
    const input = await body(req);
    const chat = read(id);
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 70) throw error(400, 'Use a name of 1–70 characters.');
    chat.title = title;
    chat.manualTitle = true;
    save(chat);
    return json(res, summary(chat));
  }
  if (!action && method === 'DELETE') {
    if (active.has(id)) throw error(409, 'Stop the reply before deleting this chat.');
    read(id);
    unlinkSync(file(id));
    return json(res, { deleted: id });
  }
  throw error(405, 'Method not allowed.');
}

const server = createServer((req, res) => {
  route(req, res).catch(issue => {
    if (!issue.status) console.error('[server]', issue.message);
    if (res.headersSent) return res.end();
    json(res, { error: issue.status ? issue.message : 'Something went wrong.' }, issue.status || 500);
  });
});
server.listen(port, '127.0.0.1', () => {
  console.info(`Roundtable is open at http://localhost:${port}`);
  for (const id of order) if (!adapters[id].info.online) console.info(`${names[id]} is offline.`);
});
server.on('error', issue => { console.error(issue.message); process.exitCode = 1; });
for (const name of ['SIGINT', 'SIGTERM']) {
  process.once(name, () => {
    for (const controller of active.values()) controller.abort();
    server.close();
    server.closeIdleConnections();
  });
}
