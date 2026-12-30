"use client";
// The agent stick figure (frontend/assets/Agent_Stick_Figure_Dark.svg), redrawn with the same shapes but
// with jointed limbs so it can act out what the pipeline is doing. Poses and loops live in globals.css
// under .agent; this file only picks the activity and draws the parts.
//
// Activities: idle (waves), ask (hand up, question bubble), think (hand on chin), search (magnifier),
// write (clipboard and pen), check (ticks on the clipboard), web (globe, antenna signal),
// cheer (jumps, arms up), shrug, sad.

const NAVY = "#0b1f3a", TEAL = "#1ca29b", GOLD = "#f5a81c";
const LIMB = { fill: "none", stroke: NAVY, strokeWidth: 41.25, strokeLinecap: "round", strokeLinejoin: "round" };

// Joints, in the SVG's own coordinates.
const HIP = [570, 1071.45], NECK = [570, 632.48], SHOULDER = [570, 662.48];
const ELBOW_A = [362.78, 596.4], HAND_A = [202.5, 449.38];   // the waving arm (viewer's left)
const ELBOW_B = [520.08, 874.17], HAND_B = [697.5, 999.98];
const at = p => `${p[0]}px ${p[1]}px`;

const LABEL = {
  idle: "waiting for a ticket", ask: "asking you a question", think: "thinking about the ticket",
  search: "searching similar cases", write: "drafting a fix", check: "checking the citations",
  web: "searching the internet", cheer: "done: found an answer", shrug: "done: this needs a person", sad: "something went wrong",
};

const RUNNING = { q: "ask", rw: "think", rt: "search", gen: "write", ver: "check", web: "web" };
const ORDER = ["q", "rw", "rt", "gen", "ver", "web"];

// What the figure should be doing for this point of the run.
export function agentActivity(trace, view, done) {
  const type = view?.type;
  if (type === "questions") return "ask";
  if (type === "gate") return "shrug";
  if (type === "nonsense" || type === "error") return "sad";
  if (trace && !done) {
    const k = [...ORDER].reverse().find(s => trace[s]?.s === "run");
    return k ? RUNNING[k] : "think";
  }
  if (!trace) return type === "loading" ? "think" : "idle";
  if (ORDER.some(s => trace[s]?.s === "fail")) return "sad";
  if (type === "banner") return view.dec === "blocked" ? "sad" : view.dec === "auto" ? "cheer" : "shrug";
  if (type === "web") return view.ok ? "cheer" : "shrug";
  if (type === "answer") return view.dec === "auto" ? "cheer" : view.dec === "review" ? "think" : "shrug";
  if (type === "extractive") return "cheer";
  return "idle";
}

export function AgentFigure({ act = "idle" }) {
  return (
    <div className="agent-stage">
      <svg className="agent" data-act={act} viewBox="-80 40 1180 1620" role="img" aria-label={"Agent " + (LABEL[act] || "")}>
        <ellipse className="agent-floor" cx="540" cy="1600" rx="260" ry="34" />
        <g className="fig" style={{ transformOrigin: "540px 1600px" }}>
          {/* legs and body */}
          <path {...LIMB} d={`M ${HIP} L 421.46 1323.42 L 480 1589.38 L 420 1589.38`} />
          <path {...LIMB} d={`M ${HIP} L 511.46 1358.03 L 660 1589.38 L 600 1589.38`} />
          <path {...LIMB} d={`M ${HIP} L ${NECK}`} />

          {/* clipboard (write, check) */}
          <g className="prop p-board">
            <rect x="470" y="860" width="210" height="240" rx="14" fill="#fff" stroke={NAVY} strokeWidth="14" />
            <rect x="535" y="840" width="80" height="38" rx="8" fill={GOLD} />
            {[930, 975, 1020, 1065].map(y => <line key={y} x1="500" x2="600" y1={y} y2={y} stroke="#cfd8df" strokeWidth="10" strokeLinecap="round" />)}
            <g className="ticks" fill="none" stroke="#15803d" strokeWidth="13" strokeLinecap="round" strokeLinejoin="round">
              {[930, 975, 1020].map(y => <path key={y} d={`M 615 ${y} l 12 12 l 22 -26`} />)}
            </g>
          </g>

          {/* head: rotated rounded square, antenna, face */}
          <g className="head" style={{ transformOrigin: at(NECK) }}>
            <g transform="translate(570 437.48) rotate(-9.74)">
              <g className="prop p-waves" fill="none" stroke={GOLD} strokeWidth="10">
                <circle cx="0" cy="-234" r="60" /><circle cx="0" cy="-234" r="60" />
              </g>
              <line x1="0" y1="-153" x2="0" y2="-218" stroke={TEAL} strokeWidth="22.5" strokeLinecap="round" />
              <circle className="bulb" cx="0" cy="-234" r="30" fill={GOLD} />
              <rect x="-153" y="-153" width="306" height="306" rx="34" fill={TEAL} />
              <g className="look">
                <g className="eyes" fill="#fff"><circle cx="-84" cy="3.5" r="17" /><circle cx="12.6" cy="3.7" r="17" /></g>
              </g>
              <path className="mouth" d="M -77.4 52.73 C -56.44 93.98 -14.51 93.98 6.45 52.72" fill="none" stroke="#fff" strokeWidth="20.6" strokeLinecap="round" />
            </g>
          </g>

          {/* arms: upper arm turns at the shoulder, forearm at the elbow */}
          <g className="arms">
            <g className="ua-a" style={{ transformOrigin: at(SHOULDER) }}>
              <path {...LIMB} d={`M ${SHOULDER} L ${ELBOW_A}`} />
              <g className="fa-a" style={{ transformOrigin: at(ELBOW_A) }}>
                <path {...LIMB} d={`M ${ELBOW_A} L ${HAND_A}`} />
                <g className="prop p-lens">
                  <line x1="202" y1="449" x2="145" y2="397" stroke={NAVY} strokeWidth="24" strokeLinecap="round" />
                  <circle cx="99" cy="355" r="62" fill="rgba(28,162,155,.18)" stroke={NAVY} strokeWidth="18" />
                </g>
              </g>
            </g>
            <g className="ua-b" style={{ transformOrigin: at(SHOULDER) }}>
              <path {...LIMB} d={`M ${SHOULDER} L ${ELBOW_B}`} />
              <g className="fa-b" style={{ transformOrigin: at(ELBOW_B) }}>
                <path {...LIMB} d={`M ${ELBOW_B} L ${HAND_B}`} />
                <g className="prop p-pen" strokeLinecap="round">
                  <line x1="680" y1="1000" x2="760" y2="1000" stroke={GOLD} strokeWidth="18" />
                  <line x1="760" y1="1000" x2="785" y2="1000" stroke={NAVY} strokeWidth="12" />
                </g>
              </g>
            </g>
          </g>

          {/* floating props, in place for the pose that uses them */}
          <g className="prop p-globe">
            <circle cx="330" cy="465" r="72" fill="#e6f5f3" stroke={TEAL} strokeWidth="12" />
            <line x1="258" x2="402" y1="465" y2="465" stroke={TEAL} strokeWidth="9" />
            <ellipse className="meridian" cx="330" cy="465" rx="34" ry="72" fill="none" stroke={TEAL} strokeWidth="9" />
          </g>
          <g className="prop p-q">
            <circle cx="740" cy="345" r="18" fill="#fff" stroke={TEAL} strokeWidth="10" />
            <circle cx="830" cy="245" r="78" fill="#fff" stroke={TEAL} strokeWidth="14" />
            <text x="830" y="283" textAnchor="middle" fontSize="110" fontWeight="700" fill={NAVY} fontFamily="Segoe UI, system-ui, sans-serif">?</text>
          </g>
          <g className="prop p-think" fill="#fff" stroke={TEAL} strokeWidth="10">
            <circle className="t1" cx="745" cy="330" r="16" />
            <circle className="t2" cx="790" cy="265" r="24" />
            <g className="t3"><ellipse cx="880" cy="165" rx="90" ry="62" />
              <g fill={NAVY} stroke="none"><circle cx="845" cy="165" r="11" /><circle cx="880" cy="165" r="11" /><circle cx="915" cy="165" r="11" /></g></g>
          </g>
          <g className="prop p-spark" fill={GOLD}>
            {[[180, 230, 1], [930, 300, .8], [860, 130, 1.2]].map(([x, y, s], i) =>
              <g key={i} transform={`translate(${x} ${y}) scale(${s})`}><path className={"s" + i} d="M0 -40 L10 -10 L40 0 L10 10 L0 40 L-10 10 L-40 0 L-10 -10 Z" /></g>)}
          </g>
        </g>
      </svg>
    </div>
  );
}
