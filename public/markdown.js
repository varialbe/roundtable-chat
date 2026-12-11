// Build Markdown as DOM nodes. Model- and user-supplied HTML always stays text.
function element(tag, value) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  return node;
}

function inline(node, source, depth = 0) {
  if (depth > 5) { node.append(source); return; }
  const tokens = /(`([^`\n]+)`)|\[([^\]\n]+)\]\(([^\s)]+)\)|(\*\*|__)(.+?)\5|(\*|_)([^\s].*?)\7|~~(.+?)~~|(?<![\p{L}\p{N}_@])@(claude|codex|gemini|all)\b/giu;
  let previous = 0;
  for (const match of source.matchAll(tokens)) {
    const [whole, , code, linkText, target, strong, strongText, emphasis, emphasisText, strikeText, mention] = match;
    node.append(source.slice(previous, match.index));
    let child;
    if (code !== undefined) child = element('code', code);
    else if (linkText !== undefined) {
      let url;
      try { url = new URL(target); } catch { /* Invalid links stay plain text. */ }
      if (url && ['https:', 'http:', 'mailto:'].includes(url.protocol)) {
        child = element('a');
        child.href = url.href;
        child.target = '_blank';
        child.rel = 'noopener noreferrer';
        inline(child, linkText, depth + 1);
      }
    } else if (mention) {
      child = element('span', whole);
      child.className = 'mention ' + mention.toLowerCase();
    } else {
      child = element(strong ? 'strong' : emphasis ? 'em' : 'del');
      inline(child, strongText ?? emphasisText ?? strikeText, depth + 1);
    }
    node.append(child || whole);
    previous = match.index + whole.length;
  }
  node.append(source.slice(previous));
}

export function markdown(text) {
  const block = document.createDocumentFragment();
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const listPattern = /^\s*(?:([-+*])|(\d+)\.) (.+)$/;
  const heading = /^(#{1,6}) (.*)$/;
  const fence = /^`{3,}/;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }
    if (fence.test(line)) {
      index++;
      const codeLines = [];
      while (index < lines.length && !fence.test(lines[index])) codeLines.push(lines[index++]);
      if (index < lines.length) index++;
      const pre = element('pre');
      pre.append(element('code', codeLines.join('\n')));
      block.append(pre);
    } else if (line.startsWith('> ')) {
      const quote = element('blockquote');
      const quoted = [];
      while (lines[index]?.startsWith('> ')) quoted.push(lines[index++].slice(2));
      quote.append(markdown(quoted.join('\n')));
      block.append(quote);
    } else if (listPattern.test(line)) {
      const ordered = Boolean(line.match(listPattern)[2]);
      const list = element(ordered ? 'ol' : 'ul');
      if (ordered) list.start = Number(line.match(listPattern)[2]);
      let item;
      while ((item = lines[index]?.match(listPattern)) && Boolean(item[2]) === ordered) {
        const li = element('li');
        inline(li, item[3]);
        list.append(li);
        index++;
      }
      block.append(list);
    } else if (heading.test(line)) {
      const [, marks, title] = line.match(heading);
      const h = element('h' + Math.min(marks.length + 2, 6));
      inline(h, title);
      block.append(h);
      index++;
    } else {
      const p = element('p');
      inline(p, lines[index++]);
      while (index < lines.length && lines[index].trim() && !fence.test(lines[index])
          && !heading.test(lines[index]) && !listPattern.test(lines[index]) && !lines[index].startsWith('> ')) {
        p.append(element('br'));
        inline(p, lines[index++]);
      }
      block.append(p);
    }
  }
  return block;
}
