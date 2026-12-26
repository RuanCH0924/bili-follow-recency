# 开发与打包

> 本文档是 [README](../README.md) 的专项文档，面向想改代码、调试或自行打包的开发者。贡献流程、行为准则与提交规范见 [CONTRIBUTING.md](../CONTRIBUTING.md)；实现原理见 [工作原理与关键参数](ARCHITECTURE.md)。

本项目为**零依赖原生 JavaScript** 实现，不需要构建步骤，不需要 `npm install`。

## 项目结构

```
bili-follow-recency/
├── README.md                  # 主文档（项目简介 / 功能特性 / 快速开始 / 使用方法 / 权限说明）
├── PROPOSAL.md                # 项目策划书（需求分析 / 竞品对比 / 分阶段规划）
├── PRIVACY.md                 # 隐私政策（浏览器商店提交必需）
├── LICENSE                    # MIT 开源协议
├── CHANGELOG.md               # 版本更新记录
├── CONTRIBUTING.md            # 贡献指南（行为准则 / 代码规范 / 提交规范 / PR 流程）
├── .gitignore
├── docs/                      # 专项文档（本目录）
│   ├── RISK-CONTROL.md        # 反风控机制与设置（内置策略 / 固定保护 / 风控后自动恢复）
│   ├── AUTOMATION.md          # 自动化设置（自动更新 / 自动重查失败项 / 计时锚点 / 收敛条件）
│   ├── DIAGNOSTICS.md         # 请求诊断（本机诊断记录字段 / 取关名单 / 上限与隐私）
│   ├── ARCHITECTURE.md        # 工作原理（整体流程 / 关键技术点 / B 站接口 / 关键参数）
│   ├── DEVELOPMENT.md         # 开发与打包（项目结构 / 修改调试 / 打包发布 / 代码风格）
│   ├── FAQ.md                 # 常见问题
│   ├── ROADMAP.md             # 路线图（已完成 / v0.9 / v1.0）
│   └── UX-AUDIT.md            # 体验优化调整报告（功能 / 交互 / 视觉审查与优先级）
├── scripts/
│   └── build-zip.js           # 打包脚本（零依赖，保证 ZIP 路径分隔符合规）
├── assets/                    # 文档用素材（logo 源图，不参与打包）
└── prototype/                 # 插件本体（加载此目录）
    ├── manifest.json          # Manifest V3 配置（popup 与侧边栏双入口）
    ├── _locales/zh_CN/
    │   └── messages.json      # 本地化文案（名称 / 描述，商店据此识别可用语言）
    ├── background.js          # Service Worker：API 调用 / 任务状态机 / 缓存 / 批量取关 / 反风控 / 自动化
    ├── popup.html             # 弹出层结构
    ├── popup.js               # 弹出层逻辑：渲染 / 分组 / 过滤 / 进度 / 多选批量
    ├── popup.css              # 弹出层样式（设计 Token 见文件顶部 :root）
    ├── options.html           # 设置页结构（风控后自动恢复开关 + 自动化开关 + 请求诊断）
    ├── options.js             # 设置页逻辑：读写用户可调的自动恢复 / 自动化偏好；渲染 / 导出 / 清空本机诊断记录
    ├── options.css            # 设置页专属样式（复用 popup.css 的 Token）
    └── icons/                 # 扩展图标（16 / 32 / 48 / 128）
```

> 另外，`docs/EDGE-SUBMISSION.md`（Microsoft Edge 商店提交材料）被 `.gitignore` 忽略，只在本地保留、不随仓库发布；`dist/` 为打包产物目录，同样不入库。

## 修改代码

1. 直接编辑 `prototype/` 下的文件
2. 回到 `chrome://extensions/`，点击插件卡片上的 ↻ 重新加载
3. **注意**：修改 `background.js` 后必须重新加载扩展；仅修改 `popup.*` 时重新打开 popup 即可生效

## 调试

| 调试对象 | 打开方式 |
| --- | --- |
| popup | 右键插件图标 → 「审查弹出内容」 |
| Service Worker | `chrome://extensions/` → 插件卡片 → 「Service Worker」 |
| 存储内容 | DevTools → Application → Storage → Extension Storage |

## 打包发布

```bash
# 生成 dist/bili-follow-recency-v<版本>.zip（版本号自动取自 manifest.json）
node scripts/build-zip.js
```

脚本只打包 `prototype/` 目录，并自行写入 ZIP 结构以保证条目路径使用**正斜杠**。**请勿用系统自带压缩工具替代**——Windows 的 `Compress-Archive` 会写入反斜杠路径（`icons\icon-16.png`），不符合 ZIP 规范，会导致浏览器商店解析不到图标、跨平台解压产生错误文件名。

## 代码风格

- 原生 ES2020+ 语法，无框架、无构建工具
- DOM 操作统一在 `popup.js`，网络请求统一在 `background.js`，两者通过 `chrome.runtime.sendMessage` 通信
- 消息类型：`start` / `reset` / `cancel` / `query-state` / `refresh-one` / `unfollow`（popup → background），`item` / `progress` / `task-state` / `unfollow-progress`（background → popup）

---

← 返回 [README](../README.md) ｜ 文档导航见 README 的「专项文档」一节。
