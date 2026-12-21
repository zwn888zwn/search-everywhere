import { promises as fs } from 'fs';
import * as vscode from 'vscode';
import { SearchItem, SearchItemType } from '../core/types';
import { ExclusionPatterns } from '../utils/exclusions';
import { GinFile, GinRoute, linkGinRoutes, parseGinFile } from './gin-routes';

const isSource = (file: string) => file.endsWith('.go') && !file.endsWith('_test.go');

export function apiMatches(routes: GinRoute[], query: string) {
    const method = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ANY)(?:\s+|$)/i.exec(query);
    const value = query.slice(method?.[0].length ?? 0);
    const term = /^https?:\/\//i.test(value)
        ? value.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/)[0].toLowerCase() || '/'
        : value.split(/[?#]/)[0].toLowerCase();
    const segments = term.split('/');
    const results: { route: GinRoute; rank: number }[] = [];

    if (value && !term) { return []; }
    for (const route of routes) {
        if (method && route.method !== 'ANY' && route.method !== method[1].toUpperCase()) { continue; }
        const url = route.url.toLowerCase();
        let rank = 0;

        if (!term) { rank = 1; }
        else if (url === term || url.slice(1) === term) { rank = 18000; }
        else if (term.startsWith('/') && /[:*]/.test(url)) {
            const pattern = url.split('/');
            const wildcard = pattern[pattern.length - 1].startsWith('*');
            const same = wildcard ? segments.length >= pattern.length : segments.length === pattern.length;

            if (same && pattern.every((part, i) => part.startsWith('*') || part === segments[i] || (part.startsWith(':') && segments[i]))) {
                rank = wildcard ? 15500 : 16500;
            }
        }
        if (!rank && url.includes(term)) { rank = term.includes('/') || method ? 13000 : 8700; }
        if (!rank && !term.includes('/') && route.handler.toLowerCase().includes(term)) { rank = 7600; }
        if (rank) { results.push({ route, rank }); }
    }

    return results.sort((a, b) => b.rank - a.rank || a.route.url.localeCompare(b.route.url) || a.route.method.localeCompare(b.route.method) || a.route.file.localeCompare(b.route.file));
}

// Resolve only the chosen handler. Indexing must never open hundreds of Go
// documents or start gopls. Preview always shows the actual registration.
async function openRoute(uri: vscode.Uri, range: vscode.Range, route: GinRoute): Promise<void> {
    const document = await vscode.workspace.openTextDocument(uri);

    if (route.length && document.getText(range) === route.handler.slice(-route.length)) {
        // Opening the first Go document starts the Go extension asynchronously.
        // Wait for its definition provider before attempting the first jump.
        const go = vscode.extensions.getExtension('golang.go');

        if (go && !go.isActive) { await go.activate().then(undefined, () => undefined); }
        const locations = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
            'vscode.executeDefinitionProvider', uri, range.start
        ).then(value => value, () => undefined);

        if (locations?.length === 1) {
            const location = locations[0];
            const target = 'targetUri' in location ? location.targetUri : location.uri;
            const selection = 'targetUri' in location ? location.targetSelectionRange ?? location.targetRange : location.range;

            await vscode.window.showTextDocument(target, { selection, preview: false });

            return;
        }
    }
    await vscode.window.showTextDocument(document, { selection: range, preview: false });
}

export class ApiProvider {
    private files = new Map<string, GinFile>();
    private changed = new Set<string>();
    private pending?: Promise<void>;
    private routes?: GinRoute[];

    constructor(private listSources: () => Promise<string[]>) {}

    update(uri: vscode.Uri): void {
        if ((this.routes || this.pending) && isSource(uri.fsPath)) { this.changed.add(uri.fsPath); }
    }

    async search(query: string, limit: number): Promise<SearchItem[]> {
        while (!this.routes || this.changed.size || this.pending) {
            this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
            await this.pending;
        }

        return apiMatches(this.routes, query).slice(0, limit).map(({ route, rank }) => {
            const uri = vscode.Uri.file(route.file);
            const range = new vscode.Range(route.line, route.column, route.line, route.column + route.length);

            return {
                id: `api:${uri.toString()}:${route.line}:${route.column}:${route.method}:${route.url}`,
                type: SearchItemType.Api, label: `${route.method} ${route.url}`, description: route.handler,
                detail: vscode.workspace.asRelativePath(uri, true), uri, range, priority: rank,
                iconPath: new vscode.ThemeIcon('globe'), action: () => openRoute(uri, range, route)
            };
        });
    }

    private async refresh(): Promise<void> {
        const incremental = !!this.routes;
        const files = incremental ? [...this.changed] : (await this.listSources()).filter(isSource);

        if (incremental) { this.changed.clear(); }
        const buffers = new Map(vscode.workspace.textDocuments.filter(doc => doc.isDirty).map(doc => [doc.uri.fsPath, doc]));

        for (let i = 0; i < files.length; i += 12) {
            await Promise.all(files.slice(i, i + 12).map(async file => {
                this.files.delete(file);
                try {
                    if (incremental && await ExclusionPatterns.shouldExclude(vscode.Uri.file(file))) { return; }
                    const stat = await fs.lstat(file);

                    if (!stat.isFile() || stat.size > 1024 * 1024) { return; }
                    const source = buffers.get(file)?.getText() ?? await fs.readFile(file, 'utf8');
                    const data = parseGinFile(file, source);

                    if (data) { this.files.set(file, data); }
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { console.warn('Cannot index Gin routes', file, error); }
                }
            }));
        }
        this.routes = linkGinRoutes(this.files);
    }
}
