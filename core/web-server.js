import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {http.IncomingMessage & {pathname:string,query:URLSearchParams,body:object}} Request
 * @typedef {http.ServerResponse & {json:(data:object,statusCode?:number)=>void,html:(html:string,statusCode?:number)=>void,status:(code:number)=>Response}} Response
 */


const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8'
};

/**
 * Lightweight, robust WebServer supporting method routing and static file serving.
 */
export class WebServer {
    constructor(options = {}) {
        this.options = options;
        this.routes = [];
        this.staticMounts = [];
        /**
         * Default 404 Not Found handler.
         * @param {Request} req The incoming HTTP request object
         * @param {Response} res The HTTP response object to send data back to the client
         */
        this.notFoundHandler = (req, res) => {
            if (!res.headersSent) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Not found' }));
            }
        };
        /**
         * Default error handler.
         * @param {Error} err The error object
         * @param {Request} req The incoming HTTP request object
         * @param {Response} res The HTTP response object to send data back to the client
         */
        this.errorHandler = (err, req, res) => {
            console.error('Unhandled server error:', err);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Internal Server Error' }));
            }
        };

        this.httpServer = http.createServer((req, res) => {
            this._handleRequest(req, res);
        });
    }
    /**
     * 
     * @param {string} path The route path
     * @param  {...(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    get(path, ...handlers) {
        return this._addRoute('GET', path, handlers);
    }

    /**
     * Register a route handler for POST requests.
     * @param {string} path The route path
     * @param  {...(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    post(path, ...handlers) {
        return this._addRoute('POST', path, handlers);
    }

    /**
     * Register a route handler for PUT requests.
     * @param {string} path The route path
     * @param  {...(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    put(path, ...handlers) {
        return this._addRoute('PUT', path, handlers);
    }

    /**
     * Register a route handler for DELETE requests.
     * @param {string} path The route path
     * @param  {...(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    delete(path, ...handlers) {
        return this._addRoute('DELETE', path, handlers);
    }

    /**
     * Register a route handler matching all HTTP methods.
     * @param {string} path The route path
     * @param  {...(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    all(path, ...handlers) {
        return this._addRoute('*', path, handlers);
    }

    /**
     * Register general middleware or sub-path handler.
     * @param {string|function} pathOrHandler The route path or the handler function
     * @param  {...(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    use(pathOrHandler, ...handlers) {
        if (typeof pathOrHandler === 'function') {
            return this._addRoute('*', '*', [pathOrHandler, ...handlers]);
        }
        return this._addRoute('*', pathOrHandler, handlers);
    }

    /**
     * Mount a directory for serving static files.
     * @param {string} routePrefix - e.g. '/' or '/static'
     * @param {string} rootDir - directory path on disk
     */
    serveStatic(routePrefix, rootDir) {
        const prefix = routePrefix.startsWith('/') ? routePrefix : `/${routePrefix}`;
        const cleanPrefix = prefix.endsWith('/') && prefix !== '/' ? prefix.slice(0, -1) : prefix;
        this.staticMounts.push({
            prefix: cleanPrefix,
            dir: path.resolve(rootDir)
        });
        return this;
    }

    /**
     * Alias for serveStatic.
     */
    static(routePrefix, rootDir) {
        return this.serveStatic(routePrefix, rootDir);
    }

    /**
     * Custom 404 handler.
     */
    setNotFoundHandler(handler) {
        if (typeof handler === 'function') {
            this.notFoundHandler = handler;
        }
        return this;
    }

    /**
     * Custom error handler.
     */
    setErrorHandler(handler) {
        if (typeof handler === 'function') {
            this.errorHandler = handler;
        }
        return this;
    }

    /**
     * Add a route handler for the specified HTTP method and path.
     * @param {"GET"|"POST"|"PUT"|"DELETE"|"*"} method The HTTP method
     * @param {string} routePath The route path
     * @param {(req:Request,res:Response)=>void} handlers The route handlers
     * @returns {WebServer} The current WebServer instance for chaining
     */
    _addRoute(method, routePath, handlers) {
        const flatHandlers = handlers.flat();
        for (const handler of flatHandlers) {
            if (typeof handler !== 'function') {
                throw new TypeError(`Handler for route ${method} ${routePath} must be a function`);
            }
            this.routes.push({
                method: method.toUpperCase(),
                path: routePath,
                handler
            });
        }
        return this;
    }

    /**
     * Handle an incoming HTTP request and send an appropriate response.
     * @param {Request} req The incoming HTTP request object
     * @param {Response} res The HTTP response object to send data back to the client
     * @returns {Promise<void>} Resolves when the request has been fully handled
     */
    async _handleRequest(req, res) {
        try {
            // Enhance request with parsed URL and query parameters
            const host = req.headers.host || 'localhost';
            const parsedUrl = new URL(req.url, `http://${host}`);
            req.pathname = parsedUrl.pathname;
            req.searchParams = parsedUrl.searchParams;
            req.query = Object.fromEntries(parsedUrl.searchParams.entries());

            // Enhance response with utility helpers while keeping native APIs intact

            /**
             * Set the HTTP status code for the response.
             * @param {number} code The HTTP status code to set
             * @returns {Response} The response object for chaining
             */
            res.status = (code) => {
                res.statusCode = code;
                return res;
            };
            /**
             * Send a JSON response with the specified data and status code.
             * @param {*} data The data to be sent as JSON
             * @param {number} statusCode The HTTP status code for the response
             */
            res.json = (data, statusCode = res.statusCode || 200) => {
                res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(data));
            };
            /**
             * Send an HTML response with the specified content and status code.
             * @param {string} html The HTML content to be sent
             * @param {number} statusCode The HTTP status code for the response
             */
            res.html = (html, statusCode = res.statusCode || 200) => {
                res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(html);
            };
            res.send = (body, statusCode = res.statusCode || 200) => {
                if (typeof body === 'object' && body !== null && !(body instanceof Buffer)) {
                    return res.json(body, statusCode);
                }
                res.writeHead(statusCode);
                res.end(body);
            };

            const reqMethod = (req.method || 'GET').toUpperCase();
            const reqPath = req.pathname;

            // Parse request body for methods with payload
            req.body = null;
            if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(reqMethod)) {
                const chunks = [];
                for await (const chunk of req) {
                    chunks.push(chunk);
                }
                const rawBody = Buffer.concat(chunks).toString('utf-8');
                if (rawBody) {
                    try {
                        req.body = JSON.parse(rawBody);
                    } catch {
                        req.body = rawBody;
                    }
                } else {
                    req.body = {};
                }
            }

            // 1. Try static file serving for GET / HEAD requests
            if (reqMethod === 'GET' || reqMethod === 'HEAD') {
                const served = await this._tryServeStatic(req, res);
                if (served) return;
            }

            // 2. Route matching
            for (const route of this.routes) {
                if (route.method !== '*' && route.method !== reqMethod) {
                    continue;
                }

                if (this._matchPath(route.path, reqPath)) {
                    let nextCalled = false;
                    const next = (err) => {
                        if (err) throw err;
                        nextCalled = true;
                    };

                    await route.handler(req, res, next);

                    if (!nextCalled || res.writableEnded) {
                        return;
                    }
                }
            }

            // 3. Fallback to 404 handler
            if (!res.writableEnded) {
                await this.notFoundHandler(req, res);
            }
        } catch (err) {
            this.errorHandler(err, req, res);
        }
    }

    _matchPath(routePath, reqPath) {
        if (routePath === '*' || routePath === reqPath) {
            return true;
        }
        // Normalized matching without trailing slash
        const normalizedRoute = routePath.length > 1 && routePath.endsWith('/')
            ? routePath.slice(0, -1)
            : routePath;
        const normalizedReq = reqPath.length > 1 && reqPath.endsWith('/')
            ? reqPath.slice(0, -1)
            : reqPath;

        return normalizedRoute === normalizedReq;
    }

    async _tryServeStatic(req, res) {
        for (const mount of this.staticMounts) {
            const { prefix, dir } = mount;

            let relativePath;
            if (prefix === '/') {
                relativePath = req.pathname.slice(1);
            } else if (req.pathname === prefix) {
                relativePath = '';
            } else if (req.pathname.startsWith(`${prefix}/`)) {
                relativePath = req.pathname.slice(prefix.length + 1);
            } else {
                continue;
            }

            // Prevent path traversal attacks
            const safeRelativePath = path.normalize(relativePath).replace(/^(\.\.(\/|\\|$))+/, '');
            let targetPath = path.resolve(dir, safeRelativePath);

            // Ensure target is within the mounted directory
            if (!targetPath.startsWith(dir)) {
                continue;
            }

            try {
                let stat = await fsp.stat(targetPath);
                if (stat.isDirectory()) {
                    const indexPath = path.join(targetPath, 'index.html');
                    try {
                        const indexStat = await fsp.stat(indexPath);
                        if (indexStat.isFile()) {
                            targetPath = indexPath;
                            stat = indexStat;
                        } else {
                            continue;
                        }
                    } catch {
                        continue;
                    }
                }

                if (stat.isFile()) {
                    const ext = path.extname(targetPath).toLowerCase();
                    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

                    res.writeHead(200, {
                        'Content-Type': contentType,
                        'Content-Length': stat.size
                    });

                    if (req.method === 'HEAD') {
                        res.end();
                        return true;
                    }

                    await new Promise((resolve, reject) => {
                        const stream = fs.createReadStream(targetPath);
                        stream.pipe(res);
                        stream.on('end', resolve);
                        stream.on('error', reject);
                    });
                    return true;
                }
            } catch {
                // File does not exist in this static mount, fall through to next
            }
        }
        return false;
    }

    /**
     * Start listening for connections.
     */
    listen(...args) {
        this.httpServer.listen(...args);
        return this;
    }

    /**
     * Close the server.
     */
    close(callback) {
        return this.httpServer.close(callback);
    }

    /**
     * Returns the bound address and port.
     */
    address() {
        return this.httpServer.address();
    }

    /**
     * Closes idle keep-alive connections.
     */
    closeIdleConnections() {
        return this.httpServer.closeIdleConnections?.();
    }

    /**
     * Event listener helpers delegating to http.Server.
     */
    on(event, listener) {
        this.httpServer.on(event, listener);
        return this;
    }

    once(event, listener) {
        this.httpServer.once(event, listener);
        return this;
    }

    off(event, listener) {
        this.httpServer.off(event, listener);
        return this;
    }

    removeListener(event, listener) {
        this.httpServer.removeListener(event, listener);
        return this;
    }
}

export default WebServer;
