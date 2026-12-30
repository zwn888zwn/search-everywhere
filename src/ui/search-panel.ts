import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { SearchService } from '../core/search-service';
import { parseSearchQuery, symbolPhraseMatch } from '../core/search-query';
import { SearchItem, SearchItemType, SymbolSearchItem, TextMatchItem } from '../core/types';
import { highlightResultLine, readCodePreview, readConstantHints, resultPath } from './code-preview';

const scopeKey = 'searchEverywhere.includeNonProject';

function resultLabel(item: SearchItem, term: string) {
    if (item.type === SearchItemType.TextMatch) {
        const text = item as TextMatchItem;

        return { label: text.label, html: highlightResultLine(text.uri.path, text.label), match: text.matchText };
    }
    if (item.type !== SearchItemType.Symbol && item.type !== SearchItemType.Class) {
        return { label: String(item.label).replace(/\$\([^)]+\)/g, '') };
    }
    const symbol = item as SymbolSearchItem;
    const path = symbol.uri.path;
    const file = path.slice(path.lastIndexOf('/') + 1);
    const kind = vscode.SymbolKind[symbol.symbolKind];
    let label = symbol.label;
    let container = symbol.containerName || (symbol.external ? path.slice(0, path.lastIndexOf('/')) : undefined);

    if (file.endsWith('.go')) {
        // gopls may return the entire import path in both name and containerName.
        const dot = container && label.startsWith(container + '.') ? container.length : label.indexOf('.', label.lastIndexOf('/') + 1);

        if (dot > 0 && (label.includes('/') || label.slice(0, dot) === container)) {
            container = label.slice(0, dot);
            label = label.slice(dot + 1);
        }
        if ((kind === 'Function' || kind === 'Method') && !label.endsWith(')')) { label += '()'; }
    }

    return { label, match: symbolPhraseMatch(label, term), file, container, kind, external: symbol.external };
}

const filters = ['all', 'classes', 'files', 'symbols', 'apis', 'actions', 'text'] as const;

type Filter = typeof filters[number];
const types: Partial<Record<Filter, SearchItemType[]>> = {
    classes: [SearchItemType.Class], files: [SearchItemType.File], symbols: [SearchItemType.Symbol],
    apis: [SearchItemType.Api], actions: [SearchItemType.Command], text: [SearchItemType.TextMatch]
};

export class SearchPanel implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    private generation = 0;
    private previewGeneration = 0;
    private revision = -1;
    private results = new Map<string, SearchItem>();
    private timer: NodeJS.Timeout | undefined;
    private hintsTimer: NodeJS.Timeout | undefined;
    private opening = false;
    private includeNonProject: boolean;
    private selection: { id: string; token: number } | undefined;
    private documentSubscription: vscode.Disposable;

    constructor(private service: SearchService, private context: vscode.ExtensionContext, private previewReader = readCodePreview) {
        this.includeNonProject = context.workspaceState.get(scopeKey, true);
        this.documentSubscription = vscode.workspace.onDidChangeTextDocument(event => {
            const selection = this.selection;
            const item = selection && this.results.get(selection.id);

            if (item && 'uri' in item && item.uri instanceof vscode.Uri && item.uri.toString() === event.document.uri.toString()) {
                void this.select(selection.id, this.revision, selection.token);
            }
        });
    }

    public show(): void {
        if (this.panel) {
            this.panel.reveal();
            void this.panel.webview.postMessage({ type: 'focus' });

            return;
        }

        this.opening = false;
        this.panel = vscode.window.createWebviewPanel('searchEverywhere.integrated', 'Search Everywhere', vscode.ViewColumn.Active, {
            enableScripts: true, retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
        });
        this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'assets', 'icon.png');
        this.panel.webview.html = this.html(this.panel.webview);
        this.panel.onDidDispose(() => {
            this.panel = undefined;
            this.cancel();
            this.results.clear();
            this.revision = -1;
            this.service.scheduleBackgroundRefresh(1500);
        });
        this.panel.webview.onDidReceiveMessage(message => { void this.receive(message); });
    }

    private cancel(): void {
        clearTimeout(this.timer);
        clearTimeout(this.hintsTimer);
        this.generation++;
        this.previewGeneration++;
        this.selection = undefined;
        this.service.cancelPendingSearches();
    }

    private async receive(message: unknown): Promise<void> {
        if (!message || typeof message !== 'object' || !('type' in message)) { return; }

        const value = message as Record<string, unknown>;

        if (value.type === 'ready') {
            await this.panel?.webview.postMessage({ type: 'init', includeNonProject: this.includeNonProject, query: this.context.workspaceState.get('searchEverywhere.lastQuery', '') });
        } else if (value.type === 'close') {
            this.panel?.dispose();
        } else if (value.type === 'search' && typeof value.query === 'string' && value.query.length <= 10000 && filters.includes(value.filter as Filter) && Number.isSafeInteger(value.revision)) {
            this.cancel();
            this.revision = value.revision as number;
            this.results.clear();
            const query = value.query;
            const filter = value.filter as Filter;
            const revision = this.revision;

            if (typeof value.includeNonProject === 'boolean' && value.includeNonProject !== this.includeNonProject) {
                this.includeNonProject = value.includeNonProject;
                void this.context.workspaceState.update(scopeKey, this.includeNonProject);
            }

            if (query.trim()) { void this.context.workspaceState.update('searchEverywhere.lastQuery', query.trim()); }

            this.timer = setTimeout(() => { void this.search(query, filter, revision); }, 120);
        } else if (value.type === 'select' && typeof value.id === 'string' && value.revision === this.revision && Number.isSafeInteger(value.token)) {
            await this.select(value.id, this.revision, value.token as number);
        } else if (value.type === 'hidePreview') {
            this.previewGeneration++;
            clearTimeout(this.hintsTimer);
            this.selection = undefined;
        } else if (value.type === 'open' && typeof value.id === 'string' && value.revision === this.revision) {
            await this.open(value.id, value.beside === true);
        }
    }

    private async search(query: string, filter: Filter, revision: number): Promise<void> {
        const generation = this.generation;
        const { term } = parseSearchQuery(query);
        const labels = new Map<string, ReturnType<typeof resultLabel>>();
        const current = () => !!this.panel && generation === this.generation && revision === this.revision;
        const publish = (items: SearchItem[], busy: boolean, error?: string) => {
            if (!current()) { return; }

            const visible = types[filter] ? items.filter(item => types[filter]!.includes(item.type)) : items;

            this.results = new Map(visible.map(item => [item.id, item]));
            void this.panel?.webview.postMessage({
                type: 'results', revision, busy, error,
                items: visible.map(item => {
                    // Later contributors can republish the same highlighted lines.
                    if (!labels.has(item.id)) { labels.set(item.id, resultLabel(item, term)); }

                    return {
                        id: item.id, type: item.type, ...labels.get(item.id),
                        canSplit: 'uri' in item && !('isDirectory' in item && item.isDirectory),
                        path: resultPath(item), handler: item.type === SearchItemType.Api ? item.description : undefined,
                        line: 'range' in item && item.range instanceof vscode.Range ? item.range.start.line + 1 : undefined
                    };
                })
            });
        };

        try {
            this.service.startIndexing();
            if (filter === 'apis') {
                publish(await this.service.searchApis(query), false);
            } else if (!query.trim()) {
                publish(await this.service.getDefaultItems(), false);
            } else if (filter === 'all') {
                const contributors = [this.service.searchIndexed(query), this.service.searchApis(query),
                    this.service.searchSymbols(query, undefined, this.includeNonProject), this.service.searchText(query)];
                const groups: SearchItem[][] = [];
                let pending = contributors.length;
                let error: string | undefined;

                await Promise.all(contributors.map(async (task, index) => {
                    try {
                        groups[index] = await task;
                    } catch {
                        error = 'Some search sources are unavailable.';
                    }
                    pending--;
                    if (current() && (!pending || groups[index]?.length)) {
                        publish(this.service.mergeResults(query, groups), pending > 0, error);
                    }
                }));
            } else {
                const matches = filter === 'text' ? await this.service.searchText(query)
                    : filter === 'symbols' || filter === 'classes' ? await this.service.searchSymbols(query, types[filter], this.includeNonProject)
                        : await this.service.searchIndexed(query, types[filter]);

                publish(this.service.mergeResults(query, [matches]), false);
            }
        } catch (error) {
            publish([], false, `Search failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async select(id: string, revision: number, token: number): Promise<void> {
        const item = this.results.get(id);
        const generation = ++this.previewGeneration;

        clearTimeout(this.hintsTimer);
        this.selection = { id, token };
        if (!item) { return; }

        try {
            const preview = await this.previewReader(item);

            if (this.panel && generation === this.previewGeneration && revision === this.revision) {
                await this.panel.webview.postMessage({ type: 'preview', revision, id, token, preview });
                // Let arrow navigation settle before asking the Go extension. Never block the source preview.
                if (preview.language === 'go' && generation === this.previewGeneration) {
                    this.hintsTimer = setTimeout(async () => {
                        const hints = await readConstantHints(item, preview).catch(() => []);

                        if (hints.length && generation === this.previewGeneration) {
                            void this.panel?.webview.postMessage({ type: 'hints', revision, id, token, hints });
                        }
                    }, 140);
                }
            }
        } catch (error) {
            if (this.panel && generation === this.previewGeneration && revision === this.revision) {
                await this.panel.webview.postMessage({ type: 'preview', revision, id, token, preview: { path: resultPath(item), message: `Cannot preview: ${error instanceof Error ? error.message : String(error)}` } });
            }
        }
    }

    private async open(id: string, beside: boolean): Promise<void> {
        const item = this.results.get(id);

        if (!item || this.opening) { return; }

        this.opening = true;
        this.panel?.dispose();
        try {
            if (beside && 'uri' in item && item.uri instanceof vscode.Uri && !('isDirectory' in item && item.isDirectory)) {
                const selection = 'range' in item && item.range instanceof vscode.Range ? item.range : undefined;

                await vscode.window.showTextDocument(item.uri, { viewColumn: vscode.ViewColumn.Beside, selection, preview: false });
            } else {
                await item.action();
            }
        } catch (error) {
            void vscode.window.showErrorMessage(`Cannot open search result: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.opening = false;
        }
    }

    public close(): void {
        this.panel?.dispose();
    }

    public dispose(): void {
        this.close();
        this.cancel();
        this.documentSubscription.dispose();
    }

    private html(webview: vscode.Webview): string {
        const nonce = randomBytes(16).toString('hex');
        const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', name));

        const zh = vscode.env.language.startsWith('zh');
        const labels = zh ? ['全部', '类', '文件', '符号', '端点', '操作', '文本'] : ['All', 'Classes', 'Files', 'Symbols', 'APIs', 'Actions', 'Text'];

        return `<!doctype html><html lang="${zh ? 'zh' : 'en'}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${asset('search-panel.css')}"></head><body>
<main class="shell" aria-label="Search Everywhere">
<header><nav role="tablist" aria-label="Search category">${filters.map((filter, index) => `<button role="tab" data-filter="${filter}" aria-selected="${index === 0}">${labels[index]}</button>`).join('')}</nav>
<label class="scope" title="${zh ? '包括语言服务返回的外部依赖和标准库符号' : 'Include dependency and standard library symbols from language servers'}"><input id="external" type="checkbox">${zh ? '包括非项目项' : 'Include non-project items'}</label>
<button id="toggle-preview" class="icon-button" aria-label="Toggle preview" aria-pressed="true"><svg viewBox="0 0 16 16"><rect x="2.5" y="1.5" width="11" height="13" rx="1.5"/><path d="M5 5h6M5 8h6M5 11h6"/></svg></button>
<button id="close" class="icon-button" title="${zh ? '关闭搜索 (Esc)' : 'Close search (Esc)'}" aria-label="Close search"><svg viewBox="0 0 16 16"><path d="m3 3 10 10M3 13 13 3"/></svg></button></header>
<div class="search-field"><svg viewBox="0 0 16 16"><circle cx="6.5" cy="6.5" r="4.8"/><path d="m10 10 4.3 4.3"/></svg><input id="query" type="search" aria-label="Search everywhere" autocomplete="off" spellcheck="false"><span id="busy" aria-live="polite"></span></div>
<div id="results" role="listbox" aria-label="Search results" tabindex="0"></div>
<div id="splitter" role="separator" aria-label="Resize code preview" aria-orientation="horizontal" tabindex="0"></div>
<section id="preview" aria-label="Code preview"><div id="code-viewport"><div id="preview-message"></div><div id="code-content" hidden><div id="active-line"></div><pre id="line-numbers" aria-hidden="true"></pre><pre id="code"></pre></div></div><div id="preview-note" hidden>${zh ? '长行已截断，可打开文件查看完整内容。' : 'Long lines are shortened. Open the file for the full source.'}</div></section>
<footer><span id="preview-path"><bdi id="location"></bdi></span><span id="count" aria-live="polite"></span><button id="open" hidden disabled></button></footer>
</main><script nonce="${nonce}" src="${asset('search-panel.js')}"></script></body></html>`;
    }
}
