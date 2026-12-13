// Fish shares its journal, memory, digest and vector workers across its sessions.
// Once the store is used by a local session, background jobs that read it must
// remain on-device even after restart, archive, or a configuration reload.
import { getKv, setKv } from './db.js';

const STORE_KEY = 'fish.local-session-memory';
const local = 'dsh-local:%';

const externalFlags = (cfg) => [
	cfg.qq?.enabled, cfg.bili?.enabled, cfg.douyin?.enabled,
	cfg.voice?.enabled, cfg.voice?.desktopTts, cfg.tools?.web?.enabled,
	cfg.relay?.enabled, cfg.proactive?.diary?.qzone
];

export function hasExternalFishFeatures(cfg) {
	return externalFlags(cfg).some((value) => value === true);
}

export function enablesExternalFishFeature(previous, next) {
	const before = externalFlags(previous);
	return externalFlags(next).some((value, i) => value === true && before[i] !== true);
}

export function createLocalFishPolicy(db) {
	let locked = getKv(db, STORE_KEY, false) === true;
	if (!locked) {
		// Prior builds already recorded the channel ID. Include archived
		// sessions and imported local memory; neither may silently go remote.
		if (db.prepare('SELECT 1 FROM chat_session WHERE channel_id LIKE ? LIMIT 1').get(local) ||
			db.prepare('SELECT 1 FROM memory WHERE channel_id LIKE ? LIMIT 1').get(local) ||
			db.prepare("SELECT 1 FROM kv WHERE key LIKE 'journal.pending.dsh-local:%' LIMIT 1").get()) {
			setKv(db, STORE_KEY, true);
			locked = true;
		}
	}
	return {
		enable() {
			if (locked) return;
			setKv(db, STORE_KEY, true);
			locked = true;
		},
		active(config) { return locked || config.sessions?.localOnly === true; },
		restrict(config) {
			if (!this.active(config)) return config;
			return {
				...config, sessions: { ...config.sessions, localOnly: true },
				qq: { ...config.qq, enabled: false }, bili: { ...config.bili, enabled: false },
				douyin: { ...config.douyin, enabled: false },
				voice: { ...config.voice, enabled: false, desktopTts: false },
				tools: { ...config.tools, web: { ...config.tools?.web, enabled: false } },
				relay: { ...config.relay, enabled: false },
				proactive: { ...config.proactive, diary: { ...config.proactive?.diary, qzone: false } }
			};
		}
	};
}
