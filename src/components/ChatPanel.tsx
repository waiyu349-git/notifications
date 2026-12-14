import React, { useEffect, useMemo, useRef, useState } from 'react';
import { wsClient } from '../realtime/wsClient';
import type { ChatMessage } from '../types/domain';
import { VirtualList } from './VirtualList';

function createClientMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `client-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Bidirectional WebSocket Chat Panel with Moderation:
 * - Optimistic sends with clientMsgId and states: sending | sent | failed (with retry)
 * - Ordered by server sequence number (`seq`)
 * - Backward cursor pagination (`beforeSeq`) + virtualized transcript
 * - Strict XSS safety: untrusted user text rendered purely as escaped text nodes
 * - Live MESSAGE_MODERATED event replaces moderated content in place
 */
export const ChatPanel: React.FC = () => {
  const [messagesByKey, setMessagesByKey] = useState<Record<string, ChatMessage>>({});
  const [hasMore, setHasMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [draft, setDraft] = useState('');
  const [wsConnected, setWsConnected] = useState(wsClient.isConnected());
  const listRef = useRef<HTMLDivElement | null>(null);

  const sortedMessages = useMemo(() => {
    return Object.values(messagesByKey).sort((a, b) => a.seq - b.seq);
  }, [messagesByKey]);

  const minSeq = useMemo(() => {
    const sent = sortedMessages.filter((m) => m.seq > 0 && m.seq < Number.MAX_SAFE_INTEGER);
    return sent.length > 0 ? sent[0].seq : Number.MAX_SAFE_INTEGER;
  }, [sortedMessages]);

  // Initial history load
  useEffect(() => {
    let active = true;
    fetch('/api/chat/global/messages?limit=25')
      .then((res) => res.json())
      .then((data: { messages: ChatMessage[]; hasMore: boolean }) => {
        if (!active) return;
        const map: Record<string, ChatMessage> = {};
        for (const m of data.messages) {
          map[m.serverMsgId ?? m.clientMsgId] = m;
        }
        setMessagesByKey(map);
        setHasMore(data.hasMore);
      })
      .catch(() => {
        // Handled gracefully
      });
    return () => {
      active = false;
    };
  }, []);

  // Subscribe to WebSocket chat + moderation events
  useEffect(() => {
    const offStatus = wsClient.onStatus(setWsConnected);
    const offMsg = wsClient.onMessage((msg) => {
      if (msg.type === 'CHAT_MESSAGE' && msg.message) {
        const incoming = msg.message as ChatMessage;
        setMessagesByKey((prev) => {
          const next = { ...prev };
          // Reconcile optimistic entry keyed by clientMsgId -> serverMsgId
          delete next[incoming.clientMsgId];
          next[incoming.serverMsgId ?? incoming.clientMsgId] = incoming;
          return next;
        });
      } else if (msg.type === 'CHAT_ERROR') {
        const clientMsgId = String(msg.clientMsgId ?? '');
        setMessagesByKey((prev) => {
          const target = prev[clientMsgId];
          if (!target) return prev;
          return { ...prev, [clientMsgId]: { ...target, status: 'failed' } };
        });
      } else if (msg.type === 'MESSAGE_MODERATED') {
        const serverMsgId = String(msg.serverMsgId ?? '');
        const action = (msg.action as 'redact' | 'remove') ?? 'redact';
        const reason = String(msg.reason ?? 'Policy violation');
        setMessagesByKey((prev) => {
          const target = prev[serverMsgId];
          if (!target) return prev;
          return {
            ...prev,
            [serverMsgId]: {
              ...target,
              text: '[Message removed by moderator]',
              moderated: { action, reason },
            },
          };
        });
      }
    });
    return () => {
      offStatus();
      offMsg();
    };
  }, []);

  const loadOlder = async () => {
    if (!hasMore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await fetch(`/api/chat/global/messages?beforeSeq=${minSeq}&limit=20`);
      const data = (await res.json()) as { messages: ChatMessage[]; hasMore: boolean };
      setMessagesByKey((prev) => {
        const next = { ...prev };
        for (const m of data.messages) {
          next[m.serverMsgId ?? m.clientMsgId] = m;
        }
        return next;
      });
      setHasMore(data.hasMore);
    } finally {
      setLoadingOlder(false);
    }
  };

  const sendMessage = (text: string, existingClientId?: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const clientMsgId = existingClientId ?? createClientMsgId();
    const optimistic: ChatMessage = {
      clientMsgId,
      channelId: 'global',
      seq: Number.MAX_SAFE_INTEGER - 1000 + Object.keys(messagesByKey).length,
      author: 'Alex Rivera (You)',
      text: trimmed,
      createdAt: new Date().toISOString(),
      status: 'sending',
    };
    setMessagesByKey((prev) => ({ ...prev, [clientMsgId]: optimistic }));
    wsClient.send({
      type: 'CHAT_SEND',
      clientMsgId,
      author: 'Alex Rivera',
      text: trimmed,
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    sendMessage(draft);
    setDraft('');
  };

  return (
    <section className="panel" aria-labelledby="chat-heading">
      <div className="panel-header">
        <div>
          <h2 id="chat-heading">Live Chat &amp; Moderation (WebSocket)</h2>
          <p className="panel-subtitle">
            Server <code>seq</code> ordering · Escaped text (XSS-safe) · Try sending{' '}
            <code>spam</code> (auto-moderated) or <code>/fail</code> (failed state + retry)
          </p>
        </div>
        <span className={`status-pill ${wsConnected ? 'status-live' : 'status-stale'}`}>
          <span className="status-dot" aria-hidden="true" />
          {wsConnected ? 'WS Connected' : 'WS Reconnecting'}
        </span>
      </div>

      {hasMore && (
        <div className="chat-history-bar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {loadingOlder ? 'Loading older...' : `Load older messages (before #${minSeq})`}
          </button>
        </div>
      )}

      <VirtualList
        items={sortedMessages}
        itemHeight={68}
        height={290}
        scrollRef={listRef}
        role="log"
        ariaLabel="Chat messages"
        getKey={(m) => m.serverMsgId ?? m.clientMsgId}
        renderItem={(m) => (
          <div className={`chat-row ${m.moderated ? 'is-moderated' : ''}`}>
            <div className="chat-row-top">
              <span className="chat-author">{m.author}</span>
              <span className="chat-meta">
                {m.serverMsgId ? `#${m.seq}` : 'pending'} ·{' '}
                <span className={`chat-state state-${m.status}`}>{m.status}</span>
              </span>
            </div>
            <div className="chat-row-body">
              {/* Strictly escaped text node — never dangerouslySetInnerHTML */}
              <p className="chat-text">{m.text}</p>
              <div className="chat-row-actions">
                {m.status === 'failed' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => sendMessage(m.text.replace(/^\/fail\s*/i, '') || 'Retried msg', m.clientMsgId)}
                  >
                    Retry
                  </button>
                )}
                {m.serverMsgId && !m.moderated && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() =>
                      wsClient.send({ type: 'MODERATE_MESSAGE', serverMsgId: m.serverMsgId })
                    }
                  >
                    Moderate
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      />

      <form className="chat-form" onSubmit={handleSubmit}>
        <label htmlFor="chat-input" className="visually-hidden">
          Send a chat message
        </label>
        <input
          id="chat-input"
          type="text"
          className="text-input"
          placeholder="Write a message (try 'spam' or '<script>alert(1)</script>' or '/fail')..."
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="btn btn-primary">
          Send
        </button>
      </form>
    </section>
  );
};
