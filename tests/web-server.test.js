import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebServer } from '../core/web-server.js';

function request(url, options = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(parsed, options, (res) => {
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
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

async function testWebServer() {
    console.log('\n--- Testing WebServer class ---');

    // Prepare a temporary directory for static file test
    const tempDir = path.resolve('data', 'test-static');
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(path.join(tempDir, 'hello.txt'), 'Hello Static World!');
    await fs.writeFile(path.join(tempDir, 'sample.json'), JSON.stringify({ message: 'Static JSON' }));

    const app = new WebServer();

    // 1. Register routes: GET, POST, PUT, DELETE
    app.get('/api/test', (req, res) => {
        res.json({ method: 'GET', query: req.query });
    });

    app.post('/api/test', (req, res) => {
        res.json({ method: 'POST', success: true }, 201);
    });

    app.put('/api/test', (req, res) => {
        res.json({ method: 'PUT', updated: true });
    });

    app.delete('/api/test', (req, res) => {
        res.json({ method: 'DELETE', deleted: true });
    });

    // 2. Mount static directory
    app.serveStatic('/static', tempDir);

    // 3. Start server on random port
    await new Promise((resolve) => {
        app.listen(0, '127.0.0.1', resolve);
    });

    const { port } = app.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`Test WebServer listening on ${baseUrl}`);

    try {
        // Test GET
        const resGet = await request(`${baseUrl}/api/test?user=alice&age=30`, { method: 'GET' });
        assert.equal(resGet.statusCode, 200);
        assert.equal(resGet.json.method, 'GET');
        assert.equal(resGet.json.query.user, 'alice');
        assert.equal(resGet.json.query.age, '30');
        console.log('✓ GET route passed');

        // Test POST
        const resPost = await request(`${baseUrl}/api/test`, { method: 'POST' });
        assert.equal(resPost.statusCode, 201);
        assert.equal(resPost.json.method, 'POST');
        console.log('✓ POST route passed');

        // Test PUT
        const resPut = await request(`${baseUrl}/api/test`, { method: 'PUT' });
        assert.equal(resPut.statusCode, 200);
        assert.equal(resPut.json.method, 'PUT');
        console.log('✓ PUT route passed');

        // Test DELETE
        const resDelete = await request(`${baseUrl}/api/test`, { method: 'DELETE' });
        assert.equal(resDelete.statusCode, 200);
        assert.equal(resDelete.json.method, 'DELETE');
        console.log('✓ DELETE route passed');

        // Test Static file serving
        const resStaticTxt = await request(`${baseUrl}/static/hello.txt`, { method: 'GET' });
        assert.equal(resStaticTxt.statusCode, 200);
        assert.equal(resStaticTxt.body, 'Hello Static World!');
        assert.ok(resStaticTxt.headers['content-type'].includes('text/plain'));
        console.log('✓ Static text file serving passed');

        const resStaticJson = await request(`${baseUrl}/static/sample.json`, { method: 'GET' });
        assert.equal(resStaticJson.statusCode, 200);
        assert.equal(resStaticJson.json.message, 'Static JSON');
        assert.ok(resStaticJson.headers['content-type'].includes('application/json'));
        console.log('✓ Static JSON file serving passed');

        // Test 404 for unknown route
        const res404 = await request(`${baseUrl}/unknown-route`, { method: 'GET' });
        assert.equal(res404.statusCode, 404);
        assert.equal(res404.json.error, 'Not found');
        console.log('✓ 404 handling passed');

        // Test directory traversal prevention
        const resTraversal = await request(`${baseUrl}/static/../../core/source-installer.js`, { method: 'GET' });
        assert.equal(resTraversal.statusCode, 404);
        console.log('✓ Path traversal protection passed');

    } finally {
        await new Promise(r => app.close(r));
        // Clean up temp test directory
        await fs.rm(tempDir, { recursive: true, force: true });
    }

    console.log('--- All WebServer tests passed successfully! ---');
}

testWebServer().catch(err => {
    console.error('WebServer test failed:', err);
    process.exit(1);
});
