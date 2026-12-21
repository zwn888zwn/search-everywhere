import type { SyntaxNode as Node } from '@lezer/common';
import { parser } from '@lezer/go';
import * as path from 'path';

type Prefix = { parent?: string; parts: string[] };
type Registration = { method: string; handler: string; line: number; column: number; length: number; prefix: Prefix };
export interface GinFile {
    constants: Map<string, string>;
    mounts: { target: string; prefix: Prefix }[];
    routes: Registration[];
}

export interface GinRoute extends Omit<Registration, 'prefix'> {
    file: string;
    url: string;
}

const verbs = /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Any|Handle)$/;

function children(node: Node): Node[] {
    const items: Node[] = [];

    for (let n = node.firstChild; n; n = n.nextSibling) {
        if (!['(', ')', ',', 'LineComment', 'BlockComment'].includes(n.name)) { items.push(n); }
    }

    return items;
}

function literal(raw: string): string | undefined {
    if (raw.startsWith('`') && raw.endsWith('`')) { return raw.slice(1, -1); }
    if (!raw.startsWith('"')) { return undefined; }
    try { return JSON.parse(raw); } catch { return undefined; }
}

// Keep only small registration records, never source buffers or parse trees.
export function parseGinFile(file: string, source: string): GinFile | undefined {
    const hasRouter = source.includes('github.com/gin-gonic/gin') &&
        /\.\s*(?:Engine|RouterGroup|IRoutes|IRouter|New|Default)\b/.test(source);
    const hasPaths = /\bconst\b/.test(source) && /=\s*["`]\//.test(source);

    if (!hasPaths && !hasRouter) { return; }
    const root = parser.parse(source).topNode;
    const text = (n?: Node | null) => n ? source.slice(n.from, n.to) : '';
    const dir = path.dirname(file);
    const starts = [0];

    for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) { starts.push(i + 1); }
    let line = 0;
    const result: GinFile = { constants: new Map(), mounts: [], routes: [] };
    let gin = '';

    for (const decl of children(root)) {
        if (decl.name === 'ImportDecl' || decl.name === 'ConstDecl') {
            for (const spec of children(decl.getChild('SpecList') ?? decl)) {
                if (spec.name === 'ImportSpec' && literal(text(spec.getChild('String'))) === 'github.com/gin-gonic/gin') {
                    gin = text(spec.getChild('DefName')) || 'gin';
                }
                if (spec.name === 'ConstSpec' && spec.getChildren('DefName').length === 1) {
                    const value = literal(text(spec.lastChild));

                    if (value !== undefined) { result.constants.set(text(spec.getChild('DefName')), value); }
                }
            }
        }
        if (!gin || !['FunctionDecl', 'MethodDecl'].includes(decl.name)) { continue; }
        const block = decl.getChild('Block');

        if (!block) { continue; }
        const params = decl.getChildren('Parameters');
        const method = decl.name === 'MethodDecl';
        const receiver = method ? text(params[0]?.getChild('Parameter')?.lastChild).replace(/^\*/, '') + '.' : '';
        const name = receiver + text(decl.getChild(method ? 'FieldName' : 'DefName'));
        const scope = new Map<string, Prefix>();
        let index = 0;

        for (const param of params[method ? 1 : 0]?.getChildren('Parameter') ?? []) {
            const type = text(param.lastChild).replace(/^\*/, '');
            const names = param.getChildren('DefName');

            if (['Engine', 'RouterGroup', 'IRouter', 'IRoutes'].some(t => type === gin + '.' + t)) {
                names.forEach((id, i) => scope.set(text(id), { parent: dir + '#' + name + ':' + (index + i), parts: [] }));
            }
            index += Math.max(1, names.length);
        }

        function router(expr: Node | null, vars: Map<string, Prefix>): Prefix | undefined {
            if (!expr) { return; }
            if (expr.name === 'VariableName') { return vars.get(text(expr)); }
            if (expr.name !== 'CallExpr' || expr.firstChild?.name !== 'SelectorExpr') { return; }
            const target = expr.firstChild;
            const op = text(target.lastChild);

            if (text(target.firstChild) === gin && (op === 'New' || op === 'Default')) { return { parts: [] }; }
            if (op !== 'Group' && op !== 'Use') { return; }
            const base = router(target.firstChild, vars);

            if (!base || op === 'Use') { return base; }
            const args = expr.getChild('Arguments');

            if (!args) { return; }
            const group = children(args)[0];

            return { ...base, parts: [...base.parts, text(group)] };
        }

        function visit(node: Node, vars: Map<string, Prefix>): void {
            if (node.name === 'FunctionLiteral') { return; }
            if (node.name === 'Block') { vars = new Map(vars); }
            if (node.name === 'VarSpec' || node.name === 'Assignment' || (node.name === 'VarDecl' && node.getChild(':='))) {
                const key = text(node.firstChild);
                const value = router(node.lastChild, vars);

                if (value) { vars.set(key, value); } else { vars.delete(key); }
            }
            if (node.name === 'CallExpr') {
                const target = node.firstChild;
                const args = node.getChild('Arguments');

                if (!target || !args) { return; }
                const op = text(target.lastChild);
                const base = target.name === 'SelectorExpr' ? router(target.firstChild, vars) : undefined;
                const values = children(args);

                if (base && verbs.test(op)) {
                    let verb = op.toUpperCase();

                    if (op === 'Handle') {
                        const raw = text(values.shift());

                        verb = literal(raw) ?? (/^http\.Method/.test(raw) ? raw.slice(11).toUpperCase() : '');
                        if (!/^[A-Z]+$/.test(verb)) { return; }
                    }
                    if (values.length < 2) { return; }
                    const handler = values[values.length - 1];
                    const inline = handler.name === 'FunctionLiteral';
                    const token = inline ? handler.getChild('func') : handler.name === 'SelectorExpr' ? handler.lastChild :
                        handler.name === 'VariableName' ? handler : null;
                    const offset = token?.from ?? handler.from;

                    while (starts[line + 1] <= offset) { line++; }
                    result.routes.push({
                        method: verb, handler: inline ? 'func' : text(handler).replace(/\s+/g, ' ').slice(0, 100),
                        line, column: offset - starts[line], length: inline || !token ? 0 : token.to - token.from,
                        prefix: { ...base, parts: [...base.parts, text(values[0])] }
                    });

                    return;
                }
                // A mount like v.Api.Init(v1.Group("")) or registerUsers(group)
                // supplies the base URL of a router parameter in another file.
                if (!base && vars.size) {
                    const callee = text(target).replace(/\{\}/g, '').split('.').slice(-2).join('.');

                    values.forEach((arg, i) => {
                        const prefix = router(arg, vars);

                        if (prefix) { result.mounts.push({ target: dir + '#' + callee + ':' + i, prefix }); }
                    });
                }

                return;
            }
            for (let child = node.firstChild; child; child = child.nextSibling) { visit(child, vars); }
        }
        visit(block, scope);
    }

    return result.constants.size || result.routes.length || result.mounts.length ? result : undefined;
}

export function linkGinRoutes(files: Map<string, GinFile>): GinRoute[] {
    const constants = new Map<string, string>();
    const mounts = new Map<string, Prefix[]>();

    for (const [file, data] of files) {
        for (const [name, value] of data.constants) { constants.set(path.dirname(file) + '#' + name, value); }
        for (const { target, prefix } of data.mounts) {
            const entries = mounts.get(target) ?? [];

            entries.push(prefix);
            mounts.set(target, entries);
        }
    }

    function resolve(prefix: Prefix, dir: string, stack = new Set<string>()): string[] {
        const parts: string[] = [];

        for (const raw of prefix.parts) {
            const value = literal(raw) ?? constants.get(dir + '#' + raw);

            if (value === undefined) { return []; }
            parts.push(value);
        }
        const { parent } = prefix;
        const parents = parent && mounts.get(parent);

        if (!parents) { return [path.posix.join('/', ...parts)]; }
        if (stack.has(parent) || stack.size >= 32) { return []; }
        stack.add(parent);
        const paths = new Set<string>();

        for (const mount of parents) {
            for (const base of resolve(mount, dir, stack)) {
                paths.add(path.posix.join(base, ...parts));
            }
        }
        stack.delete(parent);

        return [...paths];
    }

    const results: GinRoute[] = [];

    for (const [file, data] of files) {
        for (const { prefix, ...route } of data.routes) {
            for (const url of resolve(prefix, path.dirname(file))) {
                results.push({ file, url, ...route });
            }
        }
    }

    return results;
}
