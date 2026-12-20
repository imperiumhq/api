function te(e){let n=Object.entries(e.colors).map(([r,t])=>`--imp-${r}:${t}`);return n.push(`--imp-r-ctl:${e.radius.control}px`,`--imp-r-card:${e.radius.card}px`,`--imp-r-inner:${e.radius.inner}px`,`--imp-r-sm:${e.radius.small}px`),n.push(`--imp-font:${e.font.sans}`,`--imp-mono:${e.font.mono}`),n}function O(e,n){let r=e.documentElement;for(let t of te(n)){let s=t.indexOf(":");r.style.setProperty(t.slice(0,s),t.slice(s+1))}r.dataset.mode=n.mode}function ne(e){let n=[],r=`
:root {
  color-scheme: light;
  --imp-shadow-quiet: 0 1px 2px rgb(23 23 23 / .12), 0 0 0 1px rgb(23 23 23 / .08);
  --imp-focus: color-mix(in srgb, var(--imp-accent) 55%, transparent);
  --imp-ease: cubic-bezier(.23, 1, .32, 1);
}
:root[data-mode="dark"] {
  color-scheme: dark;
  --imp-shadow-quiet: 0 0 0 .5px #3d3d38, 0 1px 0 #000;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; overscroll-behavior: none; }
body {
  font: 400 13.5px/1.5 var(--imp-font);
  color: var(--imp-ink);
  -webkit-font-smoothing: antialiased;
  font-feature-settings: "ss01", "cv11";
}
#root { display: flow-root; }
h1, h2, h3 { margin: 0; font-weight: 600; text-wrap: balance; }
h1, .imp-h1 { font-size: 22px; line-height: 1.15; letter-spacing: -.035em; }
h2, .imp-h2 { font-size: 15px; line-height: 1.3; letter-spacing: -.02em; }
h3, .imp-h3 { font-size: 13.5px; letter-spacing: -.01em; }
p { margin: 0; text-wrap: pretty; }
a { color: var(--imp-accent); text-decoration: none; }
a:hover { color: var(--imp-accent-deep); }
code, .imp-mono { font-family: var(--imp-mono); font-size: 12.5px; }
::selection { background: var(--imp-accent-tint); }
:focus-visible { outline: 2px solid var(--imp-focus); outline-offset: 2px; }
* { scrollbar-color: var(--imp-edge) transparent; scrollbar-width: thin; }

.imp-muted { color: var(--imp-ink-2); }
.imp-small { font-size: 12.5px; }
.imp-stack { display: grid; gap: 12px; }
.imp-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.imp-grow { flex: 1; min-width: 0; }

.imp-sheet {
  display: flow-root;
  background: var(--imp-surface);
  border-radius: var(--imp-r-card);
  box-shadow: 0 0 0 1px var(--imp-line);
}
.imp-sheet-head { display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 16px; border-bottom: 1px solid var(--imp-line); }
.imp-sheet-body { padding: 16px; }
.imp-inset { background: var(--imp-inset); border-radius: var(--imp-r-inner); box-shadow: inset 0 0 0 1px var(--imp-line); }

.imp-list { display: grid; }
.imp-list > * + * { border-top: 1px solid var(--imp-line); }
.imp-row { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 10px 16px; }
.imp-row-title { font-weight: 500; }
.imp-row-sub { font-size: 12.5px; color: var(--imp-ink-2); }

.imp-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  height: 32px; padding: 0 12px; border: 0; border-radius: var(--imp-r-ctl);
  font: 500 13px/1 var(--imp-font); letter-spacing: -.005em; white-space: nowrap;
  color: var(--imp-ink); background: var(--imp-surface); box-shadow: var(--imp-shadow-quiet);
  cursor: pointer;
  transition: background-color .15s, color .15s, box-shadow .15s, transform .15s var(--imp-ease);
}
:root[data-mode="dark"] .imp-btn { background: #232321; }
.imp-btn:hover:not(:disabled) { background: var(--imp-inset); }
:root[data-mode="dark"] .imp-btn:hover:not(:disabled) { background: #2a2a28; }
.imp-btn:active:not(:disabled) { transform: scale(.97); }
.imp-btn:disabled { opacity: .45; cursor: default; }
.imp-btn-primary, :root[data-mode="dark"] .imp-btn-primary { color: #fff; background: var(--imp-accent); box-shadow: 0 0 0 1px var(--imp-surface), 0 1px 0 rgb(0 0 0 / .12); }
.imp-btn-primary:hover:not(:disabled), :root[data-mode="dark"] .imp-btn-primary:hover:not(:disabled) { background: var(--imp-accent-deep); }
.imp-btn-dark, :root[data-mode="dark"] .imp-btn-dark { color: var(--imp-surface); background: var(--imp-ink); box-shadow: 0 0 0 1px var(--imp-surface); }
.imp-btn-dark:hover:not(:disabled), :root[data-mode="dark"] .imp-btn-dark:hover:not(:disabled) { background: color-mix(in srgb, var(--imp-ink) 93%, var(--imp-surface)); }
.imp-btn-danger, :root[data-mode="dark"] .imp-btn-danger { color: #fff; background: var(--imp-bad); box-shadow: 0 0 0 1px var(--imp-surface); }
.imp-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--imp-bad) 88%, #000); }
.imp-btn-ghost, :root[data-mode="dark"] .imp-btn-ghost { background: transparent; box-shadow: none; color: var(--imp-ink-2); }
.imp-btn-ghost:hover:not(:disabled), :root[data-mode="dark"] .imp-btn-ghost:hover:not(:disabled) { color: var(--imp-ink); background: color-mix(in srgb, var(--imp-ink) 5%, transparent); }
.imp-icon-btn { width: 32px; padding: 0; }

.imp-field {
  display: block; width: 100%; height: 36px; padding: 0 11px;
  font: 400 13.5px/1.4 var(--imp-font); color: var(--imp-ink);
  background: var(--imp-inset); border: 0; border-radius: var(--imp-r-ctl);
  box-shadow: inset 0 0 0 1px var(--imp-line);
  transition: box-shadow .15s;
}
textarea.imp-field { height: auto; min-height: 84px; padding: 9px 11px; resize: vertical; }
.imp-field::placeholder { color: var(--imp-ink-3); }
.imp-field:focus { outline: none; box-shadow: inset 0 0 0 1px var(--imp-accent), 0 0 0 3px color-mix(in srgb, var(--imp-accent) 18%, transparent); }
.imp-label { display: grid; gap: 6px; font-size: 12.5px; color: var(--imp-ink-2); }

.imp-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--imp-ink-3); }
.imp-good { color: var(--imp-good); } .imp-warn { color: var(--imp-warn); } .imp-bad { color: var(--imp-bad); }

.imp-empty { display: grid; justify-items: center; gap: 4px; padding: 36px 20px; text-align: center; }
.imp-empty-title { font-weight: 500; }
.imp-empty-body { color: var(--imp-ink-2); font-size: 12.5px; max-width: 360px; }

.imp-spin { width: 15px; height: 15px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--imp-accent) 25%, transparent); border-top-color: var(--imp-accent); animation: imp-spin .7s linear infinite; }
@keyframes imp-spin { to { transform: rotate(360deg); } }

imp-toggle { display: inline-block; line-height: 0; }
imp-toggle button { position: relative; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--imp-edge); cursor: pointer; transition: background-color .2s; }
imp-toggle[checked] button { background: var(--imp-accent); }
imp-toggle button::after { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / .25); transition: transform .2s var(--imp-ease); }
imp-toggle[checked] button::after { transform: translateX(14px); }

imp-select { position: relative; display: inline-block; min-width: 160px; }
imp-select > button { width: 100%; justify-content: space-between; }
imp-select [role="listbox"] {
  position: absolute; z-index: 10; left: 0; right: 0; top: calc(100% + 6px); margin: 0; padding: 4px; list-style: none;
  background: var(--imp-surface); border-radius: var(--imp-r-inner);
  box-shadow: 0 0 0 1px var(--imp-line), 0 12px 32px -12px rgb(0 0 0 / .25);
}
imp-select [role="option"] { padding: 7px 9px; border-radius: var(--imp-r-sm); cursor: pointer; }
imp-select [role="option"][aria-selected="true"] { color: var(--imp-accent); }
imp-select [role="option"]:hover, imp-select [role="option"].on { background: color-mix(in srgb, var(--imp-ink) 6%, transparent); }

@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation-duration: 0s !important; } }
`.replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g,(t)=>(n.push(t),"")).replace(/:root/g,":scope").replace(/(^|\n)body \{/g,"$1:scope {");return`${n.join(`
`)}
@scope (${e}) {
${r}
}`}function z(e){if(!e.getElementById("imp-ui-kit")){let n=e.createElement("style");n.id="imp-ui-kit",n.textContent=ne(".imp-kit"),e.head.append(n)}B()}function D(e){if(e.getElementById("imp-ui"))return;let n=e.createElement("style");n.id="imp-ui",n.textContent=`
:root {
  color-scheme: light;
  --imp-shadow-quiet: 0 1px 2px rgb(23 23 23 / .12), 0 0 0 1px rgb(23 23 23 / .08);
  --imp-focus: color-mix(in srgb, var(--imp-accent) 55%, transparent);
  --imp-ease: cubic-bezier(.23, 1, .32, 1);
}
:root[data-mode="dark"] {
  color-scheme: dark;
  --imp-shadow-quiet: 0 0 0 .5px #3d3d38, 0 1px 0 #000;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; overscroll-behavior: none; }
body {
  font: 400 13.5px/1.5 var(--imp-font);
  color: var(--imp-ink);
  -webkit-font-smoothing: antialiased;
  font-feature-settings: "ss01", "cv11";
}
#root { display: flow-root; }
h1, h2, h3 { margin: 0; font-weight: 600; text-wrap: balance; }
h1, .imp-h1 { font-size: 22px; line-height: 1.15; letter-spacing: -.035em; }
h2, .imp-h2 { font-size: 15px; line-height: 1.3; letter-spacing: -.02em; }
h3, .imp-h3 { font-size: 13.5px; letter-spacing: -.01em; }
p { margin: 0; text-wrap: pretty; }
a { color: var(--imp-accent); text-decoration: none; }
a:hover { color: var(--imp-accent-deep); }
code, .imp-mono { font-family: var(--imp-mono); font-size: 12.5px; }
::selection { background: var(--imp-accent-tint); }
:focus-visible { outline: 2px solid var(--imp-focus); outline-offset: 2px; }
* { scrollbar-color: var(--imp-edge) transparent; scrollbar-width: thin; }

.imp-muted { color: var(--imp-ink-2); }
.imp-small { font-size: 12.5px; }
.imp-stack { display: grid; gap: 12px; }
.imp-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.imp-grow { flex: 1; min-width: 0; }

.imp-sheet {
  display: flow-root;
  background: var(--imp-surface);
  border-radius: var(--imp-r-card);
  box-shadow: 0 0 0 1px var(--imp-line);
}
.imp-sheet-head { display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 16px; border-bottom: 1px solid var(--imp-line); }
.imp-sheet-body { padding: 16px; }
.imp-inset { background: var(--imp-inset); border-radius: var(--imp-r-inner); box-shadow: inset 0 0 0 1px var(--imp-line); }

.imp-list { display: grid; }
.imp-list > * + * { border-top: 1px solid var(--imp-line); }
.imp-row { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 10px 16px; }
.imp-row-title { font-weight: 500; }
.imp-row-sub { font-size: 12.5px; color: var(--imp-ink-2); }

.imp-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  height: 32px; padding: 0 12px; border: 0; border-radius: var(--imp-r-ctl);
  font: 500 13px/1 var(--imp-font); letter-spacing: -.005em; white-space: nowrap;
  color: var(--imp-ink); background: var(--imp-surface); box-shadow: var(--imp-shadow-quiet);
  cursor: pointer;
  transition: background-color .15s, color .15s, box-shadow .15s, transform .15s var(--imp-ease);
}
:root[data-mode="dark"] .imp-btn { background: #232321; }
.imp-btn:hover:not(:disabled) { background: var(--imp-inset); }
:root[data-mode="dark"] .imp-btn:hover:not(:disabled) { background: #2a2a28; }
.imp-btn:active:not(:disabled) { transform: scale(.97); }
.imp-btn:disabled { opacity: .45; cursor: default; }
.imp-btn-primary, :root[data-mode="dark"] .imp-btn-primary { color: #fff; background: var(--imp-accent); box-shadow: 0 0 0 1px var(--imp-surface), 0 1px 0 rgb(0 0 0 / .12); }
.imp-btn-primary:hover:not(:disabled), :root[data-mode="dark"] .imp-btn-primary:hover:not(:disabled) { background: var(--imp-accent-deep); }
.imp-btn-dark, :root[data-mode="dark"] .imp-btn-dark { color: var(--imp-surface); background: var(--imp-ink); box-shadow: 0 0 0 1px var(--imp-surface); }
.imp-btn-dark:hover:not(:disabled), :root[data-mode="dark"] .imp-btn-dark:hover:not(:disabled) { background: color-mix(in srgb, var(--imp-ink) 93%, var(--imp-surface)); }
.imp-btn-danger, :root[data-mode="dark"] .imp-btn-danger { color: #fff; background: var(--imp-bad); box-shadow: 0 0 0 1px var(--imp-surface); }
.imp-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--imp-bad) 88%, #000); }
.imp-btn-ghost, :root[data-mode="dark"] .imp-btn-ghost { background: transparent; box-shadow: none; color: var(--imp-ink-2); }
.imp-btn-ghost:hover:not(:disabled), :root[data-mode="dark"] .imp-btn-ghost:hover:not(:disabled) { color: var(--imp-ink); background: color-mix(in srgb, var(--imp-ink) 5%, transparent); }
.imp-icon-btn { width: 32px; padding: 0; }

.imp-field {
  display: block; width: 100%; height: 36px; padding: 0 11px;
  font: 400 13.5px/1.4 var(--imp-font); color: var(--imp-ink);
  background: var(--imp-inset); border: 0; border-radius: var(--imp-r-ctl);
  box-shadow: inset 0 0 0 1px var(--imp-line);
  transition: box-shadow .15s;
}
textarea.imp-field { height: auto; min-height: 84px; padding: 9px 11px; resize: vertical; }
.imp-field::placeholder { color: var(--imp-ink-3); }
.imp-field:focus { outline: none; box-shadow: inset 0 0 0 1px var(--imp-accent), 0 0 0 3px color-mix(in srgb, var(--imp-accent) 18%, transparent); }
.imp-label { display: grid; gap: 6px; font-size: 12.5px; color: var(--imp-ink-2); }

.imp-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--imp-ink-3); }
.imp-good { color: var(--imp-good); } .imp-warn { color: var(--imp-warn); } .imp-bad { color: var(--imp-bad); }

.imp-empty { display: grid; justify-items: center; gap: 4px; padding: 36px 20px; text-align: center; }
.imp-empty-title { font-weight: 500; }
.imp-empty-body { color: var(--imp-ink-2); font-size: 12.5px; max-width: 360px; }

.imp-spin { width: 15px; height: 15px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--imp-accent) 25%, transparent); border-top-color: var(--imp-accent); animation: imp-spin .7s linear infinite; }
@keyframes imp-spin { to { transform: rotate(360deg); } }

imp-toggle { display: inline-block; line-height: 0; }
imp-toggle button { position: relative; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--imp-edge); cursor: pointer; transition: background-color .2s; }
imp-toggle[checked] button { background: var(--imp-accent); }
imp-toggle button::after { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / .25); transition: transform .2s var(--imp-ease); }
imp-toggle[checked] button::after { transform: translateX(14px); }

imp-select { position: relative; display: inline-block; min-width: 160px; }
imp-select > button { width: 100%; justify-content: space-between; }
imp-select [role="listbox"] {
  position: absolute; z-index: 10; left: 0; right: 0; top: calc(100% + 6px); margin: 0; padding: 4px; list-style: none;
  background: var(--imp-surface); border-radius: var(--imp-r-inner);
  box-shadow: 0 0 0 1px var(--imp-line), 0 12px 32px -12px rgb(0 0 0 / .25);
}
imp-select [role="option"] { padding: 7px 9px; border-radius: var(--imp-r-sm); cursor: pointer; }
imp-select [role="option"][aria-selected="true"] { color: var(--imp-accent); }
imp-select [role="option"]:hover, imp-select [role="option"].on { background: color-mix(in srgb, var(--imp-ink) 6%, transparent); }

@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation-duration: 0s !important; } }
`,e.head.prepend(n),B()}class _ extends HTMLElement{static observedAttributes=["checked","disabled","label"];#e=document.createElement("button");connectedCallback(){if(!this.#e.isConnected)this.#e.type="button",this.#e.setAttribute("role","switch"),this.#e.addEventListener("click",()=>{this.checked=!this.checked,this.dispatchEvent(new Event("change",{bubbles:!0}))}),this.append(this.#e);this.sync()}attributeChangedCallback(){this.sync()}get checked(){return this.hasAttribute("checked")}set checked(e){this.toggleAttribute("checked",e)}sync(){this.#e.setAttribute("aria-checked",String(this.checked)),this.#e.disabled=this.hasAttribute("disabled");let e=this.getAttribute("label");if(e)this.#e.setAttribute("aria-label",e)}}class F extends HTMLElement{static observedAttributes=["value"];#e=document.createElement("button");#t=document.createElement("ul");#n=[];#r="";#s=0;connectedCallback(){if(this.#e.isConnected)return;if(this.#e.type="button",this.#e.className="imp-btn",this.#e.setAttribute("aria-haspopup","listbox"),this.#t.setAttribute("role","listbox"),this.#t.hidden=!0,this.#e.addEventListener("click",()=>this.toggle()),this.#e.addEventListener("keydown",(e)=>this.key(e)),this.#t.addEventListener("click",(e)=>{let n=e.target.closest('[role="option"]');if(n)this.pick(n.dataset.value??"")}),document.addEventListener("pointerdown",(e)=>!this.contains(e.target)&&this.close()),this.append(this.#e,this.#t),!this.#n.length){try{this.#n=JSON.parse(this.getAttribute("options")??"[]")}catch{this.#n=[]}this.#r=this.getAttribute("value")??this.#n[0]?.value??""}this.render()}attributeChangedCallback(e,n,r){if(r===null||r===this.#r)return;this.#r=r,this.render()}set options(e){if(this.#n=e,!e.some((n)=>n.value===this.#r))this.#r=e[0]?.value??"";this.render()}get options(){return this.#n}get value(){return this.#r}set value(e){this.#r=e,this.render()}toggle(){if(this.#t.hidden)this.#s=Math.max(0,this.#n.findIndex((e)=>e.value===this.#r)),this.#t.hidden=!1,this.render();else this.close()}close(){if(this.#t.hidden)return;this.#t.hidden=!0,this.render()}pick(e){this.#r=e,this.close(),this.render(),this.dispatchEvent(new Event("change",{bubbles:!0})),this.#e.focus()}key(e){if(e.key==="ArrowDown"||e.key==="ArrowUp"){if(e.preventDefault(),this.#t.hidden)return this.toggle();this.#s=(this.#s+(e.key==="ArrowDown"?1:-1)+this.#n.length)%this.#n.length,this.render()}else if(e.key==="Enter"&&!this.#t.hidden){e.preventDefault();let n=this.#n[this.#s];if(n)this.pick(n.value)}else if(e.key==="Escape")this.close()}render(){let e=this.#n.find((n)=>n.value===this.#r);this.#e.textContent=e?.label??"Choose",this.#e.setAttribute("aria-expanded",String(!this.#t.hidden)),this.#t.replaceChildren(...this.#n.map((n,r)=>{let t=document.createElement("li");if(t.setAttribute("role","option"),t.dataset.value=n.value,t.textContent=n.label,t.setAttribute("aria-selected",String(n.value===this.#r)),r===this.#s)t.classList.add("on");return t}))}}class W extends HTMLElement{connectedCallback(){if(this.classList.add("imp-empty"),this.childElementCount)return;let e=document.createElement("div");e.className="imp-empty-title",e.textContent=this.getAttribute("heading")??"";let n=document.createElement("div");n.className="imp-empty-body",n.textContent=this.getAttribute("body")??"",this.append(e,n)}}function B(){let e=(n,r)=>customElements.get(n)||customElements.define(n,r);e("imp-toggle",_),e("imp-select",F),e("imp-empty",W)}function a(e,n={},...r){let t=document.createElement(e);for(let[s,l]of Object.entries(n)){if(l===void 0||l===null||l===!1)continue;if(s.startsWith("on")&&typeof l==="function")t.addEventListener(s.slice(2).toLowerCase(),l);else if(s==="class")t.className=String(l);else if(s in t&&typeof l!=="string")t[s]=l;else t.setAttribute(s,l===!0?"":String(l))}for(let s of r.flat())if(s!==null&&s!==void 0&&s!==!1)t.append(s);return t}var f=1;var re=["server.started","server.stopped","player.joined","player.left","theme.changed","nav.changed"],se={"servers.list":"servers.read","servers.get":"servers.read","servers.power":"servers.power","console.logs":"console.read","console.send":"console.write","files.list":"files.read","files.read":"files.read","files.write":"files.write","players.list":"players.read","players.get":"players.read","players.action":"players.manage","users.list":"users.read","nodes.list":"nodes.read","storage.get":"storage","storage.set":"storage","storage.delete":"storage","storage.list":"storage","settings.get":null},ie=Object.keys(se),oe=["sidebar.add","pages.add","widgets.add","actions.add","palette.add","settings.section","ui.remove","nav.go","nav.current","server.current","toast","dialog.confirm","theme.tokens","fetch","console.subscribe","events.subscribe"];var y={id:64,method:40,message:512,payload:1e6,height:2e4,callTimeout:15e3,dialogTimeout:6e5,invokeTimeout:1e4,readyTimeout:8e3,pending:256},ke=new Set([...ie,...oe]),M=(e)=>!!e&&typeof e==="object"&&!Array.isArray(e),I=(e,n)=>typeof e==="string"&&e.length>0&&e.length<=n,ae=(e)=>typeof e==="string"&&(e==="console.line"||re.includes(e));function C(e){if(!M(e)||e.imp!==f||typeof e.t!=="string")return null;switch(e.t){case"init":if(!M(e.plugin)||!I(e.plugin.id,128)||typeof e.mode!=="string"||!M(e.tokens))return null;return e;case"result":if(!I(e.id,y.id)||typeof e.ok!=="boolean")return null;if(e.ok)return{imp:1,t:"result",id:e.id,ok:!0,value:e.value};return{imp:1,t:"result",id:e.id,ok:!1,error:le(e.error)??{code:"error",message:"The call failed."}};case"event":return ae(e.name)?{imp:1,t:"event",name:e.name,data:e.data}:null;case"invoke":return I(e.id,y.id)&&I(e.fn,y.id)?{imp:1,t:"invoke",id:e.id,fn:e.fn,arg:e.arg}:null;case"tokens":return M(e.tokens)?{imp:1,t:"tokens",tokens:e.tokens}:null}return null}function le(e){if(!M(e))return null;return{code:typeof e.code==="string"?e.code.slice(0,64):"error",message:typeof e.message==="string"?e.message.slice(0,y.message):"The call failed."}}var w=(e,n)=>Object.fromEntries(n.filter((r)=>e[r]!==void 0).map((r)=>[r,e[r]]));function U(e){let n=async(t)=>{let s=t??e.server()??(await e.call("server.current",{}))?.id;if(!s)throw Error("No server is open.");return s},r=(t,s={})=>e.call("fetch",{path:t,...s});return{get plugin(){return e.plugin()},sidebar:{add:(t)=>e.register("sidebar","sidebar.add",w(t,["id","label","icon","area","group","before","after","page","href"]))},pages:{add:(t)=>e.register("page","pages.add",w(t,["id","area","title","icon"]),t.render)},widgets:{add:(t)=>e.register("widget","widgets.add",w(t,["id","slot","title","size","before","after"]),t.render)},actions:{add:(t)=>e.register("action","actions.add",{...w(t,["id","where","label","icon","danger","before","after"]),run:e.fn(t.run)})},palette:{add:(t)=>e.register("palette","palette.add",{...w(t,["id","label","hint","icon"]),run:e.fn(t.run)})},settings:{section:(t)=>e.register("settings","settings.section",w(t,["id","area","title","icon","before","after"]),t.render),values:()=>e.call("settings.get",{})},nav:{go:async(t,s)=>void await e.call("nav.go",{page:t,params:s}),current:()=>e.call("nav.current",{})},server:{current:()=>e.call("server.current",{}),list:()=>e.call("servers.list",{}),get:(t)=>e.call("servers.get",{server:t}),power:async(t,s)=>void await e.call("servers.power",{server:await n(s),signal:t})},console:{onLine:(t)=>e.on("console.line",t,async()=>e.call("console.subscribe",{server:await n()})),send:async(t,s)=>void await e.call("console.send",{server:await n(s),command:t}),logs:async(t,s)=>(await e.call("console.logs",{server:await n(s),lines:t})).lines},files:{list:async(t,s)=>(await e.call("files.list",{server:await n(s),path:t})).items,read:async(t,s)=>(await e.call("files.read",{server:await n(s),path:t})).content,write:async(t,s,l)=>void await e.call("files.write",{server:await n(l),path:t,content:s})},players:{list:async(t)=>(await e.call("players.list",{server:await n(t)})).items,get:async(t,s)=>e.call("players.get",{server:await n(s),player:t}),action:async(t,s,l={},m)=>void await e.call("players.action",{server:await n(m),player:t,action:s,...l}),kick:async(t,s,l)=>void await e.call("players.action",{server:await n(l),player:t,action:"kick",reason:s}),ban:async(t,s={},l)=>void await e.call("players.action",{server:await n(l),player:t,action:"ban",...s})},users:{list:(t={})=>e.call("users.list",t)},nodes:{list:()=>e.call("nodes.list",{})},events:{on:(t,s)=>e.on(t,s,()=>e.call("events.subscribe",{names:[t]}))},storage:{get:async(t)=>await e.call("storage.get",{key:t})??null,set:async(t,s)=>void await e.call("storage.set",{key:t,value:s}),delete:async(t)=>void await e.call("storage.delete",{key:t}),list:(t)=>e.call("storage.list",{prefix:t})},request:r,fetch:async(t,s)=>{let l=await r(t,s);if(!l.ok){let m=l.body?.error?.message??`The plugin route answered with ${l.status}.`;throw Object.assign(Error(m),{status:l.status,body:l.body})}return l.body},toast:(t)=>void e.call("toast",typeof t==="string"?{text:t}:t).catch(()=>{}),dialog:{confirm:(t)=>e.call("dialog.confirm",t,y.dialogTimeout)},theme:{tokens:()=>{let t=e.tokens();if(!t)throw Error("Theme tokens arrive once the panel has connected.");return t},onChange:(t)=>e.onTokens(t)},rpc:(t,s)=>e.call(t,s)}}class R extends Error{code;constructor(e,n){super(n);this.code=e}}function V(e){let n=null,r=null,t=null,s=0,l=0,m=!1,h=[],b=new Map,S=new Map,k=new Map,T=new Map,P=new Set,u=new Set,v=[],x=(o)=>n?n.postMessage(o):h.push(o);function A(o,i,d=y.callTimeout){if(b.size>=y.pending)return Promise.reject(new R("busy","Too many calls are waiting on the panel."));let p=`c${++s}`;return new Promise((g,L)=>{let ee=setTimeout(()=>{b.delete(p),L(new R("timeout",`${o} took too long.`))},d);b.set(p,{resolve:g,reject:L,timer:ee}),x({imp:f,t:"call",id:p,method:o,params:i})})}function X(o){let i=`f${++l}`;return S.set(i,o),{$fn:i}}let j=()=>r?.mode==="background";function Z(o,i,d,p){let g=String(d.id??"");if(p)k.set(`${o}:${g}`,p);if(!r)v.push([i,d]);else if(j())A(i,d).catch(E);else N();return()=>{if(k.delete(`${o}:${g}`),r&&j())A("ui.remove",{kind:o,id:g}).catch(()=>{})}}function E(o){console.error("[imperium]",o)}async function N(){if(!r||m||r.mode==="background"||!r.target)return;let o=r.mode==="page"?"page":r.mode==="widget"?"widget":"settings",i=k.get(`${o}:${r.target}`);if(!i)return;m=!0;let d=document.getElementById("root")??document.body;try{await i(d,r.context),x({imp:f,t:"ready"})}catch(p){x({imp:f,t:"fail",message:p instanceof Error?p.message:String(p)})}}function G(o,i){T.get(o)?.forEach((d)=>{try{d(i)}catch(p){E(p)}})}function J(o,i,d){let p=T.get(o);if(!p)T.set(o,p=new Set);if(p.add(i),!u.has(o))u.add(o),d().catch((g)=>{u.delete(o),E(g)});return()=>p.delete(i)}async function Y(o,i,d){let p=S.get(i);try{if(!p)throw Error("That handler is gone.");await p(d),x({imp:f,t:"done",id:o,ok:!0})}catch(g){x({imp:f,t:"done",id:o,ok:!1,error:{code:"handler",message:g instanceof Error?g.message:String(g)}})}}function Q(o){let i=C(o.data);if(!i)return;if(i.t==="result"){let d=b.get(i.id);if(!d)return;if(b.delete(i.id),clearTimeout(d.timer),i.ok)d.resolve(i.value);else d.reject(new R(i.error.code,i.error.message))}else if(i.t==="event")G(i.name,i.data);else if(i.t==="invoke")Y(i.id,i.fn,i.arg);else if(i.t==="tokens")t=i.tokens,O(document,i.tokens),P.forEach((d)=>d(i.tokens))}return window.addEventListener("message",(o)=>{if(n||o.source!==window.parent||o.origin!==e.origin)return;let i=C(o.data);if(!i||i.t!=="init"||!o.ports[0])return;n=o.ports[0],n.onmessage=Q,r=i,t=i.tokens,O(document,i.tokens),h.splice(0).forEach((p)=>n.postMessage(p));let d=v.splice(0);if(r.mode==="background")d.forEach(([p,g])=>void A(p,g).catch(E)),queueMicrotask(()=>x({imp:f,t:"ready"}));else N()}),D(document),pe((o)=>x({imp:f,t:"size",height:o})),window.parent.postMessage({imp:f,t:"hello",nonce:e.nonce},e.origin),U({plugin:()=>({id:r?.plugin.id??"",name:r?.plugin.name??"",version:r?.plugin.version??"",trusted:!1}),call:A,register:(o,i,d,p)=>Z(o,i,d,p),fn:(o)=>X(o),on:J,tokens:()=>t,onTokens:(o)=>(P.add(o),()=>P.delete(o)),server:()=>r?.context?.server?.id??null})}function pe(e){let n=-1,r=0,t=()=>{r=0;let m=document.getElementById("root")??document.body,h=Math.ceil(m.getBoundingClientRect().height);if(h!==n)e(n=h)},s=()=>r||(r=requestAnimationFrame(t)),l=()=>{let m=document.getElementById("root")??document.body;new ResizeObserver(s).observe(m),s()};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",l,{once:!0});else l()}function de(){let e=()=>{throw Error("This code runs inside the Imperium panel. Install the plugin to try it.")};return new Proxy({},{get:(n,r)=>r==="then"?void 0:new Proxy(e,{get:()=>e})})}function ce(){let e=globalThis,n=e.__imperiumTrusted;if(n?.loading){let r=n.boot(n.loading);if(r){if(typeof document<"u")z(document);return r}}if(e.__imp&&typeof window<"u"&&window.parent!==window)return V(e.__imp);return de()}var c=ce();var ue=(e)=>{let n=Math.round((Date.now()-new Date(e).getTime())/6e4);if(n<1)return"just now";if(n<60)return`${n} min ago`;if(n<1440)return`${Math.floor(n/60)}h ago`;return new Date(e).toLocaleDateString(void 0,{day:"numeric",month:"short"})},q=(e,n)=>c.fetch("/notes",{query:n?{server:e,player:n}:{server:e}});async function H(){let e=await c.settings.values().catch(()=>({}));return typeof e.color==="string"&&/^#[0-9a-f]{6}$/i.test(e.color)?e.color:"var(--imp-accent)"}function K(e,n,r){return a("div",{class:"imp-row",style:"align-items:flex-start"},a("span",{class:"imp-dot",style:`background:${n};margin-top:7px;flex:none`}),a("div",{class:"imp-grow"},a("div",{class:"imp-row-title"},e.player),a("p",{style:"margin-top:2px;white-space:pre-wrap;overflow-wrap:anywhere"},e.body),a("div",{class:"imp-row-sub",style:"margin-top:4px"},`${e.author} · ${ue(e.at)}`)),r?a("button",{class:"imp-btn imp-btn-ghost",style:"height:28px;padding:0 9px;font-size:12px",onclick:()=>r(e)},"Delete"):null)}async function me(e,n){let r=n.server;if(!r){e.append(a("imp-empty",{heading:"Open a server first",body:"Notes belong to a server."}));return}let t=await H(),s=a("input",{class:"imp-field",placeholder:"Player name",value:n.params.player??"",maxlength:64,autocomplete:"off"}),l=a("textarea",{class:"imp-field",placeholder:"What should the team know?",maxlength:2e3}),m=a("button",{class:"imp-btn imp-btn-primary",type:"submit"},"Save note"),h=a("div",{class:"imp-list"}),b=a("span",{class:"imp-muted imp-small"}),S=(u)=>{b.textContent=u.length?`${u.length}`:"",h.replaceChildren(...u.length?u.map((v)=>K(v,t,T)):[a("imp-empty",{heading:"No notes yet",body:"Write the first one above. Everyone with access to this server can read it."})])},k=async()=>{try{S(await q(r.id))}catch(u){h.replaceChildren(a("imp-empty",{heading:"Could not load notes",body:u instanceof Error?u.message:"Try again in a moment."}))}};async function T(u){if((await c.storage.get("confirmDelete")??!0)&&!await c.dialog.confirm({title:`Delete the note on ${u.player}?`,body:"Nobody can get it back.",confirm:"Delete",danger:!0}))return;await c.fetch(`/notes/${u.id}`,{method:"DELETE"}),c.toast({text:"Note deleted"}),await k()}let P=a("form",{class:"imp-sheet",onsubmit:async(u)=>{if(u.preventDefault(),!s.value.trim()||!l.value.trim())return c.toast({text:"Add a player and a note",tone:"bad"});m.disabled=!0;try{await c.fetch("/notes",{method:"POST",body:{server:r.id,player:s.value,body:l.value}}),l.value="",c.toast({text:"Note saved",tone:"good"}),await k()}catch(v){c.toast({text:"Could not save the note",body:v instanceof Error?v.message:void 0,tone:"bad"})}finally{m.disabled=!1}}},a("div",{class:"imp-sheet-body imp-stack"},a("label",{class:"imp-label"},"Player",s),a("label",{class:"imp-label"},"Note",l),a("div",{class:"imp-inline",style:"justify-content:flex-end"},m)));e.append(a("div",{class:"imp-stack",style:"gap:16px"},a("div",{},a("h1",{},"Player notes"),a("p",{class:"imp-muted",style:"margin-top:6px"},`What your team knows about the people who play on ${r.name}.`)),P,a("div",{class:"imp-sheet"},a("div",{class:"imp-sheet-head"},a("h2",{},"All notes"),b),h))),await k()}async function ge(e,n){if(!n.server)return;let r=await H(),t=await q(n.server.id).catch(()=>[]),s=a("button",{class:"imp-btn imp-btn-ghost",style:"margin:6px 8px 8px",onclick:()=>c.nav.go("notes")},t.length?"See all notes":"Write a note");e.append(a("div",{},t.length?a("div",{class:"imp-list"},...t.slice(0,3).map((l)=>K(l,r))):a("p",{class:"imp-muted",style:"padding:14px 16px 4px"},"No notes on this server yet."),s))}async function fe(e){let n=await c.storage.get("confirmDelete")??!0,r=a("imp-toggle",{checked:n,label:"Ask before deleting a note"});r.addEventListener("change",async()=>{let t=r.checked;await c.storage.set("confirmDelete",t),c.toast({text:t?"You will be asked first":"Notes delete straight away"})}),e.append(a("div",{class:"imp-sheet"},a("div",{class:"imp-row"},a("div",{class:"imp-grow"},a("div",{class:"imp-row-title"},"Ask before deleting a note"),a("div",{class:"imp-row-sub"},"Shows a confirm dialog first. This only changes it for you.")),r)))}c.sidebar.add({id:"notes",label:"Notes",icon:"note",area:"server",after:"Players",page:"notes"});c.pages.add({id:"notes",area:"server",title:"Player notes",icon:"note",render:me});c.widgets.add({id:"recent",slot:"server.overview",title:"Recent notes",size:"full",after:"performance",render:ge});c.actions.add({id:"note-player",where:"player.menu",label:"Add note",icon:"note",after:"uuid",run:(e)=>c.nav.go("notes",e.player?{player:e.player.name}:void 0)});c.palette.add({id:"open-notes",label:"Open player notes",icon:"note",run:()=>c.nav.go("notes")});c.settings.section({id:"notes",area:"server",title:"Notes",icon:"note",before:"Danger zone",render:fe});
