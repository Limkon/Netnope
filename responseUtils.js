// responseUtils.js - HTTP响应辅助函数
const fs =require('fs');
const path = require('path');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
    '.ico': 'image/svg+xml',
    '.zip': 'application/zip',
    '.pdf': 'application/pdf',
    '.md': 'text/markdown; charset=utf-8',
};

// 安全响应头 (纵深防御): 站内已有大量内联 style/script, 故 CSP 中保留
// 'unsafe-inline', 但 object/base/frame 等高风险向量全部封死, 外域脚本不加载。
const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
};

function setSecurityHeaders(res) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        if (!res.headersSent) res.setHeader(name, value);
    }
}

// 判断 targetPath 是否位于 dir 之内 (含 dir 本身)。
// 旧实现用裸 startsWith 前缀比较, /parent/public_evil 也能通过对 /parent/public 的检查, 这里以路径分隔符收紧。
function isInsideDir(dir, targetPath) {
    const resolvedDir = path.resolve(dir);
    const resolvedTarget = path.resolve(targetPath);
    return resolvedTarget === resolvedDir || resolvedTarget.startsWith(resolvedDir + path.sep);
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getContentType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return MIME_TYPES[ext] || 'application/octet-stream';
}

function sendJsonLike(res, statusCode, payload, logMessage) {
    if (logMessage) console.error(logMessage);
    if (res.writable && !res.headersSent) {
        setSecurityHeaders(res);
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
    } else if (logMessage) {
        console.error("[RESPONSE_UTILS] Headers already sent or stream not writable.");
    }
}

module.exports = {
    setSecurityHeaders,
    isInsideDir,
    escapeHtml,

    sendResponse: (res, content, contentType = 'text/plain; charset=utf-8', statusCode = 200) => {
        setSecurityHeaders(res);
        res.writeHead(statusCode, { 'Content-Type': contentType });
        res.end(content);
    },
    serveJson: (res, data, statusCode = 200) => {
        setSecurityHeaders(res);
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
    },
    redirect: (res, url, statusCode = 302) => {
        setSecurityHeaders(res);
        res.writeHead(statusCode, { 'Location': url });
        res.end();
    },
    sendNotFound: (res, message = '404 - 资源未找到') => {
        sendJsonLike(res, 404, { message });
    },
    sendError: (res, message = '500 - 服务器内部错误', statusCode = 500) => {
        sendJsonLike(res, statusCode, { message }, `[RESPONSE_UTILS] 服务器错误: ${message} (状态码: ${statusCode})`);
    },
    sendBadRequest: (res, message = '400 - 错误的请求') => {
        sendJsonLike(res, 400, { message });
    },
    sendUnauthorized: (res, message = '401 - 未授权') => {
        sendJsonLike(res, 401, { message });
    },
    sendForbidden: (res, message = '403 - 禁止访问') => {
        sendJsonLike(res, 403, { message });
    },
    sendTooManyRequests: (res, message = '413 - 请求体过大') => {
        sendJsonLike(res, 413, { message });
    },
    serveStaticFile: (res, filePath) => {
        const fullPath = path.resolve(filePath);
        const uploadsDir = require('./storage').UPLOADS_DIR;
        if (!isInsideDir(path.join(__dirname, 'public'), fullPath) && !isInsideDir(uploadsDir, fullPath)) {
            return module.exports.sendForbidden(res, "禁止访问此文件路径。");
        }

        fs.readFile(fullPath, (err, content) => {
            if (err) {
                if (err.code === 'ENOENT') {
                    return module.exports.sendNotFound(res, `文件 ${path.basename(fullPath)} 未找到`);
                } else {
                    return module.exports.sendError(res, `读取文件 ${path.basename(fullPath)} 时发生服务器错误`);
                }
            }
            setSecurityHeaders(res);
            const headers = { 'Content-Type': getContentType(fullPath) };
            if (/\.(css|js|svg|ico|png|jpg|jpeg|gif)$/i.test(fullPath) && !isInsideDir(uploadsDir, fullPath)) {
                headers['Cache-Control'] = 'public, max-age=3600';
            }
            // 上传附件一律以下载方式交付并沙箱化, 防历史 html/svg 附件同源执行
            if (isInsideDir(uploadsDir, fullPath)) {
                headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(fullPath))}`;
                headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
            }
            res.writeHead(200, headers);
            res.end(content);
        });
    },
    serveHtmlWithPlaceholders: (res, htmlFilePath, placeholders = {}, statusCode = 200) => {
        fs.readFile(htmlFilePath, 'utf8', (err, html) => {
            if (err) {
                return module.exports.sendError(res, `加载页面 ${path.basename(htmlFilePath)} 时发生错误`);
            }
            let renderedHtml = html;

            // 1) 条件块 {{#if key}}...{{/if}} (嵌套迭代处理)
            let iterations = 0;
            const MAX_ITERATIONS = 10;
            let changedInThisPass;
            do {
                const htmlBeforeThisPass = renderedHtml;
                changedInThisPass = false;
                iterations++;

                const conditionalRegex = new RegExp(
                    '\\{\\{#if\\s*([a-zA-Z0-9_]+)\\s*\\}\\}((?:(?!\\{\\{\\#if)[\\s\\S])*?)\\{\\{\\/if\\s*\\}\\}',
                    'g'
                );

                renderedHtml = renderedHtml.replace(conditionalRegex, (match, conditionKey, content) => {
                    const conditionValue = placeholders[conditionKey];
                    return (conditionValue !== undefined && !!conditionValue) ? content : '';
                });

                if (renderedHtml !== htmlBeforeThisPass) changedInThisPass = true;
            } while (changedInThisPass && iterations < MAX_ITERATIONS);

            if (iterations >= MAX_ITERATIONS && changedInThisPass) {
                console.warn(`[serveHtml] 条件处理可能达到最大迭代次数 (${MAX_ITERATIONS})。 文件: ${htmlFilePath}`);
            }

            // 2) 占位符替换:
            //    {{{key}}} 三大括号 = 原样输出 (只用于已通过 sanitize.js 过滤的文章正文);
            //    {{key}}   双大括号 = HTML 转义后输出 (标题/用户名/错误信息等所有纯文本值)。
            //    旧实现两者无区别, 且用带 /g 的正则 .test() 判断会受 lastIndex 状态污染而漏替换。
            for (const key of Object.keys(placeholders)) {
                const rawValue = placeholders[key];
                const value = (rawValue === null || rawValue === undefined) ? '' : String(rawValue);

                renderedHtml = renderedHtml.replaceAll(`{{{${key}}}}`, () => value);
                renderedHtml = renderedHtml.replaceAll(`{{${key}}}`, () => escapeHtml(value));
            }

            setSecurityHeaders(res);
            res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
            res.end(renderedHtml);
        });
    }
};
