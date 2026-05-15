# AI Browser Agent v1.5.0

对话式 AI 浏览器助手 — 标签页/书签/历史管理、页面自动化、数据提取、工作流、终端、技能学习。

## 安装方法

### 1. 安装扩展

1. 下载并解压本压缩包
2. 打开 Chrome，地址栏输入 `chrome://extensions/`
3. 右上角开启「开发者模式」
4. 点击「加载已解压的扩展程序」
5. 选择解压后的文件夹（包含 `manifest.json` 的那个目录）
6. 扩展安装完成，点击侧边栏图标即可使用

### 2. 配置 AI

1. 打开侧边栏，点击右上角 ⚙ 设置
2. 填入你的 API Key、API Base URL 和模型名称
3. 支持 OpenAI 兼容格式和 Anthropic 格式

### 3. 启用终端功能（可选）

终端功能需要额外安装 Native Host 组件：

**前置要求：** Node.js 18+

**macOS / Linux：**
```bash
cd native-host
npm install
chmod +x install.sh
./install.sh
```

**Windows：**
```cmd
cd native-host
npm install
install.bat
```

安装时需要输入扩展 ID（在 `chrome://extensions/` 页面可以看到）。

安装完成后重启 Chrome，终端功能即可使用。

## 功能列表

- 💬 AI 对话 — 支持流式输出、Markdown 渲染
- 📑 标签页管理 — 整理、分组、搜索、关闭重复
- 🔖 书签管理 — 搜索、整理、去重
- 📜 历史记录 — 搜索、分析浏览习惯
- 🤖 页面自动化 — CDP 驱动的点击、输入、截图
- 📊 数据提取 — 结构化抓取网页内容
- ⌨️ 终端 — 本地命令执行、SSH 连接
- 🧠 记忆系统 — 自动学习用户偏好
- 🧬 进化系统 — 自动反思和技能提炼
- ⏰ 工作流 — 定时任务、多步骤自动化

## 注意事项

- API Key 存储在本地 `chrome.storage`，不会上传到任何服务器
- 终端命令执行前会弹出确认（高风险命令），基础只读命令直接执行
- 扩展需要较多权限以支持完整功能，所有权限用途见 `docs/permissions.md`
