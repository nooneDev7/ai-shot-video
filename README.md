# ShotVideo Studio · 简短视频制作工作台

基于 **Web + Node.js（零第三方依赖）** 的简短视频制作流程工具，支持：

1. **分镜提示词拆解**：输入一段分镜提示词，自动拆解出全局资产提示词（角色 / 场景 / 道具）以及每个镜头的首帧提示词、尾帧提示词和图生视频动态提示词。
   - **Codex CLI 拆解（推荐）**：调用本机 `codex exec`（自动附带 `--skip-git-repo-check --ephemeral -s read-only --output-schema` 严格约束 JSON 结构），可在「⚙ 模型配置」中自定义命令路径、模型（`-m`）、Profile（`-p`）、附加参数（如 `-c model_reasoning_effort="low"`）与超时时间。
   - **本地规则拆解**：无需 API Key 即可开箱使用。
   - **OpenAI 兼容 API 拆解**：支持接入任意 OpenAI 兼容 Chat 接口进行结构化拆解。
2. **自定义模型生图**：在页面「⚙ 模型配置」中自由填写 API Base URL、模型名称和 API Key（默认预填示例 `https://api.kunrouai.com/v1` + `gpt-image-2`），支持单张生图与一键批量生成所有分镜首帧，并自动落盘保存至 `outputs/images/`。
3. **简短视频合成**：调用本地 `ffmpeg` 将已生成的分镜首帧按镜头时长和运镜效果（推进 / 拉远 / 左右平移 / 固定）合成为 MP4 短视频，保存在 `outputs/videos/`。

## 快速启动

```bash
cd /Users/zhengtongmac-mini/Desktop/work/Gemini/shotVideo
npm start
```

启动后在浏览器访问：`http://localhost:3456`

> 若需更换端口，可运行 `PORT=8080 npm start`。

## 目录结构

- `server.js`：Node.js 服务入口
- `lib/router.js`：HTTP 路由与静态资源分发
- `lib/storyboardParser.js`：分镜提示词拆解（本地规则引擎 + OpenAI 兼容 LLM）
- `lib/imageGenerator.js`：自定义图像模型调用与本地图片落盘
- `lib/videoRenderer.js`：基于 `ffmpeg` 的 Ken Burns 运镜短视频合成
- `public/`：前端页面（`index.html`、`styles.css`、`app.js`）
- `outputs/`：生成的图片（`images/`）与视频（`videos/`）
- `data/project.json`：当前项目状态持久化（不含 API Key，Key 仅保存在浏览器 `localStorage`）
