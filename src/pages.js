// HTML served to the phone. These pages run on the plain-HTTP origin of the share link, not
// inside the isolated app, and are sent with their own nonce-based CSP.

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtSize(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}

const CSS = `
:root{color-scheme:dark;--bg:#1d212b;--card:hsl(222 20% 16%);--field:hsl(222 20% 12%);--text:hsl(210 40% 98%);--muted:#8996a9;--line:hsl(217 19% 24%);--accent:#2f6bff;--lav:hsl(255 94% 85%);--ok:#4ade80;--bad:#f87171}
@media(prefers-color-scheme:light){:root{color-scheme:light;--bg:#f3f5fa;--card:#fff;--field:#f3f5fa;--text:#0f172a;--muted:#5b6678;--line:#e2e7f0;--lav:#6a55d6;--ok:#15803d;--bad:#b91c1c}}
*{box-sizing:border-box}
body{font:16px/1.5 ui-rounded,"SF Pro Rounded",system-ui,-apple-system,sans-serif;margin:0;color:var(--text);min-height:100vh;
 background:radial-gradient(70% 40% at 10% -5%,rgba(47,107,255,.28),transparent 70%),radial-gradient(50% 35% at 95% 0,rgba(167,139,250,.18),transparent 70%),var(--bg);background-attachment:fixed}
main{max-width:560px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:28px;line-height:1.1;letter-spacing:-.03em;margin:14px 0 4px}h2{font-size:16px;margin:0 0 10px}
.eyebrow{margin:0;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--lav);font-weight:700}
.muted,small{color:var(--muted)}p{margin:6px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:16px;margin:16px 0}
ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.files li{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:12px;display:flex;gap:12px;align-items:center}
.files li>div{flex:1;min-width:0;display:grid}.files a:not(.btn){color:var(--text);font-weight:600;text-decoration:none;word-break:break-all}
img{width:52px;height:52px;object-fit:cover;border-radius:12px}
.btn{font:inherit;font-weight:600;display:inline-block;padding:10px 18px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--text);text-decoration:none;cursor:pointer}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff;box-shadow:0 8px 22px -8px rgba(47,107,255,.8)}
.files .btn{padding:7px 14px;font-size:14px;color:var(--accent);border-color:color-mix(in srgb,var(--accent) 50%,var(--line))}
.badge{font-size:11px;font-weight:700;border:1px solid var(--line);border-radius:999px;padding:1px 8px;color:var(--lav);margin-left:6px}
#ups li{display:grid;grid-template-columns:1fr auto;gap:2px 10px;align-items:center}#ups progress{grid-column:1/3;width:100%;accent-color:var(--accent)}
#ups .ok small{color:var(--ok)}#ups .err small{color:var(--bad)}
input[type=text],input[type=tel]{font:inherit;width:100%;padding:14px;border-radius:14px;border:1px solid var(--line);background:var(--field);color:var(--text);letter-spacing:.25em;text-align:center;font-size:24px;font-weight:700}
.err-msg{color:var(--bad);min-height:1.4em}
.center{text-align:center;padding-top:14vh}
.pulse{width:14px;height:14px;border-radius:50%;background:var(--lav);margin:0 auto 18px;animation:p 1.6s ease-out infinite}
@keyframes p{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--lav) 60%,transparent)}100%{box-shadow:0 0 0 18px transparent}}
@media(prefers-reduced-motion:reduce){.pulse{animation:none}}
`;

function shell({ title, nonce, body, script }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>${CSS}</style></head><body><main>${body}</main>
<script nonce="${nonce}">${script}</script></body></html>`;
}

// Shared client helper: poll the server and reload when the page it should show has changed.
const POLL = (view, extra) => `
var T=TOKEN,VIEW=${JSON.stringify(view)};
function $(i){return document.getElementById(i)}
function poll(ms,onState){setInterval(function(){fetch('/'+T+'/state',{cache:'no-store'}).then(function(r){return r.json()}).then(function(s){
  if(s.view!==VIEW){location.reload();return}${extra || ''}
  if(onState)onState(s)}).catch(function(){})},ms)}
`;

const wrap = (token, code) => `(function(){var TOKEN=${JSON.stringify(token)};${code}})();`;

export function filePage({ token, nonce, entries, uploads, version, deviceName }) {
  const regular = entries.filter((e) => !e.once);
  const items =
    entries
      .map((e) => {
        const href = `/${token}/f/${e.id}/${encodeURIComponent(e.name)}`;
        const thumb = !e.once && /^image\//.test(e.type) && !/svg|hei[cf]|tiff?/i.test(e.type + e.name);
        const name = e.once
          ? `<span>${esc(e.name)}</span>`
          : `<a href="${esc(href)}">${esc(e.name)}</a>`;
        return `<li>${thumb ? `<img loading="lazy" src="${esc(href)}" alt="">` : ''}
<div>${name}<small>${fmtSize(e.size)}${e.once ? '<span class="badge">one-time</span>' : ''}</small></div>
<a class="btn" href="${esc(href)}?dl=1" download>Save</a></li>`;
      })
      .join('') || '<li class="muted">No files shared right now.</li>';

  const zip = regular.length > 1
    ? `<p><a class="btn" href="/${token}/zip" download>Download all (.zip)</a></p>` : '';
  const up = uploads
    ? `<section class="card"><h2>Send to the computer</h2>
<p class="muted">Pick photos or files on this phone. They go straight to the computer, nowhere else.</p>
<button class="btn primary" id="pick" type="button">Choose files…</button>
<input id="picker" type="file" multiple hidden><ul id="ups"></ul></section>` : '';

  const body = `<p class="eyebrow">Airlock</p><h1>Shared files</h1><p class="muted">${esc(deviceName)}</p>${up}
<ul class="files">${items}</ul>${zip}`;

  const script = wrap(token, `${POLL('files', `if(!busy&&(s.v!==${version}||!!s.uploads!==${!!uploads}))location.reload();`)}
var busy=0;poll(3000);
var pick=$('pick'),picker=$('picker'),list=$('ups');
if(pick){
 pick.onclick=function(){picker.click()};
 picker.onchange=function(){var fs=Array.prototype.slice.call(picker.files);picker.value='';var i=0;
  (function next(){if(i>=fs.length)return;send(fs[i++],next)})()};
}
function send(f,done){
 var li=document.createElement('li'),n=document.createElement('span'),bar=document.createElement('progress'),st=document.createElement('small');
 n.textContent=f.name;bar.max=1;bar.value=0;st.textContent='0%';
 li.appendChild(n);li.appendChild(st);li.appendChild(bar);list.appendChild(li);busy++;
 var x=new XMLHttpRequest();x.open('POST','/'+T+'/upload?name='+encodeURIComponent(f.name));
 x.setRequestHeader('Content-Type',f.type||'application/octet-stream');
 x.upload.onprogress=function(e){if(e.lengthComputable){bar.value=e.loaded/e.total;st.textContent=Math.round(e.loaded*100/e.total)+'%'}};
 function fin(ok,msg){busy--;bar.hidden=true;st.textContent=ok?'Sent':msg;li.className=ok?'ok':'err';done()}
 x.onload=function(){if(x.status===200)fin(true);else{var m='Failed';try{m=JSON.parse(x.responseText).error||m}catch(e){}fin(false,m)}};
 x.onerror=function(){fin(false,'Connection lost')};x.send(f);
}`);
  return shell({ title: 'Shared files', nonce, body, script });
}

export function waitPage({ token, nonce, deviceName }) {
  const body = `<div class="center"><div class="pulse"></div><h1>Waiting for approval</h1>
<p class="muted">Ask the person at the computer to allow “${esc(deviceName)}”.</p><p id="msg" class="muted"></p></div>`;
  return shell({ title: 'Waiting for approval', nonce, body, script: wrap(token, `${POLL('wait')}poll(1500);`) });
}

export function deniedPage({ token, nonce }) {
  const body = `<div class="center"><h1>Access declined</h1><p class="muted">The computer did not allow this device.</p></div>`;
  return shell({ title: 'Access declined', nonce, body, script: wrap(token, `${POLL('denied')}poll(4000);`) });
}

export function pinPage({ token, nonce }) {
  const body = `<div class="center"><h1>Enter the PIN</h1>
<p class="muted">The PIN is shown in the Airlock window on the computer.</p>
<form id="f" autocomplete="off"><p><input id="pin" type="tel" inputmode="numeric" pattern="[0-9 ]*" maxlength="12" autocomplete="one-time-code" autofocus></p>
<p class="err-msg" id="msg"></p><p><button class="btn primary" type="submit">Continue</button></p></form></div>`;
  const script = wrap(token, `${POLL('pin')}poll(3000);
$('f').onsubmit=function(e){e.preventDefault();var v=$('pin').value;$('msg').textContent='';
 fetch('/'+T+'/pin',{method:'POST',body:v,cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
  if(j.ok)location.reload();else{$('msg').textContent=j.error||'Wrong PIN';$('pin').value=''}
 }).catch(function(){$('msg').textContent='Connection lost'})};`);
  return shell({ title: 'Enter PIN', nonce, body, script });
}

export const CSP = (nonce) =>
  `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
