import * as assert from 'assert';
import * as vscode from 'vscode';
import { SearchPanel } from '../ui/search-panel';
import { readCodePreview, readConstantHints, CodePreview } from '../ui/code-preview';
import { SearchService } from '../core/search-service';
import { SearchItem, SearchItemType } from '../core/types';

function item(id: string, action = async () => {}): SearchItem {
    return { id, type: SearchItemType.Command, label: id, description: id, detail: id, action };
}

function harness(reader?: (result: SearchItem) => Promise<CodePreview>) {
    const sent: any[] = [];
    const service = {
        startIndexing() {}, cancelPendingSearches() {}, scheduleBackgroundRefresh() {},
        getDefaultItems: async (): Promise<SearchItem[]> => [], searchIndexed: async (): Promise<SearchItem[]> => [], searchApis: async (): Promise<SearchItem[]> => [], searchSymbols: async (): Promise<SearchItem[]> => [], searchText: async (): Promise<SearchItem[]> => [],
        mergeResults: (_query: string, groups: SearchItem[][]) => groups.flat()
    };
    const context = { workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async () => {} } } as unknown as vscode.ExtensionContext;
    const subject = new SearchPanel(service as unknown as SearchService, context, reader);
    const controller = subject as any;
    let closed = false;

    controller.panel = {
        webview: { postMessage: async (message: any) => { sent.push(message); } },
        dispose: () => { closed = true; controller.panel = undefined; controller.cancel(); controller.results.clear(); }
    };
    controller.revision = 1;

    return { subject, controller, service, sent, closed: () => closed };
}

suite('Integrated search panel', () => {
    test('previewing and hiding preview never open an item or close the candidate panel', async () => {
        let actions = 0;
        const result = item('one', async () => { actions++; });
        const h = harness();

        try {
            h.controller.results.set(result.id, result);
            await h.controller.receive({ type: 'select', id: result.id, revision: 1, token: 1 });
            await h.controller.receive({ type: 'hidePreview' });
            assert.strictEqual(actions, 0);
            assert.strictEqual(h.closed(), false);
            assert.ok(h.controller.results.has(result.id));
            assert.strictEqual(h.sent[0].type, 'preview');
            await h.controller.receive({ type: 'open', id: result.id, revision: 0 });
            assert.strictEqual(actions, 0, 'stale rows must not execute');
            await h.controller.receive({ type: 'open', id: result.id, revision: 1 });
            assert.strictEqual(actions, 1);
            assert.strictEqual(h.closed(), true);
        } finally { h.subject.dispose(); }
    });

    test('a slower previous preview cannot overwrite a newer selection', async () => {
        let release!: (preview: CodePreview) => void;
        const h = harness(result => result.id === 'slow' ? new Promise(resolve => { release = resolve; }) : Promise.resolve({ path: 'fast' }));

        try {
            h.controller.results.set('slow', item('slow'));
            h.controller.results.set('fast', item('fast'));
            const old = h.controller.receive({ type: 'select', id: 'slow', revision: 1, token: 1 });

            await h.controller.receive({ type: 'select', id: 'fast', revision: 1, token: 2 });
            release({ path: 'slow' });
            await old;
            assert.deepStrictEqual(h.sent.map(message => message.id), ['fast']);
        } finally { h.subject.dispose(); }
    });

    test('closing the preview invalidates in-flight reads but preserves results', async () => {
        let release!: (preview: CodePreview) => void;
        const h = harness(() => new Promise(resolve => { release = resolve; }));

        try {
            h.controller.results.set('slow', item('slow'));
            const pending = h.controller.receive({ type: 'select', id: 'slow', revision: 1, token: 1 });

            await h.controller.receive({ type: 'hidePreview' });
            release({ path: 'slow' });
            await pending;
            assert.strictEqual(h.sent.length, 0);
            assert.ok(h.controller.results.has('slow'));
        } finally { h.subject.dispose(); }
    });

    test('late search contributors cannot restore results for an obsolete query', async () => {
        let release!: (items: SearchItem[]) => void;
        const h = harness();

        h.service.searchIndexed = async () => [item('old-file')];
        h.service.searchSymbols = () => new Promise(resolve => { release = resolve; });
        try {
            const pending = h.controller.search('old', 'all', 1);

            await Promise.resolve();
            await h.controller.receive({ type: 'search', query: 'new', filter: 'files', revision: 2 });
            const previousLength = h.sent.length;

            release([item('old-symbol')]);
            await pending;
            assert.strictEqual(h.sent.length, previousLength);
            assert.strictEqual(h.controller.results.size, 0);
        } finally { h.subject.dispose(); }
    });

    test('APIs lists routes on an empty query and exposes the handler in All and APIs', async () => {
        const h = harness();
        const route = { ...item('api'), label: 'GET /items', type: SearchItemType.Api, description: 'listItems' };

        h.service.searchApis = async () => [route];
        try {
            for (const [query, filter] of [['', 'apis'], ['/items', 'all']]) {
                await h.controller.search(query, filter, 1);
                const result = h.sent[h.sent.length - 1];

                assert.strictEqual(result.busy, false);
                assert.strictEqual(result.items[0].handler, 'listItems');
                assert.strictEqual(result.items[0].label, 'GET /items');
            }
        } finally { h.subject.dispose(); }
    });

    test('default results respect the selected category', async () => {
        const h = harness();

        h.service.getDefaultItems = async () => [{ ...item('file'), type: SearchItemType.File }, item('action')];
        try {
            await h.controller.search('', 'files', 1);
            assert.deepStrictEqual(h.sent[0].items.map((result: any) => result.id), ['file']);
        } finally { h.subject.dispose(); }
    });

    test('scope defaults to dependencies and symbol rows expose the package and location', async () => {
        const h = harness();
        const symbol = { ...item('Alias'), type: SearchItemType.Symbol, uri: vscode.Uri.file('/pkg/mod/lib/const.go'),
            symbolKind: vscode.SymbolKind.Constant, containerName: 'example.org/lib', range: new vscode.Range(5, 1, 5, 6), external: true };

        h.service.searchSymbols = async (...args: unknown[]) => args[2] ? [symbol] : [];
        try {
            await h.controller.receive({ type: 'ready' });
            assert.strictEqual(h.sent[0].includeNonProject, true);
            await h.controller.search('Alias', 'symbols', 1);
            const row = h.sent[1].items[0];

            assert.strictEqual(row.container, 'example.org/lib');
            assert.strictEqual(row.file, 'const.go');
            assert.strictEqual(row.line, 6);
            assert.strictEqual(row.kind, 'Constant');
            assert.strictEqual(row.canSplit, true);
            await h.controller.receive({ type: 'search', revision: 2, query: 'Alias', filter: 'all', includeNonProject: false });
            await h.controller.search('Alias', 'all', 2);
            assert.deepStrictEqual(h.sent[h.sent.length - 1].items, []);
        } finally { h.subject.dispose(); }
    });

    test('results show a short Go function name and safe highlighted source without opening files', async () => {
        const h = harness();
        const uri = vscode.Uri.file('/server/service/api162_test.go');
        const containerName = 'example.org/server/service';
        const name = 'TestV162RetryInvalidSearchQuery';
        const symbol = { ...item('func'), type: SearchItemType.Symbol, label: containerName + '.' + name, uri,
            containerName, symbolKind: vscode.SymbolKind.Function, range: new vscode.Range(530, 5, 530, 36) };
        const label = 'return errors.New("invalid search query <script> $(value)")';
        const usage = { ...item('usage'), type: SearchItemType.TextMatch, label, uri,
            matchText: 'invalid search query', range: new vscode.Range(163, 19, 163, 39) };

        h.service.searchSymbols = async () => [symbol];
        h.service.searchText = async () => [usage];
        try {
            await h.controller.search('invalid search query', 'all', 1);
            const [func, text] = h.sent.at(-1).items;

            assert.strictEqual(func.label, name + '()');
            assert.strictEqual(func.match, 'InvalidSearchQuery');
            assert.strictEqual(func.file, 'api162_test.go');
            assert.strictEqual(func.line, 531);
            assert.strictEqual(func.container, containerName);
            assert.strictEqual(text.label, label);
            assert.ok(text.html.includes('hljs-keyword') && text.html.includes('hljs-string'));
            assert.ok(text.html.includes('&lt;script&gt;') && !text.html.includes('<script>'));
        } finally { h.subject.dispose(); }
    });

    test('Go constant hints use preview offsets and ignore unrelated or stale hints', async () => {
        const content = '\n'.repeat(15) + 'const Alias = pkg.Value';
        const doc = await vscode.workspace.openTextDocument({ language: 'go', content });
        const result = { ...item('Alias'), uri: doc.uri, range: new vscode.Range(15, 6, 15, 11) };
        const registration = vscode.languages.registerInlayHintsProvider({ language: 'go', scheme: 'untitled' }, {
            provideInlayHints(document) {
                return [new vscode.InlayHint(document.lineAt(15).range.end, [new vscode.InlayHintLabelPart('= "model"')]),
                    new vscode.InlayHint(new vscode.Position(15, 6), 'arg:')];
            }
        });

        try {
            const preview = await readCodePreview(result);

            assert.deepStrictEqual(await readConstantHints(result, preview), [{ offset: content.length - 5, value: '= "model"' }]);
            assert.deepStrictEqual(await readConstantHints(result, { ...preview, version: -1 }), []);
            assert.deepStrictEqual(await readConstantHints(result, { ...preview, truncated: true }), []);
        } finally { registration.dispose(); }
    });

    test('preview reads bounded unsaved code with real line numbers and safe syntax HTML', async () => {
        const content = Array.from({ length: 60 }, (_, index) => `const value${index} = ${index};`).join('\n');
        const document = await vscode.workspace.openTextDocument({ language: 'typescript', content });
        const tabCount = vscode.window.tabGroups.all.flatMap(group => group.tabs).length;
        const result = { ...item('code'), type: SearchItemType.TextMatch, uri: document.uri, range: new vscode.Range(25, 6, 25, 13) };
        const edit = new vscode.WorkspaceEdit();

        edit.replace(document.uri, document.lineAt(25).range, 'const changed = "<script>alert(1)</script>";');
        await vscode.workspace.applyEdit(edit);
        const preview = await readCodePreview(result);

        assert.strictEqual(preview.firstLine, 16);
        assert.strictEqual(preview.targetLine, 26);
        assert.strictEqual(preview.lineCount, 41);
        assert.ok(preview.html?.includes('changed'));
        assert.ok(preview.html?.includes('hljs-keyword'));
        assert.ok(!preview.html?.includes('<script>'));
        assert.ok(preview.html?.includes('&lt;script&gt;'));
        assert.strictEqual(vscode.window.tabGroups.all.flatMap(group => group.tabs).length, tabCount);
    });
});
