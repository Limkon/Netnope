// server.js - 主服务器逻辑
const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleRequest } = require('./router');
const storage = require('./storage'); // 引入 storage 模块

const PORT = process.env.PORT || 8100;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = storage.DATA_DIR;
const UPLOADS_DIR = storage.UPLOADS_DIR;
// 请求体上限: 富文本内嵌图片 (base64) 与附件上传都需要较大余量, 默认 20MB
const MAX_BODY_BYTES = parseInt(process.env.MAX_BODY_BYTES, 10) || 20 * 1024 * 1024;

function initializeDirectories() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        console.log(`目录 ${DATA_DIR} 已创建。`);
    }
    if (!fs.existsSync(UPLOADS_DIR)) {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
        console.log(`目录 ${UPLOADS_DIR} 已创建。`);
    }
    // 确保 users.json 存在
    if (!fs.existsSync(path.join(DATA_DIR, 'users.json'))) {
        fs.writeFileSync(path.join(DATA_DIR, 'users.json'), '[]', 'utf8');
        console.log(`文件 ${path.join(DATA_DIR, 'users.json')} 已创建。`);
    }
    // 确保 articles.json (原 notes.json) 存在
    if (!fs.existsSync(path.join(DATA_DIR, 'articles.json'))) {
        fs.writeFileSync(path.join(DATA_DIR, 'articles.json'), '[]', 'utf8');
        console.log(`文件 ${path.join(DATA_DIR, 'articles.json')} 已创建。`);
    }
    // 确保 comments.json 存在
    if (!fs.existsSync(path.join(DATA_DIR, 'comments.json'))) {
        fs.writeFileSync(path.join(DATA_DIR, 'comments.json'), '[]', 'utf8');
        console.log(`文件 ${path.join(DATA_DIR, 'comments.json')} 已创建。`);
    }
    // (新增) 确保 settings.json 存在
    if (!fs.existsSync(path.join(DATA_DIR, 'settings.json'))) {
        storage.getSettings(); // 这将调用 readJsonFile 并创建默认文件
        console.log(`文件 ${path.join(DATA_DIR, 'settings.json')} 已创建。`);
    }
    // (注意) traffic.log.jsonl 将由 initializeTrafficStats 自动创建
}

function initializeAdminUser() {
    const adminUsername = 'admin';
    if (!storage.findUserByUsername(adminUsername)) {
        storage.saveUser({
            username: adminUsername,
            password: 'admin', // 初始明文密码，storage.saveUser 会哈希
            role: 'admin'
        });
        console.log(`默认管理员账户 '${adminUsername}' (密码: 'admin') 已创建。`);
    }
}

const server = http.createServer((req, res) => {
    const chunks = [];
    let received = 0;
    let tooLarge = false;
    req.on('data', chunk => {
        received += chunk.length;
        if (received > MAX_BODY_BYTES) {
            // 超限: 标记后丢弃后续数据并在 end 时统一返回 413, 避免无限吃内存 (旧实现无上限)
            tooLarge = true;
            chunks.length = 0;
            return;
        }
        if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
        if (tooLarge) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ message: `请求体过大 (上限 ${Math.floor(MAX_BODY_BYTES / 1024 / 1024)}MB)。` }));
            return;
        }
        const rawBuffer = Buffer.concat(chunks);
        // handleRequest 是 async: 必须捕获异常, 否则未处理拒绝会导致该请求永远挂起
        Promise.resolve(handleRequest(req, res, rawBuffer)).catch((err) => {
            console.error('请求处理异常:', err);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '服务器内部错误' }));
            }
        });
    });
    req.on('error', (err) => {
        console.error('请求错误:', err);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('服务器内部错误');
        }
    });
});

server.listen(PORT, HOST, () => {
    initializeDirectories();
    initializeAdminUser();
    // (新增) 初始化流量统计计数器
    storage.initializeTrafficStats();

    console.log(`服务器正在监听 http://${HOST}:${PORT}/`);
    console.log("提示：密码已加密存储。");
});

// 优雅退出: 部署平台发送 SIGTERM 时先关闭 HTTP 服务再退出, 避免半途写坏数据文件
function gracefulShutdown(signal) {
    console.log(`收到 ${signal}, 正在关闭服务器...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('uncaughtException', (err) => {
    console.error('未捕获的异常:', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('未处理的 Promise Rejection:', promise, '原因:', reason);
});
