import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { collectPublication, extractStoryboardCopy } from './storyboardCopy.js';

const execFileAsync = promisify(execFile);

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function getAugmentedEnv() {
  const nodeBinDir = path.dirname(process.execPath);
  const extraPaths = [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin'];
  const currentPath = process.env.PATH || '';
  const merged = [...new Set([...extraPaths, ...currentPath.split(':').filter(Boolean)])].join(':');
  return { ...process.env, PATH: merged };
}

export async function findCodexPath(customPath = '') {
  const env = getAugmentedEnv();
  const candidates = [];
  if (customPath && customPath.trim()) {
    candidates.push(customPath.trim());
  }
  candidates.push('/opt/homebrew/bin/codex', '/usr/local/bin/codex', 'codex');

  for (const bin of [...new Set(candidates)]) {
    try {
      await execFileAsync(bin, ['--version'], { env, timeout: 5000 });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return '';
}

const STORYBOARD_SYSTEM_PROMPT = `你是一位资深 AI 短视频导演与分镜提示词工程师。
用户会给你一段分镜脚本或分镜提示词，请你拆解并输出严格的 JSON 对象（不要输出 Markdown 代码块标记，不要附加任何解释），JSON 结构必须如下：
{
  "projectTitle": "简短项目标题",
  "publication": [{ "label": "发布标题、封面文案、发布正文、话题标签、置顶评论、评论、建议发布时间等原有发布字段之一", "text": "该字段的完整原文，保留换行" }],
  "visualStyle": "统一的整体视觉风格、色调与镜头质感描述",
  "globalAssets": [
    {
      "type": "character | scene | prop",
      "name": "资产名称（如：主角少女 / 赛博雨夜街头）",
      "prompt": "可直接用于文生图模型的高质量静态设定图提示词，包含外观、服装、光影与统一画风，不含文字水印"
    }
  ],
  "shots": [
    {
      "shotNumber": 1,
      "title": "镜头简短标题",
      "durationSec": 4,
      "cameraMotion": "zoom_in | zoom_out | pan_left | pan_right | static",
      "narration": "该镜头对应的旁白或台词（若无则空字符串）",
      "staticCaption": "该镜头实际要显示的文字（静态帧文案、顶部大字、配方卡等），按原文逐行保留，未提供则为空字符串",
      "firstFramePrompt": "可直接用于生图模型的首帧画面提示词（若原文已提供完整首帧提示词，请直接高保真保留核心描述）",
      "lastFramePrompt": "该镜头尾帧画面提示词（可选，若原文未提供可简洁概括或留空）",
      "videoMotionPrompt": "用于图生视频模型的动态与运镜提示词（若原文已提供 I2V 提示词，请直接保留）"
    }
  ]
}
要求：
1. 严格保留用户原文中的所有分镜数量与核心细节，不要随意合并或遗漏镜头。
2. 所有 prompt 使用清晰、具体、适合 gpt-image / Flux / Midjourney 等图像模型直接生成的描述。
3. durationSec 为 1 到 15 之间的数字。
4. 提取原文给出的发布配套信息。正文、话题、置顶自评等分别输出，保留不同候选标题和完整评论，不编造缺失内容。
5. 按原文镜头编号关联时间轴和分镜章节。画面文案与旁白分别提取，前者不要写进无字首帧的生图提示词。明确用静态图制作的镜头，videoMotionPrompt 留空；若已有 I2V 动态提示词，完整保留。`;

function parseJsonFromText(content) {
  const cleaned = String(content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('返回的不是合法 JSON，请检查模型输出或切换拆解引擎');
  }
}

function normalizeParsedStoryboard(parsed, { engine, storyboardPrompt, styleHint = '', extractAssets = true }) {
  const copy = extractStoryboardCopy(storyboardPrompt);
  const globalAssets =
    extractAssets && Array.isArray(parsed.globalAssets)
      ? parsed.globalAssets.map((a) => ({
          id: makeId('asset'),
          type: ['character', 'scene', 'prop'].includes(a.type) ? a.type : 'scene',
          name: String(a.name || '未命名资产'),
          prompt: String(a.prompt || ''),
          imageUrl: ''
        }))
      : [];

  const shots = Array.isArray(parsed.shots)
    ? parsed.shots.map((s, idx) => {
      const shotNumber = Number(s.shotNumber) || idx + 1;
      return {
        id: makeId('shot'),
        shotNumber,
        title: String(s.title || `镜头 ${idx + 1}`),
        durationSec: Math.min(15, Math.max(1, Math.round(Number(s.durationSec) || 3))),
        cameraMotion: ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'static'].includes(s.cameraMotion)
          ? s.cameraMotion
          : 'zoom_in',
        narration: copy.narrations.get(shotNumber) || String(s.narration || ''),
        staticCaption: copy.captions.get(shotNumber) || String(s.staticCaption || ''),
        firstFramePrompt: String(s.firstFramePrompt || ''),
        lastFramePrompt: String(s.lastFramePrompt || ''),
        videoMotionPrompt: copy.staticShots.has(shotNumber) ? '' : copy.motions.get(shotNumber) || String(s.videoMotionPrompt || ''),
        firstFrameImageUrl: '',
        lastFrameImageUrl: ''
      };
    })
    : [];

  if (shots.length === 0) {
    throw new Error('未拆解出有效分镜，请检查输入内容');
  }

  return {
    projectTitle: String(parsed.projectTitle || 'AI 拆解短视频项目'),
    publication: collectPublication(copy, parsed.publication),
    visualStyle: String(parsed.visualStyle || styleHint || ''),
    engine,
    extractAssets: Boolean(extractAssets),
    globalAssets,
    shots
  };
}

/**
 * 专门解析结构化 Markdown 分镜文档（如包含「### 01 首帧」「中文提示词」「Stage 2：图生视频」等章节）
 */
function tryParseStructuredMarkdownStoryboard(raw, copy, styleHint, extractAssets) {
  const firstFrameHeadingRegex = /^###\s*0*(\d+)\s*(?:首帧|镜头|Shot|分镜)[^\n]*/gim;
  const matches = [...raw.matchAll(firstFrameHeadingRegex)];
  if (matches.length === 0) return null;

  // 提取项目标题
  const titleMatch = raw.match(/^#\s+([^\n]+)/m);
  const projectTitle = titleMatch ? titleMatch[1].trim() : '新建简短视频项目';

  // 提取风格
  const styleLineMatch = raw.match(/\*\*[^*\n]*?·\s*([^·*\n]*风[^·*\n]*)/);
  const visualStyle = styleHint?.trim() || styleLineMatch?.[1]?.trim() || '';

  // 提取时间轴时长映射（如 | 01 · ... | 0.00–4.50s |）
  const durationMap = new Map();
  const tableRowRegex = /\|\s*0*(\d+)[^|]*\|\s*(\d+(?:\.\d+)?)\s*[–\-~]\s*(\d+(?:\.\d+)?)\s*s/gi;
  for (const m of raw.matchAll(tableRowRegex)) {
    const num = Number(m[1]);
    const dur = Math.max(1, Math.round(Number(m[3]) - Number(m[2])));
    if (!durationMap.has(num)) durationMap.set(num, dur);
  }

  // 提取 Stage 2 图生视频提示词映射
  const i2vMap = new Map();
  const stage2Match = raw.match(/##\s*[^\n]*(?:Stage\s*2|图生视频|I2V)[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/i);
  if (stage2Match) {
    const stage2Body = stage2Match[1];
    const i2vBlocks = stage2Body.split(/(?=^###\s+)/m).map((s) => s.trim()).filter(Boolean);
    for (const blk of i2vBlocks) {
      const h = blk.match(/^###\s*0*(\d+)[^\n]*\n([\s\S]*)$/);
      if (h) {
        const num = Number(h[1]);
        i2vMap.set(num, h[2].trim());
        const durInHeader = blk.match(/\|\s*(\d+(?:\.\d+)?)\s*s/i);
        if (durInHeader && !durationMap.has(num)) {
          durationMap.set(num, Math.max(1, Math.round(Number(durInHeader[1]))));
        }
      }
    }
  }

  // 截取每个首帧块（直到下一个 ### 或 ##）
  const shots = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const shotNum = Number(m[1]);
    const startIdx = m.index + m[0].length;
    const nextHeadingIdx = raw.slice(startIdx).search(/\n#{2,3}\s+/);
    const blockBody = (nextHeadingIdx === -1 ? raw.slice(startIdx) : raw.slice(startIdx, startIdx + nextHeadingIdx)).trim();

    // 优先提取「中文提示词」，若无则取「English Prompt」或整块内容
    const zhMatch = blockBody.match(/\*\*中文提示词[：:]?\*\*\s*\n([\s\S]*?)(?=\n\*\*English\s*Prompt|\n#{2,3}\s+|$)/i);
    const enMatch = blockBody.match(/\*\*English\s*Prompt[：:]?\*\*\s*\n([\s\S]*?)(?=\n#{2,3}\s+|$)/i);
    const firstFramePrompt = (zhMatch?.[1] || enMatch?.[1] || blockBody).trim();

    const cleanHeader = m[0].replace(/^###\s*/, '').replace(/`[^`]+`/g, '').trim();
    const durationSec = durationMap.get(shotNum) || 4;
    const videoMotionPrompt = copy.motions.get(shotNum) || i2vMap.get(shotNum) || '';

    let cameraMotion = 'static';
    if (/pull[- ]?back|拉远/i.test(videoMotionPrompt + cleanHeader)) cameraMotion = 'zoom_out';
    else if (/慢放大|zoom\s*in|推进/i.test(videoMotionPrompt + cleanHeader)) cameraMotion = 'zoom_in';

    shots.push({
      id: makeId('shot'),
      shotNumber: shotNum,
      title: cleanHeader || `镜头 ${shotNum}`,
      durationSec,
      cameraMotion,
      narration: copy.narrations.get(shotNum) || '',
      staticCaption: copy.captions.get(shotNum) || '',
      firstFramePrompt,
      lastFramePrompt: '',
      videoMotionPrompt,
      firstFrameImageUrl: '',
      lastFrameImageUrl: ''
    });
  }

  return {
    projectTitle,
    publication: collectPublication(copy),
    visualStyle,
    engine: 'local',
    extractAssets: Boolean(extractAssets),
    globalAssets: [],
    shots
  };
}

/**
 * 本地规则引擎：在未配置 LLM / Codex CLI 时，也可快速将分镜文本拆解为全局资产 + 分镜提示词
 */
export function decomposeStoryboardLocally(storyboardText, styleHint = '', extractAssets = true) {
  const copy = extractStoryboardCopy(storyboardText);
  const raw = copy.shotText;
  if (!raw) {
    throw new Error('请输入分镜提示词内容');
  }

  // 优先识别结构化 Markdown 分镜文档（如 Stage 1 首帧 + Stage 2 I2V）
  const structured = tryParseStructuredMarkdownStoryboard(raw, copy, styleHint, extractAssets);
  if (structured && structured.shots.length > 0) {
    return structured;
  }

  const styleMatch = raw.match(/(?:风格|画风|Style)[：:\s]*([^\n。；;]+)/i);
  const visualStyle = styleHint?.trim() || styleMatch?.[1]?.trim() || '电影级写实光影，高质感细节，自然景深';

  const assetMap = new Map();
  if (extractAssets) {
    const charMatches = [...raw.matchAll(/(?:角色|人物|主角|主体)[：:\s]*([^\n。；;]+)/gi)];
    for (const m of charMatches) {
      const name = m[1].trim().slice(0, 40);
      if (name && !assetMap.has(`char:${name}`)) {
        assetMap.set(`char:${name}`, {
          id: makeId('asset'),
          type: 'character',
          name,
          prompt: `${name}，角色设定图，正面半身与全身一致性参考，清晰面部特征与服装细节，纯净中性背景，${visualStyle}`,
          imageUrl: ''
        });
      }
    }

    const sceneMatches = [...raw.matchAll(/(?:场景|环境|地点|背景)[：:\s]*([^\n。；;]+)/gi)];
    for (const m of sceneMatches) {
      const name = m[1].trim().slice(0, 40);
      if (name && !assetMap.has(`scene:${name}`)) {
        assetMap.set(`scene:${name}`, {
          id: makeId('asset'),
          type: 'scene',
          name,
          prompt: `${name}，空镜场景概念设定图，广角构图，统一光影氛围与色彩基调，无人干扰，${visualStyle}`,
          imageUrl: ''
        });
      }
    }
  }

  const normalized = raw.replace(/^#{1,6}\s+(?=(?:分镜|镜头|Scene|Shot)\s*\d+)/gim, '');
  let blocks = normalized
    .split(/\n(?=\s*(?:【?\s*(?:分镜|镜头|镜|Scene|Shot)\s*\d+|(?:\d+\s*[.、:：)\]])))/i)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length <= 1 && !/^(?:【?\s*(?:分镜|镜头|镜|Scene|Shot)\s*\d+|\d+\s*[.、)])/i.test(normalized)) {
    const byBlank = normalized.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    if (byBlank.length > 1) {
      blocks = byBlank;
    } else {
      const byLine = normalized.split('\n').map((b) => b.trim()).filter((l) => l.length > 4);
      blocks = byLine.length > 0 ? byLine : [normalized];
    }
  }

  const shotBlocks = blocks.filter((block, idx) => {
    if (idx === 0 && blocks.length > 1 && /^#\s/.test(block)) return false;
    if (blocks.length > 1 && idx === 0 && /^(?:标题|主题|风格|画风|角色|场景)[：:]/i.test(block) && !/(?:镜头|分镜|Shot|画面|景别)/i.test(block)) {
      return false;
    }
    return true;
  });

  const finalBlocks = shotBlocks.length > 0 ? shotBlocks : blocks;

  const shots = finalBlocks.map((block, index) => {
    const numberMatch = block.match(/^\s*【?\s*(?:分镜|镜头|镜|Scene|Shot)\s*(\d+)/i) || block.match(/^(\d+)\s*[.、)]/);
    const shotNumber = Number(numberMatch?.[1]) || index + 1;
    const staticFrame = copy.staticShots.has(shotNumber) || /静态(?:帧|图|分镜|镜头)/.test(block);
    const cleanText = block
      .replace(/^\s*(?:【?\s*(?:分镜|镜头|镜|Scene|Shot)\s*\d+[\s】.:：-]*|\d+\s*[.、:：)\]]\s*)/i, '')
      .trim();

    const durMatch = cleanText.match(/(\d+(?:\.\d+)?)\s*(?:s|sec|秒)/i);
    const durationSec = durMatch ? Math.min(15, Math.max(1, Math.round(Number(durMatch[1])))) : 3;

    let cameraMotion = staticFrame ? 'static' : 'zoom_in';
    if (/(?:拉远|后拉|zoom\s*out|渐远)/i.test(cleanText)) cameraMotion = 'zoom_out';
    else if (/(?:左移|左摇|pan\s*left|向左)/i.test(cleanText)) cameraMotion = 'pan_left';
    else if (/(?:右移|右摇|pan\s*right|向右)/i.test(cleanText)) cameraMotion = 'pan_right';
    else if (/推进|慢放大|zoom\s*in/i.test(cleanText)) cameraMotion = 'zoom_in';
    else if (/(?:固定|静止|static|定格)/i.test(cleanText)) cameraMotion = 'static';

    const narrationMatch = cleanText.match(/(?:旁白|台词|字幕|解说)[：:\s]*[“"「]?([^”"」\n]+)[”"」]?/i);
    const narration = narrationMatch ? narrationMatch[1].trim() : '';

    const visualCore = cleanText
      .replace(/(?:旁白|台词|字幕|解说)[：:\s]*[“"「]?[^”"」\n]+[”"」]?/gi, '')
      .replace(/\s+/g, ' ')
      .trim() || cleanText;

    const shortTitle = visualCore.slice(0, 18) + (visualCore.length > 18 ? '…' : '');

    return {
      id: makeId('shot'),
      shotNumber,
      title: `镜头 ${index + 1} · ${shortTitle}`,
      durationSec,
      cameraMotion,
      narration: copy.narrations.get(shotNumber) || narration,
      staticCaption: copy.captions.get(shotNumber) || '',
      firstFramePrompt: `【首帧关键帧】${visualCore}。画面构图稳定清晰，主体突出，光线层次分明，无文字水印，${visualStyle}`,
      lastFramePrompt: `【尾帧状态】延续镜头 ${index + 1} 构图，${visualCore} 动作自然收尾，光影连贯一致，${visualStyle}`,
      videoMotionPrompt: copy.motions.get(shotNumber) || (staticFrame ? '' : `保持首帧主体与场景高度一致，执行平滑${motionLabel(cameraMotion)}运镜，画面主体自然微动，时长约 ${durationSec} 秒。`),
      firstFrameImageUrl: '',
      lastFrameImageUrl: ''
    };
  });

  const globalAssets = extractAssets ? Array.from(assetMap.values()) : [];
  if (extractAssets && globalAssets.length === 0 && shots.length > 0) {
    globalAssets.push({
      id: makeId('asset'),
      type: 'scene',
      name: '主视觉场景参考',
      prompt: `整体视觉基准设定图：${shots[0].firstFramePrompt.replace(/^【首帧关键帧】/, '')}`,
      imageUrl: ''
    });
  }

  return {
    projectTitle: '新建简短视频项目',
    publication: collectPublication(copy),
    visualStyle,
    engine: 'local',
    extractAssets: Boolean(extractAssets),
    globalAssets,
    shots
  };
}

function motionLabel(motion) {
  switch (motion) {
    case 'zoom_in': return '缓慢推进';
    case 'zoom_out': return '缓慢拉远';
    case 'pan_left': return '向左平移';
    case 'pan_right': return '向右平移';
    default: return '稳定固定';
  }
}

/**
 * 调用 OpenAI 兼容 Chat Completions 接口，使用大模型智能拆解分镜与资产提示词
 */
export async function decomposeStoryboardWithLLM({
  storyboardPrompt,
  styleHint = '',
  extractAssets = true,
  baseUrl,
  model,
  apiKey
}) {
  if (!baseUrl || !model || !apiKey) {
    throw new Error('请先在模型配置中填写分镜拆解所需的 API URL、模型名称和 API Key');
  }

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const assetRule = extractAssets
    ? ''
    : '本次 globalAssets 返回空数组，发布文案、分镜和画面文案照常提取。\n\n';
  const userContent = `${assetRule}${
    styleHint?.trim() ? `期望视觉风格：${styleHint.trim()}\n\n` : ''
  }分镜提示词：\n${storyboardPrompt}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey.trim()}`
    },
    body: JSON.stringify({
      model: model.trim(),
      temperature: 0.3,
      messages: [
        { role: 'system', content: STORYBOARD_SYSTEM_PROMPT },
        { role: 'user', content: userContent }
      ]
    })
  });

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`分镜拆解 API 返回错误 (${resp.status}): ${text.slice(0, 300)}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`无法解析接口响应：${text.slice(0, 200)}`);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('模型未返回有效文本内容');
  }

  const parsed = parseJsonFromText(content);
  return normalizeParsedStoryboard(parsed, { engine: 'llm', storyboardPrompt, styleHint, extractAssets });
}

function splitCliArgs(raw) {
  if (!raw || !raw.trim()) return [];
  const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
}

/**
 * 调用本机 Codex CLI (`codex exec`) 非交互式拆解分镜与资产提示词
 */
export async function decomposeStoryboardWithCodex({
  storyboardPrompt,
  styleHint = '',
  extractAssets = true,
  codexConfig = {},
  outputsDir
}) {
  const codexBin = await findCodexPath(codexConfig.commandPath);
  if (!codexBin) {
    throw new Error(
      `未找到 Codex CLI 可执行文件（配置路径：${codexConfig.commandPath || 'codex'}），请确认已安装 codex 或在「模型配置」中指定完整路径`
    );
  }

  const jobId = `codex_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const tempDir = path.join(outputsDir, 'tmp', jobId);
  await fs.mkdir(tempDir, { recursive: true });

  const outPath = path.join(tempDir, 'last_message.txt');

  // 在空临时目录执行，避免 Codex 扫描项目文件；默认使用 low 推理强度显著提速
  const args = [
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '-s', 'read-only',
    '-C', tempDir,
    '--color', 'never',
    '-o', outPath
  ];

  const extraArgsList = splitCliArgs(codexConfig.extraArgs || '');
  const hasReasoningOverride = extraArgsList.some((a) => a.includes('model_reasoning_effort'));
  if (!hasReasoningOverride) {
    args.push('-c', 'model_reasoning_effort="low"');
  }

  if (codexConfig.model && codexConfig.model.trim()) {
    args.push('-m', codexConfig.model.trim());
  }
  if (codexConfig.profile && codexConfig.profile.trim()) {
    args.push('-p', codexConfig.profile.trim());
  }
  if (extraArgsList.length > 0) {
    args.push(...extraArgsList);
  }
  args.push('-');

  const assetRule = extractAssets
    ? ''
    : '本次 globalAssets 返回空数组，发布文案、分镜和画面文案照常提取。\n\n';
  const fullPrompt = `${STORYBOARD_SYSTEM_PROMPT}\n\n${assetRule}${
    styleHint?.trim() ? `期望视觉风格：${styleHint.trim()}\n\n` : ''
  }执行约束：不要调用任何工具、不要执行 shell 命令或读取本地文件，直接一步输出纯 JSON 对象。\n\n待拆解的分镜提示词如下：\n${storyboardPrompt}`;

  const timeoutSec = Math.min(600, Math.max(15, Number(codexConfig.timeoutSec) || 180));

  try {
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      const child = spawn(codexBin, args, {
        cwd: tempDir,
        env: getAugmentedEnv(),
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let outBuf = '';
      let errBuf = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          const tail = (errBuf || outBuf).trim().slice(-280);
          reject(
            new Error(
              `Codex CLI 执行超时（超过 ${timeoutSec} 秒）${tail ? `。最后输出：${tail}` : '（可尝试在模型配置中指定更快的模型或切换为「本地规则拆解」）'}`
            )
          );
        }
      }, timeoutSec * 1000);

      child.stdout.on('data', (chunk) => {
        outBuf += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        errBuf += str;
        if (str.trim()) {
          console.log('[Codex CLI]', str.trim().slice(0, 200));
        }
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 Codex CLI 失败：${err.message}`));
        }
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          const detail = (errBuf || outBuf).trim().slice(-400);
          reject(new Error(`Codex CLI 退出异常 (code ${code}): ${detail || '未知错误'}`));
        } else {
          resolve({ stdout: outBuf, stderr: errBuf });
        }
      });

      child.stdin.write(fullPrompt, 'utf8');
      child.stdin.end();
    });

    let messageText = '';
    try {
      messageText = await fs.readFile(outPath, 'utf8');
    } catch {
      messageText = stdout;
    }

    if (!messageText.trim()) {
      throw new Error(`Codex CLI 未返回结果：${stderr.slice(-300)}`);
    }

    const parsed = parseJsonFromText(messageText);
    return normalizeParsedStoryboard(parsed, { engine: 'codex', storyboardPrompt, styleHint, extractAssets });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
