export const nativeClientPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FTown</title>
<link rel="stylesheet" href="/client.css">
<script src="/client.js" defer></script>
</head>
<body>
<main>
  <header><h1>FTown</h1><p id="connection" role="status">Unlocking local dashboard…</p></header>
  <section id="dashboard" hidden>
    <div class="toolbar"><h2>Sessions</h2><button id="refresh" type="button">Refresh</button></div>
    <div id="session-pagination" class="toolbar" hidden>
      <span id="session-page"></span><button id="session-previous" type="button">Previous</button><button id="session-next" type="button">Next</button>
    </div>
    <p id="notice" role="status"></p>
    <div class="layout">
      <ul id="sessions" aria-label="Sessions"></ul>
      <section id="detail" hidden>
        <h3 id="selection"></h3>
        <div class="toolbar"><span id="page"></span><button id="previous" type="button">Previous</button><button id="next" type="button">Next</button></div>
        <pre id="screen" tabindex="0" aria-label="Session output"></pre>
        <form id="send">
          <label for="message">Message</label>
          <input id="message" maxlength="2000" autocomplete="off" required>
          <button id="send-button">Send</button>
        </form>
      </section>
    </div>
  </section>
</main>
</body>
</html>`;

export const nativeClientStyles = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; background: #f4f2ec; color: #292920; }
body { margin: 0; }
main { max-width: 70rem; margin: auto; padding: 1.5rem; }
header { border-bottom: 1px solid #a29d8c; margin-bottom: 1.5rem; }
h1 { font-size: 2rem; margin: 0; }
h2, h3, p { margin: 0 0 .75rem; }
.toolbar { display: flex; gap: .5rem; align-items: baseline; }
.toolbar[hidden] { display: none; }
.toolbar > :first-child { margin-right: auto; }
.layout { display: grid; grid-template-columns: minmax(10rem, 1fr) minmax(0, 3fr); gap: 1rem; }
ul { padding: 0; margin: 0; list-style: none; }
li button { width: 100%; text-align: left; margin-bottom: .4rem; overflow-wrap: anywhere; }
button, input { font: inherit; padding: .4rem .7rem; border: 1px solid #a29d8c; border-radius: .35rem; }
button { cursor: pointer; }
button:disabled { cursor: default; }
button[aria-pressed="true"] { outline: 2px solid #698457; outline-offset: -2px; }
pre { box-sizing: border-box; height: min(55vh, 32rem); overflow: auto; padding: 1rem; background: #282b24; color: #efeee8; }
form { display: flex; align-items: center; gap: .5rem; }
input { flex: 1; min-width: 0; }
@media (max-width: 42rem) { .layout { display: block; } #sessions { margin-bottom: 1rem; } }
@media (prefers-color-scheme: dark) { :root { background: #20221d; color: #efeee8; } }
`;

export const nativeClientScript = String.raw`
'use strict';
const get = id => document.getElementById(id);
const locationFragment = window.location.hash;
if (locationFragment) history.replaceState(null, '', '/');
let authorization;
let selected;
let busy = false;
let offset = 0;
let sessionOffset = 0;
let sessionCount = 0;

async function request(path, body, token) {
  const response = await fetch(path, {
    method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'omit',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  }).catch(() => { throw new Error('Connection lost. Check the bridge before sending again.'); });
  const reply = await response.json();
  if (!response.ok) throw new Error(reply.error);
  return reply;
}

async function control(operation) {
  return request('/control', operation, authorization);
}

async function run(work) {
  if (busy) return;
  busy = true;
  get('notice').textContent = '';
  get('refresh').disabled = true;
  get('send-button').disabled = true;
  try { await work(); }
  catch (error) { get('notice').textContent = error.message; }
  finally {
    busy = false;
    get('refresh').disabled = false;
    get('send-button').disabled = false;
  }
}

async function list(wantedOffset = 0) {
  const list = get('sessions');
  list.replaceChildren();
  selected = undefined;
  get('detail').hidden = true;
  get('session-pagination').hidden = true;
  const { sessions, leaseExpiresAt, bridgeLabel, totalSessions, offset: returnedOffset } = await control({ operation: 'sessions', offset: wantedOffset });
  get('connection').textContent = bridgeLabel + ' · Authorization expires ' + new Date(leaseExpiresAt).toLocaleString();
  sessionOffset = returnedOffset;
  sessionCount = sessions.length;
  if (sessionOffset || sessionCount < totalSessions) {
    get('session-pagination').hidden = false;
    get('session-previous').disabled = !sessionOffset;
    get('session-next').disabled = sessionOffset + sessionCount >= totalSessions;
    get('session-page').textContent = sessionCount ? (sessionOffset + 1) + '–' + (sessionOffset + sessionCount) + ' of ' + totalSessions : totalSessions + ' sessions';
  }
  if (!sessions.length) get('notice').textContent = sessionOffset ? 'No sessions on this page.' : 'No sessions on this bridge.';
  for (const session of sessions) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = (session.name || session.id) + ' · ' + session.status;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => run(async () => {
      for (const item of list.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === button));
      selected = session;
      get('selection').textContent = session.name || session.id;
      get('message').value = '';
      get('detail').hidden = false;
      await screen(0);
    }));
    row.append(button);
    list.append(row);
  }
}

async function screen(wantedOffset) {
  const output = get('screen');
  output.textContent = '';
  get('page').textContent = '';
  get('previous').disabled = true;
  get('next').disabled = true;
  const result = await control({ operation: 'screen', sessionId: selected.id, offset: wantedOffset });
  offset = result.offset;
  const totalLines = result.totalLines;
  get('page').textContent = totalLines ? (offset + 1) + '–' + (offset + result.lines.length) + ' of ' + totalLines : 'No output';
  get('previous').disabled = offset === 0;
  get('next').disabled = offset + 100 >= totalLines;
  output.textContent = result.lines.join('\n');
}

get('refresh').addEventListener('click', () => run(list));
get('session-previous').addEventListener('click', () => run(() => list(Math.max(0, sessionOffset - 200))));
get('session-next').addEventListener('click', () => run(() => list(sessionOffset + sessionCount)));
get('previous').addEventListener('click', () => run(() => screen(Math.max(0, offset - 100))));
get('next').addEventListener('click', () => run(() => screen(offset + 100)));
get('send').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const input = get('message');
    await control({ operation: 'message', sessionId: selected.id, text: input.value });
    input.value = '';
    get('notice').textContent = 'Message queued.';
  });
});

(async () => {
  try {
    if (locationFragment) {
      const match = /^#open=([A-Za-z0-9_-]{43})$/.exec(locationFragment);
      if (!match) throw new Error('Invalid dashboard link. Run ftown client dashboard again.');
      ({ authorization } = await request('/unlock', {}, match[1]));
      sessionStorage.setItem('ftown.authorization', authorization);
    } else {
      authorization = sessionStorage.getItem('ftown.authorization');
    }
    if (!authorization) throw new Error('Open the private link printed by ftown client dashboard.');
    get('connection').textContent = 'Local dashboard unlocked';
    get('dashboard').hidden = false;
    await run(list);
  } catch (error) { get('connection').textContent = error.message; }
})();
`;
