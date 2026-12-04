import http from 'node:http';

import { WebServer } from './web-server.js';

/**
 * @typedef {http.IncomingMessage & {pathname:string,query:URLSearchParams,body:object}} Request
 * @typedef {http.ServerResponse & {json:(data:object,statusCode?:number)=>void,html:(html:string,statusCode?:number)=>void,status:(code:number)=>Response}} Response
 */

// create a function to register a source, here is what it does
// 1. create a server listening on a random port
// 2. register the source with the registry center using the server's address and port
// 3. when the server is closing, remove the source from the registry center via /delete

/**
 * 
 * @param {string} name source name
 * @param {string} description what the source is for
 * @param {(server:WebServer, req:Request,res:Response)=>void} implement the implementation of the source when /run is requested
 * @param {string} registerCenterUrl the URL of the registry center
 * @returns {Promise<object>}
 */
export function registerSource(name, description, implement, registerCenterUrl) {
    // make sure all the parameters are valid
    if (typeof name !== 'string' || !name) throw new Error('Invalid name');
    if (typeof description !== 'string' || !description) throw new Error('Invalid description');
    if (typeof implement !== 'function') throw new Error('Invalid implement function');
    if (typeof registerCenterUrl !== 'string' || !registerCenterUrl) throw new Error('Invalid registerCenterUrl');
    const registrationUrl = new URL(registerCenterUrl);

    return new Promise((resolve, reject) => {
        let registeredId = null;
        let removePromise = null;
        let registrationReq = null;

        const server = new WebServer();
        
        server.get('/run', (req, res) => {
            if (implement.length >= 3) {
                implement(server, req, res);
            } else {
                implement(req, res);
            }
        });

        server.all('*', (req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ name, description }));
        });

        const removeSourceFromRegistry = () => {
            if (!registeredId) {
                return Promise.resolve(null);
            }
            if (!removePromise) {
                removePromise = new Promise((resolveDelete) => {
                    const deleteUrl = new URL('/delete', registrationUrl);
                    deleteUrl.search = '';
                    deleteUrl.searchParams.set('id', registeredId);

                    const req = http.request(deleteUrl, { method: 'DELETE' }, (res) => {
                        let data = '';
                        res.on('data', chunk => data += chunk);
                        res.on('end', () => {
                            try {
                                const parsed = JSON.parse(data);
                                resolveDelete(parsed);
                            } catch {
                                resolveDelete({ success: res.statusCode >= 200 && res.statusCode < 300, data });
                            }
                        });
                    });

                    req.on('error', (err) => {
                        console.error('Failed to remove source from registry center:', err.message);
                        resolveDelete({ success: false, error: err.message });
                    });

                    req.setTimeout(5000, () => {
                        req.destroy(new Error('Deletion request timed out'));
                    });

                    req.end();
                });
            }
            return removePromise;
        };

        const originalClose = server.close.bind(server);
        server.close = function (cb) {
            if (registrationReq && !registrationReq.destroyed) {
                registrationReq.destroy();
            }
            server.closeIdleConnections?.();
            const deleteP = removeSourceFromRegistry();
            return originalClose((err) => {
                deleteP.finally(() => {
                    if (typeof cb === 'function') {
                        cb(err);
                    }
                });
            });
        };

        server.on('close', () => {
            removeSourceFromRegistry();
        });

        const handleSignal = () => {
            server.close();
        };
        process.on('SIGINT', handleSignal);
        process.on('SIGTERM', handleSignal);

        server.on('close', () => {
            process.off('SIGINT', handleSignal);
            process.off('SIGTERM', handleSignal);
        });

        const fail = (error) => {
            server.close();
            reject(error);
        };

        server.once('error', reject);
        // Port 0 lets the operating system choose an available port.
        server.listen(0, '127.0.0.1', () => {
            const { address, port } = server.address();
            const callbackUrl = `http://${address}:${port}/run`;
            try {
                registrationUrl.searchParams.set('name', name);
                registrationUrl.searchParams.set('description', description);
                registrationUrl.searchParams.set('callbackUrl', callbackUrl);
                registrationReq = http.get(registrationUrl, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        let parsed = null;
                        try {
                            parsed = JSON.parse(data);
                        } catch {}

                        if (res.statusCode < 200 || res.statusCode >= 300) {
                            const detail = parsed?.error || parsed?.message || data?.trim();
                            const message = detail
                                ? `Registration failed with status ${res.statusCode}: ${detail}`
                                : `Registration failed with status ${res.statusCode}`;
                            const err = new Error(message);
                            err.statusCode = res.statusCode;
                            if (detail) err.reason = detail;
                            return fail(err);
                        }

                        if (!parsed || !parsed.id) {
                            const detail = parsed?.error || parsed?.message || 'Invalid response format';
                            const err = new Error(`Registration failed: ${detail}`);
                            return fail(err);
                        }

                        registeredId = parsed.id;
                        Object.defineProperty(parsed, 'server', {
                            value: server,
                            enumerable: false,
                            writable: true,
                            configurable: true
                        });
                        resolve(parsed);
                    });
                }).on('error', fail);
            } catch (err) {
                fail(err);
            }
        });
    });
}
