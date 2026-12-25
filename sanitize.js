// sanitize.js - 无依赖的富文本 HTML 白名单过滤器
//
// 背景: 文章正文来自富文本编辑器并以 {{{articleContent}}} 原样渲染,
// 历史上不做任何过滤, 任何能发文章的账号都能注入 <script>/onerror 等 XSS。
// 本模块在「保存时」与「渲染时」双重调用 (纵深防御), 策略为白名单:
//   - 只保留排版与链接/图片所需的标签和属性;
//   - 危险标签 (script/style/iframe/svg/form...) 连同其内容整体丢弃;
//   - 未知标签解包 (只丢标签本身, 保留文本内容);
//   - 所有 on* 事件属性、href/src 中的 javascript: 等危险协议一律剥除;
//   - style 属性只保留无 url()/expression() 的安全声明。
//
// 注意: 这不是在浏览器 DOM 环境运行的精确解析器, 而是针对
// contenteditable/execCommand 产出格式的保守过滤。文本节点中的
// '<' 若不构成合法标签会被转义为 &lt;, 避免残缺标签逃逸。

const ALLOWED_TAGS = new Set([
    'a', 'abbr', 'b', 'blockquote', 'br', 'cite', 'code', 'dd', 'div', 'dl', 'dt',
    'em', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol',
    'p', 'pre', 'q', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
    'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul'
]);

// 危险标签: 连同内部内容一并丢弃 (即使内部看起来像普通文本也不保留)
const DROP_WITH_CONTENT = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'applet', 'form', 'input',
    'button', 'textarea', 'select', 'option', 'link', 'meta', 'base', 'title',
    'head', 'frame', 'frameset', 'svg', 'math', 'video', 'audio', 'source',
    'track', 'map', 'area', 'canvas', 'noscript', 'template', 'portal',
    'frame', 'frameset', 'xmp', 'noembed', 'noframes', 'plaintext', 'listing'
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

const SAFE_STYLE_PROPS = new Set([
    'color', 'background-color', 'font-size', 'font-family', 'font-weight',
    'font-style', 'text-decoration', 'text-align', 'line-height', 'vertical-align'
]);

function escapeAttrValue(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeTextChar(ch) {
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    return ch;
}

// 判定 URL 是否安全。allowDataImage 时额外允许 data:image/(png|jpeg|gif|webp)。
function isSafeUrl(rawUrl, { allowDataImage = false } = {}) {
    if (typeof rawUrl !== 'string') return false;
    // 去掉首尾空白与控制字符, 并生成「压缩版」用于协议检测 (防 java\tscript: 这类混淆)
    const trimmed = rawUrl.replace(/^[\s\u0000-\u0020]+|[\s\u0000-\u0020]+$/g, '');
    if (!trimmed) return false;
    const compact = trimmed.replace(/[\u0000-\u0020]/g, '').toLowerCase();

    if (allowDataImage && /^data:image\/(png|jpeg|jpg|gif|webp)[;,]/.test(compact)) {
        return true;
    }
    // 相对路径 / 锚点 /站内绝对路径 / 协议相对 URL
    if (compact.startsWith('/') || compact.startsWith('./') || compact.startsWith('../') ||
        compact.startsWith('#') || compact.startsWith('?')) {
        return true;
    }
    const schemeMatch = compact.match(/^([a-z][a-z0-9+.-]*):/);
    if (!schemeMatch) {
        // 无协议且无 scheme: 视为相对路径 (如 foo.png, article.html?id=1)
        return !compact.startsWith('//') || true;
    }
    return ['http', 'https', 'mailto', 'tel'].includes(schemeMatch[1]);
}

function filterStyle(styleValue) {
    if (typeof styleValue !== 'string') return null;
    const kept = [];
    for (const declaration of styleValue.split(';')) {
        const colonIndex = declaration.indexOf(':');
        if (colonIndex === -1) continue;
        const prop = declaration.slice(0, colonIndex).trim().toLowerCase();
        const value = declaration.slice(colonIndex + 1).trim();
        if (!SAFE_STYLE_PROPS.has(prop) || !value) continue;
        // 值中禁止 url()/expression()/javascript:/尖括号/大括号, 防止 CSS 注入与旧式 IE 表达式
        if (/url\s*\(|expression|javascript:|<|>|{|}/i.test(value)) continue;
        kept.push(`${prop}: ${value.replace(/"/g, '').replace(/</g, '')}`);
    }
    return kept.length ? kept.join('; ') : null;
}

function filterAttributes(tagName, rawAttrs) {
    // rawAttrs: [{name (小写), value}]
    const get = (name) => {
        const found = rawAttrs.find(a => a.name === name);
        return found ? found.value : null;
    };
    const out = [];

    const push = (name, value) => {
        if (value !== null && value !== undefined && value !== '') {
            out.push(`${name}="${escapeAttrValue(value)}"`);
        }
    };

    // 通用: title
    if (get('title') !== null) push('title', get('title'));

    // 通用: style (白名单过滤后)
    const style = filterStyle(get('style'));
    if (style) push('style', style);

    if (tagName === 'a') {
        const href = get('href');
        if (href !== null && isSafeUrl(href)) push('href', href.trim());
        const target = get('target');
        if (target && ['_blank', '_self', '_parent', '_top'].includes(target)) {
            push('target', target);
            if (target === '_blank') push('rel', 'noopener noreferrer');
        } else {
            const rel = get('rel');
            if (rel) {
                const safeRel = rel.split(/\s+/).filter(t => ['noopener', 'noreferrer', 'nofollow', 'ugc'].includes(t.toLowerCase())).join(' ');
                if (safeRel) push('rel', safeRel);
            }
        }
    } else if (tagName === 'img') {
        const src = get('src');
        if (src !== null && isSafeUrl(src, { allowDataImage: true })) push('src', src.trim());
        if (get('alt') !== null) push('alt', get('alt'));
        for (const dim of ['width', 'height']) {
            const v = get(dim);
            if (v && /^\d+%?$/.test(v.trim())) push(dim, v.trim());
        }
    } else if (tagName === 'font') {
        const color = get('color');
        if (color && /^(#[0-9a-f]{3}([0-9a-f]{3})?|[a-z]+)$/i.test(color.trim())) push('color', color.trim());
        const face = get('face');
        if (face && /^[a-zA-Z0-9 ,\-']+$/.test(face.trim())) push('face', face.trim());
        const size = get('size');
        if (size && /^[1-7]$/.test(size.trim())) push('size', size.trim());
    } else if (tagName === 'td' || tagName === 'th') {
        for (const name of ['colspan', 'rowspan']) {
            const v = get(name);
            if (v && /^\d+$/.test(v.trim())) push(name, v.trim());
        }
    } else if (tagName === 'blockquote' || tagName === 'q') {
        const cite = get('cite');
        if (cite !== null && isSafeUrl(cite)) push('cite', cite.trim());
    } else if (tagName === 'ol') {
        const start = get('start');
        if (start && /^-?\d+$/.test(start.trim())) push('start', start.trim());
    }

    return out.length ? ' ' + out.join(' ') : '';
}

// 解析 '<tag attr="v" ...>' 内部 (尖括号之间的部分), 返回 {tagName, isClosing, isSelfClosing, attrs}
function parseTag(inner) {
    let rest = inner.trim();
    let isClosing = false;
    if (rest.startsWith('/')) {
        isClosing = true;
        rest = rest.slice(1).trim();
    }
    const nameMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
    if (!nameMatch) return null;
    const tagName = nameMatch[0].toLowerCase();
    let attrString = rest.slice(nameMatch[0].length);
    const isSelfClosing = /\/\s*$/.test(attrString);
    attrString = attrString.replace(/\/\s*$/, '');

    const attrs = [];
    const attrRegex = /([a-zA-Z_:][a-zA-Z0-9_:.\-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = attrRegex.exec(attrString)) !== null) {
        attrs.push({
            name: m[1].toLowerCase(),
            value: m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''))
        });
    }
    return { tagName, isClosing, isSelfClosing, attrs };
}

// 找到标签结尾 '>' 的位置 (引号内的 '>' 不算), 从 start (指向 '<') 开始扫描
function findTagEnd(html, start) {
    let quote = null;
    for (let i = start + 1; i < html.length; i++) {
        const ch = html[i];
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '>') {
            return i;
        }
    }
    return -1;
}

function sanitizeHtml(input) {
    if (input === null || input === undefined) return '';
    const html = String(input);
    let result = '';
    const openStack = [];
    let i = 0;

    const closeTo = (tagName) => {
        const idx = openStack.lastIndexOf(tagName);
        if (idx === -1) return;
        while (openStack.length > idx) {
            result += `</${openStack.pop()}>`;
        }
    };

    while (i < html.length) {
        const lt = html.indexOf('<', i);
        if (lt === -1) {
            result += html.slice(i);
            break;
        }
        if (lt > i) result += html.slice(i, lt);

        // 注释 / CDATA / 声明 / 处理指令: 直接丢弃
        if (html.startsWith('<!--', lt)) {
            const end = html.indexOf('-->', lt + 4);
            i = end === -1 ? html.length : end + 3;
            continue;
        }
        if (html.startsWith('<![CDATA[', lt)) {
            const end = html.indexOf(']]>', lt + 9);
            const content = end === -1 ? html.slice(lt + 9) : html.slice(lt + 9, end);
            result += escapeTextChar('<') === '&lt;' ? content.replace(/</g, '&lt;').replace(/>/g, '&gt;') : content;
            i = end === -1 ? html.length : end + 3;
            continue;
        }
        if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
            const end = html.indexOf('>', lt + 2);
            i = end === -1 ? html.length : end + 1;
            continue;
        }

        const tagEnd = findTagEnd(html, lt);
        if (tagEnd === -1) {
            // 未闭合的 '<': 当作文本转义后输出剩余内容
            result += '&lt;' + html.slice(lt + 1).replace(/</g, '&lt;');
            break;
        }

        const parsed = parseTag(html.slice(lt + 1, tagEnd));
        if (!parsed) {
            // '<' 后不是合法标签名 (如 "a < b"): 把 '<' 转义
            result += '&lt;';
            i = lt + 1;
            continue;
        }

        const { tagName, isClosing, isSelfClosing, attrs } = parsed;

        if (DROP_WITH_CONTENT.has(tagName)) {
            i = tagEnd + 1;
            if (!isClosing && !isSelfClosing) {
                // 跳过该标签的全部内容, 直到匹配的闭合标签 (同名嵌套计数)
                const closeRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi');
                closeRe.lastIndex = i;
                let depth = 1;
                let match;
                let consumed = html.length;
                while ((match = closeRe.exec(html)) !== null) {
                    if (match[0].startsWith('</')) {
                        depth -= 1;
                        if (depth === 0) { consumed = closeRe.lastIndex; break; }
                    } else if (!/\/\s*>$/.test(match[0])) {
                        depth += 1;
                    }
                }
                i = consumed;
            }
            continue;
        }

        if (!ALLOWED_TAGS.has(tagName)) {
            // 未知标签: 解包 (只丢弃标签本身)
            i = tagEnd + 1;
            continue;
        }

        if (isClosing) {
            closeTo(tagName);
            i = tagEnd + 1;
            continue;
        }

        const attrString = filterAttributes(tagName, attrs);
        if (VOID_TAGS.has(tagName)) {
            result += `<${tagName}${attrString}>`;
        } else if (isSelfClosing) {
            result += `<${tagName}${attrString}></${tagName}>`;
        } else {
            result += `<${tagName}${attrString}>`;
            openStack.push(tagName);
        }
        i = tagEnd + 1;
    }

    // 关闭所有未闭合标签, 保证输出结构合法
    while (openStack.length) {
        result += `</${openStack.pop()}>`;
    }
    return result;
}

// 将 HTML 转为纯文本摘要 (用于列表预览与 meta description)。
// 实体做一次常见解码, 供前端以 textContent 方式安全呈现。
function htmlToPlainText(html, maxLength) {
    const text = String(html || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0?39;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
    if (maxLength && text.length > maxLength) {
        let cut = text.slice(0, maxLength);
        // 不拆代理对 (emoji 等), 并尽量在句读/空格处收尾, 避免句中生硬截断
        if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
        const boundary = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
        if (boundary >= Math.floor(maxLength * 0.6)) cut = cut.slice(0, boundary + 1);
        return cut.replace(/[\s,，、;；:：]+$/, '') + '…';
    }
    return text;
}

module.exports = { sanitizeHtml, htmlToPlainText, isSafeUrl };
