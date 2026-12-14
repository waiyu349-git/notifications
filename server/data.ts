import type {
  CatalogItem,
  ChatMessage,
  FriendEntry,
  LeaderboardEntry,
  PresenceStatus,
} from '../src/types/domain.ts';

const CATEGORIES: CatalogItem['category'][] = [
  'Action',
  'RPG',
  'Co-op',
  'Strategy',
  'Creator Tools',
];

const ACCENTS = ['#6366f1', '#06b6d4', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6'];

const ADJECTIVES = [
  'Nebula',
  'Starlight',
  'Iron',
  'Quantum',
  'Crimson',
  'Echo',
  'Hyper',
  'Frost',
  'Solar',
  'Apex',
];

const NOUNS = [
  'Odyssey',
  'Frontier',
  'Citadel',
  'Drifters',
  'Arena',
  'Forge',
  'Chronicles',
  'Outpost',
  'Syndicate',
  'Pulse',
];

const TAG_POOL = ['multiplayer', 'co-op', 'sci-fi', 'competitive', 'sandbox', 'ranked', 'crossplay'];

export function createSeedCatalog(count = 160): CatalogItem[] {
  const items: CatalogItem[] = [];
  for (let i = 0; i < count; i++) {
    const adj = ADJECTIVES[i % ADJECTIVES.length];
    const noun = NOUNS[Math.floor(i / ADJECTIVES.length) % NOUNS.length];
    const category = CATEGORIES[i % CATEGORIES.length];
    const tags = [
      TAG_POOL[i % TAG_POOL.length],
      TAG_POOL[(i + 2) % TAG_POOL.length],
    ];
    items.push({
      id: `item-${String(i + 1).padStart(3, '0')}`,
      title: `${adj} ${noun} ${i >= 100 ? 'II' : ''}`.trim(),
      creator: `Studio ${(i % 18) + 1}`,
      category,
      rating: Number((3.8 + ((i * 7) % 12) / 10).toFixed(1)),
      activePlayers: 250 + ((i * 389) % 18400),
      priceCents: i % 3 === 0 ? 0 : (9 + (i % 5) * 5) * 100,
      tags,
      accentColor: ACCENTS[i % ACCENTS.length],
    });
  }
  return items;
}

const ACTIVITIES: Record<PresenceStatus, string[]> = {
  online: ['Browsing Catalog', 'In Lobby', 'Idle in Hub'],
  'in-game': ['Nebula Odyssey (Ranked)', 'Quantum Arena', 'Iron Forge Co-op'],
  away: ['Away for 12m', 'Stepped away'],
  offline: ['Offline'],
};

const FIRST_NAMES = [
  'Maya',
  'Liam',
  'Noah',
  'Aria',
  'Zoe',
  'Kai',
  'Elena',
  'Lucas',
  'Nora',
  'Mateo',
  'Chloe',
  'Owen',
  'Hannah',
  'Ethan',
  'Sora',
  'Mila',
];

export function createSeedFriends(count = 120): FriendEntry[] {
  const statuses: PresenceStatus[] = ['online', 'in-game', 'away', 'offline'];
  return Array.from({ length: count }, (_, i) => {
    const status = statuses[i % statuses.length];
    const activityList = ACTIVITIES[status];
    const name = `${FIRST_NAMES[i % FIRST_NAMES.length]} ${String.fromCharCode(65 + (i % 26))}.`;
    return {
      id: `friend-${String(i + 1).padStart(3, '0')}`,
      name,
      handle: `@${FIRST_NAMES[i % FIRST_NAMES.length].toLowerCase()}${i + 1}`,
      status,
      activity: activityList[i % activityList.length],
      lastSeenAt: new Date(Date.now() - (i % 40) * 60_000).toISOString(),
    };
  });
}

export function createSeedChatHistory(channelId = 'global', count = 65): ChatMessage[] {
  const authors = ['Maya K.', 'Kai R.', 'SystemBot', 'Elena V.', 'Noah T.'];
  const sampleTexts = [
    'Anyone queuing for Nebula Odyssey co-op?',
    'Patch 2.4 reduced matchmaking latency noticeably.',
    'Check out the live leaderboard — top 5 is super close!',
    'Remember: untrusted chat text like <script>alert(1)</script> is always escaped safely.',
    'GGs on that last arena match!',
  ];
  const now = Date.now();
  return Array.from({ length: count }, (_, idx) => {
    const seq = idx + 1;
    return {
      serverMsgId: `msg-${seq}`,
      clientMsgId: `seed-${seq}`,
      channelId,
      seq,
      author: authors[idx % authors.length],
      text: sampleTexts[idx % sampleTexts.length],
      createdAt: new Date(now - (count - idx) * 45_000).toISOString(),
      status: 'sent',
    };
  });
}

export function createSeedLeaderboard(): LeaderboardEntry[] {
  const names = [
    'AstraVex',
    'KuroBlade',
    'NovaDrift',
    'PixelMancer',
    'ZenithFox',
    'EchoPulse',
    'Solaris99',
    'ValkyrieX',
    'QuasarRun',
    'OrbitZero',
    'FluxRider',
    'CipherLynx',
  ];
  return names.map((name, idx) => ({
    playerId: `player-${idx + 1}`,
    name,
    score: 12_500 - idx * 420,
    rank: idx + 1,
    deltaRank: 0,
  }));
}
