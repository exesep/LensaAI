/* Lensa — renderer Markdown ringan dan aman.
   Semua teks di-escape lebih dulu; hanya tag yang dibuat di sini yang
   diizinkan tampil. Dipakai lewat window.LensaMD. */
(() => {
  'use strict';

  const ESCAPES = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
  }

  function safeUrl(raw) {
    const url = String(raw || '').trim();
    if (/^https?:\/\/[^\s]+$/i.test(url) || /^mailto:[^\s]+$/i.test(url)) {
      return url;
    }
    return '';
  }

  function inline(raw) {
    let text = escapeHtml(raw);
    const stash = [];

    // Kode inline disimpan dulu agar tidak ikut diproses sebagai markdown.
    text = text.replace(/`([^`\n]+)`/g, (_, code) => {
      const token = '\u0000' + stash.length + '\u0000';
      stash.push('<code>' + code + '</code>');
      return token;
    });

    // Gambar Markdown tidak dimuat otomatis (CSP hanya mengizinkan gambar
    // lokal); tampilkan sebagai tautan yang aman.
    text = text.replace(
      /!\[([^\]\n]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,
      (match, label, href) => {
        const url = safeUrl(href);
        if (!url) return match;
        return (
          'Gambar: <a href="' + url + '" target="_blank" rel="noopener noreferrer">' +
          label +
          '</a>'
        );
      }
    );

    text = text.replace(
      /\[([^\]\n]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,
      (match, label, href) => {
        const url = safeUrl(href);
        if (!url) return match;
        return (
          '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' +
          label +
          '</a>'
        );
      }
    );

    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    text = text.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
    text = text.replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
    text = text.replace(/\n/g, '<br>');

    return text.replace(/\u0000(\d+)\u0000/g, (_, index) => stash[Number(index)] || '');
  }

  function codeBlock(language, code) {
    const label = String(language || 'kode').trim() || 'kode';
    return (
      '<div class="code-block">' +
      '<div class="code-head"><span>' + escapeHtml(label) + '</span>' +
      '<button class="copy-code" type="button" title="Salin kode">' +
      '<svg class="ic"><use href="#i-copy"/></svg><span>Salin</span></button></div>' +
      '<pre><code>' + escapeHtml(code) + '</code></pre></div>'
    );
  }

  function isTableSeparator(line) {
    const cells = splitRow(line);
    return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
  }

  function splitRow(line) {
    let text = String(line || '').trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    return text.split('|').map((cell) => cell.trim());
  }

  function isBlockStart(line) {
    return /^\s*(?:#{1,6}\s|>|```|(?:[-*+]|\d+[.)])\s+|(?:---|\*\*\*|___)\s*$)/.test(line);
  }

  function renderList(lines, start) {
    const ordered = /^\s*\d+[.)]\s+/.test(lines[start]);
    const tag = ordered ? 'ol' : 'ul';
    let html = '<' + tag + '>';
    let i = start;

    while (i < lines.length) {
      const match = lines[i].match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
      if (!match) break;
      const text = [match[1]];
      i += 1;
      // Baris lanjutan yang menjorok tetap masuk ke item ini.
      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) break;
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) break;
        if (/^\s{2,}\S/.test(line)) {
          text.push(line.trim());
          i += 1;
          continue;
        }
        break;
      }
      html += '<li>' + text.map(inline).join('<br>') + '</li>';
    }

    return { html: html + '</' + tag + '>', next: i };
  }

  function renderTable(lines, start) {
    const header = splitRow(lines[start]);
    const rows = [];
    let i = start + 2;
    while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
      rows.push(splitRow(lines[i]));
      i += 1;
    }
    let html = '<table><thead><tr>';
    header.forEach((cell) => { html += '<th>' + inline(cell) + '</th>'; });
    html += '</tr></thead><tbody>';
    rows.forEach((row) => {
      html += '<tr>';
      for (let c = 0; c < header.length; c += 1) {
        html += '<td>' + inline(row[c] || '') + '</td>';
      }
      html += '</tr>';
    });
    html += '</tbody></table>';
    return { html, next: i };
  }

  function render(source) {
    const src = String(source == null ? '' : source).replace(/\r\n?/g, '\n').trim();
    if (!src) return '';
    const lines = src.split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i += 1;
        continue;
      }

      const fence = line.match(/^```\s*([A-Za-z0-9_#+.-]*)\s*$/);
      if (fence) {
        const code = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        out.push(codeBlock(fence[1], code.join('\n')));
        continue;
      }

      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
        i += 1;
        continue;
      }

      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
        out.push('<hr>');
        i += 1;
        continue;
      }

      if (/^\s*>/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        out.push('<blockquote>' + render(quote.join('\n')) + '</blockquote>');
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const table = renderTable(lines, i);
        out.push(table.html);
        i = table.next;
        continue;
      }

      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
        const list = renderList(lines, i);
        out.push(list.html);
        i = list.next;
        continue;
      }

      const paragraph = [];
      while (i < lines.length && lines[i].trim()) {
        if (paragraph.length && isBlockStart(lines[i])) break;
        if (
          lines[i].includes('|') &&
          i + 1 < lines.length &&
          isTableSeparator(lines[i + 1])
        ) {
          break;
        }
        paragraph.push(lines[i]);
        i += 1;
      }
      if (paragraph.length) {
        out.push('<p>' + inline(paragraph.join('\n')) + '</p>');
      } else {
        // Jaga-jaga agar tidak pernah berputar tanpa akhir.
        i += 1;
      }
    }

    return out.join('');
  }

  window.LensaMD = { render, escapeHtml };
})();
