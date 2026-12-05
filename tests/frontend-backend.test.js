import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

const SOURCES_PATH = path.resolve('data/sources.json');

function get(url, headers = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        http.get(parsed, { headers }, (res) => {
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

function post(url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const jsonStr = JSON.stringify(body);
        const req = http.request(parsed, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(jsonStr),
                ...headers
            }
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                let json = null;
                try {
                    json = JSON.parse(data);
                } catch {}
                resolve({ statusCode: res.statusCode, headers: res.headers, body: data, json });
            });
        });
        req.on('error', reject);
        req.write(jsonStr);
        req.end();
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
    assert.ok(resHtml.body.includes('<tbody id="keys-table-body">'), 'Should have dynamic API keys tbody container');
    assert.ok(resHtml.body.includes('tab-btn-keys'), 'Should have API keys management tab');
    assert.ok(resHtml.body.includes('id="auth-screen"'), 'Should have dedicated admin auth screen as Step 1');
    assert.ok(resHtml.body.includes('<script src="/app.js"></script>'), 'Should load app.js client script');
    console.log('✓ GET / successfully serves static frontend SPA with dedicated Step 1 Login screen');

    // 2. Verify GET /styles.css
    const resCss = await get(`${baseUrl}/styles.css`);
    assert.equal(resCss.statusCode, 200);
    assert.ok(resCss.headers['content-type'].includes('text/css'), 'Must be text/css');
    assert.ok(resCss.body.includes('100vw') && resCss.body.includes('100vh'), 'Must enforce full-viewport 100% width and 100% height');
    assert.ok(resCss.body.includes('overflow: hidden'), 'Sidebar menu must enforce overflow: hidden to never scroll');
    console.log('✓ GET /styles.css serves static CSS confirming 100% full-screen layout with non-scrolling menu');

    // 3. Verify GET /app.js
    const resJs = await get(`${baseUrl}/app.js`);
    assert.equal(resJs.statusCode, 200);
    assert.ok(resJs.headers['content-type'].includes('application/javascript'), 'Must be application/javascript');
    assert.ok(resJs.body.includes('showAuthScreen'), 'Client script contains showAuthScreen first-step logic');
    assert.ok(resJs.body.includes('loadSources'), 'Client script contains loadSources logic');
    assert.ok(resJs.body.includes('loadApiKeys'), 'Client script contains loadApiKeys logic');
    assert.ok(resJs.body.includes('toggleKeyStatus'), 'Client script contains toggleKeyStatus logic');
    assert.ok(resJs.body.includes('getInitialTab'), 'Client script contains getInitialTab persistence logic');
    assert.ok(resJs.body.includes('localStorage'), 'Client script uses localStorage for tab persistence');
    console.log('✓ GET /app.js serves static client JavaScript with Step 1 auth guard and Tab persistence logic');

    // 3.5. Verify GET /docs/raw and GET /docs
    const resDocsRaw = await get(`${baseUrl}/docs/raw`);
    assert.equal(resDocsRaw.statusCode, 200);
    assert.ok(resDocsRaw.headers['content-type'].includes('text/markdown'), 'Raw docs must be text/markdown');
    assert.ok(resDocsRaw.body.includes('# Agent 上下文與知識庫數據獲取手冊'), 'Raw docs must contain document title');
    assert.ok(resDocsRaw.body.includes('/docs/raw'), 'Raw docs must contain /docs/raw mention');
    console.log('✓ GET /docs/raw returns raw Markdown for Agent context retrieval');

    const resDocsHtml = await get(`${baseUrl}/docs`);
    assert.equal(resDocsHtml.statusCode, 200);
    assert.ok(resDocsHtml.headers['content-type'].includes('text/html'), 'Rendered docs must be text/html');
    assert.ok(resDocsHtml.body.includes('<h1'), 'Rendered HTML must have h1 element');
    assert.ok(resDocsHtml.body.includes('class="docs-sidebar"'), 'Rendered HTML must include sidebar navigation');
    assert.ok(resDocsHtml.body.includes('<table>'), 'Rendered HTML must parse and display Markdown tables');
    assert.ok(resDocsHtml.body.includes('<pre><code'), 'Rendered HTML must format fenced code blocks');
    assert.ok(resDocsHtml.body.includes('/docs/raw'), 'Rendered HTML must link to raw markdown');
    assert.ok(!resDocsHtml.body.includes('INLINECODE'), 'Rendered docs must not contain unrendered inline code placeholders');
    assert.ok(!resDocsHtml.body.includes('__INLINE'), 'Rendered docs must not contain leftover __INLINE tokens');
    const tripleTicks = String.fromCharCode(96, 96, 96);
    assert.ok(!resDocsHtml.body.includes(tripleTicks), 'Rendered docs must not contain any unrendered fenced code blocks');
    assert.ok(resDocsHtml.body.includes('class="language-json"'), 'Rendered docs must format JSON code blocks');
    console.log('✓ GET /docs renders Markdown to HTML with native Node.js renderer without any leftover tokens or unrendered code blocks');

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

    // 5.5 Test: Admin Authentication & Access Control Protection
    console.log('\nTesting Admin Authentication & Access Control Protection...');

    // Case 5.5.0: Reject unauthenticated manipulation on /api/keys and /delete
    const unauthKeysRes = await get(`${baseUrl}/api/keys`);
    assert.equal(unauthKeysRes.statusCode, 401);
    assert.ok(unauthKeysRes.json.error.includes('Admin authentication required'), 'Should reject unauthorized GET /api/keys');

    const unauthCreateKeyRes = await post(`${baseUrl}/api/keys`, { name: 'Hacker Key' });
    assert.equal(unauthCreateKeyRes.statusCode, 401);
    assert.ok(unauthCreateKeyRes.json.error.includes('Admin authentication required'), 'Should reject unauthorized POST /api/keys');

    const unauthDeleteSourceRes = await get(`${baseUrl}/delete?id=test-id-999`);
    assert.equal(unauthDeleteSourceRes.statusCode, 401);
    assert.ok(unauthDeleteSourceRes.json.error.includes('Admin authentication or valid API Key required'), 'Should reject unauthorized DELETE /delete');
    console.log('✓ Unauthorized administrative manipulation correctly blocked with HTTP 401');

    // Case 5.5.1: Test Admin Login failure and success
    const failLoginRes = await post(`${baseUrl}/api/auth/login`, { username: 'admin', password: 'wrongpassword' });
    assert.equal(failLoginRes.statusCode, 401);
    assert.equal(failLoginRes.json.success, false);
    console.log('✓ Failed login rejected with 401');

    const loginRes = await post(`${baseUrl}/api/auth/login`, { username: 'admin', password: 'admin123' });
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.json.success, true);
    assert.ok(loginRes.json.token, 'Must return session token');
    assert.equal(loginRes.json.user.username, 'admin');
    const adminToken = loginRes.json.token;
    const adminHeaders = { 'x-admin-token': adminToken };
    console.log('✓ Admin login succeeded, token acquired');

    // Case 5.5.2: Test GET /api/auth/me session check
    const meRes = await get(`${baseUrl}/api/auth/me`, adminHeaders);
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json.authenticated, true);
    assert.equal(meRes.json.user.username, 'admin');
    console.log('✓ GET /api/auth/me verifies active admin session');

    // Case 5.5.3: Reject registration without API key
    const noKeyRes = await get(`${baseUrl}/register?name=no-key-source&description=test&callbackUrl=http%3A%2F%2F127.0.0.1%3A5000%2Frun`);
    assert.equal(noKeyRes.statusCode, 401);
    assert.equal(noKeyRes.json.success, false);
    assert.ok(
        noKeyRes.json.error.includes('API key is required') || noKeyRes.json.error.includes('API Key'),
        `Expected error to state API key is required, got: ${noKeyRes.json.error}`
    );
    console.log('✓ Registration rejected without API key with expected notice: ', noKeyRes.json.error);

    // Case 5.5.4: Reject registration with invalid API key
    const invalidKeyRes = await get(`${baseUrl}/register?name=invalid-key-source&description=test&callbackUrl=http%3A%2F%2F127.0.0.1%3A5000%2Frun&apiKey=invalid-key-999`);
    assert.equal(invalidKeyRes.statusCode, 401);
    assert.equal(invalidKeyRes.json.success, false);
    assert.ok(invalidKeyRes.json.error.includes('Invalid API key'), 'Should indicate invalid API key');
    console.log('✓ Registration rejected with invalid API key');

    // Case 5.5.5: Create new API key via POST /api/keys with adminHeaders
    const createKeyRes = await post(`${baseUrl}/api/keys`, { name: 'Test Microservice Key' }, adminHeaders);
    assert.equal(createKeyRes.statusCode, 201);
    assert.equal(createKeyRes.json.success, true);
    assert.ok(createKeyRes.json.key.id, 'Created key must have ID');
    assert.ok(createKeyRes.json.key.key.startsWith('rc_'), 'Key should have standard prefix');
    assert.equal(createKeyRes.json.key.status, 'active');
    const newKeyId = createKeyRes.json.key.id;
    const newKeyValue = createKeyRes.json.key.key;
    console.log(`✓ API key created successfully by Admin: ID=${newKeyId}, status=${createKeyRes.json.key.status}`);

    // Case 5.5.6: List all API keys via GET /api/keys with adminHeaders
    const listKeysRes = await get(`${baseUrl}/api/keys`, adminHeaders);
    assert.equal(listKeysRes.statusCode, 200);
    assert.ok(Array.isArray(listKeysRes.json), 'Keys list must be an array');
    assert.ok(listKeysRes.json.some(k => k.id === newKeyId), 'Newly created key must be in the list');
    console.log(`✓ GET /api/keys returned ${listKeysRes.json.length} keys for Admin`);

    // Case 5.5.7: Disable API key via POST /api/keys/toggle with adminHeaders
    const toggleDisableRes = await post(`${baseUrl}/api/keys/toggle`, { id: newKeyId }, adminHeaders);
    assert.equal(toggleDisableRes.statusCode, 200);
    assert.equal(toggleDisableRes.json.success, true);
    assert.equal(toggleDisableRes.json.key.status, 'disabled');
    console.log('✓ API key toggled to disabled by Admin');

    // Case 5.5.8: Registration with disabled API key must be rejected with 403
    const disabledRegRes = await get(`${baseUrl}/register?name=disabled-key-source&description=test&callbackUrl=http%3A%2F%2F127.0.0.1%3A5000%2Frun&apiKey=${encodeURIComponent(newKeyValue)}`);
    assert.equal(disabledRegRes.statusCode, 403);
    assert.equal(disabledRegRes.json.success, false);
    assert.ok(disabledRegRes.json.error.includes('disabled'), 'Should reject disabled key');
    console.log('✓ Registration correctly rejected when using disabled API key');

    // Case 5.5.9: Re-enable API key via POST /api/keys/status with adminHeaders
    const enableRes = await post(`${baseUrl}/api/keys/status`, { id: newKeyId, status: 'active' }, adminHeaders);
    assert.equal(enableRes.statusCode, 200);
    assert.equal(enableRes.json.success, true);
    assert.equal(enableRes.json.key.status, 'active');
    console.log('✓ API key re-enabled to active by Admin');

    // Case 5.5.10: Register source using newly active API key succeeds
    const successRegRes = await get(`${baseUrl}/register?name=key-auth-source&description=testing+key+auth&callbackUrl=http%3A%2F%2F127.0.0.1%3A5000%2Frun&apiKey=${encodeURIComponent(newKeyValue)}`);
    assert.equal(successRegRes.statusCode, 200);
    assert.equal(successRegRes.json.success, true);
    const keyAuthSourceId = successRegRes.json.id;
    console.log('✓ Registration succeeded with active API key');

    // Cleanup registered test source and temporary key with adminHeaders
    await get(`${baseUrl}/delete?id=${encodeURIComponent(keyAuthSourceId)}`, adminHeaders);
    const deleteKeyRes = await post(`${baseUrl}/api/keys/delete`, { id: newKeyId }, adminHeaders);
    assert.equal(deleteKeyRes.statusCode, 200);
    const listAfterDelete = await get(`${baseUrl}/api/keys`, adminHeaders);
    assert.equal(listAfterDelete.json.some(k => k.id === newKeyId), false, 'Deleted key must be absent from /api/keys list');
    console.log('✓ Cleaned up test source and verified API key is permanently removed by Admin');

    // 6. Test: "刷新動作中如果連接source失敗，請從sources.json中刪除該source"
    console.log('\nTesting connectivity health check during refresh action...');
    // Register an unreachable dead source
    const regRes = await get(`${baseUrl}/register?name=dead-test&description=dead+source&callbackUrl=http%3A%2F%2F127.0.0.1%3A59999%2Frun&apiKey=rc_live_secret_key_2026`);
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
    const firstRes = await get(`${baseUrl}/register?name=${encodeURIComponent(dupTestName)}&description=first&callbackUrl=http%3A%2F%2F127.0.0.1%3A5000%2Frun&apiKey=rc_live_secret_key_2026`);
    assert.equal(firstRes.statusCode, 200);
    const firstId = firstRes.json.id;

    // Second registration with the same name must be rejected with 409
    const duplicateRes = await get(`${baseUrl}/register?name=${encodeURIComponent(dupTestName)}&description=second&callbackUrl=http%3A%2F%2F127.0.0.1%3A5001%2Frun&apiKey=rc_live_secret_key_2026`);
    assert.equal(duplicateRes.statusCode, 409);
    assert.equal(duplicateRes.json.success, false);
    assert.equal(duplicateRes.json.error, `Source '${dupTestName}' already registered, please confirm`);
    console.log('✓ Duplicate source name correctly rejected with expected confirmation message');

    // Clean up test registration with adminHeaders
    await get(`${baseUrl}/delete?id=${encodeURIComponent(firstId)}`, adminHeaders);

    // 8. Test: Source call logging (who, which source, when, and total count)
    console.log('Testing source call audit logging and statistics...');
    const testServer = http.createServer((q, s) => {
        s.writeHead(200, { 'Content-Type': 'application/json' });
        s.end(JSON.stringify({ status: 'ok' }));
    });
    await new Promise(r => testServer.listen(0, '127.0.0.1', r));
    const { port: testPort } = testServer.address();
    const regAudit = await get(`${baseUrl}/register?name=audit-log-tester&description=audit+test&callbackUrl=http%3A%2F%2F127.0.0.1%3A${testPort}%2Frun&apiKey=rc_live_secret_key_2026`);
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
        await get(`${baseUrl}/delete?id=${encodeURIComponent(auditSourceId)}`, adminHeaders);
    }

    // 9. Test: /source metadata inspection and forwarded API execution
    console.log('Testing /source metadata reflection and forwarded API execution...');
    const mockSourceServer = http.createServer((q, s) => {
        const u = new URL(q.url, 'http://localhost');
        if (u.pathname === '/run') {
            s.writeHead(200, { 'Content-Type': 'application/json' });
            s.end(JSON.stringify([
                {
                    name: 'get_all_employees',
                    pathname: '/get_all_employees',
                    description: "get all employees' detail informations",
                    method: 'GET',
                    arguments: {},
                    apiUrl: `http://127.0.0.1:${mockPort}/get_all_employees`
                },
                {
                    name: 'get_employee_detail',
                    pathname: '/get_employee_detail',
                    description: 'get one employee detail by id',
                    method: 'POST',
                    arguments: { body: { id: { type: 'string', description: 'employee id' } } },
                    apiUrl: `http://127.0.0.1:${mockPort}/get_employee_detail`
                }
            ]));
        } else if (u.pathname === '/get_all_employees') {
            s.writeHead(200, { 'Content-Type': 'application/json' });
            s.end(JSON.stringify({ employees: [{ id: 'EMP001', name: 'Alice' }] }));
        } else if (u.pathname === '/get_employee_detail') {
            let b = '';
            q.on('data', c => b += c);
            q.on('end', () => {
                let parsed = {};
                try { parsed = JSON.parse(b); } catch {}
                if (parsed.id === 'EMP001') {
                    s.writeHead(200, { 'Content-Type': 'application/json' });
                    s.end(JSON.stringify({ employee: { id: 'EMP001', name: 'Alice' } }));
                } else {
                    s.writeHead(404, { 'Content-Type': 'application/json' });
                    s.end(JSON.stringify({ error: 'not found' }));
                }
            });
        }
    });
    await new Promise(r => mockSourceServer.listen(0, '127.0.0.1', r));
    const { port: mockPort } = mockSourceServer.address();

    const regMock = await get(`${baseUrl}/register?name=forward-test-source&description=forward+test&callbackUrl=http%3A%2F%2F127.0.0.1%3A${mockPort}%2Frun&apiKey=rc_live_secret_key_2026`);
    const forwardSourceId = regMock.json.id;

    try {
        // Case A: /source without source_pathname/source_name -> returns source metadata
        const metaRes = await get(`${baseUrl}/source?id=${encodeURIComponent(forwardSourceId)}`);
        assert.equal(metaRes.statusCode, 200);
        assert.equal(metaRes.json.id, forwardSourceId);
        assert.ok(Array.isArray(metaRes.json.apis), 'apis must be an array');
        assert.equal(metaRes.json.apis.length, 2);
        assert.equal(metaRes.json.apis[0].name, 'get_all_employees');
        console.log('✓ /source without source_pathname returns metadata list');

        // Case B: /source with source_name=get_all_employees -> forwarded GET execution
        const execRes1 = await get(`${baseUrl}/source?id=${encodeURIComponent(forwardSourceId)}&source_name=get_all_employees`);
        assert.equal(execRes1.statusCode, 200);
        assert.equal(execRes1.json.success, true);
        assert.equal(execRes1.json.data.employees[0].name, 'Alice');
        console.log('✓ /source with source_name executes GET API and forwards result');

        // Case C: /source with source_pathname=/get_all_employees -> forwarded GET execution
        const execRes2 = await get(`${baseUrl}/source?id=${encodeURIComponent(forwardSourceId)}&source_pathname=%2Fget_all_employees`);
        assert.equal(execRes2.statusCode, 200);
        assert.equal(execRes2.json.success, true);
        assert.equal(execRes2.json.data.employees[0].name, 'Alice');
        console.log('✓ /source with source_pathname executes API and forwards result');

        // Case D: POST /source with body params -> forwarded POST execution with body
        const execRes3 = await post(`${baseUrl}/source`, {
            id: forwardSourceId,
            source_name: 'get_employee_detail',
            id_param: 'EMP001',
            body: { id: 'EMP001' }
        });
        assert.equal(execRes3.statusCode, 200);
        assert.equal(execRes3.json.success, true);
        assert.equal(execRes3.json.data.employee.name, 'Alice');
        console.log('✓ /source with source_name and body payload forwards POST and returns result');

    } finally {
        await new Promise(r => mockSourceServer.close(r));
        await get(`${baseUrl}/delete?id=${encodeURIComponent(forwardSourceId)}`, adminHeaders);
    }

    // 10. Test: Admin Logout
    const logoutRes = await post(`${baseUrl}/api/auth/logout`, {}, adminHeaders);
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(logoutRes.json.success, true);
    console.log('✓ Admin logout succeeded');

    console.log('--- All Frontend-Backend and HealthCheck tests passed! ---');
}

testFrontendBackend().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
});
