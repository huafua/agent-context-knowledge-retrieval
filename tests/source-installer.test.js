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

    // Test API Key validation in registerSource
    console.log('Testing registerSource API key validation failure handling...');
    await assert.rejects(
        () => registerSource('no-key-tester', 'tester', () => {}, 'http://127.0.0.1:3000/register', ''),
        (err) => {
            assert.ok(err instanceof Error);
            assert.ok(
                err.message.includes('API key is required') || err.message.includes('API Key'),
                `Expected error to state API key is required, got: ${err.message}`
            );
            console.log('✓ Caught expected missing API key error in registerSource:', err.message);
            return true;
        }
    );

    await assert.rejects(
        () => registerSource('invalid-key-tester', 'tester', () => {}, 'http://127.0.0.1:3000/register', 'non-existent-key'),
        (err) => {
            assert.ok(err instanceof Error);
            assert.ok(
                err.message.includes('Invalid API key') || err.statusCode === 401,
                `Expected error to state invalid API key, got: ${err.message}`
            );
            console.log('✓ Caught expected invalid API key error in registerSource:', err.message);
            return true;
        }
    );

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

    // Test SupportedApi route mapping and metadata reflection on /run
    console.log('Testing SupportedApi mapping and metadata reflection on /run...');
    const supportedApiSource = await registerSource(
        'supported-api-test-source',
        'testing SupportedApi reflection',
        [
            {
                name: 'get_all_employees',
                pathname: '/get_all_employees',
                description: "get all employees' detail informations",
                method: 'GET',
                arguments: {},
                handler: (server, req, res) => {
                    res.json({ count: 2, employees: [{ id: 'E1', name: 'Alice' }, { id: 'E2', name: 'Bob' }] });
                }
            },
            {
                name: 'get_employee_detail',
                pathname: '/get_employee_detail',
                description: 'get one employee detail by id',
                method: 'POST',
                arguments: {
                    body: {
                        id: {
                            type: 'string',
                            description: 'employee id'
                        }
                    }
                },
                handler: (server, req, res) => {
                    const id = req.body?.id;
                    if (id === 'E1') {
                        res.json({ id: 'E1', name: 'Alice' });
                    } else {
                        res.json({ error: 'not found' }, 404);
                    }
                }
            }
        ],
        'http://127.0.0.1:3000/register'
    );

    try {
        // Query /run via registry center
        const runRes = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:3000/run?source_id=${supportedApiSource.id}`, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => resolve(JSON.parse(data)));
            }).on('error', reject);
        });

        assert.equal(runRes.success, true);
        assert.ok(Array.isArray(runRes.data), 'Metadata returned on /run must be an array');
        assert.equal(runRes.data.length, 2);

        const api1 = runRes.data.find(a => a.name === 'get_all_employees');
        assert.ok(api1, 'get_all_employees metadata must be present');
        assert.equal(api1.description, "get all employees' detail informations");
        assert.ok(api1.apiUrl.endsWith('/get_all_employees'), 'apiUrl must be absolute URL ending with /get_all_employees');

        const api2 = runRes.data.find(a => a.name === 'get_employee_detail');
        assert.ok(api2, 'get_employee_detail metadata must be present');
        assert.equal(api2.description, 'get one employee detail by id');
        assert.ok(api2.arguments.body.id, 'arguments must contain body.id definition');
        assert.ok(api2.apiUrl.endsWith('/get_employee_detail'), 'apiUrl must be absolute URL ending with /get_employee_detail');
        console.log('✓ Metadata successfully reflected on /run with expected SupportedApi schemas');

        // Test direct execution of api1
        const api1Res = await new Promise((resolve, reject) => {
            http.get(api1.apiUrl, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => resolve(JSON.parse(data)));
            }).on('error', reject);
        });
        assert.equal(api1Res.count, 2);
        console.log('✓ Direct GET to apiUrl executed handler successfully');

        // Test direct POST to api2 with JSON body
        const api2Url = new URL(api2.apiUrl);
        const api2Res = await new Promise((resolve, reject) => {
            const req = http.request(api2Url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => resolve(JSON.parse(data)));
            });
            req.on('error', reject);
            req.end(JSON.stringify({ id: 'E1' }));
        });
        assert.equal(api2Res.id, 'E1');
        assert.equal(api2Res.name, 'Alice');
        console.log('✓ Direct POST with body payload executed handler successfully');

    } finally {
        await new Promise(r => supportedApiSource.server.close(r));
    }

    console.log('All tests passed successfully.');
}

runTest().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
});
