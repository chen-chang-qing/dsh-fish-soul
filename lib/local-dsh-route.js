import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

function sameMachineAddress(hostname, interfaces) {
	const ip = hostname.replace(/^\[|\]$/g, '');
	if (isIP(ip) === 0) return false;
	if (ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'))) return true;
	try {
		return Object.values(interfaces ?? networkInterfaces()).flat().some((info) => !info?.internal && info?.address === ip);
	} catch { return false; }
}

export function requireSameMachineHttpUrl(raw, interfaces) {
	let endpoint;
	try { endpoint = new URL(raw); } catch {
		throw new Error('本机模型接口地址无效');
	}
	if (!['http:', 'https:'].includes(endpoint.protocol) ||
		endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
		!sameMachineAddress(endpoint.hostname, interfaces)) {
		throw new Error('模型接口须使用本机 IP，不能使用云端、其他局域网主机或含凭据的 URL');
	}
	return endpoint.href;
}

/**
 * Verify an explicit custom DSH provider against effective profile settings.
 * A name like "local", a provider catalog default, and a reachable private
 * network host do not establish that requests stay on this machine.
 */
export function requireLocalDshRoute(ctx, selection, interfaces) {
	const { provider, model } = selection ?? {};
	if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
		throw new Error('本地鱼会话需要明确选定提供方和模型');
	}
	const llm = ctx.get?.('llm');
	const settings = ctx.get?.('settings');
	const declared = llm?.listConfigurableProviders?.()?.filter((entry) => entry.provider === provider);
	const [route] = declared ?? [];
	if (declared?.length !== 1 || route.declared !== true || route.error ||
		typeof route.settingsNs !== 'string' || !Array.isArray(route.settingsPath) || route.baseURLEnv?.length) {
		throw new Error('不能核实此提供方是显式配置的本机模型');
	}
	const entries = settings?.describe?.({ redactSecrets: true });
	let profile = entries?.find((entry) => entry.ns === route.settingsNs)?.value;
	for (const key of route.settingsPath) {
		profile = profile && Object.hasOwn(profile, key) ? profile[key] : undefined;
	}
	if (typeof profile?.baseURL !== 'string' || !Array.isArray(profile.models) ||
		!profile.models.some((entry) => entry.id === model)) {
		throw new Error('本机提供方须明确配置接口地址和模型');
	}
	// DSH's custom pi-ai provider applies the explicit route baseURL to its
	// catalog. Do not accept unverified endpoint overrides from profile data.
	if (Object.keys(profile.modelOverrides ?? {}).length > 0 ||
		profile.models.some((entry) => entry.baseURL !== undefined || entry.baseUrl !== undefined)) {
		throw new Error('本地鱼会话不接受模型端点覆盖');
	}
	return { provider, model, baseURL: requireSameMachineHttpUrl(profile.baseURL, interfaces) };
}
