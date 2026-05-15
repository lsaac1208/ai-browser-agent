#!/bin/bash

# AI Browser Agent Native Host 启动脚本
# 确保在 Chrome 环境中能找到 node

# 设置 PATH，包含常见的 node 安装位置
export PATH="/usr/local/bin:/opt/homebrew/bin:/opt/local/bin:$HOME/.nvm/versions/node/$(ls -1 $HOME/.nvm/versions/node 2>/dev/null | tail -1)/bin:$PATH"

# 获取脚本所在目录
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# 切换到脚本目录并运行 node
cd "$SCRIPT_DIR"
exec node index.js
