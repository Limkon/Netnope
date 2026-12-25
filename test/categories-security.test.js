// test/categories-security.test.js - 分类拆分与安全回归
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { _splitCategories, _normalizeCategory } = require('../articleController');
const { htmlToPlainText } = require('../sanitize');

const ROOT = path.join(__dirname, '..');
let serverProc, baseUrl, tmpRoot, adminCookie, articleId;

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    });
}
async function login(username, password) {
    const res = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username, password }).toString(),
        redirect: 'manual'
    });
    const match = (res.headers.get('set-cookie') || '').match(/sessionId=[^;]+/);
    assert.ok(match, `登录 ${username} 应成功`);
    return match[0];
}
const authed = (cookie, url, options = {}) =>
    fetch(`${baseUrl}${url}`, { ...options, headers: { ...(options.headers || {}), Cookie: cookie } });

before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'netnope-cat-'));
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
               DATA_DIR: path.join(tmpRoot, 'data'), UPLOADS_DIR: path.join(tmpRoot, 'uploads') },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    for (let i = 0; i < 75; i++) {
        try { if ((await fetch(`${baseUrl}/healthz`)).ok) break; } catch (e) {}
        await new Promise(r => setTimeout(r, 200));
    }
    adminCookie = await login('admin', 'admin');
    const form = new FormData();
    form.append('title', '多分类文章');
    form.append('content', '<p>' + '这是一个很长的句子，用于验证摘要截断。'.repeat(20) + '</p>');
    form.append('category', '福利精选, 免费域名，免费主机、免费代理, 福利精选');
    form.append('status', 'published');
    const res = await authed(adminCookie, '/api/articles', { method: 'POST', body: form });
    assert.equal(res.status, 201);
    articleId = (await res.json()).id;
});
after(async () => {
    if (serverProc) { serverProc.kill('SIGTERM'); await new Promise(r => serverProc.once('exit', r)); }
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('分类拆分: 中英文分隔符、去重、空值兜底', () => {
    assert.deepEqual(_splitCategories('福利精选, 免费域名，免费主机、免费代理; 福利精选'),
        ['福利精选', '免费域名', '免费主机', '免费代理']);
    assert.deepEqual(_splitCategories(''), ['未分类']);
    assert.equal(_normalizeCategory(' 实用工具 ,实用工具 '), '实用工具');
});

test('摘要截断: 省略号收尾且不拆代理对', () => {
    const out = htmlToPlainText('<p>' + '😀'.repeat(50) + '后续文本</p>', 21);
    assert.ok(out.endsWith('…'));
    assert.equal(/[\uD800-\uDBFF]$/.test(out.slice(0, -1)), false);
});

test('分类列表拆分且可按单个分类过滤', async () => {
    const list = await (await authed(adminCookie, '/api/articles')).json();
    for (const c of ['福利精选', '免费域名', '免费主机', '免费代理']) {
        assert.ok(list.categories.includes(c), `分类列表应含 ${c}`);
    }
    assert.equal(list.categories.some(c => c.includes(',')), false, '不应再有组合分类');
    const filtered = await (await authed(adminCookie,
        '/api/articles?category=' + encodeURIComponent('免费主机'))).json();
    assert.ok(filtered.articles.some(a => a.id === articleId), '按免费主机过滤应命中多分类文章');
    const item = list.articles.find(a => a.id === articleId);
    assert.ok(item.excerpt.endsWith('…'), '长摘要应以省略号收尾');
});

test('跨源 Origin 的变更请求被拒绝, 同源放行', async () => {
    const evil = await authed(adminCookie, '/api/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ title: 'x', content: 'y', status: 'draft' })
    });
    assert.equal(evil.status, 403);
    const same = await authed(adminCookie, '/api/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ title: '同源草稿', content: 'y', status: 'draft' })
    });
    assert.equal(same.status, 201);
});

test('危险附件扩展名被拒绝', async () => {
    const form = new FormData();
    form.append('title', '附件测试');
    form.append('content', '<p>x</p>');
    form.append('status', 'draft');
    form.append('attachment', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'evil.html');
    const res = await authed(adminCookie, '/api/articles', { method: 'POST', body: form });
    assert.equal(res.status, 400);
});

test('consultant 不能删除他人文章, 未登录不能发文', async () => {
    const create = await authed(adminCookie, '/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'consultant01', password: 'secret123', role: 'consultant' })
    });
    assert.equal(create.status, 201);
    const cookie = await login('consultant01', 'secret123');
    const del = await authed(cookie, `/api/articles/${articleId}`, { method: 'DELETE' });
    assert.equal(del.status, 403, 'consultant 删除他人文章应被拒绝');
    const anon = await fetch(`${baseUrl}/api/articles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'x', content: 'y' })
    });
    assert.equal(anon.status, 401);
});
