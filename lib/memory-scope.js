import { isGroupChannelId, isLocalFishChannel } from './gateway-util.js';
import { vectorRanks } from './retrieval.js';
import { UNKNOWN_OWNER } from './index-context.js';

// Resolve recall scope independently of conversation history.
export function createMemoryScope({ db, clock, localFishPolicy, getGateway, ownerQqAllowed, embedder, embeddingCfg }) {
	/**
	 * #492：会话隔离的作用域。共享会话（#78：B站 / 抖音私聊并进主人 QQ 私聊）里记忆写在
	 * 会话主通道 private:<QQ>，本轮却是从 B站 / 抖音进来的——取主通道才访得到同一会话的记忆；
	 * 群聊一律按当前群通道，不借主通道把私聊记忆带进群；未共享的跨渠道依然各自隔离。
	 */
	const memoryScopeChannelId = (session, inGroup = false) => {
		const current = String(session?.channelId ?? '');
		if (current === '' || inGroup) return current || undefined;
		const ownerKey = String(getGateway()?.chatForSession?.(String(session?._sid ?? ''))?.channel_id ?? '');
		if (ownerKey !== '' && ownerKey !== current && isGroupChannelId(ownerKey) === false
			&& getGateway()?.sessionOwnerChat?.({ channelId: current, chatType: 'private' })?.channelId === ownerKey) {
			return ownerKey;
		}
		return current;
	};
	const recallScope = (session, inGroup = false) => {
		const current = String(session?.channelId ?? '');
		if (!localFishPolicy.active() || inGroup) return memoryScopeChannelId(session, inGroup);
		if (!isLocalFishChannel(current) && !ownerQqAllowed(current)) return '';
		const ids = db.prepare("SELECT DISTINCT channel_id FROM memory WHERE channel_id LIKE 'dsh-local:%'").all()
			.map((row) => row.channel_id).filter(isLocalFishChannel);
		const owner = `private:${getGateway()?.masterQq() ?? ''}`;
		if (ownerQqAllowed(owner)) ids.push(owner);
		if (isLocalFishChannel(current)) ids.push(current);
		return [...new Set(ids)].sort();
	};
	function prefetchVec(sp, excludePrivate = false, channelId) {
		if (sp.ownerId === UNKNOWN_OWNER || sp.searchQuery === '') return Promise.resolve();
		const query = sp.searchQuery;
		return vectorRanks({
			db, embedder, characterId: 'feiyu', ownerId: sp.ownerId, query, embeddingCfg: embeddingCfg(), excludePrivate, channelId, now: clock.now()
		}).then((vec) => {
			if (sp.searchQuery === query) { sp.vec = vec; sp.vecQuery = query; sp.vecScope = JSON.stringify(channelId); }
		}).catch(() => { /* fail-open */ });
	}

	return { memoryScopeChannelId, recallScope, prefetchVec };
}
