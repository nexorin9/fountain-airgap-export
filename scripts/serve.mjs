#!/usr/bin/env node
/**
 * fountain-airgap-export · 离线静态服务
 *
 * 暴露 src/app/dist（Vite 构建产物）作为前端 SPA；附 /health 与 /ready 两个探针；
 * 不承载业务 payload，浏览器侧通过 QR 帧流拿到数据。
 *
 * 配置优先级：process.env > config.yaml > 脚本内默认值
 *
 * 用法：
 *   PORT=8443 HTTPS_KEY=... HTTPS_CERT=... node scripts/serve.mjs
 *   curl -sS http://127.0.0.1:8443/health
 *   curl -sS http://127.0.0.1:8443/ready
 */

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- 极简 YAML 解析（仅顶层 key:value / 嵌套两层的扁平场景） ----------
function parseSimpleYaml(text) {
  const root = {};
  const stack = [{ indent: -1, obj: root }];
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.replace(/^\s+/, (m) => m).replace(/\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const indentMatch = raw.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1].length : 0;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const m = raw.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (val === '') {
      // 嵌套对象
      const newObj = {};
      stack[stack.length - 1].obj[key] = newObj;
      stack.push({ indent, obj: newObj });
    } else if (/^"[^"]*"$/.test(val) || /^'[^']*'$/.test(val)) {
      val = val.slice(1, -1);
      stack[stack.length - 1].obj[key] = val;
    } else if (val === 'true') {
      stack[stack.length - 1].obj[key] = true;
    } else if (val === 'false') {
      stack[stack.length - 1].obj[key] = false;
    } else if (/^-?\d+$/.test(val)) {
      stack[stack.length - 1].obj[key] = parseInt(val, 10);
    } else {
      stack[stack.length - 1].obj[key] = val;
    }
  }
  return root;
}

// ---------- 配置加载 ----------
function loadYamlConfig(path) {
  if (!existsSync(path)) return {};
  const txt = readFileSync(path, 'utf8');
  return parseSimpleYaml(txt);
}

// 用直接命名映射把环境变量覆盖到嵌套配置上
function applyEnvOverrides(cfg, env = process.env) {
  const map = {
    PORT: { path: ['server', 'port'], parse: (v) => parseInt(v, 10) },
    HTTPS_KEY: { path: ['server', 'https', 'key'], parse: (v) => v },
    HTTPS_CERT: { path: ['server', 'https', 'cert'], parse: (v) => v },
    SAMPLES_DIR: { path: ['paths', 'samples_dir'], parse: (v) => v },
    TEMPLATE_DIR: { path: ['paths', 'template_dir'], parse: (v) => v },
    DIST_DIR: { path: ['paths', 'dist_dir'], parse: (v) => v },
    MAX_BLOCK_LEN: { path: ['limits', 'max_block_len'], parse: (v) => parseInt(v, 10) },
    MAX_FPS: { path: ['limits', 'max_fps'], parse: (v) => parseInt(v, 10) },
    MAX_PAYLOAD_BYTES: { path: ['limits', 'max_payload_bytes'], parse: (v) => parseInt(v, 10) },
    DROP_TOLERANCE: { path: ['limits', 'drop_tolerance'], parse: (v) => parseFloat(v) },
  };
  const out = JSON.parse(JSON.stringify(cfg));
  for (const [envKey, spec] of Object.entries(map)) {
    if (env[envKey] === undefined) continue;
    const val = spec.parse(env[envKey]);
    let cur = out;
    for (let i = 0; i < spec.path.length - 1; i++) {
      const k = spec.path[i];
      if (cur[k] === undefined || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    cur[spec.path[spec.path.length - 1]] = val;
  }
  return out;
}

// ---------- 静态文件 MIME ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
};

// ---------- 路径安全：禁止越出 distDir ----------
function safeJoin(distDir, relPath) {
  const norm = normalize(relPath).replace(/^[/\\]+/, '');
  const full = resolve(distDir, norm);
  const distNorm = resolve(distDir) + sep;
  if (!full.startsWith(distNorm) && full !== resolve(distDir)) {
    return null;
  }
  return full;
}

// ---------- /ready 探针 ----------
async function checkReady(cfg, projectRoot) {
  const samplesAbs = resolve(projectRoot, cfg.paths.samples_dir);
  let binCount = 0;
  let manifestCount = 0;
  try {
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(samplesAbs, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (e.name.endsWith('.bin')) binCount++;
      if (e.name.endsWith('.manifest.json')) manifestCount++;
    }
  } catch {
    return { ready: false, reason: `samples_dir 不存在或不可读: ${samplesAbs}` };
  }
  const requireBin = cfg.probes?.require_sample_bin !== false;
  const requireManifest = cfg.probes?.require_sample_manifest !== false;
  if (requireBin && binCount === 0) {
    return { ready: false, reason: 'samples_dir 下未发现 .bin 样例（请先 npm run fixtures）' };
  }
  if (requireManifest && manifestCount === 0) {
    return { ready: false, reason: 'samples_dir 下未发现 .manifest.json（请先 npm run fixtures）' };
  }
  return { ready: true, samples: { binCount, manifestCount } };
}

// ---------- 主入口 ----------
const __filename = fileURLToPath(import.meta.url);
const __dirname = resolve(__filename, '..');
const projectRoot = resolve(__dirname, '..');

const yamlCfg = loadYamlConfig(resolve(projectRoot, 'config.yaml'));
const cfg = applyEnvOverrides(yamlCfg, process.env);

const PORT = cfg.server?.port ?? 8443;
const httpsKeyPath = cfg.server?.https?.key;
const httpsCertPath = cfg.server?.https?.cert;
const distDir = resolve(projectRoot, cfg.paths.dist_dir ?? 'src/app/dist');

const useHttps = Boolean(httpsKeyPath && httpsCertPath);
let server;
if (useHttps) {
  try {
    const key = readFileSync(resolve(projectRoot, httpsKeyPath));
    const cert = readFileSync(resolve(projectRoot, httpsCertPath));
    server = createHttpsServer({ key, cert }, (req, res) => handle(req, res));
    console.log(`[serve] HTTPS mode (key=${httpsKeyPath}, cert=${httpsCertPath})`);
  } catch (err) {
    console.error(`[serve] 证书读取失败，回退 HTTP: ${err.message}`);
    server = createHttpServer((req, res) => handle(req, res));
  }
} else {
  server = createHttpServer((req, res) => handle(req, res));
  console.log('[serve] HTTP mode（无 HTTPS 证书；浏览器摄像头权限需 HTTPS 才可授权）');
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  // 探针路由
  if (pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ status: 'ok', ts: new Date().toISOString() }));
    return;
  }
  if (pathname === '/ready') {
    const verdict = await checkReady(cfg, projectRoot);
    if (verdict.ready) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ status: 'ready', ...verdict }));
    } else {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ status: 'not_ready', reason: verdict.reason }));
    }
    return;
  }

  // 静态资源（限定在 distDir 内，避免越出）
  let target = safeJoin(distDir, pathname === '/' ? '/index.html' : pathname);
  if (!target) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }
  try {
    const st = await stat(target);
    if (st.isDirectory()) {
      target = join(target, 'index.html');
      const st2 = await stat(target).catch(() => null);
      if (!st2) {
        // SPA 路由：fallback 到 dist/index.html
        target = join(distDir, 'index.html');
      }
    }
  } catch {
    // 文件不存在 → SPA fallback
    target = join(distDir, 'index.html');
  }

  try {
    const data = await readFile(target);
    const ext = extname(target).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'content-type': type,
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(data);
  } catch (err) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}

server.listen(PORT, () => {
  console.log(`[serve] fountain-airgap-export listening on ${useHttps ? 'https' : 'http'}://0.0.0.0:${PORT}`);
  console.log(`[serve] distDir = ${distDir}`);
  console.log(`[serve] probes: /health, /ready`);
});

process.on('SIGINT', () => {
  console.log('\n[serve] SIGINT, shutting down');
  server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  console.log('\n[serve] SIGTERM, shutting down');
  server.close(() => process.exit(0));
});