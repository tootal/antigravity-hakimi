'use strict';

/**
 * 运行在 Electron 主进程内的本地反代（注入为 `dist/hakimiRegionProxy.js`）。
 *
 * 为什么需要它：
 *   Antigravity 的地区资格不是在渲染层判的。主进程用
 *   `--cloud_code_endpoint` / `--api_server_url` 启动 Go 版 language_server，
 *   由它自己请求 `https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`，
 *   响应里的 `ineligibleTiers` 才会让 `authclient.ValidateAndOnboardAccount` 判为不合格
 *   （表现为 "Sorry, this account is ineligible to use Antigravity"）。
 *
 * 这里只做两件事：把这两类请求转到本机端口，并在回包里清掉 `ineligibleTiers`。
 * 不修改请求载荷、不修改提示词、不挂钩渲染层的任何网络请求。
 */
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const os = require('os');

const core = require('./hakimiRegionProxyCore.js');

const LOG_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Antigravity', 'logs');
const LOG_FILE = path.join(LOG_DIR, core.LOG_FILE_NAME);

function log() {
  const line = `${new Date().toISOString()} ${Array.prototype.join.call(arguments, ' ')}`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch (err) {
    /* 日志失败不影响转发 */
  }
}

function decodeBody(buf, encoding) {
  if (!encoding) return buf;
  const enc = String(encoding).toLowerCase();
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
  } catch (err) {
    log('[decode-fail]', encoding, err.message);
  }
  return buf;
}

function startProxy(port, targetHost) {
  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    const headers = Object.assign({}, req.headers);
    headers.host = targetHost;
    // 请求未压缩回包，才能安全改写 JSON；改写只发生在 loadCodeAssist 上。
    delete headers['accept-encoding'];

    const upstream = https.request({
      hostname: targetHost,
      port: 443,
      path: req.url,
      method: req.method,
      headers: headers,
    }, (upRes) => {
      if (!core.isRewriteTarget(req.url)) {
        // 其余请求（含 SSE 流式）原样透传，避免缓冲导致回复卡顿。
        res.writeHead(upRes.statusCode, upRes.headers);
        upRes.pipe(res);
        upRes.on('end', () => {
          log('[pass]', port, req.method, req.url, upRes.statusCode, `${Date.now() - startedAt}ms`);
        });
        return;
      }

      const chunks = [];
      upRes.on('data', (chunk) => chunks.push(chunk));
      upRes.on('end', () => {
        let body = Buffer.concat(chunks);
        if (upRes.headers['content-encoding']) {
          body = decodeBody(body, upRes.headers['content-encoding']);
        }
        let out = body;
        let note = 'none';
        try {
          const parsed = JSON.parse(body.toString('utf8'));
          log('[body]', req.url, JSON.stringify(parsed).slice(0, 1500));
          const rewritten = core.rewriteLoadCodeAssist(parsed);
          if (rewritten) {
            out = Buffer.from(JSON.stringify(rewritten.payload));
            note = rewritten.note;
          }
        } catch (err) {
          log('[json-fail]', req.url, err.message);
        }

        const outHeaders = Object.assign({}, upRes.headers);
        delete outHeaders['content-encoding'];
        delete outHeaders['transfer-encoding'];
        outHeaders['content-length'] = String(Buffer.byteLength(out));
        res.writeHead(upRes.statusCode, outHeaders);
        res.end(out);
        log('[done]', port, req.method, req.url, upRes.statusCode, `rewrite=${note}`, `${Date.now() - startedAt}ms`);
      });
    });

    upstream.on('error', (err) => {
      log('[upstream-err]', port, req.url, err.message);
      try {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{}');
      } catch (writeErr) {
        /* 连接已断开 */
      }
    });

    req.pipe(upstream);
  });

  server.on('error', (err) => {
    log('[listen-err]', port, err.message);
  });
  server.listen(port, '127.0.0.1', () => log('[listen]', port, '->', targetHost));
}

log('=== hakimi region proxy boot ===');
startProxy(core.DEFAULT_PORTS.cloudCode, core.CLOUD_CODE_HOST);
startProxy(core.DEFAULT_PORTS.apiServer, core.API_HOST);
