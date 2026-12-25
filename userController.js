// userController.js - 用户相关操作的控制器
const storage = require('./storage');
const auth = require('./auth');
const {
    serveHtmlWithPlaceholders,
    serveJson,
    redirect,
    sendError,
    sendUnauthorized,
    sendForbidden,
    sendBadRequest,
    sendNotFound 
} = require('./responseUtils');
const path =require('path');

const PUBLIC_DIR = path.join(__dirname, 'public');

function getGeneralNavData(session) {
    return {
        username: session ? session.username : '访客',
        userRole: session ? session.role : 'anonymous',
        userId: session ? session.userId : ''
    };
}

const MIN_PASSWORD_LENGTH = 6;
// 登录限流: 同 IP+用户名 10 分钟内失败 10 次后拒绝 (内存计数, 重启清零)
const loginFailures = new Map();
function loginRateLimited(req, username) {
    const key = `${req.socket?.remoteAddress||''}|${String(username||'').toLowerCase()}`;
    const now = Date.now();
    const rec = loginFailures.get(key);
    if (rec && now - rec.first > 10*60*1000) { loginFailures.delete(key); return false; }
    return !!(rec && rec.count >= 10);
}
function recordLoginFailure(req, username) {
    const key = `${req.socket?.remoteAddress||''}|${String(username||'').toLowerCase()}`;
    const now = Date.now(); const rec = loginFailures.get(key);
    if (!rec || now - rec.first > 10*60*1000) loginFailures.set(key, {first: now, count: 1});
    else rec.count++;
}
function clearLoginFailures(req, username) {
    loginFailures.delete(`${req.socket?.remoteAddress||''}|${String(username||'').toLowerCase()}`);
}
// 保留用户名: 'anyone' 是开启匿名访问的系统开关账号, 'admin' 为预置管理员, 均禁止被普通注册占用
// (旧实现下若 anyone 尚不存在, 任何人都能注册同名账号并被 storage 特判成匿名角色)
const RESERVED_USERNAMES = new Set(['anyone', 'admin']);

// 返回错误信息字符串, 通过校验返回 null
function validateUsername(rawUsername, { allowAnyone = false } = {}) {
    if (typeof rawUsername !== 'string' || rawUsername.trim() === '') {
        return '用户名不能为空。';
    }
    const username = rawUsername.trim();
    if (username.length < 2 || username.length > 24) {
        return '用户名长度须为 2-24 个字符。';
    }
    if (allowAnyone && username === 'anyone') return null;
    if (RESERVED_USERNAMES.has(username.toLowerCase())) {
        return '该用户名为系统保留名称, 不可使用。';
    }
    if (!/^[\p{L}\p{N}_-]+$/u.test(username)) {
        return '用户名只能包含字母、数字、下划线和连字符。';
    }
    return null;
}

// required=true 时空密码也报错; 非 required 时仅当填写了才校验长度。返回错误信息或 null
function validatePassword(password, { required = true } = {}) {
    if (typeof password !== 'string' || password === '') {
        return required ? `密码不能为空, 至少 ${MIN_PASSWORD_LENGTH} 位。` : null;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
        return `密码长度至少为 ${MIN_PASSWORD_LENGTH} 位。`;
    }
    return null;
}

module.exports = {
    // ( ... getLoginPage, loginUser, logoutUser, getRegisterPage, registerUser 无修改 ... )
    getLoginPage: (context) => {
        if (context.session && context.session.role !== 'anonymous') {
            return redirect(context.res, '/');
        }
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'login.html'), {
            error_message: context.query.error || '',
            username_value: context.query.username_value || '',
            ...getGeneralNavData(context.session) 
        });
    },
    loginUser: (context) => {
        const { username, password } = context.body;
        if (!username) {
            return serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'login.html'), {
                error_message: '用户名不能为空。', username_value: username || '',
                ...getGeneralNavData(context.session)
            }, 400);
        }
        if (loginRateLimited(context.req, username)) {
            return serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'login.html'), {
                error_message: '登录失败次数过多，请 10 分钟后再试。', username_value: username || '',
                ...getGeneralNavData(context.session)
            }, 429);
        }
        const user = storage.findUserByUsername(typeof username === 'string' ? username.trim() : username);
        if (user && user.salt && auth.verifyPassword(password, user.salt, user.hashedPassword)) {
            clearLoginFailures(context.req, username);
            auth.login(context.res, { id: user.id, username: user.username, role: user.role });
            redirect(context.res, '/');
        } else {
            recordLoginFailure(context.req, username);
            serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'login.html'), {
                error_message: '用户名或密码错误。', username_value: username || '',
                ...getGeneralNavData(context.session)
            }, 401);
        }
    },
    logoutUser: (context) => {
        auth.logout(context.req, context.res);
        redirect(context.res, '/login');
    },
    getRegisterPage: (context) => {
        if (context.session && context.session.role !== 'anonymous') { 
            return redirect(context.res, '/');
        }
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'register.html'), {
            ...getGeneralNavData(context.session)
        });
    },
    registerUser: (context) => {
        const { username, password } = context.body;
        const usernameError = validateUsername(username);
        if (usernameError) return sendBadRequest(context.res, usernameError);
        // 公开注册必须设置密码 (旧实现允许空密码注册, 等于建了个无密的裸账号)
        const passwordError = validatePassword(password, { required: true });
        if (passwordError) return sendBadRequest(context.res, passwordError);
        if (storage.findUserByUsername(username.trim())) {
            return serveJson(context.res, { message: "此用户名已被注册。" }, 409);
        }
        const newUser = storage.saveUser({
            username: username.trim(),
            password: password,
            role: 'member'
        });
        if (newUser && newUser.id) {
            serveJson(context.res, { id: newUser.id, username: newUser.username, role: newUser.role }, 201);
        } else {
            return sendError(context.res, "注册过程中发生错误，请稍后再试。");
        }
    },
    
    // ( ... getManagementPage, getAdminUsersPage 无修改 ... )
    getManagementPage: (context) => {
        if (!context.session || context.session.role === 'anonymous') {
            return redirect(context.res, '/login');
        }
        const placeholders = {
            ...getGeneralNavData(context.session),
            isAdmin: context.session.role === 'admin',
            canPublish: context.session.role === 'admin' || context.session.role === 'consultant'
        };
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'management.html'), placeholders);
    },
    getAdminUsersPage: (context) => {
        if (!context.session || context.session.role !== 'admin') {
            return sendForbidden(context.res, "您没有权限访问此页面。");
        }
        const settings = storage.getSettings();
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'admin.html'), {
            adminUsername: context.session.username, 
            adminUserId: context.session.userId,   
            username: context.session.username,    
            userRole: context.session.role,
            userId: context.session.userId,
            articlesPerPage: settings.articlesPerPage 
        });
    },

    // ( *** 新增 *** ) 详细统计页面 (Admin Only)
    getAdminStatsPage: (context) => {
        // 路由已在 router.js 中保护，这里是双重保险
        if (!context.session || context.session.role !== 'admin') {
            return sendForbidden(context.res, "您没有权限访问此页面。");
        }
        // 传递导航所需的基本数据
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'admin-stats.html'), {
            ...getGeneralNavData(context.session) 
        });
    },
    
    // ( *** 新增 *** ) 详细统计 API (Admin Only)
    getAdminStatsApi: async (context) => {
        // 路由已在 router.js 中保护
        if (!context.session || context.session.role !== 'admin') {
            return sendForbidden(context.res, "您没有权限访问此数据。");
        }
        try {
            // (注意：如果日志文件非常大，这里可能需要几秒钟)
            const stats = await storage.getDetailedTrafficStats();
            
            // 同时发送内存中的缓存，以便前端比较
            const cachedStats = storage.getTrafficStats();
            
            serveJson(context.res, {
                cachedTotalViews: cachedStats.totalViews,
                ...stats 
            });
        } catch (e) {
            console.error("获取详细统计 API 失败:", e);
            sendError(context.res, "获取详细统计数据时发生错误。");
        }
    },

    // ( ... listAllUsers, createUserByAdmin, deleteUserByAdmin, updateUserPasswordByAdmin, getChangePasswordPage, changeOwnPassword 无修改 ... )
    listAllUsers: (context) => {
        const users = storage.getUsers().map(u => ({
            id: u.id,
            username: u.username,
            role: u.role
        }));
        serveJson(context.res, users);
    },
    createUserByAdmin: (context) => {
        const { username, password } = context.body;
        let { role = 'member' } = context.body;
        const trimmedUsername = typeof username === 'string' ? username.trim() : '';

        // 管理员创建名为 anyone 的账号即开启匿名访问开关: 角色强制为 anonymous, 忽略密码
        const isAnyoneSwitch = trimmedUsername === 'anyone';
        const usernameError = validateUsername(username, { allowAnyone: true });
        if (usernameError) return sendBadRequest(context.res, usernameError);

        if (isAnyoneSwitch) {
            role = 'anonymous';
        } else {
            if (!['member', 'consultant', 'admin'].includes(role)) {
                return sendBadRequest(context.res, "无效的角色值, 只能为 member / consultant / admin (匿名开关请新建用户名 anyone)。");
            }
            // 管理员/咨询师必须设置 >=6 位密码; 会员可留空 (兼容历史无密会员), 但一旦填写也要 >=6 位
            const passwordError = validatePassword(password, { required: role === 'admin' || role === 'consultant' });
            if (passwordError) return sendBadRequest(context.res, passwordError);
        }

        if (storage.findUserByUsername(trimmedUsername)) {
            return serveJson(context.res, { message: "用户名已存在。" }, 409);
        }
        const newUser = storage.saveUser({ username: trimmedUsername, password: isAnyoneSwitch ? undefined : password, role });
        if (newUser && newUser.id) {
            serveJson(context.res, { id: newUser.id, username: newUser.username, role: newUser.role }, 201);
        } else {
            return sendError(context.res, "创建用户失败。可能是用户名已存在或发生内部错误。");
        }
    },
    deleteUserByAdmin: (context) => {
        const pathParts = context.pathname.split('/'); 
        const userIdToDelete = pathParts[4]; 
        if (!userIdToDelete) {
             return sendBadRequest(context.res, "缺少用户 ID。");
        }
        const userToDelete = storage.findUserById(userIdToDelete);
        if (!userToDelete) {
            return sendNotFound(context.res, "找不到要删除的用户。");
        }
        if (userIdToDelete === context.session.userId) {
            return sendForbidden(context.res, "管理员不能删除自己的帐号。");
        }
        if (userToDelete.role === 'admin') {
            const allUsers = storage.getUsers();
            const adminUsers = allUsers.filter(u => u.role === 'admin');
            if (adminUsers.length <= 1) {
                return sendForbidden(context.res, "不能删除最后一位管理员。系统至少需要一位管理员。");
            }
        }
        if (storage.deleteUser(userIdToDelete)) {
            serveJson(context.res, { message: `用户 ${userToDelete.username} (ID: ${userIdToDelete}) 已成功删除。` });
        } else {
            return sendError(context.res, "删除用户失败。");
        }
    },
    updateUserPasswordByAdmin: (context) => {
        const pathParts = context.pathname.split('/'); 
        const userIdToUpdate = pathParts[4]; 
        const { newPassword } = context.body;
        if (!userIdToUpdate) {
            return sendBadRequest(context.res, "路径中缺少用户 ID。");
        }
        const userToUpdate = storage.findUserById(userIdToUpdate);
        if (!userToUpdate) {
            return sendNotFound(context.res, "找不到要更新密码的用户。");
        }
        // 管理员/咨询师必须 >=6 位; 会员可留空, 但填写时同样不得少于 6 位
        const passwordError = validatePassword(newPassword, { required: userToUpdate.role === 'admin' || userToUpdate.role === 'consultant' });
        if (passwordError) return sendBadRequest(context.res, passwordError);
        const userDataForUpdate = { 
            id: userToUpdate.id, 
            username: userToUpdate.username, 
            role: userToUpdate.role, 
            salt: userToUpdate.salt, 
            password: newPassword 
        };
        const updatedUser = storage.saveUser(userDataForUpdate);
        if (updatedUser && updatedUser.id) { 
            serveJson(context.res, { message: `用户 ${userToUpdate.username} 的密码已成功更新。` });
        } else {
            return sendError(context.res, "更新密码失败。请查看服务器日志。");
        }
    },
    getChangePasswordPage: (context) => {
        if (!context.session || context.session.role === 'anonymous') { 
             return redirect(context.res, '/login');
        }
        serveHtmlWithPlaceholders(context.res, path.join(PUBLIC_DIR, 'change-password.html'), {
            ...getGeneralNavData(context.session) 
        });
    },
    changeOwnPassword: (context) => {
        const { currentPassword, newPassword, confirmNewPassword } = context.body;
        const userId = context.session.userId;
        if (typeof newPassword !== 'string' || newPassword !== confirmNewPassword) {
            return sendBadRequest(context.res, "新密码和确认密码不匹配。");
        }
        const user = storage.findUserById(userId);
        if (!user || !user.salt) { 
            return sendError(context.res, "无法验证当前用户。");
        }
        if (!auth.verifyPassword(currentPassword, user.salt, user.hashedPassword)) {
            return sendForbidden(context.res, "当前密码不正确。");
        }
        // 修改自己的密码须 >=6 位 (含历史无密会员: 第一次改密即补上密码, 而非继续裸奔)
        const passwordError = validatePassword(newPassword, { required: true });
        if (passwordError) return sendBadRequest(context.res, passwordError);
        const updatedUser = storage.saveUser({ ...user, password: newPassword });
        if (updatedUser) {
            serveJson(context.res, { message: "密码已成功修改。" });
        } else {
            return sendError(context.res, "修改密码失败，请稍后再试。");
        }
    },

    // --- 站点设置 API (无修改) ---
    getSiteSettings: (context) => {
        if (!context.session || context.session.role !== 'admin') {
            return sendForbidden(context.res, "您没有权限访问设置。");
        }
        const settings = storage.getSettings();
        serveJson(context.res, settings);
    },
    updateSiteSettings: (context) => {
        if (!context.session || context.session.role !== 'admin') {
            return sendForbidden(context.res, "您没有权限修改设置。");
        }
        const { articlesPerPage } = context.body;
        if (articlesPerPage === undefined) {
            return sendBadRequest(context.res, "缺少 'articlesPerPage' 参数。");
        }
        const newSettings = storage.saveSettings({ articlesPerPage });
        serveJson(context.res, { message: "设置已成功更新。", settings: newSettings });
    },

    // --- 公共统计 API (无修改) ---
    getPublicSiteStats: (context) => {
        const stats = storage.getTrafficStats();
        serveJson(context.res, stats);
    }
};
