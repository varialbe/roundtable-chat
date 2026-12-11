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
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};

function error(status, message) { return Object.assign(new Error(message), { status }); }
function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
async function body(req, limit = 32000) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw error(415, 'Use an application/json request.');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw error(413, 'Request is too large.');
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
function writeJSON(path, value) {
  const temp = path + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}
function save(chat) { writeJSON(file(chat.id), chat); }

const nicknamePath = join(chatsPath, '.nicknames.json');
const members = { mateen: 'Mateen', ...names };
function nicknames() {
  try {
    return JSON.parse(readFileSync(nicknamePath, 'utf8'));
  } catch (issue) {
    if (issue.code === 'ENOENT') return {};
    throw issue;
  }
}
function updateNicknames(input) {
  const nick = {};
  const claimed = new Map(Object.entries(members).map(([id, name]) => [name.toLowerCase(), id]));
  claimed.set('all', 'group');
  claimed.set('everyone', 'group');
  for (const id of Object.keys(members)) {
    const value = typeof input[id] === 'string' ? input[id].trim().replace(/\s+/gu, ' ') : '';
    if (!value) continue;
    if ([...value].length > 24 || !/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(value)) {
      throw error(400, 'Use up to 24 letters, numbers, spaces, underscores or dashes for each nickname.');
    }
    const key = value.toLowerCase();
    if (claimed.has(key) && claimed.get(key) !== id) {
      throw error(400, 'Give each person a different nickname.');
    }
    claimed.set(key, id);
    nick[id] = value;
  }
  writeJSON(nicknamePath, nick);
  return nick;
}

const maxImageCount = 3;
const maxImageBytes = 2 * 1024 * 1024;
const maxTurnBytes = Math.ceil(maxImageCount * maxImageBytes / 3) * 4 + 32000;
const signatures = {
  'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': bytes => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
  'image/webp': bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
};
function imageInputs(images = []) {
  if (!Array.isArray(images) || images.length > maxImageCount) throw error(400, 'Attach up to 3 images.');
  return images.map(image => {
    const { mime, data } = image || {};
    if (!Object.hasOwn(signatures, mime) || typeof data !== 'string'
        || data.length > Math.ceil(maxImageBytes / 3) * 4 || data.length % 4
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw error(400, 'Choose PNG, JPEG or WebP images up to 2 MB each.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > maxImageBytes || !signatures[mime](bytes)) throw error(400, 'This image could not be read.');
    return { mime, data };
  });
}
function publicChat(chat) {
  const messages = chat.messages.map(message => {
    if (!message.images?.length) return message;
    return {
      ...message, images: message.images.map(({ mime }, index) => ({
        index, mime, url: `/api/chats/${chat.id}/images/${message.id}/${index}`,
      })),
    };
  });
  return { ...chat, messages };
}
function summary(chat) {
  const last = chat.messages.findLast(message => message.author !== 'note');
  return {
    id: chat.id, title: chat.title, updatedAt: chat.updatedAt, preview: last?.text || (last?.images?.length ? 'Image' : ''),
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

function delimiters(nick) {
  const aliases = new Map(order.map(id => [id, id]));
  for (const id of order) if (nick[id]) aliases.set(nick[id].toLowerCase(), id);
  const tokens = [...aliases.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return {
    aliases,
    tagged: new RegExp(`(?<![\\p{L}\\p{N}_@])@(${tokens}|all)(?![\\p{L}\\p{N}_])`, 'giu'),
    leading: new RegExp(`^(${tokens})(?![\\p{L}\\p{N}_'’])`, 'iu'),
  };
}
function mentioned(text, { aliases, tagged }) {
  return [...text.matchAll(tagged)].map(match => aliases.get(match[1].toLowerCase()) || 'all');
}
function recipients(text, rules) {
  const direct = mentioned(text, rules);
  const leading = text.trimStart().match(rules.leading);
  if (leading) direct.push(rules.aliases.get(leading[1].toLowerCase()));
  return !direct.length || direct.includes('all') ? order : order.filter(id => direct.includes(id));
}
function history(messages) {
  const lines = [];
  let length = 0;
  for (const message of messages.slice(-36).reverse()) {
    if (message.author === 'note') continue;
    const label = message.author === 'mateen' ? 'Mateen' : names[message.author];
    const annotation = message.images?.length ? ` [${message.images.length} image attachment(s)]` : '';
    const line = `[${label}]: ${message.text.trim().replaceAll('\n', '\n  ')}${annotation}`;
    if (length + line.length > 14000 && lines.length) break;
    lines.unshift(line);
    length += line.length;
  }
  return lines.join('\n');
}
function promptFor(id, messages, invitedBy, images) {
  const call = invitedBy
    ? `${names[invitedBy]} just invited you to reply. Respond to them and the conversation.`
    : `It's your turn, ${names[id]}. Respond to Mateen's latest message and anything relevant said since.`;
  const imageNote = images.length ? '\nThe attached images are from the most recent image message in the transcript.' : '';
  return `${call}${imageNote}\n\nRecent group chat:\n${history(messages)}`;
}

async function turn(id, input, res) {
  if (active.has(id)) throw error(409, 'This chat is already replying.');
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (text.length > 4000) throw error(400, 'Use no more than 4,000 characters.');
  const newImages = imageInputs(input.images);
  let images = newImages;
  const chat = read(id);
  const edited = input.editId !== undefined;
  const clock = new Date().toISOString();
  if (edited) {
    const index = chat.messages.findIndex(message => message.author === 'mateen' && message.id === input.editId);
    if (index < 0) throw error(404, 'Message not found.');
    const old = chat.messages[index];
    const keep = input.keepImages === undefined ? (old.images || []).map((_, i) => i) : input.keepImages;
    if (!Array.isArray(keep) || new Set(keep).size !== keep.length || keep.some(i => !Number.isInteger(i) || !old.images?.[i])) {
      throw error(400, 'One of the original images is unavailable.');
    }
    images = [...keep.map(i => old.images[i]), ...newImages];
    chat.messages = chat.messages.slice(0, index + 1);
    chat.messages[index] = { ...old, text, images, edited: true };
  } else {
    chat.messages.push({ id: randomUUID(), author: 'mateen', text, images, at: clock });
  }
  if (images.length > maxImageCount) throw error(400, 'Attach up to 3 images.');
  if (!text && !images.length) throw error(400, 'Write a message or attach an image.');
  if (!chat.manualTitle) {
    const title = chat.messages[0].text.replace(/\s+/gu, ' ') || 'Image chat';
    chat.title = [...title].length > 38 ? [...title].slice(0, 37).join('') + '…' : title;
  }
  chat.updatedAt = clock;
  save(chat);

  const nick = nicknames();
  const rules = delimiters(nick);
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
  emit({ type: 'history', chat: publicChat(chat), summary: summary(chat) });

  const targets = recipients(text, rules);
  const pending = [...targets];
  const followUps = [];
  const invited = new Set();
  let followUpCount = 0;
  try {
    while ((pending.length || followUps.length) && !signal.aborted) {
      const job = pending.length ? { name: pending.shift() } : followUps.shift();
      const { name, from } = job;
      const adapter = adapters[name];
      if (!adapter.info.online) {
        if (targets !== order) emit({ type: 'message', ...append(id, 'note', `${names[name]} is offline.`) });
        continue;
      }
      emit({ type: 'typing', name });
      let answer = '', visible = false;
      try {
        const messages = read(id).messages;
        const recentImages = messages.slice(-9).findLast(message => message.images?.length)?.images || [];
        const prompt = promptFor(name, messages, from, recentImages);
        for await (const delta of adapter.send(prompt, selection[name], signal, { images: recentImages, nicknames: nick })) {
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
          for (const invite of new Set(mentioned(final, rules))) {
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
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  if (!hosts.has(req.headers.host)) throw error(403, 'Use the localhost address.');
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) throw error(403, 'Only the local app can send requests.');
  const { pathname } = new URL(req.url, `http://${req.headers.host}`);
  const method = req.method;
  if (method === 'GET' && Object.hasOwn(assets, pathname)) {
    const [name, type] = assets[pathname];
    res.writeHead(200, { 'Content-Type': type.startsWith('image/') ? type : type + '; charset=utf-8' });
    return res.end(readFileSync(join(root, 'public', name)));
  }
  if (pathname === '/api/health' && method === 'GET') return json(res, { app: 'roundtable' });
  if (pathname === '/api/nicknames' && method === 'GET') return json(res, nicknames());
  if (pathname === '/api/nicknames' && method === 'PUT') return json(res, updateNicknames(await body(req)));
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
  const imageRoute = pathname.match(/^\/api\/chats\/([^/]+)\/images\/([^/]+)\/([0-2])$/);
  if (method === 'GET' && imageRoute && idPattern.test(imageRoute[1]) && idPattern.test(imageRoute[2])) {
    const [, chatId, messageId, index] = imageRoute;
    const image = read(chatId).messages.find(message => message.id === messageId)?.images?.[Number(index)];
    if (!image) throw error(404, 'Image not found.');
    res.writeHead(200, { 'Content-Type': image.mime });
    return res.end(Buffer.from(image.data, 'base64'));
  }
  const routeMatch = pathname.match(/^\/api\/chats\/([^/]+)(?:\/(turn|stop))?$/);
  if (!routeMatch || !idPattern.test(routeMatch[1])) throw error(404, 'Not found.');
  const [, id, action] = routeMatch;
  if (action === 'turn' && method === 'POST') return turn(id, await body(req, maxTurnBytes), res);
  if (action === 'stop' && method === 'POST') {
    await body(req);
    active.get(id)?.abort();
    return json(res, { stopping: active.has(id) });
  }
  if (!action && method === 'GET') return json(res, publicChat(read(id)));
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
