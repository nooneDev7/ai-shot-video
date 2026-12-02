import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PLAIN_TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.srt',
  '.vtt',
  '.yaml',
  '.yml',
  '.xml',
  '.log'
]);

const TEXTUTIL_EXTS = new Set(['.docx', '.doc', '.rtf', '.odt', '.html', '.htm']);

/**
 * 解析上传的分镜脚本文件（支持纯文本以及 macOS textutil 支持的 docx/doc/rtf/odt/html）
 */
export async function parseUploadedScriptFile({ filename = 'script.txt', base64 = '', outputsDir }) {
  if (!base64 || typeof base64 !== 'string') {
    throw new Error('上传的文件内容为空');
  }

  const cleanName = path.basename(String(filename || 'script.txt'));
  const ext = path.extname(cleanName).toLowerCase();
  const buffer = Buffer.from(base64, 'base64');

  if (buffer.length === 0) {
    throw new Error('上传的文件为空');
  }
  if (buffer.length > 10 * 1024 * 1024) {
    throw new Error('文件大小不能超过 10MB');
  }

  let text = '';

  if (PLAIN_TEXT_EXTS.has(ext) || !ext) {
    text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  } else if (TEXTUTIL_EXTS.has(ext)) {
    const tempDir = path.join(outputsDir, 'tmp', `script_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
    await fs.mkdir(tempDir, { recursive: true });
    const tempFile = path.join(tempDir, `input${ext}`);
    try {
      await fs.writeFile(tempFile, buffer);
      const { stdout } = await execFileAsync('/usr/bin/textutil', ['-convert', 'txt', '-stdout', tempFile], {
        maxBuffer: 10 * 1024 * 1024,
        timeout: 15000
      });
      text = stdout;
    } catch (err) {
      throw new Error(`解析 ${ext} 文件失败：${err.message}`);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  } else {
    throw new Error(
      `暂不支持 ${ext || '该'} 格式，请上传 .txt / .md / .docx / .doc / .rtf / .json / .csv / .srt 等文件`
    );
  }

  const trimmed = text.replace(/\r\n/g, '\n').trim();
  if (!trimmed) {
    throw new Error('文件中未提取到有效文本内容');
  }

  return {
    filename: cleanName,
    text: trimmed,
    charCount: trimmed.length
  };
}
