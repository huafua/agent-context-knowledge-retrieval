import assert from 'node:assert/strict';
import http from 'node:http';
import { registerSource } from '../core/source-installer.js';

async function fetchSources() {
    return new Promise((resolve, reject) => {
        http.get('http://127.0.0.1:3000/sources', (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(JSON.parse(data)));
        }).on('error', reject);
    });
}

async function fetchSourceById(id) {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:3000/source?id=${encodeURIComponent(id)}`, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(JSON.parse(data)));
        }).on('error', reject);
    });
}

async function runTest() {
    console.log('\nTesting registerSource and auto-deregistration on server close...');

    const initialSources = await fetchSources();
    console.log(`Initial sources count: ${initialSources.length}`);

    // Register a temporary test source
    const result = await registerSource(
        'test-temporary-source',
        'temporary source for automated testing',
        (req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok' }));
        },
        'http://127.0.0.1:3000/register'
    );

    assert.ok(result.success, 'Registration should be successful');
    assert.ok(result.id, 'Should have received an ID');
    const registeredId = result.id;
    console.log(`Registered test source ID: ${registeredId}`);

    // Verify source is in /sources and /source?id=...
    const sourcesAfterReg = await fetchSources();
    const foundSource = sourcesAfterReg.find(s => s.id === registeredId);
    assert.ok(foundSource, 'Newly registered source must appear in /sources');

    const sourceDetail = await fetchSourceById(registeredId);
    assert.ok(sourceDetail, 'Source details should be queryable by ID');
    assert.equal(sourceDetail.id, registeredId);
    console.log('Verified: source appears in registry center.');

    // Close the server and wait for close
    console.log('Closing server...');
    await new Promise((resolve, reject) => {
        result.server.close((err) => {
            if (err) reject(err);
            else resolve();
        });
    });

    // Verify source has been removed from registry center
    const sourcesAfterClose = await fetchSources();
    const foundSourceAfterClose = sourcesAfterClose.find(s => s.id === registeredId);
    assert.equal(foundSourceAfterClose, undefined, 'Source must be removed from /sources after server close');

    const sourceDetailAfterClose = await fetchSourceById(registeredId);
    assert.equal(sourceDetailAfterClose, null, 'Source must return null from /source after server close');
    console.log('Verified: source was successfully removed from registry center on server close!');

    // Test duplicate registration rejection gives clear error message
    console.log('Testing that duplicate registration failure includes specific reason...');
    const activeDupSource = await registerSource('dup-source-tester', 'tester', () => {}, 'http://127.0.0.1:3000/register');
    try {
        await assert.rejects(
            () => registerSource('dup-source-tester', 'duplicate test', () => {}, 'http://127.0.0.1:3000/register'),
            (err) => {
                assert.ok(err instanceof Error);
                assert.ok(
                    err.message.includes("Source 'dup-source-tester' already registered, please confirm"),
                    `Expected error message to contain reason, got: ${err.message}`
                );
                console.log('✓ Caught expected detailed error:', err.message);
                return true;
            }
        );
    } finally {
        await new Promise(r => activeDupSource.server.close(r));
    }

    console.log('All tests passed successfully.');
}

runTest().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
});
