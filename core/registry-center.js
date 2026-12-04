import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import url, { fileURLToPath } from 'node:url';
import { WebServer } from './web-server.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES_PATH = path.resolve(ROOT_DIR, 'data/sources.json');
const CALL_LOGS_PATH = path.resolve(ROOT_DIR, 'data/source-call-logs.json');
const PUBLIC_DIR = path.resolve(ROOT_DIR, 'public');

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

// ================= API Routes =================

// 1. GET & POST /register - Register new source (called automatically by service on startup)
const handleRegister = async (req, res) => {
    const name = req.searchParams.get('name');
    const description = req.searchParams.get('description');
    const callbackUrl = req.searchParams.get('callbackUrl');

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

// 5. DELETE & POST /api/logs/clear - Clear call logs history
const handleClearLogs = async (req, res) => {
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

// 7. GET /source - Return single source description pair
server.get('/source', async (req, res) => {
    const id = req.searchParams.get('id');
    const sources = await loadSources();
    const source = sources.find(s => s.id === id);
    const result = source ? { id: source.id, description: source.description } : null;
    return res.json(result);
});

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

// 9. DELETE & GET /delete - Delete source registration
const handleDelete = async (req, res) => {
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
