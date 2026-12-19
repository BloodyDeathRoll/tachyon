// Brand & closing card: the account's card, set once and used by every video (src/card.ts), with a
// live preview of the card on a dark and a light screen. The same form answers a "Define your
// closing card" task (src/pages/needs.ts). A video's own page can override the card's words for
// that video alone, marked as an override.
//
//   GET  /<client>/settings/brand         the form
//   POST /<client>/settings/brand         save it (multipart: the logo is a file)
//   GET  /<client>/settings/brand/logo    the account's logo, for the preview

import { cardOf, KINDS, lacks, LOGO_MAX, logoFile, logoOf, parseCard, saveCard, type Json } from "../card.ts";
import { answer, gotQuery } from "../requeue.ts";
import { keyField } from "./needs.ts";
import { esc, header, icon, path, redirect, shell, type Page } from "./shell.ts";

const KIND_LABEL: Record<string, string> = { link_in_bio: "The link in my bio", website_url: "A website", whatsapp: "WhatsApp", other: "Something else" };
const s = (v: unknown) => (typeof v === "string" ? v : "");

/** The form, filled with `card`; `errors` next to their fields. `back`: where a save lands
    ("needs": the Overview's Needs you). `words`: a video's override (no logo, colours or font). */
export function cardForm(p: Page, card: Json | null, errors: Record<string, string>, opts: { action: string; back?: string; words?: boolean; submit?: string }): string {
  const c = card ?? {};
  const d = (c.destination ?? {}) as Json;
  const kind = s(d.kind) || "link_in_bio";
  const err = (k: string) => (errors[k] ? `<p class=ferr role=alert>${esc(errors[k])}</p>` : "");
  const text = (k: string, label: string, hint: string, v: string, attrs = "") => `<label class=fl><span>${label}</span><input type=text name=${k} value='${esc(v)}' dir=auto ${attrs}${errors[k] ? " aria-invalid=true" : ""}><small>${hint}</small>${err(k)}</label>`;
  const kinds = KINDS.map((k) => `<label class=rad><input type=radio name=kind value=${k}${k === kind ? " checked" : ""}>${KIND_LABEL[k]}</label>`).join("");
  const hasLogo = Boolean(s(c.logo_key));
  const logoUrl = `${path(p.client.id)}/settings/brand/logo?v=${encodeURIComponent(s(c.logo_sha).slice(0, 16))}`;   // a new logo is a new address: never the old one from the cache
  const colors = Array.isArray(c.colors) ? (c.colors as string[]).join(", ") : "";
  const font = c.font && c.font !== "none" ? s(c.font) : "";
  const extra = opts.words ? "" : `
<fieldset class=fl><legend>Logo</legend>${hasLogo ? `<div class=logonow><img src='${logoUrl}' alt='Your logo'><label class=chk><input type=checkbox name=logo_remove value=1> Remove it</label></div>` : ""}
<input type=file name=logo accept='image/png,image/jpeg,image/webp'><small>A PNG with a transparent background looks best. Up to ${LOGO_MAX / 1024 / 1024} MB.</small>${err("logo")}</fieldset>
<fieldset class=fl><legend>Colours</legend><label class=rad><input type=radio name=colors_pref value=none${colors ? "" : " checked"}>No preference</label><label class=rad><input type=radio name=colors_pref value=set${colors ? " checked" : ""}>These colours</label>
<input type=text name=colors value='${esc(colors)}' placeholder='#0B0C10, #C9A227'${errors.colors ? " aria-invalid=true" : ""}>${err("colors")}</fieldset>
<fieldset class=fl><legend>Font</legend><label class=rad><input type=radio name=font_pref value=none${font ? "" : " checked"}>No preference</label><label class=rad><input type=radio name=font_pref value=set${font ? " checked" : ""}>This font</label>
<input type=text name=font value='${esc(font)}' placeholder='e.g. Playfair Display'>${err("font")}</fieldset>`;
  const preview = `<div class=cprev aria-label='Preview of your closing card'>${["dark", "light"].map((t) => `<div class='cframe ${t}'><div class=cin>`
    + `<img class=clogo alt=''${hasLogo && !opts.words ? ` src='${logoUrl}'` : " hidden"}><b class=cname dir=auto></b><span class=ccta dir=auto></span><small class=chandle></small></div></div>`).join("")}</div>`;
  return `<form method=post action='${opts.action}' enctype=multipart/form-data class=cardf>${keyField()}${opts.back ? `<input type=hidden name=back value='${esc(opts.back)}'>` : ""}`
    + `<div class=cgrid><div>`
    + text("brand", "Name on the card", "Exactly as it should appear.", s(c.brand), "maxlength=120 required")
    + text("cta", "Call to action", "Word for word, e.g. “Book a strategy call”.", s(c.cta), "maxlength=120 required")
    + `<fieldset class=fl><legend>Where it leads</legend><div class=rads>${kinds}</div>${err("kind")}`
    + `<input type=text name=value value='${esc(s(d.value))}' dir=ltr placeholder='https://… or +972…'${kind === "link_in_bio" ? " hidden" : ""}${errors.value ? " aria-invalid=true" : ""}>${err("value")}</fieldset>`
    + text("handle", "Instagram handle to show", "Optional.", s(c.handle), "maxlength=31 dir=ltr placeholder='@yourhandle'")
    + extra
    + `<div class=btns><button class='btn pri'>${esc(opts.submit ?? "Save")}</button></div></div>`
    + `<div><p class=hint style='margin:0 0 10px'>Preview</p>${preview}</div></div></form><script>${CARD_JS}</script>`;
}

// the preview follows the form as it is typed; a chosen logo shows before it is uploaded
const CARD_JS = `(()=>{for(const f of document.querySelectorAll('.cardf')){const q=n=>f.querySelector('[name='+n+']');
const draw=()=>{for(const fr of f.querySelectorAll('.cframe')){fr.querySelector('.cname').textContent=q('brand').value;fr.querySelector('.ccta').textContent=q('cta').value;
 const h=(q('handle').value||'').trim().replace(/^@/,'');fr.querySelector('.chandle').textContent=h?'@'+h:'';}
 const k=f.querySelector('[name=kind]:checked');if(q('value'))q('value').hidden=!k||k.value==='link_in_bio';
 const cp=f.querySelector('[name=colors_pref]:checked'),c1=cp&&cp.value==='set'?((q('colors').value.match(/#[0-9a-fA-F]{6}/)||[])[0]||''):'';for(const b of f.querySelectorAll('.ccta'))b.style.background=c1;};
f.addEventListener('input',draw);f.addEventListener('change',draw);draw();
const file=q('logo');if(file)file.addEventListener('change',()=>{const x=file.files[0];if(!x)return;const r=new FileReader();r.onload=()=>{for(const i of f.querySelectorAll('.clogo')){i.src=r.result;i.hidden=false;}};r.readAsDataURL(x);});
const rm=q('logo_remove');if(rm)rm.addEventListener('change',()=>{for(const i of f.querySelectorAll('.clogo'))i.hidden=rm.checked;});}})();`;

/** GET /<client>/settings/brand. */
export function renderBrand(p: Page, q: URLSearchParams, card?: Json | null, errors: Record<string, string> = {}, status = 200): Response {
  const left = lacks(card === undefined ? cardOf(p.client.grants) : card);
  const note = left.length && !Object.keys(errors).length ? `<div class=note>Your videos wait until this card is whole: the name, the call to action and where it leads.</div>` : "";
  const body = `${header(p)}<a class=back href='${path(p.client.id)}/settings'>${icon("back", 16)}Settings</a><h1>Brand &amp; closing card</h1>`
    + `<p class=sub>Every video ends on this card. Set it once: every video uses it, and a video can change its words on its own page.</p>${note}`
    + (!left.length && cardOf(p.client.grants)?.made_by === "tachyon" && card === undefined ? `<div class=note>We made this card for you from your brand files. Change anything here and save: from then on it is yours.</div>` : "")
    + `<section class=card style='margin-top:20px'>${cardForm(p, card === undefined ? cardOf(p.client.grants) : card, errors, { action: `${path(p.client.id)}/settings/brand`, back: q.get("back") ?? "" })}</section>`;
  const res = shell(p, "settings", body, "Brand & closing card");
  return status === 200 ? res : new Response(res.body, { status, headers: res.headers });
}

/** POST /<client>/settings/brand: the card, whole or with what to change; saved, the tasks it answers resolve. */
export async function saveBrand(p: Page, form: FormData): Promise<Response> {
  const before = cardOf(p.client.grants);
  const { card, errors } = parseCard(form, before);
  const logo = await logoOf(form);
  if (logo && "error" in logo) errors.logo = logo.error;
  if (Object.keys(errors).length && logo && !("error" in logo)) errors.logo = "Nothing was saved: choose the logo again with the fixes below.";   // a browser never keeps a chosen file
  if (Object.keys(errors).length) return renderBrand(p, new URLSearchParams({ back: String(form.get("back") ?? "") }), card, errors, 422);
  const back = form.get("back") === "needs" ? path(p.client.id) : `${path(p.client.id)}/settings`;
  const done = await answer(p.c, form.get("key"), async () => {
    const freed = await saveCard({ ...p.c, env: p.env }, card, logo && !("error" in logo) ? logo : null, form.get("logo_remove") === "1");
    return { value: null, freed };   // the videos the card was the last thing holding are made now
  });
  if (!done) return redirect(back);   // the same save again: it was taken
  const { freed, made } = done;
  return freed.length ? redirect(`${back}?${gotQuery(freed.length, made)}${back === path(p.client.id) ? "#needs" : ""}`) : redirect(`${back}${back === path(p.client.id) ? "#needs" : ""}`, "saved");
}

/** GET /<client>/settings/brand/logo. */
export function brandLogo(p: Page): Promise<Response> {
  return logoFile(p.env, p.client.id, p.client.grants);
}

/** The Settings page's card: what the closing card says now, and where to change it. */
export function brandCard(p: Page): string {
  const c = cardOf(p.client.grants);
  const left = lacks(c);
  const made = !left.length && c!.made_by === "tachyon" ? " <span class=hint>Made for you from your brand files: change it any time.</span>" : "";
  const line = left.length ? "Not set: your videos wait for it." : `${esc(s(c!.brand))} · ${esc(s(c!.cta))}${made}`;
  return `<section class=card style='margin-top:20px'><div class=switch style='border:0;padding:0'><div><b>Brand &amp; closing card</b><div class=muted style='font-size:14px' dir=auto>${line}</div></div>`
    + `<a class='btn ${left.length ? "pri" : "sec"}' href='${path(p.client.id)}/settings/brand'>${left.length ? "Set it up" : "Edit"}</a></div></section>`;
}
