"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, AudioLines, UserRound } from "lucide-react";
import { groupTranscriptTurns, transcriptTimestamp } from "@/lib/live/transcript-turns";
import type { TranscriptFragment } from "@/lib/live/types";

export function TranscriptFeed({ entries, participantName }: {
  entries: TranscriptFragment[];
  participantName: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [showFollow, setShowFollow] = useState(false);
  const turns = useMemo(() => groupTranscriptTurns(entries), [entries]);

  useEffect(() => {
    if (following.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [entries]);

  return <div className="transcript-grid transcript-feed">
    <div className="transcript-scroll" ref={scrollRef} role="log" aria-label="Canlı konuşma dökümü" aria-live="polite" aria-relevant="additions text" tabIndex={0} onScroll={() => {
      const element = scrollRef.current;
      if (!element) return;
      following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 70;
      setShowFollow(!following.current);
    }}>
      {turns.length ? turns.map((entry) => <article className={`transcript-entry transcript-row ${entry.speaker}`} key={entry.id}>
        <span className="transcript-avatar" aria-hidden="true">{entry.speaker === "davut" ? <AudioLines size={21} strokeWidth={1.6} /> : <UserRound size={21} strokeWidth={1.6} />}</span>
        <div className="transcript-content">
          <div className="transcript-byline"><strong>{entry.speaker === "davut" ? "Davut" : participantName}</strong><time>{transcriptTimestamp(entry.startMs)}</time></div>
          <p className="transcript-bubble">{entry.text}</p>
        </div>
      </article>) : <div className="transcript-empty">
        <div className="empty-speakers" aria-hidden="true"><span className="transcript-avatar"><AudioLines size={24} strokeWidth={1.6} /></span><span className="empty-connection" /><span className="transcript-avatar interlocutor-avatar"><UserRound size={24} strokeWidth={1.6} /></span></div>
        <p>Konuşma başladığında canlı döküm burada görünecek.</p>
      </div>}
    </div>
    {showFollow && <button type="button" className="follow-button" onClick={() => {
      following.current = true;
      setShowFollow(false);
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }}><ArrowDown size={16} aria-hidden="true" /> Son konuşmaya git</button>}
  </div>;
}
