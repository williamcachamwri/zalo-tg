import { GroupTopicType, MiniProfileType } from 'zca-js';
import type { ZaloAPI } from './types.js';

export function activeGroups(groups: { gridVerMap?: Record<string, string> } | undefined) {
  const map = groups?.gridVerMap;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return undefined;
  const ids = Object.keys(map);
  return ids.length && ids.every((id) => /^\d+$/.test(id)) ? new Set(ids) : undefined;
}

export function pinnedMessageIds(topic: { type: number; params: unknown } | null): string[] {
  if (topic?.type !== GroupTopicType.Message) return [];
  let params = topic.params;
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params);
    } catch {
      return [];
    }
  }
  if (!params || typeof params !== 'object') return [];
  const p = params as Record<string, unknown>;
  return [p.global_msg_id, p.client_msg_id].filter(
    (id): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id),
  );
}

// Only classify DMs when an explicit OA policy is configured. Unknown
// profiles are withheld rather than disclosing a potentially sensitive message.
export function dmFilter(api: Pick<ZaloAPI, 'getMiniProfiles'>, allowed?: Set<string>) {
  const cache = new Map<string, { until: number; result: Promise<boolean> }>();
  return async (id: string): Promise<boolean> => {
    if (!allowed || allowed.has(id)) return true;
    const old = cache.get(id);
    if (old && old.until > Date.now()) return old.result;
    const result = api
      .getMiniProfiles(id)
      .then((profiles) => {
        const profile = Object.values(profiles).find((p) => String(p.userId) === id);
        if (!profile) throw new Error('Missing profile');
        return profile.type === MiniProfileType.User;
      })
      .catch(() => {
        cache.delete(id);
        console.warn('[Zalo] Profile unavailable, DM withheld by OA filter');
        return false;
      });
    if (cache.size >= 2000) cache.delete(cache.keys().next().value!);
    cache.set(id, { until: Date.now() + 300_000, result });
    return result;
  };
}
