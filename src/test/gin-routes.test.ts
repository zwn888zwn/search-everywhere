import * as assert from 'assert';
import * as vscode from 'vscode';
import { apiMatches, ApiProvider } from '../providers/api-provider';
import { GinFile, linkGinRoutes, parseGinFile } from '../providers/gin-routes';
import * as fs from 'fs/promises';

function routes(sources: Record<string, string>) {
    const files = new Map<string, GinFile>();

    for (const [file, text] of Object.entries(sources)) {
        const data = parseGinFile(file, text);

        if (data) { files.set(file, data); }
    }

    return linkGinRoutes(files);
}

const header = 'package router\nimport "github.com/gin-gonic/gin"\n';

suite('Gin route search', () => {
    test('follows nested groups, mounts in other files, Use and final handlers without mixing projects', () => {
        const entry = header + `func (v *Group) Init(r *gin.RouterGroup) {
            base := r.Group("/v1")
            v.Api.Init(base.Group(""))
            AIWrite{}.Init(base)
        }`;
        const api = header + `func (v *Api) Init(router *gin.RouterGroup) {
            auth := router.Use(middleware.Auth())
            auth.POST(
                "Feedback", check("not/a/route"), /* handler */ api.Feedback,
            )
        }`;
        const write = header + `func (AIWrite) Init(r *gin.RouterGroup) {
            r.Group("aiwrite", auth()).GET("records/:id", h.Detail)
        }`;
        const items = routes({ 'a/base.go': entry, 'a/api.go': api, 'a/write.go': write,
            'b/base.go': entry.replace('v1', 'v2'), 'b/api.go': api });

        assert.deepStrictEqual(items.map(r => r.url), ['/v1/Feedback', '/v1/aiwrite/records/:id', '/v2/Feedback']);
        assert.strictEqual(items[0].handler, 'api.Feedback');
        const { line, column, length } = items[0];

        assert.strictEqual(api.split('\n')[line].slice(column, column + length), 'Feedback');
    });

    test('recognizes aliased Gin, method constants, inline handlers, multiple mounts and path constants', () => {
        const source = `package router
        import g "github.com/gin-gonic/gin"
        func Setup() {
            r := g.Default()
            register(r.Group("/a"))
            register(r.Group("/b"))
            r.Handle(http.MethodPost, Submit, func(c *g.Context){})
            r.Any(\`/static/*path\`, serve)
        }
        func register(r g.IRouter) { r.GET("list", list) }`;
        const items = routes({ 'entry.go': source, 'path.go': 'package router\nconst Submit = "/submit"' });

        assert.deepStrictEqual(items.map(r => r.method + ' ' + r.url),
            ['POST /submit', 'ANY /static/*path', 'GET /a/list', 'GET /b/list']);
        assert.strictEqual(items[0].length, 0);
        assert.strictEqual(apiMatches(items, 'GET /static/img/cover.png')[0].route.handler, 'serve');
    });

    test('ignores unrelated methods, comments, strings and dynamic paths', () => {
        const items = routes({ 'entry.go': header + `func setup(r *gin.Engine) {
            // r.GET("/old", old)
            println(\`r.GET("/fake", fake)\`)
            db.Group("/bad").GET("/oops", bad)
            r.Group(prefix()).GET("unknown", bad)
            r.GET(path(), bad)
            { r := client; r.GET("/other", bad) }
            r.GET("/ok", ok)
        }` });

        assert.deepStrictEqual(items.map(r => r.url), ['/ok']);
    });

    test('accepts real URLs, filters verbs and ranks static paths before parameters and catch-alls', () => {
        const items = routes({ 'entry.go': header + `func setup(r *gin.Engine) {
            r.GET("/users/*all", files)
            r.GET("/users/:id", getUser)
            r.GET("/users/current", current)
            r.DELETE("/users/:id", deleteUser)
        }` });

        assert.strictEqual(apiMatches(items, 'get https://example.org/users/25?key=10#x')[0].route.handler, 'getUser');
        assert.strictEqual(apiMatches(items, '/users/current')[0].route.handler, 'current');
        assert.strictEqual(apiMatches(items, 'delete /users/7')[0].route.handler, 'deleteUser');
        assert.strictEqual(apiMatches(items, 'GET /users/7/a')[0].route.handler, 'files');
        assert.strictEqual(apiMatches(items, 'getuser')[0].route.handler, 'getUser');
        assert.strictEqual(apiMatches(items, 'GET /userstuff/7').length, 0);
        assert.strictEqual(apiMatches(items, '').length, 4);
    });

    test('relinks a changed prefix without rescanning, skips tests, jumps to the final definition and removes deleted routes', async () => {
        const folder = vscode.workspace.workspaceFolders![0];
        const dir = await fs.mkdtemp(folder.uri.fsPath + '/route-search-');
        const source = dir + '/register.go';
        const entry = dir + '/main.go';
        const uri = vscode.Uri.file(source);
        const file = header + 'func register(r *gin.RouterGroup) { r.GET("/items", auth(), list) }\nfunc list() {}';
        const base = header + 'func setup(r *gin.Engine) { register(r.Group("/v1")) }';
        let reads = 0;
        const provider = new ApiProvider(async () => {
            reads++;

            return [entry, source, dir + '/fake_test.go'];
        });
        const definition = vscode.languages.registerDefinitionProvider({ scheme: 'file', pattern: '**/register.go' }, {
            provideDefinition(doc, pos) {
                assert.strictEqual(doc.getText(doc.getWordRangeAtPosition(pos)), 'list');

                return new vscode.Location(uri, new vscode.Position(3, 5));
            }
        });

        try {
            await fs.writeFile(source, file);
            await fs.writeFile(entry, base);
            await fs.writeFile(dir + '/fake_test.go', file);
            const [items] = await Promise.all([provider.search('', 10), provider.search('items', 10)]);

            assert.deepStrictEqual(items.map(r => r.label), ['GET /v1/items']);
            await items[0].action();
            assert.strictEqual(vscode.window.activeTextEditor?.selection.start.line, 3);
            await fs.writeFile(entry, base.replace('/v1','/v2'));
            provider.update(vscode.Uri.file(entry));
            assert.strictEqual((await provider.search('items', 10))[0].label, 'GET /v2/items');
            await fs.unlink(source);
            provider.update(uri);
            assert.deepStrictEqual(await provider.search('', 10), []);
            assert.strictEqual(reads, 1);
        } finally {
            definition.dispose();
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});
