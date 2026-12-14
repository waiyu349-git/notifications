export type NotificationSeverity = 'info' | 'success' | 'warning' | 'alert';

export interface NotificationItem {
  id: number;
  title: string;
  body: string;
  category: 'social' | 'system' | 'moderation' | 'reward';
  severity: NotificationSeverity;
  read: boolean;
  createdAt: string;
}

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'stale' | 'polling';

export interface CatalogItem {
  id: string;
  title: string;
  creator: string;
  category: 'Action' | 'RPG' | 'Co-op' | 'Strategy' | 'Creator Tools';
  rating: number;
  activePlayers: number;
  priceCents: number;
  tags: string[];
  accentColor: string;
}

export interface CatalogPageResponse {
  items: CatalogItem[];
  nextCursor: string | null;
  total: number;
}

export type ChatSendState = 'sending' | 'sent' | 'failed';

export interface ChatMessage {
  serverMsgId?: string;
  clientMsgId: string;
  channelId: string;
  seq: number;
  author: string;
  text: string;
  createdAt: string;
  status: ChatSendState;
  moderated?: {
    action: 'redact' | 'remove';
    reason: string;
  };
}

export type PresenceStatus = 'online' | 'in-game' | 'away' | 'offline';

export interface FriendEntry {
  id: string;
  name: string;
  handle: string;
  status: PresenceStatus;
  activity: string;
  lastSeenAt: string;
}

export interface LeaderboardEntry {
  playerId: string;
  name: string;
  score: number;
  rank: number;
  deltaRank: number;
}

export interface DashboardSummary {
  user: {
    id: string;
    name: string;
    tier: string;
  };
  stats: {
    unreadNotifications: number;
    onlineFriends: number;
    topRank: number;
    catalogCount: number;
  };
}
