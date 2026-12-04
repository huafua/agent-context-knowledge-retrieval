import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const SOURCES_PATH = path.resolve('data/sources.json');

function get(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                let json = null;
                try {
                    json = JSON.parse(data);
                } catch {}
                resolve({ statusCode: res.statusCode, headers: res.headers, body: data, json });
            });
        }).on('error', reject);
    });
}

async function testFrontendBackend() {
    console.log('\n--- Testing Frontend-Backend Separation & Refresh Health Check ---');
    const baseUrl = 'http://127.0.0.1:3000';

    // 1. Verify GET / serves pure static HTML
    const resHtml = await get(`${baseUrl}/`);
    assert.equal(resHtml.statusCode, 200);
    assert.ok(resHtml.headers['content-type'].includes('text/html'), 'Must be text/html');
    assert.ok(resHtml.body.includes('<tbody id="sources-table-body">'), 'Should have dynamic tbody container');
    assert.ok(resHtml.body.includes('<script src="/app.js"></script>'), 'Should load app.js client script');
    console.log('✓ GET / successfully serves static frontend SPA');

    // 2. Verify GET /styles.css
    const resCss = await get(`${baseUrl}/styles.css`);
    assert.equal(resCss.statusCode, 200);
    assert.ok(resCss.headers['content-type'].includes('text/css'), 'Must be text/css');
    console.log('✓ GET /styles.css serves static CSS');

    // 3. Verify GET /app.js
    const resJs = await get(`${baseUrl}/app.js`);
    assert.equal(resJs.statusCode, 200);
    assert.ok(resJs.headers['content-type'].includes('application/javascript'), 'Must be application/javascript');
    assert.ok(resJs.body.includes('loadSources'), 'Client script contains loadSources logic');
    console.log('✓ GET /app.js serves static client JavaScript');

    // 4. Verify GET /api/sources returns records for frontend
    const resApiSources = await get(`${baseUrl}/api/sources`);
    assert.equal(resApiSources.statusCode, 200);
    assert.ok(Array.isArray(resApiSources.json), 'API sources must be array');
    console.log('✓ GET /api/sources returns records for frontend client');

    // 5. Verify GET /sources returns ID and description pairs for Agents
    const resSources = await get(`${baseUrl}/sources`);
    assert.equal(resSources.statusCode, 200);
    assert.ok(Array.isArray(resSources.json), 'Agent sources must be array');
    for (const item of resSources.json) {
        assert.ok(item.id, 'Must have id');
        assert.ok(item.description, 'Must have description');
        assert.equal(item.callbackUrl, undefined, 'Must not leak callbackUrl to Agents');
    }
    console.log('✓ GET /sources complies with Agent discovery interface');

    // 6. Test: "刷新動作中如果連接source失敗，請從sources.json中刪除該source"
    console.log('\nTesting connectivity health check during refresh action...');
    // Register an unreachable dead source
    const regRes = await get(`${baseUrl}/register?name=dead-test&description=dead+source&callbackUrl=http%3A%2F%2F127.0.0.1%3A59999%2Frun`);
    assert.equal(regRes.statusCode, 200);
    const deadId = regRes.json.id;
    assert.ok(deadId, 'Should have registered dead source');

    // Verify it is temporarily present in sources.json
    const rawSourcesBefore = JSON.parse(await fs.readFile(SOURCES_PATH, 'utf-8'));
    assert.ok(rawSourcesBefore.some(s => s.id === deadId), 'Dead source must be in sources.json before refresh');

    // Trigger refresh action
    const refreshRes = await get(`${baseUrl}/refresh`);
    assert.equal(refreshRes.statusCode, 200);
    assert.ok(refreshRes.json.prunedCount >= 1, 'Should have pruned at least 1 dead source');
    assert.ok(refreshRes.json.prunedIds.includes(deadId), 'Should have pruned dead source ID');

    // Verify it was automatically deleted from data/sources.json
    const rawSourcesAfter = JSON.parse(await fs.readFile(SOURCES_PATH, 'utf-8'));
    assert.equal(rawSourcesAfter.some(s => s.id === deadId), false, 'Dead source MUST be deleted from sources.json after refresh');
    console.log('✓ Dead source was automatically removed from sources.json during refresh action');

    // 7. Test: Reject registration when source name already exists
    console.log('Testing duplicate source name registration rejection...');
    const dupTestName = 'unique-dup-test-source';
    // First registration succeeds
    const firstRes = await get(`${baseUrl}/register?name=${encodeURIComponent(dupTestName)}&description=first&callbackUrl=http%3A%2F%2F127.0.0.1%3A5000%2Frun`);
    assert.equal(firstRes.statusCode, 200);
    const firstId = firstRes.json.id;

    // Second registration with the same name must be rejected with 409
    const duplicateRes = await get(`${baseUrl}/register?name=${encodeURIComponent(dupTestName)}&description=second&callbackUrl=http%3A%2F%2F127.0.0.1%3A5001%2Frun`);
    assert.equal(duplicateRes.statusCode, 409);
    assert.equal(duplicateRes.json.success, false);
    assert.equal(duplicateRes.json.error, `Source '${dupTestName}' already registered, please confirm`);
    console.log('✓ Duplicate source name correctly rejected with expected confirmation message');

    // Clean up test registration
    await get(`${baseUrl}/delete?id=${encodeURIComponent(firstId)}`);

    // 8. Test: Source call logging (who, which source, when, and total count)
    console.log('Testing source call audit logging and statistics...');
    const testServer = http.createServer((q, s) => {
        s.writeHead(200, { 'Content-Type': 'application/json' });
        s.end(JSON.stringify({ status: 'ok' }));
    });
    await new Promise(r => testServer.listen(0, '127.0.0.1', r));
    const { port: testPort } = testServer.address();
    const regAudit = await get(`${baseUrl}/register?name=audit-log-tester&description=audit+test&callbackUrl=http%3A%2F%2F127.0.0.1%3A${testPort}%2Frun`);
    const auditSourceId = regAudit.json.id;

    try {
        const testAgent = 'AuditTestAgent';
        const runRes = await get(`${baseUrl}/run?source_id=${encodeURIComponent(auditSourceId)}&agent=${encodeURIComponent(testAgent)}`);
        assert.equal(runRes.statusCode, 200);

        // Query call logs API
        const logsRes = await get(`${baseUrl}/api/logs`);
        assert.equal(logsRes.statusCode, 200);
        assert.ok(logsRes.json.totalCalls >= 1, 'Total calls count should be at least 1');
        assert.ok(Array.isArray(logsRes.json.recentLogs), 'recentLogs should be an array');

        const latestLog = logsRes.json.recentLogs.find(l => l.sourceId === auditSourceId);
        assert.ok(latestLog, 'Should have recorded a call log for test source');
        assert.equal(latestLog.agent, testAgent, 'Agent name must be correctly recorded');
        assert.equal(latestLog.sourceId, auditSourceId, 'Source ID must match called source');
        assert.ok(latestLog.timestamp, 'Timestamp (when) must be recorded');
        console.log(`✓ Call logged: Source "${latestLog.sourceName}" called by "${latestLog.agent}" at ${latestLog.timestamp}`);

        // Verify total calls count is reflected in /api/sources
        const sourcesWithStats = await get(`${baseUrl}/api/sources`);
        const matchingSource = sourcesWithStats.json.find(s => s.id === auditSourceId);
        assert.ok(matchingSource, 'Matching source should exist in /api/sources');
        assert.ok(matchingSource.callCount >= 1, 'Source callCount should be incremented');
        console.log(`✓ Per-source call count verified: ${matchingSource.callCount} calls`);
    } finally {
        await new Promise(r => testServer.close(r));
        await get(`${baseUrl}/delete?id=${encodeURIComponent(auditSourceId)}`);
    }

    console.log('--- All Frontend-Backend and HealthCheck tests passed! ---');
}

testFrontendBackend().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
});
