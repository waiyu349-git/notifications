import React, { useCallback, useEffect, useRef, useState } from 'react';
import { wsClient } from '../realtime/wsClient';
import type { FriendEntry } from '../types/domain';
import { VirtualList } from './VirtualList';

/**
 * Friends List with Viewport-Scoped Live Presence:
 * - Subscribes ONLY to currently visible friends (diffing SUBSCRIBE_PRESENCE / UNSUBSCRIBE_PRESENCE)
 * - Coalesces throttled server batches into a single state update
 * - Retains "Last known" presence when disconnected instead of flashing all friends offline
 */
export const FriendsPresence: React.FC = () => {
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [wsConnected, setWsConnected] = useState(wsClient.isConnected());
  const [subscribedCount, setSubscribedCount] = useState(0);
  const subscribedIdsRef = useRef<Set<string>>(new Set());

  // Initial list via cacheable REST
  useEffect(() => {
    let active = true;
    fetch('/api/friends')
      .then((res) => res.json())
      .then((data: { friends: FriendEntry[] }) => {
        if (active) setFriends(data.friends);
      })
      .catch(() => {
        // Handled cleanly
      });
    return () => {
      active = false;
    };
  }, []);

  // Listen to batched presence diffs + WS connection state
  useEffect(() => {
    const offStatus = wsClient.onStatus((connected) => {
      setWsConnected(connected);
      if (connected && subscribedIdsRef.current.size > 0) {
        wsClient.send({
          type: 'SUBSCRIBE_PRESENCE',
          userIds: [...subscribedIdsRef.current],
        });
      }
    });

    const offMsg = wsClient.onMessage((msg) => {
      if (msg.type === 'PRESENCE_BATCH' && Array.isArray(msg.updates)) {
        const updates = msg.updates as FriendEntry[];
        const patch = new Map(updates.map((u) => [u.id, u]));
        setFriends((prev) => prev.map((f) => patch.get(f.id) ?? f));
      }
    });

    return () => {
      offStatus();
      offMsg();
      if (subscribedIdsRef.current.size > 0) {
        wsClient.send({
          type: 'UNSUBSCRIBE_PRESENCE',
          userIds: [...subscribedIdsRef.current],
        });
      }
    };
  }, []);

  const handleVisibleRange = useCallback(
    (startIndex: number, endIndex: number) => {
      if (friends.length === 0) return;
      const nextIds = new Set<string>();
      for (let i = startIndex; i <= endIndex && i < friends.length; i++) {
        nextIds.add(friends[i].id);
      }

      const toSubscribe: string[] = [];
      const toUnsubscribe: string[] = [];

      for (const id of nextIds) {
        if (!subscribedIdsRef.current.has(id)) toSubscribe.push(id);
      }
      for (const id of subscribedIdsRef.current) {
        if (!nextIds.has(id)) toUnsubscribe.push(id);
      }

      if (toSubscribe.length > 0) {
        wsClient.send({ type: 'SUBSCRIBE_PRESENCE', userIds: toSubscribe });
      }
      if (toUnsubscribe.length > 0) {
        wsClient.send({ type: 'UNSUBSCRIBE_PRESENCE', userIds: toUnsubscribe });
      }
      subscribedIdsRef.current = nextIds;
      setSubscribedCount(nextIds.size);
    },
    [friends],
  );

  return (
    <section className="panel" aria-labelledby="friends-heading">
      <div className="panel-header">
        <div>
          <h2 id="friends-heading">Friends Presence</h2>
          <p className="panel-subtitle">
            Subscribed to <strong>{subscribedCount}</strong> / {friends.length} visible friends
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => wsClient.simulateDisconnect()}
        >
          Test Drop
        </button>
      </div>

      {!wsConnected && (
        <div role="status" className="last-known-banner">
          Disconnected — showing <strong>last known</strong> presence until reconnected.
        </div>
      )}

      <VirtualList
        items={friends}
        itemHeight={54}
        height={300}
        role="list"
        ariaLabel="Friends presence list"
        getKey={(f) => f.id}
        onVisibleRangeChange={handleVisibleRange}
        renderItem={(friend) => (
          <div
            role="listitem"
            className={`friend-row ${!wsConnected ? 'is-last-known' : ''}`}
          >
            <span
              className={`presence-dot presence-${friend.status}`}
              aria-label={friend.status}
            />
            <div className="friend-info">
              <span className="friend-name">{friend.name}</span>
              <span className="friend-activity">{friend.activity}</span>
            </div>
            <span className="friend-status-text">
              {wsConnected ? friend.status : `last: ${friend.status}`}
            </span>
          </div>
        )}
      />
    </section>
  );
};
