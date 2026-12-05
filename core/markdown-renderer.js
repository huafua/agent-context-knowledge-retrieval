/**
 * Native Markdown to HTML Renderer for Node.js
 * No external dependencies. Supports CommonMark & GitHub Flavored Markdown (tables, lists, codeblocks, blockquotes).
 */

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function slugify(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/<[^>]*>/g, '') // remove HTML tags
        .replace(/[^\w\u4e00-\u9fa5\s-]/g, '')
        .trim()
        .replace(/[\s_-]+/g, '-');
}

/**
 * Parses inline markdown: code, bold, italic, links, and escapes raw characters.
 */
function parseInline(text) {
    if (!text) return '';

    // 1. Extract inline code tokens first to preserve their content untouched
    const codeTokens = [];
    let out = text.replace(/`([^`]+)`/g, (_, code) => {
        const placeholder = `@@@INLINECODE${codeTokens.length}@@@`;
        codeTokens.push(`<code>${escapeHtml(code)}</code>`);
        return placeholder;
    });

    // 2. Escape any remaining raw HTML characters in non-code text
    out = escapeHtml(out);

    // 3. Links [text](url)
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, linkText, url) => {
        const cleanUrl = url.trim();
        return `<a href="${cleanUrl}" target="_blank" rel="noopener noreferrer">${parseFormatting(linkText)}</a>`;
    });

    // 4. Bold and Italic formatting
    out = parseFormatting(out);

    // 5. Restore inline code tokens
    for (let i = 0; i < codeTokens.length; i++) {
        out = out.replace(`@@@INLINECODE${i}@@@`, codeTokens[i]);
    }

    return out;
}

function parseFormatting(text) {
    return text
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/__([^_]+)__/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1<em>$2</em>$3')
        .replace(/(^|[^_])_([^_]+)_([^_]|$)/g, '$1<em>$2</em>$3');
}

/**
 * Parses markdown lines into semantic HTML blocks and collects TOC items.
 */
export function markdownToHtml(markdown) {
    const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n');
    const htmlBlocks = [];
    const toc = [];

    let i = 0;
    while (i < lines.length) {
        const line = lines[i];

        // 1. Empty lines
        if (!line.trim()) {
            i++;
            continue;
        }

        // 2. Fenced code block (```lang, supporting optional leading indentation)
        const codeBlockMatch = line.match(/^(\s*)```(\w*)/);
        if (codeBlockMatch) {
            const indent = codeBlockMatch[1];
            const lang = codeBlockMatch[2] || 'text';
            const codeLines = [];
            i++;
            while (i < lines.length && !lines[i].match(/^\s*```/)) {
                let codeLine = lines[i];
                if (indent && codeLine.startsWith(indent)) {
                    codeLine = codeLine.slice(indent.length);
                }
                codeLines.push(codeLine);
                i++;
            }
            if (i < lines.length && lines[i].match(/^\s*```/)) {
                i++; // skip closing ```
            }
            const rawCode = codeLines.join('\n');
            const codeHtml = escapeHtml(rawCode);
            htmlBlocks.push(`
                <div class="code-wrapper">
                    <div class="code-header">
                        <span class="code-lang">${escapeHtml(lang)}</span>
                        <button class="code-copy-btn" onclick="copySnippet(this)">複製代碼</button>
                    </div>
                    <pre><code class="language-${escapeHtml(lang)}">${codeHtml}</code></pre>
                </div>
            `);
            continue;
        }

        // 3. Horizontal Rule (---, ___, ***)
        if (line.match(/^(\s*[-*_]\s*){3,}$/)) {
            htmlBlocks.push('<hr>');
            i++;
            continue;
        }

        // 4. Headings (#, ##, ###, ####, #####, ######)
        const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
        if (headingMatch) {
            const level = headingMatch[1].length;
            const headingText = headingMatch[2].trim();
            const id = slugify(headingText) || `heading-${toc.length + 1}`;
            const parsedText = parseInline(headingText);

            const cleanTocText = headingText
                .replace(/`([^`]+)`/g, '$1')
                .replace(/\*\*([^*]+)\*\*/g, '$1')
                .replace(/_([^_]+)_/g, '$1');

            toc.push({ level, id, text: cleanTocText });
            htmlBlocks.push(`<h${level} id="${id}"><a href="#${id}" class="heading-anchor">#</a>${parsedText}</h${level}>`);
            i++;
            continue;
        }

        // 5. Blockquote (> ...)
        if (line.startsWith('>')) {
            const quoteLines = [];
            while (i < lines.length && lines[i].startsWith('>')) {
                quoteLines.push(lines[i].replace(/^>\s?/, ''));
                i++;
            }
            const quoteContent = quoteLines.map(l => parseInline(l)).join('<br>');
            htmlBlocks.push(`<blockquote>${quoteContent}</blockquote>`);
            continue;
        }

        // 6. Table (| col1 | col2 | ...)
        if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
            const tableLines = [];
            while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
                tableLines.push(lines[i].trim());
                i++;
            }

            if (tableLines.length >= 2 && tableLines[1].includes('-')) {
                const parseRow = (rowStr) => {
                    const trimmed = rowStr.replace(/^\|/, '').replace(/\|$/, '');
                    return trimmed.split('|').map(c => parseInline(c.trim()));
                };

                const headerCols = parseRow(tableLines[0]);
                const bodyRows = tableLines.slice(2).map(parseRow);

                let tableHtml = '<div class="table-container"><table><thead><tr>';
                for (const col of headerCols) {
                    tableHtml += `<th>${col}</th>`;
                }
                tableHtml += '</tr></thead><tbody>';

                for (const row of bodyRows) {
                    tableHtml += '<tr>';
                    for (const cell of row) {
                        tableHtml += `<td>${cell}</td>`;
                    }
                    tableHtml += '</tr>';
                }
                tableHtml += '</tbody></table></div>';
                htmlBlocks.push(tableHtml);
                continue;
            } else {
                const text = tableLines.map(l => parseInline(l)).join('<br>');
                htmlBlocks.push(`<p>${text}</p>`);
                continue;
            }
        }

        // 7. Unordered List (- or *)
        if (line.match(/^(\s*)([-*+])\s+(.*)$/)) {
            const listItems = [];
            while (i < lines.length && lines[i].match(/^(\s*)([-*+])\s+(.*)$/)) {
                const itemMatch = lines[i].match(/^(\s*)([-*+])\s+(.*)$/);
                listItems.push(itemMatch[3]);
                i++;
            }
            let listHtml = '<ul>';
            for (const item of listItems) {
                listHtml += `<li>${parseInline(item)}</li>`;
            }
            listHtml += '</ul>';
            htmlBlocks.push(listHtml);
            continue;
        }

        // 8. Ordered List (1. 2. 3.)
        if (line.match(/^(\s*)\d+\.\s+(.*)$/)) {
            const listItems = [];
            while (i < lines.length && lines[i].match(/^(\s*)\d+\.\s+(.*)$/)) {
                const itemMatch = lines[i].match(/^(\s*)\d+\.\s+(.*)$/);
                listItems.push(itemMatch[2]);
                i++;
            }
            let listHtml = '<ol>';
            for (const item of listItems) {
                listHtml += `<li>${parseInline(item)}</li>`;
            }
            listHtml += '</ol>';
            htmlBlocks.push(listHtml);
            continue;
        }

        // 9. Standard Paragraph
        const paraLines = [];
        while (
            i < lines.length &&
            lines[i].trim() &&
            !lines[i].startsWith('#') &&
            !lines[i].match(/^\s*```/) &&
            !lines[i].startsWith('>') &&
            !(lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) &&
            !lines[i].match(/^(\s*)[-*+]\s+/) &&
            !lines[i].match(/^(\s*)\d+\.\s+/) &&
            !lines[i].match(/^(\s*[-*_]\s*){3,}$/)
        ) {
            paraLines.push(lines[i]);
            i++;
        }

        if (paraLines.length > 0) {
            const text = paraLines.map(l => parseInline(l)).join('<br>');
            htmlBlocks.push(`<p>${text}</p>`);
        } else {
            htmlBlocks.push(`<p>${parseInline(lines[i])}</p>`);
            i++;
        }
    }

    return {
        html: htmlBlocks.join('\n'),
        toc
    };
}

/**
 * Wraps markdown HTML in a responsive documentation layout with sidebar TOC.
 */
export function renderDocumentationPage(markdown, options = {}) {
    const { title = 'API 說明手冊 - Registry Center' } = options;
    const { html, toc } = markdownToHtml(markdown);

    const tocHtml = toc
        .filter(item => item.level <= 3)
        .map(item => {
            const indentClass = `toc-level-${item.level}`;
            return `<a href="#${item.id}" class="toc-link ${indentClass}">${escapeHtml(item.text)}</a>`;
        })
        .join('\n');

    return `<!doctype html>
<html lang="zh-TW">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)}</title>
    <style>
        :root {
            --primary: #4f46e5;
            --primary-hover: #4338ca;
            --primary-light: #eef2ff;
            --slate-900: #0f172a;
            --slate-800: #1e293b;
            --slate-700: #334155;
            --slate-600: #475569;
            --slate-500: #64748b;
            --slate-400: #94a3b8;
            --slate-300: #cbd5e1;
            --slate-200: #e2e8f0;
            --slate-100: #f1f5f9;
            --slate-50: #f8fafc;
            --font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            --font-mono: Consolas, Monaco, "Courier New", monospace;
        }

        * { box-sizing: border-box; margin: 0; padding: 0; }

        body {
            font-family: var(--font-family);
            background: #ffffff;
            color: var(--slate-800);
            line-height: 1.7;
            font-size: 15px;
        }

        /* Top Navbar */
        .docs-navbar {
            position: sticky;
            top: 0;
            z-index: 100;
            background: rgba(255, 255, 255, 0.95);
            backdrop-filter: blur(8px);
            border-bottom: 1px solid var(--slate-200);
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 12px 28px;
        }

        .navbar-brand {
            display: flex;
            align-items: center;
            gap: 10px;
            font-weight: 700;
            font-size: 16px;
            color: var(--slate-900);
            text-decoration: none;
        }

        .navbar-brand .brand-badge {
            background: var(--primary-light);
            color: var(--primary);
            font-size: 11px;
            padding: 2px 8px;
            border-radius: 9999px;
            font-weight: 600;
        }

        .navbar-actions {
            display: flex;
            align-items: center;
            gap: 10px;
        }

        .btn-nav {
            font-size: 13px;
            font-weight: 600;
            padding: 7px 14px;
            border-radius: 8px;
            text-decoration: none;
            display: inline-flex;
            align-items: center;
            gap: 6px;
            transition: all 0.2s;
        }

        .btn-nav-primary {
            background: var(--primary);
            color: white;
            border: 1px solid transparent;
        }
        .btn-nav-primary:hover {
            background: var(--primary-hover);
        }

        .btn-nav-secondary {
            background: var(--slate-100);
            color: var(--slate-700);
            border: 1px solid var(--slate-200);
        }
        .btn-nav-secondary:hover {
            background: var(--slate-200);
            color: var(--slate-900);
        }

        /* Layout Container */
        .docs-layout {
            display: flex;
            max-width: 1360px;
            margin: 0 auto;
        }

        /* Sidebar TOC */
        .docs-sidebar {
            width: 280px;
            flex-shrink: 0;
            position: sticky;
            top: 57px;
            height: calc(100vh - 57px);
            overflow-y: auto;
            padding: 24px 16px 40px;
            border-right: 1px solid var(--slate-100);
        }

        .toc-title {
            font-size: 12px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.5px;
            color: var(--slate-400);
            margin-bottom: 12px;
            padding-left: 8px;
        }

        .toc-link {
            display: block;
            color: var(--slate-600);
            text-decoration: none;
            font-size: 13px;
            padding: 5px 8px;
            border-radius: 6px;
            margin-bottom: 2px;
            transition: all 0.15s;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .toc-link:hover {
            color: var(--primary);
            background: var(--primary-light);
        }

        .toc-level-1 { font-weight: 700; color: var(--slate-900); }
        .toc-level-2 { font-weight: 600; padding-left: 14px; }
        .toc-level-3 { padding-left: 26px; font-size: 12.5px; color: var(--slate-500); }

        /* Main Content */
        .docs-content {
            flex: 1;
            min-width: 0;
            padding: 36px 48px 80px;
            max-width: 960px;
        }

        /* Markdown Typography */
        h1, h2, h3, h4, h5, h6 {
            color: var(--slate-900);
            font-weight: 700;
            line-height: 1.35;
            margin-top: 1.8em;
            margin-bottom: 0.6em;
            position: relative;
        }

        h1 { font-size: 28px; margin-top: 0; border-bottom: 1px solid var(--slate-200); padding-bottom: 12px; }
        h2 { font-size: 22px; border-bottom: 1px solid var(--slate-100); padding-bottom: 8px; }
        h3 { font-size: 18px; }
        h4 { font-size: 15px; }

        .heading-anchor {
            position: absolute;
            left: -20px;
            color: var(--slate-300);
            text-decoration: none;
            font-weight: 400;
            opacity: 0;
            transition: opacity 0.2s;
        }
        h1:hover .heading-anchor, h2:hover .heading-anchor, h3:hover .heading-anchor {
            opacity: 1;
            color: var(--primary);
        }

        p {
            margin-bottom: 1.2em;
            color: var(--slate-700);
        }

        a {
            color: var(--primary);
            text-decoration: none;
        }
        a:hover {
            text-decoration: underline;
        }

        blockquote {
            background: var(--slate-50);
            border-left: 4px solid var(--primary);
            padding: 14px 20px;
            border-radius: 0 8px 8px 0;
            margin: 1.4em 0;
            color: var(--slate-700);
            font-size: 14px;
        }

        hr {
            border: 0;
            border-top: 1px solid var(--slate-200);
            margin: 2.2em 0;
        }

        ul, ol {
            margin: 1em 0 1.4em 24px;
            color: var(--slate-700);
        }

        li {
            margin-bottom: 0.4em;
        }

        code {
            font-family: var(--font-mono);
            font-size: 13px;
            background: var(--slate-100);
            padding: 2px 6px;
            border-radius: 4px;
            color: #be185d;
        }

        /* Code Blocks */
        .code-wrapper {
            background: #1e1b4b;
            border-radius: 10px;
            margin: 1.4em 0;
            overflow: hidden;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
        }

        .code-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            background: #17153b;
            padding: 8px 16px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        }

        .code-lang {
            font-size: 11px;
            font-weight: 700;
            text-transform: uppercase;
            color: #a5b4fc;
            letter-spacing: 0.5px;
        }

        .code-copy-btn {
            background: rgba(255, 255, 255, 0.1);
            color: #e0e7ff;
            border: none;
            padding: 3px 10px;
            border-radius: 5px;
            font-size: 11px;
            cursor: pointer;
            transition: all 0.2s;
        }
        .code-copy-btn:hover {
            background: rgba(255, 255, 255, 0.2);
            color: white;
        }

        pre {
            padding: 16px;
            overflow-x: auto;
            color: #f8fafc;
            font-family: var(--font-mono);
            font-size: 13px;
            line-height: 1.6;
        }

        pre code {
            background: transparent;
            padding: 0;
            color: inherit;
            border-radius: 0;
            white-space: pre;
        }

        /* Tables */
        .table-container {
            overflow-x: auto;
            margin: 1.4em 0;
            border: 1px solid var(--slate-200);
            border-radius: 8px;
        }

        table {
            width: 100%;
            border-collapse: collapse;
            text-align: left;
            font-size: 13.5px;
        }

        th {
            background: var(--slate-50);
            color: var(--slate-700);
            font-weight: 700;
            padding: 10px 14px;
            border-bottom: 1px solid var(--slate-200);
        }

        td {
            padding: 10px 14px;
            border-bottom: 1px solid var(--slate-100);
            color: var(--slate-800);
        }

        tr:last-child td {
            border-bottom: none;
        }

        tr:hover td {
            background: #fbfcfe;
        }

        /* Responsive */
        @media (max-width: 900px) {
            .docs-sidebar { display: none; }
            .docs-content { padding: 24px 20px; }
        }
    </style>
</head>
<body>

    <!-- Header / Navbar -->
    <header class="docs-navbar">
        <a href="/" class="navbar-brand">
            <span>📖</span>
            <span>Registry Center 文件中心</span>
            <span class="brand-badge">Agent Guide</span>
        </a>
        <div class="navbar-actions">
            <a href="/docs/raw" class="btn-nav btn-nav-secondary" target="_blank" title="獲取未經渲染的原始 Markdown 文檔">
                <span>📄</span> 原始文檔 (Raw)
            </a>
            <a href="/" class="btn-nav btn-nav-primary">
                <span>🖥</span> 返回控制台
            </a>
        </div>
    </header>

    <!-- Content Layout -->
    <div class="docs-layout">
        <!-- Sidebar Navigation (TOC) -->
        <aside class="docs-sidebar">
            <div class="toc-title">目錄導覽 (Contents)</div>
            ${tocHtml}
        </aside>

        <!-- Main Documentation Body -->
        <main class="docs-content">
            ${html}
        </main>
    </div>

    <script>
        function copySnippet(btn) {
            const pre = btn.closest('.code-wrapper').querySelector('pre');
            if (!pre) return;
            const code = pre.textContent;
            navigator.clipboard.writeText(code).then(() => {
                const originalText = btn.textContent;
                btn.textContent = '已複製！';
                btn.style.background = '#059669';
                setTimeout(() => {
                    btn.textContent = originalText;
                    btn.style.background = '';
                }, 1800);
            }).catch(err => {
                alert('複製失敗: ' + err.message);
            });
        }
    </script>
</body>
</html>`;
}
