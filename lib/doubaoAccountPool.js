import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function getAugmentedEnv() {
  const nodeBinDir = path.dirname(process.execPath);
  const extraPaths = [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin'];
  const currentPath = process.env.PATH || '';
  const merged = [...new Set([...extraPaths, ...currentPath.split(':').filter(Boolean)])].join(':');
  return { ...process.env, PATH: merged };
}

/**
 * 豆包 CLI 账号会话管理（使用系统真实 HOME 与 macOS 钥匙串，支持一键退出并扫码切换账号）
 */
export class DoubaoAccountPool {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.accountsFile = path.join(dataDir, 'doubao_accounts.json');
    this.activeLoginProc = null;
    this.loginState = { status: 'idle', message: '', updatedAt: '' };
  }

  setLoginState(status, message) {
    this.loginState = {
      status,
      message: message || '',
      updatedAt: new Date().toISOString()
    };
  }

  async getLoginStatus() {
    const pool = await this.load();
    return {
      loginState: this.loginState,
      pool
    };
  }

  async load() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.accountsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.accounts) && parsed.accounts.length > 0) {
        // 确保所有账号都使用系统真实 HOME，避免 macOS 钥匙串 auth_unavailable 报错
        const active = parsed.accounts.find((a) => a.id === 'default') || parsed.accounts[0];
        active.id = 'default';
        active.homeDir = '';
        return {
          activeAccountId: 'default',
          autoSwitch: false,
          accounts: [active]
        };
      }
    } catch {
      // initialize default
    }

    const initial = {
      activeAccountId: 'default',
      autoSwitch: false,
      accounts: [
        {
          id: 'default',
          name: '当前豆包 CLI 账号',
          homeDir: '',
          status: 'ready',
          quotaResetHint: '',
          lastCheckedAt: ''
        }
      ]
    };
    await this.save(initial);
    return initial;
  }

  async save(poolData) {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.accountsFile, JSON.stringify(poolData, null, 2), 'utf8');
  }

  async addAccount({ name }) {
    const data = await this.load();
    const cleanName = String(name || '').trim();
    if (cleanName && data.accounts[0]) {
      data.accounts[0].name = cleanName;
      await this.save(data);
    }
    return { account: data.accounts[0], pool: data };
  }

  async removeAccount() {
    throw new Error('豆包 CLI 依赖系统钥匙串，仅支持对当前会话进行扫码切号');
  }

  async setActiveAccount() {
    const data = await this.load();
    return { pool: data };
  }

  async setAutoSwitch() {
    const data = await this.load();
    data.autoSwitch = false;
    await this.save(data);
    return { pool: data };
  }

  async markAccountStatus(accountId, status, quotaResetHint = '') {
    const data = await this.load();
    const acc = data.accounts[0];
    if (!acc) return data;
    acc.status = status;
    if (quotaResetHint !== undefined) acc.quotaResetHint = quotaResetHint;
    acc.lastCheckedAt = new Date().toISOString();
    await this.save(data);
    return data;
  }

  async resetAllQuotaFlags() {
    const data = await this.load();
    for (const acc of data.accounts) {
      acc.status = 'ready';
      acc.quotaResetHint = '';
    }
    await this.save(data);
    return { pool: data };
  }

  async checkAuthStatus(accountId, doubaoBin) {
    const data = await this.load();
    const acc = data.accounts[0];
    const env = getAugmentedEnv();
    try {
      const { stdout, stderr } = await execFileAsync(doubaoBin, ['auth', 'status', '--verify'], {
        env,
        timeout: 15000
      });
      const text = `${stdout}\n${stderr}`.trim();
      const loggedIn = !/未登录|not logged|logged out|失效|expired/i.test(text);
      acc.status = loggedIn ? 'ready' : 'logged_out';
      if (loggedIn) acc.quotaResetHint = '';
      acc.lastCheckedAt = new Date().toISOString();
      await this.save(data);
      return { loggedIn, detail: text, pool: data };
    } catch (err) {
      const text = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
      acc.status = 'logged_out';
      acc.lastCheckedAt = new Date().toISOString();
      await this.save(data);
      return { loggedIn: false, detail: text.slice(0, 300), pool: data };
    }
  }

  /**
   * 使用系统真实 HOME 触发 `doubao logout`（可选）+ `doubao login --qr=png`，返回二维码 PNG 供网页扫码切号
   */
  async startQrLogin(accountId, doubaoBin, { logoutFirst = false } = {}) {
    if (this.activeLoginProc) {
      try { this.activeLoginProc.kill('SIGTERM'); } catch {}
      this.activeLoginProc = null;
    }

    this.setLoginState('waiting', '正在拉取登录二维码…');

    const env = getAugmentedEnv();
    if (logoutFirst) {
      try {
        await execFileAsync(doubaoBin, ['logout'], { env, timeout: 15000 });
      } catch {
        // ignore if already logged out
      }
    }

    return await new Promise((resolve, reject) => {
      const child = spawn(doubaoBin, ['login', '--qr=png'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this.activeLoginProc = child;

      let buf = '';
      let resolved = false;

      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.setLoginState('failed', '等待豆包登录二维码超时，请重试');
          reject(new Error(`等待豆包登录二维码超时。输出：${buf.trim().slice(-250)}`));
        }
      }, 25000);

      const handleChunk = (chunk) => {
        const s = chunk.toString('utf8');
        buf += s;
        if (/已扫码|请在手机|确认登录|scanned|confirm/i.test(s)) {
          this.setLoginState('waiting', '已扫码，请在手机豆包 App 上点击确认登录…');
        }
        if (!resolved) {
          const pngMatch = buf.match(/(\/[^\s"'<>`]+?\.png)/i);
          if (pngMatch) {
            resolved = true;
            clearTimeout(timer);
            this.setLoginState('waiting', '等待手机豆包 App 扫码确认…');
            resolve({
              accountId: 'default',
              qrImagePath: pngMatch[1],
              qrImageUrl: `/api/media?path=${encodeURIComponent(pngMatch[1])}`,
              message: '请打开手机豆包 App（切到你要用的账号）扫描上方二维码，确认登录后页面将自动回调刷新'
            });
          } else if (/已登录|already logged/i.test(buf)) {
            resolved = true;
            clearTimeout(timer);
            this.setLoginState('success', '当前已登录，如需切换其他号请点「🔄 换号重登」');
            resolve({
              accountId: 'default',
              qrImagePath: '',
              qrImageUrl: '',
              alreadyLoggedIn: true,
              message: '当前已登录，如需切换其他号请点「🔄 换号重登」'
            });
          }
        }
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);
      child.on('error', (err) => {
        if (this.activeLoginProc === child) {
          this.activeLoginProc = null;
          this.setLoginState('failed', `启动 doubao login 失败：${err.message}`);
        }
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          reject(new Error(`启动 doubao login 失败：${err.message}`));
        }
      });
      child.on('close', async (code) => {
        const isCurrent = this.activeLoginProc === child;
        if (isCurrent) this.activeLoginProc = null;
        if (code === 0) {
          await this.markAccountStatus('default', 'ready', '').catch(() => {});
          if (isCurrent) {
            this.setLoginState('success', '扫码登录成功，新账号已就绪！');
          }
        } else if (isCurrent) {
          const detail = buf.trim().slice(-150);
          this.setLoginState('failed', `扫码登录未完成或已过期 (code ${code})${detail ? `：${detail}` : ''}`);
        }
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          if (code === 0) {
            resolve({
              accountId: 'default',
              qrImagePath: '',
              qrImageUrl: '',
              alreadyLoggedIn: true,
              message: buf.trim() || '登录已完成'
            });
          } else {
            reject(new Error(`doubao login 退出 (code ${code})：${buf.trim().slice(-300)}`));
          }
        }
      });
    });
  }

  async getCandidateOrder() {
    const data = await this.load();
    return { autoSwitch: false, candidates: data.accounts.slice(0, 1) };
  }
}

export async function prepareProfileHome() {
  // no-op: 豆包 CLI 统一使用系统真实 HOME 以访问 macOS 钥匙串
}
