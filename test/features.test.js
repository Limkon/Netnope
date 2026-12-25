// test/features.test.js - 排序/侧栏/SEO/管理概览/相关文章
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os');
const path = require('node:path'); const net = require('node:net');
const ROOT = path.join(__dirname, '..');
let proc, base, tmp, admin, ids = [];
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function login(u, p) {
  const r = await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: u, password: p }), redirect: 'manual' });
  const m = (r.headers.get('set-cookie') || '').match(/sessionId=[^;]+/); assert.ok(m); return m[0];
}
const authed = (c, url, o = {}) => fetch(`${base}${url}`, { ...o, headers: { ...(o.headers || {}), Cookie: c } });
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netnope-feat-'));
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: path.join(tmp, 'data'), UPLOADS_DIR: path.join(tmp, 'up') }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (let i = 0; i < 75; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch (e) {} await new Promise(r => setTimeout(r, 200)); }
  admin = await login('admin', 'admin');
  for (const [title, cat] of [['热门资源甲', '免费域名'], ['最新资源乙', '免费域名, 实用工具'], ['草稿丙', '免费主机']]) {
    const r = await authed(admin, '/api/articles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, content: '<p>正文</p>', category: cat, status: title.includes('草稿') ? 'draft' : 'published' }) });
    assert.equal(r.status, 201); ids.push((await r.json()).id);
  }
  // 给甲刷阅读量 (非作者需另一账号; 直接用 member 注册后查看)
  await fetch(`${base}/api/users/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'member01', password: 'secret123' }) });
  const member = await login('member01', 'secret123');
  for (let i = 0; i < 3; i++) await authed(member, `/article/view?id=${ids[0]}`);
  global.__member = member;
});
after(async () => { if (proc) { proc.kill('SIGTERM'); await new Promise(r => proc.once('exit', r)); } if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

test('排序 popular 与分类计数、热门/最新侧栏数据', async () => {
  const d = await (await authed(admin, '/api/articles?sort=popular')).json();
  assert.equal(d.sort, 'popular');
  assert.equal(d.articles[0].id, ids[0], '阅读量最高排第一');
  assert.equal(d.categoryCounts['免费域名'], 2);
  assert.ok(d.popularArticles.length >= 2 && d.latestArticles.length >= 2);
});
test('SEO: robots/sitemap/feed 只含已发布', async () => {
  const robots = await (await fetch(`${base}/robots.txt`)).text();
  assert.match(robots, /Sitemap: .*\/sitemap\.xml/);
  const sm = await (await fetch(`${base}/sitemap.xml`)).text();
  assert.ok(sm.includes(ids[0]) && !sm.includes(ids[2]), 'sitemap 不含草稿');
  const feed = await (await fetch(`${base}/feed.xml`)).text();
  assert.ok(feed.includes('热门资源甲') && !feed.includes('草稿丙'));
});
test('管理概览权限: admin/member/未登录', async () => {
  const ov = await (await authed(admin, '/api/management/overview')).json();
  assert.equal(ov.counts.total, 3); assert.equal(ov.counts.draft, 1); assert.ok(ov.counts.users >= 2);
  const memberOv = await (await authed(global.__member, '/api/management/overview')).json();
  assert.equal(memberOv.counts.total, 0, '普通用户只看自己的');
  assert.equal(memberOv.counts.users, null);
  const anon = await fetch(`${base}/api/management/overview`);
  assert.ok([401, 403].includes(anon.status));
});
test('文章详情含相关文章与上一篇/下一篇', async () => {
  const html = await (await authed(admin, `/article/view?id=${ids[0]}`)).text();
  assert.match(html, /相关文章/);
  assert.ok(html.includes('最新资源乙'), '同分类相关文章出现');
  assert.match(html, /上一篇|下一篇/);
});
test('首页含分类 chips、排序与侧栏容器', async () => {
  const html = await (await authed(admin, '/')).text();
  for (const id of ['categoryChips', 'sortSelect', 'popularList', 'latestList']) assert.ok(html.includes(id), id);
});

test('分类重命名仅 admin 且影响文章', async () => {
  const denied = await authed(global.__member, '/api/admin/categories/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: '实用工具', to: '工具箱' }) });
  assert.equal(denied.status, 403);
  const ok = await authed(admin, '/api/admin/categories/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: '实用工具', to: '工具箱' }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).changed, 1);
  const d = await (await authed(admin, '/api/articles?category=' + encodeURIComponent('工具箱'))).json();
  assert.ok(d.articles.some(a => a.id === ids[1]));
});
test('评论与标题长度限制', async () => {
  const c = await authed(admin, `/api/articles/${ids[0]}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'x'.repeat(2001) }) });
  assert.equal(c.status, 400);
  const a = await authed(admin, '/api/articles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 't'.repeat(201), content: 'y', status: 'draft' }) });
  assert.equal(a.status, 400);
});
test('详情页 canonical 与 JSON-LD, 静态资源缓存头', async () => {
  const html = await (await authed(admin, `/article/view?id=${ids[0]}`)).text();
  assert.match(html, /rel="canonical"/);
  assert.match(html, /application\/ld\+json/);
  const css = await fetch(`${base}/css/style.css`);
  assert.match(css.headers.get('cache-control') || '', /max-age=3600/);
});
test('登录限流: 连续失败 10 次后 429', async () => {
  let status = 0;
  for (let i = 0; i < 11; i++) {
    const r = await fetch(`${base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: 'member01', password: 'wrong-pass' }), redirect: 'manual' });
    status = r.status;
  }
  assert.equal(status, 429);
});
