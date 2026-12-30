"use client";
// Site-wide notice for rate-limited requests. The operation that hit the limit carries on with its
// fallback; this tells the user that it happened and what was used instead.
import { useEffect, useState } from "react";
import { onRateLimit } from "@/lib/api";

export default function RateLimitNotice() {
  const [events, setEvents] = useState([]);
  useEffect(() => onRateLimit(e => setEvents(list => {
    // One line per step: the latest event for a step replaces the earlier one.
    const rest = list.filter(x => x.what !== e.what);
    return [...rest, e].slice(-4);
  })), []);
  if (!events.length) return null;
  const wait = Math.max(0, ...events.map(e => e.retryAfter || 0));
  return (
    <div className="ratelimit" role="alert">
      <div className="wrap">
        <div>
          <b>You have been rate limited.</b> The request{events.length > 1 ? "s" : ""} below hit a limit; the app carried on without {events.length > 1 ? "them" : "it"}.
          {wait > 0 && ` You can retry in about ${wait} s.`}
          <ul>{events.map(e => <li key={e.what}>{e.what}{e.next ? ` · ${e.next}` : ""}</li>)}</ul>
        </div>
        <button type="button" onClick={() => setEvents([])}>Dismiss</button>
      </div>
    </div>
  );
}
