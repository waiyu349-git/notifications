import Redis from 'ioredis';
import type { LeaderboardEntry } from '../src/types/domain.ts';

export interface RedisZSetClient {
  zadd(key: string, ...args: (string | number)[]): Promise<number | string>;
  zincrby(key: string, increment: number | string, member: string): Promise<string>;
  zrevrange(key: string, start: number, stop: number, withScores?: 'WITHSCORES'): Promise<string[]>;
  hset(key: string, field: string, value: string): Promise<number>;
  hmget(key: string, ...fields: string[]): Promise<(string | null)[]>;
  ping(): Promise<string>;
  quit(): Promise<string>;
}

export interface LeaderboardStore {
  readonly backendName: 'redis' | 'memory';
  seed(entries: LeaderboardEntry[]): Promise<void>;
  incrementScore(playerId: string, delta: number): Promise<number>;
  getTopN(limit?: number): Promise<LeaderboardEntry[]>;
  getPlayerIds(): Promise<string[]>;
  close(): Promise<void>;
}

/**
 * Production-style Leaderboard backed by a Redis Sorted Set:
 * - ZADD NX        -> idempotent seed without clobbering existing scores
 * - ZINCRBY        -> O(log N) atomic score increments
 * - ZREVRANGE ... WITHSCORES -> O(log N + M) top-N snapshot reads
 */
export class RedisLeaderboardStore implements LeaderboardStore {
  readonly backendName = 'redis' as const;
  private readonly redis: RedisZSetClient;
  private readonly scoresKey: string;
  private readonly namesKey: string;
  private prevRanks = new Map<string, number>();

  constructor(redis: RedisZSetClient, prefix = 'leaderboard') {
    this.redis = redis;
    this.scoresKey = `${prefix}:scores`;
    this.namesKey = `${prefix}:names`;
  }

  async seed(entries: LeaderboardEntry[]): Promise<void> {
    for (const entry of entries) {
      await this.redis.zadd(this.scoresKey, 'NX', entry.score, entry.playerId);
      await this.redis.hset(this.namesKey, entry.playerId, entry.name);
      this.prevRanks.set(entry.playerId, entry.rank);
    }
  }

  async incrementScore(playerId: string, delta: number): Promise<number> {
    const updated = await this.redis.zincrby(this.scoresKey, delta, playerId);
    return Number(updated);
  }

  async getTopN(limit = 10): Promise<LeaderboardEntry[]> {
    if (limit <= 0) return [];
    const raw = await this.redis.zrevrange(this.scoresKey, 0, limit - 1, 'WITHSCORES');
    if (raw.length === 0) return [];

    const pairs: Array<{ playerId: string; score: number }> = [];
    for (let i = 0; i < raw.length; i += 2) {
      pairs.push({ playerId: raw[i], score: Math.round(Number(raw[i + 1])) });
    }

    const names = await this.redis.hmget(
      this.namesKey,
      ...pairs.map((p) => p.playerId),
    );

    const nextRanks = new Map<string, number>();
    const entries: LeaderboardEntry[] = pairs.map((pair, idx) => {
      const rank = idx + 1;
      const prev = this.prevRanks.get(pair.playerId) ?? rank;
      nextRanks.set(pair.playerId, rank);
      return {
        playerId: pair.playerId,
        name: names[idx] ?? pair.playerId,
        score: pair.score,
        rank,
        deltaRank: prev - rank,
      };
    });

    this.prevRanks = nextRanks;
    return entries;
  }

  async getPlayerIds(): Promise<string[]> {
    return this.redis.zrevrange(this.scoresKey, 0, -1);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * In-memory Sorted Set fallback when REDIS_URL is not configured or Redis is offline.
 */
export class InMemoryLeaderboardStore implements LeaderboardStore {
  readonly backendName = 'memory' as const;
  private readonly scores = new Map<string, number>();
  private readonly names = new Map<string, string>();
  private prevRanks = new Map<string, number>();

  async seed(entries: LeaderboardEntry[]): Promise<void> {
    for (const entry of entries) {
      if (!this.scores.has(entry.playerId)) {
        this.scores.set(entry.playerId, entry.score);
      }
      this.names.set(entry.playerId, entry.name);
      this.prevRanks.set(entry.playerId, entry.rank);
    }
  }

  async incrementScore(playerId: string, delta: number): Promise<number> {
    const next = (this.scores.get(playerId) ?? 0) + delta;
    this.scores.set(playerId, next);
    return next;
  }

  async getTopN(limit = 10): Promise<LeaderboardEntry[]> {
    const sorted = [...this.scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit);

    const nextRanks = new Map<string, number>();
    const entries: LeaderboardEntry[] = sorted.map(([playerId, score], idx) => {
      const rank = idx + 1;
      const prev = this.prevRanks.get(playerId) ?? rank;
      nextRanks.set(playerId, rank);
      return {
        playerId,
        name: this.names.get(playerId) ?? playerId,
        score: Math.round(score),
        rank,
        deltaRank: prev - rank,
      };
    });

    this.prevRanks = nextRanks;
    return entries;
  }

  async getPlayerIds(): Promise<string[]> {
    return [...this.scores.keys()];
  }

  async close(): Promise<void> {
    // Nothing to release
  }
}

export async function createLeaderboardStore(
  redisUrl = process.env.REDIS_URL,
): Promise<LeaderboardStore> {
  if (!redisUrl) {
    console.log('[LeaderboardStore] REDIS_URL not set — using in-memory fallback.');
    return new InMemoryLeaderboardStore();
  }

  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    lazyConnect: true,
    retryStrategy: () => null,
  });

  // Prevent unhandled error event crashes during fallback probing
  client.on('error', () => {
    // Handled in catch block below
  });

  try {
    await client.connect();
    await client.ping();
    console.log(`[LeaderboardStore] Connected to Redis Sorted Set at ${redisUrl}`);
    return new RedisLeaderboardStore(client as unknown as RedisZSetClient);
  } catch (err) {
    client.disconnect();
    console.warn(
      `[LeaderboardStore] Redis unavailable at ${redisUrl} (${
        err instanceof Error ? err.message : String(err)
      }) — falling back to in-memory store.`,
    );
    return new InMemoryLeaderboardStore();
  }
}
