// Desktop fish shares summarized memory only with the explicitly bound owner QQ DM.
// Keep the durable marker so restart and legacy desktop sessions retain the boundary.
import { getKv, setKv } from './db.js';

const STORE_KEY = 'fish.local-session-memory';
const local = 'dsh-local:%';

const externalFlags = (cfg) => [
	cfg.bili?.enabled, cfg.douyin?.enabled,
	cfg.voice?.enabled, cfg.voice?.desktopTts, cfg.voice?.saveIncoming,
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
		active() { return locked; },
		restrict(config) {
			if (!this.active()) return config;
			return {
				...config, sessions: { ...config.sessions, desktopMemory: true },
				qq: { ...config.qq, allGroups: false, groupAllowList: [], allFriends: false, privateAllowList: [],
					groupAdmin: { ...config.qq?.groupAdmin, enabled: false } },
				bili: { ...config.bili, enabled: false },
				douyin: { ...config.douyin, enabled: false },
				voice: { ...config.voice, ownerQqOnly: true, enabled: config.voice?.ownerQqEnabled === true, desktopTts: false, saveIncoming: false },
				relay: { ...config.relay, enabled: false },
				proactive: { ...config.proactive, diary: { ...config.proactive?.diary, qzone: false } }
			};
		}
	};
}
