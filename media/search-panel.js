/* global acquireVsCodeApi */
(() => {
    'use strict';
    const vscode = acquireVsCodeApi();
    const $ = id => document.getElementById(id);
    const zh = document.documentElement.lang === 'zh';
    const searching = zh ? '搜索中…' : 'Searching…';
    const saved = vscode.getState() || {};
    const state = { query: '', filter: 'all', revision: 0, token: 0, items: [], selected: null, previewVisible: saved.previewVisible !== false };
    const rows = new Map();
    const query = $('query');
    const results = $('results');
    const code = $('code');
    let initialized = false;

    // Keep the hit visible when a long code line or a narrow panel clips the prefix.
    const matchObserver = new ResizeObserver(entries => {
        for (const { target } of entries) {
            const marks = target.querySelectorAll('mark');
            const mark = marks[marks.length - 1];
            if (!mark) { continue; }
            const end = mark.offsetLeft + mark.offsetWidth;
            const shift = target.scrollWidth > target.clientWidth
                ? Math.max(0, Math.min(mark.offsetLeft - 12, end + 24 - target.clientWidth)) : 0;
            target.classList.toggle('shifted', shift > 0);
            target.scrollLeft = shift;
        }
    });

    function persist() {
        vscode.setState({ query: state.query, filter: state.filter, previewVisible: state.previewVisible });
    }

    function clearPreview(message = 'Select a result to preview its context') {
        $('preview-message').textContent = message;
        $('preview-message').hidden = false;
        $('code-content').hidden = true;
        $('location').textContent = '';
        $('preview-path').title = '';
        $('preview-note').hidden = true;
        code.replaceChildren();
    }

    function search() {
        state.query = query.value;
        state.revision++;
        state.token++;
        state.items = [];
        state.selected = null;
        state.userSelected = false;
        matchObserver.disconnect();
        rows.clear();
        results.replaceChildren();
        results.scrollTop = 0;
        results.setAttribute('aria-busy', 'true');
        $('busy').textContent = searching;
        $('count').textContent = '';
        $('open').disabled = true;
        $('open').hidden = true;
        clearPreview(searching);
        persist();
        vscode.postMessage({ type: 'search', query: state.query, filter: state.filter, revision: state.revision, includeNonProject: $('external').checked });
    }

    function choose(id, reveal = false, force = false) {
        const changed = state.selected !== id;
        state.selected = id;
        for (const [key, row] of rows) {
            row.element.setAttribute('aria-selected', String(key === id));
        }
        const row = rows.get(id);
        if (row) {
            results.setAttribute('aria-activedescendant', row.element.id);
            query.setAttribute('aria-activedescendant', row.element.id);
            if (reveal) { row.element.scrollIntoView({ block: 'nearest' }); }
        } else {
            results.removeAttribute('aria-activedescendant');
            query.removeAttribute('aria-activedescendant');
        }
        const item = state.items.find(candidate => candidate.id === id);
        $('open').disabled = !item;
        $('open').hidden = !item;
        $('open').textContent = item?.canSplit ? (zh ? '在右侧拆分中打开' : 'Open to the Side')
            : item?.type === 'command' ? (zh ? '运行 ↵' : 'Run ↵') : (zh ? '打开 ↵' : 'Open ↵');
        if ((changed || force) && row && state.previewVisible) {
            state.token++;
            clearPreview(zh ? '加载预览…' : 'Loading preview…');
            vscode.postMessage({ type: 'select', revision: state.revision, id, token: state.token });
        }
    }

    function open(beside = false) {
        if (state.selected) {
            vscode.postMessage({ type: 'open', revision: state.revision, id: state.selected, beside });
        }
    }

    function labelWithMatch(element, item) {
        const text = item.type === 'api' ? item.label.slice(item.label.indexOf(' ') + 1) : item.label;
        // Only use HTML from the extension's escaping syntax highlighter.
        if (item.type === 'text' && item.html) { element.innerHTML = item.html; }
        else { element.textContent = text; }
        const term = item.match || state.query.trim().replace(/^"|"$/g, '');
        const index = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1;
        if (index >= 0) {
            markSource(element, index, index + term.length);
            if (element.classList.contains('code-label')) { matchObserver.observe(element); }
        }
    }

    function renderResults(message) {
        const previous = state.selected;
        const scroll = results.scrollTop;
        state.items = message.items;
        const fragment = document.createDocumentFragment();
        const ids = new Set(message.items.map(item => item.id));
        for (const key of rows.keys()) { if (!ids.has(key)) { rows.delete(key); } }
        message.items.forEach((item, index) => {
            let row = rows.get(item.id);
            if (!row) {
                const element = document.createElement('div');
                element.className = 'result';
                element.setAttribute('role', 'option');
                element.tabIndex = -1;
                const icon = document.createElement('span');
                icon.className = `kind kind-${item.type}`;
                if (item.type === 'api') {
                    icon.textContent = item.label.split(' ')[0];
                    icon.dataset.method = icon.textContent;
                } else {
                    if (item.kind) { icon.dataset.kind = item.kind; }
                    icon.textContent = item.kind?.slice(0, 1) || ({ file: 'F', symbol: 'S', class: 'C', text: 'T', command: '›' })[item.type] || '·';
                }
                icon.setAttribute('aria-hidden', 'true');
                const label = document.createElement('span');
                label.className = 'result-label';
                if (item.type === 'text' || item.kind) { label.classList.add('code-label'); }
                const path = document.createElement('span');
                path.className = 'result-path';
                const file = document.createElement('span');
                file.className = 'result-file';
                element.append(icon, label, path, file);
                element.addEventListener('click', () => { state.userSelected = true; results.focus(); choose(item.id); });
                element.addEventListener('dblclick', () => open());
                row = { element, label, path, file, labelText: null, pathText: null };
                rows.set(item.id, row);
            }
            row.element.id = `result-${index}`;
            if (row.labelText !== item.label) {
                labelWithMatch(row.label, item);
                row.labelText = item.label;
            }
            const location = (item.handler ? item.handler + '  ·  ' : '') + item.path + (item.line ? ':' + item.line : '');
            if (row.pathText !== location) {
                if (item.type === 'text' || item.kind) {
                    const path = item.path.replaceAll('\\', '/');
                    const slash = path.lastIndexOf('/');
                    row.path.textContent = item.container || (item.kind ? path.slice(0, slash + 1) : '');
                    row.file.textContent = (item.file || path.slice(slash + 1)) + (item.line ? ':' + item.line : '');
                } else {
                    row.path.textContent = location;
                }
                row.pathText = location;
            }
            row.element.title = `${item.label}\n${location}`;
            fragment.append(row.element);
        });
        results.replaceChildren(fragment);
        results.scrollTop = scroll;
        // Until the user navigates, follow the best hit as slower symbol providers arrive.
        const selected = ids.has(previous) && state.userSelected ? previous : message.items[0]?.id || null;
        choose(selected, false);
        results.setAttribute('aria-busy', String(message.busy));
        $('busy').textContent = message.busy ? searching : '';
        $('count').textContent = message.error || (zh ? `${message.items.length} 项` : `${message.items.length} result${message.items.length === 1 ? '' : 's'}`);
        $('count').title = message.error || '';
        if (!message.items.length) {
            const empty = document.createElement('div');
            empty.className = 'empty-results';
            empty.textContent = message.busy ? searching : message.error || (zh ? '无匹配结果' : 'No results');
            results.append(empty);
            clearPreview(message.busy ? searching : (zh ? '试试其他关键词或分类' : 'Try another search or category'));
        }
    }

    function markSource(element, start, end) {
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) { return; }
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const matches = [];
        let offset = 0;
        while (walker.nextNode()) {
            const node = walker.currentNode;
            const next = offset + node.textContent.length;
            if (next > start && offset < end) { matches.push({ node, from: Math.max(0, start - offset), to: Math.min(node.textContent.length, end - offset) }); }
            offset = next;
        }
        for (const { node, from, to } of matches) {
            const text = node.textContent;
            const mark = document.createElement('mark');
            if (element === code) { mark.className = 'source-match'; }
            mark.textContent = text.slice(from, to);
            node.replaceWith(document.createTextNode(text.slice(0, from)), mark, document.createTextNode(text.slice(to)));
        }
    }

    function renderHints(hints) {
        // Offsets refer to the original source. Generated labels stay out of selections and clipboard text.
        code.querySelectorAll('.inlay').forEach(node => node.remove());
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        let offset = 0;
        let index = 0;
        while (walker.nextNode() && index < hints.length) {
            const node = walker.currentNode;
            const end = offset + node.length;
            const parts = [];
            let start = 0;
            while (index < hints.length && hints[index].offset <= end) {
                const hint = hints[index++];
                const badge = document.createElement('span');
                badge.className = 'inlay';
                badge.dataset.value = hint.value;
                badge.setAttribute('aria-label', hint.value);
                parts.push(node.data.slice(start, hint.offset - offset), badge);
                start = hint.offset - offset;
            }
            if (parts.length) {
                node.before(...parts);
                node.deleteData(0, start);
            }
            offset = end;
        }
    }

    function renderPreview(preview) {
        const selected = state.items.find(item => item.id === state.selected);
        code.dataset.kind = selected?.kind || '';
        const line = selected?.line;
        const location = (preview.path || '') + (line ? ':' + line : '');
        $('location').textContent = location;
        $('preview-path').title = location;
        if (preview.message) {
            $('preview-message').textContent = preview.message;
            $('preview-message').hidden = false;
            $('code-content').hidden = true;
            return;
        }
        $('preview-message').hidden = true;
        $('code-content').hidden = false;
        $('line-numbers').textContent = Array.from({ length: preview.lineCount }, (_, index) => preview.firstLine + index).join('\n');
        // Only the extension's escaping syntax highlighter produces this HTML.
        code.innerHTML = preview.html || '';
        markSource(code, preview.highlightStart, preview.highlightEnd);
        $('active-line').style.top = `${8 + (preview.targetLine - preview.firstLine) * 20}px`;
        $('preview-note').hidden = !preview.truncated;
        $('code-viewport').scrollLeft = 0;
        $('code-viewport').scrollTop = Math.max(0, (preview.targetLine - preview.firstLine) * 20 - $('code-viewport').clientHeight * 0.35);
    }

    function setPreviewVisible(visible) {
        state.previewVisible = visible;
        document.querySelector('.shell').classList.toggle('without-preview', !visible);
        $('preview').hidden = !visible;
        $('splitter').hidden = !visible;
        $('toggle-preview').setAttribute('aria-pressed', String(visible));
        const toggle = visible ? (zh ? '隐藏预览' : 'Hide preview') : (zh ? '显示预览' : 'Show preview');
        $('toggle-preview').setAttribute('aria-label', toggle);
        $('toggle-preview').title = toggle;
        if (visible) { choose(state.selected, false, true); }
        else { state.token++; vscode.postMessage({ type: 'hidePreview' }); }
        persist();
    }

    function setFilter(filter) {
        state.filter = filter;
        query.placeholder = filter === 'apis' ? (zh ? '搜索 URL、请求方法或处理函数' : 'Search by URL, method or handler')
            : (zh ? '搜索文件、符号、端点、操作和文本' : 'Search files, symbols, APIs, actions and text');
        for (const tab of document.querySelectorAll('[data-filter]')) {
            tab.setAttribute('aria-selected', String(tab.dataset.filter === filter));
        }
        search();
        query.focus();
    }

    $('external').addEventListener('change', () => {
        search();
        query.focus();
    });
    query.addEventListener('input', search);
    for (const tab of document.querySelectorAll('[data-filter]')) {
        tab.addEventListener('click', () => setFilter(tab.dataset.filter));
        tab.addEventListener('keydown', event => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                const tabs = [...document.querySelectorAll('[data-filter]')];
                const next = tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
                event.preventDefault(); setFilter(next.dataset.filter); next.focus();
            }
        });
    }
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); vscode.postMessage({ type: 'close' }); return; }
        if (!(event.target === query || event.target === results || event.target.closest('.result'))) { return; }
        if (event.isComposing) { return; }
        if (event.key === 'Enter') { event.preventDefault(); open(); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const index = state.items.findIndex(item => item.id === state.selected);
            const next = Math.max(0, Math.min(state.items.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
            if (state.items[next]) { state.userSelected = true; choose(state.items[next].id, true); }
        }
    });
    $('open').addEventListener('click', () => open(state.items.some(item => item.id === state.selected && item.canSplit)));
    $('close').addEventListener('click', () => vscode.postMessage({ type: 'close' }));
    $('toggle-preview').addEventListener('click', () => setPreviewVisible(!state.previewVisible));

    const splitter = $('splitter');
    function resizeResults(height) {
        const available = document.querySelector('.shell').clientHeight - 130;
        const next = Math.max(48, Math.min(Math.max(48, available - 60), height));
        results.style.flexBasis = `${next}px`;
        splitter.setAttribute('aria-valuenow', String(Math.round(next)));
    }
    splitter.addEventListener('pointerdown', event => {
        event.preventDefault();
        splitter.setPointerCapture(event.pointerId);
        const start = event.clientY;
        const height = results.clientHeight;
        const move = next => resizeResults(height + next.clientY - start);
        const finish = () => {
            splitter.removeEventListener('pointermove', move);
            splitter.removeEventListener('pointerup', finish);
            splitter.removeEventListener('pointercancel', finish);
        };
        splitter.addEventListener('pointermove', move);
        splitter.addEventListener('pointerup', finish);
        splitter.addEventListener('pointercancel', finish);
    });
    splitter.addEventListener('keydown', event => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault(); resizeResults(results.clientHeight + (event.key === 'ArrowDown' ? 20 : -20));
        }
    });
    window.addEventListener('message', event => {
        const message = event.data;
        if (message.type === 'init' && !initialized) {
            initialized = true;
            $('external').checked = message.includeNonProject === true;
            query.value = typeof saved.query === 'string' ? saved.query : message.query || '';
            setPreviewVisible(state.previewVisible);
            setFilter(Array.from(document.querySelectorAll('[data-filter]')).some(tab => tab.dataset.filter === saved.filter) ? saved.filter : 'all');
            query.select();
        } else if (message.type === 'focus') {
            query.focus();
        } else if (message.type === 'results' && message.revision === state.revision) {
            renderResults(message);
        } else if (message.revision === state.revision && message.id === state.selected && message.token === state.token && state.previewVisible) {
            if (message.type === 'preview') { renderPreview(message.preview); }
            if (message.type === 'hints') { renderHints(message.hints); }
        }
    });
    vscode.postMessage({ type: 'ready' });
})();
