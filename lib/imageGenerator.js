import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export function expandUserPath(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

/**
 * 调用 OpenAI 兼容图像生成接口（如 https://api.kunrouai.com/v1 + gpt-image-2）
 * 支持返回 b64_json 或远程 url，并自动落盘保存到默认 outputs/images 或用户指定的目录
 */
export async function generateImage({
  prompt,
  baseUrl,
  model,
  apiKey,
  size = '1024x1536',
  quality = 'auto',
  outputsDir,
  saveDir = '',
  category = 'images',
  prefix = 'frame'
}) {
  if (!prompt || !prompt.trim()) {
    throw new Error('图像提示词不能为空');
  }
  if (!baseUrl || !model || !apiKey) {
    throw new Error('请先在「模型配置」中填写生图 API URL、模型名称与 API Key');
  }

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/images/generations`;

  const payload = {
    model: model.trim(),
    prompt: prompt.trim(),
    n: 1
  };

  if (size && size !== 'auto') {
    payload.size = size;
  }
  if (quality && quality !== 'auto') {
    payload.quality = quality;
  }

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey.trim()}`
    },
    body: JSON.stringify(payload)
  });

  const rawText = await resp.text();
  if (!resp.ok) {
    let errDetail = rawText.slice(0, 400);
    try {
      const errJson = JSON.parse(rawText);
      errDetail = errJson?.error?.message || errJson?.message || errDetail;
    } catch {
      // keep rawText
    }
    throw new Error(`生图接口返回错误 (${resp.status}): ${errDetail}`);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`生图接口返回非 JSON 内容: ${rawText.slice(0, 200)}`);
  }

  const item = Array.isArray(data?.data) ? data.data[0] : data;
  if (!item) {
    throw new Error('生图接口未返回有效图片数据');
  }

  const safeCategory = ['assets', 'frames', 'images'].includes(category) ? category : 'images';
  const customRoot = expandUserPath(saveDir);
  const targetDir = customRoot ? path.join(customRoot, safeCategory) : path.join(outputsDir, 'images');
  await fs.mkdir(targetDir, { recursive: true });

  const safePrefix = String(prefix || 'frame').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'frame';
  const fileId = `${Date.now()}_${safePrefix}_${crypto.randomBytes(3).toString('hex')}`;

  let buffer;
  let ext = 'png';

  if (item.b64_json) {
    buffer = Buffer.from(item.b64_json, 'base64');
  } else if (item.url) {
    const imgResp = await fetch(item.url);
    if (!imgResp.ok) {
      throw new Error(`下载生成图片失败 (${imgResp.status})`);
    }
    const contentType = imgResp.headers.get('content-type') || '';
    if (contentType.includes('jpeg') || contentType.includes('jpg')) ext = 'jpg';
    else if (contentType.includes('webp')) ext = 'webp';

    const arrayBuf = await imgResp.arrayBuffer();
    buffer = Buffer.from(arrayBuf);
  } else {
    throw new Error('接口响应中未包含 b64_json 或 url 字段');
  }

  const filename = `${fileId}.${ext}`;
  const fullPath = path.join(targetDir, filename);
  await fs.writeFile(fullPath, buffer);

  const imageUrl = customRoot
    ? `/api/media?path=${encodeURIComponent(fullPath)}`
    : `/outputs/images/${filename}`;

  return {
    filename,
    localPath: fullPath,
    imageUrl,
    revisedPrompt: item.revised_prompt || ''
  };
}
