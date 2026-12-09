import React from "react";
import { AbsoluteFill, Img, OffthreadVideo, staticFile } from "remotion";
import { C, H1, Phone, SAFE, Screen, Variant, font, inOut, lerp, outBack, outExpo, seg, useInter, useT, win } from "../lib";

/*
  2026-w50-10 · El Quemao deadpan, 20 s, light theme.
  Spot: El Quemao, La Santa, Lanzarote (29.1096, -13.6664), reef, swell window 198-328°, offshore 83°:
  rosa data/spots/canary-islands.yaml. The numbers only place the pin; none go on screen.
  Motion ("multi-scale camera zoom", adapted): one continuous camera falling through three
  satellite scales (archipelago → island → reef), each finer picture fading in only once it covers
  the frame, then the pin opens the real spot page in the floating phone.
*/

export const SECONDS = 20;

// ── assets (fetched before render) ──────────────────────────────────────────
// footage: a new Pixabay clip of a heavy wave detonating over dark volcanic reef (≥ 3.5 s)
const FOOTAGE = "footage/2026-w50-10-reef.mp4";
// satellite: tools/spotfilm/sat.py <lat> <lon> <km> engines/remotion/public/maps/2026-w50-10-<name> <px>
// each picture is a square web-mercator box centred on (lat, lon), km of ground wide, north up
const Q = { lat: 29.1096, lon: -13.6664 };
const LAYERS = [
  { src: "maps/2026-w50-10-wide.jpg", ...Q, km: 1400 },   // px 2800
  { src: "maps/2026-w50-10-mid.jpg", ...Q, km: 160 },     // px 2400
  { src: "maps/2026-w50-10-near.jpg", ...Q, km: 14 },     // px 1400
];
const SPOT_PAGE = "captures-light/spot-el-quemao.png";   // live page, recaptured 2026-12-05

const BLUE = C.acc;        // #11b7f2
const DEEP = "#032afa";    // brand tile blue (brand.md)
const NAVY = "#020611";

const T = { cut: 4.0, canary: 4.0, lanza: 6.4, santa: 8.4, pin: 8.5, page: 10.0, end: 17.0, out: SECONDS };

// ── web mercator (same box maths as sat.py) ─────────────────────────────────
const R = 6378137;
const mx = (lon: number) => (lon * Math.PI / 180) * R;
const my = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI / 180) / 2)) * R;
const COS = Math.cos(Q.lat * Math.PI / 180);
/** ground km across the frame → mercator metres per frame width */
const merc = (km: number) => (km * 1000) / COS;

// camera keys: ground km across the 1080 px frame, centre (lat, lon), time reached
type Key = { t: number; km: number; lat: number; lon: number };
const KEYS: Key[] = [
  { t: T.canary - 0.3, km: 780, lat: 28.55, lon: -15.75 },
  { t: T.canary + 0.9, km: 600, lat: 28.55, lon: -15.75 },
  { t: T.lanza - 1.2, km: 560, lat: 28.55, lon: -15.75 },
  { t: T.lanza, km: 90, lat: 29.03, lon: -13.65 },
  { t: T.santa - 1.2, km: 78, lat: 29.03, lon: -13.65 },
  { t: T.santa, km: 5.6, lat: Q.lat, lon: Q.lon },
  { t: T.out, km: 4.4, lat: Q.lat, lon: Q.lon },
];
const camera = (t: number) => {
  let i = 1;
  while (i < KEYS.length - 1 && t > KEYS[i].t) i++;
  const a = KEYS[i - 1], b = KEYS[i];
  const k = inOut(seg(t, a.t, b.t));
  const km = Math.exp(lerp(Math.log(a.km), Math.log(b.km), k));
  // the centre follows the zoom, so the fall reads as diving toward the target, not sliding past it
  const f = a.km === b.km ? k : (km - b.km) / (a.km - b.km);
  return { km, x: mx(b.lon) + (mx(a.lon) - mx(b.lon)) * f, y: my(b.lat) + (my(a.lat) - my(b.lat)) * f };
};

const FX = 540;   // where the camera centre sits on screen
const FY = 860;

const Satellite: React.FC<{ t: number }> = ({ t }) => {
  const cam = camera(t);
  const scale = 1080 / merc(cam.km);   // px per mercator metre
  const toScreen = (lat: number, lon: number) => ({ x: FX + (mx(lon) - cam.x) * scale, y: FY - (my(lat) - cam.y) * scale });
  return (
    <AbsoluteFill style={{ background: NAVY, overflow: "hidden" }}>
      {LAYERS.map((L, i) => {
        // a finer picture fades in only once it nearly covers the frame; a coarser one leaves once hidden
        const fin = i === 0 ? 1 : seg(Math.log(cam.km), Math.log(L.km * 0.75), Math.log(L.km * 0.45));
        const next = LAYERS[i + 1];
        const gone = next && cam.km < next.km * 0.3;
        if (fin <= 0 || gone) return null;
        const half = (L.km * 500) / Math.cos(L.lat * Math.PI / 180);
        const c = toScreen(L.lat, L.lon);
        const size = 2 * half * scale;
        return (
          <Img key={L.src} src={staticFile(L.src)} style={{
            position: "absolute", left: c.x - size / 2, top: c.y - size / 2, width: size, height: size, opacity: fin,
            ...(i === 0 ? {} : { WebkitMaskImage: "radial-gradient(closest-side, #000 80%, transparent 100%)", maskImage: "radial-gradient(closest-side, #000 80%, transparent 100%)" }),
          }} />
        );
      })}
      {/* brand-navy grade so white type reads on any terrain */}
      <AbsoluteFill style={{ background: `linear-gradient(180deg, rgba(2,6,17,.55) 0%, rgba(2,6,17,.1) 38%, rgba(2,6,17,.1) 70%, rgba(2,6,17,.5) 100%)` }} />
    </AbsoluteFill>
  );
};

const Pin: React.FC<{ t: number }> = ({ t }) => {
  if (t < T.pin || t > T.page + 0.6) return null;
  const drop = outBack(seg(t, T.pin, T.pin + 0.55));
  const o = Math.min(seg(t, T.pin, T.pin + 0.12), 1 - seg(t, T.page + 0.1, T.page + 0.5));
  const W = 92, H = 122;   // tip of the pin sits on the reef point (FX, FY)
  return (
    <svg width={W} height={H} viewBox="0 0 60 80" style={{
      position: "absolute", left: FX - W / 2, top: FY - H, opacity: o, overflow: "visible",
      transform: `translateY(${lerp(-260, 0, drop)}px)`, filter: "drop-shadow(0 10px 18px rgba(0,0,0,.55))",
    }}>
      <path d="M30 78 C30 78 4 47 4 29 C4 13 15.6 3 30 3 C44.4 3 56 13 56 29 C56 47 30 78 30 78 Z" fill={DEEP} stroke="#fff" strokeWidth={4} strokeLinejoin="round" />
    </svg>
  );
};

/** a title on the map: big, white, shadowed; line-height and padding leave room for y, p and g */
const Title: React.FC<{ t: number; a: number; b: number; size?: number; children: React.ReactNode; top: number; left: number; width: number }> = ({ t, a, b, size = 104, children, top, left, width }) => {
  if (t < a || t > b) return null;
  const e = outExpo(seg(t, a, a + 0.5));
  const o = win(t, a, b, 0.35, 0.3);
  return (
    <div style={{ position: "absolute", left, top, width, opacity: o, transform: `translateY(${lerp(36, 0, e)}px) scale(${lerp(1.06, 1, e)})`, transformOrigin: "0 0" }}>
      <H1 size={size} style={{ lineHeight: 1.15, paddingBottom: "0.14em", textShadow: "0 6px 30px rgba(0,0,0,.65), 0 2px 6px rgba(0,0,0,.5)" }}>{children}</H1>
    </div>
  );
};

const Film: React.FC<{ variant: Variant }> = ({ variant }) => {
  useInter();
  const t = useT();
  const B = SAFE[variant];

  // hook: on screen whole from frame 0; at the cut the camera pushes through it into the map
  const push = inOut(seg(t, T.cut - 0.35, T.cut + 0.05));
  const hookO = 1 - push;

  // phone: grows out of the pin, then floats in the safe box showing the whole page
  // full width: the 420 px phone scaled to the safe width, its top at the safe top; the page may run off the bottom
  const PS = 2.2;
  const pcy = B.y - 20 + (880 * PS) / 2;
  const open = outExpo(seg(t, T.page, T.page + 0.9));
  const settle = inOut(seg(t, T.page + 1.2, T.page + 2.6));
  const leave = inOut(seg(t, T.end - 0.45, T.end + 0.1));
  const float = { ry: 7 * Math.sin(t * 0.6 + 0.4), rx: 3 * Math.sin(t * 0.45 + 1.2), rz: 0.8 * Math.sin(t * 0.33 + 2), y: 6 * Math.sin(t * 0.7) };
  const calm = 1 - 0.7 * settle;   // the float calms as the camera settles on the rating card
  const pose = {
    x: 0,
    y: lerp(FY - pcy, 0, open) + float.y * calm - 140 * leave,
    s: lerp(0.06, PS, open) + 0.05 * settle - 0.12 * leave,
    rx: lerp(28, 0, open) + float.rx * calm,
    ry: lerp(-16, 0, open) + float.ry * calm,
    rz: float.rz * calm,
    o: t < T.page ? 0 : Math.min(1, seg(t, T.page, T.page + 0.2)) * (1 - leave),
  };
  const dim = 0.72 * outExpo(seg(t, T.page, T.page + 0.8));

  // end card
  const endO = seg(t, T.end - 0.4, T.end + 0.2);
  const lw = { left: B.x, width: B.w };

  return (
    <AbsoluteFill style={{ background: NAVY, overflow: "hidden" }}>
      {/* ── map: mounted just before the cut so its pictures are ready ── */}
      {t >= T.cut - 0.4 && t < T.end + 0.3 && <Satellite t={t} />}
      <Pin t={t} />
      <Title t={t} a={T.canary + 0.25} b={T.lanza - 1.0} top={B.y + 30} {...lw}>Canary Islands,<br />Spain</Title>
      <Title t={t} a={T.lanza + 0.05} b={T.santa - 1.0} top={B.y + 30} {...lw}>Lanzarote, Spain</Title>
      <Title t={t} a={T.pin + 0.35} b={T.page + 0.2} top={B.y + 30} size={96} {...lw}>El Quemao,<br />Lanzarote, Spain</Title>

      {/* ── hook: the reef, full screen, one deadpan line ── */}
      {hookO > 0 && (
        <AbsoluteFill style={{ opacity: hookO, transform: `scale(${1 + 0.35 * push})` }}>
          <OffthreadVideo src={staticFile(FOOTAGE)} muted style={{ width: "100%", height: "100%", objectFit: "cover", transform: `scale(${1.04 + 0.03 * seg(t, 0, T.cut)})` }} />
          <AbsoluteFill style={{ background: "linear-gradient(180deg, rgba(0,0,0,.35) 0%, rgba(0,0,0,.2) 40%, rgba(0,0,0,.45) 100%)" }} />
          <div style={{ position: "absolute", left: B.x, top: B.y, width: B.w, height: B.h, display: "flex", alignItems: "center" }}>
            <H1 size={124} style={{ lineHeight: 1.15, paddingBottom: "0.14em", textShadow: "0 6px 34px rgba(0,0,0,.6), 0 2px 8px rgba(0,0,0,.5)" }}>
              Volcanic reef.<br />Soft landings<br />sold separately.
            </H1>
          </div>
        </AbsoluteFill>
      )}

      {/* ── the pin opens the live spot page ── */}
      {t >= T.page - 0.1 && t < T.end + 0.3 && (
        <>
          <AbsoluteFill style={{ background: NAVY, opacity: dim * (1 - leave) }} />
          <Phone pose={pose} cy={pcy} glow={0.22} island={false}>
            <div style={{ position: "absolute", inset: 0, background: "#f4f3f3" }} />
            <Screen src={SPOT_PAGE} />
          </Phone>
        </>
      )}

      {/* ── end card ── */}
      {t >= T.end - 0.4 && (
        <AbsoluteFill style={{ opacity: endO, background: `radial-gradient(1100px 1300px at 50% 38%, #0a2a8a 0%, #061a5c 35%, ${NAVY} 100%)` }}>
          <div style={{ position: "absolute", left: B.x, top: B.y + 110, width: B.w, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: 30 }}>
            <Img src={staticFile("fonts/rosa-icon.svg")} style={{ width: 176, height: 176, transform: `scale(${lerp(0.6, 1, outBack(seg(t, T.end, T.end + 0.8)))})` }} />
            <div style={{ ...font, fontWeight: 800, fontSize: 124, letterSpacing: "-.045em", lineHeight: 1.15, paddingBottom: "0.1em", color: BLUE, ...riseIn(t, T.end + 0.15) }}>rosa.surf,</div>
            <div style={{ ...font, fontWeight: 800, fontSize: 104, letterSpacing: "-.04em", lineHeight: 1.15, paddingBottom: "0.14em", marginTop: -30, color: "#fff", ...riseIn(t, T.end + 0.3) }}>link in bio.</div>
            <div style={{ ...font, display: "inline-flex", alignItems: "center", gap: 18, padding: "22px 48px", borderRadius: 999, background: DEEP, color: "#fff", fontWeight: 800, fontSize: 44, lineHeight: 1.2,
              boxShadow: `0 0 ${36 + 14 * Math.sin(t * 3)}px rgba(17,183,242,.55)`, ...riseIn(t, T.end + 0.45) }}>rosa.surf <span>→</span></div>
          </div>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};

const riseIn = (t: number, a: number): React.CSSProperties => {
  const e = outExpo(seg(t, a, a + 0.6));
  return { opacity: seg(t, a, a + 0.3), transform: `translateY(${lerp(40, 0, e)}px)` };
};

export default Film;
