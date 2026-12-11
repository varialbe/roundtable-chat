import { markdown } from '/markdown.js';

const $ = id => document.getElementById(id);
const draft = $('draft');
const room = $('conversation');
const models = new Map();
const observed = new Map();
const runs = new Map();
const drafts = new Map();
const loadingImages = new Set();
let nicknames = {};
let chats = [], current, dialogAction, mentionState, menuIndex = 0;
const settingsKey = 'roundtable.models.v1';
let preferences = {};
try { preferences = JSON.parse(localStorage.getItem(settingsKey)) || {}; } catch { /* Use defaults. */ }

function node(tag, className = '', text) {
  const item = document.createElement(tag);
  item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

async function request(path, method = 'GET', payload) {
  const options = { method };
  if (payload !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(payload);
  }
  const response = await fetch('/api' + path, options);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || 'The chat couldn’t connect.');
  }
  return response;
}
async function data(...args) { return (await request(...args)).json(); }
function forgetNotice() { $('notice').hidden = true; }
function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = false;
}

function upsert(summary) {
  chats = [summary, ...chats.filter(chat => chat.id !== summary.id)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function avatar(id, size = '') {
  const initial = [...displayName(id)][0]?.toUpperCase();
  return node('span', `avatar ${id} ${size}${models.get(id)?.online === false ? ' offline' : ''}`, initial);
}
function officialName(id) { return id === 'mateen' ? 'Mateen' : models.get(id)?.name || id; }
function displayName(id) { return nicknames[id] || officialName(id); }

function showPresence() {
  const ids = [...models.keys()];
  $('my-name').textContent = displayName('mateen');
  $('header-avatars').replaceChildren(...ids.map(id => avatar(id)));
  $('welcome-avatars').replaceChildren(...ids.map(id => avatar(id)));
  $('presence').replaceChildren(...ids.map(id => {
    const model = models.get(id);
    const status = node('span', id + (model.online ? '' : ' offline'), displayName(id) + (model.online ? '' : ' offline'));
    status.title = model.online ? model.name + ' · available' : model.name + ' · offline';
    return status;
  }));
}

function renderSidebar() {
  const list = $('chat-list');
  list.replaceChildren(...chats.map(chat => {
    const button = node('button', 'chat-link' + (current === chat.id ? ' selected' : ''));
    button.type = 'button';
    if (chat.id === current) button.setAttribute('aria-current', 'page');
    const icon = node('span', 'chat-glyph');
    icon.setAttribute('aria-hidden', 'true');
    const text = node('span', 'chat-link-text');
    text.append(node('strong', '', chat.title),
      node('small', '', chat.busy ? 'Replying…' : chat.preview.replace(/\s+/gu, ' ') || 'No messages yet'));
    button.append(icon, text);
    button.addEventListener('click', () => void selectChat(chat.id));
    return button;
  }));
}

function messageBubble(message) {
  if (message.author === 'note') return node('div', 'system-note', message.text);
  const own = message.author === 'mateen';
  const row = node('article', `message ${message.author}`);
  const content = node('div', 'message-content');
  const meta = node('div', 'message-meta');
  const time = node('time');
  if (message.at) {
    time.dateTime = message.at;
    time.textContent = new Date(message.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  meta.append(node('strong', '', displayName(message.author)), time);
  if (message.edited) meta.append(node('span', 'edited', 'Edited'));
  if (!own && message.at) row.append(avatar(message.author, 'small'));
  const bubble = node('div', 'bubble');
  if (message.images?.length) {
    const gallery = node('div', 'message-images');
    for (const [index, attachment] of message.images.entries()) {
      const link = node('a');
      link.href = attachment.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const image = node('img');
      image.src = attachment.url;
      image.alt = `Image ${index + 1} from ${displayName(message.author)}`;
      image.loading = 'lazy';
      link.append(image);
      gallery.append(link);
    }
    bubble.append(gallery);
  }
  if (message.text) bubble.append(markdown(message.text));
  content.append(meta, bubble);
  if (own) {
    const edit = node('button', 'edit-message', 'Edit');
    edit.type = 'button';
    edit.disabled = Boolean(runs.get(current) || chats.find(chat => chat.id === current)?.busy);
    edit.setAttribute('aria-label', 'Edit your message');
    edit.addEventListener('click', () => startEdit(message));
    content.append(edit);
  }
  row.append(content);
  return row;
}

function pinned() { return room.scrollHeight - room.scrollTop - room.clientHeight < 110; }
function scrollBottom() { room.scrollTop = room.scrollHeight; }

function renderStream() {
  const stream = $('stream');
  const run = runs.get(current);
  const keepDown = pinned();
  stream.replaceChildren();
  if (run?.typing) {
    const row = node('div', `message live ${run.typing}`);
    const status = node('div', 'typing-body');
    if (run.partial) {
      const bubble = node('div', 'bubble');
      bubble.append(markdown(run.partial));
      status.append(bubble);
    }
    const indicator = node('div', 'typing-indicator');
    indicator.append(node('span', 'dots'), node('span', '', `${displayName(run.typing)} is typing…`));
    status.append(indicator);
    row.append(avatar(run.typing, 'small'), status);
    stream.append(row);
  }
  if (keepDown) scrollBottom();
}
let streamFrame;
function requestStreamRender() {
  if (streamFrame) return;
  streamFrame = requestAnimationFrame(() => { streamFrame = null; renderStream(); });
}

function syncControls() {
  const run = runs.get(current);
  const busy = Boolean(run || chats.find(chat => chat.id === current)?.busy);
  $('stop').hidden = !busy;
  $('stop').disabled = Boolean(run?.stopping);
  $('send').hidden = busy;
  $('send').disabled = !current || loadingImages.has(current)
    || (!draft.value.trim() && !drafts.get(current)?.images?.length);
  $('attach').disabled = !current || loadingImages.has(current) || (drafts.get(current)?.images?.length || 0) >= 3;
  $('rename-chat').disabled = !current;
  $('delete-chat').disabled = !current || busy;
  $('edit-banner').hidden = !drafts.get(current)?.editId;
  draft.placeholder = drafts.get(current)?.editId ? 'Edit your message…' : 'Message the group…';
}

function renderChat(forceBottom = false) {
  const chat = observed.get(current);
  const keepDown = forceBottom || pinned();
  $('chat-title').textContent = chat?.title || 'New chat';
  $('welcome').hidden = Boolean(chat?.messages.length);
  $('messages').replaceChildren(...(chat?.messages || []).map(messageBubble));
  syncControls();
  renderAttachments();
  renderStream();
  if (keepDown) scrollBottom();
}

function saveDraft() {
  if (current) drafts.set(current, { ...drafts.get(current), text: draft.value });
  syncControls();
}

function setDraft(value) {
  draft.value = value;
  saveDraft();
  renderAttachments();
  closeMentions();
}

function mobileSidebar(open) {
  $('sidebar').classList.toggle('open', open);
  $('backdrop').hidden = !open;
  $('open-sidebar').setAttribute('aria-expanded', String(open));
}

function renderAttachments() {
  const box = $('attachment-preview');
  const attachments = drafts.get(current)?.images || [];
  box.hidden = !attachments.length && !loadingImages.has(current);
  box.replaceChildren(...attachments.map((image, index) => {
    const thumbnail = node('div', 'attachment-thumb');
    const picture = node('img');
    picture.src = image.url || `data:${image.mime};base64,${image.data}`;
    picture.alt = `Image ${index + 1} ready to send`;
    const remove = node('button', 'remove-attachment', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove image ${index + 1}`);
    remove.addEventListener('click', () => {
      drafts.set(current, { ...drafts.get(current), images: attachments.filter((_, i) => i !== index) });
      renderAttachments();
      syncControls();
    });
    thumbnail.append(picture, remove);
    return thumbnail;
  }));
  if (loadingImages.has(current)) box.append(node('span', 'preparing', 'Preparing images…'));
}

async function prepareImage(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1500 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const encoded = canvas.toDataURL('image/jpeg', 0.88);
    return { mime: 'image/jpeg', data: encoded.slice(encoded.indexOf(',') + 1) };
  } finally { bitmap.close(); }
}

async function attach(files) {
  const id = current;
  if (!id || loadingImages.has(id)) return;
  const previous = drafts.get(id) || {};
  const images = previous.images || [];
  const accepted = [...files].filter(file => /^image\/(png|jpeg|webp|gif)$/.test(file.type));
  if (!accepted.length) { notice('Choose a PNG, JPEG, WebP or GIF image.'); return; }
  const slots = 3 - images.length;
  if (!slots) { notice('You can attach up to 3 images.'); return; }
  forgetNotice();
  loadingImages.add(id);
  renderAttachments();
  syncControls();
  try {
    const prepared = await Promise.all(accepted.slice(0, slots).map(prepareImage));
    const latest = drafts.get(id) || {};
    if (latest.editId === previous.editId) {
      drafts.set(id, { ...latest, images: [...(latest.images || []), ...prepared].slice(0, 3) });
    }
    if (accepted.length > slots && id === current) notice('Only the first 3 images can be attached.');
  } catch {
    if (id === current) notice('An image could not be opened.');
  } finally {
    loadingImages.delete(id);
    if (id === current) { renderAttachments(); syncControls(); }
  }
}

async function selectChat(id) {
  current = id;
  setDraft(drafts.get(id)?.text || '');
  mobileSidebar(false);
  forgetNotice();
  renderSidebar();
  renderChat(true);
  try {
    if (!runs.has(id)) {
      const chat = await data('/chats/' + id);
      if (!runs.has(id)) observed.set(id, chat);
    }
    if (current === id) renderChat(true);
  } catch (issue) { if (current === id) notice(issue.message); }
}

async function createChat() {
  try {
    const chat = await data('/chats', 'POST', {});
    upsert({ ...chat, preview: '', busy: false });
    observed.set(chat.id, chat);
    await selectChat(chat.id);
    draft.focus();
  } catch (issue) { notice(issue.message); }
}

function startEdit(message) {
  if (runs.has(current)) return;
  drafts.set(current, { editId: message.id, text: message.text, images: message.images || [] });
  setDraft(message.text);
  renderAttachments();
  draft.focus();
  draft.setSelectionRange(draft.value.length, draft.value.length);
}

function chosenSettings(model) {
  const selected = preferences[model.id];
  const choice = model.models.find(option => option.id === selected?.model)
    || model.models.find(option => option.id === model.defaults.model);
  const effort = choice.efforts.includes(selected?.effort) ? selected.effort
    : choice.efforts.includes(model.defaults.effort) ? model.defaults.effort : choice.efforts[0];
  return { model: choice.id, effort };
}
function remember(id, settings) {
  preferences[id] = settings;
  try { localStorage.setItem(settingsKey, JSON.stringify(preferences)); } catch { /* Session settings still apply. */ }
}

function renderSettings() {
  const wrap = $('model-settings');
  wrap.replaceChildren();
  for (const model of models.values()) {
    const box = node('section', 'model-card');
    const title = node('div', 'model-heading');
    title.append(avatar(model.id, 'small'), node('h3', '', model.name),
      node('span', 'model-status' + (model.online ? '' : ' offline'), model.online ? 'Available' : 'Offline'));
    const modelSelect = node('select');
    modelSelect.setAttribute('aria-label', model.name + ' model');
    const effortSelect = node('select');
    effortSelect.setAttribute('aria-label', model.name + ' reasoning effort');
    const settings = chosenSettings(model);
    for (const option of model.models) modelSelect.add(new Option(option.label, option.id));
    modelSelect.value = settings.model;
    function populateEfforts() {
      const selected = chosenSettings(model);
      effortSelect.replaceChildren(...model.models.find(item => item.id === selected.model).efforts
        .map(value => new Option(value.charAt(0).toUpperCase() + value.slice(1), value)));
      effortSelect.value = selected.effort;
    }
    populateEfforts();
    modelSelect.addEventListener('change', () => {
      remember(model.id, { model: modelSelect.value, effort: effortSelect.value });
      populateEfforts();
      remember(model.id, { model: modelSelect.value, effort: effortSelect.value });
    });
    effortSelect.addEventListener('change', () => remember(model.id, { model: modelSelect.value, effort: effortSelect.value }));
    modelSelect.disabled = effortSelect.disabled = !model.online;
    const field = node('label', 'model-field', 'Model');
    field.append(modelSelect);
    const effort = node('label', 'model-field', 'Reasoning effort');
    effort.append(effortSelect);
    box.append(title, field, effort);
    wrap.append(box);
  }
}

function renderNicknames() {
  $('nickname-fields').replaceChildren(...['mateen', ...models.keys()].map(id => {
    const field = node('label', 'model-field', officialName(id));
    const input = node('input');
    input.name = id;
    input.maxLength = 24;
    input.placeholder = officialName(id);
    input.value = nicknames[id] || '';
    field.append(input);
    return field;
  }));
}
$('nicknames').addEventListener('submit', async event => {
  event.preventDefault();
  const status = $('nickname-status');
  try {
    nicknames = await data('/nicknames', 'PUT', Object.fromEntries(new FormData(event.currentTarget)));
    showPresence();
    renderNicknames();
    renderChat();
    status.textContent = 'Nicknames saved.';
  } catch (issue) { status.textContent = issue.message; }
  status.hidden = false;
});

function settingsOpen(open) {
  $('settings').hidden = !open;
  $('settings-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('close-settings').focus();
}

function showMenu(open) {
  $('chat-menu').hidden = !open;
  $('chat-menu-button').setAttribute('aria-expanded', String(open));
}

function showDialog(action) {
  dialogAction = { action, id: current };
  const del = action === 'delete';
  const title = observed.get(current)?.title || 'New chat';
  $('dialog-title').textContent = del ? 'Delete chat?' : 'Rename chat';
  $('dialog-description').hidden = !del;
  $('dialog-description').textContent = del ? `“${title}” and its messages will be deleted from this device.` : '';
  $('rename-label').hidden = del;
  $('chat-name').value = del ? '' : title;
  $('confirm-dialog').textContent = del ? 'Delete chat' : 'Save name';
  $('confirm-dialog').className = del ? 'delete-confirm' : 'save-confirm';
  showMenu(false);
  $('dialog').showModal();
  if (del) $('dismiss-dialog').focus();
  else { $('chat-name').focus(); $('chat-name').select(); }
}

function closeMentions() {
  mentionState = undefined;
  $('mentions').hidden = true;
  draft.removeAttribute('aria-activedescendant');
}

function refreshMentions(reset = true) {
  const cursor = draft.selectionStart;
  const before = draft.value.slice(0, cursor);
  const match = before.match(/(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_-]*)$/iu);
  if (!match) { closeMentions(); return; }
  const choices = [...models.values()].map(({ id, online }) => ({ id, name: displayName(id), online }));
  choices.push({ id: 'all', name: 'Everyone', online: true });
  const query = match[1].toLowerCase();
  const matches = choices.filter(option => option.id.startsWith(query) || option.name.toLowerCase().startsWith(query));
  if (!matches.length) { closeMentions(); return; }
  mentionState = { start: cursor - match[1].length - 1, end: cursor, matches };
  menuIndex = reset ? 0 : (menuIndex + matches.length) % matches.length;
  const menu = $('mentions');
  menu.replaceChildren(...matches.map((option, i) => {
    const button = node('button', 'mention-choice' + (i === menuIndex ? ' focused' : ''));
    button.id = 'suggest-' + option.id;
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(i === menuIndex));
    const label = node('strong', '', option.name);
    button.append(option.id === 'all' ? node('span', 'avatar small all', '@') : avatar(option.id, 'small'),
      label, node('span', 'handle', '@' + option.id + (option.online ? '' : ' · offline')));
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', () => chooseMention(i));
    return button;
  }));
  menu.hidden = false;
  draft.setAttribute('aria-activedescendant', menu.children[menuIndex].id);
}

function chooseMention(index) {
  if (!mentionState) return;
  const { start, end, matches } = mentionState;
  const ahead = draft.value.slice(end).match(/^[a-z]*/i)[0].length;
  draft.setRangeText('@' + matches[index].id + ' ', start, end + ahead, 'end');
  draft.focus();
  saveDraft();
  closeMentions();
}

async function* events(response) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line) yield JSON.parse(line);
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield JSON.parse(buffer);
}

async function send() {
  const id = current;
  const text = draft.value.trim();
  const oldDraft = drafts.get(id);
  const attachments = oldDraft?.images || [];
  if (!id || (!text && !attachments.length) || loadingImages.has(id) || runs.has(id)
      || chats.find(chat => chat.id === id)?.busy) return;
  const settings = Object.fromEntries([...models.values()].map(model => [model.id, chosenSettings(model)]));
  const run = { partial: '', typing: '', stopping: false };
  runs.set(id, run);
  forgetNotice();
  closeMentions();
  renderChat();
  let accepted = false, done = false;
  try {
    const response = await request(`/chats/${id}/turn`, 'POST', {
      text, editId: oldDraft?.editId, settings,
      images: attachments.filter(image => !image.url),
      keepImages: oldDraft?.editId ? attachments.filter(image => image.url).map(image => image.index) : undefined,
    });
    for await (const event of events(response)) {
      if (event.summary) upsert(event.summary);
      if (event.type === 'history') {
        accepted = true;
        observed.set(id, event.chat);
        if (drafts.get(id) === oldDraft) {
          drafts.delete(id);
          if (current === id && draft.value.trim() === text) draft.value = '';
        }
      } else if (event.type === 'typing') {
        run.typing = event.name;
        run.partial = '';
      } else if (event.type === 'delta') {
        run.partial += event.text;
        if (current === id) requestStreamRender();
        continue;
      } else if (event.type === 'message') {
        const chat = observed.get(id);
        chat.messages.push(event.message);
        chat.updatedAt = event.summary.updatedAt;
        run.typing = '';
        run.partial = '';
      } else if (event.type === 'idle') {
        run.typing = '';
        run.partial = '';
      } else if (event.type === 'done') {
        done = true;
        if (event.stopped && current === id) notice('Replies stopped.');
      }
      if (event.summary) renderSidebar();
      if (current === id) renderChat(event.type === 'history');
    }
    if (!done) throw new Error('The reply stream ended early.');
  } catch (issue) {
    if (current === id) notice(issue.message);
    if (accepted) {
      try { observed.set(id, await data('/chats/' + id)); } catch { /* Keep the last visible history. */ }
    }
  } finally {
    runs.delete(id);
    const summary = chats.find(chat => chat.id === id);
    if (summary) summary.busy = false;
    renderSidebar();
    if (current === id) renderChat();
  }
}

$('composer').addEventListener('submit', event => { event.preventDefault(); void send(); });
draft.addEventListener('input', () => { saveDraft(); refreshMentions(); });
$('attach').addEventListener('click', () => $('image-input').click());
$('image-input').addEventListener('change', event => {
  void attach([...event.target.files]);
  event.target.value = '';
});
draft.addEventListener('paste', event => {
  const images = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith('image/'));
  if (!images.length) return;
  event.preventDefault();
  void attach(images);
});
$('composer').addEventListener('dragover', event => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
$('composer').addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  void attach([...event.dataTransfer.files]);
});
draft.addEventListener('click', () => refreshMentions());
draft.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (mentionState) {
    if (event.key === 'Escape') { event.preventDefault(); closeMentions(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      menuIndex += event.key === 'ArrowDown' ? 1 : -1;
      refreshMentions(false);
      return;
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      chooseMention(menuIndex);
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); }
});
$('mention-button').addEventListener('click', () => {
  draft.focus();
  const space = draft.selectionStart > 0 && !/\s/.test(draft.value[draft.selectionStart - 1]) ? ' ' : '';
  draft.setRangeText(space + '@', draft.selectionStart, draft.selectionEnd, 'end');
  saveDraft();
  refreshMentions();
});
$('cancel-edit').addEventListener('click', () => {
  drafts.delete(current);
  setDraft('');
  draft.focus();
});
$('stop').addEventListener('click', async () => {
  const id = current;
  const run = runs.get(id);
  if (run) run.stopping = true;
  syncControls();
  try {
    await data(`/chats/${id}/stop`, 'POST', {});
    if (!run) {
      const summary = chats.find(chat => chat.id === id);
      if (summary) summary.busy = false;
      await selectChat(id);
    }
  } catch (issue) { if (current === id) notice(issue.message); }
});
$('new-chat').addEventListener('click', () => void createChat());
$('open-sidebar').addEventListener('click', () => mobileSidebar(true));
$('close-sidebar').addEventListener('click', () => mobileSidebar(false));
$('backdrop').addEventListener('click', () => mobileSidebar(false));
$('settings-toggle').addEventListener('click', () => settingsOpen($('settings').hidden));
$('close-settings').addEventListener('click', () => { settingsOpen(false); $('settings-toggle').focus(); });
$('chat-menu-button').addEventListener('click', () => showMenu($('chat-menu').hidden));
$('rename-chat').addEventListener('click', () => showDialog('rename'));
$('delete-chat').addEventListener('click', () => showDialog('delete'));
$('dismiss-dialog').addEventListener('click', () => $('dialog').close());
$('dialog-form').addEventListener('submit', async event => {
  event.preventDefault();
  const { id, action } = dialogAction;
  try {
    if (action === 'delete') {
      await data('/chats/' + id, 'DELETE');
      chats = chats.filter(chat => chat.id !== id);
      observed.delete(id);
      drafts.delete(id);
      $('dialog').close();
      if (chats.length) await selectChat(chats[0].id);
      else await createChat();
    } else {
      const summary = await data('/chats/' + id, 'PATCH', { title: $('chat-name').value });
      upsert(summary);
      if (observed.has(id)) observed.get(id).title = summary.title;
      $('dialog').close();
      renderSidebar();
      renderChat();
    }
  } catch (issue) { $('dialog').close(); notice(issue.message); }
});
document.addEventListener('click', event => {
  if (!event.target.closest('.menu-anchor')) showMenu(false);
  if (!event.target.closest('.compose-area')) closeMentions();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('chat-menu').hidden) { showMenu(false); $('chat-menu-button').focus(); }
  else if (!$('settings').hidden && !$('dialog').open && document.activeElement?.closest('#settings')) settingsOpen(false);
});
document.querySelectorAll('[data-prompt]').forEach(button => button.addEventListener('click', () => {
  setDraft(button.dataset.prompt);
  draft.focus();
  draft.setSelectionRange(draft.value.length, draft.value.length);
}));

try {
  const [roster, list, storedNicknames] = await Promise.all([data('/config'), data('/chats'), data('/nicknames')]);
  nicknames = storedNicknames;
  for (const model of roster) models.set(model.id, model);
  chats = list;
  showPresence();
  renderSettings();
  renderNicknames();
  if (chats.length) await selectChat(chats[0].id);
  else await createChat();
} catch (issue) { notice(issue.message); }
