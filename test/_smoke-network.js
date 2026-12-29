/** Smoke fixture firewall: only the fixture servers explicitly registered below
 * may receive TCP connections. External HTTP responses must be in-process
 * fixtures for exact URLs. Record every unexpected attempt, even if app code
 * catches the resulting exception. Never alter production URL validation.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

export function installSmokeNetwork() {
	const ports = new Set();
	const mocks = [];
	const denied = [];
	const reject = (reason) => {
		denied.push(reason);
		console.error('smoke-network: blocked unexpected operation: ' + reason);
		throw new Error('smoke-network: ' + reason);
	};
	const allowed = (host, port) => host === '127.0.0.1' && ports.has(Number(port));
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
		if (url.protocol === 'http:' && allowed(url.hostname, url.port)) return originalFetch(input, init);
		for (const match of mocks) {
			const result = match(url, method, init);
			if (result !== undefined) return result;
		}
		return reject(method + ' ' + url.origin + url.pathname);
	};
	const originalConnect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function(...args) {
		const normalized = Array.isArray(args[0]) ? args[0] : args;
		const first = normalized[0];
		const options = first && typeof first === 'object' ? first : null;
		const host = options ? options.host ?? 'localhost' : typeof first === 'number' ? normalized[1] ?? 'localhost' : '';
		const port = options?.port ?? (typeof first === 'number' ? first : undefined);
		if (options?.path || !allowed(host, port)) return reject('TCP ' + host + ':' + port);
		return originalConnect.apply(this, args);
	};
	// The Node listener uses lookup even for numeric loopback. Permit only
	// this numeric literal (no name resolution); reject before DNS machinery
	// for any other host.
	const blockDns = (namespace) => {
		for (const key of Object.getOwnPropertyNames(namespace)) {
			if ((key === 'lookup' || key === 'lookupService' || key === 'reverse' || /^resolve/.test(key)) && typeof namespace[key] === 'function') {
				const original = namespace[key];
				namespace[key] = function(host, ...args) {
					if (key === 'lookup' && host === '127.0.0.1') return original.call(this, host, ...args);
					return reject('DNS ' + key);
				};
			}
		}
	};
	blockDns(dns);
	blockDns(dns.promises);
	blockDns(dns.Resolver.prototype);
	blockDns(dns.promises.Resolver.prototype);
	dgram.Socket.prototype.send = () => reject('UDP send');
	for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
		childProcess[key] = () => reject('subprocess ' + key);
	}
	// The smoke host has no installed Douyin CLI. Its capability probe asks
	// only these three metadata questions; simulate "not installed" and do not
	// run the command. No other subprocess is permitted.
	const cliProbeArgs = new Set([JSON.stringify(['--version']), JSON.stringify(['-h']), JSON.stringify(['video', '-h'])]);
	childProcess.execFile = (file, args, options, callback) => {
		if (file === 'douyin-open-cli' && cliProbeArgs.has(JSON.stringify(args)) &&
			typeof callback === 'function') {
			queueMicrotask(() => callback(Object.assign(new Error('synthetic CLI not installed'), { code: 'ENOENT' }), '', ''));
			return undefined;
		}
		return reject('subprocess execFile ' + basename(String(file)));
	};
	syncBuiltinESMExports();
	return {
		allowServer(server) {
			const address = server.address();
			assert.equal(address?.address, '127.0.0.1', 'smoke fixture must listen on loopback only');
			ports.add(address.port);
		},
		addMock(match) { mocks.push(match); },
		assertNoUnexpectedNetwork() { assert.deepEqual(denied, [], 'no undeclared networking or subprocesses, including caught failures'); },
	};
}
