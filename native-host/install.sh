#!/bin/bash
#
# AI Browser Agent Native Host 安装脚本 (macOS/Linux)
#

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_NAME="ai_browser_agent"

echo "==================================="
echo " AI Browser Agent Native Host 安装"
echo "==================================="
echo ""

# 检测操作系统
if [[ "$OSTYPE" == "darwin"* ]]; then
    NATIVE_MSG_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    CHROMIUM_DIR="$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    EDGE_DIR="$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
    NATIVE_MSG_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"
    CHROMIUM_DIR="$HOME/.config/chromium/NativeMessagingHosts"
    EDGE_DIR="$HOME/.config/microsoft-edge/NativeMessagingHosts"
else
    echo "❌ 不支持的操作系统: $OSTYPE"
    exit 1
fi

# 检查 Node.js
if ! command -v node &> /dev/null; then
    echo "❌ 需要安装 Node.js (>= 18.0.0)"
    echo "   请访问 https://nodejs.org/ 下载安装"
    exit 1
fi

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 18 ]; then
    echo "❌ Node.js 版本过低，需要 >= 18.0.0"
    exit 1
fi

echo "✓ Node.js 版本: $(node -v)"

# 安装依赖
echo ""
echo "正在安装依赖..."
cd "$SCRIPT_DIR"
npm install --production 2>/dev/null || npm install

# 获取扩展 ID
echo ""
echo "请输入你的 Chrome 扩展 ID（可在 chrome://extensions 页面找到）："
read -p "> " EXTENSION_ID

if [ -z "$EXTENSION_ID" ]; then
    echo "❌ 扩展 ID 不能为空"
    exit 1
fi

# 创建 Native Messaging 配置 - 使用包装脚本而非直接调用 node
HOST_PATH="$SCRIPT_DIR/run.sh"

# 生成 manifest
cat > "$SCRIPT_DIR/manifest.json" << EOF
{
  "name": "$HOST_NAME",
  "description": "AI Browser Agent Native Host - Terminal Operations",
  "path": "$HOST_PATH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXTENSION_ID/"
  ]
}
EOF

echo ""
echo "正在安装到浏览器..."

# 安装到各个浏览器目录
install_manifest() {
    local dir="$1"
    local name="$2"
    
    if [ -d "$(dirname "$dir")" ] || [ "$name" == "Chrome" ]; then
        mkdir -p "$dir"
        cp "$SCRIPT_DIR/manifest.json" "$dir/$HOST_NAME.json"
        echo "  ✓ $name: $dir"
    fi
}

install_manifest "$NATIVE_MSG_DIR" "Chrome"
install_manifest "$CHROMIUM_DIR" "Chromium"
install_manifest "$EDGE_DIR" "Edge"

# 设置执行权限
chmod +x "$HOST_PATH"
chmod +x "$SCRIPT_DIR/index.js"

echo ""
echo "==================================="
echo " ✓ 安装完成!"
echo "==================================="
echo ""
echo "下一步:"
echo "  1. 重启 Chrome 浏览器"
echo "  2. 打开 AI Browser Agent 扩展"
echo "  3. 在对话中尝试: \"执行本地命令 ls -la\""
echo ""
echo "配置文件位置:"
echo "  $NATIVE_MSG_DIR/$HOST_NAME.json"
echo ""
