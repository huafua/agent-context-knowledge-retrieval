import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import url, { fileURLToPath } from 'node:url';
import { WebServer } from './web-server.js';
import { renderDocumentationPage } from './markdown-renderer.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES_PATH = path.resolve(ROOT_DIR, 'data/sources.json');
const CALL_LOGS_PATH = path.resolve(ROOT_DIR, 'data/source-call-logs.json');
const API_KEYS_PATH = path.resolve(ROOT_DIR, 'data/api-keys.json');
const ADMIN_PATH = path.resolve(ROOT_DIR, 'data/admin.json');
const PUBLIC_DIR = path.resolve(ROOT_DIR, 'public');
const DOCS_PATH = path.resolve(ROOT_DIR, 'docs/agent-context-knowledge-retrieval.md');
const DOCS_FALLBACK_PATH = path.resolve(ROOT_DIR, 'agent-context-knowledge-retrieval.md');
const DEFAULT_INITIAL_KEY = 'rc_live_secret_key_2026';
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const activeSessions = new Map(); // token -> { username, expiresAt }
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function hashPassword(password, salt) {
    return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, hash) {
    try {
        const computed = hashPassword(password, salt);
        return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(hash, 'hex'));
    } catch {
        return false;
    }
}

export async function loadAdminCredentials() {
    try {
        const raw = await fs.readFile(ADMIN_PATH, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.username && parsed.salt && parsed.passwordHash) {
            return parsed;
        }
    } catch (err) {
        // file doesn't exist or corrupt
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(DEFAULT_ADMIN_PASSWORD, salt);
    const initialAdmin = {
        username: DEFAULT_ADMIN_USERNAME,
        salt,
        passwordHash,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    await fs.mkdir(path.resolve(ROOT_DIR, 'data'), { recursive: true });
    await fs.writeFile(ADMIN_PATH, JSON.stringify(initialAdmin, null, 2));
    return initialAdmin;
}

export async function saveAdminCredentials(data) {
    await fs.mkdir(path.resolve(ROOT_DIR, 'data'), { recursive: true });
    await fs.writeFile(ADMIN_PATH, JSON.stringify(data, null, 2));
}

export function getAdminUser(req) {
    let token = req.headers['x-admin-token'];

    if (!token && req.headers['authorization']?.startsWith('Bearer ')) {
        token = req.headers['authorization'].slice(7).trim();
    }

    if (!token && req.headers.cookie) {
        const match = req.headers.cookie.match(/admin_session=([^;]+)/);
        if (match) {
            token = match[1].trim();
        }
    }

    if (!token) return null;

    const session = activeSessions.get(token);
    if (!session) return null;

    if (Date.now() > session.expiresAt) {
        activeSessions.delete(token);
        return null;
    }

    return { username: session.username, token };
}

export function requireAdmin(req, res) {
    const admin = getAdminUser(req);
    if (!admin) {
        res.json({
            success: false,
            error: 'Unauthorized: Admin authentication required. 請先登入管理員帳號以進行管理操作'
        }, 401);
        return null;
    }
    return admin;
}

export async function loadDocumentation() {
    try {
        return await fs.readFile(DOCS_PATH, 'utf-8');
    } catch {
        return await fs.readFile(DOCS_FALLBACK_PATH, 'utf-8');
    }
}

export async function loadApiKeys() {
    try {
        const raw = await fs.readFile(API_KEYS_PATH, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            return parsed;
        }
    } catch (err) {
        // file doesn't exist or invalid JSON
    }

    const initialKeys = [
        {
            id: crypto.randomUUID(),
            name: '預設開發金鑰 (Default Key)',
            key: DEFAULT_INITIAL_KEY,
            status: 'active',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastUsedAt: null
        }
    ];
    await saveApiKeys(initialKeys);
    return initialKeys;
}

export async function saveApiKeys(keys) {
    await fs.mkdir(path.resolve(ROOT_DIR, 'data'), { recursive: true });
    await fs.writeFile(API_KEYS_PATH, JSON.stringify(keys, null, 2));
}

export async function validateApiKey(req) {
    const rawKey = req.searchParams.get('apiKey') ||
                   req.searchParams.get('api_key') ||
                   req.searchParams.get('key') ||
                   req.headers['x-api-key'] ||
                   (req.headers['authorization']?.startsWith('Bearer ') ? req.headers['authorization'].slice(7).trim() : null) ||
                   req.body?.apiKey ||
                   req.body?.api_key ||
                   req.body?.key;

    if (!rawKey || !String(rawKey).trim()) {
        return {
            valid: false,
            code: 401,
            error: 'Registration requires an API key (API key is required). 註冊微服務必須提供有效的 API Key'
        };
    }

    const key = String(rawKey).trim();
    const keys = await loadApiKeys();
    const found = keys.find(k => k.key === key);

    if (!found) {
        return {
            valid: false,
            code: 401,
            error: 'Invalid API key. 無效的 API Key'
        };
    }

    if (found.status === 'disabled') {
        return {
            valid: false,
            code: 403,
            error: 'API key is disabled. 該 API Key 已被禁用，無法註冊微服務'
        };
    }

    found.lastUsedAt = new Date().toISOString();
    await saveApiKeys(keys);

    return {
        valid: true,
        keyRecord: found
    };
}

async function loadSources() {
    try {
        return JSON.parse(await fs.readFile(SOURCES_PATH, 'utf-8'));
    } catch (err) {
        return [];
    }
}

async function saveSources(sources) {
    await fs.mkdir(path.resolve(ROOT_DIR, 'data'), { recursive: true });
    await fs.writeFile(SOURCES_PATH, JSON.stringify(sources, null, 2));
}

async function loadCallLogs() {
    try {
        return JSON.parse(await fs.readFile(CALL_LOGS_PATH, 'utf-8'));
    } catch (err) {
        return [];
    }
}

async function saveCallLogs(logs) {
    await fs.mkdir(path.resolve(ROOT_DIR, 'data'), { recursive: true });
    await fs.writeFile(CALL_LOGS_PATH, JSON.stringify(logs, null, 2));
}

function extractAgentIdentifier(req) {
    const queryAgent = req.searchParams.get('agent') ||
                       req.searchParams.get('agent_id') ||
                       req.searchParams.get('agent_name');
    if (queryAgent && queryAgent.trim()) {
        return queryAgent.trim();
    }

    const headerAgent = req.headers['x-agent-id'] ||
                        req.headers['x-agent'] ||
                        req.headers['x-agent-name'];
    if (headerAgent && String(headerAgent).trim()) {
        return String(headerAgent).trim();
    }

    const userAgent = req.headers['user-agent'];
    if (userAgent) {
        if (userAgent.includes('Mozilla/') || userAgent.includes('Chrome/') || userAgent.includes('Safari/')) {
            return 'Web Dashboard';
        }
        return userAgent.split(' ')[0];
    }

    return 'Agent (Default)';
}

async function recordCallLog({ sourceId, sourceName, agent, status, statusCode, durationMs }) {
    try {
        const logs = await loadCallLogs();
        const entry = {
            id: crypto.randomUUID(),
            sourceId,
            sourceName,
            agent,
            timestamp: new Date().toISOString(),
            status,
            statusCode,
            durationMs
        };
        logs.unshift(entry); // newest first
        if (logs.length > 2000) {
            logs.length = 2000;
        }
        await saveCallLogs(logs);
        return entry;
    } catch (err) {
        console.error('Failed to record source call log:', err);
    }
}

async function getCallLogStats() {
    const logs = await loadCallLogs();
    const sourceStats = {};
    const agentStats = {};

    for (const log of logs) {
        if (!sourceStats[log.sourceId]) {
            sourceStats[log.sourceId] = {
                sourceId: log.sourceId,
                sourceName: log.sourceName,
                callCount: 0,
                lastCalled: log.timestamp,
                lastAgent: log.agent
            };
        }
        sourceStats[log.sourceId].callCount++;

        agentStats[log.agent] = (agentStats[log.agent] || 0) + 1;
    }

    return {
        totalCalls: logs.length,
        sourceStats,
        agentStats,
        recentLogs: logs.slice(0, 100)
    };
}

/**
 * Test connectivity to a source's callback URL.
 * Returns true if the connection succeeds, false if connecting fails.
 */
function checkSourceConnectivity(source, timeoutMs = 2000) {
    return new Promise((resolve) => {
        try {
            const parsedUrl = new URL(source.callbackUrl);
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
                return resolve(false);
            }
            const client = parsedUrl.protocol === 'https:' ? https : http;
            const req = client.request(parsedUrl, { method: 'GET' }, (res) => {
                res.resume(); // consume response data to free socket
                resolve(true);
            });

            req.on('error', () => {
                resolve(false);
            });

            req.setTimeout(timeoutMs, () => {
                req.destroy();
                resolve(false);
            });

            req.end();
        } catch {
            resolve(false);
        }
    });
}

/**
 * Health check all sources. If connecting to a source fails,
 * remove that source from sources.json.
 */
async function refreshAndPruneSources() {
    const sources = await loadSources();
    if (sources.length === 0) return { active: [], dead: [] };

    const checks = await Promise.all(sources.map(async (source) => {
        const isAlive = await checkSourceConnectivity(source, 2000);
        return { source, isAlive };
    }));

    const active = checks.filter(c => c.isAlive).map(c => c.source);
    const dead = checks.filter(c => !c.isAlive).map(c => c.source);

    if (dead.length > 0) {
        console.log(`[HealthCheck] Pruning ${dead.length} unreachable source(s):`, dead.map(s => s.id));
        await saveSources(active);
    }

    return { active, dead };
}

async function getSourceIdDescriptionPairs() {
    const { active } = await refreshAndPruneSources();
    return active.map(s => ({ id: s.id, description: s.description }));
}

const server = new WebServer();

// Static frontend serving (index.html, styles.css, app.js)
server.serveStatic('/', PUBLIC_DIR);

// ================= Documentation Routes =================

// 0.1 GET /docs/raw - Return raw Markdown documentation for Agents
server.get('/docs/raw', async (req, res) => {
    try {
        const markdown = await loadDocumentation();
        res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': 'inline; filename="agent-context-knowledge-retrieval.md"'
        });
        res.end(markdown);
    } catch (err) {
        return res.json({ error: 'Documentation file not found' }, 404);
    }
});

// 0.2 GET /docs - Render documentation to HTML using native Node.js renderer
server.get('/docs', async (req, res) => {
    try {
        const markdown = await loadDocumentation();
        const html = renderDocumentationPage(markdown, {
            title: 'Agent 上下文與知識庫數據獲取手冊 - Registry Center'
        });
        res.html(html, 200);
    } catch (err) {
        return res.json({ error: 'Documentation file not found' }, 404);
    }
});

// ================= Admin Auth Routes =================

// POST /api/auth/login - Admin login
server.post('/api/auth/login', async (req, res) => {
    const username = (req.body?.username || req.searchParams.get('username') || '').trim();
    const password = (req.body?.password || req.searchParams.get('password') || '');

    if (!username || !password) {
        return res.json({ success: false, error: '帳號與密碼不可為空 (Username and password are required)' }, 400);
    }

    const admin = await loadAdminCredentials();
    if (username !== admin.username || !verifyPassword(password, admin.salt, admin.passwordHash)) {
        return res.json({ success: false, error: '帳號或密碼錯誤 (Invalid username or password)' }, 401);
    }

    const token = `rc_adm_${crypto.randomBytes(24).toString('hex')}`;
    activeSessions.set(token, {
        username: admin.username,
        expiresAt: Date.now() + SESSION_TTL_MS
    });

    res.setHeader('Set-Cookie', `admin_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
    return res.json({
        success: true,
        token,
        user: { username: admin.username }
    });
});

// POST /api/auth/logout - Admin logout
server.post('/api/auth/logout', (req, res) => {
    const admin = getAdminUser(req);
    if (admin) {
        activeSessions.delete(admin.token);
    }
    res.setHeader('Set-Cookie', 'admin_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    return res.json({ success: true, message: 'Logged out successfully' });
});

// GET /api/auth/me - Check current admin session
server.get('/api/auth/me', (req, res) => {
    const admin = getAdminUser(req);
    return res.json({
        authenticated: Boolean(admin),
        user: admin ? { username: admin.username } : null
    });
});

// POST /api/auth/change-password - Change admin password
server.post('/api/auth/change-password', async (req, res) => {
    const currentAdmin = requireAdmin(req, res);
    if (!currentAdmin) return;

    const oldPassword = req.body?.oldPassword || req.searchParams.get('oldPassword');
    const newPassword = req.body?.newPassword || req.searchParams.get('newPassword');

    if (!oldPassword || !newPassword) {
        return res.json({ success: false, error: '請提供舊密碼與新密碼' }, 400);
    }

    const admin = await loadAdminCredentials();
    if (!verifyPassword(oldPassword, admin.salt, admin.passwordHash)) {
        return res.json({ success: false, error: '原密碼不正確' }, 401);
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(newPassword, salt);
    admin.salt = salt;
    admin.passwordHash = passwordHash;
    admin.updatedAt = new Date().toISOString();
    await saveAdminCredentials(admin);

    return res.json({ success: true, message: '密碼已成功更新' });
});

// ================= API Routes =================

// 0. API Key Management Endpoints
// GET /api/keys - List all API keys (Admin Only)
server.get('/api/keys', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const keys = await loadApiKeys();
    return res.json(keys);
});

// POST /api/keys - Create a new API key (Admin Only)
server.post('/api/keys', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const name = (req.body?.name || req.searchParams.get('name') || '').trim();
    let customKey = (req.body?.key || req.searchParams.get('key') || '').trim();

    if (!name) {
        return res.json({ success: false, error: '金鑰名稱不可為空 (Key name is required)' }, 400);
    }

    const keys = await loadApiKeys();

    if (!customKey) {
        customKey = `rc_${crypto.randomBytes(16).toString('hex')}`;
    } else {
        const existing = keys.find(k => k.key === customKey);
        if (existing) {
            return res.json({ success: false, error: '該 API Key 已存在 (API key already exists)' }, 409);
        }
    }

    const newKey = {
        id: crypto.randomUUID(),
        name,
        key: customKey,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastUsedAt: null
    };

    keys.unshift(newKey);
    await saveApiKeys(keys);

    return res.json({ success: true, key: newKey }, 201);
});

// POST /api/keys/toggle, POST /api/keys/status, PUT /api/keys/status - Toggle or change active/disabled status (Admin Only)
const handleKeyStatus = async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = req.body?.id || req.searchParams.get('id');
    const targetStatus = req.body?.status || req.searchParams.get('status');

    if (!id) {
        return res.json({ success: false, error: '金鑰 ID 不可為空 (Key ID is required)' }, 400);
    }

    const keys = await loadApiKeys();
    const keyItem = keys.find(k => k.id === id);
    if (!keyItem) {
        return res.json({ success: false, error: '找不到指定的 API Key (API key not found)' }, 404);
    }

    if (targetStatus) {
        if (!['active', 'disabled'].includes(targetStatus)) {
            return res.json({ success: false, error: "狀態必須為 'active' 或 'disabled'" }, 400);
        }
        keyItem.status = targetStatus;
    } else {
        // Toggle
        keyItem.status = keyItem.status === 'active' ? 'disabled' : 'active';
    }

    keyItem.updatedAt = new Date().toISOString();
    await saveApiKeys(keys);

    return res.json({ success: true, key: keyItem });
};
server.post('/api/keys/toggle', handleKeyStatus);
server.post('/api/keys/status', handleKeyStatus);
server.put('/api/keys/status', handleKeyStatus);

// DELETE /api/keys & POST /api/keys/delete - Delete API key (Admin Only)
const handleDeleteKey = async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = req.body?.id || req.searchParams.get('id');
    if (!id) {
        return res.json({ success: false, error: '金鑰 ID 不可為空 (Key ID is required)' }, 400);
    }

    const keys = await loadApiKeys();
    const filtered = keys.filter(k => k.id !== id);
    if (filtered.length === keys.length) {
        return res.json({ success: false, error: '找不到指定的 API Key (API key not found)' }, 404);
    }

    await saveApiKeys(filtered);
    return res.json({ success: true, message: 'API key deleted' });
};
server.delete('/api/keys', handleDeleteKey);
server.post('/api/keys/delete', handleDeleteKey);

// 1. GET & POST /register - Register new source (called automatically by service on startup)
const handleRegister = async (req, res) => {
    // 1. API Key validation is strictly required
    const auth = await validateApiKey(req);
    if (!auth.valid) {
        return res.json({ success: false, error: auth.error }, auth.code);
    }

    const name = req.searchParams.get('name') || req.body?.name;
    const description = req.searchParams.get('description') || req.body?.description;
    const callbackUrl = req.searchParams.get('callbackUrl') || req.body?.callbackUrl;

    if (!name || !description || !callbackUrl) {
        return res.json({ success: false, error: 'name, description and callbackUrl are required' }, 400);
    }

    const sources = await loadSources();
    const existing = sources.find(s => s.name === name);
    if (existing) {
        return res.json({
            success: false,
            error: `Source '${name}' already registered, please confirm`
        }, 409);
    }

    const id = crypto.randomUUID();
    sources.push({ id, name, description, callbackUrl });
    await saveSources(sources);

    return res.json({ success: true, id }, 200);
};
server.get('/register', handleRegister);
server.post('/register', handleRegister);

// 2. GET /sources - Return all active source ID & description pairs (for Agent discovery)
server.get('/sources', async (req, res) => {
    const pairs = await getSourceIdDescriptionPairs();
    return res.json(pairs);
});

// 3. GET /api/sources - Return full source records with call statistics
server.get('/api/sources', async (req, res) => {
    const { active } = await refreshAndPruneSources();
    const { sourceStats } = await getCallLogStats();
    const enriched = active.map(source => ({
        ...source,
        callCount: sourceStats[source.id]?.callCount || 0,
        lastCalled: sourceStats[source.id]?.lastCalled || null
    }));
    return res.json(enriched);
});

// 4. GET /api/logs - Return complete call logs & analytics
server.get('/api/logs', async (req, res) => {
    const stats = await getCallLogStats();
    return res.json(stats);
});

// 5. DELETE & POST /api/logs/clear - Clear call logs history (Admin Only)
const handleClearLogs = async (req, res) => {
    if (!requireAdmin(req, res)) return;
    await saveCallLogs([]);
    return res.json({ success: true, message: 'Call logs cleared' });
};
server.delete('/api/logs', handleClearLogs);
server.post('/api/logs/clear', handleClearLogs);

// 6. GET & POST /refresh - Explicit refresh action checking connectivity & pruning dead sources
const handleRefresh = async (req, res) => {
    const { active, dead } = await refreshAndPruneSources();
    const { sourceStats, totalCalls } = await getCallLogStats();
    const enriched = active.map(source => ({
        ...source,
        callCount: sourceStats[source.id]?.callCount || 0,
        lastCalled: sourceStats[source.id]?.lastCalled || null
    }));
    return res.json({
        success: true,
        total: active.length,
        totalCalls,
        prunedCount: dead.length,
        prunedIds: dead.map(d => d.id),
        sources: enriched
    });
};
server.get('/refresh', handleRefresh);
server.post('/refresh', handleRefresh);
server.get('/api/refresh', handleRefresh);

/**
 * Helper to fetch API metadata from a source's callbackUrl (/run).
 */
async function fetchSourceMetadata(source, timeoutMs = 3000) {
    return new Promise((resolve) => {
        try {
            const parsedUrl = new URL(source.callbackUrl);
            const client = parsedUrl.protocol === 'https:' ? https : http;
            const req = client.get(parsedUrl, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        resolve(parsed);
                    } catch {
                        resolve(null);
                    }
                });
            });
            req.on('error', () => resolve(null));
            req.setTimeout(timeoutMs, () => {
                req.destroy();
                resolve(null);
            });
        } catch {
            resolve(null);
        }
    });
}

// 7. GET & POST /source - Return source metadata or execute specific source API and forward result
const handleSource = async (req, res) => {
    // 1. Identify source ID
    const sourceId = req.searchParams.get('id') ||
                     req.searchParams.get('source_id') ||
                     req.body?.id ||
                     req.body?.source_id;

    if (!sourceId) {
        return res.json({ success: false, error: 'source id is required' }, 400);
    }

    const sources = await loadSources();
    const source = sources.find(s => s.id === sourceId);
    if (!source) {
        return res.json(null, 404);
    }

    // 2. Identify requested API target (if any)
    const sourcePathname = req.searchParams.get('source_pathname') ||
                           req.body?.source_pathname;
    const sourceName = req.searchParams.get('source_name') ||
                       req.body?.source_name;

    // Fetch source metadata from source's /run callback
    const rawMetadata = await fetchSourceMetadata(source);
    const apis = Array.isArray(rawMetadata) ? rawMetadata : (rawMetadata?.apis || []);

    // If neither source_pathname nor source_name is provided:
    // return source metadata list directly
    if (!sourcePathname && !sourceName) {
        return res.json({
            id: source.id,
            name: source.name,
            description: source.description,
            apis: apis,
            metadata: apis
        }, 200);
    }

    // Match API from metadata by name or pathname
    const targetApi = apis.find(api => {
        if (sourceName && (api.name === sourceName || api.name?.toLowerCase() === sourceName.toLowerCase())) {
            return true;
        }
        if (sourcePathname) {
            const cleanReqPath = sourcePathname.startsWith('/') ? sourcePathname : `/${sourcePathname}`;
            const cleanApiPath = api.pathname ? (api.pathname.startsWith('/') ? api.pathname : `/${api.pathname}`) : '';
            if (cleanApiPath && cleanApiPath === cleanReqPath) return true;
            if (api.apiUrl && api.apiUrl.endsWith(cleanReqPath)) return true;
            if (api.name === sourcePathname) return true;
        }
        return false;
    });

    if (!targetApi) {
        return res.json({
            success: false,
            error: `API '${sourceName || sourcePathname}' not found on source '${source.name}'`
        }, 404);
    }

    // Execute corresponding interface on source server and forward response to agent
    const startTime = Date.now();
    const agent = extractAgentIdentifier(req);

    try {
        const targetUrl = new URL(targetApi.apiUrl);
        const method = (targetApi.method || 'GET').toUpperCase();
        const client = targetUrl.protocol === 'https:' ? https : http;

        // Build query arguments
        if (targetApi.arguments?.query) {
            for (const paramKey of Object.keys(targetApi.arguments.query)) {
                const paramVal = req.searchParams.get(paramKey) ?? req.body?.[paramKey];
                if (paramVal !== undefined) {
                    targetUrl.searchParams.set(paramKey, paramVal);
                }
            }
        }

        // Build body arguments
        let bodyPayload = null;
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
            const bodyArgs = {};
            if (targetApi.arguments?.body) {
                for (const paramKey of Object.keys(targetApi.arguments.body)) {
                    let paramVal = req.body?.body?.[paramKey];
                    if (paramVal === undefined && req.body && paramKey in req.body) {
                        if (paramKey !== 'id' || req.body.source_id) {
                            paramVal = req.body[paramKey];
                        }
                    }
                    if (paramVal === undefined) {
                        paramVal = req.searchParams.get(paramKey);
                    }
                    if (paramVal !== undefined) {
                        bodyArgs[paramKey] = paramVal;
                    }
                }
            } else if (req.body && typeof req.body === 'object') {
                const { id: _i, source_id: _si, source_name: _sn, source_pathname: _sp, agent: _a, ...rest } = req.body;
                Object.assign(bodyArgs, rest);
            }
            bodyPayload = JSON.stringify(bodyArgs);
        }

        const requestOptions = {
            method,
            headers: {}
        };
        if (bodyPayload) {
            requestOptions.headers['Content-Type'] = 'application/json';
            requestOptions.headers['Content-Length'] = Buffer.byteLength(bodyPayload);
        }

        const forwardedReq = client.request(targetUrl, requestOptions, (forwardedRes) => {
            let data = '';
            forwardedRes.on('data', chunk => data += chunk);
            forwardedRes.on('end', async () => {
                const durationMs = Date.now() - startTime;
                const isSuccess = forwardedRes.statusCode >= 200 && forwardedRes.statusCode < 300;

                await recordCallLog({
                    sourceId: source.id,
                    sourceName: `${source.name}:${targetApi.name}`,
                    agent,
                    status: isSuccess ? 'success' : 'failed',
                    statusCode: forwardedRes.statusCode,
                    durationMs
                });

                let parsed;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    parsed = data;
                }

                res.writeHead(forwardedRes.statusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: isSuccess,
                    data: parsed
                }));
            });
        });

        forwardedReq.on('error', async (err) => {
            const durationMs = Date.now() - startTime;
            await recordCallLog({
                sourceId: source.id,
                sourceName: `${source.name}:${targetApi.name}`,
                agent,
                status: 'failed',
                statusCode: 502,
                durationMs
            });

            if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message }));
        });

        if (bodyPayload) {
            forwardedReq.write(bodyPayload);
        }
        forwardedReq.end();

    } catch (err) {
        return res.json({ success: false, error: err.message }, 500);
    }
};

server.get('/source', handleSource);
server.post('/source', handleSource);

// 8. GET /run - Execute callbackUrl for source_id and record call log
server.get('/run', async (req, res) => {
    const startTime = Date.now();
    const source_id = req.searchParams.get('source_id');
    const agent = extractAgentIdentifier(req);
    const sources = await loadSources();
    const source = sources.find(s => s.id === source_id);

    if (!source) {
        await recordCallLog({
            sourceId: source_id || 'unknown',
            sourceName: 'Unknown',
            agent,
            status: 'failed',
            statusCode: 404,
            durationMs: Date.now() - startTime
        });
        return res.json({ success: false, error: 'Source not found' }, 404);
    }

    try {
        const callbackUrl = new URL(source.callbackUrl);
        if (!['http:', 'https:'].includes(callbackUrl.protocol)) {
            throw new Error('Callback URL must use HTTP or HTTPS');
        }

        const client = callbackUrl.protocol === 'https:' ? https : http;
        res.setHeader('Content-Type', 'application/json');
        return client.get(callbackUrl, callbackRes => {
            let data = '';
            callbackRes.on('data', chunk => data += chunk);
            callbackRes.on('end', async () => {
                const durationMs = Date.now() - startTime;
                const isSuccess = callbackRes.statusCode >= 200 && callbackRes.statusCode < 300;
                await recordCallLog({
                    sourceId: source.id,
                    sourceName: source.name,
                    agent,
                    status: isSuccess ? 'success' : 'failed',
                    statusCode: callbackRes.statusCode,
                    durationMs
                });

                let parsed;
                try {
                    parsed = JSON.parse(data);
                } catch (err) {
                    parsed = data;
                }
                return res.end(JSON.stringify({
                    success: isSuccess,
                    data: parsed
                }));
            });
        }).on('error', async err => {
            const durationMs = Date.now() - startTime;
            await recordCallLog({
                sourceId: source.id,
                sourceName: source.name,
                agent,
                status: 'failed',
                statusCode: 502,
                durationMs
            });

            if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: err.message }));
        });
    } catch (err) {
        const durationMs = Date.now() - startTime;
        await recordCallLog({
            sourceId: source.id,
            sourceName: source.name,
            agent,
            status: 'failed',
            statusCode: 400,
            durationMs
        });
        return res.json({ success: false, error: err.message }, 400);
    }
});

// 9. DELETE & GET /delete - Delete source registration (Admin OR valid API Key required)
const handleDelete = async (req, res) => {
    const admin = getAdminUser(req);
    if (!admin) {
        const auth = await validateApiKey(req);
        if (!auth.valid) {
            return res.json({
                success: false,
                error: 'Unauthorized: Admin authentication or valid API Key required to delete source. 請先登入管理員帳號'
            }, 401);
        }
    }

    const id = req.searchParams.get('id');
    const sources = await loadSources();
    const remaining = sources.filter(s => s.id !== id);

    if (remaining.length === sources.length) {
        return res.json({ success: false, error: 'Source not found' }, 404);
    }

    await saveSources(remaining);
    return res.json({ success: true }, 200);
};
server.delete('/delete', handleDelete);
server.get('/delete', handleDelete);

// 10. Fallback 404 for unknown endpoints
server.setNotFoundHandler((req, res) => {
    return res.json({ error: 'Not found' }, 404);
});

/**
 * Starts the registry center server on port 3000
 */
export const runRegistryCenter = (port = 3000) => {
    if (!server.httpServer.listening) {
        server.listen(port, () => {
            console.log(`Server running at http://localhost:${port}/`);
        });
    }
    return server;
};

// Automatically run when executed directly (e.g. npm start or node registry-center.js)
const isMainModule = Boolean(
    process.argv[1] &&
    import.meta.url === url.pathToFileURL(path.resolve(process.argv[1])).href
);

if (isMainModule) {
    runRegistryCenter();
}
