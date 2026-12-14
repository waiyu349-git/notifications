import { describe, expect, it, vi } from 'vitest';
import {
  createLeaderboardStore,
  InMemoryLeaderboardStore,
  RedisLeaderboardStore,
  type RedisZSetClient,
} from '../server/leaderboardStore';
import type { LeaderboardEntry } from '../src/types/domain';

function createMockRedisZSet(): RedisZSetClient & {
  zaddSpy: ReturnType<typeof vi.fn>;
  zincrbySpy: ReturnType<typeof vi.fn>;
  zrevrangeSpy: ReturnType<typeof vi.fn>;
} {
  const zsets = new Map<string, Map<string, number>>();
  const hashes = new Map<string, Map<string, string>>();

  const zaddSpy = vi.fn(async (key: string, ...args: (string | number)[]) => {
    let map = zsets.get(key);
    if (!map) {
      map = new Map();
      zsets.set(key, map);
    }
    const nx = args[0] === 'NX';
    const offset = nx ? 1 : 0;
    const score = Number(args[offset]);
    const member = String(args[offset + 1]);
    if (nx && map.has(member)) return 0;
    map.set(member, score);
    return 1;
  });

  const zincrbySpy = vi.fn(async (key: string, inc: number | string, member: string) => {
    let map = zsets.get(key);
    if (!map) {
      map = new Map();
      zsets.set(key, map);
    }
    const next = (map.get(member) ?? 0) + Number(inc);
    map.set(member, next);
    return String(next);
  });

  const zrevrangeSpy = vi.fn(
    async (key: string, start: number, stop: number, withScores?: 'WITHSCORES') => {
      const map = zsets.get(key) ?? new Map<string, number>();
      const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
      const end = stop < 0 ? sorted.length + stop + 1 : stop + 1;
      const sliced = sorted.slice(start, end);
      if (withScores === 'WITHSCORES') {
        const flat: string[] = [];
        for (const [m, s] of sliced) {
          flat.push(m, String(s));
        }
        return flat;
      }
      return sliced.map(([m]) => m);
    },
  );

  return {
    zadd: zaddSpy,
    zincrby: zincrbySpy,
    zrevrange: zrevrangeSpy,
    hset: vi.fn(async (key: string, field: string, value: string) => {
      let map = hashes.get(key);
      if (!map) {
        map = new Map();
        hashes.set(key, map);
      }
      map.set(field, value);
      return 1;
    }),
    hmget: vi.fn(async (key: string, ...fields: string[]) => {
      const map = hashes.get(key) ?? new Map<string, string>();
      return fields.map((f) => map.get(f) ?? null);
    }),
    ping: vi.fn(async () => 'PONG'),
    quit: vi.fn(async () => 'OK'),
    zaddSpy,
    zincrbySpy,
    zrevrangeSpy,
  };
}

const SEED: LeaderboardEntry[] = [
  { playerId: 'p1', name: 'AstraVex', score: 1000, rank: 1, deltaRank: 0 },
  { playerId: 'p2', name: 'KuroBlade', score: 900, rank: 2, deltaRank: 0 },
  { playerId: 'p3', name: 'NovaDrift', score: 800, rank: 3, deltaRank: 0 },
];

describe('LeaderboardStore', () => {
  it('RedisLeaderboardStore uses ZADD NX, ZINCRBY, and ZREVRANGE WITHSCORES and computes deltaRank', async () => {
    const mockRedis = createMockRedisZSet();
    const store = new RedisLeaderboardStore(mockRedis, 'test-lb');

    await store.seed(SEED);
    expect(mockRedis.zaddSpy).toHaveBeenCalledWith('test-lb:scores', 'NX', 1000, 'p1');

    // Boost p3 past p1 and p2
    const updated = await store.incrementScore('p3', 500);
    expect(updated).toBe(1300);
    expect(mockRedis.zincrbySpy).toHaveBeenCalledWith('test-lb:scores', 500, 'p3');

    const top = await store.getTopN(3);
    expect(mockRedis.zrevrangeSpy).toHaveBeenCalledWith('test-lb:scores', 0, 2, 'WITHSCORES');
    expect(top.map((e) => ({ id: e.playerId, rank: e.rank, delta: e.deltaRank, score: e.score }))).toEqual([
      { id: 'p3', rank: 1, delta: 2, score: 1300 },
      { id: 'p1', rank: 2, delta: -1, score: 1000 },
      { id: 'p2', rank: 3, delta: -1, score: 900 },
    ]);
  });

  it('InMemoryLeaderboardStore matches Redis ranking and deltaRank behavior', async () => {
    const store = new InMemoryLeaderboardStore();
    await store.seed(SEED);
    await store.incrementScore('p2', 250);

    const top = await store.getTopN(2);
    expect(top).toHaveLength(2);
    expect(top[0]).toMatchObject({ playerId: 'p2', rank: 1, deltaRank: 1, score: 1150 });
    expect(top[1]).toMatchObject({ playerId: 'p1', rank: 2, deltaRank: -1, score: 1000 });
  });

  it('falls back to in-memory store when REDIS_URL is unset', async () => {
    const store = await createLeaderboardStore(undefined);
    expect(store.backendName).toBe('memory');
  });
});
