import http from 'node:http';

import { WebServer } from './web-server.js';

/**
 * @typedef {http.IncomingMessage & {pathname:string,query:URLSearchParams,body:object}} Request
 * @typedef {http.ServerResponse & {json:(data:object,statusCode?:number)=>void,html:(html:string,statusCode?:number)=>void,status:(code:number)=>Response}} Response
 * @typedef {object} ParameterDef
 * @property {string} ParameterDef.type the type of the parameter
 * @property {string} ParameterDef.description the description of the parameter
 * @typedef {object} SupportedApi
 * @property {string} SupportedApi.pathname the pathname of the API
 * @property {string} SupportedApi.description the description of the API
 * @property {"GET"|"POST"|"PUT"|"DELETE"} SupportedApi.method the HTTP method of the API * 
 * @property {{query?:{[p:string]:ParameterDef},body?:{[p:string]:ParameterDef}}} SupportedApi.arguments the arguments required by the API
 * @property {(server:WebServer, req:Request,res:Response)=>void} SupportedApi.handler the function to handle the API request
 */


// create a function to register a source, here is what it does
// 1. create a server listening on a random port
// 2. register the source with the registry center using the server's address and port
// 3. when the server is closing, remove the source from the registry center via /delete

/**
 * 
 * @param {string} name source name
 * @param {string} description what the source is for
 * @param {SupportedApi[] | {[name:string]: SupportedApi} | Function} implement route and callback mappings or legacy handler
 * @param {string} registerCenterUrl the URL of the registry center
 * @param {string} [apiKey] optional API key for authentication with registry center
 * @returns {Promise<object>}
 */
export function registerSource(name, description, implement, registerCenterUrl, apiKey) {
    // make sure all the parameters are valid
    if (typeof name !== 'string' || !name) throw new Error('Invalid name');
    if (typeof description !== 'string' || !description) throw new Error('Invalid description');
    if (!implement || (typeof implement !== 'function' && typeof implement !== 'object')) {
        throw new Error('Invalid implement function or mapping');
    }
    if (typeof registerCenterUrl !== 'string' || !registerCenterUrl) throw new Error('Invalid registerCenterUrl');
    const registrationUrl = new URL(registerCenterUrl);

    // Determine effective API key
    let effectiveApiKey;
    if (apiKey !== undefined) {
        effectiveApiKey = apiKey;
    } else if (registrationUrl.searchParams.get('apiKey')) {
        effectiveApiKey = registrationUrl.searchParams.get('apiKey');
    } else if (registrationUrl.searchParams.get('api_key')) {
        effectiveApiKey = registrationUrl.searchParams.get('api_key');
    } else if (process.env.REGISTRY_API_KEY) {
        effectiveApiKey = process.env.REGISTRY_API_KEY;
    } else {
        effectiveApiKey = 'rc_live_secret_key_2026';
    }

    // Normalize implement into list of SupportedApi objects
    let apiList = [];
    if (Array.isArray(implement)) {
        apiList = implement.map(api => ({
            name: api.name || api.pathname?.replace(/^\//, '') || 'api',
            pathname: api.pathname ? (api.pathname.startsWith('/') ? api.pathname : `/${api.pathname}`) : `/${api.name || 'api'}`,
            description: api.description || '',
            method: (api.method || 'GET').toUpperCase(),
            arguments: api.arguments || {},
            handler: api.handler
        }));
    } else if (typeof implement === 'object') {
        apiList = Object.entries(implement).map(([key, api]) => {
            const rawPath = api.pathname || (key.startsWith('/') ? key : `/${key}`);
            const pathname = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
            return {
                name: api.name || key.replace(/^\//, ''),
                pathname,
                description: api.description || '',
                method: (api.method || 'GET').toUpperCase(),
                arguments: api.arguments || {},
                handler: api.handler || (typeof api === 'function' ? api : null)
            };
        });
    }

    return new Promise((resolve, reject) => {
        let registeredId = null;
        let removePromise = null;
        let registrationReq = null;

        const server = new WebServer();
        
        // 1. Mount supported APIs on server
        for (const api of apiList) {
            if (typeof api.handler === 'function') {
                const method = api.method.toLowerCase();
                const routeHandler = (req, res) => {
                    if (api.handler.length >= 3) {
                        api.handler(server, req, res);
                    } else {
                        api.handler(req, res);
                    }
                };
                if (typeof server[method] === 'function') {
                    server[method](api.pathname, routeHandler);
                } else {
                    server.all(api.pathname, routeHandler);
                }
            }
        }

        // 2. Handle /run endpoint: return metadata of supported APIs (or call legacy function)
        server.get('/run', (req, res) => {
            if (typeof implement === 'function') {
                if (implement.length >= 3) {
                    return implement(server, req, res);
                } else {
                    return implement(req, res);
                }
            }

            const { address, port } = server.address();
            const host = req.headers.host || `${address}:${port}`;
            const baseUrl = `http://${host}`;

            const metadata = apiList.map(api => ({
                name: api.name,
                description: api.description,
                method: api.method,
                arguments: api.arguments || {},
                apiUrl: `${baseUrl}${api.pathname}`
            }));

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(metadata));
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
                    if (effectiveApiKey) {
                        deleteUrl.searchParams.set('apiKey', effectiveApiKey);
                    }

                    const reqOptions = {
                        method: 'DELETE',
                        headers: effectiveApiKey ? { 'x-api-key': effectiveApiKey } : {}
                    };

                    const req = http.request(deleteUrl, reqOptions, (res) => {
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
                if (effectiveApiKey) {
                    registrationUrl.searchParams.set('apiKey', effectiveApiKey);
                }
                const reqOptions = {
                    headers: effectiveApiKey ? { 'x-api-key': effectiveApiKey } : {}
                };
                registrationReq = http.get(registrationUrl, reqOptions, (res) => {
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
