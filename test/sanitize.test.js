// test/sanitize.test.js - sanitize.js 单元测试 (node --test)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeHtml, htmlToPlainText } = require('../sanitize');

test('script 标签连同内容被丢弃', () => {
    const out = sanitizeHtml('<p>前</p><script>alert(1)</script><p>后</p>');
    assert.equal(out.includes('alert'), false);
    assert.equal(out.includes('<script'), false);
    assert.match(out, /前/);
    assert.match(out, /后/);
});

test('事件属性被剥除, 合法标签与文本保留', () => {
    const out = sanitizeHtml('<p onclick="evil()" onmouseover="x()">你好 <b>世界</b></p>');
    assert.equal(out.includes('onclick'), false);
    assert.equal(out.includes('onmouseover'), false);
    assert.match(out, /你好 <b>世界<\/b>/);
});

test('javascript: 链接被剥除 href, https 链接保留并补 rel', () => {
    const out = sanitizeHtml('<a href="javascript:alert(1)">坏链</a><a href="https://example.com/?a=1&b=2" target="_blank">好链</a>');
    assert.equal(out.includes('javascript:'), false);
    assert.match(out, /<a>坏链<\/a>/);
    assert.match(out, /href="https:\/\/example.com\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"/);
});

test('img 的 onerror 被剥除, data:image 图片保留, data:text/html 被拒', () => {
    const out = sanitizeHtml('<img src="x.png" onerror="alert(1)"><img src="data:image/png;base64,iVBORw0KGgo=">');
    assert.equal(out.includes('onerror'), false);
    assert.match(out, /<img src="x\.png">/);
    assert.match(out, /data:image\/png;base64/);

    const bad = sanitizeHtml('<img src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">');
    assert.equal(bad.includes('data:text/html'), false);
});

test('iframe/svg 连同内容丢弃', () => {
    const out = sanitizeHtml('<iframe src="https://evil.example"></iframe><svg><script>alert(1)</script></svg>正文');
    assert.equal(out.includes('iframe'), false);
    assert.equal(out.includes('alert'), false);
    assert.match(out, /正文/);
});

test('style 只保留安全声明, url() 被丢弃', () => {
    const out = sanitizeHtml('<span style="color: #00f2fe; background-image: url(javascript:evil); font-weight: bold">字</span>');
    assert.match(out, /color: #00f2fe/);
    assert.match(out, /font-weight: bold/);
    assert.equal(out.includes('url('), false);
    assert.equal(out.includes('javascript'), false);
});

test('未闭合标签自动补齐, 孤立 < 被转义', () => {
    const out = sanitizeHtml('<p>1 < 2 是对的 <b>粗体');
    assert.match(out, /&lt;/);
    assert.ok(out.endsWith('</b></p>'), out);
});

test('未知标签解包但保留文本', () => {
    const out = sanitizeHtml('<section><article>内容</article></section>');
    assert.equal(out, '内容');
});

test('htmlToPlainText 去标签并解码常见实体', () => {
    const text = htmlToPlainText('<p>a &amp; b</p><p>c&lt;d</p>', 100);
    assert.equal(text, 'a & b c<d');
});
