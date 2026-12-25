// articleController.js - 文章相关操作控制器 (置顶流与全站导航强化版)
const storage = require('./storage');
const {
    serveHtmlWithPlaceholders,
    serveJson,
    redirect, 
    sendError,
    sendNotFound,
    sendForbidden,
    sendBadRequest
} = require('./responseUtils');
const path = require('path');
const fs = require('fs');
const { sanitizeHtml, htmlToPlainText } = require('./sanitize');

const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = storage.UPLOADS_DIR;

// 辅助函数：提取导航公共数据
function getNavData(session) {
    let sessionUsername = '访客';
    if (session) {
        if (session.username === 'anyone' || (session.role === 'anonymous' && session.username === '匿名用戶')) {
            sessionUsername = '匿名用戶';
        } else if (session.username) {
            sessionUsername = session.username;
        }
    }
    
    return {
        username: sessionUsername,
        userRole: session ? session.role : 'anonymous',
        userId: session ? session.userId : ''
    };
}

// 辅助函数：显示名称格式化
function getDisplayName(user) {
    if (!user) return '未知用户';
    return (user.username === 'anyone') ? '匿名用戶' : user.username;
}

// 辅助函数：安全唯一文件名生成
function sanitizeAndMakeUniqueFilename(originalFilename, userId) {
    let safeName = originalFilename.replace(/[\\/:*?"<>|]/g, '_');
    safeName = safeName.replace(/\s+/g, '_');
    safeName = safeName.replace(/^_+|_+$/g, '').replace(/^\.+|\.+$/g, '');
    if (!safeName) safeName = "renamed_file";
    const timestamp = Date.now();
    const randomSuffix = Math.random().toString(36).substring(2, 7);
    return `${timestamp}_${randomSuffix}_${safeName}`;
}

// 分类以逗号分隔字符串存储 (兼容历史数据): 拆分中英文逗号/顿号/分号, 去重保序
function splitCategories(category) {
    const seen = new Set(); const out = [];
    for (const part of String(category || '').split(/[,，、;；]/)) {
        const name = part.trim();
        if (name && !seen.has(name)) { seen.add(name); out.push(name); }
    }
    return out.length ? out : ['未分类'];
}
function normalizeCategory(category) { return splitCategories(category).join(', '); }
const DANGEROUS_ATTACHMENT_EXTS = new Set(['.html','.htm','.xhtml','.svg','.js','.mjs','.php','.asp','.aspx','.jsp','.sh','.bat','.cmd','.exe','.dll','.com','.scr','.ps1']);
function isDangerousAttachment(filename) {
    return DANGEROUS_ATTACHMENT_EXTS.has(path.extname(String(filename||'')).toLowerCase());
}

// 辅助函数：布尔类型安全解析
function parseBoolean(val) {
    return val === true || val === 'true' || val === 1 || val === '1';
}
function escapeXml(v){return String(v??'').replace(/[<>&'"]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;',"'":'&apos;','"':'&quot;'}[c]));}
function siteOrigin(req){const proto=(req.headers['x-forwarded-proto']||'http').split(',')[0].trim();return `${proto}://${req.headers.host||'localhost'}`;}
function brief(a){return {id:a.id,title:a.title,category:normalizeCategory(a.category),viewCount:parseInt(a.viewCount,10)||0,updatedAt:a.updatedAt};}


module.exports = {
    _splitCategories: splitCategories,
    _normalizeCategory: normalizeCategory,
    // 首页文章列表模板渲染
    getArticlesPage: (context) => {
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'index.html'), {
            ...getNavData(context.session)
        });
    },

    // 获取文章表单页面（新建或编辑）
    getArticleFormPage: (context, articleIdToEdit) => {
        // 权限检查：consultant 或 admin
        if (!context.session || (context.session.role !== 'consultant' && context.session.role !== 'admin')) {
            return sendForbidden(context.res, "您没有权限创建或编辑文章。请联系管理员升级为咨询师。");
        }
        
        // 咨询师只能编辑自己的文章
        if (articleIdToEdit && context.session.role === 'consultant') {
             const existingArticle = storage.findArticleById(articleIdToEdit);
             if (!existingArticle) return sendNotFound(context.res, "找不到指定的文章。");
             if (existingArticle.userId !== context.session.userId) {
                 return sendForbidden(context.res, "您只能编辑自己的文章。");
             }
        }

        const placeholders = {
            ...getNavData(context.session),
            articleId: articleIdToEdit || '',
            pageTitle: articleIdToEdit ? '编辑文章' : '发表新文章',
            isAdmin: context.session.role === 'admin'
        };
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'article.html'), placeholders);
    },

    // 获取文章详情页面
    getArticleViewPage: (context) => {
        const articleId = context.query.id;
        if (!articleId) {
            return sendBadRequest(context.res, "缺少文章ID。");
        }
        const article = storage.findArticleById(articleId);
        if (!article) {
            return sendNotFound(context.res, "找不到指定的文章。");
        }
        
        const sessionRole = context.session ? context.session.role : 'anonymous';
        const sessionUserId = context.session ? context.session.userId : null;

        // 草稿只允许作者本人或管理员查看
        if (article.status !== 'published') {
            if (sessionRole !== 'admin' && article.userId !== sessionUserId) {
                 return sendForbidden(context.res, "此文章尚未发布，您无权查看。");
            }
        }

        // 阅读量: 已发布文章被非作者访客查看时 +1 (作者回访不计数, 避免自刷; 草稿预览不计数)
        if (article.status === 'published' && article.userId !== sessionUserId) {
            storage.incrementArticleViews(article.id);
            const refreshed = storage.findArticleById(article.id);
            if (refreshed) article.viewCount = refreshed.viewCount;
        }

        const published = storage.getArticles().filter(a=>a.status==='published').sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt));
        const idx = published.findIndex(a=>a.id===article.id);
        const cats = splitCategories(article.category);
        const related = published.filter(a=>a.id!==article.id && splitCategories(a.category).some(c=>cats.includes(c))).slice(0,5);
        const linkList = list => list.length ? '<ul class="related-list">'+list.map(a=>`<li><a href="/article/view?id=${encodeURIComponent(a.id)}">${escapeXml(a.title)}</a> <span>👁️ ${parseInt(a.viewCount,10)||0}</span></li>`).join('')+'</ul>' : '<p class="text-muted">暂无相关文章。</p>';
        const prevArticle = idx>=0 ? published[idx+1] : null;
        const nextArticle = idx>0 ? published[idx-1] : null;
        const owner = storage.findUserById(article.userId);
        const templateData = {
            ...getNavData(context.session),
            articleTitle: article.title,
            // 渲染时再过滤一遍 (纵深防御): 历史上未经过滤存入的正文若含脚本, 也不会执行
            articleContent: sanitizeHtml(article.content),
            articleExcerpt: htmlToPlainText(article.content, 160),
            articleViewCount: parseInt(article.viewCount, 10) || 0,
            articleId: article.id,
            articleCategory: article.category || '未分类',
            articleOwnerUsername: getDisplayName(owner),
            articleCreatedAt: new Date(article.createdAt).toLocaleString('zh-CN'),
            articleUpdatedAt: new Date(article.updatedAt).toLocaleString('zh-CN'),
            // encodeURI 让中文/空格文件名在 href 中可安全传递; 服务端以 decodeURIComponent 还原
            articleAttachmentPath: article.attachment ? encodeURI(article.attachment.path) : null,
            articleAttachmentOriginalName: article.attachment ? article.attachment.originalName : null,
            articleAttachmentSizeKB: article.attachment ? (article.attachment.size / 1024).toFixed(1) : null,
            // 置顶状态注入
            isPinned: !!article.isPinned,
            // 权限判断 (管理员同样可以评论: 旧实现把 admin 排除在外, 管理员看不到评论框)
            canEdit: context.session && context.session.role !== 'anonymous' &&
                     (context.session.role === 'admin' || (context.session.role === 'consultant' && article.userId === sessionUserId)),
            canComment: context.session && (context.session.role === 'member' || context.session.role === 'consultant' || context.session.role === 'admin' || context.session.role === 'anonymous'),
            isAnonymous: (!context.session),
            canonicalUrl: `${siteOrigin(context.req)}/article/view?id=${encodeURIComponent(article.id)}`,
            jsonLd: JSON.stringify({'@context':'https://schema.org','@type':'Article',headline:article.title,description:htmlToPlainText(article.content,160),author:{'@type':'Person',name:getDisplayName(owner)},datePublished:new Date(article.createdAt).toISOString(),dateModified:new Date(article.updatedAt).toISOString()}).replace(/</g,'\\u003c'),
            relatedArticlesHtml: linkList(related),
            prevArticleHtml: prevArticle ? `<a href="/article/view?id=${encodeURIComponent(prevArticle.id)}">← 上一篇：${escapeXml(prevArticle.title)}</a>` : '<span class="text-muted">← 已是最后一篇</span>',
            nextArticleHtml: nextArticle ? `<a href="/article/view?id=${encodeURIComponent(nextArticle.id)}">下一篇：${escapeXml(nextArticle.title)} →</a>` : '<span class="text-muted">已是最新一篇 →</span>'
        };
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'view-article.html'), templateData);
    },

    // API: 获取所有文章 (包含搜索、分类与置顶优先分页)
    getAllArticles: (context) => {
        const sessionRole = context.session ? context.session.role : 'anonymous';
        const sessionUserId = context.session ? context.session.userId : null;
        
        const searchTerm = context.query.search ? context.query.search.toLowerCase().trim() : null;
        const categoryFilter = context.query.category ? context.query.category.trim() : null;
        const requestedPage = parseInt(context.query.page, 10) || 1;
        const sort = ['latest','popular','comments'].includes(context.query.sort) ? context.query.sort : 'latest';
        
        const settings = storage.getSettings();
        const articlesPerPage = settings.articlesPerPage || 10;

        let articles = storage.getArticles();

        // 1. 角色可见性过滤
        if (sessionRole === 'consultant') {
            const myArticles = articles.filter(article => article.userId === sessionUserId);
            const otherPublishedArticles = articles.filter(article => article.userId !== sessionUserId && article.status === 'published');
            articles = [...myArticles, ...otherPublishedArticles];
        } else if (sessionRole === 'admin') {
            articles = articles;
        } else {
            articles = articles.filter(article => article.status === 'published');
        }

        // 提取全量可用分类及计数 (分类导航)
        const categoryCounts = {};
        for (const a of articles) for (const c of splitCategories(a.category)) categoryCounts[c]=(categoryCounts[c]||0)+1;
        const allCategories = Object.keys(categoryCounts).sort((a,b)=>a.localeCompare(b,'zh-CN'));
        const commentCountsAll = storage.getCommentCounts();
        const popularArticles = [...articles].filter(a=>a.status==='published').sort((a,b)=>(parseInt(b.viewCount,10)||0)-(parseInt(a.viewCount,10)||0)).slice(0,5).map(brief);
        const latestArticles = [...articles].filter(a=>a.status==='published').sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt)).slice(0,5).map(brief);

        // 2. 分类筛选
        if (categoryFilter && categoryFilter !== 'all') {
            articles = articles.filter(article => splitCategories(article.category).includes(categoryFilter));
        }

        // 3. 关键字搜索 (标题、纯文本内容、分类)
        if (searchTerm) {
            articles = articles.filter(article => {
                const titleMatch = (article.title || '').toLowerCase().includes(searchTerm);
                const contentText = (article.content || '').replace(/<[^>]+>/g, '').toLowerCase();
                const contentMatch = contentText.includes(searchTerm);
                const categoryMatch = (article.category || '').toLowerCase().includes(searchTerm);
                return titleMatch || contentMatch || categoryMatch;
            });
        }
        
        // 4. 排序: 置顶优先, 其次按 sort (latest/popular/comments)
        const cc = storage.getCommentCounts();
        const sortedArticles = [...articles].sort((a, b) => {
            if (!!a.isPinned !== !!b.isPinned) return a.isPinned ? -1 : 1;
            if (sort==='popular') return (parseInt(b.viewCount,10)||0)-(parseInt(a.viewCount,10)||0) || new Date(b.updatedAt)-new Date(a.updatedAt);
            if (sort==='comments') return (cc[b.id]||0)-(cc[a.id]||0) || new Date(b.updatedAt)-new Date(a.updatedAt);
            return new Date(b.updatedAt) - new Date(a.updatedAt);
        });

        // 5. 分页截取计算
        const totalArticles = sortedArticles.length;
        const totalPages = Math.max(1, Math.ceil(totalArticles / articlesPerPage));
        const validPage = Math.min(Math.max(1, requestedPage), totalPages);
        const startIndex = (validPage - 1) * articlesPerPage;
        const endIndex = startIndex + articlesPerPage;

        const commentCounts = storage.getCommentCounts();
        const paginatedArticles = sortedArticles
            .slice(startIndex, endIndex)
            .map(article => {
                const published = storage.getArticles().filter(a=>a.status==='published').sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt));
        const idx = published.findIndex(a=>a.id===article.id);
        const cats = splitCategories(article.category);
        const related = published.filter(a=>a.id!==article.id && splitCategories(a.category).some(c=>cats.includes(c))).slice(0,5);
        const linkList = list => list.length ? '<ul class="related-list">'+list.map(a=>`<li><a href="/article/view?id=${encodeURIComponent(a.id)}">${escapeXml(a.title)}</a> <span>👁️ ${parseInt(a.viewCount,10)||0}</span></li>`).join('')+'</ul>' : '<p class="text-muted">暂无相关文章。</p>';
        const prevArticle = idx>=0 ? published[idx+1] : null;
        const nextArticle = idx>0 ? published[idx-1] : null;
        const owner = storage.findUserById(article.userId);
                const excerpt = htmlToPlainText(article.content, 300);
                return {
                    ...article,
                    // 列表只下发纯文本摘要, 不下发原始 HTML 正文:
                    // 减小 payload, 且前端无需把正文塞进 innerHTML 解析 (杜绝列表页预览的 XSS 面)
                    content: excerpt,
                    excerpt: excerpt,
                    isPinned: !!article.isPinned,
                    viewCount: parseInt(article.viewCount, 10) || 0,
                    commentCount: commentCounts[article.id] || 0,
                    ownerUsername: getDisplayName(owner)
                };
            });

        serveJson(context.res, {
            articles: paginatedArticles,
            totalPages: totalPages,
            currentPage: validPage,
            totalArticles: totalArticles,
            categories: allCategories,
            categoryCounts, popularArticles, latestArticles, sort
        });
    },

    // API: 获取单篇文章数据
    getArticleById: (context) => {
        const articleId = context.pathname.split('/').pop();
        const article = storage.findArticleById(articleId);
        if (!article) return sendNotFound(context.res, "找不到指定的文章。");
        
        const sessionRole = context.session ? context.session.role : 'anonymous';
        const sessionUserId = context.session ? context.session.userId : null;

        if (sessionRole !== 'admin' && !(sessionRole === 'consultant' && article.userId === sessionUserId)) {
            return sendForbidden(context.res, "您无权访问此文章数据。");
        }
        serveJson(context.res, { ...article, content: sanitizeHtml(article.content), isPinned: !!article.isPinned });
    },

    // API: 创建文章
    createArticle: (context) => {
        if (!context.session || (context.session.role !== 'consultant' && context.session.role !== 'admin')) {
            return sendForbidden(context.res, "您没有权限发表文章。");
        }
        
        const { title, content, category, status = 'draft', isPinned } = context.body;
        const attachmentFile = context.files && context.files.attachment;
        
        if (!title || title.trim() === '' || content === undefined || content === null) {
             return sendBadRequest(context.res, "文章标题和正文内容不能为空。");
        }
        if (title.trim().length > 200 || String(content).length > 500000 || String(category||'').length > 200) {
             return sendBadRequest(context.res, "标题/正文/分类长度超限。");
        }
        if (status !== 'published' && status !== 'draft') {
            return sendBadRequest(context.res, "无效的状态值。");
        }

        // 仅管理员有权设定 isPinned
        const isPinnedBool = (context.session.role === 'admin') ? parseBoolean(isPinned) : false;

        const newArticleData = { 
            userId: context.session.userId, 
            title: title.trim(), 
            content: sanitizeHtml(content), 
            category: normalizeCategory(category),
            status: status,
            attachment: null,
            isPinned: isPinnedBool
        };

        if (attachmentFile && attachmentFile.content && attachmentFile.filename) {
            if (isDangerousAttachment(attachmentFile.filename)) return sendBadRequest(context.res, "不允许上传此类附件 (可执行/网页文件)。");
            const userUploadDir = path.join(UPLOADS_DIR, context.session.userId);
            if (!fs.existsSync(userUploadDir)) {
                try { fs.mkdirSync(userUploadDir, { recursive: true }); }
                catch (e) { return sendError(context.res, "处理附件时发生错误 (目录创建失败)。");}
            }
            const uniqueFilenameForStorage = sanitizeAndMakeUniqueFilename(attachmentFile.filename, context.session.userId);
            const attachmentRelativePath = `${context.session.userId}/${uniqueFilenameForStorage}`;
            const attachmentFullPath = path.join(UPLOADS_DIR, attachmentRelativePath);
            try {
                fs.writeFileSync(attachmentFullPath, attachmentFile.content);
                newArticleData.attachment = {
                    originalName: attachmentFile.filename,
                    path: attachmentRelativePath,
                    mimeType: attachmentFile.contentType || 'application/octet-stream',
                    size: attachmentFile.content.length
                };
            } catch (e) { 
                return sendError(context.res, "保存附件时发生错误。"); 
            }
        }
        
        const savedArticle = storage.saveArticle(newArticleData);
        if (savedArticle) serveJson(context.res, savedArticle, 201);
        else sendError(context.res, "保存文章失败。");
    },

    // API: 更新文章
    updateArticle: (context) => {
        const articleId = context.pathname.split('/').pop();
        const { title, content, category, status, removeAttachment, isPinned } = context.body;
        const attachmentFile = context.files && context.files.attachment;
        
        const existingArticle = storage.findArticleById(articleId);
        if (!existingArticle) return sendNotFound(context.res, "找不到要更新的文章。");

        if (!context.session || (context.session.role !== 'admin' && !(context.session.role === 'consultant' && existingArticle.userId === context.session.userId))) {
            return sendForbidden(context.res, "您无权修改此文章。");
        }
        
        if (!title || title.trim() === '' || content === undefined || content === null) {
            return sendBadRequest(context.res, "标题和正文内容不能为空。");
        }
        if (title.trim().length > 200 || String(content).length > 500000 || String(category||'').length > 200) {
            return sendBadRequest(context.res, "标题/正文/分类长度超限。");
        }
        if (status && status !== 'published' && status !== 'draft') {
            return sendBadRequest(context.res, "无效的状态值。");
        }

        const isPinnedBool = (context.session.role === 'admin' && isPinned !== undefined) 
                             ? parseBoolean(isPinned) 
                             : (existingArticle.isPinned || false);

        const updatedArticleData = { 
            id: articleId, 
            userId: existingArticle.userId, 
            title: title.trim(), 
            content: sanitizeHtml(content), 
            category: category ? normalizeCategory(category) : normalizeCategory(existingArticle.category),
            status: status || existingArticle.status,
            attachment: existingArticle.attachment,
            isPinned: isPinnedBool
        };

        if (removeAttachment === 'true' && existingArticle.attachment) {
            const oldAttachmentPath = path.join(UPLOADS_DIR, existingArticle.attachment.path);
            if (fs.existsSync(oldAttachmentPath)) {
                try { fs.unlinkSync(oldAttachmentPath); } catch (e) {}
            }
            updatedArticleData.attachment = null;
        }

        if (attachmentFile && attachmentFile.content && attachmentFile.filename) {
            if (isDangerousAttachment(attachmentFile.filename)) return sendBadRequest(context.res, "不允许上传此类附件 (可执行/网页文件)。");
            if (updatedArticleData.attachment && updatedArticleData.attachment.path) {
                 const oldAttachmentPath = path.join(UPLOADS_DIR, updatedArticleData.attachment.path);
                 if (fs.existsSync(oldAttachmentPath)) {
                    try { fs.unlinkSync(oldAttachmentPath); } catch (e) {}
                 }
            }
            const userUploadDir = path.join(UPLOADS_DIR, existingArticle.userId);
            if (!fs.existsSync(userUploadDir)) {
                try { fs.mkdirSync(userUploadDir, { recursive: true }); }
                catch (e) { return sendError(context.res, "处理附件时发生错误 (目录创建失败)。"); }
            }
            const uniqueFilenameForStorage = sanitizeAndMakeUniqueFilename(attachmentFile.filename, existingArticle.userId);
            const attachmentRelativePath = `${existingArticle.userId}/${uniqueFilenameForStorage}`;
            const attachmentFullPath = path.join(UPLOADS_DIR, attachmentRelativePath);
            try {
                fs.writeFileSync(attachmentFullPath, attachmentFile.content);
                updatedArticleData.attachment = {
                    originalName: attachmentFile.filename,
                    path: attachmentRelativePath,
                    mimeType: attachmentFile.contentType || 'application/octet-stream',
                    size: attachmentFile.content.length
                };
            } catch (e) { 
                return sendError(context.res, "更新时保存新附件失败。"); 
            }
        }
        
        const savedArticle = storage.saveArticle(updatedArticleData);
        if (savedArticle) serveJson(context.res, savedArticle);
        else sendError(context.res, "更新文章失败。");
    },

    // API: 切换文章置顶状态 (Admin 专属)
    toggleArticlePinStatus: (context) => {
        if (!context.session || context.session.role !== 'admin') {
            return sendForbidden(context.res, "您没有权限执行置顶操作。");
        }

        const pathParts = context.pathname.split('/'); 
        const articleId = pathParts[4]; // /api/admin/articles/{articleId}/pin

        if (!articleId) {
            return sendBadRequest(context.res, "缺少目标文章 ID。");
        }

        const existingArticle = storage.findArticleById(articleId);
        if (!existingArticle) {
            return sendNotFound(context.res, "找不到要置顶或取消置顶的文章。");
        }

        const updatedArticleData = {
            id: existingArticle.id,
            isPinned: !existingArticle.isPinned 
        };

        const savedArticle = storage.saveArticle(updatedArticleData);
        
        if (savedArticle) {
            serveJson(context.res, { 
                message: `文章《${savedArticle.title}》已成功${savedArticle.isPinned ? '置顶推荐' : '取消置顶'}。`,
                article: savedArticle 
            });
        } else {
            sendError(context.res, "更新文章置顶状态失败。");
        }
    },

    // API: 删除文章
    deleteArticleById: (context) => {
        const articleId = context.pathname.split('/').pop();
        const articleToDelete = storage.findArticleById(articleId);
        if (!articleToDelete) return sendNotFound(context.res, "找不到要删除的文章。");

        if (!context.session || (context.session.role !== 'admin' && !(context.session.role === 'consultant' && articleToDelete.userId === context.session.userId))) {
            return sendForbidden(context.res, "您无权删除此文章。");
        }
        
        if (storage.deleteArticle(articleId)) {
            serveJson(context.res, { message: `文章 (ID: ${articleId}) 已成功删除。` });
        } else {
            sendError(context.res, "删除文章失败。");
        }
    }
,
    renameCategory: (context) => {
        if (!context.session || context.session.role !== 'admin') return sendForbidden(context.res, "仅管理员可重命名分类。");
        const from = String(context.body.from||'').trim(), to = String(context.body.to||'').trim();
        if (!from || !to || to.length > 50 || /[,，、;；]/.test(to)) return sendBadRequest(context.res, "分类名称无效。");
        let changed = 0;
        for (const a of storage.getArticles()) {
            const cats = splitCategories(a.category);
            if (cats.includes(from)) { storage.saveArticle({id:a.id, category: normalizeCategory(cats.map(c=>c===from?to:c).join(','))}); changed++; }
        }
        serveJson(context.res, { message: `已将分类「${from}」重命名为「${to}」，影响 ${changed} 篇文章。`, changed });
    },
    getRobots: (context) => {
        context.res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8'});
        context.res.end(`User-agent: *\nAllow: /\nDisallow: /management\nDisallow: /admin/\nDisallow: /api/\nSitemap: ${siteOrigin(context.req)}/sitemap.xml\n`);
    },
    getSitemap: (context) => {
        const origin = siteOrigin(context.req);
        const urls = storage.getArticles().filter(a=>a.status==='published')
            .map(a=>`  <url><loc>${escapeXml(origin)}/article/view?id=${encodeURIComponent(a.id)}</loc><lastmod>${new Date(a.updatedAt).toISOString().slice(0,10)}</lastmod></url>`).join('\n');
        context.res.writeHead(200, {'Content-Type':'application/xml; charset=utf-8'});
        context.res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${escapeXml(origin)}/</loc></url>\n${urls}\n</urlset>\n`);
    },
    getFeed: (context) => {
        const origin = siteOrigin(context.req);
        const items = storage.getArticles().filter(a=>a.status==='published')
            .sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt)).slice(0,20)
            .map(a=>`  <item><title>${escapeXml(a.title)}</title><link>${escapeXml(origin)}/article/view?id=${encodeURIComponent(a.id)}</link><description>${escapeXml(htmlToPlainText(a.content,300))}</description><pubDate>${new Date(a.updatedAt).toUTCString()}</pubDate><category>${escapeXml(normalizeCategory(a.category))}</category></item>`).join('\n');
        context.res.writeHead(200, {'Content-Type':'application/rss+xml; charset=utf-8'});
        context.res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>网络福利资源分享网站</title><link>${escapeXml(origin)}/</link><description>精选实用工具、技术干货与福利资源</description>\n${items}\n</channel></rss>\n`);
    },
    getManagementOverview: (context) => {
        if (!context.session || context.session.role==='anonymous') return sendForbidden(context.res, "请先登录。");
        const all = storage.getArticles();
        const mine = context.session.role==='admin' ? all : all.filter(a=>a.userId===context.session.userId);
        const categoryCounts={};
        for (const a of mine) for (const c of splitCategories(a.category)) categoryCounts[c]=(categoryCounts[c]||0)+1;
        serveJson(context.res, {
            role: context.session.role,
            counts: { total: mine.length, published: mine.filter(a=>a.status==='published').length,
                      draft: mine.filter(a=>a.status!=='published').length,
                      views: mine.reduce((n,a)=>n+(parseInt(a.viewCount,10)||0),0),
                      users: context.session.role==='admin' ? storage.getUsers().length : null },
            categoryCounts,
            recentArticles: [...mine].sort((a,b)=>new Date(b.updatedAt)-new Date(a.updatedAt)).slice(0,10).map(a=>({...brief(a),status:a.status}))
        });
    }
};
