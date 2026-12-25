// test/app.test.js - 端到端集成测试
// 在系统临时目录中以独立 DATA_DIR/UPLOADS_DIR 启动真实 server.js 子进程,
// 通过 HTTP 验证注册、登录、发文(含 XSS 过滤)、评论、阅读量、匿名开关等关键路径。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
let serverProc;
let baseUrl;
let tmpRoot;
let adminCookie;
let articleId;

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

async function waitForHealthz(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`${baseUrl}/healthz`);
            if (res.ok) return;
        } catch (e) { /* server 还没起来, 继续等 */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('服务器在超时时间内未能启动 (healthz 无响应)');
}

async function login(username, password) {
    const res = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username, password }).toString(),
        redirect: 'manual'
    });
    const setCookie = res.headers.get('set-cookie') || '';
    const match = setCookie.match(/sessionId=[^;]+/);
    assert.ok(match, `登录 ${username} 应返回 sessionId Cookie (实际状态 ${res.status})`);
    return match[0];
}

function authedFetch(cookie, url, options = {}) {
    return fetch(`${baseUrl}${url}`, {
        ...options,
        headers: { ...(options.headers || {}), Cookie: cookie }
    });
}

before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'netnope-test-'));
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    serverProc = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(port),
            HOST: '127.0.0.1',
            DATA_DIR: path.join(tmpRoot, 'data'),
            UPLOADS_DIR: path.join(tmpRoot, 'uploads')
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    serverProc.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
    await waitForHealthz();

    adminCookie = await login('admin', 'admin');

    // 管理员发布一篇带 XSS 载荷的文章 (标题与正文都带攻击串, 正文混合法标签)
    const form = new FormData();
    form.append('title', '<b>测试标题</b>');
    form.append('content',
        '<p onclick="alert(9)">你好世界</p>' +
        '<script>alert(1)</script>' +
        '<a href="javascript:alert(2)">点我</a>' +
        '<b>粗体保留</b>' +
        '<img src="x.png" onerror="alert(3)">');
    form.append('category', '测试分类');
    form.append('status', 'published');
    const res = await authedFetch(adminCookie, '/api/articles', { method: 'POST', body: form });
    assert.equal(res.status, 201, `发文应成功, 实际 ${res.status}`);
    const created = await res.json();
    articleId = created.id;
    assert.ok(articleId, '发文响应应包含文章 id');
});

after(async () => {
    if (serverProc) {
        serverProc.kill('SIGTERM');
        await new Promise(r => serverProc.once('exit', r));
    }
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('健康检查与 favicon 可用', async () => {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');

    const favicon = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(favicon.status, 200);
    assert.match(favicon.headers.get('content-type') || '', /svg/);
});

test('安全响应头存在', async () => {
    const res = await fetch(`${baseUrl}/login`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /object-src 'none'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('未知页面返回带样式的 404 (API 请求仍返回 JSON)', async () => {
    const pageRes = await fetch(`${baseUrl}/no-such-page`, { headers: { Accept: 'text/html' } });
    assert.equal(pageRes.status, 404);
    assert.match(await pageRes.text(), /404/);

    const apiRes = await fetch(`${baseUrl}/api/no-such-thing`, { headers: { Accept: 'application/json' } });
    assert.ok(apiRes.status === 404 || apiRes.status === 401);
});

test('注册页是真实表单而非占位页', async () => {
    const res = await fetch(`${baseUrl}/register`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /id="registerForm"/);
    assert.equal(body.includes('暂时未开放'), false);
});

test('文章正文 XSS 在渲染时已被过滤, 标题被转义', async () => {
    const res = await authedFetch(adminCookie, `/article/view?id=${articleId}`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(body.includes('<script>alert'), false, 'script 载荷不应出现在页面中');
    assert.equal(body.includes('onclick='), false);
    assert.equal(body.includes('javascript:alert'), false);
    assert.equal(body.includes('onerror='), false);
    assert.match(body, /你好世界/);
    assert.match(body, /<b>粗体保留<\/b>/, '合法粗体应保留');
    assert.match(body, /&lt;b&gt;测试标题&lt;\/b&gt;/, '标题中的标签应被转义为文本');
});

test('注册校验: 保留用户名与弱密码被拒绝, 合法注册成功', async () => {
    const tryRegister = (username, password) => fetch(`${baseUrl}/api/users/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
    });

    assert.equal((await tryRegister('anyone', 'secret123')).status, 400, 'anyone 为保留名');
    assert.equal((await tryRegister('ADMIN', 'secret123')).status, 400, 'admin 为保留名 (大小写不敏感)');
    assert.equal((await tryRegister('weakpwuser', '123')).status, 400, '弱密码应被拒绝');
    assert.equal((await tryRegister('bad name!', 'secret123')).status, 400, '非法字符用户名应被拒绝');

    const ok = await tryRegister('  alice01  ', 'secret123');
    assert.equal(ok.status, 201, '合法注册应成功 (用户名首尾空格应被裁剪)');
});

test('会员阅读使阅读量 +1, 评论使评论数 +1, 且管理员可以评论', async () => {
    const memberCookie = await login('alice01', 'secret123');

    const viewRes = await authedFetch(memberCookie, `/article/view?id=${articleId}`);
    assert.equal(viewRes.status, 200);
    await viewRes.text();

    const commentRes = await authedFetch(adminCookie, `/api/articles/${articleId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '管理员评论回归测试' })
    });
    assert.equal(commentRes.status, 201, `管理员评论应成功 (旧 bug 为 403), 实际 ${commentRes.status}`);

    const listRes = await authedFetch(memberCookie, '/api/articles');
    const list = await listRes.json();
    const item = list.articles.find(a => a.id === articleId);
    assert.ok(item, '列表应包含该文章');
    assert.equal(item.viewCount, 1, `阅读量应为 1, 实际 ${item.viewCount}`);
    assert.ok(item.commentCount >= 1, '评论数应至少为 1');
    assert.equal(typeof item.excerpt, 'string');
    assert.equal(item.content.includes('<b>粗体'), false, '列表不应再下发原始 HTML 正文');
});

test('附件路径穿越被拦截', async () => {
    const res = await authedFetch(adminCookie, '/uploads/..%2fdata%2fusers.json');
    assert.equal(res.status, 403);
});

test('管理员创建 anyone 开启匿名访问, 删除后关停并恢复 401', async () => {
    const createRes = await authedFetch(adminCookie, '/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'anyone', role: 'anonymous' })
    });
    assert.equal(createRes.status, 201, `创建 anyone 应成功, 实际 ${createRes.status}`);
    const anyone = await createRes.json();
    assert.equal(anyone.role, 'anonymous');

    try {
        const anonList = await fetch(`${baseUrl}/api/articles`);
        assert.equal(anonList.status, 200, '开启匿名后未登录应可读文章列表');
        await anonList.json();
    } finally {
        const delRes = await authedFetch(adminCookie, `/api/admin/users/${anyone.id}`, { method: 'DELETE' });
        assert.equal(delRes.status, 200);
    }

    const afterOff = await fetch(`${baseUrl}/api/articles`);
    assert.equal(afterOff.status, 401, '关停匿名后未登录访问应为 401');
});
