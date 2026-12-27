import React, { useEffect, useState } from 'react';
import { wsClient } from '../realtime/wsClient';
import type { LeaderboardEntry } from '../types/domain';

const ROW_HEIGHT = 44;

const LeaderboardRow = React.memo(function LeaderboardRow({
  entry,
}: {
  entry: LeaderboardEntry;
}) {
  const yOffset = (entry.rank - 1) * ROW_HEIGHT;
  return (
    <li
      className="lb-row"
      style={{
        transform: `translateY(${yOffset}px)`,
        height: `${ROW_HEIGHT}px`,
      }}
    >
      <span className="lb-rank">#{entry.rank}</span>
      <span className="lb-name">{entry.name}</span>
      <span
        className={`lb-delta ${entry.deltaRank > 0 ? 'is-up' : entry.deltaRank < 0 ? 'is-down' : ''}`.trim()}
        aria-label={`Rank change ${entry.deltaRank}`}
      >
        {entry.deltaRank > 0 ? `▲ ${entry.deltaRank}` : entry.deltaRank < 0 ? `▼ ${Math.abs(entry.deltaRank)}` : '—'}
      </span>
      <span className="lb-score">{entry.score.toLocaleString()}</span>
    </li>
  );
});

/**
 * Real-Time Leaderboard:
 * - Consumes 1 Hz throttled server snapshots (visible top N) rather than every raw score event
 * - Rows keyed by stable playerId and memoized
 * - GPU-composited rank-change animation via CSS transform: translateY(...)
 */
export const LeaderboardPanel: React.FC = () => {
  const [entries, setEntries] = useState<LeaderboardEntry[]>([]);
  const [lastUpdated, setLastUpdated] = useState<string>('—');
  const [backend, setBackend] = useState<string>('memory');

  useEffect(() => {
    const offStatus = wsClient.onStatus((connected) => {
      if (connected) {
        wsClient.send({ type: 'SUBSCRIBE_LEADERBOARD' });
      }
    });

    const offMsg = wsClient.onMessage((msg) => {
      if (msg.type === 'LEADERBOARD_SNAPSHOT' && Array.isArray(msg.entries)) {
        setEntries(msg.entries as LeaderboardEntry[]);
        setLastUpdated(new Date(Number(msg.ts ?? Date.now())).toLocaleTimeString());
        if (typeof msg.backend === 'string') setBackend(msg.backend);
      }
    });

    if (wsClient.isConnected()) {
      wsClient.send({ type: 'SUBSCRIBE_LEADERBOARD' });
    }

    return () => {
      offStatus();
      offMsg();
      wsClient.send({ type: 'UNSUBSCRIBE_LEADERBOARD' });
    };
  }, []);

  // Keep DOM order stable by playerId so CSS transform smoothly animates rank swaps
  const stableEntries = [...entries].sort((a, b) => a.playerId.localeCompare(b.playerId));

  return (
    <section className="panel" aria-labelledby="lb-heading">
      <div className="panel-header">
        <div>
          <h2 id="lb-heading">Real-Time Leaderboard (Top 10 · 1 Hz)</h2>
          <p className="panel-subtitle">
            Store: <code>{backend === 'redis' ? 'Redis Sorted Set' : 'In-Memory Fallback'}</code> ·
            GPU <code>transform</code> animations · Tick {lastUpdated}
          </p>
        </div>
      </div>

      <ol
        className="lb-list"
        style={{ height: `${Math.max(1, entries.length) * ROW_HEIGHT}px` }}
        aria-label="Top 10 players"
      >
        {stableEntries.map((entry) => (
          <LeaderboardRow key={entry.playerId} entry={entry} />
        ))}
      </ol>
    </section>
  );
};
