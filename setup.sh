#!/bin/bash
set -e

echo "🚀 开始安装项目..."

# GitHub 仓库信息
GITHUB_USER="Limkon"
REPO_NAME="Netnope"
BRANCH="master"

echo "👤 GitHub 用户名: $GITHUB_USER"
echo "📦 仓库名: $REPO_NAME"
echo "🌿 分支: $BRANCH"

# 下载链接
TAR_URL="https://github.com/$GITHUB_USER/$REPO_NAME/archive/refs/heads/$BRANCH.tar.gz"
echo "📦 下载链接: $TAR_URL"

# 验证下载链接是否可访问
if ! curl -fsSL --head "$TAR_URL" >/dev/null 2>&1; then
    echo "❌ 错误：无法访问 $TAR_URL，可能是网络问题"
    exit 1
fi

# 获取当前目录
PROJECT_DIR=$(pwd)
echo "📁 项目目录: $PROJECT_DIR"

# 创建临时目录并解压项目
TEMP_DIR=$(mktemp -d)
echo "📂 临时目录: $TEMP_DIR"
if ! curl -fsSL "$TAR_URL" | tar -xz -C "$TEMP_DIR" --strip-components=1; then
    echo "❌ 错误：下载或解压 $TAR_URL 失败"
    rm -rf "$TEMP_DIR"
    exit 1
fi

# 删除 .github 目录（如果存在）
rm -rf "$TEMP_DIR/.github"

# 复制文件到项目目录，排除 . 开头文件
# shopt -s extglob dotglob # To include dotfiles if needed, but !(.*) excludes them.
# Using * is simpler if you want all non-dotfiles. If dotfiles (except .git) are needed, adjust.
cd "$TEMP_DIR"
# Copy all files and directories, including those starting with a dot (like .env if present in repo)
# except for . and ..
# A robust way to copy all content:
if find . -maxdepth 1 -mindepth 1 -exec cp -rf '{}' "$PROJECT_DIR/" \;; then
    echo "✅ 文件已复制到 $PROJECT_DIR"
else
    echo "❌ 错误：复制文件到 $PROJECT_DIR 失败"
    rm -rf "$TEMP_DIR"
    exit 1
fi
# Original copy command for reference (excludes dotfiles):
# if ! cp -rf !(.*) "$PROJECT_DIR"; then
#     echo "❌ 错误：复制文件到 $PROJECT_DIR 失败"
#     rm -rf "$TEMP_DIR"
#     # shopt -u extglob dotglob
#     exit 1
# fi
# shopt -u extglob dotglob

rm -rf "$TEMP_DIR"
cd "$PROJECT_DIR" # 确保后续操作在项目目录中

# --- Node.js 和 npm 检查 ---
echo "🔧 检查系统 Node.js 环境..."

# 1. 检查 Node.js 是否安装
if ! command -v node &> /dev/null; then
    echo "❌ 错误: Node.js 未安装。请先安装 Node.js (推荐 v18 或更高版本) 然后重试。"
    echo "   例如，在 Ubuntu/Debian 上: sudo apt update && sudo apt install nodejs npm"
    echo "   或从 NodeSource: curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash - && sudo apt-get install -y nodejs"
    exit 1
fi

# 2. 检查 npm 是否安装
if ! command -v npm &> /dev/null; then
    echo "❌ 错误: npm 未安装。请确保 npm 与 Node.js 一起安装。"
    exit 1
fi

# 3. 检查 Node.js 版本 (需要 v18 或更高)
NODE_VERSION_OUTPUT=$(node -v)
# Regex to extract major version, e.g., v18.12.0 -> 18
NODE_MAJOR_VERSION=$(echo "$NODE_VERSION_OUTPUT" | sed -E 's/v([0-9]+)\..*/\1/')

DESIRED_MAJOR_VERSION="18"
if [ "$NODE_MAJOR_VERSION" -lt "$DESIRED_MAJOR_VERSION" ]; then
    echo "❌ 错误: Node.js 版本过低。需要 v$DESIRED_MAJOR_VERSION 或更高版本, 当前版本: $NODE_VERSION_OUTPUT"
    echo "   请升级您的 Node.js 版本。"
    exit 1
else
    echo "✅ Node.js 版本检查通过: $NODE_VERSION_OUTPUT"
fi
# --- Node.js 和 npm 检查结束 ---

echo "🧩 当前使用 Node: $(which node) (版本: $(node -v))"
echo "🧩 当前使用 npm: $(which npm) (版本: $(npm -v))"

# 本项目零第三方依赖 (全部使用 Node.js 内置模块), 无需 npm install。
echo "✅ 依赖检查完成: 本项目无第三方依赖, 直接运行 node server.js 即可启动。"

echo ""
echo "🚀 安装完成！启动方式:"
echo "   cd $PROJECT_DIR && node server.js"
echo "   (alwaysdata 空间请在面板 Command 中填写: node server.js)"
echo "   默认访问: http://localhost:8100 (可用环境变量 PORT/HOST 修改)"
echo "   初始管理员: admin / admin (首次登录后请立即在管理中心改密)"
