/**
 * V2 Cloud Sync & Access-Passcode Worker (Cloudflare Workers + D1 + Static Assets)
 * - Serves static PWA from ../web via env.ASSETS
 * - Provides lightweight sync-code cloud backup (GET/PUT /api/sync/:code)
 * - Provides anonymized high-error-rate stats (POST /api/stats/event, GET /api/stats/hardest)
 * - Requires ACCESS_PASSCODE for shared sync and stats
 */

const SYNC_CODE_RE = /^[A-Za-z0-9_-]{4,32}$/;
const BANK_RE = /^[A-Za-z0-9_-]{1,16}$/;
const QID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_STATE_BYTES = 2 * 1024 * 1024;

function corsHeaders(env) {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (env.ALLOW_ORIGIN && /^https?:\/\/[^/*\s]+$/.test(env.ALLOW_ORIGIN)) {
    headers['Access-Control-Allow-Origin'] = env.ALLOW_ORIGIN;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Access-Passcode';
  }
  return headers;
}

function jsonResponse(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(env),
    },
  });
}

function safeEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) {
    diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  }
  return diff === 0;
}

function checkPasscode(request, env) {
  const provided = request.headers.get('X-Access-Passcode') || '';
  return Boolean(env.ACCESS_PASSCODE) && safeEqual(provided, env.ACCESS_PASSCODE);
}

async function readObject(request, env) {
  const error = (status, message) => jsonResponse({ ok: false, error: message }, status, env);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) {
    return error(415, '需要 application/json 格式');
  }
  if (!request.body) return error(400, '缺少请求内容');
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let raw = '';
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > MAX_STATE_BYTES) return error(413, '数据超过 2MB 上限');
      raw += decoder.decode(chunk, { stream: true });
    }
    const body = JSON.parse(raw + decoder.decode());
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return error(400, '需要 JSON 对象');
    }
    return body;
  } catch {
    return error(400, '无效 JSON');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin && origin !== corsHeaders(env)['Access-Control-Allow-Origin']) {
      return jsonResponse({ ok: false, error: '不允许该来源' }, 403, env);
    }

    if (pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(env) });
      }

      if (pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse(
          {
            ok: Boolean(env.ACCESS_PASSCODE && env.DB),
            mode: 'v2-cloud',
            passcode_required: Boolean(env.ACCESS_PASSCODE),
            db_ready: Boolean(env.DB),
          },
          200,
          env
        );
      }

      if (!env.ACCESS_PASSCODE) {
        return jsonResponse({ ok: false, error: '未配置访问口令，同步和统计已关闭' }, 503, env);
      }

      if (pathname === '/api/auth/verify' && request.method === 'POST') {
        const body = await readObject(request, env);
        if (body instanceof Response) return body;
        if (typeof body.passcode === 'string' && safeEqual(body.passcode, env.ACCESS_PASSCODE)) {
          return jsonResponse({ ok: true }, 200, env);
        }
        return jsonResponse({ ok: false, error: '访问口令不正确' }, 401, env);
      }

      if (!checkPasscode(request, env)) {
        return jsonResponse({ ok: false, error: '需要有效的访问口令' }, 401, env);
      }

      if (!env.DB) {
        return jsonResponse({ ok: false, error: '云端数据库未绑定' }, 503, env);
      }

      const syncMatch = pathname.match(/^\/api\/sync\/([^/]+)$/);
      if (syncMatch) {
        const code = syncMatch[1];
        if (!SYNC_CODE_RE.test(code)) {
          return jsonResponse({ ok: false, error: '同步码需为 4–32 位字母、数字、下划线或连字符' }, 400, env);
        }

        if (request.method === 'GET') {
          const row = await env.DB.prepare(
            'SELECT state_json, updated_at FROM sync_profiles WHERE sync_code = ?'
          )
            .bind(code)
            .first();
          if (!row) {
            return jsonResponse({ ok: true, found: false, updated_at: 0, state: null }, 200, env);
          }
          return jsonResponse(
            {
              ok: true,
              found: true,
              updated_at: row.updated_at,
              state: JSON.parse(row.state_json),
            },
            200,
            env
          );
        }

        if (request.method === 'PUT') {
          const body = await readObject(request, env);
          if (body instanceof Response) return body;
          if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
            return jsonResponse({ ok: false, error: '缺少 state 对象' }, 400, env);
          }
          const now = Date.now();
          let stateJson;
          try {
            stateJson = JSON.stringify(body.state);
          } catch {
            return jsonResponse({ ok: false, error: '无效同步数据' }, 400, env);
          }
          await env.DB.prepare(
            `INSERT INTO sync_profiles (sync_code, state_json, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(sync_code) DO UPDATE SET
               state_json = excluded.state_json,
               updated_at = excluded.updated_at`
          )
            .bind(code, stateJson, now)
            .run();
          return jsonResponse({ ok: true, updated_at: now }, 200, env);
        }
      }

      if (pathname === '/api/stats/event' && request.method === 'POST') {
        const body = await readObject(request, env);
        if (body instanceof Response) return body;
        const { bank, correct: isCorrect } = body;
        const qid = Number.isInteger(body.qid) ? String(body.qid) : body.qid;
        if (typeof bank !== 'string' || !BANK_RE.test(bank)
            || typeof qid !== 'string' || !QID_RE.test(qid) || typeof isCorrect !== 'boolean') {
          return jsonResponse({ ok: false, error: '无效题库、题号或答题结果' }, 400, env);
        }
        const now = Date.now();
        await env.DB.prepare(
          `INSERT INTO question_stats (bank, qid, attempts, wrongs, updated_at)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(bank, qid) DO UPDATE SET
             attempts = attempts + 1,
             wrongs = wrongs + excluded.wrongs,
             updated_at = excluded.updated_at`
        )
          .bind(bank, qid, isCorrect ? 0 : 1, now)
          .run();
        return jsonResponse({ ok: true }, 200, env);
      }

      if (pathname === '/api/stats/hardest' && request.method === 'GET') {
        const bank = url.searchParams.get('bank') || 'C2';
        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
        if (!BANK_RE.test(bank)) {
          return jsonResponse({ ok: false, error: '无效题库标识' }, 400, env);
        }
        const res = await env.DB.prepare(
          `SELECT qid, attempts, wrongs,
                  ROUND(CAST(wrongs AS REAL) / attempts, 4) AS wrong_rate
           FROM question_stats
           WHERE bank = ? AND attempts >= 1 AND wrongs >= 1
           ORDER BY wrong_rate DESC, wrongs DESC, qid ASC
           LIMIT ?`
        )
          .bind(bank, limit)
          .all();
        return jsonResponse({ ok: true, bank, items: res.results || [] }, 200, env);
      }

      return jsonResponse({ ok: false, error: '未找到接口' }, 404, env);
    }

    if (pathname.startsWith('/banks/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(env) });
      }
      if (env.ACCESS_PASSCODE && !checkPasscode(request, env)) {
        return jsonResponse({ ok: false, error: '需要有效的访问口令才能读取题库' }, 401, env);
      }
      if (env.ASSETS) {
        const assetResp = await env.ASSETS.fetch(request);
        const headers = new Headers(assetResp.headers);
        for (const [key, value] of Object.entries(corsHeaders(env))) headers.set(key, value);
        headers.set('Cache-Control', env.ACCESS_PASSCODE ? 'private, no-store' : 'public, max-age=300');
        return new Response(assetResp.body, { status: assetResp.status, headers });
      }
      return new Response('Static assets binding not configured', { status: 404 });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Static assets binding not configured', { status: 404 });
  },
};
